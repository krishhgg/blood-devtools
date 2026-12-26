# Collector lifecycle and auth

Collector lifecycle and auth lets a user launch `bdev-devtools serve` on an isolated loopback port and fresh data directory, verify health and bearer authentication, reject cross-site, spoofed-host, oversized, and wrong-role requests, inspect persisted data offline while stopped, and restart cleanly without losing data or rotating tokens.

## Sub-features

- `lifecycle-launch-ready` boots `bdev-devtools serve` from an empty `--data-dir` on `--port 0`, writes atomic readiness JSON, creates `0600` producer and admin tokens, and passes `bdev-devtools doctor --json`.
- `auth-401-missing-invalid` rejects missing or invalid bearer tokens with HTTP `401` and `WWW-Authenticate: Bearer`.
- `auth-403-role-separation` rejects producer tokens on `/v1/admin/*` and admin tokens on ingest endpoints with HTTP `403`.
- `security-host-origin-size` rejects spoofed `Host` headers and cross-site `Origin` headers with HTTP `403` (including on `/healthz`) and rejects oversized ingest `Content-Length` with HTTP `413` reporting `limit_bytes`.
- `loopback-only-guard` refuses non-loopback `--host` values on `serve` and non-loopback `--url` values on CLI commands.
- `offline-and-restart` persists records across graceful `shutdown`, answers offline `--data-dir` queries while stopped, and reuses the same `producer.token` and `admin.token` on restart.

## How to get to it (user POV)

- Run `bdev-devtools serve --data-dir <dir> --host 127.0.0.1 --port 0 --ready-file <path>` in a terminal.
- Run `bdev-devtools doctor`, `status`, `runs`, `run <run_id>`, and `shutdown` against `--url` and `--token-file`.
- Run `bdev-devtools status`, `runs`, and `run <run_id>` offline with `--data-dir <dir>` while the collector is stopped.
- Send HTTP requests to `GET /healthz`, `GET /v1/admin/*`, and `POST /v1/{bdev/events,traces,logs,metrics}`.

## Driving it with verify-blood-devtools

Preconditions:

- Fresh collector launched via `.cursor/skills/verify-blood-devtools/scripts/launch.mjs --scratch-dir "$SCRATCH_DIR" --evidence-dir "$EVIDENCE_DIR"`.
- Read-only check passed via `.cursor/skills/verify-blood-devtools/scripts/doctor.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"`.
- `$SCRATCH_DIR` and `$EVIDENCE_DIR` are separate directories.

- **Run mapped feature recipe.** Drive all lifecycle, security, offline, and restart checks in one run. Run `.cursor/skills/verify-blood-devtools/scripts/drive.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR" --feature collector-lifecycle-and-auth`. Exit code `0` and stdout JSON report `"ok": true`.
- **Verify minimal liveness.** Query `GET /healthz` on the bound loopback origin. HTTP `200` returns exactly `{"ok":true,"service":"bdev-devtools","schema_version":"1.0.0-rc1"}` with zero file paths, record counts, or tokens.
- **Verify negative auth controls.** Send unauthenticated and invalid-token requests to `GET /v1/admin/status`, `POST /v1/bdev/events`, and `POST /v1/traces`. Each returns HTTP `401` with `WWW-Authenticate: Bearer`.
- **Verify role separation.** Send `producer.token` to `GET /v1/admin/status`, `GET /v1/admin/runs`, `POST /v1/admin/delete`, and `POST /v1/admin/export`, and send `admin.token` to `POST /v1/bdev/events`, `/v1/traces`, `/v1/logs`, and `/v1/metrics`. Every cross-role call returns HTTP `403`.
- **Verify Host, Origin, and size gates.** Send raw TCP HTTP requests with `Host: evil.example:<port>` on `/healthz`, `Origin: https://evil.example` on `/healthz` and `/v1/admin/status`, and `Content-Length` above `4194304` on `/v1/bdev/events`. The `Host` and `Origin` probes return HTTP `403`, and the oversized probe returns HTTP `413` with `"limit_bytes":4194304`.
- **Verify loopback-only CLI enforcement.** Run `bdev-devtools serve --data-dir "$SCRATCH_DIR/unused-nonloopback" --host 0.0.0.0 --port 0` and `bdev-devtools doctor --url http://example.com:4318 --token-file "$SCRATCH_DIR/data/admin.token" --json`. Both exit with code `1`.
- **Verify offline queries and restart persistence.** Ingest probe run `run_verify_lifecycle`, run `bdev-devtools shutdown --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json`, wait for the recorded PID to exit, query `status`, `runs`, and `run run_verify_lifecycle` with `--data-dir "$SCRATCH_DIR/data" --json`, then restart `bdev-devtools serve` on the same `--data-dir`. Offline and post-restart `retained_records`, `db_generation`, and `loss_ledger` match pre-shutdown values, and both token files stay identical.
- **Inspect proof artifacts.** Open `$EVIDENCE_DIR/collector-lifecycle-and-auth/security-controls.json` and `$EVIDENCE_DIR/collector-lifecycle-and-auth/restart-and-offline.json`. Both exist and contain all status codes, exit codes, and pre/offline/post status snapshots with zero raw token strings.

## Gotchas

- `bdev-devtools serve` defaults to port `4318` if `--port 0` is omitted, which collides with other local collector instances. Always pass `--port 0` and `--ready-file`.
- A collector restart binds a new ephemeral port and new PID. `drive.mjs` updates `$SCRATCH_DIR/instance.json` immediately on spawn so follow-up commands and `cleanup.mjs` always track the live PID and URL.
- Passing both `--url` and `--data-dir` to `status`, `runs`, `run`, or `export` fails with exit code `2`. Offline queries require stopping the collector first and passing only `--data-dir`.
- Do not rely on `curl` alone for malformed `Host` or oversized `Content-Length` checks because some HTTP clients rewrite `Host` or stream bodies before headers complete. `drive.mjs` uses raw TCP sockets to send exact headers.
