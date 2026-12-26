---
name: verify-formal-blood-devtools
description: "Formally verify Blood DevTools attribution, fork and project isolation, arrival-order invariance, LinkState classification, duplicate and batch retry handling, replay and job lineage, row-proof contradiction refusal, whole-unit retention and multi-target replay pinning, tombstone TTL expiry and resurrection refusal, sequence conservation and drop-ledger idempotence, scoped user deletion and monotonic db_generation, monotonic watermark compaction and delayed first-delivery drop accounting, and disk persistence parity across pkg/linkage/, pkg/contract/, pkg/store_api/, and pkg/store/ using Blood's built-in pkg/verify model checker and Spec.conform. Run on every PR or edit touching pkg/linkage/, pkg/contract/contract.blood, pkg/store_api/retention.blood, pkg/store_api/types.blood, pkg/store/engine.blood, pkg/store/retention_sync.blood, pkg/store/delete_export.blood, pkg/store/query.blood, pkg/store/codec.blood, pkg/store/errors.blood, pkg/store/schema.blood, or pkg/formal/."
---

# Formal verification for Blood DevTools

This skill checks every reachable state of Blood DevTools attribution, linkage, retention, eviction, tombstone expiry, sequence conservation, drop-ledger, and scoped deletion rules within bounded finite domains, then drives the real production functions in `pkg/linkage/` and `pkg/store_api/` across every reachable edge using `Spec.conform`, and checks disk persistence parity against `pkg/store/`.

## When to run this skill

Run this check whenever a change touches any file listed in the coverage record below, or whenever the diff against the recorded sync commit includes `pkg/linkage/`, `pkg/contract/contract.blood`, `pkg/store_api/retention.blood`, `pkg/store_api/types.blood`, `pkg/store/engine.blood`, `pkg/store/retention_sync.blood`, `pkg/store/delete_export.blood`, `pkg/store/query.blood`, `pkg/store/codec.blood`, `pkg/store/errors.blood`, `pkg/store/schema.blood`, or `pkg/formal/`:

```bash
git diff --name-only c3bc0ff444ac960e91c0350e526430ef8f7f6f6b -- \
  pkg/linkage \
  pkg/contract/contract.blood \
  pkg/store_api/retention.blood \
  pkg/store_api/types.blood \
  pkg/store/engine.blood \
  pkg/store/retention_sync.blood \
  pkg/store/delete_export.blood \
  pkg/store/query.blood \
  pkg/store/codec.blood \
  pkg/store/errors.blood \
  pkg/store/schema.blood \
  pkg/formal
```

If that command outputs any path, run the formal verification command before opening or updating a PR.

## Verified properties and user harms prevented

1. **Zero heuristic joins.** Two concurrent requests at the exact same nanosecond, HTTP route, and localhost port never merge into one causal tree, and an unlinked database change at the same timestamp stays `ObservedDuringRun` with `writer_known == false`.
   - Harm prevented: blaming the wrong user request for a database write during concurrent local traffic.
2. **Strict fork and project isolation across every returned bucket.** A child span from another fork or another project becomes `Conflicting` and `InvalidParent` and appears in zero buckets of `OnlyFork` or `OnlyProject` (`attributed_events`, `causal_trees`, `observed_during_run`, `conflicting_events`, `jobs`, `actions`, `replays`, `transactions`, `snapshot_diffs`, `invariant_checks`, `producer_gaps`, and `duplicate_conflicts`), while remaining visible in unfiltered diagnostics (`ForkFilter.All` and `query_unresolved_conflicts`). Forkless events never appear in `OnlyFork`, and forked events never appear in `ForklessOnly`.
   - Harm prevented: leaking events, conflicts, transactions, jobs, snapshot diffs, invariant checks, or producer diagnostics across isolated forks or separate repositories.
3. **Arrival-order invariance and conservative conflict reclassification.** Out-of-order parent-after-child delivery transitions `LinkState` from `ParentMissing` to `Resolved` without changing `Attribution.Propagated`, and contradictory evidence (a conflicting duplicate span or a late `record_carrier_conflict`) arriving after an apparent successful join reclassifies the affected events to `Attribution.Conflicting` and `LinkState.InvalidParent` identically in every arrival order.
   - Harm prevented: showing stale, contradictory attribution depending on network or worker flush order.
4. **Exact `LinkState` separation.** Every event resolves to the exact ground-truth variant among `Root`, `Resolved`, `ParentMissing`, `ParentEvicted`, and `InvalidParent`; evicted span or run tombstones produce `ParentEvicted` and never collapse into `ParentMissing`, while self-loops, 2-span cycles, missing-trace parents, and cross-fork or cross-project parents produce `InvalidParent`.
   - Harm prevented: hiding retention eviction as an unexplained missing parent or rendering cyclic or invalid trace trees.
5. **Idempotent duplicate delivery, exact reducer acknowledgements, and mixed/idempotent batch retries.** Retransmitting an identical `(producer_id, producer_seq)` event returns `DuplicateIdempotent` without mutating state, while a conflicting `(producer_id, producer_seq)` duplicate or conflicting unsequenced external OTLP `event_id` returns `DuplicateConflict`, increments both `conflict_duplicate_count` and `duplicate_conflicts`, and never overwrites the original stored event. Retrying an identical `(producer_id, batch_id)` returns `BatchIngestStatus.DuplicateIdempotent` without double-counting `reported_dropped` or `conflict_duplicate_count`, preserves rejected `DuplicateConflict` member outcomes on mixed-batch retries (`[DuplicateConflict, DuplicateIdempotent]`), and rejects conflicting batch reuse (`ConflictBatchReuse`) and mismatched batch event producers (`RejectedProducerMismatch`) without mutating `reported_dropped` or ingesting partial events.
   - Harm prevented: silent event tampering, falsely acknowledging rejected conflicting batch members on retry, or inflated dropped-event counts during producer retries.
6. **Replay isolation, multi-request run-only granularity, and job lineage.** A valid replay runs with fresh explicit `trace_id`, `run_id`, and `replay_id`, resolves as `Root`, `Direct`, and `isolated == true`, appears in `RunView.replays` and `query_replay_lineage`, and never enters the original run's `causal_trees`. When multiple unrelated original requests exist in the same original run, a valid run-only replay keeps `replay_of_run_id` while leaving `replay_of_event_id`, `replay_of_trace_id`, and `replay_of_request_id` unset (`None`) instead of fabricating a cross-request pairing. Non-isolated replays referencing the original work by event only (`replay_of_event_id`), trace only (`replay_of_trace_id`), or run only (`replay_of_run_id`, including omitted explicit `run_id` inheriting the original run from a parent span, and fresh `run_id` reusing an original request's `trace_id` or `request_id`) are rejected as `Attribution.Conflicting` with `isolated == false` and excluded from `causal_trees` and `replays` in both arrival orders. Orphan jobs stay surfaced with `is_orphan == true`, multi-origin jobs retain all `JobOrigin` links across retries, and cross-fork job origins are marked `Conflicting` and excluded from narrowed fork views.
   - Harm prevented: corrupting the original trace tree with replay traffic or dropping unattributed background jobs.
7. **Row-proof contradiction refusal.** `query_row_invariant_proof_scoped` never returns `RowProofStatus.ProvenUnchanged` for a passing `CheckKind.Generic` check, for a `RowUnchanged` check with contradicting `before_digest != after_digest`, for an incomplete observation (`after_observed == false`), for a conflicted check, or alongside a contradicting `RowChanged` or `Regression` check.
   - Harm prevented: falsely certifying that a database row stayed unchanged when check evidence is generic, incomplete, or contradictory.
8. **Whole-unit retention, pinning, and multi-target replay unpin.** Size-cap (`EnforceSizeCap`) and age-cap (`EnforceAgeCap`) eviction never evict any pinned unit, evict the oldest unpinned whole units first until within cap, emit complete active tombstones (`Unit`, `Run`, `Trace`, `Span`, and `ProducerSeq`) for every evicted unit, keep `live_bytes` and `retained_records` equal to the exact sum of retained units, and preserve a replay original's pin when one replay target (`run_id` or `trace_id`) unpins while another replay target still pins the same unit.
   - Harm prevented: evicting an active debugging run or a replay original still referenced by another replay, or losing eviction tombstones and byte accounting during retention.
9. **Tombstone TTL expiry and retry-after-eviction resurrection refusal.** Retrying an evicted `Unit`, `Span`, `ProducerSeq`, or future-dated `IngestUnit` before tombstone expiry (`now_unix_ns < expires_at_unix_ns`, evaluated against collector time rather than untrusted event timestamps) returns `RetryRefusedEvicted` or `IngestRefusedEvicted`, increments `refused_resurrections`, and never resurrects the unit. Tombstones expire deterministically at `now_unix_ns >= expires_at_unix_ns`, `ExpireTombstones` prunes stale entries cleanly without altering `LossLedger` eviction totals or producer conservation, and evicted producer sequences remain blocked permanently by `evicted_seqs`.
   - Harm prevented: silently resurrecting evicted telemetry on late SDK retries or letting untrusted event timestamps bypass active tombstones.
10. **Sequence conservation, gap closure, and idempotent drop-ledger accounting.** Across out-of-order arrivals, leading gaps, interior gaps, late gap-closing arrivals, rejected sequences, size-cap eviction, and scoped user deletion, `all_producers_conserved(state)` stays `true` at every reachable state (`stored + evicted + deleted + rejected + visible_gaps == offered_count`), `leading_gap_count + interior_gap_count == visible_gap_count`, `sdk_explained_gap_count + unexplained_gap_count == visible_gap_count`, and duplicate or conflicting `(producer_id, batch_id)` retries of `RecordBatchDrops` never double-count `sdk_reported_drops`.
    - Harm prevented: losing sequence gaps, turning evicted or deleted events into false unexplained gaps, or inflating SDK drop counts during batch retries.
11. **Scoped user deletion, stale pin cleanup, and monotonic `db_generation`.** `UserDelete` across `ByRunId`, `ByProjectId`, `ByForkId`, and `All` removes matching units even when pinned, clears stale active-run and replay-original pins so subsequent ingests do not inherit deleted pins, scrubs matching tombstones owned by the deleted scope, preserves non-matching scopes and tombstones untouched, maintains producer conservation, and strictly increments `db_generation` on every deletion without ever decrementing it.
    - Harm prevented: leaving user-deleted records or tombstones behind because of pins, leaking stale pins to future runs, or serving stale snapshots because `db_generation` failed to advance.
12. **Monotonic watermark compaction, permanent deleted-sequence refusal, and unrestricted delayed first-delivery drop accounting.** When disjoint terminal history intervals (`evicted_ranges`, `deleted_ranges`, `rejected_ranges`) exceed `max_history_ranges`, compaction advances `terminal_watermark_seq` monotonically, seals exact genuine missing sequences in `[old_w + 1 ..= new_w]` into `sealed_gap_count` before clipping ranges strictly above the watermark, keeps live sequences below `terminal_watermark_seq` deduplicated without false eviction rejection, refuses any evicted, user-deleted (`deleted_ranges`), or compacted non-live retransmission both before and after watermark compaction, and keeps total intervals strictly within cap across multi-wave compaction. Under unrestricted batch arrival orders (including a delayed lower-sequence batch carrying a large `dropped_before_batch` arriving last after higher sequences, evictions, and scoped user deletions), deriving first-delivery drop credit from primary accepted-sequence state (`new_seqs.len() > 0`) preserves exact `sdk_reported_drops` with zero lost delayed credits and zero double-counting across live, post-eviction, and post-deletion retries.
    - Harm prevented: introducing phantom sequence gaps or silently resurrecting evicted or user-deleted events before or after watermark compaction, losing real missing sequences during compaction, dropping delayed first-delivery SDK drop reports behind higher-sequence traffic, or double-counting SDK drops across >4,096 disjoint batches.
13. **Disk persistence parity across restart, compaction, fragmented large-scale eviction, delayed first delivery, and live user deletion.** Replaying multi-step retention, multi-target replay pin and unpin, batch-drop retry idempotence, size and age eviction, pre-expiry retry refusal, `expire_tombstones`, scoped `delete_scope` on both live pinned and already-evicted scopes, multi-fork shared `(run_id, trace_id)` scope deletion, >4,096 evicted sequence ranges (`4,600` sequential events, deleted evicted run, out-of-order gaps, and TTL expiry across restarts), bounded `accepted_batches` pruning (`49` batches under count cap, byte cap, and age expiry across restarts), fragmented `8,410`-event alternating run deletion (`4,200` disjoint sequences) + eviction + copy-compaction + reopen + first-batch retransmission refusal + lockstep genuine sealed-gap parity, `4,250` disjoint drop-credited batches across copy-compaction and reopen, `4,098` single-event batches in both in-order and delayed-last delivery order (`14,097` sequence gaps and `14,097` SDK drops before and after reopen plus retry idempotence), and live scoped user deletion with live and post-restart byte-identical retransmission refusal through `bdev.store_api.apply_retention_action`, `bdev.store` `SeqRange` codecs, and on-disk `bdev.store.SqliteStore` produces identical retained units, `live_bytes`, `retained_records`, active tombstones, `db_generation`, `LossLedger`, and `ProducerAccounting` before and after restart.
    - Harm prevented: losing evicted or deleted sequence history beyond 4,096 disjoint intervals, losing delayed first-delivery `sdk_reported_drops`, resurrecting user-deleted runs on live or post-restart retransmission, double-counting `sdk_reported_drops` after `accepted_batches` pruning, or losing pins, tombstones, watermarks, or generation counters across SQLite restarts or copy-compaction swaps.

## Tool choice

This check uses Blood `0.0.23`'s built-in `verify` package (`source: .Blood`, pinned in `package.lock`, `caps: []`) rather than a standalone external model checker:

- `Spec.explore` performs exhaustive breadth-first search and requires `Proof.Proved` (rejecting `.Bounded`, `.Sampled`, and `.Unknown`).
- `Spec.conform` replays every reachable abstract edge directly against production `bdev.linkage` functions, production `bdev.store_api.apply_retention_action` (with `RetentionState` query methods `has_unit`, `is_unit_pinned`, `live_bytes`, `retained_records`, `db_generation`, `refused_resurrections`, `active_tombstone_count`, `total_tombstone_count`, `has_active_tombstone`, `active_tombstones`, `loss_ledger`, `producer_accounting`, and `all_producers_conserved`), and production `bdev.store` `SeqRange` helpers (`seq_ranges_insert_one`, `seq_ranges_remove_one`, `seq_ranges_union`, `seq_ranges_after`, `count_missing_in_interval`, `compute_gaps_from_seq_ranges`, and `seq_ranges_contains` in `parity 7`), preventing model-to-code drift.
- `ReachTracker` asserts that every safety property was evaluated and every critical state and transition was reached, blocking vacuous passes.
- `verify.breaks` runs thirty-two planted mutants (twenty-nine model mutants plus three conformance SUT-drift mutants: `IsolationSut.with_drift()`, `RetentionPinSut.with_drift()`, and `DropWatermarkSut.with_drift()`) on every test run so weakened invariants fail immediately.
- `pkg/formal/package.blood` stays pure (`caps: []`). Host capabilities (`test_caps: [.Clock, .Fs, .Random, .Stdio]` and `test_deps: [bdev.store, bsqlite]`) are isolated strictly to the disk and store-codec parity file `pkg/formal/store_parity_tests.blood`, while `pkg/formal/formal_tests.blood` invokes zero host capabilities.
- Contributors need no extra binary beyond the pinned Blood `0.0.23` toolchain already installed for `blood test`.

## How to run

Run the formal verification package uncached against a clean temporary database:

```bash
BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/
```

Expected passing output:

- `21` test roots executed, `21` passed, `0` failed, `0` refused (`formal 1` through `formal 12` in `pkg/formal/formal_tests.blood`, plus `parity 1` through `parity 9` in `pkg/formal/store_parity_tests.blood`).
- All `16` exhaustive models return `Proof.Proved` for both `Spec.explore` and `Spec.conform` (`2,776` abstract states and `9,056` conformed edges total, plus `1,306` additional `bdev.store` `SeqRange` codec conformed edges in `parity 7`):
  - `IsolationModel` (`pkg/formal/model_isolation.blood`): 128 states, 448 edges.
  - `ScopeBucketsModel` (`pkg/formal/model_isolation.blood`): 64 states, 192 edges.
  - `OrderModel` (`pkg/formal/model_order_eviction.blood`): 256 states, 1,024 edges.
  - `CycleModel` (`pkg/formal/model_order_eviction.blood`): 8 states, 12 edges.
  - `DupModel` (`pkg/formal/model_duplicates.blood`): 377 states, 941 edges.
  - `BatchModel` (`pkg/formal/model_duplicates.blood`): 287 states, 800 edges.
  - `ReplayIsoModel` (`pkg/formal/model_jobs_replay.blood`): 64 states, 192 edges.
  - `JobLineageModel` (`pkg/formal/model_jobs_replay.blood`): 32 states, 80 edges.
  - `MultiReqReplayModel` (`pkg/formal/model_jobs_replay.blood`): 32 states, 80 edges.
  - `RowProofModel` (`pkg/formal/model_row_proof.blood`): 128 states, 448 edges.
  - `RetentionPinModel` (`pkg/formal/model_retention.blood`): 328 states, 1,712 edges.
  - `TombstoneRetryModel` (`pkg/formal/model_retention.blood`): 388 states, 1,029 edges.
  - `DropLedgerModel` (`pkg/formal/model_drop_ledger.blood`): 180 states, 600 edges.
  - `DeleteGenerationModel` (`pkg/formal/model_retention.blood`): 77 states, 192 edges.
  - `WatermarkCompactionModel` (`pkg/formal/model_watermark.blood`): 202 states, 556 edges.
  - `DropWatermarkModel` (`pkg/formal/model_watermark.blood`): 225 states, 750 edges.
- Full-`RunView` and `ResolvedAttribution` semantic equality passes across all `24` (`4!`) arrival permutations of parent, child, contradictory span, and late carrier conflict (`formal 3`).
- All `32` planted mutants in `formal 7` return `BreakVerdict.Caught` via `verify.assert_all_break`.
- All `9` on-disk and store-codec parity suites (`parity 1` through `parity 9` in `pkg/formal/store_parity_tests.blood`) pass, covering core retention/restart/delete parity (`parity 1`), post-expiry and evicted-scope deletion plus multi-fork shared `(run_id, trace_id)` parity (`parity 2`), >4,096 evicted sequence range parity with deleted evicted runs, out-of-order gaps, and TTL expiry (`parity 3`), bounded `accepted_batches` count-cap, byte-cap, and age-expiry drop-idempotence parity across restarts (`parity 4`), fragmented `8,410`-event alternating run deletion (`4,200` alternating sequences), size-cap eviction, copy-compaction, reopen, first-batch retransmission refusal, and lockstep genuine sealed-gap parity (`parity 5`), `4,250` disjoint drop-credited batches across copy-compaction and reopen plus lockstep parity (`parity 6`), exhaustive `Spec.conform` of `WatermarkCompactionModel` and `DropWatermarkModel` directly against production `bdev.store` `SeqRange` codecs (`parity 7`), `4,098`-batch in-order and delayed-first-delivery parity verifying exact `14,097` sequence gaps and `14,097` SDK drops before and after reopen plus retry idempotence (`parity 8`), and live scoped user deletion with live and post-restart byte-identical retransmission refusal and zero resurrection (`parity 9`).

### Native vs `--engine vm` capability and memory-cap scope

`pkg/formal/formal_tests.blood` invokes zero host capabilities, so you can verify purity and run the smaller VM-fitting suites directly under the Blood `0.0.23` VM engine:

```bash
BLOOD_NO_VERDICT_CACHE=1 blood test --engine vm --db "$(mktemp -d)/formal_vm.db" pkg/formal/formal_tests.blood -k "formal 3" -k "formal 7" -k "formal 11"
```

- `formal 3` (24 concrete permutations), `formal 7` (all 32 planted mutants), and `formal 11` (`DeleteGenerationModel` with 77 states and 192 `Spec.conform` edges) execute and pass directly under `--engine vm`.
- The larger multi-hundred-edge `Spec.conform` suites (`formal 1`, `formal 2`, `formal 4`, `formal 5`, `formal 6`, `formal 8`, `formal 9`, `formal 10`, and `formal 12`) exceed Blood `0.0.23` VM's fixed 64 MiB cumulative allocation cap (`VM byte cap spent (67108864)`) because `Spec.conform` resets fresh `std.SecureMap` tables on every conformed edge without VM garbage collection. Run the full suite under native `blood test` (`BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/`), which executes all 21 test roots cleanly.
- `pkg/formal/store_parity_tests.blood` uses host filesystem, clock, and random services (`SqliteStore` on disk) and runs on native `blood test`.

Before opening or updating a PR, also run the full workspace gate:

```bash
BLOOD_NO_VERDICT_CACHE=1 ./scripts/ci/check-workspace.sh all
```

## Interpreting failures: real code bug vs modeling error

Read the failing test name and `verify` failure kind first:

1. **`Spec.conform` failure (`ConformDrift`, `ConformRefused`, `ConformAccepted`, or `ConformReset`).**
   - Look at the failing suite name (`bdev_isolation_conform`, `bdev_scope_buckets_conform`, `bdev_order_eviction_conform`, `bdev_cycle_malformed_conform`, `bdev_duplicates_conform`, `bdev_batch_retry_conform`, `bdev_replay_isolation_conform`, `bdev_job_lineage_conform`, `bdev_multi_req_replay_conform`, `bdev_row_proof_conform`, `bdev_retention_pin_conform`, `bdev_tombstone_retry_conform`, `bdev_drop_ledger_conform`, `bdev_delete_gen_conform`, `bdev_watermark_compaction_conform`, `bdev_drop_watermark_conform`, `bdev_wm_codec_conform`, or `bdev_dw_codec_conform`) and the failing action name (`op`).
   - That action is the shortest prefix of `bdev.linkage.Action`, `bdev.store_api.RetentionAction`, or `bdev.store` `SeqRange` compaction calls where production code returned a different attribution, `LinkState`, query bucket, reducer acknowledgement, pin state, tombstone set, byte/record total, conservation bucket, `LossLedger`, watermark, sealed gap count, or `db_generation` than the proved specification.
   - Check `docs/contracts/run-trace-linkage.md`, `pkg/store_api/retention.blood`, and `pkg/store/retention_sync.blood` to decide:
     - **Real code bug:** production `pkg/linkage/`, `pkg/store_api/`, or `pkg/store/` broke an invariant. Report the counterexample sequence in plain code terms and fix production code. Never weaken `Model.check`, `ReachTracker`, or `Sut.observe` to make the failure disappear.
     - **Intentional behavior change (modeling error):** a deliberate contract change altered expected semantics. Update the contract docs and the affected model in `pkg/formal/` in the same PR.
2. **`Spec.explore` failure (`Proof.Violated` with `custom:*` kind).**
   - A safety invariant in `Model.check` broke inside the abstract model itself. Check whether a model edit broke the invariant or whether the invariant caught an inconsistent transition rule.
3. **`ReachTracker` failure (`[always]` or `[sometimes]`).**
   - Either a required invariant evaluated false or a critical branch became unreachable (vacuous check). Inspect the named reachability site in `pkg/formal/formal_tests.blood` and restore coverage.
4. **`verify.breaks` failure (`SURVIVED` or `WRONG_FAILURE`).**
   - One of the thirty-two planted mutants stopped triggering its expected invariant or `ConformDrift` failure. Strengthen the invariant or `Sut.observe` until all thirty-two mutants fail again.
5. **Permutation invariance failure (`formal 3`).**
   - Two concrete arrival orders of `{ParentA, ChildB, ContraSpanC, RecordLateConflictOnA}` produced non-equal `RunView` or `ResolvedAttribution` outputs in production `bdev.linkage`. Check canonical sorting and read-time derivation in `pkg/linkage/resolve.blood` and `pkg/linkage/digest.blood`.
6. **Disk persistence and codec parity failure (`parity 1` through `parity 9` in `pkg/formal/store_parity_tests.blood`).**
   - On-disk `bdev.store.SqliteStore` or `bdev.store` `SeqRange` compaction diverged from `bdev.store_api.apply_retention_action` or the watermark models in retained units, `live_bytes`, `retained_records`, active tombstones, `db_generation`, `LossLedger`, `ProducerAccounting`, `terminal_watermark_seq`, `sealed_gap_count`, delayed first-delivery drop credits, or deleted-sequence refusal (before or after restart, `expire_tombstones`, `delete_scope`, copy-compaction, >4,096-event sequence range compaction, or bounded `accepted_batches` pruning). Inspect `pkg/store/retention_sync.blood`, `pkg/store/engine.blood`, `pkg/store/delete_export.blood`, `pkg/store/query.blood`, `pkg/store/codec.blood`, `pkg/store/errors.blood`, and `pkg/store/schema.blood`.

## Updating the verification and advancing the sync commit

Follow these steps when an intentional change updates covered code in `pkg/linkage/`, `pkg/contract/contract.blood`, `pkg/store_api/`, or `pkg/store/`:

1. Read the diff against the sync commit in the coverage record below.
2. Confirm whether each changed function or type still matches the model transitions, invariants, `Sut.observe` projections, and parity traces in `pkg/formal/`.
3. If new states, retention rules, deletion scopes, or edge cases were added to covered functions, extend the corresponding `pkg/formal/model_*.blood` or `pkg/formal/store_parity_tests.blood` file, add reachability assertions in `pkg/formal/formal_tests.blood`, and add a planted mutant if a new safety invariant was introduced.
4. Run `BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/` and `BLOOD_NO_VERDICT_CACHE=1 ./scripts/ci/check-workspace.sh all`.
5. Only after confirming that `pkg/formal/` accurately describes the code at the new commit and all checks pass uncached, update the **Sync commit** SHA in the coverage record below.

## Scope, bounds, and assumptions

### Finite state-space bounds

| Model | Finite domain | States | Edges | Conformed on production code |
| --- | --- | ---: | ---: | --- |
| `IsolationModel` | 2 projects (`proj_1`, `proj_2`), 2 forks (`fork-1`, `fork-2`) plus forkless, 2 traces, 2 producers, 7 events at identical timestamp/route/host | 128 | 448 | Yes (`bdev.linkage`) |
| `ScopeBucketsModel` | 2 projects, 2 forks, shared producer + project-2 producer, 6 events covering transactions, jobs, snapshot diffs, invariant checks, producer gaps, and duplicate conflicts | 64 | 192 | Yes (`bdev.linkage`) |
| `OrderModel` | 1 trace, 2 forks, 2 producers, 5 events (parent, child, contradictory span, evictable child, self-loop), 2 eviction tombstones (span + run), 1 late carrier conflict | 256 | 1,024 | Yes (`bdev.linkage`) |
| `CycleModel` | 1 trace, 2 mutually cyclic spans (`S1 <-> S2`), 1 missing-`trace_id` child | 8 | 12 | Yes (`bdev.linkage`) |
| `DupModel` | 2 sequenced producers (`prod_1`, `prod_2`), 1 external OTLP unsequenced producer, 7 delivery actions with per-step `IngestOutcome` acknowledgement checks | 377 | 941 | Yes (`bdev.linkage`) |
| `BatchModel` | 2 producers (`prod_batch_formal`, `prod_batch_other`), 8 batch actions covering `Accepted`, `DuplicateIdempotent` retry, mixed conflict+fresh batch and lost-acknowledgment retry, `ConflictBatchReuse` (dropped and events), `RejectedProducerMismatch`, and second batch | 287 | 800 | Yes (`bdev.linkage`) |
| `ReplayIsoModel` | 1 original request, 1 valid isolated replay, 4 non-isolated replays (event-only, trace-only, run-only with omitted explicit `run_id`, run-only with fresh `run_id` reusing original `trace_id`) | 64 | 192 | Yes (`bdev.linkage`) |
| `JobLineageModel` | 1 original request, 1 orphan job, 2 retry attempts of a 2-origin job, 1 cross-fork job | 32 | 80 | Yes (`bdev.linkage`) |
| `MultiReqReplayModel` | 2 unrelated original requests (`ev_a` with `trace_b`/`req_b`, `ev_b` with `trace_a`/`req_a`) in `orig_run`, 1 valid run-only replay, 2 non-isolated run-only replays (reusing `trace_a` or `req_b`) | 32 | 80 | Yes (`bdev.linkage`) |
| `RowProofModel` | 1 target key, 6 explicit `CheckInvariant` events (`Generic`, partial `RowUnchanged`, digest-mismatch `RowUnchanged`, valid `RowUnchanged`, valid `RowChanged`, `Regression`) + 1 late carrier conflict | 128 | 448 | Yes (`bdev.linkage`) |
| `RetentionPinModel` | 3 whole units (`100B` each, `max_live_bytes = 150`, `max_age_ns = 500`, `now = 800`), 1 active-run pin, 2 distinct replay-original targets (`run_id` and `trace_id`) on one unit, size-cap and age-cap eviction | 328 | 1,712 | Yes (`bdev.store_api`) |
| `TombstoneRetryModel` | 1 evictable unit with span and producer seq (`max_live_bytes = 50`, `max_age_ns = 500`, `tombstone_ttl_ns = 500`), size-cap and age-cap eviction, discrete collector clock (`1000`, `1200`, `1500`), unit/span/seq retry checks, future-dated ingest retry, and `ExpireTombstones` | 388 | 1,029 | Yes (`bdev.store_api`) |
| `DropLedgerModel` | 1 producer stream across sequences `1..4` (evictable unit on seq 1, rejected seq 2, stored seq 3, pinned deletable unit on seq 4), out-of-order delivery, eviction, deletion, and initial/idempotent/conflicting `RecordBatchDrops` | 180 | 600 | Yes (`bdev.store_api`) |
| `DeleteGenerationModel` | 3 scoped units across 2 projects, 2 forks, and 3 runs (active-run pinned, replay-original pinned, unpinned evictable), all 4 `DeletionScope` variants (`ByRunId`, `ByProjectId`, `ByForkId`, `All`), and post-delete stale-pin probe unit | 77 | 192 | Yes (`bdev.store_api`) |
| `WatermarkCompactionModel` | 1 producer stream over sequences `1..7` with `max_history_ranges = 2` (`target_keep = 1`), alternating evictions/deletes/rejects, live sequences below watermark, genuine missing gaps sealed across two compaction waves, and permanent evicted/deleted/compacted refusal before and after compaction | 202 | 556 | Yes (`bdev.store_api` + `bdev.store` `codec.blood`) |
| `DropWatermarkModel` | 4 disjoint batches (`seq = 2, 4, 6, 8`, drop counts `1, 10, 1, 1`) under unrestricted arrival order (all 24 delivery permutations including delayed `B2` arriving last), eviction of `B1`, scoped user deletion of `B3`, and live/post-eviction/post-deletion retries | 225 | 750 | Yes (`bdev.store_api` + `bdev.store` `codec.blood`) |
| Total | 16 exhaustive models (plus 24 concrete arrival permutations, 32 mutation gates, and 9 disk and codec parity suites) | 2,776 | 9,056 | Yes |

### `Spec.conform` shortest-prefix scope note

`Spec.conform` replays every reachable abstract edge `(s, a, s')` on production `bdev.linkage` or `bdev.store_api` using one shortest prefix from the initial state to `s` followed by `a`. When multiple distinct concrete arrival histories collapse into the same abstract state `s`, `Spec.conform` does not exhaust every concrete arrival permutation leading into `s` (for example, in a 4-event subset it drives each subset boundary edge rather than all `4!` concrete histories). Concrete arrival-order permutation invariance for linkage is checked separately by the exhaustive `4!` (24-permutation) `RunView.semantic_eq` and `ResolvedAttribution.semantic_eq` test in `pkg/formal/formal_tests.blood` (`formal 3`).

### Assumptions

- Events passed into `bdev.linkage.ingest_event` already have `ValidatedEvent` structure, except `ORD_EVT_E` (self-loop), `CYC_EVT_NO_TRACE` (missing `trace_id`), and `JR_EVT_REPLAY_RUN_INH_BAD` (omitted `run_id` replay), which are included intentionally to check defense-in-depth inside `pkg/linkage/resolve.blood`.
- `bdev.linkage.State.new()` and `bdev.store_api.StoreConfig.for_deterministic_tests()` use deterministic SipHash keys in pure mode; `pkg/formal/store_parity_tests.blood` mints runtime random 128-bit SipHash keys via `bdev.store.random_sip_key_words()`.
- `std.crypto.Sha256` inside `event_content_digest` and `batch_content_digest` is collision-free on distinct payloads.
- Collector timestamps passed to `apply_retention_action` in `TombstoneRetryModel` advance monotonically (`1000 -> 1200 -> 1500`).

### Not covered by this formal check

- OS crash-recovery durability, `fsync` ordering, kernel page caches, copy-on-write filesystems, and SSD wear-leveling block erasure after SQLite `VACUUM` or copy-compaction (disk parity tests check logical SQLite persistence and hydration across clean reopen and compaction swaps, not power-loss or hardware block scrubbing).
- Concurrent multi-process SQLite lock contention and WAL checkpoint throttling (covered by unit tests in `pkg/store/store_tests.blood`).
- Network transport, localhost HTTP proxy, OTLP Protobuf/JSON wire decoding (`pkg/otlp/`), and Node/TypeScript SDK capture.
- Database wire adapters and transaction log parsers.
- Redaction rules (`pkg/redact/`).
- JSON and AJV structural parsing (`pkg/contract/ingest.blood`, `pkg/contract/validators.blood`, `contracts/run-trace-linkage.schema.json`), which are checked by `pkg/contract/contract_tests.blood` and `node scripts/ci/validate-contract.mjs`.
- `query_transaction` durability conflicts (`Committed` vs `RolledBack` inside one transaction group, covered by unit tests in `pkg/linkage/linkage_tests.blood`).

## Coverage record

- **Sync commit:** `c3bc0ff444ac960e91c0350e526430ef8f7f6f6b`
- **Blood toolchain:** `0.0.23` (`verify` and `bsqlite` pinned via `package.lock`)
- **Formal verification package:** `pkg/formal/` (`package.blood`, `fixtures.blood`, `model_isolation.blood`, `model_order_eviction.blood`, `model_duplicates.blood`, `model_jobs_replay.blood`, `model_row_proof.blood`, `model_retention.blood`, `model_drop_ledger.blood`, `model_watermark.blood`, `formal_tests.blood`, `store_parity_tests.blood`)

Covered production files and functions:

| File | Covered functions and types |
| --- | --- |
| `pkg/linkage/store.blood` | `State.new`, `State.with_key`, `ingest_event`, `ingest_batch_detailed`, `record_evicted_span`, `record_evicted_run`, `record_carrier_conflict`, `apply_action`, `event_count`, `contains_event`, `conflict_duplicate_count`, `duplicate_conflicts`, `accepted_batch_count`, `conflict_batch_count`, `rejected_batch_count`, `batch_conflicts`, `producer_stream_summary`, `is_span_evicted`, `is_run_evicted` |
| `pkg/linkage/resolve.blood` | `resolve_event`, `resolve_stored_event`, `query_run`, `query_run_scoped`, `query_unresolved_conflicts`, `query_transaction_scoped`, `query_job`, `query_action`, `query_replay_lineage`, `query_row_invariant_proof`, `query_row_invariant_proof_scoped` (and internal helpers `collect_event_carrier_conflicts`, `span_group_conflicts`, `walk_parent_chain`, `analyze_tx_group`, `analyze_links_and_replay`, `validate_replay_isolation`, `resolve_event_at_idx`, `event_matches_fork_strict`, `event_matches_project_strict`, `event_matches_scope_strict`, `build_causal_trees`, `build_invariant_check_summary`) |
| `pkg/linkage/digest.blood` | `event_content_digest`, `batch_content_digest`, `normalize_derived_conflicts`, `sort_and_dedup_derived_claims`, `sort_and_dedup_links`, `sort_and_dedup_strings` |
| `pkg/linkage/types.blood` | `Action`, `ActionResult`, `IngestOutcome`, `BatchIngestStatus`, `BatchIngestOutcome`, `BatchConflictRecord`, `DuplicateConflictRecord`, `ForkFilter`, `ProjectFilter`, `ScopeFilter`, `RowProofStatus`, `InvariantProof`, `InvariantCheckSummary`, `ResolvedAttribution`, `CausalTreeNode`, `RunView`, `JobSummary`, `ActionSummary`, `ReplayLineageSummary`, `TransactionSummary`, `SnapshotDiffSummary`, `ResolvedAttribution.semantic_eq`, `RunView.semantic_eq` |
| `pkg/contract/contract.blood` | `Attribution`, `LinkState`, `EvidenceSource`, `EventKind`, `LinkKind`, `CheckKind`, `CheckOutcome`, `CarrierField`, `CarrierClaim`, `CarrierConflict`, `DerivedConflict`, `DerivedConflictClaim`, `TraceContext`, `CorrelationIds`, `ReplayLink`, `EventLink`, `ValidatedEvent`, `IngestBatch`, `StoredEvent` |
| `pkg/store_api/retention.blood` | `RetentionState.with_config`, `RetentionState.for_deterministic_tests`, `apply_retention_action`, `has_unit`, `get_unit_cloned`, `is_unit_pinned`, `live_bytes`, `retained_records`, `unit_count`, `db_generation`, `refused_resurrections`, `active_tombstone_count`, `total_tombstone_count`, `has_active_tombstone`, `active_tombstones`, `loss_ledger`, `producer_window`, `producer_gaps`, `producer_accounting`, `all_producers_conserved`, `health_snapshot`, `span_target_id`, `seq_target_id`, `RetentionUnit`, `ProducerSeqRef`, `EvictionTombstone`, `TombstoneTargetKind`, `EvictionReason`, `RetryTarget`, `RetentionAction`, `RetentionActionResult`, `ProducerAccounting` |
| `pkg/store_api/types.blood` | `StoreConfig`, `LossLedger`, `OfferReconciliation`, `reconcile_offered`, `DeletionScope`, `DeletionRequest`, `DeletionOutcome`, `StoreHealthSnapshot` |
| `pkg/store/retention_sync.blood` | `hydrate_store_state` (including coalesced `SeqRange` interval hydration, monotonic watermark and `sealed_gap_count` hydration, and staged Stage 3a/3b multi-unit eviction hydration), `upsert_retention_unit_row`, `upsert_tombstone_row`, `save_producer_persist_row`, `compact_producer_history_ranges`, `compute_producer_window_stats`, `terminal_seq_refusal_reason` (refusing `evicted_ranges`, `deleted_ranges`, and compacted non-live sequences `<= terminal_watermark_seq`), `record_terminal_evicted_seq`, `record_terminal_deleted_seq` (covered via `store_parity_tests.blood`) |
| `pkg/store/delete_export.blood` | `delete_scope`, `delete_scope_rows_in_tx`, compaction swap (`copy_all_live_tables` preserving `terminal_watermark_seq` and `sealed_gap_count`) and reader generation refresh (covered via `store_parity_tests.blood`) |
| `pkg/store/engine.blood` | `SqliteStore.open`, `SqliteStore.close`, `open_snapshot_reader`, `write_batch`, `write_batches_group`, `pin_active_run`, `unpin_active_run`, `pin_replay_original`, `unpin_replay_original`, `enforce_size_cap`, `enforce_age_cap`, `expire_tombstones`, `accepted_batch_count`, `loss_ledger`, `health_snapshot`, bounded `accepted_batches` pruning, primary-sequence (`new_seqs.len() > 0`) first-delivery drop crediting, and permanent evicted/deleted/compacted retransmission refusal (covered via `store_parity_tests.blood`) |
| `pkg/store/query.blood` | `query_records`, `query_run_view` (including `run_evicted`, `ParentEvicted` span resolution, and reconciled `producer_gaps` covered via `store_parity_tests.blood`) |
| `pkg/store/codec.blood` | `derive_retention_unit_id` scope-isolated `(project_id, fork_id, run_id, trace_id)` unit keying, `SeqRange` JSON codecs, `seq_ranges_insert_one`, `seq_ranges_remove_one`, `seq_ranges_union`, `seq_ranges_after`, `count_missing_in_interval`, `compute_gaps_from_seq_ranges`, `seq_ranges_contains`, and record dedup helpers (covered via `store_parity_tests.blood` including `Spec.conform` in `parity 7`) |
| `pkg/store/errors.blood` | `OpenOptions`, `Error`, `DEFAULT_MAX_ACCEPTED_BATCHES`, `DEFAULT_MAX_HISTORY_SEQS_PER_PRODUCER`, `MAX_DECODED_RANGES_PER_PRODUCER_FIELD`, `random_sip_key_words` (covered via `store_parity_tests.blood`) |
| `pkg/store/schema.blood` | `retention_units`, `retention_pins`, `eviction_tombstones`, `evicted_units_meta`, `accepted_batches`, and `producer_windows` (`terminal_watermark_seq`, `sealed_gap_count`, and coalesced `SeqRange` columns) DDL and initialization (covered via `store_parity_tests.blood`) |
