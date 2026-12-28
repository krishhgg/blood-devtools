# Phase 3 performance gate benchmark report

## Scope of the measurements

Sections 1–5 record the original comparison at `93bf2900d8f47aad4aab6b4f8b4a8b1ff5c7503d`. Section 7 preserves two later queue failures and two successful runs at `869d044`. Both versions counted HTTP successes without requiring each concurrent read and delete to return the expected data. Their throughput and latency measurements stand, but their concurrency checks could pass with empty persistent reads and ineffective deletes. Section 8 covers the corrected gate.

## Original comparison

The original candidate used `PRAGMA synchronous = FULL`, post-commit write acknowledgements and default-deny redaction.

- **115,200-row `run_view` latency (mandatory gate: cold and warm p95 below 100 ms):** PASS. Cold `GET /v1/admin/runs/<run_id>` dropped from `12.72 ms` median (`p95 = 13.88 ms`) on baseline `9a0ff14` to `4.76 ms` median (`p95 = 5.10 ms`, range `4.68 to 5.10 ms`, `N = 5` independent restarts), which is `2.67x` faster and `19.6x` below the 100 ms ceiling. Warm `run_view` dropped from `9.47 ms` median (`p95 = 12.44 ms`) to `3.77 ms` median (`p95 = 4.42 ms`, range `3.66 to 4.49 ms`, `N = 30`), which is `2.51x` faster and `22.6x` below the 100 ms ceiling. Every queried run verified all 100 exact event IDs, exact project and fork scope, all 10 distinct trace IDs, all 10 committed transactions with `writer_known = true`, zero conflicting events, and at most `240` SQLite rows fetched out of `115,200` stored rows.
- **Large-database startup open latency:** PASS. Restart open on 49,000 single-event units dropped from `27,226.0 ms` median (range `27,054.7 to 27,500.6 ms`, `N = 5`) on `9a0ff14` to `145.8 ms` median (range `140.9 to 146.2 ms`, `N = 5`), a `186.7x` speedup. Restart open on 115,200 rows (11,520 units) dropped from `2,061.5 ms` to `53.8 ms` median (`38.3x` faster), and 49,000 rows (4,900 units) dropped from `408.9 ms` to `33.5 ms` median (`12.2x` faster).
- **Sustained burst ingestion (N = 5 alternating A/B, 10s warmup plus 60s measured):** Faster by `2.00x` against same-hardware baseline `9a0ff14` (`5,888.2 ev/s` median, range `4,835.3 to 6,166.1 ev/s` vs `2,940.6 ev/s` median, range `2,706.2 to 3,103.5 ev/s`), and `3.99x` faster than the Phase 2 baseline (`1,474.7 ev/s` on `cf90387`). Zero errors, zero duplicates, zero sequence gaps, and exact conservation (`retained == accepted == sent`) across all repetitions.
- **Residual gap to provisional 10,000 ev/s objective:** Sustained 60-second multi-producer burst across ~440,000 retained rows reaches `5,888.2 ev/s` median (`58.9%` of the provisional `10,000 ev/s` target, leaving a `4,111.8 ev/s` or `1.70x` gap). At small working-set depth (`0 to 10,000` rows), ingest reaches `10,078.3 ev/s`. Separate non-reported `pidstat` and `strace -c` profiles show the single-writer `StoreActor` thread is bound by `77.6%` user-space SQLite B-tree and JSON CPU plus `18.7%` `fdatasync`/`fsync` wait (`5.37 ms/call` under `PRAGMA synchronous = FULL`).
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
2. **`O(U + E)` startup hydration (`pkg/store/retention_sync.blood`, `pkg/store/engine.blood`):** Replaced quadratic `O(U^2 + E^2)` hydration pinning with an `O(U + E)` loader that skips temporary pins when `evicted_units_meta` is empty and isolates pin staging strictly to units sharing a `run_id` or `trace_id` with evicted metadata. Switched `SqliteStore.open` to `open_writer_trusted_with_key` (skipping redundant full B-tree admission walks while retaining header, lease, and catalog validation).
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
| Max `sql_rows_fetched` (cold and warm) | `240` | `240` | Bounded `<= 300` | 0 table scans |
| `bdev.sqlite` file size (115,200 rows) | `341.75 MiB` | `282.00 MiB` | `-17.5%` | Verified |
| Verified events / traces / committed txs | `100 / 10 / 10` | `100 / 10 / 10` | Exact ID and scope match | PASS |

### Ingest throughput by retained history depth (during 115,200-row fixture build)

Measured across 4 concurrent producers sending 100-event batches in 10,000-row waves:

| History depth window | Baseline `9a0ff14` | Candidate `93bf290` | Speedup |
| --- | ---: | ---: | ---: |
| `0 to 10,000` rows | `4,196.4 ev/s` | `10,078.3 ev/s` | `2.40x` |
| `40,000 to 50,000` rows | `3,378.6 ev/s` | `7,615.3 ev/s` | `2.25x` |
| `110,000 to 115,200` rows | `2,678.7 ev/s` | `5,688.0 ev/s` | `2.12x` |
| Cumulative `0 to 115,200` rows | `3,161.1 ev/s` (`36.44s`) | `6,639.4 ev/s` (`17.35s`) | `2.10x` |

Throughput tapers from `10,078.3 ev/s` at 10k rows to `5,688.0 ev/s` at 115k rows as B-tree height and active working set grow past CPU L2/L3 cache into the 128 MiB page cache and WAL frames accumulate before checkpoint.

## 2. Large-database startup open latency (49,000 rows and 115,200 rows)

Independent graceful shutdown (WAL truncated to `0` bytes) followed by cold spawn until `--ready-file` and `/healthz` return HTTP 200 (`N = 5` per regime), plus one uncheckpointed `SIGKILL` crash-recovery restart.

| Dataset regime | Baseline `9a0ff14` median (range) | Candidate `93bf290` median (range) | Speedup |
| --- | ---: | ---: | ---: |
| 49,000 rows, 4,900 units (10 ev/unit), clean (`N = 5`) | `408.9 ms` (`407.6 to 413.4 ms`, `p95 = 413.4 ms`) | `33.5 ms` (`32.9 to 34.2 ms`, `p95 = 34.2 ms`) | `12.2x` |
| 49,000 rows, 4,900 units, `SIGKILL` uncheckpointed WAL (`N = 1`) | `412.0 ms` (`5.45 MiB` WAL) | `99.7 ms` (`199.07 MiB` WAL) | `4.1x` |
| 49,000 rows, 49,000 units (1 ev/unit), clean (`N = 5`) | `27,226.0 ms` (`27,054.7 to 27,500.6 ms`, `p95 = 27,500.6 ms`) | `145.8 ms` (`140.9 to 146.2 ms`, `p95 = 146.2 ms`) | `186.7x` |
| 115,200 rows, 11,520 units (10 ev/unit), clean (`N = 5`) | `2,061.5 ms` (`2,053.0 to 2,523.3 ms`, `p95 = 2,523.3 ms`) | `53.8 ms` (`53.3 to 58.9 ms`, `p95 = 58.9 ms`) | `38.3x` |

Note on the crash-recovery WAL size: baseline `9a0ff14` ran an unrequested WAL truncate checkpoint every 32 writes (leaving `5.45 MiB` WAL at `SIGKILL`), whereas candidate `93bf290` checkpoints strictly at `--wal-checkpoint-frames` (leaving `199.07 MiB` WAL at `SIGKILL` when `--wal-checkpoint-frames` is set to `65536`). Even while replaying `199.07 MiB` of uncheckpointed WAL frames after `SIGKILL`, `93bf290` recovered all 49,000 rows in `99.7 ms` (`4.1x` faster than baseline's `412.0 ms`).

## 3. Sustained burst ingest (alternating A/B) and saturation gate

Workload: 4 concurrent keep-alive HTTP producers posting 100-event JSON batches to `POST /v1/bdev/events` for `10s` warmup plus `60s` measured per repetition, alternating candidate and baseline across `N = 5` pairs (10 total 70-second runs). Every repetition verified `0` HTTP errors, `0` duplicates, `0` rejected events, `0` sequence gaps, exact `retained_records == accepted == sent`, and exact 100-event / 10-trace / 10-tx verification on a post-burst probe run for completion-to-visible latency.

| Metric | Baseline `9a0ff14` (`N = 5`) | Candidate `93bf290` (`N = 5`) | Speedup |
| --- | ---: | ---: | ---: |
| Sustained throughput median | `2,940.6 ev/s` | `5,888.2 ev/s` | `2.00x` (`3.99x` vs Phase 2 `1,474.7 ev/s`) |
| Sustained throughput range | `2,706.2 to 3,103.5 ev/s` | `4,835.3 to 6,166.1 ev/s` | All 5 candidate reps exceed all 5 baseline reps |
| Batch ACK p50 (median across reps) | `128.70 ms` | `63.72 ms` | `2.02x` lower |
| Batch ACK p95 (median across reps) | `160.21 ms` | `69.76 ms` | `2.30x` lower |
| Completion-to-visible median (range) | `56.09 ms` (`51.73 to 60.52 ms`) | `27.52 ms` (`20.37 to 333.73 ms`) | `2.04x` lower median |
| Retained rows per 70s rep | `185,600 to 225,400` | `373,500 to 452,700` | `100%` conserved, `0` errors |

Per-repetition sustained rates:
- **Candidate `93bf290`:** `4,835.3`, `5,352.0`, `6,166.1`, `6,107.2`, `5,888.2 ev/s` (the `333.73 ms` completion-to-visible max on Rep 0 coincided with a 65,536-frame WAL truncate checkpoint).
- **Baseline `9a0ff14`:** `2,706.2`, `2,940.6`, `2,762.3`, `3,103.5`, `3,073.7 ev/s`.

### Saturation `503 Retry-After` gate

Collector configured with `--max-queue-events 200 --max-queue-bytes 524288 --max-batch-events 100 --max-batch-bytes 262144` under 16 concurrent producers:

- `8` batches (`800` events) accepted with HTTP `200`, `152` batches rejected with HTTP `503`.
- `152 / 152` `503` responses carried a valid `Retry-After: 1` header.
- `0` unexpected status codes, `800` retained records, `0` sequence gaps.

## 4. Measured limiter breakdown ("why not double?")

Collected in two **separate non-reported** burst runs (`--profile-burst`) on candidate `93bf290` so profiler overhead never contaminates reported throughput:

1. **Per-thread CPU profile (`pidstat -t -u 1 12` during a 20s burst, `6,501.2 ev/s`, `162,100` retained events):**
   - Node.js load generator: `3.25%` total CPU (`2.83%` user, `0.42%` system). The load generator is not saturated.
   - `bdev-cand` total process CPU: `89.25%` (`84.25%` user, `5.00%` system).
   - Single-writer `StoreActor` thread (`TID 952104`): **`82.33%` CPU (`77.58%` user, `4.75%` system)**.
   - 8 HTTP worker threads (`TID 952106 to 952113`): `0.75% to 0.83%` CPU each (parallel JSON decode, redaction, and request framing take less than `7%` of one core combined).
2. **Syscall wall-time profile (`strace -c -f -w` over an 18s burst, `5,488.4 ev/s` under strace overhead, `112,300` retained events across `1,123` batches):**
   - `fdatasync`: `3.040 s` across `566` calls (`5.37 ms/call`, averaging `0.50` `fdatasync` calls per batch via ~2x group-commit coalescing).
   - `fsync`: `0.344 s` across `23` calls (`14.94 ms/call`).
   - Combined sync I/O wait: **`3.383 s` (`~18.7%` of the 18.1s wall time)**.
   - `pwrite64` (`95,837` calls, `0.991 s`) plus `pread64` (`129,930` calls, `0.957 s`): `1.948 s` of page I/O across ~100k rows.
   - `futex` (`182.35 s` cumulative across 8 idle/waiting worker threads) and `epoll_pwait2` (`17.89 s` reactor idle wait) reflect HTTP workers waiting on `StoreActor` commit acknowledgements.

Accounting for `100%` of the single `StoreActor` thread's wall time: `77.6%` user CPU plus `4.8%` kernel CPU plus `~17.7%` `fdatasync`/`fsync` block wait equals `100%`.

**Physical ceiling and path to 10,000 ev/s sustained:** Even if `StoreActor` user-space SQLite/B-tree/JSON CPU were cut in half while keeping `PRAGMA synchronous = FULL` and `5.37 ms` EBS `fdatasync` at 200 events per commit, theoretical throughput caps around `9,500 to 10,300 ev/s`. Crossing `10,000 ev/s` sustained on multi-hundred-thousand-row histories without weakening durability requires deeper batch coalescing (higher concurrency or larger client batches), native bulk/multi-row insert support in `bsqlite` (reducing per-row statement step and B-tree index maintenance overhead), or lower-latency local NVMe storage.

## 5. Producer-history growth, retention churn, SDK overhead, and concurrent workload

### Producer-history growth

- **Contiguous monotonic growth (20,000 events, single producer, 100 ev/batch):** First-quarter batch latency `p50 = 11.40 ms` (`p95 = 12.37 ms`), last-quarter batch latency `p50 = 12.59 ms` (`p95 = 13.54 ms`), confirming `O(1)` coalesced range tracking with no quadratic drift.
- **Fragmented alternating deletes:** Ingested 200 runs on one producer, deleted all 100 even runs (`200` deleted records, creating 100 disjoint deleted sequence ranges interleaved with live odd ranges, compacting on the final delete), then ingested 50 more 20-event batches (`p50 = 2.94 ms`, `p95 = 3.13 ms`). Final state verified `21,200` retained records and `0` sequence gaps.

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

`full` mode has slightly lower in-request latency (`0.952 ms` vs `1.104 ms`) than `null_sink` because `full` overlaps batch HTTP transmission asynchronously (`shutdown_drain_ms` median `334.9 ms`), whereas `null_sink` builds, serializes, and gzips batches inline on flush. On a realistic app handler taking 10 to 50 ms of application work, `+0.534 ms` per 3-event request is `1.1% to 5.3%` end-to-end overhead.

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
- **Retry identity.** The canonical key distinguishes a native sequence zero from unsequenced external OTLP events sharing its producer. The regression checks both insertion orders, exact and conflicting retries, eviction of either identity, deletion and reopen.
- **Formal verification (`pkg/formal/`):** All 21 uncached formal tests (16 exhaustive models covering 2,776 states and 9,056 conformed edges, 32 planted mutants, and 9 on-disk SQLite parity suites) pass after every store optimization.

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
| Producer history, retained after 100 disjoint deletes | 21,200 | 21,200 |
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
| Producer history, retained after 100 disjoint deletes | 21,200 | 21,200 |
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
