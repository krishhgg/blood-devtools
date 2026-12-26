---
name: verify-formal-blood-devtools
description: "Formally verify Blood DevTools attribution, all-bucket fork and project isolation, arrival-order invariance, LinkState classification, duplicate and batch retry handling, replay/job lineage, and row-proof contradiction refusal in pkg/linkage/ and pkg/contract/ using Blood's built-in pkg/verify model checker and Spec.conform. Run on every PR or edit touching pkg/linkage/, pkg/contract/contract.blood, or pkg/formal/."
---

# Formal verification for Blood DevTools

This skill checks every reachable state of Blood DevTools attribution and linkage rules within bounded finite domains, then drives the real production functions in `pkg/linkage/` across every reachable edge using `Spec.conform`.

## When to run this skill

Run this check whenever a change touches any file listed in the coverage record below, or whenever the diff against the recorded sync commit includes `pkg/linkage/`, `pkg/contract/contract.blood`, or `pkg/formal/`:

```bash
git diff --name-only 72004b36f85c1df3244982ed49cb96502c72a32c -- pkg/linkage pkg/contract/contract.blood pkg/formal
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
   - Harm prevented: hiding retention eviction as an unexplained missing parent or rendering cyclic/invalid trace trees.
5. **Idempotent duplicate delivery, exact reducer acknowledgements, and mixed/idempotent batch retries.** Retransmitting an identical `(producer_id, producer_seq)` event returns `DuplicateIdempotent` without mutating state, while a conflicting `(producer_id, producer_seq)` duplicate or conflicting unsequenced external OTLP `event_id` returns `DuplicateConflict`, increments both `conflict_duplicate_count` and `duplicate_conflicts`, and never overwrites the original stored event. Retrying an identical `(producer_id, batch_id)` returns `BatchIngestStatus.DuplicateIdempotent` without double-counting `reported_dropped` or `conflict_duplicate_count`, preserves rejected `DuplicateConflict` member outcomes on mixed-batch retries (`[DuplicateConflict, DuplicateIdempotent]`), and rejects conflicting batch reuse (`ConflictBatchReuse`) and mismatched batch event producers (`RejectedProducerMismatch`) without mutating `reported_dropped` or ingesting partial events.
   - Harm prevented: silent event tampering, falsely acknowledging rejected conflicting batch members on retry, or inflated dropped-event counts during producer retries.
6. **Replay isolation, multi-request run-only granularity, and job lineage.** A valid replay runs with fresh explicit `trace_id`, `run_id`, and `replay_id`, resolves as `Root`, `Direct`, and `isolated == true`, appears in `RunView.replays` and `query_replay_lineage`, and never enters the original run's `causal_trees`. When multiple unrelated original requests exist in the same original run, a valid run-only replay keeps `replay_of_run_id` while leaving `replay_of_event_id`, `replay_of_trace_id`, and `replay_of_request_id` unset (`None`) instead of fabricating a cross-request pairing. Non-isolated replays referencing the original work by event only (`replay_of_event_id`), trace only (`replay_of_trace_id`), or run only (`replay_of_run_id`, including omitted explicit `run_id` inheriting the original run from a parent span, and fresh `run_id` reusing an original request's `trace_id` or `request_id`) are rejected as `Attribution.Conflicting` with `isolated == false` and excluded from `causal_trees` and `replays` in both arrival orders. Orphan jobs stay surfaced with `is_orphan == true`, multi-origin jobs retain all `JobOrigin` links across retries, and cross-fork job origins are marked `Conflicting` and excluded from narrowed fork views.
   - Harm prevented: corrupting the original trace tree with replay traffic or dropping unattributed background jobs.
7. **Row-proof contradiction refusal.** `query_row_invariant_proof_scoped` never returns `RowProofStatus.ProvenUnchanged` for a passing `CheckKind.Generic` check, for a `RowUnchanged` check with contradicting `before_digest != after_digest`, for an incomplete observation (`after_observed == false`), for a conflicted check, or alongside a contradicting `RowChanged` or `Regression` check.
   - Harm prevented: falsely certifying that a database row stayed unchanged when check evidence is generic, incomplete, or contradictory.

## Tool choice

This check uses Blood `0.0.23`'s built-in `verify` package (`source: .Blood`, pinned in `package.lock`, `caps: []`) rather than a standalone external model checker:

- `Spec.explore` performs exhaustive breadth-first search and requires `Proof.Proved` (rejecting `.Bounded`, `.Sampled`, and `.Unknown`).
- `Spec.conform` replays every reachable abstract edge directly against production `bdev.linkage` functions (`apply_action`, `resolve_event`, `resolve_stored_event`, `query_run`, `query_run_scoped`, `query_unresolved_conflicts`, `query_job`, `query_action`, `query_replay_lineage`, `query_row_invariant_proof_scoped`, `event_count`, `conflict_duplicate_count`, `duplicate_conflicts`, `accepted_batch_count`, `conflict_batch_count`, `rejected_batch_count`, `batch_conflicts`, `producer_stream_summary`), preventing model-to-code drift.
- `ReachTracker` asserts that every safety property was evaluated and every critical state and transition was reached, blocking vacuous passes.
- `verify.breaks` runs thirteen planted mutants (twelve model mutants plus a conformance SUT-drift mutant) on every test run so weakened invariants fail immediately.
- Contributors need no extra binary beyond the pinned Blood `0.0.23` toolchain already installed for `blood test`.

## How to run

Run the formal verification package uncached against a clean temporary database:

```bash
BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/
```

Expected passing output:

- `7` test roots executed, `7` passed, `0` failed, `0` refused.
- All `10` exhaustive models return `Proof.Proved` for both `Spec.explore` and `Spec.conform` (`1,376` abstract states and `4,217` conformed edges total):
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
- Full-`RunView` and `ResolvedAttribution` semantic equality passes across all `24` (`4!`) arrival permutations of parent, child, contradictory span, and late carrier conflict (`formal 3`).
- All `13` planted mutants in `formal 7` return `BreakVerdict.Caught` via `verify.assert_all_break`.

Before opening or updating a PR, also run the full workspace gate:

```bash
./scripts/ci/check-workspace.sh all
```

## Interpreting failures: real code bug vs modeling error

Read the failing test name and `verify` failure kind first:

1. **`Spec.conform` failure (`ConformDrift`, `ConformRefused`, `ConformAccepted`, or `ConformReset`).**
   - Look at the failing suite name (`bdev_isolation_conform`, `bdev_scope_buckets_conform`, `bdev_order_eviction_conform`, `bdev_cycle_malformed_conform`, `bdev_duplicates_conform`, `bdev_batch_retry_conform`, `bdev_replay_isolation_conform`, `bdev_job_lineage_conform`, `bdev_multi_req_replay_conform`, or `bdev_row_proof_conform`) and the failing action name (`op`).
   - That action is the shortest prefix of `bdev.linkage.Action` calls where production `pkg/linkage/` returned a different attribution, `LinkState`, query bucket, reducer acknowledgement, duplicate/batch counter, stored event, or row-proof verdict than the proved specification.
   - Check the contract in `docs/contracts/run-trace-linkage.md` to decide:
     - **Real code bug:** production `pkg/linkage/` broke a contract invariant. Report the counterexample sequence in plain code terms and fix `pkg/linkage/`. Never weaken `Model.check`, `ReachTracker`, or `Sut.observe` to make the failure disappear.
     - **Intentional behavior change (modeling error):** a deliberate contract change altered expected linkage semantics. Update `docs/contracts/run-trace-linkage.md` and the affected model in `pkg/formal/` in the same PR.
2. **`Spec.explore` failure (`Proof.Violated` with `custom:*` kind).**
   - A safety invariant in `Model.check` broke inside the abstract model itself. Check whether a model edit broke the invariant or whether the invariant caught an inconsistent transition rule.
3. **`ReachTracker` failure (`[always]` or `[sometimes]`).**
   - Either a required invariant evaluated false or a critical branch became unreachable (vacuous check). Inspect the named reachability site in `pkg/formal/formal_tests.blood` and restore coverage.
4. **`verify.breaks` failure (`SURVIVED` or `WRONG_FAILURE`).**
   - One of the thirteen planted mutants stopped triggering its expected invariant or `ConformDrift` failure. Strengthen the invariant or `Sut.observe` until all thirteen mutants fail again.
5. **Permutation invariance failure (`formal 3`).**
   - Two concrete arrival orders of `{ParentA, ChildB, ContraSpanC, RecordLateConflictOnA}` produced non-equal `RunView` or `ResolvedAttribution` outputs in production `bdev.linkage`. Check canonical sorting and read-time derivation in `pkg/linkage/resolve.blood` and `pkg/linkage/digest.blood`.

## Updating the verification and advancing the sync commit

Follow these steps when an intentional change updates covered code in `pkg/linkage/` or `pkg/contract/contract.blood`:

1. Read the diff against the sync commit in the coverage record below.
2. Confirm whether each changed function in `pkg/linkage/` or type in `pkg/contract/contract.blood` still matches the model transitions, invariants, and `Sut.observe` projections in `pkg/formal/`.
3. If new states, link rules, or edge cases were added to covered functions, extend the corresponding `pkg/formal/model_*.blood` file, add reachability assertions in `pkg/formal/formal_tests.blood`, and add a planted mutant if a new safety invariant was introduced.
4. Run `BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/` and `./scripts/ci/check-workspace.sh all`.
5. Only after confirming that `pkg/formal/` accurately describes the code at the new commit and all checks pass uncached, update the **Sync commit** SHA in the coverage record below.

## Scope, bounds, and assumptions

### Finite state-space bounds

| Model | Finite domain | States | Edges | Conformed on `bdev.linkage` |
| --- | --- | ---: | ---: | --- |
| `IsolationModel` | 2 projects (`proj_1`, `proj_2`), 2 forks (`fork-1`, `fork-2`) plus forkless, 2 traces, 2 producers, 7 events at identical timestamp/route/host | 128 | 448 | Yes (`Spec.conform`) |
| `ScopeBucketsModel` | 2 projects, 2 forks, shared producer + project-2 producer, 6 events covering transactions, jobs, snapshot diffs, invariant checks, producer gaps, and duplicate conflicts | 64 | 192 | Yes (`Spec.conform`) |
| `OrderModel` | 1 trace, 2 forks, 2 producers, 5 events (parent, child, contradictory span, evictable child, self-loop), 2 eviction tombstones (span + run), 1 late carrier conflict | 256 | 1,024 | Yes (`Spec.conform`) |
| `CycleModel` | 1 trace, 2 mutually cyclic spans (`S1 <-> S2`), 1 missing-`trace_id` child | 8 | 12 | Yes (`Spec.conform`) |
| `DupModel` | 2 sequenced producers (`prod_1`, `prod_2`), 1 external OTLP unsequenced producer, 7 delivery actions with per-step `IngestOutcome` acknowledgement checks | 377 | 941 | Yes (`Spec.conform`) |
| `BatchModel` | 2 producers (`prod_batch_formal`, `prod_batch_other`), 8 batch actions covering `Accepted`, `DuplicateIdempotent` retry, mixed conflict+fresh batch and lost-acknowledgment retry, `ConflictBatchReuse` (dropped and events), `RejectedProducerMismatch`, and second batch | 287 | 800 | Yes (`Spec.conform`) |
| `ReplayIsoModel` | 1 original request, 1 valid isolated replay, 4 non-isolated replays (event-only, trace-only, run-only with omitted explicit `run_id`, run-only with fresh `run_id` reusing original `trace_id`) | 64 | 192 | Yes (`Spec.conform`) |
| `JobLineageModel` | 1 original request, 1 orphan job, 2 retry attempts of a 2-origin job, 1 cross-fork job | 32 | 80 | Yes (`Spec.conform`) |
| `MultiReqReplayModel` | 2 unrelated original requests (`ev_a` with `trace_b`/`req_b`, `ev_b` with `trace_a`/`req_a`) in `orig_run`, 1 valid run-only replay, 2 non-isolated run-only replays (reusing `trace_a` or `req_b`) | 32 | 80 | Yes (`Spec.conform`) |
| `RowProofModel` | 1 target key, 6 explicit `CheckInvariant` events (`Generic`, partial `RowUnchanged`, digest-mismatch `RowUnchanged`, valid `RowUnchanged`, valid `RowChanged`, `Regression`) + 1 late carrier conflict | 128 | 448 | Yes (`Spec.conform`) |
| Total | 10 exhaustive models (plus 24 concrete arrival permutations and 13 mutation gates) | 1,376 | 4,217 | Yes |

### `Spec.conform` shortest-prefix scope note

`Spec.conform` replays every reachable abstract edge `(s, a, s')` on production `bdev.linkage` using one shortest prefix from the initial state to `s` followed by `a`. When multiple distinct concrete arrival histories collapse into the same abstract state `s`, `Spec.conform` does not exhaust every concrete arrival permutation leading into `s` (for example, in a 4-event subset it drives each subset boundary edge rather than all `4!` concrete histories). Concrete arrival-order permutation invariance is checked separately by the exhaustive `4!` (24-permutation) `RunView.semantic_eq` and `ResolvedAttribution.semantic_eq` test in `pkg/formal/formal_tests.blood` (`formal 3`).

### Assumptions

- Events passed into `bdev.linkage.ingest_event` already have `ValidatedEvent` structure, except `ORD_EVT_E` (self-loop), `CYC_EVT_NO_TRACE` (missing `trace_id`), and `JR_EVT_REPLAY_RUN_INH_BAD` (omitted `run_id` replay), which are included intentionally to check defense-in-depth inside `pkg/linkage/resolve.blood`.
- `bdev.linkage.State.new()` uses the deterministic `default_sip_key()` for `std.SecureMap` in pure mode.
- `std.crypto.Sha256` inside `event_content_digest` and `batch_content_digest` is collision-free on distinct payloads.

### Not covered by this formal check

- Storage persistence, SQLite/Postgres I/O, and retention compaction jobs.
- Network transport, localhost HTTP proxy, and Node/TypeScript SDK capture.
- Database wire adapters and transaction log parsers.
- Redaction rules (`pkg/redact/`).
- JSON and AJV structural parsing (`pkg/contract/ingest.blood`, `pkg/contract/validators.blood`, `contracts/run-trace-linkage.schema.json`), which are checked by `pkg/contract/contract_tests.blood` and `node scripts/ci/validate-contract.mjs`.
- `query_transaction` durability conflicts (`Committed` vs `RolledBack` inside one transaction group, covered by unit tests in `pkg/linkage/linkage_tests.blood`).

## Coverage record

- **Sync commit:** `72004b36f85c1df3244982ed49cb96502c72a32c`
- **Blood toolchain:** `0.0.23` (`verify` pinned via `package.lock`)
- **Formal verification package:** `pkg/formal/` (`fixtures.blood`, `model_isolation.blood`, `model_order_eviction.blood`, `model_duplicates.blood`, `model_jobs_replay.blood`, `model_row_proof.blood`, `formal_tests.blood`)

Covered production files and functions:

| File | Covered functions and types |
| --- | --- |
| `pkg/linkage/store.blood` | `State.new`, `State.with_key`, `ingest_event`, `ingest_batch_detailed`, `record_evicted_span`, `record_evicted_run`, `record_carrier_conflict`, `apply_action`, `event_count`, `contains_event`, `conflict_duplicate_count`, `duplicate_conflicts`, `accepted_batch_count`, `conflict_batch_count`, `rejected_batch_count`, `batch_conflicts`, `producer_stream_summary`, `is_span_evicted`, `is_run_evicted` |
| `pkg/linkage/resolve.blood` | `resolve_event`, `resolve_stored_event`, `query_run`, `query_run_scoped`, `query_unresolved_conflicts`, `query_transaction_scoped`, `query_job`, `query_action`, `query_replay_lineage`, `query_row_invariant_proof`, `query_row_invariant_proof_scoped` (and internal helpers `collect_event_carrier_conflicts`, `span_group_conflicts`, `walk_parent_chain`, `analyze_tx_group`, `analyze_links_and_replay`, `validate_replay_isolation`, `resolve_event_at_idx`, `event_matches_fork_strict`, `event_matches_project_strict`, `event_matches_scope_strict`, `build_causal_trees`, `build_invariant_check_summary`) |
| `pkg/linkage/digest.blood` | `event_content_digest`, `batch_content_digest`, `normalize_derived_conflicts`, `sort_and_dedup_derived_claims`, `sort_and_dedup_links`, `sort_and_dedup_strings` |
| `pkg/linkage/types.blood` | `Action`, `ActionResult`, `IngestOutcome`, `BatchIngestStatus`, `BatchIngestOutcome`, `BatchConflictRecord`, `DuplicateConflictRecord`, `ForkFilter`, `ProjectFilter`, `ScopeFilter`, `RowProofStatus`, `InvariantProof`, `InvariantCheckSummary`, `ResolvedAttribution`, `CausalTreeNode`, `RunView`, `JobSummary`, `ActionSummary`, `ReplayLineageSummary`, `TransactionSummary`, `SnapshotDiffSummary`, `ResolvedAttribution.semantic_eq`, `RunView.semantic_eq` |
| `pkg/contract/contract.blood` | `Attribution`, `LinkState`, `EvidenceSource`, `EventKind`, `LinkKind`, `CheckKind`, `CheckOutcome`, `CarrierField`, `CarrierClaim`, `CarrierConflict`, `DerivedConflict`, `DerivedConflictClaim`, `TraceContext`, `CorrelationIds`, `ReplayLink`, `EventLink`, `ValidatedEvent`, `IngestBatch`, `StoredEvent` |
