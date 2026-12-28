---
name: verify-formal-blood-devtools
description: "Verify Blood DevTools attribution and isolation, arrival order, LinkState, retries, replay and job lineage, row proofs, pinning, retention, tombstone expiry, sequence conservation, drop accounting, scoped deletion, generation changes and watermark compaction. Check native sequence zero, corrected rejections and unsequenced OTLP identity across SQLite restarts. Run on changes to pkg/linkage/, pkg/contract/contract.blood, pkg/store_api/retention.blood, pkg/store_api/telemetry.blood, pkg/store_api/types.blood, pkg/store/engine.blood, pkg/store/retention_sync.blood, pkg/store/delete_export.blood, pkg/store/query.blood, pkg/store/codec.blood, pkg/store/errors.blood, pkg/store/schema.blood or pkg/formal/."
---

# Formal verification for Blood DevTools

Blood explores 19 finite models. For 16 of them, `Spec.conform` also checks each reachable edge against production code. The other three cover native sequence zero. `ZeroModel` tracks it independently of unsequenced OTLP events, `CorrectionModel` follows a rejected zero that is later corrected, and `RepairModel` opens older stores that kept a stale rejection. Selected SQLite traces check their predictions across history compaction and clean reopen.

## When to run this skill

Run this check for edits to any path below, including new files. Use the recorded sync commit to find changes to tracked files.

```bash
git diff --name-only 91c35c8958bb7f6788443c1a4fecf14f73b3ca00 -- \
  pkg/linkage \
  pkg/contract/contract.blood \
  pkg/store_api/retention.blood \
  pkg/store_api/telemetry.blood \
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
9. **Tombstone TTL expiry and retry-after-eviction resurrection refusal.** Retrying an evicted `Unit`, `Span`, `ProducerSeq`, or future-dated `IngestUnit` before tombstone expiry (`now_unix_ns < expires_at_unix_ns`, evaluated against collector time rather than untrusted event timestamps) returns `RetryRefusedEvicted` or `IngestRefusedEvicted`, increments `refused_resurrections`, and never resurrects the unit. Tombstones expire deterministically at `now_unix_ns >= expires_at_unix_ns`, `ExpireTombstones` prunes stale entries cleanly without altering `LossLedger` eviction totals or producer conservation, and the pure retention model continues to refuse evicted sequences through `evicted_seqs`.
   - Harm prevented: silently resurrecting evicted telemetry on late SDK retries or letting untrusted event timestamps bypass active tombstones.
10. **Sequence conservation, gap closure, and idempotent drop-ledger accounting.** Across out-of-order arrivals, leading gaps, interior gaps, late gap-closing arrivals, rejected sequences, size-cap eviction, and scoped user deletion, `all_producers_conserved(state)` stays `true` at every reachable state (`stored + evicted + deleted + rejected + visible_gaps == offered_count`), `leading_gap_count + interior_gap_count == visible_gap_count`, `sdk_explained_gap_count + unexplained_gap_count == visible_gap_count`, and duplicate or conflicting `(producer_id, batch_id)` retries of `RecordBatchDrops` never double-count `sdk_reported_drops`.
    - Harm prevented: losing sequence gaps, turning evicted or deleted events into false unexplained gaps, or inflating SDK drop counts during batch retries.
11. **Scoped user deletion, stale pin cleanup, and monotonic `db_generation`.** `UserDelete` across `ByRunId`, `ByProjectId`, `ByForkId`, and `All` removes matching units even when pinned, clears stale active-run and replay-original pins so subsequent ingests do not inherit deleted pins, scrubs matching tombstones owned by the deleted scope, preserves non-matching scopes and tombstones untouched, maintains producer conservation, and strictly increments `db_generation` on every deletion without ever decrementing it.
    - Harm prevented: leaving user-deleted records or tombstones behind because of pins, leaking stale pins to future runs, or serving stale snapshots because `db_generation` failed to advance.
12. **Positive sequence history and delayed drop reports.** When terminal intervals exceed the limit, the store advances `terminal_watermark_seq` and adds genuine gaps in `[old_w + 1, new_w]` to `sealed_gap_count` before clipping positive history. Live sequences below the watermark still deduplicate. Evicted and deleted sequences remain terminal, including non-live positive sequences covered by the watermark. The four-batch model allows every delivery order, including a lower sequence with a large drop report arriving last after eviction and deletion. Crediting drops on first acceptance (`new_seqs.len() > 0`) preserves `sdk_reported_drops` across retries.
    - Harm prevented: introducing phantom sequence gaps or silently resurrecting evicted or user-deleted events before or after watermark compaction, losing real missing sequences during compaction, dropping delayed first-delivery SDK drop reports behind higher-sequence traffic, or double-counting SDK drops across >4,096 disjoint batches.
13. **Disk persistence across restart and compaction.** The SQLite scenarios below check retention, scoped deletion, fragmented history and drop accounting against reference actions and explicit expected outcomes. Depending on the trace, checks include retained units, `live_bytes`, `retained_records`, active tombstones, `db_generation`, `LossLedger` and `ProducerAccounting`.
    - Harm prevented: losing evicted or deleted sequence history beyond 4,096 disjoint intervals, losing delayed first-delivery `sdk_reported_drops`, resurrecting user-deleted runs on live or post-restart retransmission, double-counting `sdk_reported_drops` after `accepted_batches` pruning, or losing pins, tombstones, watermarks, or generation counters across SQLite restarts or copy-compaction swaps.
14. **Native sequence zero.** A positive watermark covers sequences starting at one. The store must preserve explicit evidence of deleted or evicted native zero in the original bucket, even when zero and one shared an interval. Retrying terminal zero returns `RejectedEvicted`. An identical live retry returns `DuplicateIdempotent`. A first delivery of unseen zero returns `Accepted`. An unsequenced `ExternalOtlp` event with the same producer and numeric zero uses its own `event_id`.
    - These checks catch deleted data returning on retry, false refusal of first delivery and accidental deduplication across the two identities.
15. **Corrected and repaired sequence zero.** A rejected native zero leaves a pending marker. Admitting native zero clears that marker and keeps the cumulative `rejected_events` count. An unsequenced external zero does not clear it. Opening an older store for writing drops a rejected zero only when the same producer window lists zero as stored, deleted or evicted. A positive watermark alone is no evidence, so the marker stays and a first delivery of native zero is still accepted. The repair changes no other column of the window.
    - These checks catch producer history growing past `max_history_seqs_per_producer`, rejection counts lost during correction or repair, and markers dropped without evidence.

## Tool choice

Blood `0.0.23` supplies the `verify` package (`source: .Blood`, pinned in `package.lock`, `caps: []`).

- `Spec.explore` performs exhaustive breadth-first search and requires `Proof.Proved` (rejecting `.Bounded`, `.Sampled`, and `.Unknown`).
- `Spec.conform` uses adapters for the 16 models marked Yes in the bounds table. They exercise production `bdev.linkage` functions, production `bdev.store_api.apply_retention_action` (with `RetentionState` query methods `has_unit`, `is_unit_pinned`, `live_bytes`, `retained_records`, `db_generation`, `refused_resurrections`, `active_tombstone_count`, `total_tombstone_count`, `has_active_tombstone`, `active_tombstones`, `loss_ledger`, `producer_accounting`, and `all_producers_conserved`), and production `bdev.store` `SeqRange` helpers (`seq_ranges_insert_one`, `seq_ranges_remove_one`, `seq_ranges_union`, `seq_ranges_after`, `count_missing_in_interval`, `compute_gaps_from_seq_ranges`, and `seq_ranges_contains` in `parity 7`).
- `ReachTracker` checks named states and transitions. In `zero 1` it requires all six native cases with the external event present after two rounds and a reopen. `zero 3` requires corrected live, deleted and evicted zero after a reopen. `zero 5` requires a repair for each kind of evidence and a marker kept beside a positive watermark.
- `verify.breaks` checks 49 mutations. In `formal 7`, 29 change model behavior and three inject conformance drift through `IsolationSut.with_drift()`, `RetentionPinSut.with_drift()` and `DropWatermarkSut.with_drift()`. In `zero 2`, `zero 4` and `zero 6`, six, six and five change only `ZeroModel`, `CorrectionModel` and `RepairModel` respectively.
- `pkg/formal/package.blood` stays pure (`caps: []`). Host capabilities (`test_caps: [.Clock, .Fs, .Random, .Stdio]` and `test_deps: [bdev.store, bsqlite]`) are isolated strictly to the disk and store-codec parity file `pkg/formal/store_parity_tests.blood`, while `pkg/formal/formal_tests.blood` and `pkg/formal/zero_tests.blood` use no host capabilities.
- Contributors need no extra binary beyond the pinned Blood `0.0.23` toolchain already installed for `blood test`.

## How to run

Run the full package from the workspace root with a fresh database and the verdict cache disabled.

```bash
BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/
```

### Expected results

- Native execution picks and passes all 42 tests, with zero failures, skips or refusals. Expect 12 tests in `pkg/formal/formal_tests.blood` (`formal 1` through `formal 12`), six in `pkg/formal/zero_tests.blood` (`zero 1` through `zero 6`) and 24 in `pkg/formal/store_parity_tests.blood` (`parity 1` through `parity 24`).
- All 19 models require `Proof.Proved` for exploration, totaling 3,088 states and 9,896 abstract edges.
- The following 16 models also require `Proof.Proved` for `Spec.conform` across 2,776 states and 9,056 edges. The two codec adapters in `parity 7` replay 1,306 of those edges a second time.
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
- `ZeroModel` (`pkg/formal/model_zero.blood`) adds 72 states and 260 abstract edges in `zero 1`, `CorrectionModel` adds 112 and 316 in `zero 3`, and `RepairModel` adds 128 and 264 in `zero 5`. Those edges have no `Spec.conform` adapter.
- Full-`RunView` and `ResolvedAttribution` semantic equality passes across all `24` (`4!`) arrival permutations of parent, child, contradictory span, and late carrier conflict (`formal 3`).
- All 49 mutations must be caught. `formal 7` checks 32 verdicts with `verify.assert_all_break`. `zero 2`, `zero 4` and `zero 6` check six, six and five verdicts with `assert_caught()`.

### Parity inventory

Of the 24 parity tests, 23 exercise SQLite on disk. Only `parity 7` runs codec conformance without a database.

| Parity test | Scenario |
| --- | --- |
| 1 | Whole units, active and shared replay pins, unpinning, size and age eviction, retry refusal, batch drops, restart and scoped deletion |
| 2 | Tombstone expiry, deletion of evicted scopes and multi-fork deletion with a shared run and trace |
| 3 | 4,600 sequential events, over 4,000 evictions, deletion of an evicted run, out-of-order gap closure, TTL expiry and restart |
| 4 | 49 batches and idempotent drops across count, byte and age pruning of `accepted_batches` and restart |
| 5 | 8,410 events, 4,200 alternating deletions, size eviction, copy-compaction, reopen, first-batch refusal and genuine sealed gaps |
| 6 | 4,250 disjoint drop reports, copy-compaction, reopen, retries and fresh credit compared with the reference |
| 7 | `WatermarkCompactionModel` and `DropWatermarkModel` against production `SeqRange` helpers, 556 and 750 edges respectively |
| 8 | 4,098 batches in order and with batch two last, exactly 14,097 gaps and 14,097 SDK drops before and after reopen, with retry checks |
| 9 | Scoped deletion of a live run and refusal of byte-identical retransmissions before and after restart |
| 10 | Six controls for unseen and live native zero, unsequenced OTLP and terminal zero without compaction |
| 11 and 12 | Deletion and age eviction of singleton zero, respectively, four traces each |
| 13 and 14 | Deletion and age eviction of a merged `[0, 1]` interval, respectively, four traces each |
| 15 | Four controls that write and remove native zero without a rejection, with and without external zero |
| 16 | Correction of a rejected zero that stays live, two traces |
| 17 and 18 | Deletion and age eviction of a corrected zero at history limit 1, respectively, two traces each |
| 19 and 20 | Deletion and age eviction of a corrected zero at history limit 2 with a second disjoint deletion, respectively, two traces each |
| 21, 22 and 23 | Opening windows with stored, deleted and evicted zero, respectively, with and without a watermark and a stale rejected zero, four windows each |
| 24 | Opening four windows without native zero, with and without a watermark and a rejected zero, which must stay |

### Focused sequence-zero checks

Use this command to isolate the 21 sequence-zero tests during diagnosis. Expect six pure tests and 15 disk tests. Run the complete package for verification.

```bash
BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/zero.db" pkg/formal/ \
  -k 'zero 1:' -k 'zero 2:' -k 'zero 3:' -k 'zero 4:' -k 'zero 5:' -k 'zero 6:' \
  -k 'parity 10:' -k 'parity 11:' -k 'parity 12:' -k 'parity 13:' -k 'parity 14:' \
  -k 'parity 15:' -k 'parity 16:' -k 'parity 17:' -k 'parity 18:' -k 'parity 19:' \
  -k 'parity 20:' -k 'parity 21:' -k 'parity 22:' -k 'parity 23:' -k 'parity 24:'
```

### Native and VM execution

Run the three smaller suites from `formal_tests.blood` and all six tests from `zero_tests.blood` on the VM.

```bash
BLOOD_NO_VERDICT_CACHE=1 blood test --engine vm --db "$(mktemp -d)/formal_vm.db" pkg/formal/formal_tests.blood \
  -k 'formal 3:' -k 'formal 7:' -k 'formal 11:'
BLOOD_NO_VERDICT_CACHE=1 blood test --engine vm --db "$(mktemp -d)/zero_vm.db" pkg/formal/zero_tests.blood
```

- Expect nine tests covering the 24 concrete permutations, all four mutation suites, `DeleteGenerationModel` (77 states and 192 conformed edges) and the three sequence-zero models.
- The larger multi-hundred-edge `Spec.conform` suites (`formal 1`, `formal 2`, `formal 4`, `formal 5`, `formal 6`, `formal 8`, `formal 9`, `formal 10`, and `formal 12`) exceed Blood `0.0.23` VM's fixed 64 MiB cumulative allocation cap (`VM byte cap spent (67108864)`) because `Spec.conform` resets fresh `std.SecureMap` tables on every conformed edge without VM garbage collection. Run the full suite under native `blood test` (`BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/`), which includes all 42 tests.
- Use native execution for `pkg/formal/store_parity_tests.blood`. The disk tests use host filesystem, clock and random services.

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
   - Either a required invariant evaluated false or a critical branch became unreachable (vacuous check). Inspect the named reachability site in `pkg/formal/formal_tests.blood` or `pkg/formal/zero_tests.blood` and restore coverage.
4. **`verify.breaks` failure (`SURVIVED` or `WRONG_FAILURE`).**
   - Identify the surviving mutant or unexpected failure kind. Check the affected invariant or `Sut.observe` projection. In `zero 2`, each `ZeroFault` must trigger `identity_drift` under `zero_history`. The faults lose deleted, evicted, merged or reopened history, seal unseen zero, or alias the external event to native zero. In `zero 4`, a `CorrectionFault` must trigger `pending_zero`, `rejection_total` or `interval_cap` under `zero_correction`. In `zero 6`, a `RepairFault` must trigger `marker_evidence` or `rejection_total` under `zero_repair`.
5. **Permutation invariance failure (`formal 3`).**
   - Two concrete arrival orders of `{ParentA, ChildB, ContraSpanC, RecordLateConflictOnA}` produced non-equal `RunView` or `ResolvedAttribution` outputs in production `bdev.linkage`. Check canonical sorting and read-time derivation in `pkg/linkage/resolve.blood` and `pkg/linkage/digest.blood`.
6. **Disk persistence and codec parity failure (`parity 1` through `parity 9` in `pkg/formal/store_parity_tests.blood`).**
   - On-disk `bdev.store.SqliteStore` or `bdev.store` `SeqRange` compaction diverged from `bdev.store_api.apply_retention_action` or the watermark models in retained units, `live_bytes`, `retained_records`, active tombstones, `db_generation`, `LossLedger`, `ProducerAccounting`, `terminal_watermark_seq`, `sealed_gap_count`, delayed first-delivery drop credits, or deleted-sequence refusal (before or after restart, `expire_tombstones`, `delete_scope`, copy-compaction, >4,096-event sequence range compaction, or bounded `accepted_batches` pruning). Inspect `pkg/store/retention_sync.blood`, `pkg/store/engine.blood`, `pkg/store/delete_export.blood`, `pkg/store/query.blood`, `pkg/store/codec.blood`, `pkg/store/errors.blood`, and `pkg/store/schema.blood`.
7. **Sequence-zero parity failure (`parity 10` through `parity 24`).**
   - Check the initial interval, the first watermark advance and the first retry after reopening. Compare `zero_survivors` with the persisted buckets read by `read_producer_watermark_snapshot`. One accepted record on a terminal retry means data returned. A duplicate conflict may indicate a collision with the external event.
   - Trace the canonical key in `contract_event_dedup_key` and `ingest_one_record_in_tx`. Inspect `compact_terminal_ranges` and `terminal_seq_refusal_reason` if a marker disappeared. Keep the unseen and live controls passing. Treating every zero below a positive watermark as terminal would reject valid data.
   - In `parity 15` through `parity 20`, a rejected zero left beside a stored zero or a failed `correction_bound` points at the admission path in `ingest_one_record_in_tx`. In `parity 21` through `parity 24`, check the repair in `hydrate_store_state`. A marker missing from `parity 24` means the repair acted without explicit evidence.

## Updating the verification and advancing the sync commit

Follow these steps when an intentional change updates covered code in `pkg/linkage/`, `pkg/contract/contract.blood`, `pkg/store_api/`, or `pkg/store/`:

1. Read the diff against the sync commit in the coverage record below.
2. Confirm whether each changed function or type still matches the model transitions, invariants, `Sut.observe` projections, and parity traces in `pkg/formal/`.
3. If new states, retention rules, deletion scopes, or edge cases were added to covered functions, extend the corresponding `pkg/formal/model_*.blood` or `pkg/formal/store_parity_tests.blood` file, add reachability assertions in `pkg/formal/formal_tests.blood` or `pkg/formal/zero_tests.blood`, and add a planted mutant if a new safety invariant was introduced.
4. Run `BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/` and `BLOOD_NO_VERDICT_CACHE=1 ./scripts/ci/check-workspace.sh all`.
5. Only after the models match the covered code and both checks pass uncached, update the **Sync commit** and the SHA in the `git diff` command together.

## Scope, bounds, and assumptions

### Finite state-space bounds

| Model | Finite domain | States | Abstract edges | Production `Spec.conform` |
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
| `ZeroModel` | One producer, native and external zero, singleton or paired removal, up to two fragmentation rounds and at most one reopen per stage | 72 | 260 | No. Selected disk traces in parity 10 through 14 |
| `CorrectionModel` | One producer, one rejected native zero, its correction, external zero, deletion or eviction, an optional deletion at sequence two and up to two terminal retries | 112 | 316 | No. Selected disk traces in parity 15 through 20 |
| `RepairModel` | 16 persisted windows (zero absent, stored, deleted or evicted, with or without a watermark and a rejected zero), up to two opens, external zero and native retries | 128 | 264 | No. One disk trace per initial window in parity 21 through 24 |
| Total | 19 exhaustive models | 3,088 | 9,896 | 16 models, 9,056 edges plus 1,306 codec replays |

### Sequence-zero bounds

`ZeroModel` tracks unseen, live, deleted and evicted native zero. The two terminal states each distinguish removal of zero alone from removal with one. Paired removal is enabled only before the first fragmentation round. Singleton removal can follow either round. Writes and retries can occur in any enabled order. Independent acceptance and removal counters check that neither identity is accepted twice and that removal stays terminal. Each `Fragment` action represents three nonadjacent positive deletions. The model leaves interval arithmetic and persistence to the disk checks.

`zero_trace` runs 22 selected traces in fresh databases. It seeds native sequences 1 through 13, omits batch IDs and expires temporary tombstones before testing durable refusal. The first round deletes runs for sequences 2, 4 and 6. The second deletes 8, 10 and 12. Each round ends with a clean close and reopen.

- `parity 10` checks live and unseen zero at history limits 1 and 2. Unseen zero first arrives after the second reopen. Two further controls delete or evict zero at limit 8, where the watermark stays zero.
- `parity 11` through `parity 14` combine two removal causes, two initial interval shapes, two limits (1 and 2) and two retry schedules. Both schedules retry after reopen. One also retries before close after each round. Singleton cases write external zero before removal. Paired cases first write it after the first reopen and also retry native one.
- At limits 1 and 2 the watermark must advance each round. After each disjoint deletion the sum of evicted, deleted and rejected interval counts must stay within `max_history_seqs_per_producer`. The traces check the exact surviving event IDs and require both `sequence_gaps` and `sealed_gap_count` to stay zero. The marker must stay in its original bucket. Live and unseen zero must have no terminal marker. These checks exercise producer history compaction with `compact_storage: false`.

`correction_trace` runs 14 selected traces. Each seeds sequence one and, except in the four controls of `parity 15`, rejects native zero by reusing another event's ID before submitting it with its own ID. The traces check the pending marker, the bucket that holds zero, `rejected_events`, the retained record count and the interval limit after each step, then expire tombstones, reopen and retry.

`repair_trace` runs one path from each of the 16 `RepairModel` initial windows, opening the store twice. It builds every window through the public store API, then writes a rejected zero back into `rejected_seqs_json` for the six windows where an earlier build would have left one. All other columns come from the current writer. At history limit 3 it keeps a rejected sequence ten in every window and compares ten other columns before and after opening, including `updated_unix_ns`. `has_any_seq` is not compared.

The trace checks repair of rejected zero only. A positive sequence that was rejected and then corrected keeps its rejected marker until compaction passes it. Compaction also discards a pending rejected zero once a watermark exists, and `rejected_events` still counts it.

**Older databases.** If a previous writer already discarded a terminal zero marker, the remaining positive watermark cannot distinguish that loss from a genuinely unseen zero. These tests verify preservation from a known history. They cannot demonstrate recovery of discarded evidence.

### `Spec.conform` shortest-prefix scope note

For each of the 16 models with an adapter, `Spec.conform` replays every reachable abstract edge `(s, a, s')` on production `bdev.linkage` or `bdev.store_api` using one shortest prefix from the initial state to `s` followed by `a`. When multiple distinct concrete arrival histories collapse into the same abstract state `s`, `Spec.conform` does not exhaust every concrete arrival permutation leading into `s` (for example, in a 4-event subset it drives each subset boundary edge rather than all `4!` concrete histories). Concrete arrival-order permutation invariance for linkage is checked separately by the exhaustive `4!` (24-permutation) `RunView.semantic_eq` and `ResolvedAttribution.semantic_eq` test in `pkg/formal/formal_tests.blood` (`formal 3`).

### Assumptions

- Events passed into `bdev.linkage.ingest_event` already have `ValidatedEvent` structure, except `ORD_EVT_E` (self-loop), `CYC_EVT_NO_TRACE` (missing `trace_id`), and `JR_EVT_REPLAY_RUN_INH_BAD` (omitted `run_id` replay), which are included intentionally to check defense-in-depth inside `pkg/linkage/resolve.blood`.
- `bdev.linkage.State.new()` and `bdev.store_api.StoreConfig.for_deterministic_tests()` use deterministic SipHash keys in pure mode; `pkg/formal/store_parity_tests.blood` mints runtime random 128-bit SipHash keys via `bdev.store.random_sip_key_words()`.
- `std.crypto.Sha256` inside `event_content_digest` and `batch_content_digest` is collision-free on distinct payloads.
- Collector timestamps passed to `apply_retention_action` in `TombstoneRetryModel` advance monotonically (`1000 -> 1200 -> 1500`).

### Not covered by this formal check

- Exhaustive replay of the 840 `ZeroModel`, `CorrectionModel` and `RepairModel` edges against SQLite, arbitrary fragmentation histories, databases written by an actual older build, or recovery of lost zero markers.
- OS crash-recovery durability, `fsync` ordering, kernel page caches, copy-on-write filesystems, and SSD wear-leveling block erasure after SQLite `VACUUM` or copy-compaction (disk parity tests check logical SQLite persistence and hydration across clean reopen and compaction swaps, not power-loss or hardware block scrubbing).
- Concurrent multi-process SQLite lock contention and WAL checkpoint throttling (covered by unit tests in `pkg/store/store_tests.blood`).
- Network transport, localhost HTTP proxy, OTLP Protobuf/JSON wire decoding (`pkg/otlp/`), and Node/TypeScript SDK capture.
- Database wire adapters and transaction log parsers.
- Redaction rules (`pkg/redact/`).
- JSON and AJV structural parsing (`pkg/contract/ingest.blood`, `pkg/contract/validators.blood`, `contracts/run-trace-linkage.schema.json`), which are checked by `pkg/contract/contract_tests.blood` and `node scripts/ci/validate-contract.mjs`.
- `query_transaction` durability conflicts (`Committed` vs `RolledBack` inside one transaction group, covered by unit tests in `pkg/linkage/linkage_tests.blood`).

## Coverage record

- **Sync commit:** `91c35c8958bb7f6788443c1a4fecf14f73b3ca00`
- **Blood toolchain:** `0.0.23` (`verify` and `bsqlite` pinned via `package.lock`)
- **Formal verification package:** `pkg/formal/` (`package.blood`, `fixtures.blood`, `model_isolation.blood`, `model_order_eviction.blood`, `model_duplicates.blood`, `model_jobs_replay.blood`, `model_row_proof.blood`, `model_retention.blood`, `model_drop_ledger.blood`, `model_watermark.blood`, `model_zero.blood`, `formal_tests.blood`, `zero_tests.blood`, `store_parity_tests.blood`)

Covered production files and functions:

| File | Covered functions and types |
| --- | --- |
| `pkg/linkage/store.blood` | `State.new`, `State.with_key`, `ingest_event`, `ingest_batch_detailed`, `record_evicted_span`, `record_evicted_run`, `record_carrier_conflict`, `apply_action`, `event_count`, `contains_event`, `conflict_duplicate_count`, `duplicate_conflicts`, `accepted_batch_count`, `conflict_batch_count`, `rejected_batch_count`, `batch_conflicts`, `producer_stream_summary`, `is_span_evicted`, `is_run_evicted` |
| `pkg/linkage/resolve.blood` | `resolve_event`, `resolve_stored_event`, `query_run`, `query_run_scoped`, `query_unresolved_conflicts`, `query_transaction_scoped`, `query_job`, `query_action`, `query_replay_lineage`, `query_row_invariant_proof`, `query_row_invariant_proof_scoped` (and internal helpers `collect_event_carrier_conflicts`, `span_group_conflicts`, `walk_parent_chain`, `analyze_tx_group`, `analyze_links_and_replay`, `validate_replay_isolation`, `resolve_event_at_idx`, `event_matches_fork_strict`, `event_matches_project_strict`, `event_matches_scope_strict`, `build_causal_trees`, `build_invariant_check_summary`) |
| `pkg/linkage/digest.blood` | `event_content_digest`, `batch_content_digest`, `normalize_derived_conflicts`, `sort_and_dedup_derived_claims`, `sort_and_dedup_links`, `sort_and_dedup_strings` |
| `pkg/linkage/types.blood` | `Action`, `ActionResult`, `IngestOutcome`, `BatchIngestStatus`, `BatchIngestOutcome`, `BatchConflictRecord`, `DuplicateConflictRecord`, `ForkFilter`, `ProjectFilter`, `ScopeFilter`, `RowProofStatus`, `InvariantProof`, `InvariantCheckSummary`, `ResolvedAttribution`, `CausalTreeNode`, `RunView`, `JobSummary`, `ActionSummary`, `ReplayLineageSummary`, `TransactionSummary`, `SnapshotDiffSummary`, `ResolvedAttribution.semantic_eq`, `RunView.semantic_eq` |
| `pkg/contract/contract.blood` | `Attribution`, `LinkState`, `EvidenceSource`, `EventKind`, `LinkKind`, `CheckKind`, `CheckOutcome`, `CarrierField`, `CarrierClaim`, `CarrierConflict`, `DerivedConflict`, `DerivedConflictClaim`, `TraceContext`, `CorrelationIds`, `ReplayLink`, `EventLink`, `ValidatedEvent`, `IngestBatch`, `StoredEvent` |
| `pkg/store_api/retention.blood` | `RetentionState.with_config`, `RetentionState.for_deterministic_tests`, `apply_retention_action`, `has_unit`, `get_unit_cloned`, `is_unit_pinned`, `live_bytes`, `retained_records`, `unit_count`, `db_generation`, `refused_resurrections`, `active_tombstone_count`, `total_tombstone_count`, `has_active_tombstone`, `active_tombstones`, `loss_ledger`, `producer_window`, `producer_gaps`, `producer_accounting`, `all_producers_conserved`, `health_snapshot`, `span_target_id`, `seq_target_id`, `RetentionUnit`, `ProducerSeqRef`, `EvictionTombstone`, `TombstoneTargetKind`, `EvictionReason`, `RetryTarget`, `RetentionAction`, `RetentionActionResult`, `ProducerAccounting` |
| `pkg/store_api/telemetry.blood` | `telemetry_record_dedup_key`, `contract_event_dedup_key`, `DedupKey.canonical_key` for native producer sequences and unsequenced external event IDs |
| `pkg/store_api/types.blood` | `StoreConfig`, `LossLedger`, `OfferReconciliation`, `reconcile_offered`, `DeletionScope`, `DeletionRequest`, `DeletionOutcome`, `StoreHealthSnapshot` |
| `pkg/store/retention_sync.blood` | `hydrate_store_state` (including coalesced `SeqRange` interval hydration, monotonic watermark and `sealed_gap_count` hydration, staged Stage 3a/3b multi-unit eviction hydration, and repair of a rejected zero beside explicit evidence), `upsert_retention_unit_row`, `upsert_tombstone_row`, `save_producer_persist_row`, `compute_record_dedup_key`, `compact_producer_history_ranges`, `compact_terminal_ranges` (preserves explicit zero), `compute_producer_window_stats`, `terminal_seq_refusal_reason` (refusing `evicted_ranges`, `deleted_ranges`, and non-live sequences in `[1, terminal_watermark_seq]`), `record_terminal_evicted_seq`, `record_terminal_deleted_seq` (covered via `store_parity_tests.blood`) |
| `pkg/store/delete_export.blood` | `delete_scope`, `delete_scope_rows_in_tx`, compaction swap (`copy_all_live_tables` preserving `terminal_watermark_seq` and `sealed_gap_count`) and reader generation refresh (covered via `store_parity_tests.blood`) |
| `pkg/store/engine.blood` | `SqliteStore.open`, `SqliteStore.close`, `open_snapshot_reader`, `write_batch`, `write_batches_group`, `ingest_one_record_in_tx` (live sequence lookup, external zero handling and clearing a rejected zero on admission), `pin_active_run`, `unpin_active_run`, `pin_replay_original`, `unpin_replay_original`, `enforce_size_cap`, `enforce_age_cap`, `expire_tombstones`, `accepted_batch_count`, `loss_ledger`, `health_snapshot`, bounded `accepted_batches` pruning, primary-sequence (`new_seqs.len() > 0`) first-delivery drop crediting, and retry refusal for retained terminal history (covered via `store_parity_tests.blood`) |
| `pkg/store/query.blood` | `query_records` (surviving run and event identities), `query_run_view` (including `run_evicted`, `ParentEvicted` span resolution, and reconciled `producer_gaps` covered via `store_parity_tests.blood`) |
| `pkg/store/codec.blood` | `derive_retention_unit_id` scope-isolated `(project_id, fork_id, run_id, trace_id)` unit keying, `SeqRange` JSON codecs, `seq_ranges_insert_one`, `seq_ranges_remove_one`, `seq_ranges_union`, `seq_ranges_after`, `count_missing_in_interval`, `compute_gaps_from_seq_ranges`, `seq_ranges_contains`, and `decode_seq_ranges_json` (covered via `store_parity_tests.blood` including `Spec.conform` in `parity 7`) |
| `pkg/store/errors.blood` | `OpenOptions.max_history_seqs_per_producer`, `Error`, `DEFAULT_MAX_ACCEPTED_BATCHES`, `DEFAULT_MAX_HISTORY_SEQS_PER_PRODUCER`, `MAX_DECODED_RANGES_PER_PRODUCER_FIELD`, `random_sip_key_words` (covered via `store_parity_tests.blood`) |
| `pkg/store/schema.blood` | `retention_units`, `retention_pins`, `eviction_tombstones`, `evicted_units_meta`, `accepted_batches`, and `producer_windows` (`terminal_watermark_seq`, `sealed_gap_count`, and coalesced `SeqRange` columns including `evicted_seqs_json`, `deleted_seqs_json` and `rejected_seqs_json`) DDL and initialization (covered via `store_parity_tests.blood`) |
