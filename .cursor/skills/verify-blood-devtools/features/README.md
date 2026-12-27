# Blood DevTools verification map

This directory is the maintained source for verifying the user-visible behavior of Blood DevTools across the `bdev-devtools` CLI, loopback HTTP collector, SQLite store, and Node SDK (`sdk/node`). Read this index before driving the app, then follow the matching feature file as the recipe.

## Baseline preconditions

- Launch `bdev-devtools serve` from a fresh empty `--data-dir` inside a disposable scratch directory (`SCRATCH_DIR=/tmp/bdev-verify-scratch-$RUN_ID`) with `--host 127.0.0.1 --port 0 --ready-file "$SCRATCH_DIR/ready-1.json"`.
- Place proof artifacts in a separate evidence directory (`EVIDENCE_DIR=/tmp/bdev-verify-evidence-$RUN_ID`) outside `SCRATCH_DIR` so cleanup never removes proof files.
- Ensure Blood `0.0.23` (`blood` on `PATH`, `$BLOOD_BIN`, or `$HOME/.blood/bin/blood`), Node `22`, and pinned dependencies in `contracts/validator` and `sdk/node-pg` (`npm ci --ignore-scripts`) are available. For PostgreSQL 16 features (`postgres-inspector` and `dual-db-conversation-42`), ensure local PostgreSQL 16 is reachable and pass `--require-pg` to `drive.mjs` to enforce failure if PostgreSQL is unreachable.
- Run `.cursor/skills/verify-blood-devtools/scripts/doctor.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"` and require `ok: true`, `healthz_ok: true`, `admin_auth_ok: true`, `store_ready: true`, `schema_version: "1.0.0-rc1"`, and `redaction_mode: "default_deny"`.
- Never drive a collector instance that was not started by the current verification run.

## Driving conventions

- Start each recipe from the verified baseline state unless its preconditions state otherwise.
- Drive the real compiled `bdev-devtools` binary, real loopback HTTP endpoints, real SQLite/WAL files, and real `sdk/node` exports. Do not substitute mocks for the collector or store.
- Treat quoted flags, routes, headers, and expected status codes as literal.
- Run the 4 executable entry scripts (`launch.mjs`, `doctor.mjs`, `drive.mjs`, `cleanup.mjs`, mode `0755`) under `.cursor/skills/verify-blood-devtools/scripts/`, which share the `0644` library module `lib.mjs`.
- Run cleanup after every pass and every failure, killing only the recorded PIDs from `$SCRATCH_DIR/instance.json` and keeping `$EVIDENCE_DIR` intact.

## Proof and skip reporting

- Capture the action, the resulting CLI or HTTP response and exit code, and on-disk side effects (including raw SQLite and WAL byte scans when proving redaction or physical deletion).
- Prove both known-good behavior and negative controls for every mapped feature.
- Never write raw `producer.token` or `admin.token` values into proof files, terminal transcripts, or git commits.
- Record the feature ID and entry points exercised in every summary artifact.
- Report any unreachable path with the attempted command and missing precondition. Do not claim a skipped entry point passed through a different route.
- Never weaken a journey, assertion, or negative control to make a check pass.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses four H2 sections in this exact order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify-blood-devtools` starts with `Preconditions:` and uses labeled bullets pairing each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep internal implementation details out of the map. Name user paths, stable CLI flags, HTTP routes, headers, required state, commands, and observable proof.

## Features

Update this index and the matching feature file in the same PR whenever you add, change, or remove a user-visible feature in Blood DevTools.

| Feature | Status | Scope covered |
| --- | --- | --- |
| [Collector lifecycle and auth](./collector-lifecycle-and-auth.md) | Covered | Ephemeral loopback launch, `0600` role-separated tokens, `/healthz`, `doctor`, `401`/`403`/`413` security gates, offline `--data-dir` queries, and restart persistence |
| [Ingest and attribution](./ingest-and-attribution.md) | Covered | Concurrent same-route SDK isolation, durable `ingest_seq` parity, composite `(project_id, fork_id, run_id)` scopes, `observed_during_run`, late carrier conflicts, 12-case OTLP ingest (`10` deduplicated records), and OTLP-only `run_sdk_01` `generic_records` |
| [Redaction, export, and deletion](./redaction-export-and-deletion.md) | Covered | Default-deny redaction (including PG embedded-quote diagnostics and free-text relative URLs), self-declared `project_id` opt-in rejection, `X-Bdev-Export-*` headers, sanitized JSON and JSONL export, physical deletion, live and post-restart deleted-run retransmission refusal, and raw SQLite/WAL byte scans |
| [Fail-open Node SDK](./fail-open-node-sdk.md) | Covered | `BDEV_MODE=off`, invalid mode fallback, `BDEV_MODE=null_sink` zero-network pipeline, and `BDEV_MODE=full` collector-down `200 OK` fail-open |
| [HTTP and DB evidence contract](./http-and-db-evidence-contract.md) | Covered | Nullable `status_code` on cancelled/failed HTTP requests, redirect hops, SSE streaming, `db.tx` context inheritance and savepoints, `db.change` and `db.snapshot_diff` extensions, structured JSON credential scrubbing under synthetic opt-in, and negative semantic controls |
| [HTTP inspector](./http-inspector.md) | Covered | `GET /api/v1/runs/<run_id>/http`, `GET /api/v1/http/<event_id>`, `bdev-devtools http list` and `http show` live/CLI/offline byte-for-byte parity, overlapping same-route isolation, nullable `status_code` on abort/timeout/errors, redirected SSE capture, and auth/Host/Origin/404 controls |
| [PostgreSQL 16 inspector](./postgres-inspector.md) | Covered | Real PostgreSQL 16 ephemeral `bdev_pg_test_*` testing via `sdk/node-pg`, transactional `_bdev_audit.tx_journal` with pre-journal credential exclusion, `SAVEPOINT`/`ROLLBACK TO`/`RELEASE`, rollback durability, `row_unchanged`/`row_changed` invariants, and external concurrent writer `observed_during_run` isolation |
| [SQLite inspector](./sqlite-inspector.md) | Covered | Node 22 `node:sqlite` pre-commit binary changeset capture via `sdk/node/src/index.mjs`, Connection B overwrite isolation, opt-in `TEMP` trigger dual-source disagreement under `recursive_triggers=0`, rowid-only no-PK coverage gaps, noncausal `snapshot_diff`, default-deny privacy, and zero disk/WAL canaries |
| [Dual-DB Conversation 42](./dual-db-conversation-42.md) | Covered | Integrated HTTP + PostgreSQL 16 + SQLite + compiled collector journey proving stale-sidebar failing control, fixed control, concurrent User 2 `observed_during_run` isolation on both DBs, rollback-only negative control, project-scoped synthetic opt-in with five-layer credential exclusion, and live/CLI/offline HTTP parity |
