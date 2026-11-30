import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertDurableStorePath,
  chooseDbPath,
  defaultDbPath,
  isUnderTmp,
  openSqliteStore,
  resolveDbPath
} from './store';

const prod = { NODE_ENV: 'production' };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-store-test-'));

test('default path is under the app data dir, not /tmp', () => {
  const p = resolveDbPath({}, '/srv/warden');
  assert.equal(p, '/srv/warden/data/warden.sqlite');
  assert.equal(defaultDbPath('/srv/warden'), p);
  assert.equal(isUnderTmp(p), false);
});

test('WARDEN_DB_PATH overrides the default', () => {
  assert.equal(resolveDbPath({ WARDEN_DB_PATH: '/var/lib/warden/w.sqlite' }, '/srv'), '/var/lib/warden/w.sqlite');
});

test('production refuses a path under /tmp', () => {
  assert.throws(() => assertDurableStorePath('/tmp/warden.sqlite', prod), /temp directory/);
  assert.throws(() => chooseDbPath({ ...prod, WARDEN_DB_PATH: '/tmp/x/warden.sqlite' }), /temp directory/);
});

test('production refuses the OS temp dir and /var/tmp', () => {
  assert.throws(() => assertDurableStorePath(path.join(os.tmpdir(), 'a', 'w.sqlite'), prod), /temp directory/);
  assert.throws(() => assertDurableStorePath('/var/tmp/w.sqlite', prod), /temp directory/);
});

test('production refuses an unwritable path', () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.warden-store-test-'));
  try {
    const blocker = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blocker, '');
    assert.throws(() => assertDurableStorePath(path.join(blocker, 'sub', 'w.sqlite'), prod), /not writable/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('production accepts a writable durable path', () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.warden-store-test-'));
  try {
    assert.doesNotThrow(() => assertDurableStorePath(path.join(dir, 'w.sqlite'), prod));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('outside production a /tmp path is allowed (dev behavior kept)', () => {
  assert.doesNotThrow(() => assertDurableStorePath('/tmp/warden.sqlite', { NODE_ENV: 'development' }));
  assert.equal(chooseDbPath({ NODE_ENV: 'test', WARDEN_DB_PATH: '/tmp/w.sqlite' }), '/tmp/w.sqlite');
});

test('state survives closing and reopening the SQLite file', () => {
  const file = path.join(tmpRoot, 'reopen', 'warden.sqlite');
  const a = openSqliteStore(file);
  assert.equal(a.load(), null);
  a.save({ audit_logs: [{ id: 'aud_1', action: 'kill' }] });
  a.close();
  const b = openSqliteStore(file);
  assert.deepEqual(b.load(), { audit_logs: [{ id: 'aud_1', action: 'kill' }] });
  b.close();
});

function runDb(script: string, env: Record<string, string>, cwd: string) {
  const tsx = path.join(process.cwd(), 'node_modules', '.bin', 'tsx');
  const wrapped = `(async () => {\n${script}\n})().catch((e) => { console.error(String(e)); process.exit(1); });`;
  return spawnSync(tsx, ['-e', wrapped], {
    cwd,
    env: { ...process.env, DATABASE_URL: '', WARDEN_STORE: '', JWT_SECRET: 'test-warden-jwt-secret-32chars-min!!', ...env },
    encoding: 'utf-8'
  });
}

const dbModule = path.join(process.cwd(), 'server', 'db.ts');

test('audit entries and kill state survive a process restart', () => {
  const file = path.join(tmpRoot, 'restart', 'warden.sqlite');
  const env = { NODE_ENV: 'test', WARDEN_DB_PATH: file };
  const write = runDb(
    `const { initDb, saveDb } = await import(${JSON.stringify(dbModule)});
     const s = initDb();
     s.audit_logs.push({ id: 'aud_restart', event: 'agent.kill' });
     s.sessions[0].status = 'terminated';
     await saveDb();`,
    env,
    process.cwd()
  );
  assert.equal(write.status, 0, write.stderr);
  const read = runDb(
    `const { initDb } = await import(${JSON.stringify(dbModule)});
     const s = initDb();
     console.log(JSON.stringify({ audit: s.audit_logs.map((a: any) => a.id), status: s.sessions[0].status }));`,
    env,
    process.cwd()
  );
  assert.equal(read.status, 0, read.stderr);
  const last = read.stdout.trim().split('\n').pop()!;
  assert.deepEqual(JSON.parse(last), { audit: ['aud_restart'], status: 'terminated' });
});

test('production startup fails with a /tmp WARDEN_DB_PATH', () => {
  const r = runDb(
    `const { initDb } = await import(${JSON.stringify(dbModule)}); initDb();`,
    { NODE_ENV: 'production', WARDEN_STORE: 'sqlite', WARDEN_DB_PATH: '/tmp/warden-prod.sqlite', DEMO_ADMIN_PASSWORD: 'x-admin-pass', DEMO_DEV_PASSWORD: 'x-dev-pass' },
    process.cwd()
  );
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /temp directory/);
});

test('production startup fails closed without DATABASE_URL', () => {
  const r = runDb(
    `const { initDbAsync } = await import(${JSON.stringify(dbModule)}); await initDbAsync();`,
    { NODE_ENV: 'production', DEMO_ADMIN_PASSWORD: 'x-admin-pass', DEMO_DEV_PASSWORD: 'x-dev-pass' },
    process.cwd()
  );
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /DATABASE_URL is required in production/);
});

test('legacy JSON dev data is migrated into SQLite and left in place', () => {
  const app = fs.mkdtempSync(path.join(tmpRoot, 'legacy-'));
  fs.mkdirSync(path.join(app, 'data'));
  const legacyFile = path.join(app, 'data', 'warden-data.json');
  const r0 = runDb(
    `const { initDb } = await import(${JSON.stringify(dbModule)});
     const s = initDb();
     console.log(JSON.stringify(s));`,
    { NODE_ENV: 'test', WARDEN_DB_PATH: path.join(app, 'seed.sqlite') },
    app
  );
  assert.equal(r0.status, 0, r0.stderr);
  const seed = JSON.parse(r0.stdout.trim().split('\n').pop()!);
  seed.audit_logs = [{ id: 'aud_legacy' }];
  fs.writeFileSync(legacyFile, JSON.stringify(seed));
  const r = runDb(
    `const { initDb } = await import(${JSON.stringify(dbModule)});
     console.log(JSON.stringify(initDb().audit_logs));`,
    { NODE_ENV: 'test' },
    app
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()!), [{ id: 'aud_legacy' }]);
  assert.ok(fs.existsSync(path.join(app, 'data', 'warden.sqlite')));
  assert.ok(fs.existsSync(legacyFile));
});
