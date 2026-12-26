---
name: verify-formal-blood-devtools
description: "Formally verify Blood DevTools attribution, fork and project isolation, arrival-order invariance, LinkState classification, duplicate handling, and replay/job lineage in pkg/linkage/ and pkg/contract/ using Blood's built-in pkg/verify model checker and Spec.conform. Run on every PR or edit touching pkg/linkage/, pkg/contract/contract.blood, or pkg/formal/."
---

# Formal verification for Blood DevTools

This skill checks every arrival order of Blood DevTools attribution and linkage rules within a bounded finite domain, then drives the real production functions in `pkg/linkage/` across every reachable edge using `Spec.conform`.

## When to run this skill

Run this check whenever a change touches any file listed in the coverage record below, or whenever the diff since the recorded sync commit includes `pkg/linkage/`, `pkg/contract/contract.blood`, or `pkg/formal/`:

```bash
git diff --name-only fd5d41e8ad869cc5ba6f2b331a7c2f4e3cb0f507 -- pkg/linkage pkg/contract/contract.blood pkg/formal
```

If that command outputs any path, run the formal verification command before opening or updating a PR.

## Verified properties and user harms prevented

1. **Zero heuristic joins.** Two concurrent requests at the exact same nanosecond, HTTP route, and localhost port never merge into one causal tree, and an unlinked database change at the same timestamp stays `ObservedDuringRun` with `writer_known == false`.
   - Harm prevented: blaming the wrong user request for a database write during concurrent local traffic.
2. **Strict fork and project isolation.** A child span from another fork or another project never links to a parent span, `OnlyFork` queries never return events from another fork or forkless events (including a forkless child of a forked parent), and `ForklessOnly` queries never return forked events.
   - Harm prevented: leaking database or request activity across isolated forks or separate repositories.
3. **Arrival-order invariance and conservative conflict reclassification.** Out-of-order parent-after-child delivery transitions `LinkState` from `ParentMissing` to `Resolved` without changing `Attribution.Propagated`, and contradictory evidence (a conflicting duplicate span or a late `record_carrier_conflict`) arriving after an apparent successful join reclassifies the affected events to `Attribution.Conflicting` and `LinkState.InvalidParent` identically in every arrival order.
   - Harm prevented: silently showing stale, contradictory attribution depending on network or worker flush order.
4. **Exact `LinkState` separation.** Every event resolves to the exact ground-truth variant among `Root`, `Resolved`, `ParentMissing`, `ParentEvicted`, and `InvalidParent`; evicted span or run tombstones produce `ParentEvicted` and never collapse into `ParentMissing`, while self-loops, 2-span cycles, missing-trace parents, and cross-fork or cross-project parents produce `InvalidParent`.
   - Harm prevented: hiding retention eviction as an unexplained missing parent or rendering cyclic/invalid trace trees.
5. **Idempotent duplicate delivery and conflicting duplicate protection.** Retransmitting an identical `(producer_id, producer_seq)` event is a no-op, while a conflicting `(producer_id, producer_seq)` duplicate (different `event_id` or tampered payload digest) or conflicting unsequenced external OTLP `event_id` is rejected, counted in both `conflict_duplicate_count` and `duplicate_conflicts`, and never overwrites the original stored event.
   - Harm prevented: silent event tampering or double-counting during producer retries.
6. **Replay isolation and job lineage preservation.** A valid replay runs with a fresh `trace_id` and `run_id`, resolves as `Root` and `Direct`, appears in `RunView.replays` and `query_replay_lineage`, and never enters the original run's `causal_trees`; a replay attempting to attach as a child span of the original trace is rejected as `Conflicting` and `InvalidParent`. Orphan jobs stay surfaced with `is_orphan == true`, multi-origin jobs preserve all `JobOrigin` links across retries, and cross-fork job origins are marked `Conflicting`.
   - Harm prevented: corrupting the original trace tree with replay traffic or dropping unattributed background jobs.

## Tool choice

This check uses Blood `0.0.23`'s built-in `verify` package (`source: .Blood`, pinned in `package.lock`, `caps: []`) rather than a standalone external model checker:

- `Spec.explore` performs exhaustive breadth-first search and requires `Proof.Proved` (rejecting `.Bounded`, `.Sampled`, and `.Unknown`).
- `Spec.conform` replays every reachable edge directly against production `bdev.linkage` functions (`apply_action`, `resolve_event`, `resolve_stored_event`, `query_run`, `query_job`, `query_action`, `query_replay_lineage`, `event_count`, `conflict_duplicate_count`, `duplicate_conflicts`), preventing model-to-code drift.
- `ReachTracker` asserts that every safety property was evaluated and every critical state and transition was reached, blocking vacuous passes.
- `verify.breaks` runs seven planted mutants (six model mutants plus a conformance SUT-drift mutant) on every test run so weakened invariants fail immediately.
- Contributors need no extra binary beyond the pinned Blood `0.0.23` toolchain already installed for `blood test`.

## How to run

Run the formal verification package uncached against a clean temporary database:

```bash
BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/
```

Expected passing output:

- `6` test roots executed, `6` passed, `0` failed, `0` refused.
- All five exhaustive models return `Proof.Proved` for both `Spec.explore` and `Spec.conform`:
  - `IsolationModel` (`pkg/formal/model_isolation.blood`): 128 states, 448 edges.
  - `OrderModel` (`pkg/formal/model_order_eviction.blood`): 256 states, 1,024 edges.
  - `CycleModel` (`pkg/formal/model_order_eviction.blood`): 8 states, 12 edges.
  - `DupModel` (`pkg/formal/model_duplicates.blood`): 210 states, 563 edges.
  - `JobReplayModel` (`pkg/formal/model_jobs_replay.blood`): 128 states, 448 edges.
- Full-`RunView` semantic equality passes across all `24` (`4!`) arrival permutations of parent, child, contradictory span, and late carrier conflict.
- All `7` planted mutants in `formal 6` return `BreakVerdict.Caught` via `verify.assert_all_break`.

Before opening or updating a PR, also run the full workspace gate:

```bash
./scripts/ci/check-workspace.sh all
```

## Interpreting failures: real code bug vs modeling error

Read the failing test name and `verify` failure kind first:

1. **`Spec.conform` failure (`ConformDrift`, `ConformRefused`, `ConformAccepted`, or `ConformReset`).**
   - Look at the failing suite name (`bdev_isolation_conform`, `bdev_order_eviction_conform`, `bdev_cycle_malformed_conform`, `bdev_duplicates_conform`, or `bdev_jobs_replay_conform`) and the failing action name (`op`).
   - That action is the shortest prefix of `bdev.linkage.Action` calls where production `pkg/linkage/` returned a different attribution, `LinkState`, query bucket, duplicate counter, or stored event than the proved specification.
   - Check the contract in `docs/contracts/run-trace-linkage.md` to decide:
     - **Real code bug:** production `pkg/linkage/` broke a contract invariant. Report the counterexample sequence in plain code terms and fix `pkg/linkage/`. Never weaken `Model.check`, `ReachTracker`, or `Sut.observe` to make the failure disappear.
     - **Intentional behavior change (modeling error):** a deliberate contract change altered expected linkage semantics. Update `docs/contracts/run-trace-linkage.md` and the affected model in `pkg/formal/` in the same PR.
2. **`Spec.explore` failure (`Proof.Violated` with `custom:*` kind).**
   - A safety invariant in `Model.check` broke inside the abstract model itself. Check whether a model edit broke the invariant or whether the invariant caught an inconsistent transition rule.
3. **`ReachTracker` failure (`[always]` or `[sometimes]`).**
   - Either a required invariant evaluated false or a critical branch became unreachable (vacuous check). Inspect the named reachability site in `pkg/formal/formal_tests.blood` and restore coverage.
4. **`verify.breaks` failure (`SURVIVED` or `WRONG_FAILURE`).**
   - One of the seven planted mutants stopped triggering its expected invariant or `ConformDrift` failure. Strengthen the invariant or `Sut.observe` until all seven mutants fail again.
5. **Permutation invariance failure (`formal 3`).**
   - Two arrival orders of `{ParentA, ChildB, ContraSpanC, RecordLateConflictOnA}` produced non-equal `RunView` or `ResolvedAttribution` outputs in production `bdev.linkage`. Check canonical sorting and read-time derivation in `pkg/linkage/resolve.blood` and `pkg/linkage/digest.blood`.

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
| `OrderModel` | 1 trace, 2 forks, 2 producers, 5 events (parent, child, contradictory span, evictable child, self-loop), 2 eviction tombstones (span + run), 1 late carrier conflict | 256 | 1,024 | Yes (`Spec.conform`) |
| `CycleModel` | 1 trace, 2 mutually cyclic spans (`S1 <-> S2`), 1 missing-`trace_id` child | 8 | 12 | Yes (`Spec.conform`) |
| `DupModel` | 2 sequenced producers (`prod_1`, `prod_2`), 1 external OTLP unsequenced producer, 7 delivery actions (original, identical redelivery, rogue-id conflict, tampered-payload conflict, second producer, OTLP original + tampered) | 210 | 563 | Yes (`Spec.conform`) |
| `JobReplayModel` | 1 original request, 1 valid replay, 1 child-span replay attempt, 1 orphan job, 2 retry attempts of a 2-origin job, 1 cross-fork job | 128 | 448 | Yes (`Spec.conform`) |
| Total | 5 models (plus 24 full-`RunView` arrival permutations and 7 mutation gates) | 730 | 2,495 | Yes |

### Assumptions

- Events passed into `bdev.linkage.ingest_event` already have `ValidatedEvent` structure, except `ORD_EVT_E` (self-loop) and `CYC_EVT_NO_TRACE` (missing `trace_id`), which are included intentionally to check defense-in-depth inside `pkg/linkage/resolve.blood`.
- `bdev.linkage.State.new()` uses the deterministic `default_sip_key()` for `std.SecureMap` in pure mode.
- `std.crypto.Sha256` inside `event_content_digest` is collision-free on distinct event payloads.

### Not covered by this formal check

- Storage persistence, SQLite/Postgres I/O, and retention compaction jobs.
- Network transport, localhost HTTP proxy, and Node/TypeScript SDK capture.
- Database wire adapters and transaction log parsers.
- Redaction rules (`pkg/redact/`).
- JSON and AJV structural parsing (`pkg/contract/ingest.blood`, `pkg/contract/validators.blood`, `contracts/run-trace-linkage.schema.json`), which are checked by `pkg/contract/contract_tests.blood` and `node scripts/ci/validate-contract.mjs`.
- `query_transaction` durability conflicts (beyond verifying that unlinked `TxJournal` changes stay `ObservedDuringRun`) and `query_row_invariant_proof` (covered by unit tests in `pkg/linkage/linkage_tests.blood`).

## Coverage record

- **Sync commit:** `fd5d41e8ad869cc5ba6f2b331a7c2f4e3cb0f507`
- **Blood toolchain:** `0.0.23` (`verify` pinned via `package.lock`)
- **Formal verification package:** `pkg/formal/` (`fixtures.blood`, `model_isolation.blood`, `model_order_eviction.blood`, `model_duplicates.blood`, `model_jobs_replay.blood`, `formal_tests.blood`)

Covered production files and functions:

| File | Covered functions and types |
| --- | --- |
| `pkg/linkage/store.blood` | `State.new`, `State.with_key`, `ingest_event`, `record_evicted_span`, `record_evicted_run`, `record_carrier_conflict`, `apply_action`, `event_count`, `contains_event`, `conflict_duplicate_count`, `duplicate_conflicts`, `is_span_evicted`, `is_run_evicted` |
| `pkg/linkage/resolve.blood` | `resolve_event`, `resolve_stored_event`, `query_run`, `query_job`, `query_action`, `query_replay_lineage` (and internal helpers `collect_event_carrier_conflicts`, `span_group_conflicts`, `walk_parent_chain`, `analyze_tx_group`, `analyze_links_and_replay`, `resolve_event_at_idx`, `event_matches_fork_strict`, `conflicting_event_touches_fork`, `build_causal_trees`) |
| `pkg/linkage/digest.blood` | `event_content_digest`, `normalize_conflicts`, `sort_and_dedup_claims`, `sort_and_dedup_links`, `sort_and_dedup_strings` |
| `pkg/linkage/types.blood` | `Action`, `ActionResult`, `IngestOutcome`, `ForkFilter`, `ResolvedAttribution`, `CausalTreeNode`, `RunView`, `JobSummary`, `ActionSummary`, `ReplayLineageSummary`, `ResolvedAttribution.semantic_eq`, `RunView.semantic_eq` |
| `pkg/contract/contract.blood` | `Attribution`, `LinkState`, `EvidenceSource`, `EventKind`, `LinkKind`, `CarrierField`, `CarrierClaim`, `CarrierConflict`, `TraceContext`, `CorrelationIds`, `ReplayLink`, `EventLink`, `ValidatedEvent`, `StoredEvent` |
