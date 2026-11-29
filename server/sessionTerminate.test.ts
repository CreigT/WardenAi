import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.VERCEL = '1';
process.env.JWT_SECRET = 'test-warden-jwt-secret-32chars-min!!';
process.env.NODE_ENV = 'test';
process.env.WARDEN_DB_PATH = `${fs.mkdtempSync('/tmp/warden-terminate-test-')}/warden.sqlite`;

const dbFile = '/tmp/warden-data.json';
try {
  fs.unlinkSync(dbFile);
} catch {
  // no leftover state
}

const { apiRouter } = await import('./routes');
const { initDb, db } = await import('./db');
const { generateToken } = await import('./auth');

const now = new Date().toISOString();
const orgA = 'org_creignificent';
const orgB = 'org_foreign_test';
const ownerAId = 'usr_local_admin';
const developerAId = 'usr_local_developer';
const ownerBId = 'usr_foreign_owner';

const sessionSameOrg = 'sess_terminate_same_org';
const sessionSameOrgDenied = 'sess_terminate_wrong_role';
const sessionSameOrgCross = 'sess_terminate_cross_org_target';

function token(userId: string, email: string, orgId: string): string {
  return generateToken({ userId, email, orgId });
}

function requestJson(
  server: http.Server,
  method: string,
  path: string,
  opts: { token: string; body?: unknown }
): Promise<{ status: number; body: any }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(opts.body ?? { reason: 'test terminate' });
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          Authorization: `Bearer ${opts.token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let body: any = raw;
          try {
            body = raw ? JSON.parse(raw) : {};
          } catch {
            // keep raw
          }
          resolve({ status: res.statusCode || 0, body });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const app = express();
app.use(express.json());
app.use('/api', apiRouter);
const server = http.createServer(app);

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  initDb();
  const store = db.get();
  store.users.push({
    id: ownerBId,
    email: 'owner@foreign.local',
    name: 'Foreign Owner',
    email_verified: true,
    created_at: now,
    updated_at: now
  });
  store.organizations.push({
    id: orgB,
    name: 'Foreign Org',
    slug: 'foreign-org',
    created_by: ownerBId,
    created_at: now,
    updated_at: now,
    subscription_id: 'sub_foreign_test'
  });
  store.members.push({
    id: 'mem_foreign_owner',
    organization_id: orgB,
    user_id: ownerBId,
    user_email: 'owner@foreign.local',
    user_name: 'Foreign Owner',
    role: 'owner',
    joined_at: now
  });
  for (const id of [sessionSameOrg, sessionSameOrgDenied, sessionSameOrgCross]) {
    store.sessions.push({
      id,
      project_id: 'proj_warden_core',
      organization_id: orgA,
      agent_id: 'agent_test_terminate',
      name: `Terminate test ${id}`,
      status: 'active',
      action_count: 0,
      failure_count: 0,
      created_at: now,
      updated_at: now
    });
  }
});

after(() => {
  server.close();
  try {
    fs.unlinkSync(dbFile);
  } catch {
    // ignore
  }
});

test('owner in the same org can terminate a session', async () => {
  const auth = token(ownerAId, 'admin@creignificent.local', orgA);
  const res = await requestJson(server, 'POST', `/api/v1/sessions/${sessionSameOrg}/terminate`, { token: auth });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.status, 'terminated');
  const session = db.get().sessions.find((s) => s.id === sessionSameOrg);
  assert.equal(session?.status, 'terminated');
});

test('developer role is forbidden from terminating a session', async () => {
  const auth = token(developerAId, 'developer@creignificent.local', orgA);
  const res = await requestJson(server, 'POST', `/api/v1/sessions/${sessionSameOrgDenied}/terminate`, { token: auth });
  assert.equal(res.status, 403);
  const session = db.get().sessions.find((s) => s.id === sessionSameOrgDenied);
  assert.equal(session?.status, 'active');
});

test('owner of another org cannot terminate a foreign session', async () => {
  const auth = token(ownerBId, 'owner@foreign.local', orgB);
  const res = await requestJson(server, 'POST', `/api/v1/sessions/${sessionSameOrgCross}/terminate`, { token: auth });
  assert.equal(res.status, 403);
  const session = db.get().sessions.find((s) => s.id === sessionSameOrgCross);
  assert.equal(session?.status, 'active');
});
