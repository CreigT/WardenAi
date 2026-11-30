# WardenAI Operational Card
**Zero-trust execution control plane for autonomous AI agents**  
Sponsored by CREIGNIFICENT LLC · Status: Prototype with live Gmail gateway

## Purpose
Decide what an autonomous agent may do before any privileged tool executes. Keep provider credentials inside the control plane. Record every decision. Terminate sessions on demand.

## Trust Boundaries
- Agents never receive production credentials.
- Privileged actions are meant to go through WardenAI. WardenAI only controls the calls agents send to it; it does not intercept agents or tools that call providers directly (see Non-Goals).
- Admission returns exactly one of: ALLOW | REVIEW | DENY.
- REVIEW cannot execute until an owner/admin approves it.
- DENY is blocked.
- Server-side gateway performs the actual provider call. Gmail is the only live provider; any other tool fails at execute with "No credential proxy is implemented".
- All admit, review, credential access, execution, and kill events are audited (`server/cardClaims.test.ts`). In memory the audit log keeps the newest 2,000 entries (`server/auth.ts`, `logAuditEvent`); on SQLite older entries are dropped, on Postgres every audit row is kept (`server/postgresStore.test.ts`).

## Core Flow
Agent → POST /api/v1/admit → Policy decision → (Human review if REVIEW) → POST /api/v1/execute → Audit log  
Kill: POST /api/v1/sessions/:sessionId/terminate or POST /api/v1/agents/:agentId/kill

## Current Enforcement (v1)
- Live gateway: Gmail (search/list/read allowed by policy; send forced to REVIEW)
- Credentials: GMAIL_ACCESS_TOKEN read only by server; never returned to agents
- API keys: developer-scoped; cannot approve REVIEW actions or use the kill switch (owner/admin only)
- REVIEW comes from a fixed list in `server/controlPlaneRoutes.ts` (`classifyPrivilegedAction`): verbs such as send, delete, publish, deploy, pay, transfer. The policy's own `review_tools` / `review_actions` fields are not read by the engine.
- Tenant isolation: a user's organization context (token or `X-Organization-Id`) is set only if they are a member. Admit, execute, reviews, kill, session terminate, the session list/read/create routes, the legacy `/v1/review` route and the audit-log route are scoped to the caller's own organization (`server/cardClaims.test.ts`, `server/sessionTerminate.test.ts`). Other legacy routes (projects, policies, organizations, members, API keys, usage, billing, test runner) have not been re-verified for tenant isolation.
- Database: two backends (`server/store.ts`, `chooseBackend`). With `DATABASE_URL` set: Postgres/Neon, one row per entity with versioned, field-merged writes, safe for several instances (`server/pgStore.ts`, `server/postgresStore.test.ts`). Without it: a durable local SQLite file (`WARDEN_DB_PATH`, default `./data/warden.sqlite`), single-instance; production refuses a `/tmp` or unwritable path (`server/durableStore.test.ts`). Production without `DATABASE_URL` refuses to start unless `WARDEN_STORE=sqlite` is set. **Hosted status: code ready, not provisioned**: no Neon project exists and no deployment has `DATABASE_URL`. Limits are in `docs/HOSTED_DATABASE.md`.

## Explicit Non-Goals (current)
- Does not automatically intercept external agents or tools
- Does not run in production on Vercel yet: without `DATABASE_URL` the production API returns 503 (fails closed). The Postgres backend that would let it run is built but not provisioned
- Does not support production multi-tenant use until durable store + encrypted credential store exist

## Verification Points
All four are automated in `server/cardClaims.test.ts` (`npm test`).
1. Agent cannot obtain upstream token via any API response checked by the test (admit, execute, credentials, integrations, session, audit log, auth/me).
2. gmail.send always returns REVIEW and blocks until approved.
3. Kill endpoint terminates active session and is written to audit log.
4. API key cannot approve a REVIEW action.

## Next Secure Step
Provision Neon and set `DATABASE_URL` (needs Terrence to sign in; steps in `docs/HOSTED_DATABASE.md`), re-verify tenant isolation on the remaining legacy routes, and move long-lived OAuth tokens to an encrypted secret store before any real tenant use.
