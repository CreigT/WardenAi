# Hosted database: what it would take

Sponsored by CREIGNIFICENT LLC

**Status:** not built. WardenAI stores its state in one local SQLite file (`server/store.ts`, `WARDEN_DB_PATH`). Nothing hosted is provisioned or configured.

## Why it isn't a drop-in adapter

1. **Whole-document storage.** `openSqliteStore()` keeps the entire state (users, orgs, sessions, actions, audit log) as one JSON document in one row and rewrites it on every save. On one process that is safe. On several instances (serverless or scaled out) two writers would overwrite each other's changes, including audit entries and kill-switch state. A hosted store needs per-entity tables (or at least a version column with compare-and-swap) before it is safe for more than one instance.
2. **Synchronous load.** `initDb()` loads state synchronously and `api/[...path].ts` calls it at import time. Hosted database clients are asynchronous, so startup has to become `await initDb()` in both `server.ts` and the Vercel entry point.
3. **A real database is needed to test it honestly.** A fake in-process store would only re-test the interface, not the hosted behavior (latency, connection loss, concurrent writers).

## The seam that already exists

`DocumentStore` in `server/store.ts` (`load`, `save`, `close`, `path`) is the one interface the rest of the code uses. A hosted implementation plugs in there.

## Exact steps (each needs Terrence's approval)

1. **Pick and create the database.** Options: Turso (libSQL; its client also opens a local `file:` URL, which allows offline tests), Neon or another Postgres. Creating the account or database is a new service and may cost money; Terrence decides.
2. **Add secrets** to the deployment environment only: `DATABASE_URL` (plus `DATABASE_AUTH_TOKEN` for Turso). Never in the repo.
3. **Code:** add the client dependency, split the document into tables (organizations, members, users, projects, policies, api_keys, sessions, actions, audit_logs), make `initDb` async, and select the hosted store when `DATABASE_URL` is set. Production keeps refusing `/tmp`.
4. **Tests:** run the existing suite against the hosted store, plus a two-writer test that proves no audit entry or kill state is lost.
5. **Update** `docs/OPERATIONAL_CARD.md` and the governance registry (#51) once it is verified.
