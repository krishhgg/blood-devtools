# Ingest and attribution

Ingest and attribution lets a user collect overlapping instrumented Node SDK traffic and standard OTLP traces, logs, and metrics while keeping concurrent same-route requests isolated, marking unscoped concurrent activity as `observed_during_run`, and reclassifying contradictory evidence into `conflicting_events`.

## Sub-features

- `concurrent-route-isolation` separates overlapping Node SDK HTTP requests to the same route into distinct `run_id`, `fork_id`, and `trace_id` buckets with zero cross-run contamination.
- `unscoped-observed-during-run` surfaces background database activity emitted outside request context in `observed_during_run` with `attribution: "observed_during_run"` instead of attributing it to an active run.
- `late-carrier-conflict` records late contradictory carrier claims via `POST /v1/admin/conflicts` and moves the affected event from `attributed_events` to `conflicting_events` with `attribution: "conflicting"`.
- `otlp-multi-format-ingest` accepts real OTLP traces, logs, and metrics in Protobuf and JSON with both plain and gzip encodings, persists `generic_span`, `generic_log`, and `generic_metric` records, and increments `loss_ledger.foreign_otlp_unknown_completeness_records`.

## How to get to it (user POV)

- Instrument a local Node HTTP server with `createDevToolsClient({ mode: "full", ... })` and `wrapHttpHandler` from `sdk/node/src/index.mjs`, then send requests carrying `x-bdev-run-id`, `x-bdev-fork-id`, and `x-bdev-project-id` headers.
- Post native JSON batches to `POST /v1/bdev/events` or OTLP Protobuf/JSON payloads (plain or `Content-Encoding: gzip`) to `POST /v1/traces`, `POST /v1/logs`, and `POST /v1/metrics` using `producer.token`.
- Inspect runs via `bdev-devtools runs --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json` and `bdev-devtools run <run_id> --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json`.
- Record late carrier conflicts via `POST /v1/admin/conflicts` and inspect stored records via `GET /v1/admin/events?record_kind=<kind>` using `admin.token`.

## Driving it with verify-blood-devtools

Preconditions:

- Collector is healthy and verified with `.cursor/skills/verify-blood-devtools/scripts/doctor.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"`.
- OTLP fixture files exist under `pkg/otlp/fixtures/` (`traces.{pb,json}`, `logs.{pb,json}`, `metrics.{pb,json}`).

- **Run mapped feature recipe.** Drive concurrent SDK isolation, unscoped background activity, late carrier conflict reclassification, and the 12-case OTLP matrix. Run `.cursor/skills/verify-blood-devtools/scripts/drive.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR" --feature ingest-and-attribution`. Exit code `0` and stdout JSON report `"ok": true`.
- **Verify concurrent same-route isolation.** Send two overlapping `GET /api/items` requests to the instrumented app (`run_verify_a` with `fork_verify_a` and `run_verify_b` with `fork_verify_b`), flush the SDK, and query `bdev-devtools run run_verify_a --json` and `bdev-devtools run run_verify_b --json`. Each run contains at least 4 attributed events (`http.request`, `db.query`, `redis.command`, `ai.call`), every event matches its own `effective_run_id` and `effective_fork_id`, and their `effective_trace_id` sets are disjoint.
- **Verify unscoped concurrent negative control.** Emit `evt_verify_unscoped_bg_01` outside request context while both requests are active. `run_verify_a` includes `evt_verify_unscoped_bg_01` in `observed_during_run` with `attribution: "observed_during_run"`, and neither `run_verify_a` nor `run_verify_b` lists it in `attributed_events`.
- **Verify late conflict negative control.** Post conflicting `run_id` claims for `run_verify_a`'s `http.request` event to `POST /v1/admin/conflicts` and re-query `bdev-devtools run run_verify_a --json`. The event leaves `attributed_events` and appears in `conflicting_events` with `attribution: "conflicting"`.
- **Verify 12-case OTLP ingest.** Post all combinations of `traces`, `logs`, and `metrics` in Protobuf and JSON, both plain and gzip-compressed, with `producer.token`. Every request returns HTTP `200`, Protobuf requests return `Content-Type: application/x-protobuf` with empty `Export*ServiceResponse` bytes on full success, JSON requests return `Content-Type: application/json` with `"ok": true`, `GET /v1/admin/events?record_kind=<kind>` returns non-empty results for `generic_span`, `generic_log`, and `generic_metric`, and `status --json` reports `loss_ledger.foreign_otlp_unknown_completeness_records > 0`.
- **Inspect proof artifacts.** Open `$EVIDENCE_DIR/ingest-and-attribution/run-a.json`, `run-b.json`, `run-a-after-conflict.json`, and `otlp-ingest.json`. Each file shows the captured responses and resolved attribution buckets.

## Gotchas

- Never infer trace, request, or fork attribution from timestamps or port numbers. Always assert disjoint `effective_trace_id` values and explicit `observed_during_run` classification.
- A raw event carrying `run_id` alone without a causal anchor (`trace_id`, `request_id`, `action_id`, `job_id`, `model_call_id`, or `verification_id`) resolves as `observed_during_run`, not `attributed_events`.
- Flush the Node SDK (`await sdkClient.flush()`) before querying `bdev-devtools run`, because the SDK batches asynchronously on `flushIntervalMs`.
- Always close the temporary instrumented Node HTTP server and call `sdkClient.shutdown()` in a `finally` block so open sockets or flush timers do not keep the driver process alive.
- OTLP ingest endpoints require `producer.token`, while `/v1/admin/conflicts` and `/v1/admin/events` require `admin.token`. Mixing roles returns HTTP `403`.
