/**
 * Operational card claims (docs/OPERATIONAL_CARD.md), checked end to end
 * against the real routers. Gmail's API is replaced by a local fake fetch.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const GMAIL_SECRET = 'ya29.test-upstream-gmail-secret-DO-NOT-LEAK';
process.env.JWT_SECRET = 'test-warden-jwt-secret-32chars-min!!';
process.env.NODE_ENV = 'test';
process.env.GMAIL_ACCESS_TOKEN = GMAIL_SECRET;
process.env.WARDEN_DB_PATH = `${fs.mkdtempSync('/tmp/warden-card-test-')}/warden.sqlite`;

const upstreamCalls: { url: string; auth: string | null }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input);
  if (url.startsWith('https://gmail.googleapis.com/')) {
    const headers = new Headers(init?.headers);
    upstreamCalls.push({ url, auth: headers.get('authorization') });
    return new Response(JSON.stringify({ id: 'msg_fake', messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(input, init);
}) as typeof fetch;

const { apiRouter } = await import('./routes');
const { controlPlaneRouter } = await import('./controlPlaneRoutes');
const { initDb, db, generateApiKey } = await import('./db');
const { generateToken } = await import('./auth');

const orgA = 'org_creignificent';
const orgB = 'org_card_foreign';
const projectA = 'proj_warden_core';
const ownerA = generateToken({ userId: 'usr_local_admin', email: 'admin@creignificent.local', orgId: orgA });
const ownerBId = 'usr_card_foreign_owner';
let ownerB = '';
let apiKeyA = '';

const app = express();
app.use(express.json());
app.use('/api', controlPlaneRouter);
app.use('/api', apiRouter);
const server = http.createServer(app);

function call(method: string, path: string, auth: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; body: any; raw: string }> {
  const { port } = server.address() as AddressInfo;
  const payload = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: {
      Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...extra
    } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: any = raw;
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* keep raw */ }
        resolve({ status: res.statusCode || 0, body: parsed, raw });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  initDb();
  const store = db.get();
  const now = new Date().toISOString();
  store.users.push({ id: ownerBId, email: 'owner@card-foreign.local', name: 'Foreign Owner', email_verified: true, created_at: now, updated_at: now } as any);
  store.organizations.push({ id: orgB, name: 'Foreign', slug: 'card-foreign', created_by: ownerBId, created_at: now, updated_at: now, subscription_id: 'sub_x' } as any);
  store.members.push({ id: 'mem_card_foreign', organization_id: orgB, user_id: ownerBId, user_email: 'owner@card-foreign.local', user_name: 'F', role: 'owner', joined_at: now } as any);
  ownerB = generateToken({ userId: ownerBId, email: 'owner@card-foreign.local', orgId: orgB });
  const { apiKey, rawKey } = generateApiKey(projectA, orgA, 'card-test');
  store.api_keys.push(apiKey);
  apiKeyA = rawKey;
});

after(() => {
  server.close();
  globalThis.fetch = realFetch;
});

const responses: string[] = [];
async function admit(auth: string, session: string, action: string, args: Record<string, unknown> = {}) {
  const r = await call('POST', '/api/v1/admit', auth, { project_id: projectA, session_id: session, agent_id: `agent_${session}`, tool: 'gmail', action, arguments: args });
  responses.push(r.raw);
  return r;
}

test('card 1: gmail.search is ALLOWED and executed server-side; the upstream token never appears in any response', async () => {
  const a = await admit(apiKeyA, 'sess_card_search', 'search', { query: 'invoice' });
  assert.equal(a.status, 200);
  assert.equal(a.body.decision, 'ALLOW');
  const e = await call('POST', '/api/v1/execute', apiKeyA, { action_id: a.body.action_id });
  responses.push(e.raw);
  assert.equal(e.status, 200);
  assert.equal(upstreamCalls.at(-1)?.auth, `Bearer ${GMAIL_SECRET}`); // the server used it...
  for (const path of ['/api/v1/credentials', '/api/v1/integrations', `/api/v1/sessions/sess_card_search`, '/api/v1/audit-logs?limit=500', '/api/v1/auth/me']) {
    const r = await call('GET', path, ownerA);
    responses.push(r.raw);
  }
  for (const raw of responses) assert.ok(!raw.includes(GMAIL_SECRET), 'upstream token leaked in a response'); // ...but never returned it
});

test('card 2: gmail.send is always REVIEW and cannot execute until an owner/admin approves', async () => {
  for (const variant of ['send', 'SEND', ' send ']) {
    const a = await admit(apiKeyA, `sess_card_send_${variant.trim()}`, variant, { to: 'x@example.com', subject: 's' });
    assert.equal(a.body.decision, 'REVIEW', variant);
  }
  const a = await admit(apiKeyA, 'sess_card_send_flow', 'send', { to: 'x@example.com', subject: 's', body: 'b' });
  const before = upstreamCalls.length;
  const blocked = await call('POST', '/api/v1/execute', apiKeyA, { action_id: a.body.action_id });
  assert.equal(blocked.status, 403);
  assert.equal(upstreamCalls.length, before);
  // card 4: an API key cannot approve
  const keyApprove = await call('POST', `/api/v1/reviews/${a.body.action_id}`, apiKeyA, { decision: 'APPROVE' });
  assert.equal(keyApprove.status, 403);
  // a foreign org's owner cannot approve either
  const foreign = await call('POST', `/api/v1/reviews/${a.body.action_id}`, ownerB, { decision: 'APPROVE' });
  assert.equal(foreign.status, 404);
  const ok = await call('POST', `/api/v1/reviews/${a.body.action_id}`, ownerA, { decision: 'APPROVE' });
  assert.equal(ok.status, 200);
  const run = await call('POST', '/api/v1/execute', apiKeyA, { action_id: a.body.action_id });
  assert.equal(run.status, 200);
  assert.ok(upstreamCalls.at(-1)?.url.endsWith('/messages/send'));
  const dup = await call('POST', '/api/v1/execute', apiKeyA, { action_id: a.body.action_id });
  assert.equal(dup.status, 409);
});

test('card: hard-denied actions are DENY and can never execute', async () => {
  const a = await admit(apiKeyA, 'sess_card_deny', 'bulk_delete');
  assert.equal(a.body.decision, 'DENY');
  const e = await call('POST', '/api/v1/execute', apiKeyA, { action_id: a.body.action_id });
  assert.equal(e.status, 403);
});

test('card 3: agent kill terminates active sessions, is audited, and blocks further execution', async () => {
  const a = await admit(apiKeyA, 'sess_card_kill', 'search', { query: 'q' });
  const keyKill = await call('POST', '/api/v1/agents/agent_sess_card_kill/kill', apiKeyA, {});
  assert.equal(keyKill.status, 403);
  const k = await call('POST', '/api/v1/agents/agent_sess_card_kill/kill', ownerA, { reason: 'card test' });
  assert.equal(k.status, 200);
  assert.equal(k.body.terminated_sessions, 1);
  const logs = db.get().audit_logs.filter((l: any) => l.session_id === 'sess_card_kill' && l.event_type === 'session.terminated');
  assert.equal(logs.length, 1);
  const e = await call('POST', '/api/v1/execute', apiKeyA, { action_id: a.body.action_id });
  assert.equal(e.status, 409);
});

test('card: admit, review, credential access and execution are audited', async () => {
  const types = new Set(db.get().audit_logs.map((l: any) => l.event_type));
  for (const t of ['session.admit_allow', 'session.admit_review', 'session.admit_deny', 'session.review_requested', 'session.review_approved', 'credential.accessed', 'session.execution_started', 'session.execution_succeeded', 'session.terminated']) {
    assert.ok(types.has(t), `missing audit event ${t}`);
  }
});

test('tenant isolation: a non-member X-Organization-Id gives no org context', async () => {
  const r = await call('GET', '/api/v1/audit-logs', ownerB, undefined, { 'X-Organization-Id': orgA });
  assert.equal(r.status, 401); // fails closed: no foreign org context, no data
  const admitForeign = await call('POST', '/api/v1/admit', generateToken({ userId: ownerBId, email: 'o', orgId: orgA }), { project_id: projectA, session_id: 'sess_card_x', tool: 'gmail', action: 'search' });
  assert.equal(admitForeign.status, 403);
});

test('tenant isolation: legacy session, review and audit routes refuse other orgs', async () => {
  assert.equal((await call('GET', `/api/v1/audit-logs?organization_id=${orgA}`, ownerB)).status, 403);
  assert.equal((await call('GET', `/api/v1/sessions?organization_id=${orgA}`, ownerB)).status, 403);
  const list = await call('GET', '/api/v1/sessions', ownerB);
  assert.ok(list.body.every((s: any) => s.organization_id === orgB));
  assert.equal((await call('GET', '/api/v1/sessions/sess_card_search', ownerB)).status, 404);
  assert.equal((await call('POST', '/api/v1/review', ownerB, { session_id: 'sess_card_search', action_id: 'x', error: 'boom' })).status, 404);
  assert.equal((await call('POST', '/api/v1/sessions', ownerB, { project_id: projectA })).status, 404);
  assert.equal((await call('POST', '/api/v1/sessions', ownerB, { organization_id: orgA })).status, 403);
});
