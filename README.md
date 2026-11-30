# WardenAI

**Zero-trust security control plane for autonomous AI agents.**  
Built for **Creignificent LLC**.

> Agent → WardenAI → Policy Decision → Human Review if Needed → Real Tool Execution → Audit Log

WardenAI decides what autonomous agents may do, requires human approval for sensitive actions, keeps upstream credentials inside the trusted control plane, records security-relevant activity, and can terminate compromised agent sessions.

## Security model

- Agents do **not** receive production provider credentials.
- Agents request privileged actions through WardenAI.
- WardenAI returns one of three admission decisions: `ALLOW`, `REVIEW`, or `DENY`.
- `REVIEW` actions cannot execute until an owner/admin approves them.
- `DENY` actions cannot execute.
- WardenAI performs supported provider calls from the server-side execution gateway.
- Every admit, review, credential access, execution result, and kill-switch event is written to the audit log.

## SECURE

- Credentials remain server-side only. Agents never receive provider tokens.
- Deny-by-default for unlisted tools. Explicit allowlist + forced REVIEW for sensitive actions (e.g. gmail.send).
- API keys are developer-scoped and cannot perform owner/admin approvals.
- All security-relevant events (admit, review, execute, kill) are written to the audit log (newest 2,000 entries kept).
- Organization context requires membership; core control-plane, session, review and audit-log routes are scoped to the caller's organization. Other legacy routes are not yet re-verified for tenant isolation.
- Store: Postgres/Neon when `DATABASE_URL` is set (one row per entity, safe for several instances), otherwise a durable local SQLite file (`WARDEN_DB_PATH`, default `./data/warden.sqlite`, single-instance). Production without `DATABASE_URL` refuses to start unless `WARDEN_STORE=sqlite` is set. The Neon backend is code ready, not provisioned (see `docs/HOSTED_DATABASE.md`).

## VERIFY

Verification is evidence, not claims. Minimum checks before treating any path as enforced:

- Confirm an agent request for a blocked tool returns DENY and produces an audit entry.
- Confirm gmail.send returns REVIEW and cannot execute until an owner/admin approves it.
- Confirm a kill-switch call terminates the session and appears in the audit log.
- Confirm no API response ever returns the raw GMAIL_ACCESS_TOKEN or other provider secret.
- Confirm an API key cannot approve a REVIEW action.

A passing local demo is not production verification. Production verification requires a durable store and the checks above against that store.

See `docs/VERIFY_WALKTHROUGH.md` for a concrete step-by-step check on the Gmail send path.

## DOCUMENT

- This README is the public operational summary.
- Full operational card: `docs/OPERATIONAL_CARD.md`
- Verification walkthrough: `docs/VERIFY_WALKTHROUGH.md`
- Hybrid crypto notes (if present): `docs/warden-hybrid-crypto-v1.md`
- Code is the implementation; the operational card + verification walkthrough define the intended trust boundaries.

## Console

The application is organized around the enforcement lifecycle:

- **Agents** — observed autonomous agents and kill controls
- **Policies** — tool, path, domain, session, and sensitive-data rules
- **Sessions** — active and terminated agent sessions
- **Reviews** — human approval queue for privileged actions
- **Integrations** — credential-isolated provider gateways
- **Audit Logs** — request, policy, review, execution, and kill-switch history
- **Credentials** — configuration status only; raw secrets are never displayed
- **Kill Switch** — terminate a session or all active sessions for an agent

## v1 live execution gateway

The first credential proxy is **Gmail**.

Supported server-side actions:

- `gmail.search` / `gmail.list` — allowed when policy permits
- `gmail.read` — allowed when policy permits
- `gmail.send` — automatically classified as `REVIEW`

The Gmail access token is read only by the WardenAI server from `GMAIL_ACCESS_TOKEN`. It is never returned through the agent API.

Other integrations currently appear in the console as planned gateways: Stripe, GitHub, Vercel, Google Drive, and Google Calendar.

## Core API

```text
POST /api/v1/sessions
POST /api/v1/admit
GET  /api/v1/reviews
POST /api/v1/reviews/:actionId
POST /api/v1/execute
POST /api/v1/sessions/:sessionId/terminate
POST /api/v1/agents/:agentId/kill
GET  /api/v1/integrations
GET  /api/v1/credentials
GET  /api/v1/audit-logs
GET  /api/health
```

Protected routes require either a WardenAI user session token or an authorized project API key. API keys are developer-scoped and cannot perform owner/admin approval operations.

## Local development

```bash
cp .env.example .env
npm install
npm run dev
```

Open `http://localhost:3000`.

Local-only seed accounts:

| Email | Environment variable | Local fallback |
|---|---|---|
| `admin@creignificent.local` | `DEMO_ADMIN_PASSWORD` | `ChangeMe-LocalOnly-2026!` |
| `developer@creignificent.local` | `DEMO_DEV_PASSWORD` | `ChangeMe-DevOnly-2026!` |

Do not expose a deployment using the local fallback passwords.

## Production environment

Set these in Vercel before using authentication or sharing the deployment:

```text
JWT_SECRET=32+ random characters
DEMO_ADMIN_PASSWORD=a strong unique password
DEMO_DEV_PASSWORD=a strong unique password
APP_URL=https://your-domain.example
NODE_ENV=production
WARDEN_STORE=sqlite                             # single-instance SQLite in production (or set DATABASE_URL instead)
WARDEN_DB_PATH=/var/lib/warden/warden.sqlite   # durable, writable, not under /tmp
```

For the Gmail gateway:

```text
GMAIL_ACCESS_TOKEN=server-side OAuth token
```

Optional/future integrations use their own server-side secrets such as Stripe credentials.

## Vercel

`vercel.json` builds the Vite frontend and `api/[...path].ts` exports the Express API as a Vercel Function.

Important: state is stored in a local SQLite file at `WARDEN_DB_PATH` (default `./data/warden.sqlite`, using Node's built-in `node:sqlite`, Node 22.13+). It no longer falls back to `/tmp`. With `NODE_ENV=production` the server **refuses to start** if that path is under `/tmp` (or the OS temp dir) or isn't writable. With `NODE_ENV=production` and no `DATABASE_URL`, it also refuses to start unless `WARDEN_STORE=sqlite` says single-instance SQLite is intended. On Vercel the only writable path is `/tmp`, so a production Vercel deployment needs `DATABASE_URL` (Neon/Postgres); without it the API returns 503. That's intentional: it fails closed instead of silently losing audit and kill state.

Outside production, an unwritable default path falls back to a dev-only temp file with a warning, and an existing `data/warden-data.json` from older versions is migrated into SQLite once (the JSON file is left in place).

With `DATABASE_URL` set, state is stored in Postgres (Neon or any Postgres) instead: one row per entity, versioned writes merged field by field, refreshed before each API request, so several instances don't overwrite each other (`docs/HOSTED_DATABASE.md`). This is code ready and tested against Postgres 17, but no Neon database is provisioned yet. Long-lived OAuth credentials still need an encrypted secret/credential store before production customer use.

## Current production boundary

WardenAI now contains a real server-side enforcement path for the Gmail gateway. It does **not** yet force unrelated external agents or tools to route through WardenAI automatically. To receive zero-trust enforcement, agents must be integrated so privileged calls go through the WardenAI API and do not possess upstream credentials themselves.

**Sponsored by CREIGNIFICENT LLC.**
