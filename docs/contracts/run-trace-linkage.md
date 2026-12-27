# Run and trace linkage contract (`1.0.0-rc1`)

Contract identifier: `bdev.run-trace-linkage/1.0.0-rc1`
Schema version: `1.0.0-rc1`
Schema file: `contracts/run-trace-linkage.schema.json` (JSON Schema Draft 2020-12)
Reference validator: `pkg/contract/` (`bdev.contract`)

This document specifies how Blood DevTools represents, validates, propagates, and attributes backend execution events. Blood DevTools runs standalone against instrumented applications. Sibling tools such as `blood-localhost` and `blood-time-machine` attach their own correlation identifiers through this contract without sharing private databases or inferring links from timing heuristics.

## Status and compatibility rules

`1.0.0-rc1` is a release candidate. Do not treat `1.0.0` as frozen until both `blood-localhost` and `blood-time-machine` verify the immutable fixture suite under `contracts/fixtures/` against their own producers and consumers.

Compatibility rules from `1.0.0-rc1` onward:

1. Every wire message carries both `contract_id` and `schema_version`. Validators reject unknown or mismatched versions.
2. Patch releases (`1.0.x`) only clarify wording or fix validator bugs without altering accepted wire formats.
3. Minor releases (`1.x.0`) may add optional fields, new `kind` variants, or new `evidence_source` variants only when older fields keep their exact meaning and grammar.
4. Breaking changes to required fields, identifier grammars, axis semantics, or integer encoding require a new major version (`2.0.0`) and a new `contract_id`.
5. Promoting `1.0.0-rc1` to `1.0.0` requires green parity checks across `blood-devtools`, `blood-localhost`, and `blood-time-machine` against a pinned fixture commit.

## Canonical identifiers and wire encodings

### W3C trace context identifiers

- `trace_id` and `replay_of_trace_id`: exactly 32 lowercase hexadecimal ASCII characters matching `^[0-9a-f]{32}$`. The all-zero value `00000000000000000000000000000000` is invalid.
- `span_id` and `parent_span_id`: exactly 16 lowercase hexadecimal ASCII characters matching `^[0-9a-f]{16}$`. The all-zero value `0000000000000000` is invalid.
- `trace_flags`: optional 2-character lowercase hexadecimal string matching `^[0-9a-f]{2}$`.
- `tracestate`: optional W3C `tracestate` string, 1 to 512 bytes.

### Opaque DevTools and sibling identifiers

All DevTools-owned, application-owned, and sibling-owned identifiers are opaque, case-sensitive ASCII tokens matching:

```text
^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$
```

Producers and consumers must treat these identifiers as opaque equality keys. Never parse structure, timestamps, process IDs, or hostnames out of an identifier. Sibling tools may choose readable prefixes for their own IDs, such as `sc_` (`scenario_id`), `cp_` (`checkpoint_id`), `fk_` (`fork_id`), and `vr_` (`verification_id`) in Blood Time Machine, while the wire contract validates all of them with `OpaqueId`.

### Unsigned 64-bit integer strings and safe JSON integer counters

All 64-bit unsigned integers use canonical base-10 ASCII strings on the wire so JavaScript runtimes and JSON parsers never lose precision above `2^53 - 1`:

- Wire pattern: `^(0|[1-9][0-9]{0,19})$` (no leading zeros except `"0"`, no sign prefix, no whitespace).
- Numeric range: `0` through `18446744073709551615` (`u64::MAX`).
- Fields encoded as `DecimalU64`: `producer_seq`, `time_unix_ns`, `end_unix_ns`, `duration_ns`, `mono_ns`, `ingest_seq`, `cost_nano_usd`, `self_time_ns`, `alloc_bytes`, and `dropped_before_batch`.

Unbounded JSON integer counters use `SafeUint` (`0` through `9007199254740991`, `2^53 - 1`) or `PositiveSafeUint` (`1` through `9007199254740991`) so JavaScript JSON decoders and Blood integer parsers agree without silent rounding. This cap applies to `DbQueryPayload.row_count`, `DbChangePayload.row_count`, `DbSnapshotDiffPayload.{rows_added, rows_updated, rows_deleted}`, `DbTxPayload.{schema_version_before, schema_version_after, statement_count, affected_row_count}`, `HttpRequestPayload.{request_body_bytes, response_body_bytes, stream_event_count, stream_bytes_captured}`, `RedisCommandPayload.pipeline_length`, `JobExecutionPayload.{attempt_number, max_attempts}`, and `AiCallPayload.{input_tokens, output_tokens, cached_tokens}`.

For Phase 3 HTTP and database inspector extensions (`db.tx`, nullable `HttpRequestPayload.status_code`, headers, streaming, redirect hops, savepoints, table coverage, and shared inspector views), see [phase3-evidence-contract.md](phase3-evidence-contract.md).

### Digest encoding and HTTP authority

- `Sha256Digest`: `before_digest` and `after_digest` on `check.invariant` payloads use `^sha256:[0-9a-f]{64}$` (a full 64-character lowercase SHA-256 hex digest).
- `HttpRequestPayload.target_host`: the normalized HTTP `Host` authority (`host` or `host:port`, 1 to 255 characters), such as `api-prev-01.bdev.localhost:4312`.

### Sequence numbering, run separation, and batch identity

- Separate `run_id` from `process_run_id`. `run_id` identifies the logical run that caused the work, carried in request or job context. `process_run_id` identifies the run that launched the OS process. A long-lived worker process often has a `process_run_id` that differs from the `run_id` of the job it executes.
- `(producer_id, producer_seq)` is the deduplication key and gap detector for every producer stream.
- Producers must assign `producer_seq` before the SDK queue-drop decision. If an SDK drops events under backpressure, the resulting gap in `producer_seq` exposes the exact number of lost events at ingest and read time.
- Every `IngestBatch` is scoped to a single producer. Every member event in `batch.events` must satisfy `event.producer_id == batch.producer_id`.
- `(producer_id, batch_id)` is the batch deduplication key. An exact retransmission of `(producer_id, batch_id)` with identical normalized content is idempotent and must not double-count `dropped_before_batch`. Reusing `(producer_id, batch_id)` with different content must be rejected as a conflicting batch reuse.

## Identity ownership matrix

Each identifier has a single minting owner. Consumers may read and carry identifiers owned by other components, but only the owner defines their lifecycle.

| Identifier | Minting owner | Meaning and lifecycle |
| --- | --- | --- |
| `project_id` | Localhost or workspace host | Identifies the repository or project under inspection. |
| `worktree_id` | Localhost | Identifies an isolated Git worktree managed for a branch or task. |
| `preview_id` | Localhost | Identifies a local preview instance or route target served by `blood-localhost`. |
| `group_id` | Localhost | Identifies a managed local service group or stack started together. |
| `service_id` | Localhost | Identifies one logical service within a local preview or service group. |
| `scenario_id` | Time Machine | Identifies a reproducible verification or replay scenario (example prefix `sc_`). |
| `checkpoint_id` | Time Machine | Identifies a captured state checkpoint before or after an action (example prefix `cp_`). |
| `fork_id` | Time Machine | Identifies a branched execution or storage fork created from a checkpoint (example prefix `fk_`). |
| `verification_id` | Time Machine | Identifies a verification pass checking invariants on a scenario or fork (example prefix `vr_`). |
| `run_id` | DevTools or caller | Identifies the logical execution run that triggered a request, check, or job. |
| `process_run_id` | DevTools or process launcher | Identifies the launch session of a running OS process. |
| `action_id` | DevTools or caller | Identifies a user or agent action that initiated one or more requests. |
| `request_id` | Localhost, DevTools, or App/SDK | Identifies a single inbound or outbound HTTP request. |
| `connection_id` | App/SDK or DB/Redis collector | Identifies a specific database or Redis client connection. |
| `tx_id` | App/SDK or DB collector | Identifies a database transaction on a `connection_id`. |
| `statement_id` | App/SDK or DB collector | Identifies a single SQL statement execution. |
| `job_id` | App/SDK | Identifies a background job enqueued for asynchronous execution. |
| `model_call_id` | App/SDK | Identifies a single AI model invocation. |
| `attempt_id` | App/SDK or job runner | Identifies one execution attempt of a job, request, or model call. |
| `event_id` | Producer (App/SDK or collector) | Identifies a single emitted event envelope. |
| `producer_id` | Producer (App/SDK or collector) | Identifies the event stream emitter for sequence tracking. |
| `replay_id` | DevTools replay engine | Identifies a replay session initiated by the DevTools replay engine. |
| `replay_of_run_id` | DevTools replay engine | References the original `run_id` being replayed. Must differ from the replay event's own `run_id`. |
| `replay_of_trace_id` | DevTools replay engine | References the original W3C `trace_id` being replayed. Must differ from the replay event's own `trace_id`. |
| `replay_of_request_id` | DevTools replay engine | References the original `request_id` being replayed. Must differ from the replay event's own `request_id`. |
| `replay_of_event_id` | DevTools replay engine | References the original `event_id` being replayed. Must differ from the replay event's own `event_id`. |

## Propagation and trust boundary

### HTTP carriers

Instrumented HTTP targets accept W3C `traceparent` and `tracestate` alongside explicit `x-bdev-*` correlation headers:

- `x-bdev-project-id`
- `x-bdev-worktree-id`
- `x-bdev-preview-id`
- `x-bdev-group-id`
- `x-bdev-service-id`
- `x-bdev-scenario-id`
- `x-bdev-checkpoint-id`
- `x-bdev-fork-id`
- `x-bdev-verification-id`
- `x-bdev-run-id`
- `x-bdev-process-run-id`
- `x-bdev-action-id`
- `x-bdev-request-id`
- `x-bdev-replay-id`
- `x-bdev-attempt-id`

### Trust boundary and redaction rules

1. Capture-enabled local targets treat valid `x-bdev-*` headers as correlation labels only, never as authentication or authorization.
2. Replay execution requires a dedicated single-use replay execution token issued by Blood DevTools. Presence of `x-bdev-replay-id` alone never authorizes executing a replay.
3. Reading, deleting, or exporting stored events requires the per-store authentication token. Correlation headers never grant store access.
4. Outbound HTTP clients must never forward `x-bdev-*` headers or W3C `baggage` to arbitrary third-party APIs. Forward them only to explicitly allowlisted local or test-target origins.
5. Envelopes and payloads exclude credentials by default: cookies, `Authorization` and `Proxy-Authorization` headers, API keys, tokens, passwords, request and response bodies, raw SQL parameters, Redis values, and AI prompts and outputs.
6. Synthetic test data opt-in may allow approved synthetic payloads on explicitly marked local test targets, but it never permits capturing real credentials. Replay replaces credentials with synthetic test sessions.

### Conflicting carriers and derived conflicts

When two wire carriers supply different values for the same correlation field (for example, `x-bdev-run-id` and `tracestate` disagree on `run_id`), the collector must never pick a winner silently:

1. Leave the resolved field unset (`null` or omitted) on `IngestEventEnvelope`.
2. Record all observed claims in `carrier_conflicts[]` (`CarrierConflict`: `carrier` 1 to 64 chars, `value` 1 to 256 chars, 2 to 16 claims per field).
3. At read time, Blood DevTools sets `attribution` to `conflicting`, keeps the resolved field `null`, and exposes the conflicting claims in `DerivedAttribution.attribution_conflicts[]` using `DerivedConflict` (`carrier` 1 to 256 chars so read-side provenance strings such as `event:<128-char-event-id>` fit without truncation, 2 to 64 claims per field, optional `claims_truncated: true` when claims exceed the cap).

## Five independent axes

Do not merge these five axes into a single status or confidence field. Each axis answers one question.

### 1. `evidence_source` (producer-supplied)

Names the capture mechanism that emitted the event:

- `localhost_request`: request captured at the `blood-localhost` proxy or preview boundary.
- `instrumented_span`: in-process application SDK or middleware instrumentation.
- `tx_journal`: PostgreSQL transaction journal or logical change stream.
- `sqlite_changeset`: SQLite session changeset or preupdate hook record.
- `snapshot_diff`: table diff computed between two explicit snapshots.
- `explicit_check`: explicit before-and-after keyed check asserting a state property.
- `replay_engine`: Blood DevTools safe replay engine.
- `profiler`: non-overlapping span profiler.
- `external_otlp`: event imported from an external OpenTelemetry OTLP exporter.

AI pricing provenance is separate from `evidence_source`. Every `ai.call` payload carries `price_source` with values `provider_reported`, `price_estimate`, `fixed_fixture`, or `unknown`.

### 2. `attribution` (derived at read time only)

Producers must never send `attribution` on `IngestEventEnvelope`. Validators reject envelopes containing `attribution`. Blood DevTools derives `attribution` when querying stored events:

- `direct`: correlation IDs came directly from the local execution context of the run.
- `propagated`: correlation IDs arrived via a valid inbound propagation carrier (`traceparent`, `x-bdev-*`, or job context).
- `linked`: connected to a run or trace through an explicit entry in `links[]`.
- `observed_during_run`: unattributed activity observed on the target while a run was active, with no causal or context proof.
- `unattributed`: no run, trace, or explicit link is present.
- `conflicting`: two or more carriers or links supplied contradictory values for the same correlation field.

### 3. `link_state` (derived at read time only)

Producers must never send `link_state` on `IngestEventEnvelope`. Validators reject envelopes containing `link_state`. Blood DevTools derives `link_state` when resolving `parent_span_id` and `links[]` against stored events:

- `root`: event has no `parent_span_id`.
- `resolved`: referenced parent span exists in the store and matches the trace.
- `parent_missing`: referenced `parent_span_id` has not arrived yet or was never emitted.
- `parent_evicted`: referenced `parent_span_id` belonged to a window that was evicted by retention.
- `invalid_parent`: parent reference violates trace linkage rules.

### 4. `completeness` (producer-supplied)

Reports whether the producer captured the full record within configured redaction rules:

- `complete`: all permitted metadata fields were captured without truncation.
- `truncated`: one or more fields or collections were truncated due to size limits.
- `partial`: capture started late, ended early, or missed auxiliary context.
- `unknown`: producer cannot determine whether the record is complete.

### 5. `durability` (producer-supplied for `db.*` events only)

Applies only to `db.query`, `db.change`, `db.snapshot_diff`, and `db.tx` events. Non-database events must not include `durability`. When a `db.*` event omits `durability`, the Blood validator defaults it to `unknown`:

- `committed`: the enclosing transaction committed.
- `rolled_back`: the enclosing transaction rolled back.
- `unknown`: commit outcome was not observed or could not be determined.

## Invariant checks and Blood Time Machine verdicts

Every `check.invariant` payload carries:

- `check_kind`: `row_unchanged`, `row_changed`, or `generic`.
- `outcome`: `passed`, `failed`, `inconclusive`, `regression`, `existing_failure`, `unstable`, `setup_failed`, or `obsolete`.
- `before_observed` and `after_observed`: explicit booleans recording whether keyed before and after reads occurred.
- Optional `before_digest` and `after_digest`: 64-character lowercase SHA-256 digests (`^sha256:[0-9a-f]{64}$`).

Mapping to Blood Time Machine's six verification verdicts:

| Contract `outcome` | Blood Time Machine verdict | Notes |
| --- | --- | --- |
| `passed` | `pass` | Check satisfied its assertion. |
| `regression` | `regression` | Previously passing scenario or invariant regressed. |
| `existing_failure` | `existing_failure` | Baseline already failed before the tested change. |
| `unstable` | `unstable` | Repeated verification runs disagreed. |
| `setup_failed` | `setup_failed` | Checkpoint, fork, or target setup failed before assertion evaluation. |
| `obsolete` | `obsolete` | Scenario or assertion no longer applies to the target state. |
| `failed` | (standalone failure) | Generic standalone failure outside baseline diffing. |
| `inconclusive` | (standalone inconclusive) | Observation did not collect enough evidence to decide. |

## Explicit links, replay identity, and non-heuristic attribution

Events carry optional explicit edges in `links[]`. Each link has a `kind` and at least one non-null target identifier (`trace_id`, `span_id`, `run_id`, `request_id`, `event_id`, `job_id`, `checkpoint_id`, `fork_id`, `verification_id`, or `scenario_id`):

- `job_origin`: connects a background job execution to each originating request, run, or trace. A batched job may include multiple `job_origin` entries.
- `replay_of`: connects a replay root event to the original trace, run, request, or event.
- `caused_by`: connects an event to an explicit upstream trigger outside the same span tree.
- `references`: connects an event to a related checkpoint, fork, verification, scenario, or artifact without asserting causality.

Fresh replay execution rules:

1. Every `replay.execution` event must carry non-null `replay_id`, `run_id`, and `trace_id`. A replay event must not omit `run_id` and inherit an original run via parent context.
2. Every `replay.execution` event must include at least one `replay_of` reference: a non-null `replay_of_run_id`, `replay_of_trace_id`, `replay_of_request_id`, or `replay_of_event_id`, or a `links[]` item with `kind: "replay_of"`.
3. A replay must never reuse the original `run_id`, `trace_id`, `request_id`, or `event_id` via top-level `replay_of_*` fields or `replay_of` links.

Binding non-heuristic rules:

1. Never infer trace, request, run, or fork attribution from timestamps, port numbers, PID alone, matching HTTP routes, or SQL similarity. Mark concurrent unattributed work explicitly as `observed_during_run`.
2. Standalone operation never requires sibling identifiers (`project_id`, `worktree_id`, `preview_id`, `group_id`, `service_id`, `scenario_id`, `checkpoint_id`, `fork_id`, `verification_id`) or access to sibling databases.
3. Missing mutation events never prove that a database row stayed unchanged. Proving `check_kind: "row_unchanged"` with `outcome: "passed"` requires `before_observed: true`, `after_observed: true`, and no differing `before_digest`/`after_digest`.
4. Out-of-order arrival must not change `attribution`. Only `link_state` may transition from `parent_missing` to `resolved` when the parent arrives later.
5. Duplicate `(producer_id, producer_seq)` with identical normalized content is idempotent. A duplicate `(producer_id, producer_seq)` with conflicting content must be rejected and counted as a producer sequence conflict.

## Validation boundary: structural vs semantic

Two independent validators enforce this contract:

1. **Structural validator (`contracts/run-trace-linkage.schema.json` with pinned AJV Draft 2020-12 and `pkg/contract/`):** enforces JSON syntax, exact `contract_id` and `schema_version`, required fields, `additionalProperties: false`, rejection of producer-supplied `attribution`, `link_state`, `ingest_seq`, and `attribution_conflicts`, identifier regexes and non-zero W3C checks, decimal-u64 regex, `SafeUint` / `PositiveSafeUint` integer bounds (`<= 9007199254740991`), `Sha256Digest` format, enum domains, non-DB `durability` prohibition, non-empty `links[]` targets, required `replay.execution` identity (`replay_id`, `run_id`, `trace_id`, and at least one `replay_of` reference), per-`kind` typed payloads (including required `price_source` on `ai.call` and `check_kind` on `check.invariant`), `IngestBatch`, and `StoredEvent` (`DerivedConflict`).
2. **Semantic validator (`pkg/contract/`):** enforces cross-field and numeric invariants that JSON Schema Draft 2020-12 does not express:
   - `u64_overflow`: rejects any `DecimalU64` string greater than `18446744073709551615` using checked arithmetic.
   - `end_before_start`: rejects `end_unix_ns < time_unix_ns` before subtraction so unsigned underflow cannot occur.
   - `duration_mismatch`: rejects when `time_unix_ns`, `end_unix_ns`, and `duration_ns` are all present and `end_unix_ns - time_unix_ns != duration_ns`.
   - `self_parent_span`: rejects `parent_span_id == span_id`.
   - `replay_reuses_trace_id`: rejects `replay_of_trace_id == trace_id` or a `replay_of` link matching `trace_id`.
   - `replay_reuses_run_id`: rejects `replay_of_run_id == run_id` or a `replay_of` link matching `run_id`.
   - `replay_reuses_request_id`: rejects `replay_of_request_id == request_id` or a `replay_of` link matching `request_id`.
   - `replay_reuses_event_id`: rejects `replay_of_event_id == event_id` or a `replay_of` link matching `event_id`.
   - `tx_journal_missing_tx_id`: rejects `tx_journal` or `sqlite_changeset` database events missing `tx_id`.
   - `tx_evidence_missing_connection_id`: rejects `tx_journal` or `sqlite_changeset` database events missing `connection_id`.
   - `carrier_conflict_resolved_field_set`: rejects an envelope that lists a field in `carrier_conflicts[]` while also populating that resolved field.
   - `incomplete_row_invariant`: rejects a `check.invariant` event with `check_kind: "row_unchanged"` and `outcome: "passed"` when `before_observed` or `after_observed` is `false`.
   - `contradictory_row_invariant`: rejects a `check.invariant` event with `check_kind: "row_unchanged"` and `outcome: "passed"` when both `before_digest` and `after_digest` are present and differ.
   - `batch_producer_mismatch`: rejects an `IngestBatch` whose member event has `event.producer_id != batch.producer_id`.
   - `http_completed_missing_status_code`: rejects a `completed` (or omitted outcome) or `redirected` `http.request` event whose `status_code` is `null` or omitted.
   - `http_unapproved_body_preview`: rejects `request_body_preview`, `response_body_preview`, or `stream_events[].data_preview` when `body_omitted` is `true`, the matching side's `*_body_omitted` is `true`, or `synthetic_payload_allowed` is not `true`.
   - `http_credential_header_leak`: rejects any credential header in `request_headers` or `response_headers` when `redacted` is `false` or `value_redacted` contains raw data.
   - `db_tx_outcome_durability_mismatch`: rejects contradictions between `db.tx` `payload.outcome` and envelope `durability`/`completeness` (including requiring `durability: "committed"` and `completeness: "partial"` or `"truncated"` for `committed_journal_missing`).
   - `db_tx_id_mismatch` and `db_connection_id_mismatch`: reject mismatches between envelope and payload `tx_id` or `connection_id`.
   - `db_values_present_when_omitted`: rejects non-empty `before_values` or `after_values` on `db.change` when `values_omitted` is `true`.
   - `db_unapproved_column_value`: rejects any `db.change` column value whose `column` is missing from `approved_columns`.
   - `db_credential_column_leak`: rejects unredacted credential column values on `db.change`, even when listed in `approved_columns`.
   - `duplicate_key`: rejects duplicate JSON object keys on ingest envelopes, batches, and stored events.
   - Defaulting rule: a `db.*` event that omits `durability` resolves to `Durability.Unknown`.

## Fixture suites

Shared fixtures live under `contracts/fixtures/`:

- `contracts/fixtures/structural/valid/*.json`: `IngestEventEnvelope` cases that must pass both JSON Schema Draft 2020-12 and Blood validation.
- `contracts/fixtures/structural/invalid/*.json`: `IngestEventEnvelope` cases that must fail both JSON Schema Draft 2020-12 and Blood validation.
- `contracts/fixtures/semantic/invalid/*.json`: `IngestEventEnvelope` cases that must pass JSON Schema Draft 2020-12 and fail Blood semantic validation with the exact error code listed in `contracts/fixtures/semantic/invalid/manifest.json`.
- `contracts/fixtures/batch/{valid,invalid,semantic_invalid}/*.json`: `IngestBatch` fixtures validated by both AJV and Blood (`semantic_invalid/manifest.json` tracks expected Blood error codes).
- `contracts/fixtures/stored/{valid,invalid}/*.json`: `StoredEvent` fixtures validated by both AJV and Blood, including read-side `DerivedConflict` claims with long derived carriers (`event:<128-char-id>`).
