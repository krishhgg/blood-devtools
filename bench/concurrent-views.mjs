import assert from "node:assert/strict";

// A disposable run has two legal snapshots. A read overlapping the delete
// can see either, but a partial batch is never valid.
export function assertDisposableView(view, runId, eventIds, deletedAtDispatch, deleteStarted) {
  // These untraced HTTP events are observations, never causal attributions.
  const empty = view.observed_during_run.length === 0;
  if (deletedAtDispatch) assert.ok(empty, `stale read after deleting ${runId}`);
  if (!deleteStarted) assert.ok(!empty, `missing events before deleting ${runId}`);
  assert.deepEqual(view.attributed_events, []);
  assertHttpView(view, runId, view.observed_during_run, empty ? [] : eventIds, null);
  for (const ev of view.observed_during_run) {
    assert.equal(ev.effective_trace_id, null);
    assert.equal(ev.attribution, "observed_during_run");
  }
}

// This writer sends sequential, atomic batches. A read may see a commit
// before its ACK arrives, but must include everything ACKed at dispatch.
export function assertWriterView(view, runId, issued, ackedAtDispatch) {
  const count = view.attributed_events.length;
  assert.ok(count >= ackedAtDispatch && count <= issued.length, `invalid snapshot size for ${runId}`);
  assert.equal(count % 50, 0, "partial HTTP writer batch");
  const expected = new Map(issued.slice(0, count).map((ev) => [ev.event_id, ev.trace_id]));
  assert.deepEqual(view.observed_during_run, []);
  assertHttpView(view, runId, view.attributed_events, [...expected.keys()], "proj_conc");
  for (const ev of view.attributed_events) assert.equal(ev.effective_trace_id, expected.get(ev.event_id));
}

function assertHttpView(view, runId, events, eventIds, projectId) {
  assert.equal(view.ok, true);
  assert.equal(view.run_id, runId, "wrong concurrent run");
  assert.equal(view.run_evicted, false);
  assert.equal(view.truncated_by_slice_limit, false);
  assert.equal(view.loaded_record_count, eventIds.length);
  for (const key of ["conflicting_events", "transactions", "missing_parents", "evicted_parents"]) {
    assert.deepEqual(view[key], [], `unexpected ${key} for ${runId}`);
  }
  assert.deepEqual(events.map((ev) => ev.event_id).sort(), [...eventIds].sort(), `wrong events for ${runId}`);
  for (const ev of events) {
    assert.equal(ev.effective_run_id, runId, "cross-run leak under concurrent load");
    assert.equal(ev.effective_project_id, projectId);
    assert.equal(ev.effective_fork_id, null);
  }
}

// Check the alternating history after the timed writes, independently of
// the delete targets and ACK totals. Each run originally held two events.
export async function verifyFragmentedRuns(runCount, readView) {
  let deleted = 0;
  for (let i = 0; i < runCount; i += 1) {
    const runId = `run_fg_${i}`;
    const ids = [`ev_fg_${2 * i + 1}`, `ev_fg_${2 * i + 2}`];
    const removed = i % 2 === 0;
    assertDisposableView(await readView(runId), runId, ids, removed, removed);
    if (removed) deleted += 1;
  }
  return deleted;
}
