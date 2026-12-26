# `pkg/otlp` (`bdev.otlp`)

Pure OpenTelemetry OTLP and native `/v1/bdev/events` ingest decoders for Blood DevTools.

## Capabilities and dependency boundary

- Production `bdev.otlp` declares `caps: []` and depends only on `bdev.contract`, `bdev.redact`, `bdev.store_api`, and Blood's pure `proto` wire package (`caps: []`).
- Blood's `otel` package is restricted strictly to `test_deps` for encoder-to-decoder interoperability tests. All pure decoder, redaction, bounds, adversarial, and `otel` encoder interop tests run in tier `Pure` under both native and `--engine vm` test execution.

## Supported endpoints and encodings

| Endpoint | Request format | Content-Type | Content-Encoding | Normalized record |
| --- | --- | --- | --- | --- |
| `/v1/traces` | `ExportTraceServiceRequest` | `application/x-protobuf`, `application/json` | `identity`, `gzip` | `TelemetryRecord.GenericSpan(NormalizedSpan)` |
| `/v1/logs` | `ExportLogsServiceRequest` | `application/x-protobuf`, `application/json` | `identity`, `gzip` | `TelemetryRecord.GenericLog(NormalizedLog)` |
| `/v1/metrics` | `ExportMetricsServiceRequest` | `application/x-protobuf`, `application/json` | `identity`, `gzip` | `TelemetryRecord.GenericMetric(NormalizedMetricPoint)` |
| `/v1/bdev/events` | `IngestEventEnvelope` or `IngestBatch` | `application/json` | `identity`, `gzip` | `TelemetryRecord.ContractEvent(ValidatedEvent)` |

## Wire validation and unknown-field policy

- **Unknown fields in OTLP.** Both the Protobuf and JSON OTLP decoders ignore unknown fields per Proto3 forward-compatibility rules while still charging `CodecLimits.max_total_work_units` and enforcing `CodecLimits.max_nesting_depth`. Native `/v1/bdev/events` rejects unknown fields strictly through `bdev.contract`.
- **Pre-decode wire ID validation.** Raw wire IDs are validated before normalized records are constructed:
  - Protobuf `trace_id`: exact 16 non-zero bytes. `span_id`: exact 8 non-zero bytes. Non-empty `parent_span_id`: exact 8 non-zero bytes (wrong lengths are rejected, never silently zeroed to root). Span links enforce the same exact 16-byte and 8-byte non-zero rules.
  - JSON `traceId`: exact 32 lowercase non-zero hex characters (base64 is rejected). `spanId` and non-empty `parentSpanId`: exact 16 lowercase non-zero hex characters.
  - Logs without `trace_id` or `span_id` remain `.None` (unattributed). Non-empty log IDs must satisfy the same exact wire rules.
- **OTLP JSON 64-bit numbers and enums.** 64-bit timestamps and counts accept canonical base-10 strings (full `u64` / `i64` range) or safe JSON integers (`<= 9007199254740991`). Unquoted unsafe JS integers and numeric overflows are rejected. `SpanKind`, `StatusCode`, `SeverityNumber`, and `AggregationTemporality` accept both OTLP integers and canonical OTLP enum names.
- **Checked arithmetic and bounds.** `end_unix_ns < start_unix_ns` (or `time_unix_ns < start_unix_ns` on metrics) never traps; it rejects the record cleanly with `end_before_start`. Gzip decompression enforces both `max_compressed_bytes` and streaming `max_expanded_bytes`, rejecting zip bombs with `PayloadTooLarge` (HTTP 413) while preserving the configured `limit_bytes` through `DecodeOutcome.to_store_ingest_error`. Both OTLP and native `/v1/bdev/events` decoders charge `CodecLimits.max_total_work_units` across the full decoded structure and through OTLP finalization/redaction, store and sanitize shared `Resource`, `InstrumentationScope`, and `Metric` headers once per group while charging byte-weighted fan-out work units per child record, and cap `RedactionReport` diagnostic field lists at `MAX_REDACTION_DIAGNOSTIC_FIELDS` (256) with a deterministic `[additional_fields_capped]` sentinel.
- **Metric flags, `oneof` wire order, and Proto3 defaults.** Number, Histogram, and Summary data points parse OTLP `flags` in both Protobuf and JSON and reject staleness markers (`DATA_POINT_FLAGS_NO_RECORDED_VALUE_MASK = 1`) with `metric_point_no_recorded_value` instead of emitting synthetic measurements. `Metric.data` selects its `oneof` member in wire order (last different member wins; consecutive occurrences of the same Protobuf message member merge per Proto3 rules). `SummaryDataPoint.sum` normalizes omitted values to its Proto3 default `0.0` (`sum_bits = .Some(0)`), while `HistogramDataPoint.sum` stays `.None` when omitted.

## Redaction, correlation labels, and completeness

- Every OTLP span, log, and metric point passes through `bdev.redact` at `RedactionBoundary.PrePersistence` before leaving `pkg/otlp`, including `resource_schema_url` and `scope.schema_url` (URL-redacted), key-specific redaction on every element inside `StrArray` and heterogeneous arrays, and recursive streaming redaction inside nested `KvList` attributes and structured log bodies through a cap-aware JSON writer (`<= max_field_bytes`, bounded by `max_json_depth`) while monotonically preserving parent redaction modes (SQL, URL, route, host, Redis key, SQL fingerprint) across nested `KvList` and array values. Credentials, non-allowlisted `http.request.header.*` values, `process.command_args` / `process.command_line` / container command-argument attributes, URL userinfo and query strings, SQL literals in `db.query.text` / `db.statement`, Redis values and credential-bearing Redis commands, `graphql.document` / `graphql.variables`, `gen_ai.*` / `llm.*` prompts, outputs, and tool/function definitions, PostgreSQL `DETAIL:` clauses, local paths in `exception.message` / `exception.stacktrace` / status messages, and log bodies are excluded or scrubbed by default. Project-scoped `SyntheticOptIn` applies only when the authenticated out-of-band `DecodeOptions.trusted_project_id` matches `policy.project_id` (self-declared telemetry `bdev.project_id` attributes and `x-bdev-project-id` headers never grant opt-in authority) and never permits real credentials, command arguments, or `DETAIL:`.
- Optional `bdev.*` resource, scope, and record attributes and `x-bdev-*` HTTP correlation headers are extracted as labels only, never as authorization. When two carriers supply conflicting valid values for the same field, the field stays `.None` and a `CarrierConflict` is recorded.
- Foreign OTLP records always carry `Completeness.Unknown` and `EvidenceSource.ExternalOtlp`.

## Deduplication identities, foreign-span `event_id`, and retry policy

- **Foreign span `event_id` derivation.** Every accepted `NormalizedSpan` populates `event_id` via `bdev.store_api.foreign_span_event_id(span)`, which computes `otlp_span_<64-lower-hex-sha256>` over all normalized fields of `NormalizedSpan` (excluding `event_id`).
- **Foreign span dedupe and retry policy.** Each span carries `DedupKey.ForeignSpan { trace_id, span_id, content_digest }`. When a stored `(trace_id, span_id)` receives a subsequent delivery, `classify_foreign_span_retry(existing_digest, incoming_digest)` classifies identical digests as `IdempotentExactRetry` and divergent digests as `ConflictDifferentContentSameSpanId` (rejecting silent overwrite).
- **Foreign log dedupe.** Each log carries `DedupKey.ForeignLog { batch_identity, content_digest, batch_record_index }`, where `batch_identity` defaults to `bdev.store_api.foreign_log_batch_identity(normalized_logs)` (or an explicit caller override via `DecodeOptions.with_log_batch_identity`). Identical logs at different indices in one batch or across distinct batches stay separate while exact batch retries share the same dedupe key.
- **Foreign metric dedupe.** Each metric point carries `DedupKey.ForeignMetric { content_digest }`, keeping distinct timestamps, attributes, and values separate while deduplicating exact retries.
- **Native contract events.** Sequenced events deduplicate on `(producer_id, producer_seq)` and unsequenced `external_otlp` contract events deduplicate on `event_id`.

## Offline OpenTelemetry SDK fixtures

- `pkg/otlp/fixtures/generate-sdk-fixtures.mjs` runs the pinned OpenTelemetry JS SDK v3.2.0 providers and in-memory exporters (`TracerProvider` with `SimpleSpanProcessor` and `InMemorySpanExporter`, `LoggerProvider` with `SimpleLogRecordProcessor` and `InMemoryLogRecordExporter`, and `MeterProvider` with `PeriodicExportingMetricReader` and `InMemoryMetricExporter`) with deterministic IDs, sampler, attribute limits, and timestamps. It serializes the captured spans, log records, and collected `ResourceMetrics` batches with `@opentelemetry/otlp-transformer` (`Protobuf*Serializer` and `Json*Serializer`).
- The generator writes committed `.pb`, `.json`, and `.expected.json` files for traces, logs, and metrics under `pkg/otlp/fixtures/` so `pkg/otlp/otlp_fixture_tests.blood` runs offline in CI without Node or network access.
- To regenerate the fixtures locally after installing the pinned generator lockfile:
  - `cd pkg/otlp/fixtures/generator && npm ci --ignore-scripts`
  - `node pkg/otlp/fixtures/generate-sdk-fixtures.mjs`
