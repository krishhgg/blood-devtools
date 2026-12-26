# Runtime adapter contract (`1.0.0-rc1`)

Contract identifier: `bdev.run-trace-linkage/1.0.0-rc1`
Schema version: `1.0.0-rc1`
Wire schema: `contracts/run-trace-linkage.schema.json`
Reference implementation: `sdk/node/` (Node 22 ESM, zero third-party runtime dependencies)

This document specifies the runtime adapter contract that every Blood DevTools producer SDK must satisfy. The Node 22 SDK under `sdk/node/` implements this contract first; future adapters for Python, Go, Rust, and Blood follow the same rules.

Every emitted event and batch must conform to `docs/contracts/run-trace-linkage.md` and pass both JSON Schema Draft 2020-12 structural validation (`contracts/run-trace-linkage.schema.json`) and Blood semantic validation (`pkg/contract/`).

## Operating modes (`BDEV_MODE`)

Adapters select their operating mode from explicit client configuration first and fall back to the `BDEV_MODE` environment variable. When neither is set, or when `BDEV_MODE` contains an unrecognized value, the adapter defaults to `off` without throwing.

| Mode | Instrumentation and context | Redaction and serialization | Queue and sequence assignment | Network I/O and background handles |
| --- | --- | --- | --- | --- |
| `off` | Bypassed (pass-through fast path) | None | None | None (zero timers, zero sockets) |
| `null_sink` | Full | Full | Full | None (discards serialized batch right before HTTP send) |
| `full` | Full | Full | Full | Bounded async HTTP delivery to `/v1/bdev/events` |

### `off` mode

`off` mode provides a zero-allocation fast path when capture is disabled:

- Event recording calls return immediately without allocating envelopes, redacting values, or incrementing sequence numbers.
- HTTP middleware wrappers invoke the underlying handler directly without entering async context storage or attaching response listeners.
- Outbound HTTP helpers delegate directly to the underlying client without mutating headers.
- The adapter allocates no timers, no HTTP agents, no sockets, and no background handles.
- `flush()` and `shutdown()` resolve immediately.

### `null_sink` mode

`null_sink` mode runs the entire capture pipeline without opening network sockets or transmitting bytes:

- Context extraction, conflict detection, async request isolation, default-deny redaction, envelope construction, pre-drop `producer_seq` assignment, bounded queue admission, batch assembly, JSON serialization, and configured gzip compression all execute identically to `full` mode.
- Immediately before opening an HTTP connection, the transport discards the encoded batch and increments internal null-sink counters (`batchesDiscardedNullSink`, `serializedBytes`, `compressedBytes`).
- Three-way overhead benchmarks compare `off`, `null_sink`, and `full` to separate in-process instrumentation and serialization overhead from collector network I/O.

### `full` mode

`full` mode executes the same pipeline as `null_sink` and sends each assembled `IngestBatch` to the collector endpoint:

- Method and path: `POST <collector_url>/v1/bdev/events`.
- Default collector URL: `http://127.0.0.1:4318` (resolved to `http://127.0.0.1:4318/v1/bdev/events`).
- Loopback restriction: the adapter validates `collector_url` as loopback-only (`127.0.0.1`, `localhost`, or `[::1]`) and rejects embedded URL userinfo (`user:pass@`) by default unless an explicit remote-collector override is configured.
- Content headers: `Content-Type: application/json`, plus `Content-Encoding: gzip` when gzip compression is enabled and reduces payload size (or forced).
- Authentication header: `Authorization: Bearer <producer_token>` when a producer token is configured (`BDEV_PRODUCER_TOKEN` or client option `producerToken`). The adapter never emits the producer token in envelopes, telemetry stats, or diagnostics.

## Fail-open capture guarantee

Capture must never degrade or crash the host application:

1. Recording calls, HTTP wrappers, outbound fetch helpers, background flushes, and `shutdown()` must never throw synchronous exceptions or surface unhandled promise rejections into user application code because of collector failures.
2. When the collector is unreachable (`ECONNREFUSED`), slow, hung past `requestTimeoutMs`, returns `4xx`/`5xx`/`503`, returns malformed data, or drops connections, user HTTP handlers and application logic continue with normal responses and latency.
3. When internal queue limits (`maxQueueEvents` or `maxQueueBytes`) are reached, the adapter drops events synchronously in O(1) time without blocking the caller.
4. Background flush timers and transport handles must be unreferenced (`unref()` in Node) so an unclosed SDK client never keeps a short-lived process alive.
5. Internal failures update monotonic diagnostic counters (`transportErrors`, `droppedQueueFull`, `droppedQueueBytes`, `droppedOversized`, `droppedTransport`, `droppedShutdown`) without logging raw payload bytes or credentials.

## Producer identity, sequence ordering, and batch retry semantics

### Fresh `producer_id` per process or worker start

Every OS process start, worker restart, or fresh client instance mints a new `producer_id` conforming to `OpaqueId` (`^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$`, for example `prod_<24-hex>`). Sequence numbers are scoped to a single `producer_id`. Restarting a worker mints a fresh `producer_id` and starts `producer_seq` cleanly at `"1"`.

Adapters never infer attribution from PIDs or ports and never reuse an old `producer_id` after restart.

### Pre-drop `producer_seq` assignment and `dropped_before_batch`

Each producer maintains a strictly monotonic unsigned 64-bit integer counter starting at `1` (`BigInt` in JavaScript, serialized as `DecimalU64` strings `"1"`, `"2"`, ...):

1. The adapter assigns `producer_seq` **strictly before** bounded queue admission checks (event count limit, total byte limit, and single-event batch byte limit).
2. If the bounded queue rejects the event (or evicts an older queued event under `drop_oldest`), the dropped event still consumed its `producer_seq`.
3. The resulting gap in delivered `producer_seq` values makes exact event loss visible to the collector and to read-time completeness queries.
4. The adapter tracks dropped events in a pending drop counter (`droppedBefore`) attached to the next surviving event in `producer_seq` order.
5. When assembling an `IngestBatch` (at least 1 and at most `maxBatchEvents <= 1000` events, within `maxBatchBytes`), the transport stops a batch before any queued item with a non-zero `droppedBefore` once the batch already holds at least one event. Each batch therefore carries contiguous `producer_seq` values and a `dropped_before_batch` `DecimalU64` string equal to the exact drops that occurred immediately before `events[0]`.
6. Every member event in `batch.events` must have `event.producer_id === batch.producer_id`.

### Batch retry identity and `503 Retry-After`

Once the transport builds an `IngestBatch`, it mints a unique `batch_id` (`OpaqueId`) and serializes the batch payload once before entering the retry loop:

- Across every retry attempt for that batch, `batch_id`, `producer_id`, `dropped_before_batch`, and `events` remain byte-for-byte identical.
- Retries never increment or reset `dropped_before_batch` on the in-flight batch, preventing double-counting when the collector deduplicates `(producer_id, batch_id)`.
- On `503 Service Unavailable` or `429 Too Many Requests`, the adapter parses `Retry-After` (delta seconds or HTTP-date, clamped to `[0, maxRetryDelayMs]`) and retries up to `maxRetries`.
- On retryable server errors (`500`, `502`, `504`, `408`) or transient transport errors (timeouts, connection resets, `ECONNREFUSED`), the adapter retries with bounded exponential backoff up to `maxRetries`, bounded by any active shutdown deadline.
- On non-retryable `4xx` responses (`400`, `401`, `403`, `409`, `413`, `422`), the adapter stops retrying immediately and increments `batchesRejected`.
- If a batch fails permanently with definite non-delivery (for example `503` retries exhausted or `ECONNREFUSED`), the adapter carries the undelivered `dropped_before_batch + events.length` forward into `pendingDrops` for the next batch and increments `droppedTransport`. On ambiguous timeouts where the collector might have committed the batch, the adapter does not double-count `dropped_before_batch`; sequence gaps expose any missing events if the batch was not stored.

## Context propagation and security boundaries

### Per-request async isolation

Adapters isolate active correlation context per concurrent request or background job execution:

- In Node, context lives in `node:async_hooks` `AsyncLocalStorage`.
- Concurrent overlapping requests on the same route, timestamp, and port must never leak `trace_id`, `span_id`, `run_id`, `fork_id`, or any other correlation identifier across requests.
- `run_id` (logical run carried in request or job context) remains strictly separate from `process_run_id` (the launch session of the OS process or worker).

### W3C trace context and canonical `x-bdev-*` carriers

Adapters parse and propagate W3C `traceparent` and `tracestate` alongside all 15 canonical `x-bdev-*` headers defined in `docs/contracts/run-trace-linkage.md`:

- `x-bdev-project-id` (`project_id`)
- `x-bdev-worktree-id` (`worktree_id`)
- `x-bdev-preview-id` (`preview_id`)
- `x-bdev-group-id` (`group_id`)
- `x-bdev-service-id` (`service_id`)
- `x-bdev-scenario-id` (`scenario_id`)
- `x-bdev-checkpoint-id` (`checkpoint_id`)
- `x-bdev-fork-id` (`fork_id`)
- `x-bdev-verification-id` (`verification_id`)
- `x-bdev-run-id` (`run_id`)
- `x-bdev-process-run-id` (`process_run_id`)
- `x-bdev-action-id` (`action_id`)
- `x-bdev-request-id` (`request_id`)
- `x-bdev-replay-id` (`replay_id`)
- `x-bdev-attempt-id` (`attempt_id`)

Validation rules on inbound carriers:

1. `traceparent` must match `version-trace_id-parent_id-trace_flags` with lowercase hex `version != "ff"` (`"00"` requires exactly 4 fields), 32-hex non-zero `trace_id`, 16-hex non-zero `parent_id`, and 2-hex `trace_flags`. Invalid values are ignored without throwing.
2. `tracestate` is accepted up to 512 bytes. Vendor key `bdev` may carry compact claims such as `bdev=r:<run_id>` (or `;`-separated `key:val` pairs such as `r` for `run_id`, `f` for `fork_id`, `p` for `project_id`).
3. Every `x-bdev-*` value must satisfy `OpaqueId`. Invalid values are ignored without throwing.
4. Inbound correlation headers are labels only and never grant authentication, authorization, replay permission, or store access.

### Carrier conflict preservation

When two or more carriers supply differing values for the same `CarrierField` (for example, `x-bdev-run-id` disagrees with `tracestate`, duplicate `x-bdev-*` headers disagree, or an inbound header disagrees with an ambient environment carrier):

1. The adapter never picks a winner silently.
2. The adapter leaves the resolved field `null` on `IngestEventEnvelope` (satisfying Blood semantic rule `carrier_conflict_resolved_field_set`).
3. The adapter records all distinct claims in `carrier_conflicts[]` (2 to 16 claims per field, `carrier` 1 to 64 chars, `value` 1 to 256 chars, up to 32 conflict entries).

### Outbound header forwarding allowlist

Adapters must never leak internal correlation identifiers to arbitrary third-party hosts:

- Outbound HTTP helpers forward `x-bdev-*` headers, `traceparent`, and `tracestate` only when the parsed target URL hostname matches an explicit local allowlist.
- Default allowlist: `127.0.0.1`, `localhost`, `[::1]`, and `*.bdev.localhost` (case-insensitive hostname match after URL parsing, never substring matching on raw URLs).
- Wildcard `*` entries are rejected.
- For any non-allowlisted host (such as `https://third-party.example.com`), the adapter never attaches `x-bdev-*`, `baggage`, `traceparent`, or `tracestate` headers and strips any caller-supplied `x-bdev-*`, `baggage`, `traceparent`, or `tracestate` headers from outbound requests.

## Default-deny SDK pre-redaction

Adapters redact sensitive data in-process before envelope assembly and JSON serialization, matching the policy in `pkg/redact/`:

1. **HTTP headers (default-deny):** Keep only explicitly safe non-credential metadata headers; strip `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, `X-Auth-Token`, and all other non-allowlisted headers. Record stripped or scrubbed header names as lowercase sorted tokens (`^[a-z0-9-]{1,128}$`, max 64) in `redacted_header_names`.
2. **URLs and routes:** Always strip `user:pass@` userinfo (scanning to the final `@` in the authority), query strings (`?...`), and fragments (`#...`). Fail closed on dynamic credential and opaque token path segments: redact segments following credential/token keywords (`reset`, `verify`, `magic-link`, `invite`, `confirm`, `activate`, `session`, `auth`, `oauth`, `secret`, `key`, `password`, `signed`, `share`, `webhook`, `unsubscribe`, and related compounds) and redact standalone high-entropy tokens (JWTs, UUIDs/ULIDs, hex strings, mixed-class opaque tokens, matrix parameters, emails, and percent-encoded path separators) to `[REDACTED]`. Prefer explicit developer-supplied route templates (such as `/api/conversations/:id`) while preserving clean static route segments and small numeric resource IDs. Malformed URLs collapse to `[REDACTED_MALFORMED_URL]` / `/[REDACTED]` with zero raw bytes retained.
3. **SQL queries:** Normalize string literals (`'...'`, `E'...'`, `$$...$$`, `$tag$...$tag$`, plus dialect-aware double-quoted `"..."` literals in SQLite, MySQL, and non-identifier values) and numeric/hex literals into `?` while preserving identifiers and positional placeholders (`$1`, `?`), and omit raw SQL parameters by default (`params_omitted: true`).
4. **Redis commands:** Omit Redis values by default (`value_omitted: true`) and normalize keys into safe patterns (`session:<redacted>`, `user:<id>`, `<uuid>`, `<ip>`).
5. **AI calls:** Omit prompts and model outputs by default (`prompt_omitted: true`, `output_omitted: true`) and always set explicit `price_source`.
6. **Errors and stack frames:** Fail closed across multiline PostgreSQL `DETAIL:`, `CONTEXT:`, and `WHERE:` clauses, redact value-bearing PostgreSQL primary diagnostics (`invalid input syntax for type ...: "..."`, `invalid input value for enum ...: "..."`, `value "..." is out of range`, `date/time field value out of range: "..."`, `malformed ... literal: "..."`, `syntax error at or near "..."`, `time zone "..." not recognized`), normalize `STATEMENT:`, `QUERY:`, `LINE <N>:`, and bare `SQL statement "..."` SQL literals, redact embedded URLs (stripping userinfo, queries, fragments, and credential/opaque path segments via the same URL redaction policy), scrub inline credentials (JWTs, PEM private keys, full `Authorization`/`Proxy-Authorization` values across all schemes, `Bearer`/`Basic`/`Digest` values, known API token prefixes, `key=value` secrets, connection-string userinfo), and replace local home paths (`/Users/<name>`, `/private/Users/<name>`, `/home/<name>`, `C:\Users\<name>`) with `<local-path>`.
7. **Project-scoped synthetic test data opt-in:** Non-credential synthetic categories (`http_body`, `sql_params`, `row_values`, `redis_value`, `ai_content`) may be enabled only when `syntheticOptIn: true`, `localTestTarget: true`, a valid `projectId` is configured, and the event's `project_id` matches that exact `projectId`. Credentials (`credential`) and PostgreSQL `DETAIL:` (`pg_detail`) remain denied unconditionally under every configuration.
8. **Producer-forbidden read-time fields:** Adapters never emit `attribution`, `link_state`, `ingest_seq`, or `attribution_conflicts`, and never attach `durability` to non-`db.*` events.

## Bounded flush and shutdown

Adapters expose asynchronous `flush(timeoutMs?)` and `shutdown(timeoutMs?)` methods:

- `flush(timeoutMs?)` drains currently queued events up to the timeout deadline and resolves with a status summary (`{ ok, timedOut, flushedEvents, remainingQueueLength }`) without throwing.
- `shutdown(timeoutMs?)` stops accepting new events, clears background timers, attempts to flush remaining queued batches within `timeoutMs` (default `3000` ms), aborts any in-flight HTTP requests that exceed the deadline, counts any remaining unsent events in `droppedShutdown`, and resolves cleanly without throwing.
- Calling `shutdown()` multiple times is idempotent.

## Conformance verification

Every runtime adapter must pass an automated executable conformance suite verifying:

1. Independent behavior of `off`, `null_sink`, and `full` modes (including zero handles in `off` and zero network bytes in `null_sink`).
2. 100% validation of every emitted `IngestEventEnvelope` and `IngestBatch` against `contracts/run-trace-linkage.schema.json` (JSON Schema Draft 2020-12) and Blood semantic invariants.
3. Zero context contamination across concurrent overlapping requests hitting the identical route, timestamp, and port.
4. Fresh `producer_id` and `producer_seq = "1"` reset on worker restart, with `process_run_id` kept distinct from request/job `run_id`.
5. Pre-drop `producer_seq` ordering under bounded queue saturation, reconciling delivered sequences, `dropped_before_batch`, and visible sequence gaps with offered events.
6. Identical `(producer_id, batch_id)`, `dropped_before_batch`, and `events` across `503 Retry-After` retries.
7. Clean flush on `shutdown()` when the collector is healthy and bounded non-throwing completion when the collector hangs or refuses connections.
8. Fail-open handler execution when the collector port is closed or hung.
9. Loopback-only outbound `x-bdev-*` forwarding and zero secret/credential leakage under default and synthetic opt-in modes.
