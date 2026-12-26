# Phase 3 shared evidence contract (`1.0.0-rc1`)

Contract identifier: `bdev.run-trace-linkage/1.0.0-rc1`
Schema version: `1.0.0-rc1`
Schema file: `contracts/run-trace-linkage.schema.json` (JSON Schema Draft 2020-12)
Reference packages: `pkg/contract/`, `pkg/redact/`, `pkg/store_api/`, `pkg/store/`, `sdk/node/`

This document defines the additive Phase 3 evidence extensions shared by the HTTP inspector, PostgreSQL 16 inspector, and SQLite inspector.

## Version compatibility rules

Phase 3 keeps `contract_id: "bdev.run-trace-linkage/1.0.0-rc1"` and `schema_version: "1.0.0-rc1"` unchanged.

1. Every existing standalone, `blood-localhost`, and `blood-time-machine` fixture continues to pass JSON Schema Draft 2020-12 and Blood validation unchanged.
2. Every new field on `HttpRequestPayload`, `DbQueryPayload`, `DbChangePayload`, and `DbSnapshotDiffPayload` is optional on the wire and has a default value (`.None`, `[]`, or `false`) in Blood structs. Existing Blood callers compile without edits.
3. `HttpRequestPayload.status_code` now accepts an integer in `100..599` or `null` (and may be omitted on failed or cancelled requests). In Blood, `HttpRequestPayload.status_code` stays `u64` with default `HTTP_STATUS_NONE` (`0`), while `HttpRequestPayload.status_code_opt()` returns `Option<u64>`. On the wire, integer `0` is still rejected; only `null` or omission maps to `HTTP_STATUS_NONE`.
4. `EventKind` adds one new variant, `db.tx` (`EventKind.DbTx`), which belongs to `EventKind.is_db()`. Envelope `durability` applies to `db.tx` and defaults to `unknown` when omitted.
5. All `*_ns` duration and timestamp fields use `DecimalU64` strings (`^(0|[1-9][0-9]{0,19})$`). All counts, byte sizes, schema versions, and array indices use `SafeUint` (`0..9007199254740991`).

## Bounded cardinality and size limits

Both JSON Schema Draft 2020-12 and `bdev.contract` reject payloads that exceed these caps. Sanitizers enforce the same caps before persistence, indexing, diagnostic logging, and export, and record every cap hit in `RedactionReport.truncated_fields`.

| Field | Maximum items | Element or string bound |
| --- | --- | --- |
| `HttpRequestPayload.request_headers` | 64 | `name`: 1 to 128 (`^[a-z0-9-]+$`); `value_redacted`: 0 to 512 |
| `HttpRequestPayload.response_headers` | 64 | `name`: 1 to 128 (`^[a-z0-9-]+$`); `value_redacted`: 0 to 512 |
| `HttpRequestPayload.redacted_header_names` | 64 | 1 to 128 (`^[a-z0-9-]+$`) |
| `HttpRequestPayload.request_body_preview` | n/a | 0 to 4096 chars |
| `HttpRequestPayload.response_body_preview` | n/a | 0 to 4096 chars |
| `HttpRequestPayload.stream_events` | 32 | `event_type`: 1 to 128; `data_preview`: 0 to 1024 |
| `HttpRequestPayload.redirect_hops` | 16 | `url_redacted`: 1 to 512; `target_host`: 1 to 255; `provenance`: 1 to 64 (`^[a-z0-9_.-]+$`) |
| `DbTxPayload.savepoints` | 64 | `name`: 1 to 128 |
| `DbTxPayload.table_coverage` | 64 | `table`: 1 to 128; `reason`: 0 to 256 |
| `DbChangePayload.primary_key_columns` | 32 | 1 to 128 |
| `DbChangePayload.approved_columns` | 64 | 1 to 128 |
| `DbChangePayload.before_values` | 64 | `column`: 1 to 128; `value_preview`: 0 to 512 |
| `DbChangePayload.after_values` | 64 | `column`: 1 to 128; `value_preview`: 0 to 512 |
| `DbSnapshotDiffPayload.coverage_notes` | 32 | 1 to 256 |

## HTTP evidence extension (`HttpRequestPayload`)

`HttpRequestPayload` keeps `method`, `route`, and `body_omitted` required.

### Outcome and nullable status code

- `direction`: `"inbound"` or `"outbound"`. Omitted values default to `"inbound"` via `HttpRequestPayload.effective_direction()`.
- `outcome`: `"completed"`, `"client_aborted"`, `"handler_error"`, `"connection_error"`, `"timeout"`, or `"redirected"`. Omitted values default to `"completed"` via `HttpRequestPayload.effective_outcome()`.
- `status_code`: integer `100..599` or `null`. Failed, aborted, timed-out, and connection-error requests may omit or null `status_code` instead of inventing a status code. Semantic validation (`http_completed_missing_status_code`) requires a real `100..599` status code whenever `outcome` is `"completed"`, `"redirected"`, or omitted.
- `error_code` (1 to 128 chars) and `error_message_redacted` (0 to 512 chars) carry scrubbed failure details.

### Headers, bodies, streaming, redirects, and timing

- `request_headers` and `response_headers` store `{ name, value_redacted, redacted }` entries with lowercase header names.
- Independent body metadata separates request and response capture: `request_body_omitted`, `response_body_omitted`, `request_body_truncated`, `response_body_truncated`, `request_body_bytes`, `response_body_bytes`, `request_content_type`, `response_content_type`, `request_content_encoding`, `response_content_encoding`, `request_is_binary`, `response_is_binary`, `request_body_preview`, and `response_body_preview`.
- Bounded streaming capture uses `streaming`, `stream_protocol` (`"sse"`, `"chunked"`, `"other"`), `stream_event_count`, `stream_bytes_captured`, `stream_truncated`, and `stream_events[]` (`{ index, event_type?, bytes, data_preview?, truncated }`).
- Redirect tracking uses `redirect_hops[]` (`{ hop_index, method, url_redacted, target_host?, status_code?, duration_ns?, provenance }`). Recommended `provenance` values are `fetch_wrapper`, `observed_hop`, `localhost_proxy`, `location_header`, `external_otlp`, and `unknown`.
- Timing and persistence stay separate: `first_byte_ns`, `last_byte_ns`, and `handler_duration_ns` (`DecimalU64`) record HTTP timing (`last_byte_ns >= first_byte_ns`), while `persistence_outcome` (`"committed"`, `"rolled_back"`, `"unknown"`, `"none"`) reports whether backing database writes committed.

## Database evidence extension

### Transaction summary (`kind: "db.tx"`, `DbTxPayload`)

Required fields: `engine` (`"postgres"` or `"sqlite"`), `tx_id` (`OpaqueId`), `connection_id` (`OpaqueId`), `outcome`, `autocommit`, and `statement_count`.

Optional fields: `deferred_constraint_failed`, `pool_reused_connection`, `schema_version_before`, `schema_version_after` (for SQLite `PRAGMA schema_version` drift), `savepoints[]` (`{ name, ordinal, action, depth }` with `action` in `savepoint`, `release`, `rollback_to`), `table_coverage[]` (`{ table, capture_mode, completeness, reason? }`), `truncated_table_coverage`, `affected_row_count`, `duration_ns`, `has_truncate`, `journal_vs_session_disagreement`, and `disagreement_summary`.

Transaction `outcome` values:

- `committed`: transaction committed normally.
- `rolled_back`: transaction rolled back cleanly.
- `aborted`: transaction aborted due to an error or disconnect.
- `ambiguous_commit`: client lost confirmation of commit outcome. Cannot carry envelope `durability: "committed"`.
- `committed_journal_missing`: database commit succeeded, but journal retrieval failed. Semantic validation (`db_tx_outcome_durability_mismatch`) requires envelope `durability: "committed"` and envelope `completeness: "partial"` (or `"truncated"` after sanitization).

When envelope `tx_id` or `connection_id` is set, it must match `payload.tx_id` or `payload.connection_id` (`db_tx_id_mismatch`, `db_connection_id_mismatch`).

### Statement queries (`DbQueryPayload`)

Optional additive fields: `tx_id`, `connection_id`, `savepoint_name`, `duration_ns`, `autocommit`, `statement_only`, `is_truncate`, `error_code`, and `error_message_redacted`. Error messages must never carry raw PostgreSQL `DETAIL` row values.

### Row mutations (`DbChangePayload`)

Optional additive fields: `tx_id`, `savepoint_name`, `capture_mode` (`tx_journal`, `sqlite_changeset`, `temp_trigger`, `snapshot_diff`), `is_net_change` (`true` for net SQLite session changesets, `false` for per-statement PostgreSQL journal entries), `primary_key_columns[]`, `primary_key_changed`, `old_primary_key_digest`, `via_cascade_or_trigger`, `approved_columns[]`, `before_values[]`, and `after_values[]`.

Each entry in `before_values[]` or `after_values[]` has `{ column, value_preview, value_type, redacted }` where `value_type` is one of `null`, `int`, `float`, `text`, `blob_digest`, `bool`, or `json`.

Semantic rules on `DbChangePayload`:

1. When `values_omitted` is `true`, `before_values` and `after_values` must be empty (`db_values_present_when_omitted`).
2. Every column present in `before_values` or `after_values` must appear in `approved_columns` (`db_unapproved_column_value`).
3. Credential columns must never carry unredacted previews even if listed in `approved_columns` (`db_credential_column_leak`).

### Snapshot diffs (`DbSnapshotDiffPayload`)

Optional additive fields: `causal_attribution_allowed` (defaults to `false`; snapshot diffs are noncausal unless solo isolation is proven), `coverage_notes[]`, `table_coverage`, `unchanged_verified` (supports explicit before-and-after unchanged-row proofs), and `target_primary_key_digest`. Setting `unchanged_verified: true` without `target_primary_key_digest` when `rows_added`, `rows_updated`, or `rows_deleted` is non-zero fails validation (`contradictory_row_invariant`).

## Default-deny redaction and synthetic opt-in policy

Sanitization runs in `pkg/redact/`, `pkg/store/sanitize.blood`, and `sdk/node/src/{redact,client}.mjs` across all four boundaries (`pre_persistence`, `pre_indexing`, `pre_diagnostic_logging`, `pre_export`).

1. **Credentials are always excluded.** Credential headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, and any sensitive key name), credential DB columns (`password_hash`, `api_key`, `secret`, `token`, etc.), inline Bearer/JWT/API tokens, URL userinfo, query parameters, fragments, and credential path segments are redacted at every boundary, even when `synthetic_payload_allowed` is `true`.
2. **Previews and row values are denied by default.** `request_body_preview`, `response_body_preview`, `stream_events[].data_preview`, `before_values`, and `after_values` are stripped unless the host configures an active project-scoped synthetic opt-in (`synthetic_opt_in = true`, `local_test_target = true`, exact `project_id` match, and the matching category flag) and the event does not omit the payload.
3. **Export and diagnostics always force default-deny.** `pre_export` and `pre_diagnostic_logging` strip all synthetic opt-in permissions and rewrite local filesystem paths to `<local-path>`.
4. **PostgreSQL diagnostics fail closed.** `DETAIL:` clauses, primary input-syntax values, and `Key (col)=(val)` fragments are scrubbed from `error_message_redacted`, `disagreement_summary`, `table_coverage[].reason`, `coverage_notes`, and previews.
5. **Safe metadata keys stay intact.** Generic JSON redaction treats `primary_key_columns`, `primary_key_changed`, `old_primary_key_digest`, `target_primary_key_digest`, and `journal_vs_session_disagreement` as non-credential schema metadata while still scrubbing string values inside them.

## Shared inspector query contracts (`pkg/store_api/phase3_views.blood`)

HTTP and DB inspector units share pure filter and response types in `bdev.store_api` with matching JSON encoders in `pkg/store/codec.blood`:

- HTTP inspector: `HttpListFilter`, `HttpSummaryView`, and `HttpDetailView`.
- DB inspector: `DbTxListFilter`, `DbTxSummaryView`, `DbRowChangeView`, `DbTableCoverageView`, and `DbBeforeAfterCheckView`.

Each view provides pure `.from_stored_event(StoredEvent)` constructors so all inspector units present one consistent schema for HTTP requests, database transactions, row mutations, table coverage, and before-and-after unchanged-row checks.
