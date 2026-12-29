# Phase 3 performance gate benchmark suite

This directory holds the reproducible benchmark runner for Blood DevTools (`bdev-devtools` release binary, SQLite WAL store, loopback HTTP collector, and `sdk/node`).

## Prerequisites

- Blood `0.0.23` toolchain (matching `workspace.blood`)
- Node.js 22+ (no external npm packages required)

## Quick smoke run (< 15 seconds)

Build a release binary once or let the script build it into a temporary directory, then run `--smoke` to exercise all seven suites with reduced fixture sizes and strict correctness assertions:

```bash
node bench/phase3-perf-gate.mjs --smoke
```

To reuse a prebuilt release binary:

```bash
blood build --release bdev.app.main -o /tmp/bdev-devtools-release
node bench/phase3-perf-gate.mjs --smoke --binary /tmp/bdev-devtools-release
```

## Full Phase 3 mandatory performance gate

```bash
node bench/phase3-perf-gate.mjs --full \
  --binary /tmp/bdev-devtools-release \
  --out-json /tmp/phase3-perf-gate-results.json
```

Pass `--compare-binary /tmp/bdev-devtools-baseline` to interleave `N = 5` alternating A/B sustained-burst repetitions between the candidate and baseline binaries on the same host.

Pass `--suite <name[,name]>` to run a nonempty subset of the seven suites. Empty selections fail before the build starts.

1. `run_view_115k`: builds a pinned 115,200-row fixture (1,152 runs, 100 events per run, 10 distinct traces and 10 committed `tx_id` transactions per run), records ingest throughput by history depth (10k, 50k, 115k rows), measures completion-to-visible latency, measures `N = 5` independent cold restarts and `N = 30` warm `GET /v1/admin/runs/<run_id>` queries, verifies exact event IDs, scope, 10 trace IDs, 10 transaction IDs, and an integer `sql_rows_fetched` from 100 to 300, and fails if cold or warm p95 reaches 100 ms.
2. `startup_open_49k`: measures `N = 5` clean restart opens at 49,000 rows under both 10-event-per-unit (4,900 units) and 1-event-per-unit (49,000 units) layouts, plus one crash-recovery restart. It checks the pre-kill WAL frame count, confirms SIGKILL, and checks the remaining file length and final commit frame header before restarting.
3. `ingest_sustained`: runs `N = 5` repetitions of 4 concurrent HTTP producers (10s warmup plus 60s measured per repetition), reports events/sec, batch ACK latency, completion-to-visible latency, and exact conservation (`retained == accepted == sent`, zero sequence gaps), followed by a tiny-queue saturation gate. That gate requires at least one admitted batch, full acceptance of every HTTP 200 batch, at least one 503 and a valid `Retry-After` on every 503.
4. `producer_history_growth`: measures single-producer contiguous monotonic growth (20,000 events) and fragmented alternating run deletion (100 disjoint deleted intervals interleaved with live runs) with zero sequence gaps. After the timed writes, it verifies that every even run is empty and every odd run contains both original event IDs.
5. `retention_churn`: drives 30 seconds of steady-state ingestion under an active 8 MiB `max_live_bytes` cap and verifies `final_live_bytes <= max_live_bytes`, `retained + evicted == accepted == sent` and zero sequence gaps.
6. `sdk_overhead`: runs `N = 6` balanced three-way alternating rounds of `sdk/node` modes (`off`, `null_sink`, `full`) using `maxBatchEvents` and `maxQueueEvents`, verifying zero dropped events and exact collector acceptance counts.
7. `concurrent_workload`: runs 2 Node SDK producers, 2 HTTP batch producers, 4 concurrent `run_view` readers, 1 scoped deleter, and active WAL checkpoints (`--wal-checkpoint-frames 128`) for 20 seconds, requiring zero SDK drops, zero unexpected HTTP 500 or read failures, and exact accounting conservation (`retained + evicted + deleted == accepted == sent`).

### What `sql_rows_fetched` counts

The pinned run reports 240 rows: 100 from the run lookup, the same 100 from ten trace lookups and 40 from ten transaction lookups. A record returned by several lookups counts each time. Late-conflict, snapshot-writer, duplicate-conflict and generic-record rows would also count, but this fixture has none. The figure leaves out table-flag probes, tombstones, producer windows, store metadata, the loss ledger and visited index entries. It does not measure total SQL work.

### What the concurrent checks verify

Each persistent read must match the seeded 100 event IDs, project, fork, run and each event’s trace and the request ID of its fixture root. For all ten transactions the runner checks exact members, anchor, connection, run, trace, request, committed durability and writer/conflict flags. These fixtures expect no observations, gaps or conflicts. The same validator checks the latency fixture and the post-burst probe.

The reader tracking the active writer checks a prefix of whole 50-event batches. A commit may be visible before its ACK arrives. Every batch acknowledged before dispatch must be present.

Each disposable run contains 25 untraced HTTP observations. The runner verifies those IDs in `observed_during_run`, requires exactly 25 records removed per delete, then immediately checks that the same run is empty. A read overlapping deletion can see either complete snapshot. The report counts successful reads by run in `verified_reads_by_run`.

Run the association, snapshot, crash and retention regression tests without a collector using `node --test bench/*.test.mjs`.

## Profiling a separate non-reported run

Never attach `pidstat` or `strace` during reported benchmark runs. To profile CPU and syscall limiters in a separate run on Linux, use `--profile-burst <seconds>`:

```bash
node bench/phase3-perf-gate.mjs --profile-burst 20 --binary /tmp/bdev-devtools-release
```

While the child `bdev-devtools` process is active, attach `pidstat -t -u -p <pid> 1` or `strace -c -f -p <pid>` in another shell.

## Recorded report

See [phase3-perf-gate.md](../docs/benchmarks/phase3-perf-gate.md) for the committed Linux ARM64 baseline and candidate results, limiter breakdown, and residual gap analysis.
