/**
 * WardenAI hosted store: Postgres (Neon or any Postgres 13+), selected by DATABASE_URL.
 *
 * Why not one JSON document: with more than one instance, whole-document writes
 * overwrite each other. Here every entity is its own row, so two instances
 * changing different entities never collide.
 *
 *   warden_entities(collection, id, data jsonb, version, seq, created_seq, deleted)
 *
 * - save(): writes only entities that changed since this instance last synced,
 *   inside one transaction holding a transaction-level advisory lock (writers
 *   are serialized, so `seq` commits in order and refresh never skips a row).
 *   If another instance changed the same row since we last saw it (version
 *   mismatch), the row is merged field by field: fields we changed win, fields
 *   we didn't touch keep the other instance's value. A session that one
 *   instance terminated stays terminated when another bumps its counters.
 * - refresh(): pulls rows with seq > last seen and merges them into memory.
 *   Call it before handling each request so kill-switch and review state from
 *   other instances is seen.
 * - Audit logs are append-only here: rows are never deleted or tombstoned,
 *   even though the in-memory view keeps only the newest entries.
 */
import pg from 'pg';

export type Entity = Record<string, unknown> & { id?: string };
export type StateDoc = Record<string, unknown>;

export interface CollectionSpec {
  /** Collection name in the state document. */
  name: string;
  /** 'array' = array of entities with an `id`; 'map' = Record<string, value>. */
  kind: 'array' | 'map';
  /** Newest-first arrays (the code uses unshift). */
  newestFirst?: boolean;
  /** Append-only: never delete rows; load only the newest `memoryLimit`. */
  appendOnly?: boolean;
  memoryLimit?: number;
}

const ADVISORY_LOCK_KEY = 74_290_311; // arbitrary constant, "WARDEN"

const SCHEMA_SQL = `
CREATE SEQUENCE IF NOT EXISTS warden_seq;
CREATE TABLE IF NOT EXISTS warden_entities (
  collection  text        NOT NULL,
  id          text        NOT NULL,
  data        jsonb       NOT NULL,
  version     bigint      NOT NULL DEFAULT 1,
  seq         bigint      NOT NULL DEFAULT nextval('warden_seq'),
  created_seq bigint      NOT NULL DEFAULT nextval('warden_seq'),
  deleted     boolean     NOT NULL DEFAULT false,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (collection, id)
);
CREATE INDEX IF NOT EXISTS warden_entities_seq ON warden_entities (seq);
`;

type Snapshot = Map<string, { json: string; data: unknown; version: number }>;
const key = (c: string, id: string) => `${c}\u0000${id}`;

/** Field-level three-way merge for one entity. Local changes win per field. */
export function mergeEntity(base: unknown, local: unknown, remote: unknown): unknown {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(base) || !isObj(local) || !isObj(remote)) return local;
  const out: Record<string, unknown> = { ...remote };
  const keys = new Set([...Object.keys(base), ...Object.keys(local)]);
  for (const k of keys) {
    const changed = JSON.stringify(base[k]) !== JSON.stringify(local[k]);
    if (!changed) continue;
    if (k in local) out[k] = local[k];
    else delete out[k];
  }
  return out;
}

/** Validates DATABASE_URL. Throws (fail closed) on anything unsafe. */
export function validateDatabaseUrl(raw: string, production: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('DATABASE_URL must start with postgres:// or postgresql://');
  }
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
  const sslmode = url.searchParams.get('sslmode') || '';
  if (production && !local && !['require', 'verify-ca', 'verify-full'].includes(sslmode)) {
    throw new Error('DATABASE_URL must use sslmode=require (or verify-full) for a non-local host in production');
  }
  return url;
}

export class PostgresEntityStore {
  private snapshot: Snapshot = new Map();
  private lastSeq = 0;

  private constructor(private pool: pg.Pool, private specs: CollectionSpec[]) {}

  static async open(databaseUrl: string, specs: CollectionSpec[], opts: { max?: number } = {}): Promise<PostgresEntityStore> {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: opts.max ?? 5 });
    const store = new PostgresEntityStore(pool, specs);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [ADVISORY_LOCK_KEY]);
      await client.query(SCHEMA_SQL);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return store;
  }

  get description(): string {
    return 'postgres';
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Loads the state, or seeds it once (under the lock) if the database is empty. */
  async loadOrSeed(seed: () => StateDoc): Promise<StateDoc> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [ADVISORY_LOCK_KEY]);
      const { rows } = await client.query('SELECT 1 FROM warden_entities LIMIT 1');
      if (rows.length === 0) {
        const doc = seed();
        for (const spec of this.specs) {
          const rows = this.entries(doc, spec);
          if (spec.newestFirst) rows.reverse();
          for (const [id, data] of rows) {
            await client.query('INSERT INTO warden_entities (collection, id, data) VALUES ($1, $2, $3)', [spec.name, id, JSON.stringify(data)]);
          }
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return this.loadAll();
  }

  private entries(doc: StateDoc, spec: CollectionSpec): [string, unknown][] {
    const value = doc[spec.name];
    if (spec.kind === 'map') return Object.entries((value as Record<string, unknown>) || {});
    return ((value as Entity[]) || []).filter(e => e && typeof e.id === 'string').map(e => [e.id as string, e]);
  }

  private async loadAll(): Promise<StateDoc> {
    const doc: StateDoc = {};
    this.snapshot.clear();
    const { rows: seqRows } = await this.pool.query("SELECT coalesce(max(seq), 0)::bigint AS s FROM warden_entities");
    this.lastSeq = Number(seqRows[0].s);
    for (const spec of this.specs) {
      const order = spec.newestFirst ? 'DESC' : 'ASC';
      const limit = spec.appendOnly && spec.memoryLimit ? `LIMIT ${Number(spec.memoryLimit)}` : '';
      const { rows } = await this.pool.query(
        `SELECT id, data, version FROM warden_entities WHERE collection = $1 AND NOT deleted ORDER BY created_seq ${order} ${limit}`,
        [spec.name]
      );
      if (spec.kind === 'map') {
        const m: Record<string, unknown> = {};
        for (const r of rows) m[r.id] = r.data;
        doc[spec.name] = m;
      } else {
        doc[spec.name] = rows.map(r => r.data);
      }
      for (const r of rows) {
        const json = JSON.stringify(r.data);
        this.snapshot.set(key(spec.name, r.id), { json, data: JSON.parse(json), version: Number(r.version) });
      }
    }
    return doc;
  }

  /** Pulls changes committed by other instances into `doc` (mutates it). */
  async refresh(doc: StateDoc): Promise<number> {
    const { rows } = await this.pool.query(
      'SELECT collection, id, data, version, seq, deleted FROM warden_entities WHERE seq > $1 ORDER BY seq ASC',
      [this.lastSeq]
    );
    for (const r of rows) {
      this.lastSeq = Math.max(this.lastSeq, Number(r.seq));
      const spec = this.specs.find(s => s.name === r.collection);
      if (!spec) continue;
      const k = key(spec.name, r.id);
      const base = this.snapshot.get(k);
      if (spec.kind === 'map') {
        const m = (doc[spec.name] ||= {}) as Record<string, unknown>;
        if (r.deleted) delete m[r.id];
        else m[r.id] = r.data;
      } else {
        const arr = (doc[spec.name] ||= []) as Entity[];
        const idx = arr.findIndex(e => e.id === r.id);
        if (r.deleted) {
          if (idx >= 0) arr.splice(idx, 1);
        } else if (idx >= 0) {
          const localUnsaved = base && JSON.stringify(arr[idx]) !== base.json;
          arr[idx] = (localUnsaved ? mergeEntity(base!.data, arr[idx], r.data) : r.data) as Entity;
        } else if (spec.newestFirst) {
          arr.unshift(r.data);
          if (spec.memoryLimit && arr.length > spec.memoryLimit) arr.length = spec.memoryLimit;
        } else {
          arr.push(r.data);
        }
      }
      if (r.deleted) this.snapshot.delete(k);
      else {
        const json = JSON.stringify(r.data);
        this.snapshot.set(k, { json, data: JSON.parse(json), version: Number(r.version) });
      }
    }
    return rows.length;
  }

  /** Writes every entity that changed since the last sync. Returns rows written. */
  async save(doc: StateDoc): Promise<number> {
    type Change = { spec: CollectionSpec; id: string; data: unknown | null };
    const changes: Change[] = [];
    for (const spec of this.specs) {
      const seen = new Set<string>();
      const upserts: Change[] = [];
      for (const [id, data] of this.entries(doc, spec)) {
        seen.add(id);
        const snap = this.snapshot.get(key(spec.name, id));
        if (!snap || snap.json !== JSON.stringify(data)) upserts.push({ spec, id, data });
      }
      // Newest-first arrays: insert oldest first so created_seq keeps the order.
      if (spec.newestFirst) upserts.reverse();
      changes.push(...upserts);
      if (spec.appendOnly) continue; // dropping from memory never deletes audit rows
      for (const k of this.snapshot.keys()) {
        const [c, id] = k.split('\u0000');
        if (c === spec.name && !seen.has(id)) changes.push({ spec, id, data: null });
      }
    }
    if (changes.length === 0) return 0;

    const client = await this.pool.connect();
    const written: { k: string; data: unknown; version: number; seq: number; deleted: boolean; change: Change }[] = [];
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [ADVISORY_LOCK_KEY]);
      for (const change of changes) {
        const k = key(change.spec.name, change.id);
        const snap = this.snapshot.get(k);
        const cur = await client.query('SELECT data, version, deleted FROM warden_entities WHERE collection = $1 AND id = $2 FOR UPDATE', [change.spec.name, change.id]);
        if (change.data === null) {
          if (cur.rows.length === 0) continue;
          const r = await client.query(
            "UPDATE warden_entities SET deleted = true, version = version + 1, seq = nextval('warden_seq'), updated_at = now() WHERE collection = $1 AND id = $2 RETURNING version, seq",
            [change.spec.name, change.id]
          );
          written.push({ k, data: null, version: Number(r.rows[0].version), seq: Number(r.rows[0].seq), deleted: true, change });
          continue;
        }
        let data = change.data;
        if (cur.rows.length === 0) {
          const r = await client.query(
            'INSERT INTO warden_entities (collection, id, data) VALUES ($1, $2, $3) RETURNING version, seq',
            [change.spec.name, change.id, JSON.stringify(data)]
          );
          written.push({ k, data, version: Number(r.rows[0].version), seq: Number(r.rows[0].seq), deleted: false, change });
          continue;
        }
        const row = cur.rows[0];
        if (!snap || Number(row.version) !== snap.version) {
          // Someone else wrote this row since we last saw it: keep their fields
          // unless we changed the same field.
          data = row.deleted ? data : mergeEntity(snap?.data ?? row.data, data, row.data);
        }
        const r = await client.query(
          "UPDATE warden_entities SET data = $3, deleted = false, version = version + 1, seq = nextval('warden_seq'), updated_at = now() WHERE collection = $1 AND id = $2 RETURNING version, seq",
          [change.spec.name, change.id, JSON.stringify(data)]
        );
        written.push({ k, data, version: Number(r.rows[0].version), seq: Number(r.rows[0].seq), deleted: false, change });
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    // Commit succeeded: update memory and the snapshot.
    for (const w of written) {
      if (w.deleted) {
        this.snapshot.delete(w.k);
        continue;
      }
      const json = JSON.stringify(w.data);
      if (json !== JSON.stringify(w.change.data)) {
        // A merge happened; put the merged entity in memory.
        if (w.change.spec.kind === 'map') (doc[w.change.spec.name] as Record<string, unknown>)[w.change.id] = w.data;
        else {
          const arr = doc[w.change.spec.name] as Entity[];
          const idx = arr.findIndex(e => e.id === w.change.id);
          if (idx >= 0) arr[idx] = w.data as Entity;
        }
      }
      this.snapshot.set(w.k, { json, data: JSON.parse(json), version: w.version });
    }
    // lastSeq is not advanced here: refresh() re-reads our own rows (harmless,
    // they match memory) so rows other instances wrote in between are not skipped.
    return written.length;
  }
}
