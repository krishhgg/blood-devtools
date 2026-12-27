# HTTP and DB evidence contract

HTTP and DB evidence contract lets a user record extended HTTP request evidence (nullable status codes on cancelled or failed requests, redirect hops, SSE streaming frames, timing, and persistence outcomes) alongside database transaction (`db.tx`), query (`db.query`), row mutation (`db.change`), and snapshot diff (`db.snapshot_diff`) evidence while enforcing strict default-deny redaction and credential exclusion even under project-scoped synthetic opt-in.

## Sub-features

- `http-nullable-status-and-streams` captures inbound and outbound `http.request` events with `status_code: null` on cancelled, timed-out, or failed outcomes, bounded `redirect_hops` (max 16), bounded `stream_events` (max 32), `first_byte_ns`/`last_byte_ns`/`handler_duration_ns`, and `persistence_outcome`.
- `db-tx-context-and-savepoints` emits `kind: "db.tx"` via `client.recordDbTx`, inheriting active `withContext({ tx_id, connection_id })` identifiers before generating replacements, tracking `savepoints`, `table_coverage`, SQLite `schema_version_before`/`schema_version_after` drift, and `committed_journal_missing` (`durability: "committed"`, `completeness: "partial"`).
- `db-change-and-snapshot-diff` emits `db.change` (`capture_mode`, `is_net_change`, `primary_key_columns`, `primary_key_changed`, `old_primary_key_digest`, `approved_columns`, `before_values`/`after_values`) and `db.snapshot_diff` via `client.recordDbSnapshotDiff` (`causal_attribution_allowed: false`, `unchanged_verified`, `target_primary_key_digest`).
- `phase3-default-deny-and-structured-scrub` strips unapproved body previews, SSE previews, and DB row values under default-deny, rejects semantic violations (`http_completed_missing_status_code`, `http_unapproved_body_preview`, `http_credential_header_leak`, `db_tx_outcome_durability_mismatch`, `db_values_present_when_omitted`, `db_unapproved_column_value`, `db_credential_column_leak`), and scrubs or omits structured JSON credentials such as `{"password":["SYNTH_CANARY_SECRET"]}` even under project-scoped synthetic opt-in.

## How to get to it (user POV)

- Call `client.recordHttpRequest`, `client.recordDbTx`, `client.recordDbQuery`, `client.recordDbChange`, and `client.recordDbSnapshotDiff` inside `client.withContext(...)` using `createDevToolsClient` from `sdk/node/src/index.mjs`.
- Post native JSON batches containing `http.request`, `db.tx`, `db.query`, `db.change`, and `db.snapshot_diff` envelopes to `POST /v1/bdev/events` using `producer.token`.
- Query stored events and run attribution via `GET /v1/admin/events?run_id=<id>` and `bdev-devtools run <run_id> --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json`.
- Validate dual-validator parity across all shared fixtures with `node scripts/ci/validate-contract.mjs` and `blood test pkg/contract/ pkg/store/phase3_codec_tests.blood`.

## Driving it with verify-blood-devtools

Preconditions:

- Collector is healthy and verified with `.cursor/skills/verify-blood-devtools/scripts/doctor.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"`.
- Node `22` and Blood `0.0.23` are available, and `contracts/validator/node_modules` is installed.

- **Verify dual-validator schema and semantic parity.** Run `node scripts/ci/validate-contract.mjs && BLOOD_NO_VERDICT_CACHE=1 blood test pkg/contract/ pkg/store/phase3_codec_tests.blood`. Both commands exit `0`, confirming all 87 fixtures (27 `structural/valid`, 24 `structural/invalid`, 22 `semantic/invalid`, 7 `batch/*`, 7 `stored/*`) agree between AJV Draft 2020-12 and `bdev.contract`, and confirming legacy `content_digest` compatibility plus full HTTP/DB view JSON encoding.
- **Verify live SDK ingest for HTTP streams, redirects, cancellation, `db.tx` context inheritance, and `db.snapshot_diff`.** Using the running collector URL and `producer.token` from `$SCRATCH_DIR/instance.json`, run a Node probe importing `createDevToolsClient` from `sdk/node/src/index.mjs` in `mode: "full"` that opens `client.withContext({ run_id: "run_verify_phase3", trace_id, span_id, tx_id: "tx_verify_ctx_01", connection_id: "conn_verify_ctx_01" }, ...)` and records: (1) a cancelled `http.request` with `outcome: "client_aborted"` and `status_code: null`, (2) an outbound `http.request` with `redirect_hops` and SSE `stream_events`, (3) `client.recordDbQuery` and `client.recordDbTx` (without passing `tx_id`/`connection_id` directly), (4) `client.recordDbChange` with `capture_mode: "sqlite_changeset"` and `is_net_change: true`, and (5) `client.recordDbSnapshotDiff` with `causal_attribution_allowed: false` and `unchanged_verified: true`. Flush the client and query `GET /v1/admin/events?run_id=run_verify_phase3&limit=50` with `admin.token`. All 5 events land with `accepted: 5`, `db.tx` and `db.query` share exact `tx_id: "tx_verify_ctx_01"` and `connection_id: "conn_verify_ctx_01"`, the cancelled HTTP event preserves `"status_code": null`, and default-deny strips previews and row values.
- **Verify negative controls against live collector ingest.** Post raw envelopes to `POST /v1/bdev/events` containing: (1) `http.request` with `outcome: "completed"` and `status_code: null`, (2) `http.request` with `body_omitted: true` and `request_body_preview`, (3) `db.tx` with `outcome: "committed_journal_missing"` and `completeness: "complete"`, and (4) `db.change` with `values_omitted: true` and nonempty `after_values`. The collector rejects every invalid envelope with HTTP `400` or rejected member status and writes zero invalid records to SQLite.
- **Verify structured credential scrubbing under synthetic opt-in and zero disk leaks.** Run `node --test sdk/node/test/phase3-evidence.test.mjs` and scan `$SCRATCH_DIR/data` (excluding `producer.token` and `admin.token`) after posting HTTP body, SSE, and DB JSON column previews containing `{"password":["SYNTH_CANARY_SECRET"]}` and truncated malformed JSON `{"password":["SYNTH_CANARY_SECRET`. All unit tests pass, structured JSON credentials serialize as `{"password":"[REDACTED]"}`, malformed JSON previews are omitted (`null`), and raw SQLite/WAL disk scans find zero canary bytes.

## Gotchas

- `db.tx` events with `outcome: "committed_journal_missing"` must carry envelope `durability: "committed"` and `completeness: "partial"` (or `"truncated"` after sanitization); passing `completeness: "complete"` fails semantic validation (`db_tx_outcome_durability_mismatch`).
- `HttpRequestPayload.status_code: 0` is structurally invalid on the wire; cancelled or failed requests must pass `null` or omit `status_code`.
- Under default-deny (`redaction_mode: "default_deny"`), the collector always strips `request_body_preview`, `response_body_preview`, `stream_events[].data_preview`, `before_values`, and `after_values` even if the producer sets `synthetic_payload_allowed: true` or `values_omitted: false`.
- Malformed or truncated JSON previews fail closed by omission (`request_body_omitted: true` or `value_preview: null`) rather than passing partially scrubbed text.
