# `apps/bdev` (`bdev-devtools`)

Authenticated loopback collector server and thin CLI for Blood DevTools.

## Build and test

Build the standalone binary from the workspace root:

```sh
blood build bdev.app.main -o ./bdev-devtools
```

Run Blood unit and loopback integration tests:

```sh
BLOOD_NO_VERDICT_CACHE=1 blood test apps/bdev/
```

Run the standalone vertical-slice end-to-end test against the compiled binary and `sdk/node`:

```sh
node scripts/e2e/vertical-slice.mjs
```

## Security boundary

- **Loopback-only bind.** `bdev-devtools serve` rejects non-loopback `--host` values. Only `127.0.0.1`, `::1`, or `localhost` (bound strictly to `127.0.0.1`) are accepted.
- **Host and Origin validation.** Every HTTP request, including `GET /healthz`, validates an exact `Host` header (`127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>`, case-insensitive host, exact port). When `Origin` is present, it must match `http://127.0.0.1:<port>`, `http://localhost:<port>`, or `http://[::1]:<port>`. Mismatched or duplicate headers fail closed with `403 Forbidden` before reading the request body or touching storage.
- **Role-separated `0o600` bearer tokens.** On first startup, the collector generates two distinct 32-byte random hex tokens and stores them in `<data-dir>/producer.token` and `<data-dir>/admin.token` with `0o600` permissions. Existing token files are reused across restarts. Token checks use constant-time SHA-256 digest comparison (`std.crypto.ct_eq`). Producer tokens are rejected on `/v1/admin/*` (`403`), and admin tokens are rejected on ingest routes (`403`). Raw tokens are never written to stdout, stderr, readiness files, logs, or HTTP responses.
- **Default-deny redaction and trusted project opt-in.** All telemetry passes through `bdev.redact` at `PrePersistence` before SQLite insertion and again at `PreExport` before export. Project-scoped `SyntheticOptIn` is disabled by default and activates only when both `--synthetic-opt-in-project <id>` and an explicit category flag are passed to `bdev-devtools serve`. Self-declared `bdev.project_id` attributes in telemetry never grant opt-in authority, and credentials remain excluded in every mode.

## HTTP endpoints

| Method and path | Auth role | Purpose |
| --- | --- | --- |
| `GET /healthz` | Public (`Host` and `Origin` still enforced) | Minimal liveness JSON (`ok`, `service`, `schema_version`) with zero store paths or counts |
| `POST /v1/bdev/events` | Producer token | Native `IngestEventEnvelope` or `IngestBatch` JSON (`identity` or `gzip`) |
| `POST /v1/traces` | Producer token | OTLP traces (`application/x-protobuf` or `application/json`, `identity` or `gzip`) |
| `POST /v1/logs` | Producer token | OTLP logs (`application/x-protobuf` or `application/json`, `identity` or `gzip`) |
| `POST /v1/metrics` | Producer token | OTLP metrics (`application/x-protobuf` or `application/json`, `identity` or `gzip`) |
| `GET /v1/admin/status` | Admin token | Concurrent WAL read-only store health, `db_generation`, retention stats, `loss_ledger`, redaction mode |
| `GET /v1/admin/runs` | Admin token | Concurrent WAL bounded paginated listing grouped by `(run_id, project_id, fork_id)` |
| `GET /v1/admin/runs/<run_id>` | Admin token | Concurrent WAL resolved `RunView` with `attributed_events`, `observed_during_run`, `conflicting_events`, `missing_parents`, `evicted_parents`, `generic_records`, and `loss_ledger` |
| `GET /v1/admin/events` | Admin token | Concurrent WAL bounded cursor-paginated filtered telemetry records |
| `POST /v1/admin/conflicts` | Admin token | Record late carrier conflict evidence |
| `POST /v1/admin/delete` | Admin token | Scoped physical deletion (`run_id`, `project_id`, `fork_id`, or `all`), draining active WAL readers before compaction |
| `POST /v1/admin/export` | Admin token | Concurrent WAL `PreExport`-sanitized JSON bundle or JSONL export accepting optional `cursor` and emitting `X-Bdev-Export-Truncated`, `X-Bdev-Export-Count`, and `X-Bdev-Next-Cursor` headers |
| `POST /v1/admin/shutdown` | Admin token | Graceful drain, WAL truncate checkpoint, and clean SQLite close |

## CLI commands

Every command supports human-readable output by default and `--json` for machine-readable output:

```sh
bdev-devtools serve --data-dir <dir> [--host 127.0.0.1] [--port 4318] [--ready-file <path>]
bdev-devtools doctor --url http://127.0.0.1:4318 --token-file <admin.token> [--json]
bdev-devtools status (--url <url> --token-file <admin.token> | --data-dir <dir>) [--json]
bdev-devtools runs (--url <url> --token-file <admin.token> | --data-dir <dir>) [--limit N] [--json]
bdev-devtools run <run_id> (--url <url> --token-file <admin.token> | --data-dir <dir>) [--json]
bdev-devtools delete (--run-id ID | --project-id ID | --fork-id ID | --all) --url <url> --token-file <admin.token> [--json]
bdev-devtools export [--run-id ID | --project-id ID | --fork-id ID] (--url <url> --token-file <admin.token> | --data-dir <dir>) [--out <file>] [--json]
bdev-devtools shutdown --url <url> --token-file <admin.token> [--json]
```

The CLI HTTP client permits loopback targets only (`127.0.0.1`, `localhost`, or `[::1]`) and refuses non-loopback URLs.
