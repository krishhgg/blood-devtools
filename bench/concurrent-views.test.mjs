import assert from "node:assert/strict";
import test from "node:test";
import { assertDisposableView, assertWriterView, verifyFragmentedRuns } from "./concurrent-views.mjs";

const runId = "fixture";
function view(observed, attributed) {
  return {
    ok: true, run_id: runId, run_evicted: false, truncated_by_slice_limit: false,
    loaded_record_count: observed.length + attributed.length,
    observed_during_run: observed, attributed_events: attributed,
    conflicting_events: [], transactions: [], missing_parents: [], evicted_parents: [],
  };
}

const empty = view([], []);
const ids = Array.from({ length: 25 }, (_, i) => `event_${i}`);
const observations = ids.map((event_id) => ({
  event_id, attribution: "observed_during_run", effective_run_id: runId,
  effective_project_id: null, effective_fork_id: null, effective_trace_id: null,
}));

test("a disposable run is complete before delete and empty after ACK", () => {
  const full = view(observations, []);
  assertDisposableView(full, runId, ids, false, false);
  assertDisposableView(empty, runId, ids, true, true);
  assert.throws(() => assertDisposableView(empty, runId, ids, false, false), /missing events/);
  assert.throws(() => assertDisposableView(full, runId, ids, true, true), /stale read/);
  assert.throws(() => assertDisposableView(empty, "other", ids, true, true), /wrong concurrent run/);
});

test("overlapping deletion allows either complete snapshot and rejects partial or substituted observations", () => {
  const check = (events) => assertDisposableView(view(events, []), runId, ids, false, true);
  check([]);
  check(observations);
  assert.throws(() => check(observations.slice(1)), assert.AssertionError);
  assert.throws(() => check([observations[1], ...observations.slice(1)]), /wrong events/);
  assert.throws(() => check([{ ...observations[0], effective_run_id: "other" }, ...observations.slice(1)]), /cross-run/);
});

test("an active run permits pre-ACK reads but never partial batches, missing ACKed events or wrong traces", () => {
  const issued = Array.from({ length: 50 }, (_, i) => ({ event_id: `http_${i}`, trace_id: "trace" }));
  const events = issued.map(({ event_id, trace_id }) => ({
    event_id, effective_project_id: "proj_conc", effective_run_id: runId,
    effective_trace_id: trace_id, effective_fork_id: null,
  }));
  assertWriterView(empty, runId, issued, 0);
  assertWriterView(view([], events), runId, issued, 0);
  assertWriterView(view([], events), runId, issued, 50);
  assert.throws(() => assertWriterView(empty, runId, issued, 50), /invalid snapshot size/);
  assert.throws(() => assertWriterView(view([], events.slice(1)), runId, issued, 0), /partial/);
  events[0].effective_trace_id = "other";
  assert.throws(() => assertWriterView(view([], events), runId, issued, 50), assert.AssertionError);
});

test("fragmentation requires every even run absent and exact odd survivors", async () => {
  const snapshots = (deleted) => async (runId) => {
    const i = Number(runId.slice("run_fg_".length));
    const records = deleted.includes(i) ? [] : [1, 2].map((k) => ({
      ...observations[0], event_id: `ev_fg_${2 * i + k}`, effective_run_id: runId,
    }));
    return { ...view(records, []), run_id: runId };
  };
  assert.equal(await verifyFragmentedRuns(4, snapshots([0, 2])), 2);
  await assert.rejects(verifyFragmentedRuns(4, snapshots([0, 1])), /missing events/);
  await assert.rejects(verifyFragmentedRuns(4, snapshots([2])), /stale read/);
  await assert.rejects(verifyFragmentedRuns(4, async (id) => {
    const result = await snapshots([0, 2])(id);
    if (id === "run_fg_3") result.observed_during_run[0].event_id = "ev_fg_3";
    return result;
  }), /wrong events/);
});
