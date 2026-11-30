/**
 * Postgres backend tests. They run only when TEST_DATABASE_URL points at a
 * throwaway Postgres (CI uses a postgres:17 service container); otherwise skipped.
 * Each test drops and recreates the warden tables in that database.
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { mergeEntity, PostgresEntityStore, validateDatabaseUrl, type CollectionSpec, type StateDoc } from './pgStore';
import { COLLECTIONS } from './db';

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : 'TEST_DATABASE_URL not set';

const specs: CollectionSpec[] = [
  { name: 'sessions', kind: 'array', newestFirst: true },
  { name: 'audit_logs', kind: 'array', newestFirst: true, appendOnly: true, memoryLimit: 3 },
  { name: 'user_passwords', kind: 'map' }
];

const seed = (): StateDoc => ({
  sessions: [{ id: 's1', status: 'active', action_count: 0 }],
  audit_logs: [{ id: 'a0', event: 'seed' }],
  user_passwords: { u1: 'hash1' }
});

async function reset() {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('DROP TABLE IF EXISTS warden_entities; DROP SEQUENCE IF EXISTS warden_seq');
  await c.end();
}

async function two() {
  await reset();
  const a = await PostgresEntityStore.open(url!, specs);
  const b = await PostgresEntityStore.open(url!, specs);
  const da = await a.loadOrSeed(seed);
  const db = await b.loadOrSeed(() => { throw new Error('must not seed twice'); });
  return { a, b, da, db };
}

const sessions = (d: StateDoc) => d.sessions as Array<Record<string, unknown>>;
const audits = (d: StateDoc) => d.audit_logs as Array<Record<string, unknown>>;

test('mergeEntity keeps fields this instance changed and takes the rest from the database', () => {
  const base = { id: 's1', status: 'active', action_count: 1 };
  const local = { id: 's1', status: 'terminated', action_count: 1 };
  const remote = { id: 's1', status: 'active', action_count: 2 };
  assert.deepEqual(mergeEntity(base, local, remote), { id: 's1', status: 'terminated', action_count: 2 });
});

test('validateDatabaseUrl: postgres only, and TLS required for a remote host in production', () => {
  assert.throws(() => validateDatabaseUrl('mysql://x@h/db', false), /postgres/);
  assert.throws(() => validateDatabaseUrl('postgres://u:p@ep-x.neon.tech/db', true), /sslmode/);
  assert.doesNotThrow(() => validateDatabaseUrl('postgres://u:p@ep-x.neon.tech/db?sslmode=require', true));
  assert.doesNotThrow(() => validateDatabaseUrl('postgres://postgres@127.0.0.1:5432/db', true));
});

test('the state is seeded once and loads back in the second instance', { skip }, async () => {
  const { a, b, db } = await two();
  assert.equal(sessions(db)[0].id, 's1');
  assert.deepEqual(db.user_passwords, { u1: 'hash1' });
  await a.close(); await b.close();
});

test('two instances writing different entities lose nothing', { skip }, async () => {
  const { a, b, da, db } = await two();
  audits(da).unshift({ id: 'a1', event: 'from-a' });
  sessions(da).unshift({ id: 's2', status: 'active', action_count: 0 });
  audits(db).unshift({ id: 'a2', event: 'from-b' });
  (db.user_passwords as Record<string, string>).u2 = 'hash2';
  await Promise.all([a.save(da), b.save(db)]);
  await a.refresh(da); await b.refresh(db);
  for (const d of [da, db]) {
    assert.deepEqual(audits(d).map(x => x.id).sort(), ['a0', 'a1', 'a2']);
    assert.deepEqual(sessions(d).map(x => x.id).sort(), ['s1', 's2']);
    assert.deepEqual(d.user_passwords, { u1: 'hash1', u2: 'hash2' });
  }
  await a.close(); await b.close();
});

test('a kill on one instance survives a stale counter write on the other', { skip }, async () => {
  const { a, b, da, db } = await two();
  sessions(da)[0].status = 'terminated';
  await a.save(da);
  // b has not refreshed: it bumps the counter on its stale copy of s1.
  sessions(db)[0].action_count = 5;
  await b.save(db);
  await a.refresh(da);
  for (const d of [da, db]) assert.deepEqual(sessions(d)[0], { id: 's1', status: 'terminated', action_count: 5 });
  const c = await PostgresEntityStore.open(url!, specs);
  const dc = await c.loadOrSeed(seed);
  assert.deepEqual(sessions(dc)[0], { id: 's1', status: 'terminated', action_count: 5 });
  await a.close(); await b.close(); await c.close();
});

test('deletes are tombstoned and propagate; audit rows are never deleted', { skip }, async () => {
  const { a, b, da, db } = await two();
  da.sessions = [];
  delete (da.user_passwords as Record<string, string>).u1;
  da.audit_logs = []; // e.g. an in-memory cap: must not delete history
  await a.save(da);
  await b.refresh(db);
  assert.deepEqual(sessions(db), []);
  assert.deepEqual(db.user_passwords, {});
  assert.deepEqual(audits(db).map(x => x.id), ['a0']);
  await a.close(); await b.close();
});

test('audit history is kept in full while memory holds only the newest rows', { skip }, async () => {
  const { a, b, da } = await two();
  for (let i = 1; i <= 5; i++) audits(da).unshift({ id: `a${i}`, event: 'e' });
  await a.save(da);
  const c = await PostgresEntityStore.open(url!, specs);
  const dc = await c.loadOrSeed(seed);
  assert.deepEqual(audits(dc).map(x => x.id), ['a5', 'a4', 'a3']);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const { rows } = await client.query("SELECT count(*)::int AS n FROM warden_entities WHERE collection = 'audit_logs'");
  await client.end();
  assert.equal(rows[0].n, 6);
  await a.close(); await b.close(); await c.close();
});

test('db.ts uses Postgres when DATABASE_URL is set, across two processes', { skip }, async () => {
  await reset();
  const tsx = path.join(process.cwd(), 'node_modules', '.bin', 'tsx');
  const dbModule = JSON.stringify(path.join(process.cwd(), 'server', 'db.ts'));
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: url!, JWT_SECRET: 'test-warden-jwt-secret-32chars-min!!' };
  const run = (body: string) => spawnSync(tsx, ['-e', `(async () => { const m = await import(${dbModule}); await m.initDbAsync();\n${body}\nawait m.closeDbForTests(); })().catch(e => { console.error(String(e)); process.exit(1); });`], { env, encoding: 'utf-8' });
  const w = run(`const d = m.db.get(); d.audit_logs.unshift({ id: 'aud_pg', event: 'x' }); await m.db.persist(); console.log(m.getBackendName());`);
  assert.equal(w.status, 0, w.stderr);
  assert.match(w.stdout, /postgres/);
  const r = run(`console.log(JSON.stringify(m.db.get().audit_logs.map(a => a.id).slice(0, 1)));`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()!), ['aud_pg']);
  assert.ok(COLLECTIONS.find(c => c.name === 'audit_logs')?.appendOnly);
});
