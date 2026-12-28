import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { assertExactRunView, assertLiveBudget, assertSaturation, pinnedRunSpec, verifyCrashWal } from "./gate-checks.mjs";

function fixture() {
  const spec = { runId: "run", projectId: "project", forkId: "fork", events: [] };
  const view = {
    ok: true, run_id: "run", run_evicted: false, truncated_by_slice_limit: false,
    loaded_record_count: 100, sql_rows_fetched: 200, attributed_events: [], transactions: [],
    conflicting_events: [], observed_during_run: [], missing_parents: [], evicted_parents: [],
    duplicate_conflicts: [], producer_gaps: [], jobs: [], actions: [], replays: [],
    snapshot_diffs: [], invariant_checks: [], generic_records: [], generic_record_count: 0,
    generic_records_truncated: false,
  };
  for (let i = 0; i < 10; i++) {
    const trace = `trace${i}`;
    const tx = {
      tx_id: `tx${i}`, connection_id: `conn${i}`, anchor_event_id: `root${i}`,
      event_ids: [`root${i}`, `write${i}`], attributed_run_id: "run",
      attributed_trace_id: trace, attributed_request_id: `req${i}`,
      durability: "committed", writer_known: true, has_conflict: false,
    };
    view.transactions.push(tx);
    const group = { trace_id: trace, connection_id: tx.connection_id, tx_id: tx.tx_id };
    spec.events.push({ ...group, event_id: `root${i}`, kind: "http.request", request_id: `req${i}` });
    spec.events.push({ ...group, event_id: `write${i}`, kind: "db.query", durability: "committed" });
    for (let j = 0; j < 8; j++) spec.events.push({ trace_id: trace, event_id: `child${i}_${j}` });
  }
  view.attributed_events = spec.events.map((ev) => ({
    event_id: ev.event_id, effective_trace_id: ev.trace_id, effective_project_id: "project",
    effective_request_id: ev.trace_id.replace("trace", "req"),
    effective_fork_id: "fork", effective_run_id: "run", attribution_conflicts: [],
  }));
  return { spec: pinnedRunSpec(spec), view };
}

test("exact run accepts reordered results and transaction members", () => {
  const { spec, view } = fixture();
  view.transactions.reverse();
  view.transactions[0].event_ids.reverse();
  view.attributed_events.reverse();
  assertExactRunView(view, spec);
});

for (const [name, change] of Object.entries({
  "trace permutation": (v) => {
    const [a, b] = [v.attributed_events[0], v.attributed_events[10]];
    [a.effective_trace_id, b.effective_trace_id] = [b.effective_trace_id, a.effective_trace_id];
  },
  "swapped effective requests": (v) => {
    const [a, b] = [v.attributed_events[1], v.attributed_events[11]];
    [a.effective_request_id, b.effective_request_id] = [b.effective_request_id, a.effective_request_id];
  },
  "missing child request": (v) => { v.attributed_events[2].effective_request_id = null; },
  "swapped writes": (v) => {
    const [a, b] = v.transactions;
    [a.event_ids[1], b.event_ids[1]] = [b.event_ids[1], a.event_ids[1]];
  },
  "rollback": (v) => { v.transactions[0].durability = "rolled_back"; },
  "unexpected observation": (v) => v.observed_during_run.push(v.attributed_events[0]),
  "duplicate conflict": (v) => v.duplicate_conflicts.push({}),
  "wrong connection": (v) => { v.transactions[0].connection_id = "conn1"; },
  "wrong anchor": (v) => { v.transactions[0].anchor_event_id = "write0"; },
  "wrong transaction trace": (v) => { v.transactions[0].attributed_trace_id = "trace1"; },
  "wrong request": (v) => { v.transactions[0].attributed_request_id = "req1"; },
})) {
  test(`exact run rejects ${name}`, () => {
    const { spec, view } = fixture();
    change(view);
    assert.throws(() => assertExactRunView(view, spec), assert.AssertionError);
  });
}

test("slice row count must be an integer between the loaded records and the budget", () => {
  const { spec, view } = fixture();
  for (const rows of [100, 240, 300]) assertExactRunView({ ...view, sql_rows_fetched: rows }, spec);
  for (const rows of [undefined, null, "240", "", true, [240], -1, 0, 99, 240.5, NaN, Infinity, 301]) {
    assert.throws(() => assertExactRunView({ ...view, sql_rows_fetched: rows }, spec), /sql_rows_fetched/);
  }
});

test("saturation requires full admission as well as retryable refusals", () => {
  const good = {
    acceptedPerOk: [100, 100], batchEvents: 100, busy: 158, busyWithRetry: 158,
    unexpected: 0, retained: 200, gaps: "0",
  };
  assertSaturation(good);
  assertSaturation({ ...good, acceptedPerOk: [100], busy: 159, busyWithRetry: 159, retained: 100 });
  for (const [change, message] of [
    [{ acceptedPerOk: [], busy: 160, busyWithRetry: 160, retained: 0 }, /admitted no batches/],
    [{ acceptedPerOk: [100, 99], retained: 199 }, /full batch/],
    [{ acceptedPerOk: [101, 99] }, /full batch/],
    [{ acceptedPerOk: [100, undefined] }, /full batch/],
    [{ busy: 0, busyWithRetry: 0 }, /at least one HTTP 503/],
    [{ busyWithRetry: 157 }, /Retry-After/],
    [{ unexpected: 1 }, /non-200\/503/],
    [{ retained: 199 }, /retained_records/],
    [{ gaps: "1" }, /sequence gaps/],
  ]) {
    assert.throws(() => assertSaturation({ ...good, ...change }), message);
  }
});

test("a rollback in the input fixture cannot redefine the expected transaction state", () => {
  const { spec } = fixture();
  spec.events[1].durability = "rolled_back";
  assert.throws(() => pinnedRunSpec(spec), /committed/);
});

test("crash recovery requires a killed collector and a surviving complete WAL commit frame", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wal-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wal = path.join(dir, "synthetic-wal");
  const killed = { code: null, signal: "SIGKILL" };
  assert.throws(() => verifyCrashWal(wal, 1, killed), { code: "ENOENT" });
  const bytes = Buffer.alloc(32 + 24 + 4096);
  bytes.writeUInt32BE(0x377f0682, 0);
  bytes.writeUInt32BE(3007000, 4);
  bytes.writeUInt32BE(4096, 8);
  bytes.writeUInt32BE(1, 32);
  for (const size of [0, 32, bytes.length - 1]) {
    fs.writeFileSync(wal, bytes.subarray(0, size));
    assert.throws(() => verifyCrashWal(wal, 1, killed), /WAL/);
  }
  fs.writeFileSync(wal, bytes);
  assert.throws(() => verifyCrashWal(wal, 1, killed), /commit frame/);
  bytes.writeUInt32BE(1, 36);
  fs.writeFileSync(wal, bytes);
  assert.equal(verifyCrashWal(wal, 1, killed), bytes.length);
  assert.throws(() => verifyCrashWal(wal, 0, killed), /before killing/);
  assert.throws(() => verifyCrashWal(wal, 1, { code: 0, signal: null }), /SIGKILL/);
  assert.throws(() => verifyCrashWal(wal, 1, { code: null, signal: "SIGTERM" }), /SIGKILL/);
});

test("un-pinned churn enforces the live byte cap even when counts balance", () => {
  assertLiveBudget(1024, 1024);
  assert.throws(() => assertLiveBudget(1025, 1024), /exceeded cap/);
  assert.throws(() => assertLiveBudget(null, 1024), /invalid live_bytes/);
});

test("empty suite selections cannot produce a passing report", () => {
  const runner = fileURLToPath(new URL("./phase3-perf-gate.mjs", import.meta.url));
  for (const args of [["--suite", ""], ["--suite=  , , "], ["--suite"]]) {
    const result = spawnSync(process.execPath, [runner, "--full", "--binary", process.execPath, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--suite requires at least one suite/);
    assert.doesNotMatch(result.stdout, /"all_passed": true/);
  }
});
