---
name: verify-blood-devtools
description: "End-to-end verification for Blood DevTools across the bdev-devtools CLI, loopback HTTP collector, SQLite store, Node SDK (sdk/node), HTTP inspector, SQLite inspector, PostgreSQL 16 inspector (sdk/node-pg), and dual-DB Conversation 42 scenario. Run on every PR or edit that changes user-visible behavior in apps/bdev/, sdk/node/, sdk/node-pg/, pkg/inspect/, pkg/dbdiff_pg/, pkg/dbdiff_sqlite/, pkg/otlp/, pkg/store/, pkg/store_api/, pkg/redact/, pkg/linkage/, or pkg/contract/."
---

# End-to-end verification for Blood DevTools

This skill launches a real compiled `bdev-devtools` binary against a fresh empty `--data-dir`, checks instance health, drives user-facing CLI, HTTP collector, and Node SDK flows with known-good and negative controls, inspects raw SQLite and WAL files on disk, and cleans up only the processes and scratch state started by the run while keeping proof artifacts intact.

## When to run this skill

Run this skill before opening or updating any PR that changes user-visible behavior in `apps/bdev/`, `sdk/node/`, `pkg/otlp/`, `pkg/store/`, `pkg/store_api/`, `pkg/redact/`, `pkg/linkage/`, or `pkg/contract/`.

Read the feature map index in [features/README.md](./features/README.md) before driving the collector so every relevant entry point and negative control is covered. Update the feature map in the same PR whenever you add, change, or remove a user-visible feature.

## Launch

Build `bdev-devtools` from the repository root and start `bdev-devtools serve` from a fresh empty `--data-dir` with `--host 127.0.0.1 --port 0 --ready-file <path>`. Each run gets its own scratch directory, SQLite database, token files, and ephemeral loopback port, so multiple verification runs can execute side by side without interfering.

Keep the scratch directory and the evidence directory strictly separate so cleanup never deletes proof files:

```bash
RUN_ID="run-$(date +%Y%m%d-%H%M%S)-$$"
SCRATCH_DIR="/tmp/bdev-verify-scratch-${RUN_ID}"
EVIDENCE_DIR="/tmp/bdev-verify-evidence-${RUN_ID}"
```

### Direct build and start commands

```bash
BLOOD_BIN="${BLOOD_BIN:-$(command -v blood || printf '%s/.blood/bin/blood' "$HOME")}"
mkdir -p "$SCRATCH_DIR/bin" "$SCRATCH_DIR/data" "$EVIDENCE_DIR"

"$BLOOD_BIN" build bdev.app.main --db "$SCRATCH_DIR/blood-build.db" -o "$SCRATCH_DIR/bin/bdev-devtools"

"$SCRATCH_DIR/bin/bdev-devtools" serve \
  --data-dir "$SCRATCH_DIR/data" \
  --host 127.0.0.1 \
  --port 0 \
  --ready-file "$SCRATCH_DIR/ready-1.json" \
  --max-age-seconds 315360000 \
  >"$SCRATCH_DIR/collector-1.stdout.log" \
  2>"$SCRATCH_DIR/collector-1.stderr.log" &
COLLECTOR_PID=$!
```

### Helper command

```bash
.cursor/skills/verify-blood-devtools/scripts/launch.mjs \
  --scratch-dir "$SCRATCH_DIR" \
  --evidence-dir "$EVIDENCE_DIR"
```

Pass `--binary /path/to/bdev-devtools` (or set `BDEV_BINARY`) to reuse an already compiled binary instead of rebuilding.

### Readiness criterion

A collector instance is ready only when all of these conditions pass, not merely when a TCP socket opens:

1. `--ready-file` exists and contains valid JSON with `"ready": true`, a loopback `listen_addr` (`127.0.0.1:<port>`), `db_path`, `db_generation`, and `version`.
2. Collector stdout emitted one readiness JSON line matching `--ready-file`, and neither stdout, stderr, nor `--ready-file` contains the producer or admin token.
3. Both `$SCRATCH_DIR/data/producer.token` and `$SCRATCH_DIR/data/admin.token` exist, are `0600` on POSIX, contain distinct 64-character lowercase hex strings, and are regular files.
4. `bdev-devtools doctor --url "$URL" --token-file "$SCRATCH_DIR/data/admin.token" --json` exits `0` and reports `"ok": true`, `"healthz_ok": true`, `"admin_auth_ok": true`, `"store_ready": true`, `"service": "bdev-devtools"`, `"schema_version": "1.0.0-rc1"`, and `"redaction_mode": "default_deny"`.

`launch.mjs` checks all four criteria before writing `$SCRATCH_DIR/instance.json` and `$EVIDENCE_DIR/launch.json`. If launch fails at any step, `launch.mjs` kills the spawned collector PID so no process is stranded.

### Teardown

Always stop the instance using the PID-safe procedure in [Cleanup](#cleanup) after both passing and failing runs.

## Doctor

Run one read-only check before driving features or whenever an error occurs:

```bash
.cursor/skills/verify-blood-devtools/scripts/doctor.mjs \
  --state "$SCRATCH_DIR/instance.json" \
  --evidence-dir "$EVIDENCE_DIR"
```

Direct CLI check against a known URL and admin token file:

```bash
"$SCRATCH_DIR/bin/bdev-devtools" doctor \
  --url "$URL" \
  --token-file "$SCRATCH_DIR/data/admin.token" \
  --json
```

`doctor.mjs` performs no mutations and confirms:

1. The PID recorded in `$SCRATCH_DIR/instance.json` is alive and its command line matches the recorded binary path, `serve`, and `--data-dir`.
2. `producer.token` and `admin.token` exist with mode `0600`, 64 hex characters, and distinct values.
3. `GET /healthz` returns HTTP `200` with exactly `{ "ok": true, "service": "bdev-devtools", "schema_version": "1.0.0-rc1" }` and zero paths, counts, or tokens.
4. `bdev-devtools doctor --json` exits `0` with `ok: true`, `healthz_ok: true`, `admin_auth_ok: true`, `store_ready: true`, matching `version`, and `redaction_mode: "default_deny"`.
5. Collector stdout and stderr logs contain zero raw bearer token bytes.

## Drive

Drive one mapped feature or all nine mapped features through the real binary, loopback HTTP endpoints, OTLP fixtures (`pkg/otlp/fixtures/`), `sdk/node`, `node:sqlite`, and `sdk/node-pg` against PostgreSQL 16:

```bash
.cursor/skills/verify-blood-devtools/scripts/drive.mjs \
  --state "$SCRATCH_DIR/instance.json" \
  --evidence-dir "$EVIDENCE_DIR" \
  --feature all \
  --require-pg
```

Pass `--require-pg` whenever local PostgreSQL 16 is expected (including CI) so unreachable PostgreSQL 16 fails loudly instead of being recorded as skipped. Without `--require-pg`, unreachable PostgreSQL 16 marks `postgres-inspector` and `dual-db-conversation-42` explicitly as `skipped` in `drive-summary.json` and sets `all_features_passed: false`.

To drive a single feature independently, set `--feature` to one of:

- `collector-lifecycle-and-auth`
- `ingest-and-attribution`
- `redaction-export-and-deletion`
- `fail-open-node-sdk`
- `http-and-db-evidence-contract`
- `http-inspector`
- `sqlite-inspector`
- `postgres-inspector`
- `dual-db-conversation-42`

### Direct CLI and HTTP recipes

Use these exact commands when driving or inspecting a live instance manually (`URL` and `ADMIN_TOKEN_FILE` come from `$SCRATCH_DIR/instance.json`):

```bash
# Live CLI queries
"$BIN" status --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json
"$BIN" runs --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json
"$BIN" run "$RUN_ID" --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json
"$BIN" http list --run "$RUN_ID" --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json
"$BIN" http show "$EVENT_ID" --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json
"$BIN" export --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --format json --out "$EVIDENCE_DIR/export.json" --json
"$BIN" delete --run-id "$RUN_ID" --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json
"$BIN" shutdown --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json

# Offline CLI queries while collector is stopped
"$BIN" status --data-dir "$SCRATCH_DIR/data" --json
"$BIN" runs --data-dir "$SCRATCH_DIR/data" --json
"$BIN" run "$RUN_ID" --data-dir "$SCRATCH_DIR/data" --json
"$BIN" http list --run "$RUN_ID" --data-dir "$SCRATCH_DIR/data" --json
"$BIN" http show "$EVENT_ID" --data-dir "$SCRATCH_DIR/data" --json
"$BIN" export --data-dir "$SCRATCH_DIR/data" --format jsonl --out "$EVIDENCE_DIR/export.jsonl" --json
```

Direct HTTP endpoints:

- Public liveness (`Host` and `Origin` still enforced): `GET /healthz`
- Producer bearer token routes: `POST /v1/bdev/events`, `POST /v1/traces`, `POST /v1/logs`, `POST /v1/metrics`
- Admin bearer token routes: `GET /v1/admin/status`, `GET /v1/admin/runs`, `GET /v1/admin/runs/<run_id>`, `GET /v1/admin/events`, `POST /v1/admin/conflicts`, `POST /v1/admin/delete`, `POST /v1/admin/export`, `POST /v1/admin/shutdown`, `GET /api/v1/runs/<run_id>/http`, `GET /api/v1/http/<event_id>`
- Node SDK exports (`sdk/node/src/index.mjs`): `BDEV_MODE=full`, `BDEV_MODE=null_sink`, `BDEV_MODE=off`, HTTP instrumentation (`wrapHttpHandler`, `instrumentedFetch`), and SQLite inspector (`createSqliteInspector`, `inspectSqliteSchema`, `captureSqliteSnapshot`, `diffSqliteSnapshots`, `decodeSqliteChangeset`, `computePrimaryKeyDigest`)
- PostgreSQL 16 adapter (`sdk/node-pg/src/index.mjs`): `createPostgresInspector`, `verifyPgRowInvariant`, `computePgPkDigest`

See the feature map files in [features/](./features/README.md) for the exact preconditions, step-by-step commands, observable end states, and gotchas for each feature.

## Evidence

Store all proof artifacts in `--evidence-dir`, outside `--scratch-dir` (for example `/tmp/bdev-verify-evidence-<run-id>/`). The helper scripts abort immediately if `--evidence-dir` equals, lives inside, or contains `--scratch-dir`.

### Proof standards

1. **Real binary and real SQLite/WAL storage.** Drive the compiled `bdev-devtools` binary and its SQLite database files on disk. Do not mock the collector, redaction boundary, or store.
2. **Action, output, and on-disk side effects.** Record the command or request, the CLI or HTTP response and status code, and raw byte scans over every non-token file in `--data-dir` (`bdev.sqlite`, `bdev.sqlite-wal`, `bdev.sqlite-shm`).
3. **Never write raw tokens into evidence.** Record token permissions, lengths, and distinctness checks, never raw `producer.token` or `admin.token` values.
4. **Known-good and negative controls are both required.** A verification pass is incomplete unless it proves both working paths and every relevant negative control:
   - Missing or invalid bearer token returns `401` with `WWW-Authenticate: Bearer`.
   - Wrong-role bearer token returns `403` (producer token rejected on `/v1/admin/*`; admin token rejected on `/v1/bdev/events`, `/v1/traces`, `/v1/logs`, and `/v1/metrics`).
   - Spoofed `Host` header returns `403`, including on `GET /healthz`.
   - Cross-site `Origin` header returns `403`, including on `GET /healthz` and `GET /v1/admin/status`.
   - Unscoped concurrent activity appears in `observed_during_run` with `attribution: "observed_during_run"` and never in `attributed_events`.
   - Late carrier conflict posted to `POST /v1/admin/conflicts` moves the event to `conflicting_events` with `attribution: "conflicting"` and removes it from `attributed_events`.
   - Self-declared `project_id` in telemetry fails to unlock synthetic opt-in (`body_omitted: true`, `synthetic_payload_allowed: false`, `params_omitted: true`, and zero secret canaries in API responses, exports, or SQLite/WAL files).
   - Collector-down fail-open keeps an instrumented `BDEV_MODE=full` Node HTTP app returning `200 OK` without stalling, while `BDEV_MODE=off` and `BDEV_MODE=null_sink` send zero network records.
5. **Never weaken a check.** If the app fails a mapped journey or control, report the exact failing command and counterexample instead of relaxing assertions.

### Expected evidence layout

After a full run and cleanup, `--evidence-dir` holds:

- `launch.json`
- `doctor.json`
- `drive-summary.json`
- `collector-lifecycle-and-auth/security-controls.json`
- `collector-lifecycle-and-auth/restart-and-offline.json`
- `ingest-and-attribution/run-a.json`
- `ingest-and-attribution/run-b.json`
- `ingest-and-attribution/ingest-seq-parity.json`
- `ingest-and-attribution/composite-run-scopes.json`
- `ingest-and-attribution/run-a-after-conflict.json`
- `ingest-and-attribution/otlp-ingest.json`
- `redaction-export-and-deletion/self-declared-optin-check.json`
- `redaction-export-and-deletion/export-bundle.json`
- `redaction-export-and-deletion/export.jsonl`
- `redaction-export-and-deletion/disk-canary-scan.json`
- `redaction-export-and-deletion/delete-proof.json`
- `fail-open-node-sdk/sdk-modes-and-fail-open.json`
- `http-and-db-evidence-contract/contract-and-evidence.json`
- `http-inspector/http-inspector-proof.json`
- `sqlite-inspector/sqlite-inspector-proof.json`
- `postgres-inspector/postgres-inspector-proof.json` (or `postgres-inspector-skipped.json` only when `--require-pg` is omitted and PostgreSQL 16 is unreachable)
- `dual-db-conversation-42/conversation-42-proof.json` (or `conversation-42-skipped.json` only when `--require-pg` is omitted and PostgreSQL 16 is unreachable)

## Cleanup

Stop only the exact PIDs started by this run, delete `$SCRATCH_DIR`, and keep `$EVIDENCE_DIR` untouched:

```bash
.cursor/skills/verify-blood-devtools/scripts/cleanup.mjs \
  --state "$SCRATCH_DIR/instance.json" \
  --evidence-dir "$EVIDENCE_DIR"
```

Cleanup rules:

1. Never run `pkill`, `killall`, or any pattern-based process kill. Signal only the exact PIDs recorded in `$SCRATCH_DIR/instance.json` after verifying their command line matches the recorded binary path, `serve`, and `--data-dir`.
2. Attempt graceful `bdev-devtools shutdown --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json` first, wait for the recorded PID to exit, and fall back to `SIGTERM` then `SIGKILL` strictly on that recorded PID only if graceful shutdown does not complete.
3. Verify every PID in `pid_history` has exited (`kill -0` fails with `ESRCH`).
4. Remove `$SCRATCH_DIR` (including `--data-dir`, ready files, logs, temporary build database, and `instance.json`).
5. Confirm `$EVIDENCE_DIR` still exists and retains every captured artifact.
6. Run cleanup after failed runs as well so broken attempts never strand collector processes or ports.
7. Never commit `/tmp` evidence artifacts to git. Remove temporary `/tmp` evidence only after you have inspected it and recorded the results in your report.

## Helpers

`.cursor/skills/verify-blood-devtools/scripts/` contains 4 executable entry scripts (`launch.mjs`, `doctor.mjs`, `drive.mjs`, `cleanup.mjs`, mode `0755`) plus 1 shared library module (`lib.mjs`, mode `0644`), all written in Node 22 ESM with zero external npm dependencies:

| Script | Purpose | Exact invocation |
| --- | --- | --- |
| `scripts/launch.mjs` | Executable (`0755`): build (if needed), start detached collector from empty `--data-dir` on `--port 0`, verify ready JSON, tokens, and `doctor --json`, write `instance.json` and `launch.json` | `.cursor/skills/verify-blood-devtools/scripts/launch.mjs --scratch-dir "$SCRATCH_DIR" --evidence-dir "$EVIDENCE_DIR" [--binary <path>]` |
| `scripts/doctor.mjs` | Executable (`0755`): read-only check of recorded PID, token file modes, `/healthz`, `bdev-devtools doctor --json`, and zero token leaks | `.cursor/skills/verify-blood-devtools/scripts/doctor.mjs --state "$SCRATCH_DIR/instance.json" [--evidence-dir "$EVIDENCE_DIR"]` |
| `scripts/drive.mjs` | Executable (`0755`): drive one mapped feature or `all` (with optional `--require-pg`) with known-good and negative controls, writing proof artifacts to `--evidence-dir` | `.cursor/skills/verify-blood-devtools/scripts/drive.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR" --feature <name\|all> [--require-pg]` |
| `scripts/cleanup.mjs` | Executable (`0755`): gracefully stop or kill only recorded PIDs, remove `$SCRATCH_DIR`, and verify `$EVIDENCE_DIR` survived intact | `.cursor/skills/verify-blood-devtools/scripts/cleanup.mjs --state "$SCRATCH_DIR/instance.json" [--evidence-dir "$EVIDENCE_DIR"]` |
| `scripts/lib.mjs` | Shared library module (`0644`): process, HTTP, raw TCP, token check, and SQLite/WAL byte-scan helpers | Imported internally by the 4 executable entry scripts |

### Full copy-pasteable verification run

```bash
RUN_ID="run-$(date +%Y%m%d-%H%M%S)-$$"
SCRATCH_DIR="/tmp/bdev-verify-scratch-${RUN_ID}"
EVIDENCE_DIR="/tmp/bdev-verify-evidence-${RUN_ID}"

.cursor/skills/verify-blood-devtools/scripts/launch.mjs --scratch-dir "$SCRATCH_DIR" --evidence-dir "$EVIDENCE_DIR"
.cursor/skills/verify-blood-devtools/scripts/doctor.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"
.cursor/skills/verify-blood-devtools/scripts/drive.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR" --feature all --require-pg
.cursor/skills/verify-blood-devtools/scripts/cleanup.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"
```

## Feature map maintenance

The maintained feature map lives in [features/README.md](./features/README.md). Whenever a PR adds, changes, or removes a user-visible CLI command, HTTP route, redaction boundary, attribution rule, or SDK behavior, update the matching feature file and scripts in the same PR. You can also run `/maintain-verification-skill` to keep the feature map aligned as Blood DevTools grows.
