import assert from "node:assert/strict";
import fs from "node:fs";

// Derive associations from the submitted events, independently of response order.
// Only the HTTP anchor and journal entries carry a transaction ID.
export function pinnedRunSpec({ runId, projectId, forkId, events }) {
  const traceByEvent = new Map();
  const txById = new Map();
  for (const ev of events) {
    assert.ok(ev.trace_id && !traceByEvent.has(ev.event_id), "invalid pinned event identity");
    traceByEvent.set(ev.event_id, ev.trace_id);
    if (!ev.tx_id) continue;
    const tx = txById.get(ev.tx_id) ?? {
      connection: ev.connection_id, trace: ev.trace_id, members: [],
    };
    assert.equal(ev.connection_id, tx.connection);
    assert.equal(ev.trace_id, tx.trace);
    if (ev.kind === "http.request") {
      assert.equal(tx.anchor, undefined, "multiple transaction anchors");
      tx.anchor = ev.event_id;
      tx.request = ev.request_id;
    } else {
      assert.equal(ev.kind, "db.query");
      assert.equal(ev.durability, "committed", "expected committed fixture write");
    }
    tx.members.push(ev.event_id);
    txById.set(ev.tx_id, tx);
  }
  const requestByTrace = new Map();
  for (const tx of txById.values()) {
    assert.ok(tx.connection && tx.anchor && tx.request && tx.members.length > 1, "incomplete fixture transaction");
    assert.ok(!requestByTrace.has(tx.trace), "multiple request anchors on a pinned trace");
    requestByTrace.set(tx.trace, tx.request);
    tx.members.sort();
  }
  const traces = new Set(traceByEvent.values());
  assert.equal(traceByEvent.size, 100);
  assert.equal(traces.size, 10);
  assert.equal(txById.size, 10);
  return {
    runId, projectId, forkId, events, traceByEvent, requestByTrace, txById,
    expectedEventIdsSorted: [...traceByEvent.keys()].sort(),
    expectedTraceIdsSorted: [...traces].sort(),
    expectedTxIdsSorted: [...txById.keys()].sort(),
  };
}

export function assertExactRunView(view, expectedSpec) {
  assert.equal(view.ok, true, `run_view ok must be true for ${expectedSpec.runId}`);
  assert.equal(view.run_id, expectedSpec.runId, "run_id mismatch");
  assert.equal(view.run_evicted, false, "target run must not be evicted");
  assert.equal(view.truncated_by_slice_limit, false, "target run must not be truncated");
  assert.equal(
    view.attributed_events.length,
    expectedSpec.expectedEventIdsSorted.length,
    `attributed_events count mismatch for ${expectedSpec.runId}`,
  );
  assert.equal(view.loaded_record_count, 100);
  for (const bucket of [
    "observed_during_run", "conflicting_events", "duplicate_conflicts", "producer_gaps",
    "missing_parents", "evicted_parents", "jobs", "actions", "replays", "snapshot_diffs",
    "invariant_checks", "generic_records",
  ]) {
    assert.deepEqual(view[bucket], [], `unexpected ${bucket} in ${expectedSpec.runId}`);
  }
  assert.equal(view.generic_record_count, 0);
  assert.equal(view.generic_records_truncated, false);

  const actualEventIds = [];
  const actualTraceIds = new Set();
  for (const ev of view.attributed_events) {
    actualEventIds.push(ev.event_id);
    assert.equal(ev.effective_run_id, expectedSpec.runId, `wrong effective_run_id on ${ev.event_id}`);
    assert.equal(ev.effective_project_id, expectedSpec.projectId, `wrong effective_project_id on ${ev.event_id}`);
    assert.equal(ev.effective_fork_id, expectedSpec.forkId, `wrong effective_fork_id on ${ev.event_id}`);
    assert.ok(ev.effective_trace_id, `missing effective_trace_id on ${ev.event_id}`);
    assert.equal(ev.effective_trace_id, expectedSpec.traceByEvent.get(ev.event_id), `wrong trace on ${ev.event_id}`);
    assert.equal(ev.effective_request_id, expectedSpec.requestByTrace.get(ev.effective_trace_id), `wrong request on ${ev.event_id}`);
    assert.deepEqual(ev.attribution_conflicts, []);
    actualTraceIds.add(ev.effective_trace_id);
  }
  actualEventIds.sort();
  assert.deepEqual(actualEventIds, expectedSpec.expectedEventIdsSorted, "exact 100 event_ids mismatch");

  const actualTraceSorted = Array.from(actualTraceIds).sort();
  assert.deepEqual(actualTraceSorted, expectedSpec.expectedTraceIdsSorted, "exact 10 trace_ids mismatch");

  assert.equal(
    view.transactions.length,
    expectedSpec.expectedTxIdsSorted.length,
    `expected ${expectedSpec.expectedTxIdsSorted.length} transactions, got ${view.transactions.length}`,
  );
  const actualTxIds = [];
  for (const tx of view.transactions) {
    assert.equal(tx.writer_known, true, `tx ${tx.tx_id} must have writer_known=true`);
    assert.equal(tx.has_conflict, false, `tx ${tx.tx_id} must have has_conflict=false`);
    assert.equal(tx.attributed_run_id, expectedSpec.runId, `tx ${tx.tx_id} wrong attributed_run_id`);
    const expected = expectedSpec.txById.get(tx.tx_id);
    assert.ok(expected, `unexpected transaction ${tx.tx_id}`);
    assert.equal(tx.durability, "committed", `wrong durability on ${tx.tx_id}`);
    assert.equal(tx.connection_id, expected.connection);
    assert.equal(tx.anchor_event_id, expected.anchor);
    assert.equal(tx.attributed_trace_id, expected.trace);
    assert.equal(tx.attributed_request_id, expected.request);
    assert.deepEqual([...tx.event_ids].sort(), expected.members, `wrong members of ${tx.tx_id}`);
    actualTxIds.push(tx.tx_id);
  }
  actualTxIds.sort();
  assert.deepEqual(actualTxIds, expectedSpec.expectedTxIdsSorted, "exact 10 tx_ids mismatch");
  assertSliceRows(view.sql_rows_fetched);
}

// sql_rows_fetched counts record rows stepped by the indexed slice queries,
// including rows returned again by a later lookup, plus late-conflict,
// snapshot-writer, duplicate-conflict and generic-record rows. The pinned run
// has none of the latter and gives 240: 100 by run, 100 by trace and 40 by
// transaction. Table-flag probes, tombstones, producer windows, metadata, the
// ledger and visited index entries are not counted.
export function assertSliceRows(rows) {
  assert.ok(
    Number.isSafeInteger(rows) && rows >= 100 && rows <= 300,
    `sql_rows_fetched must be an integer from 100 to 300, got ${JSON.stringify(rows)}`,
  );
}

// Backpressure only counts if the collector still admits work. Every HTTP 200
// must accept its whole batch and every other response must be a retryable 503.
export function assertSaturation({ acceptedPerOk, batchEvents, busy, busyWithRetry, unexpected, retained, gaps }) {
  assert.equal(unexpected, 0, `saturation gate saw ${unexpected} non-200/503 responses`);
  assert.ok(acceptedPerOk.length > 0, "saturation gate admitted no batches");
  for (const accepted of acceptedPerOk) {
    assert.equal(accepted, batchEvents, "HTTP 200 must accept the full batch");
  }
  assert.ok(busy > 0, "saturation gate expected at least one HTTP 503 under 16x concurrent tiny-queue flood");
  assert.equal(busyWithRetry, busy, "every HTTP 503 must include a numeric Retry-After >= 1 header");
  assert.equal(retained, acceptedPerOk.length * batchEvents, "retained_records must equal exact 200-accepted events");
  assert.equal(gaps, "0", "saturated rejections must leave 0 sequence gaps");
}

// Check the file that recovery will actually open. Only read the WAL header
// and final frame header, leaving page validation and replay to the engine.
export function verifyCrashWal(file, frames, exit) {
  assert.equal(exit.signal, "SIGKILL", "crash test requires confirmed SIGKILL");
  assert.equal(exit.code, null);
  assert.ok(Number.isSafeInteger(frames) && frames > 0, "expected WAL frames before killing collector");
  const fd = fs.openSync(file, "r");
  try {
    const bytes = fs.fstatSync(fd).size;
    const header = Buffer.alloc(32);
    assert.equal(fs.readSync(fd, header, 0, 32, 0), 32, "missing WAL header after crash");
    assert.ok([0x377f0682, 0x377f0683].includes(header.readUInt32BE(0)), "invalid WAL magic");
    assert.equal(header.readUInt32BE(4), 3007000, "unexpected WAL format");
    const pageSize = header.readUInt32BE(8);
    assert.ok(pageSize >= 512 && pageSize <= 65536 && (pageSize & (pageSize - 1)) === 0, "invalid WAL page size");
    const stride = 24 + pageSize;
    assert.equal(bytes, 32 + frames * stride, "incomplete or missing WAL frames after crash");
    const last = Buffer.alloc(24);
    assert.equal(fs.readSync(fd, last, 0, 24, bytes - stride), 24);
    assert.ok(last.readUInt32BE(0) > 0 && last.readUInt32BE(4) > 0, "expected a WAL commit frame");
    assert.deepEqual(last.subarray(8, 16), header.subarray(16, 24), "stale WAL frame salts");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

export function assertLiveBudget(liveBytes, maxLiveBytes) {
  assert.ok(Number.isSafeInteger(liveBytes) && liveBytes >= 0, "invalid live_bytes");
  assert.ok(liveBytes <= maxLiveBytes, `retention exceeded cap: ${liveBytes} > ${maxLiveBytes}`);
}
