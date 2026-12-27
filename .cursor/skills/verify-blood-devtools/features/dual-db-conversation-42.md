# Dual-DB Conversation 42

Dual-DB Conversation 42 verifies an integrated HTTP, PostgreSQL 16, SQLite, and `bdev-devtools` collector journey where posting a message to conversation 42 leaves the sidebar row unchanged in the buggy path, updates both tables in the fixed path, isolates concurrent User 2 writes into `observed_during_run`, drops rolled-back writes with zero committed row changes, enforces project-scoped synthetic opt-in with five-layer credential exclusion, and matches live HTTP API, live CLI, and offline `--data-dir` JSON output byte for byte.

## Sub-features

- `conv42-failing-and-fixed-controls` runs `POST /api/conversations/42/messages` through `wrapHttpHandler` against both real PostgreSQL 16 (`sdk/node-pg`) and real SQLite (`node:sqlite` via `sdk/node`), proving the stale-sidebar bug (`messages` committed, zero `sidebar_items` changes, `check.invariant` `row_unchanged` passed with matching SHA-256 digests) and the fixed path (both `messages` and `sidebar_items` committed, `check.invariant` `row_changed` passed with distinct SHA-256 digests).
- `conv42-concurrent-user2-isolation` executes simultaneous writes for User 2 (`conversation_id = 99`) on separate PostgreSQL 16 and SQLite connections during User 1's active run, proving User 2's `db.change` records appear only in `observed_during_run` (`writer_known: false`) with zero false joins into User 1's `attributed_events` or `causal_trees`.
- `conv42-rollback-negative-control` mutates `messages` and `sidebar_items[42]` inside transactions on both engines and rolls back, proving `db.tx` reports `durability: "rolled_back"`, zero `db.change` events commit, and the `row_unchanged` invariant still passes.
- `conv42-synthetic-optin-and-credential-exclusion` launches `bdev-devtools serve` with `--synthetic-opt-in-project proj_conv42 --allow-row-values --allow-http-bodies`, proving approved non-credential columns (`body_preview`, `last_message_id`) appear cleanly for `proj_conv42` while non-opted-in projects remain default-deny and zero credential canaries (`Authorization`, `Cookie`, `password_hash`, `api_key`, JSON `password`) appear in emitted wire batches, PostgreSQL `_bdev_audit.tx_journal`, HTTP API responses, CLI `--json` output, or collector SQLite and WAL files on disk.
- `conv42-http-live-cli-offline-parity` verifies byte-identical JSON across `GET /api/v1/runs/<run_id>/http`, `GET /api/v1/http/<event_id>`, live `bdev-devtools http list` and `http show --json`, and offline `--data-dir` `bdev-devtools http list` and `http show --json` after clean collector shutdown.

## How to get to it (user POV)

- Run the standalone dual-DB scenario directly from the repository root:
  - `node scripts/e2e/phase3-dual-db-conversation42.mjs [--binary <path>] [--out-json <path>]`
- Run it as part of the full verification skill:
  - `.cursor/skills/verify-blood-devtools/scripts/drive.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR" --feature dual-db-conversation-42 --require-pg`
  - `.cursor/skills/verify-blood-devtools/scripts/drive.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR" --feature all --require-pg`

## Driving it with verify-blood-devtools

Preconditions:

- Local PostgreSQL 16 is reachable via `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` or `DATABASE_URL` (default `127.0.0.1:5432`, database `postgres`). The script creates an isolated ephemeral `bdev_pg_test_*` database and drops it in `finally`.
- Node `22`, Blood `0.0.23`, `contracts/validator/node_modules`, and `sdk/node-pg/node_modules` are available.
- A collector instance has been launched with `.cursor/skills/verify-blood-devtools/scripts/launch.mjs --scratch-dir "$SCRATCH_DIR" --evidence-dir "$EVIDENCE_DIR"` and checked with `doctor.mjs` (so `drive.mjs` reuses the compiled `bdev-devtools` binary).

- **Run the dual-DB Conversation 42 feature through `drive.mjs`.** Execute `.cursor/skills/verify-blood-devtools/scripts/drive.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR" --feature dual-db-conversation-42 --require-pg`. Command exits `0` and writes `$EVIDENCE_DIR/dual-db-conversation-42/conversation-42-proof.json` with `ok: true`, `emitted_batches_validated >= 3`, and `collector_loss_ledger.rejected_events == "0"`.
- **Confirm failing and fixed controls on both engines.** Inspect `proofs.failing_control_stale_sidebar` (`pg_messages_committed: true`, `sqlite_messages_committed: true`, `sidebar_changes: 0`, `pg_digests_match: true`, `sqlite_digests_match: true`) and `proofs.fixed_control` (`pg_tables_changed: ["messages", "sidebar_items"]`, `sqlite_tables_changed: ["messages", "sidebar_items"]`, `pg_digests_differ: true`, `sqlite_digests_differ: true`).
- **Confirm concurrent User 2 isolation and rollback negative control.** Inspect `proofs.concurrent_user2_isolation` (`observed_during_run_pg_changes: 2`, `observed_during_run_sqlite_changes: 2`, `zero_false_joins_attributed: true`, `zero_false_joins_causal_trees: true`) and `proofs.rollback_only_negative_control` (`pg_tx_durability: "rolled_back"`, `sqlite_tx_durability: "rolled_back"`, `committed_db_changes: 0`, `row_unchanged_checks_passed: 2`).
- **Confirm five-layer credential exclusion and live/CLI/offline parity.** Inspect `proofs.synthetic_opt_in_and_credential_exclusion` (`wire_batch_hits: 0`, `pg_tx_journal_hits: 0`, `http_api_hits: 0`, `cli_json_hits: 0`, `disk_and_wal_hits: 0`, `default_deny_values_omitted: true`) and `proofs.live_cli_offline_http_parity` (`live_api_eq_live_cli: true` and `live_api_eq_offline_cli: true` for all three runs).
- **Verify post-cleanup evidence survival.** Run `.cursor/skills/verify-blood-devtools/scripts/cleanup.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"` and confirm `$EVIDENCE_DIR/dual-db-conversation-42/conversation-42-proof.json` survives intact with zero lingering PIDs and zero leftover `bdev_pg_test_*` databases.

## Gotchas

- Passing `--require-pg` causes `drive.mjs` to fail immediately if PostgreSQL 16 is unreachable or `sdk/node-pg/node_modules` is missing. Without `--require-pg` under `--feature all`, `drive.mjs` marks PostgreSQL-dependent features explicitly as `skipped` and never reports them as passed.
- Project-scoped synthetic opt-in requires matching configuration on both the collector (`--synthetic-opt-in-project proj_conv42 --allow-row-values --allow-http-bodies`) and the SDK (`syntheticOptIn.projectId = "proj_conv42"`). Mismatched or self-declared `project_id` values fall back to default-deny.
- Always pass `BDEV_BINARY` (or `--binary`) when invoking `phase3-dual-db-conversation42.mjs` in CI so the script reuses the already compiled collector binary instead of rebuilding.
