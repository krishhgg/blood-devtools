# PostgreSQL 16 inspector

The PostgreSQL 16 inspector records transaction summaries (`db.tx`), scrubbed queries (`db.query`), transactional row changes (`db.change`), and explicit before-and-after row invariant checks (`check.invariant`) from real PostgreSQL 16 databases while isolating external concurrent writers as `observed_during_run` and blocking raw credentials before they reach the audit journal table or collector storage.

## Sub-features

- `pg-tx-folding` (`pkg/dbdiff_pg/pg_tx.blood`, pure `caps: []`) folds PostgreSQL `BEGIN`, `COMMIT`, `ROLLBACK`, autocommit DML, nested and repeated same-name savepoints, deferred constraint failures, `COMMIT` returning command tag `ROLLBACK`, ambiguous commits (`durability: "unknown"`), confirmed commits with missing journal evidence (`durability: "committed"`, `completeness: "partial"`), primary-key updates with old-to-new key continuity, foreign-key `ON DELETE CASCADE`, per-table coverage gaps (`TRUNCATE`, DDL, untracked or unsupported tables), and before-and-after row invariant checks (`row_unchanged`, `row_changed`) into contract-validated envelopes and `bdev.store_api` views.
- `pg-transactional-journal` (`sdk/node-pg/src/journal.mjs`) installs `_bdev_audit.tx_journal` and `_bdev_audit.tx_truncate_events` written by PL/pgSQL triggers inside the application transaction, correlated strictly via transaction-local `SELECT set_config('bdev.tx_id', ..., true)` and `set_config('bdev.run_id', ..., true)`, with pre-journal default-deny column filtering that excludes unapproved columns and credential columns (`password`, `token`, `secret`, `api_key`, etc.) before rows enter `tx_journal`.
- `pg-pool-and-commit-verification` (`sdk/node-pg/src/adapter.mjs`) wraps `pg.Pool` and `pg.Client` checkouts in isolated per-checkout facades so 1-connection pool reuse leaks zero transaction or run state, discards broken or failed-cleanup connections via `rawClient.release(err)`, drops PostgreSQL error `DETAIL` by default, verifies the PostgreSQL `COMMIT` command tag, and isolates external concurrent writers as `observed_during_run`.
- `pg-row-invariants` (`sdk/node-pg/src/invariants.mjs`) captures SHA-256 before-and-after row digests from PostgreSQL 16 and emits `check.invariant` envelopes (`row_unchanged`, `row_changed`) without leaking raw column values.

## How to get to it (user POV)

- Import `createPostgresInspector` and `verifyPgRowInvariant` from `sdk/node-pg/src/index.mjs` alongside `createDevToolsClient` from `sdk/node/src/index.mjs` (keeping base `sdk/node/` at zero external dependencies).
- Call `await inspector.install()` and `await inspector.trackTable({ table, approvedColumns })` on a PostgreSQL 16 pool, then execute queries through `inspector.withTransaction(...)`, `inspector.connect()`, or `inspector.query(...)` inside `client.withContext(...)`.
- Post emitted envelopes to `POST /v1/bdev/events` with `producer.token` and inspect attributed events alongside `observed_during_run` activity through `GET /v1/admin/runs/<run_id>` and `GET /v1/admin/events?run_id=<run_id>` with `admin.token`.
- Run the pure Blood folding tests with `BLOOD_NO_VERDICT_CACHE=1 blood test pkg/dbdiff_pg/` and the real PostgreSQL 16 adapter and collector E2E tests with `npm test` inside `sdk/node-pg/`.

## Driving it with verify-blood-devtools

Preconditions:

- Local PostgreSQL 16 server is reachable via standard `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` or `DATABASE_URL` (default `127.0.0.1:5432`, database `postgres`), and tests create and drop isolated ephemeral databases (`bdev_pg_test_*`) without touching other databases.
- Node `22` and Blood `0.0.23` are available, and `contracts/validator/node_modules` and `sdk/node-pg/node_modules` are installed (`npm ci --ignore-scripts`).
- Optionally launch a collector instance with `.cursor/skills/verify-blood-devtools/scripts/launch.mjs --scratch-dir "$SCRATCH_DIR" --evidence-dir "$EVIDENCE_DIR"` and reuse its compiled binary via `BDEV_BINARY`.

- **Verify pure Blood PostgreSQL transaction folding and lint gate.** Run `BLOOD_NO_VERDICT_CACHE=1 blood test pkg/dbdiff_pg/ && blood lint --json pkg/dbdiff_pg/`. All 8 tests in `pkg/dbdiff_pg/pg_tx_tests.blood` execute uncached and pass, and `blood lint` returns `count: 0`.
- **Verify real PostgreSQL 16 adapter edge cases and schema parity.** Inside `sdk/node-pg/`, run `node --test test/postgres-inspector.test.mjs`. Every test creates an isolated ephemeral PostgreSQL 16 database, drops it in teardown, and validates every emitted batch and envelope against Draft 2020-12 JSON Schema and Blood semantic invariants:
  1. Cross-layer PK digest parity across PostgreSQL 16 `_bdev_audit.compute_pk_digest`, `sdk/node-pg`, and `bdev.dbdiff_pg`.
  2. 1-connection pool reuse (`max: 1`) across distinct runs, zero leaked transaction-local `bdev.*` GUCs on reuse, failed cleanup via `pg_terminate_backend`, and discard of the broken connection before the next request runs cleanly on a fresh backend PID.
  3. Nested and repeated same-name savepoints (`SAVEPOINT s1` -> `SAVEPOINT s1` -> `SAVEPOINT s2` -> `ROLLBACK TO SAVEPOINT s1` -> `RELEASE SAVEPOINT s1` -> `RELEASE SAVEPOINT s1`, plus release-then-outer-rollback) discarding rolled-back mutations and preserving surviving outer mutations.
  4. Autocommit DML, foreign-key `ON DELETE CASCADE` (`via_cascade_or_trigger: true`), primary-key `UPDATE` (`primary_key_changed: true` with `old_primary_key_digest`), untracked and primary-keyless unsupported tables, and `TRUNCATE ... CASCADE` coverage gaps.
  5. Explicit before-and-after `row_unchanged` and `row_changed` invariant proofs (`check.invariant`).
- **Verify negative controls against real PostgreSQL 16.** Confirm the suite proves all five negative controls:
  1. `DEFERRABLE INITIALLY DEFERRED` constraint failure at `COMMIT` and aborted-transaction `COMMIT` returning command tag `ROLLBACK` both emit `db.tx` with `durability: "rolled_back"`, zero `db.change` events, and zero PostgreSQL `DETAIL` bytes.
  2. Ambiguous commit (mid-commit connection disconnect) emits `db.tx` with `outcome: "ambiguous_commit"`, `durability: "unknown"`, `completeness: "partial"`, zero committed `db.change` events, and discards the broken connection.
  3. Confirmed `COMMIT` followed by journal read failure emits `db.tx` with `outcome: "committed_journal_missing"`, `durability: "committed"`, `completeness: "partial"`, `journal_vs_session_disagreement: true`, and explicit partial `table_coverage`.
  4. Concurrent external writer on an uninstrumented PostgreSQL connection during an active run emits unattributed `db.change` (`run_id` and `trace_id` absent, distinct `pgxid_*` and `pgpid_*`) rather than misattributing the write to the active run or transaction.
  5. Pre-journal default-deny writes zero raw unapproved columns and zero credential columns (`password_hash`, `api_key`, JSON `password`) into PostgreSQL `_bdev_audit.tx_journal` itself, even under project-scoped synthetic opt-in and even if credential columns are forcibly written into `_bdev_audit.tracked_tables`.
- **Verify end-to-end ingest into compiled `bdev-devtools` binary and zero disk/WAL leaks.** Inside `sdk/node-pg/`, run `node --test test/collector-e2e.test.mjs` (passing `BDEV_BINARY` to reuse a built binary). Confirm `POST /v1/bdev/events` accepts all PostgreSQL events with `rejected_events: 0`, `GET /v1/admin/runs/run_pg_e2e_01` lists `db.tx`, `db.query`, `db.change`, and passing `row_unchanged` `check.invariant` in `attributed_events`, places the concurrent external writer strictly in `observed_during_run` with `attribution: "observed_during_run"`, and leaves zero `CANARY_PG_E2E_` bytes in API responses, SQLite database files, or WAL files on disk.

## Gotchas

- Never use `set_config('bdev.*', ..., false)` (session-scoped); only transaction-local `set_config(..., true)` guarantees PostgreSQL clears correlation state across 1-connection pool reuse, rollbacks, and savepoints.
- PostgreSQL returns command tag `ROLLBACK` without throwing an error when `COMMIT` runs on an already aborted transaction; inspecting `result.command === "COMMIT"` prevents false committed durability claims.
- `TRUNCATE` bypasses `FOR EACH ROW` triggers; row-level diff completeness drops to `partial` whenever `TRUNCATE` or untracked/unsupported table writes occur in a transaction.
- Base `sdk/node/package.json` must remain dependency-free; `pg` and its lockfile live exclusively in `sdk/node-pg/`.
