# Hosted database (Neon / Postgres)

Sponsored by CREIGNIFICENT LLC

**Status: code ready, not provisioned.** The Postgres backend is built and tested against a real Postgres 17 (CI service container and a local server). No Neon project or any other hosted database exists yet, and no deployment has `DATABASE_URL` set. Terrence chose Neon on 2026-11-29.

## How the backend is chosen (`server/store.ts`, `chooseBackend`)

| Environment | Backend |
|---|---|
| `DATABASE_URL` set | Postgres (Neon or any Postgres), `server/pgStore.ts` |
| no `DATABASE_URL`, `NODE_ENV=production` | **refuses to start** (fails closed), unless `WARDEN_STORE=sqlite` explicitly asks for single-instance SQLite |
| no `DATABASE_URL`, not production | local SQLite file (`WARDEN_DB_PATH`, default `./data/warden.sqlite`), the default |

`DATABASE_URL` must be `postgres://` or `postgresql://`. In production a non-local host also needs `sslmode=require` (or `verify-ca`/`verify-full`) in the URL; otherwise startup fails (`validateDatabaseUrl`). Neon connection strings include `sslmode=require` already.

On Vercel (`api/[...path].ts`) the database is opened on the first request; if it can't be opened, or a per-request refresh fails, every `/api` call except `/api/health` gets `503 Database unavailable`.

## How it avoids the single-document overwrite problem

The SQLite store keeps the whole state as one JSON document. The Postgres store does not:

- **One row per entity** in `warden_entities (collection, id, data jsonb, version, seq, created_seq, deleted, updated_at)`. Two instances writing different entities (an audit entry here, a new session there) never touch the same row.
- **Only changed entities are written.** Each save diffs the in-memory state against what was last loaded and writes just those rows.
- **Versioned rows with a field-level merge.** If another instance changed the same entity since it was loaded (version mismatch), the fields this instance changed win and every other field is taken from the database. Example: instance A terminates session `s1` while instance B, holding a stale copy, bumps its action counter. The result is `terminated` with B's counter, not either write lost.
- **Writes are serialized** with a transaction-level advisory lock, and every write gets a value from a sequence. Each `/api` request first pulls rows with a newer sequence number (`refreshDb`), so a kill or review decision made on one instance is visible to the next request on any other.
- **Deletes are tombstones** (`deleted = true`) so other instances see them.
- **Audit log is append-only.** Audit rows are never deleted. Memory keeps the newest 2,000 (as before); Postgres keeps the full history.
- **Seeding happens once**, under the lock, only if the table is empty.

What the tests prove (`server/postgresStore.test.ts`, run when `TEST_DATABASE_URL` is set; CI sets it):
two instances writing different entities lose nothing; a kill survives a stale concurrent write; deletes propagate while audit rows stay; full audit history is stored while memory keeps the newest rows; the state is seeded only once; `db.ts` uses Postgres when `DATABASE_URL` is set and a second process reads the first one's audit entry; URL validation.

## Known limits (not hidden)

- **A request acts on state as of its refresh.** Between a request's refresh and its save, another instance can commit a change; the merge keeps both writes, but a decision in that window was made on slightly older data (for example, an admit that lands milliseconds after a kill on another instance).
- **Failed writes are logged, not denied.** Same as SQLite: if a save to Postgres fails, the error is logged and the request still completes. Unsaved entities are retried on the next save from that instance.
- **Everything is loaded into memory** at startup (newest 2,000 audit entries; all other collections in full). Fine for the current scale, not for large tenants.
- **Not load-tested** and not run against Neon itself; only against Postgres 17.
- `bun.lock` was not regenerated for the new `pg` dependency (bun is not used in CI; `npm install` is).

## Steps to go live on Neon (each needs Terrence)

1. Terrence signs in to Neon and creates a project (Neon's free tier is enough to start; check the plan before anything paid).
2. Put the pooled connection string (with `sslmode=require`) into the deployment's environment as `DATABASE_URL`. Never in the repo.
3. Deploy. On first start the app creates the `warden_entities` table and seeds the demo state once (production still needs `DEMO_ADMIN_PASSWORD`/`DEMO_DEV_PASSWORD` and `JWT_SECRET`).
4. Check `/api/health` (`persistence: "postgres"` on the Vercel entry), then run the card's verification points against it.
5. Update `docs/OPERATIONAL_CARD.md` and the governance registry (#51) from "code ready, not provisioned" to provisioned.
