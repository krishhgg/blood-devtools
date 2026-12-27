# HTTP inspector

The HTTP inspector lists, filters, and renders structured detail views for inbound and outbound HTTP exchanges stored in Blood DevTools. Users can inspect exchanges through authenticated loopback HTTP routes or through the `bdev-devtools http` CLI subcommands, with byte-identical JSON output across the live collector API, the live CLI, and offline read-only SQLite inspection while the collector is stopped.

## Sub-features

- `http-list-and-filter` lists HTTP exchanges for a run through `GET /api/v1/runs/<run_id>/http` and `bdev-devtools http list --run <run_id> [--json]`, filtering by `trace_id`, `method`, `route`, `status_code`, `status_min`, `status_max`, `outcome`, `direction`, `attribution`, `request_id`, `span_id`, `missing_status_only`, `streaming_only`, `has_redirects_only`, `project_id`, `fork_id`, `limit`, and `cursor`.
- `http-detail-view` returns a single HTTP exchange through `GET /api/v1/http/<event_id>` and `bdev-devtools http show <event_id> [--json]`, including method, redacted route and URL, nullable `status_code`, request and response safe headers with `redacted_header_names`, independent `redirect_hops`, bounded `stream_events` summaries, independent `request_body_truncated` and `response_body_truncated` flags, timing fields, redacted error summary, explicit `attribution` (`direct`, `propagated`, `linked`, `observed_during_run`, or `conflicting`), `attribution_conflicts`, and `links`.
- `live-offline-parity` executes the same read-only SQLite query path for live collector requests and `--data-dir` offline CLI invocations, returning byte-identical JSON without acquiring a writer lock offline.
- `sdk-http-hardening` instruments inbound handlers (`wrapHttpHandler`) and outbound calls (`instrumentedFetch`) with `BDEV_MODE=off`, `null_sink`, and `full` parity, nullable status codes on client abort, timeout, handler throw, and connection error, independent 301/302/307/308 redirect hop recording with per-hop allowlist rechecks, streaming UTF-8 SSE frame parsing (max 32 events), binary body exclusion, bounded `gzip`/`deflate` handling, exact originating-context snapshot restoration on deferred stream completion and cancellation (preventing ambient context bleed), and same-route shared-run isolation by `request_id` and `span_id`.

## How to get to it (user POV)

- Instrument an inbound HTTP server with `client.wrapHttpHandler(handler)` and outbound HTTP calls with `client.instrumentedFetch(url, init)` from `sdk/node/src/index.mjs`.
- Query live collector routes with the admin bearer token:
  - `GET /api/v1/runs/<run_id>/http` (with optional query filters)
  - `GET /api/v1/http/<event_id>` (optional `?run_id=<run_id>` scope hint)
- Run live CLI commands against a running collector (passing either `--token-file` or `--token`):
  - `bdev-devtools http list --run <run_id> --url "$URL" --token-file "$ADMIN_TOKEN_FILE" [--json]`
  - `bdev-devtools http show <event_id> --url "$URL" --token-file "$ADMIN_TOKEN_FILE" [--json]`
- Run offline CLI commands against `--data-dir` after stopping the collector:
  - `bdev-devtools http list --run <run_id> --data-dir "$DATA_DIR" [--json]`
  - `bdev-devtools http show <event_id> --data-dir "$DATA_DIR" [--json]`

## Driving it with verify-blood-devtools

Preconditions:

- Collector is launched and healthy according to `.cursor/skills/verify-blood-devtools/scripts/doctor.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"`.
- Node `22` and Blood `0.0.23` are available, and `contracts/validator/node_modules` is installed.

- **Verify pure HTTP inspector package and collector parity tests.** Run `BLOOD_NO_VERDICT_CACHE=1 blood test pkg/inspect/ apps/bdev/http_inspect_tests.blood`. All tests pass, proving multi-axis filtering, cursor pagination, same-route shared-run isolation, late carrier conflict reporting, `observed_during_run` separation, and byte-identical JSON between live HTTP API responses and offline read-only `bsqlite` queries.
- **Verify Node SDK HTTP modes, redirects, streaming, compression, and live/offline CLI parity.** Run `BDEV_REQUIRE_COLLECTOR_E2E=1 BDEV_BINARY="$BIN" node --test sdk/node/test/http-inspector.test.mjs`. Every test passes, proving `BDEV_MODE=off` creates zero active handle leaks and sends zero collector traffic, `BDEV_MODE=null_sink` runs the full pipeline with zero network bytes, `BDEV_MODE=full` delivers valid Draft 2020-12 batches, two overlapping requests on `/api/v1/orders` in the same `run_id` stay isolated by `request_id` and `span_id`, and live HTTP API, live CLI `--json`, and offline CLI `--data-dir --json` outputs match byte for byte.
- **Verify live and offline CLI commands manually against the running instance.** Using `$BIN`, `$URL`, `$ADMIN_TOKEN_FILE`, and `$SCRATCH_DIR/data` from `$SCRATCH_DIR/instance.json`:
  1. Ingest a run containing two overlapping inbound requests on the same route (one completed with a large request body and small response body, one aborted before headers), one propagated outbound redirected SSE request, and one non-HTTP `db.query` event.
  2. Run `curl -sS -H "Authorization: Bearer $(cat "$ADMIN_TOKEN_FILE")" "$URL/api/v1/runs/$RUN_ID/http"` and compare it byte for byte against `"$BIN" http list --run "$RUN_ID" --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json`.
  3. Run `"$BIN" http show "$EVENT_ID" --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json` for each captured HTTP event and confirm byte-for-byte equality with `GET /api/v1/http/$EVENT_ID`.
  4. Stop the collector with `"$BIN" shutdown --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json`, then re-run `"$BIN" http list --run "$RUN_ID" --data-dir "$SCRATCH_DIR/data" --json` and `"$BIN" http show "$EVENT_ID" --data-dir "$SCRATCH_DIR/data" --json`. Both offline commands exit `0` and emit JSON that matches the live HTTP API and live CLI output byte for byte.
- **Verify negative controls.**
  - **Cancelled and failed requests keep `status_code: null`.** Aborting a request with `AbortController`, destroying the client TCP socket before response headers, timing out with `AbortSignal.timeout`, connecting to a closed port, or throwing before `res.writeHead` records `outcome` as `client_aborted`, `timeout`, `connection_error`, or `handler_error` with `"status_code": null`, never `200` or `499`.
  - **Credentials stay redacted under synthetic opt-in.** Sending `Authorization`, `Cookie`, `Set-Cookie`, and JSON credential fields such as `{"password":["CANARY"]}` across plain, `gzip`, `deflate`, `application/octet-stream`, and SSE streams under project-scoped `syntheticOptIn` leaves zero canary bytes in emitted batches, API responses, CLI output, or raw SQLite/WAL files on disk.
  - **Redirect allowlist rechecks strip headers on untrusted hops.** Following a 301/302/307/308 chain from an allowlisted loopback host to a non-allowlisted target records all intermediate hops in `redirect_hops` while stripping `x-bdev-*`, `traceparent`, `tracestate`, and `baggage` before the untrusted hop executes.
  - **Auth, Host, Origin, and non-HTTP boundaries reject bad calls.** Calling `GET /api/v1/runs/<run_id>/http` or `GET /api/v1/http/<event_id>` without a bearer token returns `401` with `WWW-Authenticate: Bearer`; using `producer.token` returns `403` (`wrong_token_role`); sending a spoofed `Host` or cross-site `Origin` returns `403`; requesting a non-HTTP `db.query` event ID or missing event ID returns `404`.

## Gotchas

- `http list` requires `--run <run_id>`. Passing both `--url` and `--data-dir`, passing both `--token` and `--token-file`, or combining `--missing-status-only` with `--status-code`, `--status-min`, or `--status-max` fails argument parsing with a non-zero exit code.
- `HttpOutcome` uses the contract enum values `completed`, `client_aborted`, `handler_error`, `connection_error`, `timeout`, and `redirected`. Filtering with non-contract strings fails validation with HTTP `400` or CLI exit error.
- Recording a late carrier conflict on a parent event taints that parent's `run_id` attribution to `conflicting`, which stops clean `propagated` inheritance on child events sharing that parent's trace.
- Running `bdev-devtools http list` or `http show` with `--data-dir` opens SQLite in read-only mode so offline inspection works safely on a stopped data directory without creating a writer lock.
