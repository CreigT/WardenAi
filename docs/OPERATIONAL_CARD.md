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
- All admit, review, credential access, execution, and kill events are audited (`server/cardClaims.test.ts`). The audit log keeps the newest 2,000 entries; older entries are dropped (`server/auth.ts`, `logAuditEvent`).

## Core Flow
Agent → POST /api/v1/admit → Policy decision → (Human review if REVIEW) → POST /api/v1/execute → Audit log  
Kill: POST /api/v1/sessions/:sessionId/terminate or POST /api/v1/agents/:agentId/kill

## Current Enforcement (v1)
- Live gateway: Gmail (search/list/read allowed by policy; send forced to REVIEW)
- Credentials: GMAIL_ACCESS_TOKEN read only by server; never returned to agents
- API keys: developer-scoped; cannot approve REVIEW actions or use the kill switch (owner/admin only)
- REVIEW comes from a fixed list in `server/controlPlaneRoutes.ts` (`classifyPrivilegedAction`): verbs such as send, delete, publish, deploy, pay, transfer. The policy's own `review_tools` / `review_actions` fields are not read by the engine.
- Tenant isolation: a user's organization context (token or `X-Organization-Id`) is set only if they are a member. Admit, execute, reviews, kill, session terminate, the session list/read/create routes, the legacy `/v1/review` route and the audit-log route are scoped to the caller's own organization (`server/cardClaims.test.ts`, `server/sessionTerminate.test.ts`). Other legacy routes (projects, policies, organizations, members, API keys, usage, billing, test runner) have not been re-verified for tenant isolation.
- Database: durable local SQLite file (`WARDEN_DB_PATH`, default `./data/warden.sqlite`, `server/store.ts`). Production refuses a `/tmp` or unwritable path (`server/durableStore.test.ts`). Single-instance only; a hosted database is still required for serverless (Vercel) or multi-instance tenant use. What that needs is in `docs/HOSTED_DATABASE.md`; nothing hosted is built or provisioned.

## Explicit Non-Goals (current)
- Does not automatically intercept external agents or tools
- Does not run in production on Vercel: the only writable path there is `/tmp`, so the production store refuses to start (fails closed) until a hosted database exists
- Does not support production multi-tenant use until durable store + encrypted credential store exist

## Verification Points
All four are automated in `server/cardClaims.test.ts` (`npm test`).
1. Agent cannot obtain upstream token via any API response checked by the test (admit, execute, credentials, integrations, session, audit log, auth/me).
2. gmail.send always returns REVIEW and blocks until approved.
3. Kill endpoint terminates active session and is written to audit log.
4. API key cannot approve a REVIEW action.

## Next Secure Step
Build the hosted store described in `docs/HOSTED_DATABASE.md` (needs Terrence's choice of provider), re-verify tenant isolation on the remaining legacy routes, and move long-lived OAuth tokens to an encrypted secret store before any real tenant use.
