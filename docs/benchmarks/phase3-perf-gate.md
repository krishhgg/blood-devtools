# Phase 3 performance gate benchmark report

## Scope of the measurements

[Section 10](#10-results-with-the-corrected-runner) reports the latest valid pair, measured at `5c3b4a9`. The later sequence-zero correction has no undisturbed pair. [Section 11](#11-timed-runs-of-the-sequence-zero-correction) lists every attempt to measure it. Both `5c3b4a9` runs passed the cold and warm latency gate. Median sustained ingestion across their ten repetitions was 6,302.7 events/s, below the provisional 10,000 events/s objective. Sections 1–9 describe earlier revisions. Their pass results apply only to the checks each revision ran.

Sections 1–5 record the original comparison at `93bf2900d8f47aad4aab6b4f8b4a8b1ff5c7503d`. Section 7 preserves two later queue failures and two successful runs at `869d044`. Both versions counted HTTP successes without requiring each concurrent read and delete to return the expected data. Their throughput and latency measurements stand, but their concurrency checks could pass with empty persistent reads and ineffective deletes. Section 8 covers the first correction to the concurrent checks. Sections 1–8 predate the association, crash and retention checks in section 9. Those earlier runs compared event, trace and transaction IDs as independent sets and did not verify transaction durability or membership. The runner requested a forced termination, measured WAL size before exit and reported final live bytes without enforcing the cap.

## Original comparison

The original candidate used `PRAGMA synchronous = FULL`, post-commit write acknowledgements and default-deny redaction.

- **115,200-row `run_view` latency (mandatory gate: cold and warm p95 below 100 ms):** PASS. Cold `GET /v1/admin/runs/<run_id>` dropped from `12.72 ms` median (`p95 = 13.88 ms`) on baseline `9a0ff14` to `4.76 ms` median (`p95 = 5.10 ms`, range `4.68 to 5.10 ms`, `N = 5` independent restarts), which is `2.67x` faster and `19.6x` below the 100 ms ceiling. Warm `run_view` dropped from `9.47 ms` median (`p95 = 12.44 ms`) to `3.77 ms` median (`p95 = 4.42 ms`, range `3.66 to 4.49 ms`, `N = 30`), which is `2.51x` faster and `22.6x` below the 100 ms ceiling. Every queried run verified all 100 exact event IDs, exact project and fork scope, all 10 distinct trace IDs, all 10 transaction IDs with `writer_known = true`, zero conflicting events, and at most `240` SQLite rows fetched out of `115,200` stored rows.
- **Large-database startup without evicted history:** PASS. Restart open on 49,000 single-event units dropped from `27,226.0 ms` median (range `27,054.7 to 27,500.6 ms`, `N = 5`) on `9a0ff14` to `145.8 ms` median (range `140.9 to 146.2 ms`, `N = 5`), a `186.7x` speedup. Restart open on 115,200 rows (11,520 units) dropped from `2,061.5 ms` to `53.8 ms` median (`38.3x` faster), and 49,000 rows (4,900 units) dropped from `408.9 ms` to `33.5 ms` median (`12.2x` faster).
- **Sustained burst ingestion (N = 5 alternating A/B, 10s warmup plus 60s measured):** Faster by `2.00x` against same-hardware baseline `9a0ff14` (`5,888.2 ev/s` median, range `4,835.3 to 6,166.1 ev/s` vs `2,940.6 ev/s` median, range `2,706.2 to 3,103.5 ev/s`), and `3.99x` faster than the Phase 2 baseline (`1,474.7 ev/s` on `cf90387`). Zero errors, zero duplicates, zero sequence gaps, and exact conservation (`retained == accepted == sent`) across all repetitions.
- **Residual gap to provisional 10,000 ev/s objective:** Sustained 60-second multi-producer burst across ~440,000 retained rows reaches `5,888.2 ev/s` median (`58.9%` of the provisional `10,000 ev/s` target, leaving a `4,111.8 ev/s` or `1.70x` gap). At small working-set depth (`0 to 10,000` rows), ingest reaches `10,078.3 ev/s`. The writer was the busiest thread in a CPU sample. A separate syscall trace recorded a mean of 5.37 ms per `fdatasync` call. Section 4 describes what those profiles can establish.
- **Concurrent workload gate:** PASS. Over 20 seconds of simultaneous load from 2 `sdk/node` producers, 2 HTTP batch producers, 4 concurrent `run_view` readers, 16 scoped deletions (four requesting physical compaction), and a 128-frame proactive WAL checkpoint threshold, the collector ingested `75,910` events (`51,960` via `sdk/node`) with zero SDK drops, zero HTTP 500 responses, zero reader `503` rejections, zero unexpected errors across `10,565` concurrent reads (`p50 = 3.56 ms`, `p95 = 9.31 ms`), zero sequence gaps, and exact conservation (`75,510 retained + 0 evicted + 400 deleted == 75,910 accepted == 75,910 sent`).

**Saturation limit.** Two later full runs on `869d044` exhausted a producer queue during a compacting delete. Two consecutive runs under lower load passed all seven suites. See [concurrent workload follow-up](#7-concurrent-workload-follow-up) for failure evidence and a separate timing probe.

## Test environment and provenance

- **Candidate code commit:** `93bf2900d8f47aad4aab6b4f8b4a8b1ff5c7503d` (all Blood source, test, and benchmark runner files bit-identical to the benchmarked release binary)
- **Same-hardware A/B baseline commit:** `9a0ff14c9ebf61c028590b0f0524f1e12a97af6e` (`integrate/phase-2`)
- **Historical Phase 2 reference:** `cf90387` (`1,474.7 ev/s` sustained burst)
- **Hardware:** Linux ARM64 (`aarch64`, Neoverse-V2), 16 vCPU, 61 GiB RAM, Ubuntu 24.04.5 LTS, kernel `7.0.0-1021-aws`
- **Toolchains:** Blood `0.0.23` (`blood build --release bdev.app.main`), Node.js `v22.24.0`
- **Benchmark runner:** `node bench/phase3-perf-gate.mjs --full --binary <cand> --compare-binary <base>`
- **Host load disclosure:** Host 1-minute load average was `3.97` immediately before the run and dropped to `0.83` by the end of the run. Candidate Rep 0 (`4,835.3 ev/s`) and baseline Rep 0 (`2,706.2 ev/s`) both experienced that early load before settling (`5,888.2 to 6,166.1 ev/s` candidate vs `2,940.6 to 3,103.5 ev/s` baseline). Alternating A/B ordering (`cand, base`, then `base, cand`, repeating across 5 rounds) exposed both binaries to the same host noise, and every candidate repetition beat every baseline repetition by more than `1.5x`.
- **Durability and correctness settings:** All runs used release binaries, `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, post-commit HTTP 200 acknowledgements, default-deny redaction, and full causal attribution.

## Summary of optimizations in `93bf290`

1. **Schema and partial index pruning (`pkg/store/schema.blood`, `pkg/store/query.blood`, `pkg/store/delete_export.blood`):** Removed three redundant or unused indexes (`idx_records_trace_span`, `idx_records_process_run_id`, `idx_records_run_time_seq`), converted five sparse indexes (`tx_id`, `job_id`, `request_id`, `db_change`, `evidence_source`) to partial indexes with explicit `INDEXED BY` query hints, added partial `idx_records_fork_id` and `idx_evicted_units_run_exp`, raised writer `PRAGMA cache_size` from the 8 MiB default to 128 MiB (`-131072`), and removed `WHERE 1 = 1` from `execute_paged_query` so unfiltered queries use `idx_records_time_seq` instead of a full table scan. Disk footprint at 115,200 rows fell from `341.75 MiB` to `282.00 MiB` (`17.5%` smaller).
2. **Startup hydration (`pkg/store/retention_sync.blood`, `pkg/store/engine.blood`).** When `evicted_units_meta` is empty, the loader processes live units in a single pass without temporary pins. Shared evicted history can still require quadratic work (section 2). `SqliteStore.open` uses `open_writer_trusted_with_key` to skip redundant full B-tree admission walks while retaining header, lease and catalog validation.
3. **`run_view` read path (`pkg/store/query.blood`, `apps/bdev/store_actor.blood`):** Collapsed eight separate slice-table existence probes into one single `SELECT EXISTS(...)` statement, short-circuited empty generic record and run tombstone queries, and added `query_run_view_with_ledger_ro` so `GET /v1/admin/runs/<run_id>` reads `loss_ledger` by primary key instead of scanning `retention_units` via `health_snapshot_ro`.
4. **Writer hot path and group commit (`pkg/store/engine.blood`, `apps/bdev/store_actor.blood`, `apps/bdev/server.blood`):** Eliminated duplicate SHA-256 hashing and round-trip JSON re-validation on ingest, prepared hot SQL statements once per group-commit transaction, switched `producer_rows` updates to zero-copy in-place mutation that skips SQL duplicate probes when `stored_ranges` proves a sequence unseen, moved `accepted_batches` pruning to once per transaction with `O(1)` timestamp guards, guarded post-write age/tombstone sweeps in `O(1)`, moved queue-budget reservation to a shared mutex (`QueueBudgetHandle`) so up to 8 HTTP worker threads feed `StoreActor` in parallel for opportunistic zero-delay multi-batch group commit, and upgraded `ReadGate` to a writer-preferring two-semaphore turnstile so heavy concurrent readers cannot starve scoped deletion or `StoreActor`.

## 1. 115,200-row 100-event `run_view` latency gate

Fixture: `1,152` runs, `100` events per run (`115,200` total rows, `11,520` retention units), `10` distinct `trace_id` values and `10` committed `(connection_id, tx_id)` transactions per run under `project_id = "proj_bench"` and `fork_id = "fork_bench"`.

| Metric | Baseline `9a0ff14` | Candidate `93bf290` | Speedup / Change | Gate |
| --- | ---: | ---: | ---: | --- |
| Cold `run_view` median (`N = 5` restarts) | `12.72 ms` (`12.52 to 13.88 ms`) | `4.76 ms` (`4.68 to 5.10 ms`) | `2.67x` faster | PASS |
| Cold `run_view` p95 (`N = 5` restarts) | `13.88 ms` | `5.10 ms` | `2.72x` faster | `< 100 ms` PASS |
| Warm `run_view` median (`N = 30`) | `9.47 ms` (`9.33 to 12.47 ms`) | `3.77 ms` (`3.66 to 4.49 ms`) | `2.51x` faster | PASS |
| Warm `run_view` p95 (`N = 30`) | `12.44 ms` | `4.42 ms` | `2.81x` faster | `< 100 ms` PASS |
| 115.2k startup open median (`N = 5`) | `2,061.5 ms` (`2,053.0 to 2,523.3 ms`) | `53.8 ms` (`53.3 to 58.9 ms`) | `38.3x` faster | PASS |
| Target run completion-to-visible latency | `161.90 ms` | `79.33 ms` | `2.04x` faster | Verified |
| Max `sql_rows_fetched` (cold and warm) | `240` | `240` | Bounded `<= 300` | Returned rows only |
| `bdev.sqlite` file size (115,200 rows) | `341.75 MiB` | `282.00 MiB` | `-17.5%` | Verified |
| Verified event / trace / transaction IDs | `100 / 10 / 10` | `100 / 10 / 10` | Exact ID and scope match | PASS |

### Ingest throughput by retained history depth (during 115,200-row fixture build)

Measured across 4 concurrent producers sending 100-event batches in 10,000-row waves:

| History depth window | Baseline `9a0ff14` | Candidate `93bf290` | Speedup |
| --- | ---: | ---: | ---: |
| `0 to 10,000` rows | `4,196.4 ev/s` | `10,078.3 ev/s` | `2.40x` |
| `40,000 to 50,000` rows | `3,378.6 ev/s` | `7,615.3 ev/s` | `2.25x` |
| `110,000 to 115,200` rows | `2,678.7 ev/s` | `5,688.0 ev/s` | `2.12x` |
| Cumulative `0 to 115,200` rows | `3,161.1 ev/s` (`36.44s`) | `6,639.4 ev/s` (`17.35s`) | `2.10x` |

Throughput fell from `10,078.3 ev/s` at 10k rows to `5,688.0 ev/s` at 115k rows. The experiment did not isolate B-tree depth, cache effects or WAL activity.

## 2. Large-database startup open latency (49,000 rows and 115,200 rows)

These datasets contained live units without evicted history. Clean restarts measured process spawn through readiness and a successful health request after graceful shutdown with a zero-byte WAL (five repetitions per regime). The crash case was sampled once per binary.

| Dataset regime | Baseline `9a0ff14` median (range) | Candidate `93bf290` median (range) | Speedup |
| --- | ---: | ---: | ---: |
| 49,000 rows, 4,900 units (10 ev/unit), clean (`N = 5`) | `408.9 ms` (`407.6 to 413.4 ms`, `p95 = 413.4 ms`) | `33.5 ms` (`32.9 to 34.2 ms`, `p95 = 34.2 ms`) | `12.2x` |
| 49,000 rows, 4,900 units, `SIGKILL` uncheckpointed WAL (`N = 1`) | `412.0 ms` (`5.45 MiB` WAL) | `99.7 ms` (`199.07 MiB` WAL) | `4.1x` |
| 49,000 rows, 49,000 units (1 ev/unit), clean (`N = 5`) | `27,226.0 ms` (`27,054.7 to 27,500.6 ms`, `p95 = 27,500.6 ms`) | `145.8 ms` (`140.9 to 146.2 ms`, `p95 = 146.2 ms`) | `186.7x` |
| 115,200 rows, 11,520 units (10 ev/unit), clean (`N = 5`) | `2,061.5 ms` (`2,053.0 to 2,523.3 ms`, `p95 = 2,523.3 ms`) | `53.8 ms` (`53.3 to 58.9 ms`, `p95 = 58.9 ms`) | `38.3x` |

The baseline truncated the WAL every 32 writes. The candidate used a 65,536-frame threshold. The measured WAL sizes before the requested kill were 5.45 MiB and 199.07 MiB respectively. Both recovered 49,000 rows. The unequal WAL sizes and single observations limit the comparison.

### Startup with shared evicted history

For `E` evicted units sharing runs or traces, hydration stages and pins the shared units, then unpins and evicts them in timestamp order. Each replay pin change walks the unit map in `handle_pin_replay_original`. Repeating these walks can cost `O(E²)` even with no live units. Eviction also scans for surviving units. The single pass for live units in an empty eviction history gives no general linear bound on startup.

A separate local ARM64 release diagnostic on `10d56ef` used one producer, distinct traces, ten units per run and 100-event batches. After confirming the initial count, it reopened each dataset with a one-byte live cap and verified that nothing remained live. It then timed five fresh process starts per size with a warm filesystem cache. After each start it checked zero retained records and the full expected eviction count. The initial eviction was outside the timed interval.

| Evicted units | Median startup (ms) | Range (ms) |
| ---: | ---: | ---: |
| 4,000 | 132.470 | 124.477–180.098 |
| 8,000 | 455.973 | 434.551–601.860 |
| 16,000 | 1,590.015 | 1,484.191–2,669.871 |

The growing restart cost is consistent with the repeated scans. This diagnostic measured the candidate alone on a different machine from the Linux comparison. It cannot establish a baseline speedup or isolate the time spent in each function.

## 3. Sustained burst ingest (alternating A/B) and saturation gate

Workload: 4 concurrent keep-alive HTTP producers posting 100-event JSON batches to `POST /v1/bdev/events` for `10s` warmup plus `60s` measured per repetition, alternating candidate and baseline across `N = 5` pairs (10 total 70-second runs). Every repetition verified `0` HTTP errors, `0` duplicates, `0` rejected events, `0` sequence gaps, exact `retained_records == accepted == sent`, and 100-event / 10-trace / 10-transaction ID set verification on a post-burst probe run for completion-to-visible latency.

| Metric | Baseline `9a0ff14` (`N = 5`) | Candidate `93bf290` (`N = 5`) | Speedup |
| --- | ---: | ---: | ---: |
| Sustained throughput median | `2,940.6 ev/s` | `5,888.2 ev/s` | `2.00x` (`3.99x` vs Phase 2 `1,474.7 ev/s`) |
| Sustained throughput range | `2,706.2 to 3,103.5 ev/s` | `4,835.3 to 6,166.1 ev/s` | All 5 candidate reps exceed all 5 baseline reps |
| Batch ACK p50 (median across reps) | `128.70 ms` | `63.72 ms` | `2.02x` lower |
| Batch ACK p95 (median across reps) | `160.21 ms` | `69.76 ms` | `2.30x` lower |
| Completion-to-visible median (range) | `56.09 ms` (`51.73 to 60.52 ms`) | `27.52 ms` (`20.37 to 333.73 ms`) | `2.04x` lower median |
| Retained rows per 70s rep | `185,600 to 225,400` | `373,500 to 452,700` | `100%` conserved, `0` errors |

Per-repetition sustained rates:
- **Candidate `93bf290`:** `4,835.3`, `5,352.0`, `6,166.1`, `6,107.2`, `5,888.2 ev/s` (the `333.73 ms` completion-to-visible max on Rep 0 was observed with a 65,536-frame WAL threshold).
- **Baseline `9a0ff14`:** `2,706.2`, `2,940.6`, `2,762.3`, `3,103.5`, `3,073.7 ev/s`.

### Saturation `503 Retry-After` gate

Collector configured with `--max-queue-events 200 --max-queue-bytes 524288 --max-batch-events 100 --max-batch-bytes 262144` under 16 concurrent producers:

- `8` batches (`800` events) accepted with HTTP `200`, `152` batches rejected with HTTP `503`.
- `152 / 152` `503` responses carried a valid `Retry-After: 1` header.
- `0` unexpected status codes, `800` retained records, `0` sequence gaps.

## 4. Separate CPU and syscall observations

Two diagnostic bursts on `93bf290` used `--profile-burst`. Neither contributed to the reported throughput repetitions.

**CPU sample.** During a 20-second burst, `pidstat -t -u 1 12` sampled the following CPU usage as percentages of one core. The diagnostic reported 6,501.2 events/s and 162,100 retained events.

| Process or thread | Total CPU | User | System |
| --- | ---: | ---: | ---: |
| Node.js load generator | 3.25% | 2.83% | 0.42% |
| Collector process | 89.25% | 84.25% | 5.00% |
| StoreActor thread within collector | 82.33% | 77.58% | 4.75% |
| Each of eight HTTP workers | 0.75–0.83% | — | — |

The writer accounted for most collector CPU. This sample did not distinguish SQLite, JSON processing or other functions within that thread.

**Syscall trace.** A different burst under `strace -c -f -w` reported 5,488.4 events/s and 112,300 retained events across 1,123 batches. Over about 18.1 seconds the trace recorded these cumulative syscall times across threads.

| Call | Count | Cumulative time | Mean time where measured |
| --- | ---: | ---: | ---: |
| `fdatasync` | 566 | 3.040 s | 5.37 ms |
| `fsync` | 23 | 0.344 s | 14.94 ms |
| `pwrite64` | 95,837 | 0.991 s | — |
| `pread64` | 129,930 | 0.957 s | — |
| `futex` | — | 182.35 s | — |
| `epoll_pwait2` | — | 17.89 s | — |

The two sync calls together accumulated about 3.38 seconds, roughly 18.7% of the trace duration. Calls on different threads can overlap, and tracing adds overhead. This ratio cannot be assigned to writer stall time or added to the separate CPU sample. The observations motivate profiling writer work and durable sync latency together before predicting a throughput ceiling. They do not establish a function-level breakdown or a path to 10,000 events/s.

## 5. Producer-history growth, retention churn, SDK overhead, and concurrent workload

### Producer-history growth

- **Contiguous monotonic growth (20,000 events, single producer, 100 ev/batch):** First-quarter batch latency `p50 = 11.40 ms` (`p95 = 12.37 ms`), last-quarter batch latency `p50 = 12.59 ms` (`p95 = 13.54 ms`), a 1.19 ms increase in the measured median.
- **Fragmented alternating deletes:** Ingested 200 runs on one producer, requested deletion of the 100 even runs (200 records reported deleted, with compaction requested on the final delete), then ingested 50 more 20-event batches (`p50 = 2.94 ms`, `p95 = 3.13 ms`). Final state verified `21,200` retained records and `0` sequence gaps.

### Steady-state retention churn (30 seconds, 8 MiB `max_live_bytes` cap)

- `67,350` sent = `67,350` accepted = `13,050` retained + `54,300` evicted (`final_live_bytes = 8,363,050 <= 8,388,608`).
- Steady-state churn throughput: `2,241.7 ev/s` (`batch p50 = 49.29 ms`, `p95 = 65.32 ms`), `0` HTTP errors, `0` sequence gaps.

### Three-way alternating `sdk/node` overhead (`N = 6` balanced rounds/mode)

Instrumented Node HTTP server handling `1,000` requests per round (concurrency 4, 3 events per request: `http.request`, `db.query`, `redis.command`) using exact SDK options `maxBatchEvents: 100` and `maxQueueEvents: 8192`:

| SDK mode | Req/s median (range, `N = 6`) | Request p50 median | Request p95 median | Delta vs `off` | Verified collector events |
| --- | ---: | ---: | ---: | ---: | ---: |
| `off` | `9,343.7 req/s` (`7,984.7 to 9,747.2`) | `0.418 ms` | `0.448 ms` | Baseline | `0` sent |
| `null_sink` | `3,503.8 req/s` (`2,514.2 to 3,603.5`) | `1.104 ms` | `1.234 ms` | `+0.686 ms/req` (`-62.5%` req/s) | `0` sent (all discarded) |
| `full` | `3,791.4 req/s` (`2,900.9 to 3,976.2`) | `0.952 ms` | `1.501 ms` | `+0.534 ms/req` (`-59.4%` req/s) | `18,360 / 18,360` retained, `0` drops |

The median request p50 was lower in `full` mode than in `null_sink` (0.952 vs 1.104 ms), while the median p95 was higher (1.501 vs 1.234 ms). The request timings exclude the final drain, which took a median 334.9 ms in `full` mode. The test did not isolate the cause of the difference or measure overhead in an application with additional handler work.

### Concurrent workload gate (20 seconds simultaneous mixed load)

Workload: 2 `sdk/node` producers (`maxBatchEvents: 100`, `maxQueueEvents: 8192`, `requestTimeoutMs: 5000`, `maxRetries: 5`), 2 HTTP batch producers, 4 concurrent `GET /v1/admin/runs/<run_id>` readers, 16 scoped `POST /v1/admin/delete` operations (4 with `compact_storage: true`), and a proactive WAL checkpoint threshold of `128` frames.

| Metric | Measured result | Gate |
| --- | ---: | --- |
| Total events sent / accepted | `75,910 / 75,910` (`51,960` via `sdk/node`) | Exact match |
| Retained + evicted + deleted | `75,510 + 0 + 400 = 75,910` | `100%` conserved |
| SDK dropped events / internal errors | `0 / 0` | `0` PASS |
| HTTP writer errors / sequence gaps | `0 / 0` | `0` PASS |
| Scoped deletes completed | `16 / 16` | PASS |
| Concurrent `run_view` reads OK | `10,565` (`p50 = 3.56 ms`, `p95 = 9.31 ms`, `p99 = 10.89 ms`) | PASS |
| Concurrent reader `503` / unexpected errors | `0 / 0` | `0` PASS |

The longest read took `1,999.5 ms`. The original run recorded four requests for physical compaction. It did not record which compaction path ran or establish the cause of that read delay.

## 6. Query-plan and differential correctness proofs

The first 15 plan probes used separate SQL. A result-preserving change to the production seed caused a full scan while those probes still passed. The original differential test compared the run view and checked two ledger counters. It missed an injected SDK drop count of 777.

At `ea8ef7d`, the following checks cover these regressions.

- **Query plans.** The store shares SQL definitions and builders between production and 28 plan probes. Blood SQLite 0.1.0 lacks `EXPLAIN QUERY PLAN` and direct plan access on streaming statements. The probes execute the shared SQL with bound values and inspect `RowSet.outcome.plan`. The test rejects `.TableScan` and requires an equality index probe for the 100-event seed. A forced scan returning the same 100 events now fails. Join plans expose only the join algorithm. The existing limits of 300 rows fetched, 32 queries, zero generic queries and two BFS hops remain in force. Rows fetched count results delivered to the store. The engine does not expose physical row visits here.
- **Run view.** The indexed result is compared with the full in-memory linkage reducer across initial and late conflicts, multi-hop trace/link/transaction chains, observations and missing versus evicted parents. Separate checks cover deletion visibility on an existing reader, an inconclusive proof when the slice is truncated and a non-busy truncate checkpoint.
- **Ledger.** The fixture independently accounts for all eight counters, first with a single eviction and then with seven SDK drops, one sequence gap, one rejection, one truncated field, two evicted events, one evicted run, one evicted trace and one foreign record of unknown completeness. Injecting 777 SDK drops now fails the comparison.
- **Retry identity.** The canonical key distinguishes a native sequence zero from unsequenced external OTLP events sharing its producer. The regression checks both insertion orders, exact and conflicting retries, eviction of either identity, deletion and reopen. It did not force producer-history compaction with a terminal zero. Section 10 covers that case.
- **Formal verification (`pkg/formal/`):** All 21 uncached formal tests (16 exhaustive models covering 2,776 states and 9,056 conformed edges, 32 planted mutants, and 8 SQLite disk suites and one codec parity suite) were reported passing at that revision. The watermark model covered positive sequences only.

## 7. Concurrent workload follow-up

Code and runner commit `869d044fdbcb06442c6685021a4f59d9056894ab` retains the 20-second offer window, two SDK producers offering 20 events every 15 ms each, 8,192 queue slots per producer, 100-event batches, two direct HTTP producers, four readers, 16 deletes and the 128-frame WAL threshold. Readers can pin a WAL above the threshold. After a busy checkpoint the store retries when the WAL doubles, after 32 checks, or at the safety ceiling. Explicit deletion and shutdown checkpoints bypass that delay. The collector still acknowledges writes only after commit.

An isolated release run accepted all 78,430 events, including 50,880 SDK events. It served 7,659 reads and deleted 400 records, leaving 78,030 retained with zero drops, rejections or sequence gaps. Peak queue depths were 5,020 and 5,040. Both subsequent full attempts below passed the first six suites and failed the seventh. The runner stopped on the first refused offer in each case.

| Full attempt | Host one-minute load on 16 vCPUs | First refusal in workload | Queue depths at failure | Time into compacting delete | WAL bytes at refusal |
| --- | --- | --- | --- | --- | ---: |
| Shared host | 12.41 at start, 20.07 near failure | 12.928 s, producer 1, sequence 16,233 | 8,100 / 8,192 | 1.818 s into delete 8 | 52,130,392 |
| Four-CPU affinity | 6.26 at start, 16.19–18.00 sampled during concurrency | 19.985 s, producer 0, sequence 24,733 | 8,192 / 7,960 | 2.078 s into delete 12 | 137,945,872 |

At each failure, both SDK producers reported zero retries and zero transport errors. The rejecting queue held 4,225,113 and 4,227,072 bytes respectively. Each refusal was local `queue_full`, with one dropped event. All recorded HTTP responses were 200, so no `Retry-After` applied. All four reads were in flight. Health and status returned 200 and the WAL had shrunk to zero by the end of the health probe. These observations do not identify the exact checkpoint phase or prove that host load alone caused either failure. The earlier, uninstrumented rejection remains unclassified.

### Separate diagnostic run

A temporary instrumented release build timed exclusive reader drain, logical deletion, `VACUUM MAIN` and the following checkpoint. The driver sampled both SDK queues at phase boundaries and every 100 ms, and measured SDK request start to HTTP response. This single probe ran on four CPUs and accepted all 82,750 events. Its timings include instrumentation overhead. All four physical deletions reported successful vacuum and WAL truncation with no copy swap.

| Delete | Queues before HTTP request | Queues after response | Reader drain (ms) | Vacuum (ms) | Following checkpoint (ms) | Longest overlapping SDK HTTP request (ms) |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 4 | 0 / 20 | 600 / 620 | 0.02 | 447.09 | 0.07 | 497.5 |
| 8 | 80 / 60 | 1,760 / 1,700 | 0.01 | 1,306.17 | 0.07 | 1,385.5 |
| 12 | 2,360 / 2,420 | 5,140 / 5,200 | 6.86 | 2,149.86 | 0.07 | 2,278.2 |
| 16 | 1,000 / 1,040 | 900 / 940 | 0.01 | 2,491.82 | 0.08 | 2,581.0 |

Between samples near 10 and 16 seconds, each producer enqueued 7,720 events and sent 5,540. The queues already held thousands of events before delete 12. Its logical delete took 10.92 ms and the full HTTP operation took 2,206.3 ms. Synchronous vacuum occupied most of that time while each queue grew by another 2,780 events. Offers ended at 20 seconds, before delete 16. Both queues drained by the end of the 27.13-second suite.

**Remaining risk.** A sustained shortfall in delivery rate combined with synchronous compaction can still exhaust the fixed SDK queue. Checkpoint backoff limits repeated attempts against a pinned WAL. It cannot guarantee sufficient ingest capacity during a long vacuum.

### Consecutive full release runs

Running `node bench/phase3-perf-gate.mjs --full --binary <release>` with the same binary and runner completed all seven suites twice in sequence on the Linux ARM64 host. Both runs used Node.js 22.24.0 and four-CPU affinity for the runner and its children. The four CPUs averaged 78.8–85.9% idle over the minute before launch. Other processes could still use them. The host one-minute load average was 5.18 at launch. A separate observer sampled load every two seconds and concurrent WAL size every 100 ms once it detected the mixed workload. The observed WAL peaks are lower bounds.

Each run included five independent cold starts, 30 warm reads, five sustained repetitions with 10 seconds of warmup and 60 seconds of measurement, and six rounds per SDK mode. Both mixed workloads finished all 16 deletes with zero SDK refusals, drops, rejected events, sequence gaps, writer errors, reader failures or reader 503s. The separate saturation test intentionally provoked 503s.

| Metric | Run 1 | Run 2 |
| --- | ---: | ---: |
| Total elapsed (s) | 453.85 | 454.15 |
| Host load, min / median / max | 1.40 / 2.255 / 5.60 | 2.02 / 2.75 / 4.14 |
| Load during mixed workload, sampled range | 2.37–3.51 | 2.49–2.91 |
| Cold / warm run-view p95 (ms) | 4.937 / 4.238 | 4.820 / 4.295 |
| Startup median (ms), 49k single-event units / 115.2k rows | 145.783 / 58.726 | 145.124 / 58.715 |
| Sustained events/s, median (range) | 6,268.3 (5,937.6–6,283.9) | 6,205.3 (6,130.8–6,285.0) |
| Completion to visible, median (ms) | 27.247 | 26.759 |
| Saturation test, valid Retry-After / 503 responses | 152 / 152 | 150 / 150 |
| Producer history, retained after 100 planned alternating deletes | 21,200 | 21,200 |
| Churn, retained + evicted = accepted | 13,050 + 51,750 = 64,800 | 13,050 + 54,850 = 67,900 |
| SDK full mode, retained / p50 added per request (ms) | 18,360 / 0.527 | 18,360 / 0.523 |
| Mixed workload, retained + deleted = sent and accepted | 85,340 + 400 = 85,740 | 84,750 + 400 = 85,150 |
| SDK offers accepted in mixed workload | 51,040 | 51,000 |
| Peak queue depth by producer | 3,080 / 3,100 | 4,660 / 4,660 |
| Successful reads / read p95 (ms) | 7,230 / 13.778 | 7,365 / 13.225 |
| Longest delete (ms) | 2,895.8 | 2,688.4 |
| Peak sampled WAL in mixed workload (MiB) | 238.99 | 156.23 |

Across the ten sustained repetitions the median was 6,249.6 events/s (range 5,937.6–6,285.0). These are repeatability checks on the updated candidate. The paired runs did not include a baseline binary, so the earlier A/B speedup applies only to the original comparison.

## 8. Corrected gate

The release and runner came from `ea8ef7d2ad9b9c88e2d6ba77368e911c3dea6a58`. The corrected workload checks both persistent runs against their original fixtures, checks the writer run against complete batches and verifies all 25 observations in each disposable run. It requires 25 deletions per request and an empty read immediately after the acknowledgement. Reads overlapping a delete can see the entire preceding or following snapshot. Separate negative controls redirecting only persistent reads, only deletes, and both together all failed as expected.

An isolated Linux ARM64 run with a 20-second offer window accepted 84,470 of 84,470 events, including 51,320 SDK offers. It retained 84,070 records, deleted 400, evicted zero and verified 7,554 concurrent reads. The two queues peaked at 5,680 and 5,900 of 8,192 slots. Read p95 was 12.432 ms and the maximum was 2,714.720 ms. There were no rejections, drops, gaps, writer errors, reader failures or reader 503s.

### Two consecutive full runs

Both runs used the same Linux ARM64 release and Node.js 22.24.0, pinned to four shared CPUs averaging 99.2–99.3% idle during the minute before launch. Host load was 3.60 at launch. The observer sampled one-minute load every two seconds and WAL size about every 100 ms during the mixed workload. Sampled WAL peaks are lower bounds.

Each run included five independent cold restarts, 30 warm reads, five sustained repetitions with 10 seconds of warmup and 60 seconds of measurement, 30 seconds of retention churn and six rounds per SDK mode. All seven suites passed in each run. Both mixed workloads completed all 16 scoped deletes, with zero evictions, SDK refusals, drops, rejections, sequence gaps, writer errors, reader failures or reader 503s. The saturation suite deliberately provoked 503s.

| Metric | Run 1 | Run 2 |
| --- | ---: | ---: |
| Elapsed seconds | 453.54 | 453.39 |
| Host load, min / median / max | 1.21 / 1.570 / 3.71 | 1.54 / 3.140 / 5.59 |
| Cold run detail, median (range), p95 / p99 in ms | 4.699 (4.597–4.797), 4.797 / 4.797 | 4.813 (4.702–5.004), 5.004 / 5.004 |
| Warm run detail, median (range), p95 / p99 in ms | 3.690 (3.516–4.420), 4.417 / 4.420 | 3.970 (3.817–4.431), 4.380 / 4.431 |
| Clean open median, 49k single-event units / 115.2k rows in ms | 145.674 / 58.671 | 144.739 / 58.946 |
| Sustained events/s, median (range) | 6,307.3 (6,270.5–6,361.9) | 6,259.6 (5,948.6–6,334.0) |
| Completion to visible, median (range), p95 / p99 in ms | 26.665 (25.931–30.903), 30.903 / 30.903 | 27.106 (18.580–28.251), 28.251 / 28.251 |
| Valid Retry-After / 503 responses during saturation | 152 / 152 | 147 / 147 |
| Producer history, retained after 100 planned alternating deletes | 21,200 | 21,200 |
| Churn, retained + evicted = accepted | 13,050 + 56,350 = 69,400 | 13,050 + 55,400 = 68,450 |
| SDK request p50 by mode, off / null sink / full, median in ms | 0.413 / 1.198 / 0.942 | 0.429 / 1.095 / 0.944 |
| Mixed workload, retained + deleted = sent and accepted | 82,700 + 400 = 83,100 | 81,810 + 400 = 82,210 |
| SDK offers accepted | 50,900 | 50,860 |
| Peak queued events per producer | 3,980 / 3,920 | 3,600 / 3,700 |
| Verified reads, persistent 1 / persistent 2 / writer / disposable | 1,763 / 1,762 / 1,217 / 2,465 | 1,835 / 1,832 / 1,263 / 2,552 |
| Verified reads, total | 7,207 | 7,482 |
| Mixed read p50 / p95 / p99 / max in ms | 4.255 / 12.840 / 17.729 / 2,608.385 | 4.051 / 12.116 / 16.194 / 2,546.302 |
| Longest delete in ms | 2,606.3 | 2,550.6 |
| Peak sampled WAL in MiB | 154.07 | 150.69 |

Across ten sustained repetitions, median throughput was 6,290.25 events/s (range 5,948.6–6,361.9), 62.9% of the provisional 10,000 events/s objective. These runs measured the candidate alone. The original paired speedup belongs to the earlier comparison. Multi-second reads and deletes remain possible, and the two queue failures in section 7 still limit what can be concluded about operation under heavier load.

## 9. Association, recovery and retention checks

Runner `be665b22dab86c8e9d13b512c1cc08cec757ca47` derives a trace for each event and transaction membership from the submitted fixture. It checks each transaction’s connection, HTTP anchor, trace, request, run, exact member IDs, committed durability and writer/conflict flags. The same checks apply to cold and warm queries, the sustained probe and persistent concurrent reads. Unexpected observations, conflicts, gaps and other unrelated results fail these seeded queries.

A local smoke control on `10d56ef` swapped two trace assignments in 390 responses. Another changed committed transactions to rolled back in 374 responses. Both controls passed the old checks. The revised runner rejected both faults independently in the run-detail and concurrent suites. It also rejected a rolled-back input fixture.

The earlier startup check accepted a zero-byte WAL and a graceful exit in separate controls. The revised runner requires positive pre-kill frame count, successful signal delivery and confirmed `SIGKILL` termination. Before reopening, it checks the surviving WAL header, frame count, file length and final commit frame marker and salts. The database engine handles page and checksum validation. Recovery must retain all committed rows. The churn check now rejects live bytes above budget even if event counts balance. A smoke control retained 1,562,600 bytes against the requested 1,048,576-byte limit and failed as intended.

The two earlier section 8 reports recorded 199.07 MiB of WAL before termination and 8,363,050 live bytes against 8,388,608 in each churn run. The controls demonstrate gaps in the old checks. They do not show that the earlier measurements contained corrupted responses.

### Two consecutive full runs with the revised checks

The candidate ran twice in sequence from 01:47:05 to 02:02:14 UTC on 2026-12-28 on Linux ARM64 (16 vCPUs, 61 GiB RAM, Ubuntu 24.04.5 LTS, Node.js 22.24.0). The runner and collector shared four CPUs (4, 9, 10 and 14) with 97–99% mean idle time per CPU in the minute before launch. One-minute host load was 1.36 at launch. Load samples were two seconds apart. WAL peaks are lower bounds sampled about every 100 ms during the mixed workload. The crash test recorded the exact WAL size after process exit.

The release from `ea8ef7d2ad9b9c88e2d6ba77368e911c3dea6a58` had SHA-256 `ec7b739da2729cc1209fc4a86102e175a82f70a471c2f2a74e333ad1d2171f9f`. The application, package, SDK, workspace and lockfile inputs matched the runner revision byte for byte. The normalized fixtures also matched `10d56ef`. To reproduce the fixture hashes, generate each run with producer `normalized`, starting sequence 1 and base time 0 ns. Hash the UTF-8 output of `JSON.stringify(events)` plus a newline for each run in index order. These hashes exclude run-specific clock and producer values.

| Run indices | SHA-256 |
| --- | --- |
| 0–1151 | `375c194b73b4a2401f2a1c9f2424b55dbad2e31b448073152b9266cb03b1a37e` |
| 8000 and 8001 | `267ce71d37c92e841af3b1a19f58bdac5d583945f55cd8d860725c8ec83ee4d7` |
| 9999 | `e138088fe6aeb34c9c23e16eaef0dba7452ddd0dc86ded988bfb4cf98330451a` |

All seven suites passed twice. Each run included five cold restarts and 30 warm reads on 115,200 rows, five sustained repetitions with 10 seconds of warmup and 60 seconds of measurement, 30 seconds of retention churn and six rounds per SDK mode. Each crash recovery used one forced termination. Both 20-second mixed workloads completed 16 scoped deletes with zero evictions, SDK refusals, drops, rejections, sequence gaps, writer errors, read failures or reader 503s. Only the separate saturation test deliberately provoked 503s.

| Metric | Run 1 | Run 2 |
| --- | ---: | ---: |
| Elapsed seconds | 454.1 | 453.96 |
| Host load, min / median / max | 1.36 / 2.840 / 3.85 | 1.61 / 2.730 / 4.75 |
| Cold run detail, median (range), p95 / p99 in ms | 4.586 (4.521–4.833), 4.833 / 4.833 | 4.569 (4.404–4.818), 4.818 / 4.818 |
| Warm run detail, median (range), p95 / p99 in ms | 3.704 (3.529–4.262), 4.197 / 4.262 | 3.628 (3.421–4.119), 4.078 / 4.119 |
| Clean open median, 49k single-event units / 115.2k rows in ms | 144.650 / 58.295 | 145.020 / 57.864 |
| Crash WAL, frames / bytes | 50,665 / 208,739,832 | 50,665 / 208,739,832 |
| Recovery open, 49k rows in 4,900 units (ms) | 95.548 | 93.929 |
| Sustained events/s, median (range) | 6,307.4 (6,181.7–6,363.9) | 6,310.4 (6,176.9–6,370.0) |
| Completion to visible, median (range), p95 / p99 in ms | 26.810 (25.376–27.952), 27.952 / 27.952 | 26.983 (26.027–28.522), 28.522 / 28.522 |
| Valid Retry-After / 503 responses during saturation | 151 / 151 | 149 / 149 |
| Producer history, retained after 100 planned alternating deletes | 21,200 | 21,200 |
| Churn, retained + evicted = accepted | 13,050 + 56,250 = 69,300 | 13,050 + 56,050 = 69,100 |
| Churn, final live bytes / cap | 8,363,050 / 8,388,608 | 8,363,050 / 8,388,608 |
| SDK request p50 by mode, off / null sink / full, median in ms | 0.404 / 1.030 / 0.927 | 0.413 / 1.058 / 0.923 |
| Mixed workload, retained + deleted = sent and accepted | 86,580 + 400 = 86,980 | 81,920 + 400 = 82,320 |
| SDK offers accepted | 50,980 | 49,120 |
| Peak queued events per producer | 3,200 / 3,240 | 4,400 / 4,320 |
| Verified reads, persistent 1 / persistent 2 / writer / disposable | 1,773 / 1,771 / 1,176 / 2,503 | 1,505 / 1,504 / 1,011 / 2,108 |
| Verified reads, total | 7,223 | 6,128 |
| Mixed read p50 / p95 / p99 / max in ms | 4.163 / 13.627 / 17.444 / 2,748.324 | 5.030 / 17.093 / 26.120 / 3,207.253 |
| Longest delete in ms | 2,743.5 | 3,191.9 |
| Peak sampled WAL in MiB | 196.58 | 157.02 |

Across ten sustained repetitions the median was 6,308.9 events/s (range 6,176.9–6,370.0), 63.1% of the provisional 10,000 events/s objective. This pair measured only the candidate. The longest mixed read took 3.21 seconds, and the longest delete took 3.19 seconds. The 100 ms gate applies to the dedicated cold and warm p95 measurements. The earlier queue failures in section 7 remain relevant to workloads with slower drains.

## 10. Results with the corrected runner

The release and runner both came from `5c3b4a9d0b0a444383aa17f09e2bb66b81c4d75a`. Two consecutive full runs passed all seven suites. Across the ten sustained repetitions the median was **6,302.7 events/s** (range 6,244.9–6,392.6). That leaves **3,697.3 events/s (37.0%)** to reach the provisional 10,000 events/s objective. This pair measured the candidate alone and cannot establish a speedup.

### What changed

- **Suite selection.** Earlier runners could report success for an empty selection. Both section 9 reports contained all seven suites. The new runner rejects empty selections and requires a nonempty report.
- **Request attribution.** Section 9 checked each transaction’s request but could miss swapped requests on individual events. The runner now compares every seeded event’s effective request with its trace root. Swapping the requests of two database events failed both the run-detail and concurrent checks. Reordering intact results still passed.
- **Alternating deletes.** The old history test checked totals and reported the intended number of disjoint deletes. After timed writes the new test reads every original run, requiring each even run to be empty and each odd run to contain both original event IDs. In a separate smoke control, read-only SQLite inspection confirmed ten disjoint ranges for the valid workload and one range for redirected consecutive deletes. The runner rejected the latter despite equal deletion totals. The full runs verified the survivors over HTTP.
- **Native sequence zero.** A positive watermark covers sequences starting at one. Older compaction could discard an explicit deleted or evicted zero and allow a retry after reopen. The store now preserves that marker in its original history, separately from unsequenced external OTLP events. Disk tests cover repeated compaction and reopen at interval limits one and two, plus deletion at the default limit of 4,096 intervals. A legacy window that already lost its marker cannot distinguish a terminal zero from an unseen zero. The fix makes no retroactive inference from the watermark.

### Workload and measurements

The runs took place on 2026-12-28 UTC using Linux ARM64 with 16 vCPUs, 61.6 GiB RAM, Blood 0.0.23 and Node.js 22.24.0. The collector and runner shared four CPUs. The normalized fixtures matched the section 9 hashes. The pair took 908.98 seconds of wall time including startup and cleanup. The table gives the runner’s own elapsed times. Release SHA-256 was `2e3c197ac898806127aad2887e7c240911bd8b8c4fc67a0607d0094ba1e3ed11`.

For each run, the runner timed the first run-detail GET after each of five collector restarts, then 30 warm GETs on the same 115,200 rows. Cold timings exclude startup and do not imply an empty filesystem cache. Each seeded view contained 100 events, ten traces and ten transactions. The maximum `sql_rows_fetched` was 240 for both cold and warm reads. It counts rows returned by the indexed slice queries: 100 by run, the same 100 by trace and 40 by transaction. Late-conflict, snapshot-writer, duplicate-conflict and generic-record rows would also count, but this fixture has none. Table-flag probes, tombstones, producer windows, store metadata, the loss ledger and visited index entries are outside this count. With only five cold samples, the reported cold p95 and p99 both equal the maximum.

Each run also included five sustained repetitions with four producers, 10 seconds of warmup and 60 seconds of measurement per repetition, 30 seconds of retention churn and six rounds per SDK mode. Submit-to-visible time starts before posting the batch and ends when the immediate run-detail response has been parsed. It includes the write acknowledgement and read.

| Metric | Run 1 | Run 2 |
| --- | ---: | ---: |
| Runner elapsed (s) | 453.63 | 454.75 |
| Sampled one-minute host load, min / median / max | 0.73 / 1.47 / 2.78 | 1.31 / 2.57 / 3.58 |
| Cold GET, median (range), p95 / p99 (ms) | 4.566 (4.489–4.700), 4.700 / 4.700 | 4.742 (4.498–4.802), 4.802 / 4.802 |
| Warm GET, median (range), p95 / p99 (ms) | 3.735 (3.517–4.206), 4.182 / 4.206 | 3.924 (3.668–4.372), 4.204 / 4.372 |
| Fixture target, submit to visible (ms) | 76.434 | 78.419 |
| Clean open median, 49,000 single-event units / 115,200 rows (ms) | 145.277 / 58.181 | 145.531 / 58.277 |
| Crash recovery, 49,000 rows in 4,900 units (ms) | 94.117 | 98.922 |
| Sustained events/s, median (range) | 6,314.4 (6,277.9–6,392.6) | 6,292.2 (6,244.9–6,327.8) |
| Post-burst probe, submit to visible, median (range), p95 / p99 (ms) | 28.025 (26.704–28.319), 28.319 / 28.319 | 27.251 (26.891–27.551), 27.551 / 27.551 |
| Overload, HTTP 200 / 503 batches | 8 / 152 | 15 / 145 |
| Overload, accepted and retained events | 800 | 1,500 |
| History, verified alternating deletes / retained records | 100 / 21,200 | 100 / 21,200 |
| Churn, retained + evicted = accepted | 13,050 + 55,500 = 68,550 | 13,050 + 55,950 = 69,000 |
| Churn, final live bytes / cap | 8,363,050 / 8,388,608 | 8,363,050 / 8,388,608 |
| SDK request p50, median by mode, off / null sink / full (ms) | 0.420 / 1.111 / 0.975 | 0.419 / 1.119 / 0.958 |
| Mixed workload, total elapsed including drain (s) | 26.33 | 26.83 |
| Mixed workload, retained + deleted = accepted = sent | 79,080 + 400 = 79,480 | 85,790 + 400 = 86,190 |
| SDK offers accepted / peak events in queue 1 / queue 2 | 51,080 / 5,180 / 5,120 | 50,840 / 3,900 / 3,800 |
| Verified mixed reads | 7,428 | 7,144 |
| Mixed read p50 / p95 / p99 / max (ms) | 4.190 / 12.052 / 16.566 / 2,456.087 | 4.165 / 13.794 / 18.660 / 2,742.426 |
| Longest scoped delete (ms) | 2,459.6 | 2,741.8 |

### Saturation and limits

The separate overload test used 16 producers and a queue capped at 200 events. Every 503 carried `Retry-After: 1`. Only HTTP 200 and 503 occurred, all accepted events were retained and the sequence gap count stayed zero. A refused batch did not advance the producer sequence. This establishes backpressure behavior. The test does not establish eventual delivery of refused batches.

Each mixed workload used a 20-second offer window, two SDK producers, two HTTP producers, four readers and 16 scoped deletes. Neither run recorded SDK drops, SDK rejections, writer errors, sequence gaps, reader failures or reader 503s. The **100 ms p95 gate** applies to the dedicated cold and warm GETs. Individual mixed reads and deletes still exceeded two seconds in both runs. The queue failures in section 7 remain relevant under slower drains.

Each recovery observation followed a confirmed `SIGKILL` with 50,665 WAL frames (208,739,832 bytes) still present. This exercises process failure. Power loss and startup with extensive shared eviction history remain outside this pair’s coverage.

### Checks added after this pair

These measurements belong to `5c3b4a9`. The runner used for them had two gaps, and later code closes both.

- The saturation check could pass if every batch received a 503. It now requires at least one admitted batch and full acceptance of every HTTP 200 batch. The pair above admitted 8 and 15 full batches.
- The row check accepted null, negative and string values. It now requires an integer from 100 to 300. Both reports contain the number 240.

A later store change also affects native sequence zero. If zero was rejected, corrected and accepted, its old rejection marker stayed behind. Deleting or evicting that event could then store two intervals at a limit of one, or three at a limit of two. Accepting zero now clears the old marker and keeps the cumulative rejection count. Opening an older database for writing removes the marker only when the same window explicitly lists zero as stored, deleted or evicted. The timings above do not cover this change. Section 11 describes the attempts to time it.

## 11. Timed runs of the sequence-zero correction

**There is no undisturbed pair for this code.** The machine did not stay quiet long enough, so the pair in section 10 remains the latest valid measurement. Its median of 6,302.7 events/s is 63.0% of the provisional 10,000 events/s objective, which is still missed.

The attempts used the release and runner from `91c35c8958bb7f6788443c1a4fecf14f73b3ca00`, which contains the store correction and both checks described at the end of section 10. Release SHA-256 was `cc962de2aebb750e6fda995f750ec219d9e357ef4848dedd16631dbdbf582be5`.

They took place on a second machine with the same CPU model, core count and memory as the section 10 host. Any difference from section 10 combines the code change with the change of machine, so it shows neither a speedup nor a slowdown caused by the code. The settings, seven suites and four-CPU limit match section 10.

### When a run counts

The machine was shared, so the rule for discarding a run was written before the first start. A pair starts only after three quiet minutes with one-minute load below 1.5, no other heavy job and less than half a core of outside CPU use. A sample is taken every five seconds. A run is disturbed if any 30-second window averages more than:

- 1.0 core of outside CPU use on the whole machine,
- 0.25 core of outside CPU use on the four measured CPUs, or
- 0.2 core of steal time.

A gap of more than 15 seconds in the load record also disqualifies a run. The verdict uses only the load record and is stored before the results are read. A disturbed first run ends the attempt. At most three attempts were allowed. Waiting was first limited to two hours and later extended to a fixed end time. The rule itself did not change.

### Attempts

| Attempt | Run | Start (UTC) | Worst 30 s outside CPU, machine / measured CPUs (cores) | Verdict |
| --- | --- | --- | ---: | --- |
| 1 | 1 | 2026-12-28 22:06 | 4.55 / 0.80 | Disturbed by another project's compile |
| 1 | 2 | Not started | – | – |
| 2 | – | Not started | – | No quiet window |
| 3 | – | Not started | – | Not reached |

The wait for attempt 2 ran from 22:14 to 00:10 UTC and from 00:13 to 07:44 UTC. The longest quiet stretches were 140 and 30 seconds, short of the required 180. Median one-minute load was 3.77 in the first period and 23.92 in the second.

The disturbed run passed all seven suites in 455.89 seconds. Its five sustained repetitions measured 6,421.9, 6,342.8, 6,229.0, 5,916.3 and 6,294.0 events/s, with a median of 6,294.0. Cold and warm GET p95 were 4.989 ms and 4.362 ms. It admitted 12 full batches and returned 148 503s, all with `Retry-After: 1`. The longest mixed read took 2,862.4 ms and the longest scoped delete 2,860.8 ms. These figures are listed for completeness and are not a valid measurement.
