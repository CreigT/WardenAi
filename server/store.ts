/**
 * WardenAI durable local store (O-7).
 *
 * State is kept in a local SQLite file (Node's built-in `node:sqlite`), not in /tmp.
 * - Path: WARDEN_DB_PATH, default `<cwd>/data/warden.sqlite`.
 * - Production refuses to start if the path is under /tmp (or the OS temp dir),
 *   or if its directory can't be created or written.
 * - Outside production, an unwritable default falls back to the OS temp dir with
 *   a warning, so local dev and previews keep working.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export const DEFAULT_DB_FILENAME = 'warden.sqlite';
export const LEGACY_JSON_FILENAME = 'warden-data.json';

type Env = Record<string, string | undefined>;

export function isProduction(env: Env = process.env): boolean {
  return env.NODE_ENV === 'production';
}

export function defaultDbPath(cwd = process.cwd()): string {
  return path.join(cwd, 'data', DEFAULT_DB_FILENAME);
}

export function resolveDbPath(env: Env = process.env, cwd = process.cwd()): string {
  const configured = env.WARDEN_DB_PATH?.trim();
  return path.resolve(cwd, configured || defaultDbPath(cwd));
}

function realpathOfNearestExisting(p: string): string {
  let current = path.resolve(p);
  const rest: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    rest.unshift(path.basename(current));
    current = parent;
  }
  let real = current;
  try {
    real = fs.realpathSync(current);
  } catch {
    // keep the unresolved path
  }
  return path.join(real, ...rest);
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isUnderTmp(p: string): boolean {
  const target = realpathOfNearestExisting(p);
  const roots = new Set<string>(['/tmp', '/var/tmp', path.resolve(os.tmpdir())]);
  for (const root of [...roots]) {
    try {
      roots.add(fs.realpathSync(root));
    } catch {
      // root doesn't exist on this OS
    }
  }
  return [...roots].some(root => isWithin(target, root));
}

export function isWritableDir(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    const probe = path.join(dir, `.warden-write-probe-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/** Throws in production when the store would not be durable. */
export function assertDurableStorePath(dbPath: string, env: Env = process.env): void {
  if (!isProduction(env)) return;
  if (isUnderTmp(dbPath)) {
    throw new Error(`WARDEN_DB_PATH (${dbPath}) is under a temp directory; production refuses an ephemeral store`);
  }
  if (!isWritableDir(path.dirname(dbPath))) {
    throw new Error(`WARDEN_DB_PATH (${dbPath}) is not writable; production refuses to start without a durable store`);
  }
}

export type StoreBackend = { kind: 'postgres'; url: string } | { kind: 'sqlite' };

/**
 * Picks the storage backend (fail closed):
 * - DATABASE_URL set -> Postgres (Neon or any Postgres). The URL is validated by
 *   pgStore.validateDatabaseUrl; production needs sslmode=require for a remote host.
 * - DATABASE_URL unset in production -> refuse to start, unless WARDEN_STORE=sqlite
 *   says single-instance SQLite is intended.
 * - otherwise -> local SQLite (the default for development and tests).
 */
export function chooseBackend(env: Env = process.env): StoreBackend {
  const url = env.DATABASE_URL?.trim();
  if (url) return { kind: 'postgres', url };
  if (isProduction(env) && env.WARDEN_STORE?.trim().toLowerCase() !== 'sqlite') {
    throw new Error('DATABASE_URL is required in production. Set WARDEN_STORE=sqlite only for a deliberate single-instance SQLite deployment.');
  }
  return { kind: 'sqlite' };
}

/** Resolves the store path for this process, enforcing the production rules. */
export function chooseDbPath(env: Env = process.env, cwd = process.cwd()): string {
  const dbPath = resolveDbPath(env, cwd);
  if (isProduction(env)) {
    assertDurableStorePath(dbPath, env);
    return dbPath;
  }
  if (!env.WARDEN_DB_PATH && !isWritableDir(path.dirname(dbPath))) {
    const fallback = path.join(os.tmpdir(), 'warden-dev', DEFAULT_DB_FILENAME);
    console.warn(`⚠️ [Warden DB] ${path.dirname(dbPath)} is not writable; using non-durable dev fallback ${fallback}`);
    return fallback;
  }
  return dbPath;
}

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export function loadSqlite(): (new (file: string) => SqliteDatabase) | null {
  // process.getBuiltinModule works in both the ESM dev server and the CJS bundle,
  // and returns undefined on Node versions without node:sqlite.
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule;
    return getBuiltin?.('node:sqlite')?.DatabaseSync ?? null;
  } catch {
    return null;
  }
}

export interface DocumentStore {
  readonly path: string;
  load(): unknown | null;
  save(doc: unknown): void;
  close(): void;
}

/** Opens (creating if needed) a SQLite file holding the WardenAI state document. */
export function openSqliteStore(dbPath: string): DocumentStore {
  const DatabaseSync = loadSqlite();
  if (!DatabaseSync) throw new Error('node:sqlite is unavailable (needs Node 22.13+)');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const conn = new DatabaseSync(dbPath);
  conn.exec('PRAGMA journal_mode = WAL');
  conn.exec('PRAGMA synchronous = FULL');
  conn.exec('CREATE TABLE IF NOT EXISTS warden_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const select = conn.prepare('SELECT doc FROM warden_state WHERE id = 1');
  const upsert = conn.prepare(
    'INSERT INTO warden_state (id, doc, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at'
  );
  return {
    path: dbPath,
    load() {
      const row = select.get() as { doc?: string } | undefined;
      return row?.doc ? JSON.parse(row.doc) : null;
    },
    save(doc: unknown) {
      upsert.run(JSON.stringify(doc), new Date().toISOString());
    },
    close() {
      conn.close();
    }
  };
}
