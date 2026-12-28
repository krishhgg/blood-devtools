#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import diagnosticsChannel from "node:diagnostics_channel";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createDevToolsClient, wrapHttpHandler } from "../sdk/node/src/index.mjs";
import { assertDisposableView, assertWriterView } from "./concurrent-views.mjs";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const CONTRACT_ID = "bdev.run-trace-linkage/1.0.0-rc1";
const SCHEMA_VERSION = "1.0.0-rc1";

const ALL_SUITES = [
  "run_view_115k",
  "startup_open_49k",
  "ingest_sustained",
  "producer_history_growth",
  "retention_churn",
  "sdk_overhead",
  "concurrent_workload",
];

const activeChildren = new Set();
const activeServers = new Set();

function parseArgs(argv) {
  const opts = {
    mode: "full",
    suites: ALL_SUITES.slice(),
    binary: process.env.BDEV_BINARY || null,
    compareBinary: null,
    outJson: null,
    profileBurstSeconds: 0,
    keepTemp: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--smoke") {
      opts.mode = "smoke";
    } else if (a === "--full") {
      opts.mode = "full";
    } else if (a === "--binary") {
      opts.binary = argv[++i];
    } else if (a.startsWith("--binary=")) {
      opts.binary = a.slice("--binary=".length);
    } else if (a === "--compare-binary") {
      opts.compareBinary = argv[++i];
    } else if (a.startsWith("--compare-binary=")) {
      opts.compareBinary = a.slice("--compare-binary=".length);
    } else if (a === "--suite") {
      const raw = argv[++i];
      opts.suites = raw === "all" ? ALL_SUITES.slice() : raw.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith("--suite=")) {
      const raw = a.slice("--suite=".length);
      opts.suites = raw === "all" ? ALL_SUITES.slice() : raw.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--out-json") {
      opts.outJson = argv[++i];
    } else if (a.startsWith("--out-json=")) {
      opts.outJson = a.slice("--out-json=".length);
    } else if (a === "--profile-burst") {
      opts.profileBurstSeconds = Number(argv[++i]);
    } else if (a.startsWith("--profile-burst=")) {
      opts.profileBurstSeconds = Number(a.slice("--profile-burst=".length));
    } else if (a === "--keep-temp") {
      opts.keepTemp = true;
    } else if (a === "-h" || a === "--help") {
      console.log(`Usage: node bench/phase3-perf-gate.mjs [options]

Options:
  --full                     Run full Phase 3 mandatory performance gate (default)
  --smoke                    Run fast (<15s) smoke check covering all 7 suites
  --suite <name[,name]|all>  Suites: ${ALL_SUITES.join(", ")}
  --binary <path>            Prebuilt release bdev-devtools binary (or env BDEV_BINARY)
  --compare-binary <path>    Optional baseline binary for alternating A/B burst comparison
  --out-json <path>          Write structured JSON results to path
  --profile-burst <sec>      Run a standalone non-reported sustained burst for profiling
`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  for (const s of opts.suites) {
    if (!ALL_SUITES.includes(s)) {
      throw new Error(`Unknown suite "${s}". Valid suites: ${ALL_SUITES.join(", ")}`);
    }
  }
  return opts;
}

function resolveBloodBinary() {
  if (process.env.BLOOD_BIN && fs.existsSync(process.env.BLOOD_BIN)) {
    return process.env.BLOOD_BIN;
  }
  const homeBlood = path.join(os.homedir(), ".blood", "bin", "blood");
  if (fs.existsSync(homeBlood)) {
    return homeBlood;
  }
  return "blood";
}

async function ensureReleaseBinary(opts, scratchRoot) {
  if (opts.binary) {
    assert.ok(fs.existsSync(opts.binary), `Specified --binary does not exist: ${opts.binary}`);
    return path.resolve(opts.binary);
  }
  const outBin = path.join(scratchRoot, "bdev-devtools-release");
  const buildDb = path.join(scratchRoot, "blood-build.db");
  const bloodBin = resolveBloodBinary();
  console.log("[bench] building release bdev-devtools binary...");
  const t0 = performance.now();
  await execFileAsync(bloodBin, ["build", "--release", "bdev.app.main", "--db", buildDb, "-o", outBin], {
    cwd: REPO_ROOT,
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(fs.existsSync(outBin), "release binary build did not produce output file");
  console.log(`[bench] built release binary in ${((performance.now() - t0) / 1000).toFixed(2)}s`);
  return outBin;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sortedCopy(values) {
  return values.slice().sort((a, b) => a - b);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(values) {
  const s = sortedCopy(values);
  if (s.length === 0) {
    return { n: 0, min: 0, p50: 0, median: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  const mean = s.reduce((acc, v) => acc + v, 0) / s.length;
  return {
    n: s.length,
    min: Number(s[0].toFixed(3)),
    p50: Number(percentile(s, 50).toFixed(3)),
    median: Number(median.toFixed(3)),
    p95: Number(percentile(s, 95).toFixed(3)),
    p99: Number(percentile(s, 99).toFixed(3)),
    max: Number(s[s.length - 1].toFixed(3)),
    mean: Number(mean.toFixed(3)),
  };
}

function hexPad(n, width) {
  return BigInt(n).toString(16).padStart(width, "0");
}

function traceHex(idx) {
  // Non-zero 32-hex-char W3C trace_id.
  return `a000000000000000${hexPad(idx + 1, 16)}`;
}

function spanHex(idx) {
  // Non-zero 16-hex-char W3C span_id.
  return `b000${hexPad(idx + 1, 12)}`;
}

function httpReq(urlStr, { method = "GET", headers = {}, body = null, agent = undefined, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw.toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms: ${method} ${urlStr}`));
    });
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

async function waitForFile(filePath, timeoutMs = 60_000, cancelRef = null) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (cancelRef && cancelRef.cancelled) {
      return "";
    }
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8").trim();
      if (content.length > 0) {
        return content;
      }
    }
    await sleep(5);
  }
  throw new Error(`Timed out waiting for readiness file: ${filePath}`);
}

async function startCollector(binPath, dataDir, readyFile, extraArgs = []) {
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(readyFile)) {
    fs.unlinkSync(readyFile);
  }
  const args = [
    "serve",
    "--data-dir",
    dataDir,
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--ready-file",
    readyFile,
    "--max-age-seconds",
    "315360000",
    ...extraArgs,
  ];
  const tSpawn = performance.now();
  const child = spawn(binPath, args, {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  activeChildren.add(child);

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      activeChildren.delete(child);
      resolve({ code, signal });
    });
  });

  const cancelReadyWait = { cancelled: false };
  let readyText;
  try {
    readyText = await Promise.race([
      waitForFile(readyFile, 120_000, cancelReadyWait),
      exitPromise.then(({ code, signal }) => {
        throw new Error(
          `bdev-devtools exited before ready (code=${code}, signal=${signal})\nstdout: ${stdout}\nstderr: ${stderr}`,
        );
      }),
    ]);
  } catch (err) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore already exited child.
    }
    await exitPromise;
    throw err;
  } finally {
    cancelReadyWait.cancelled = true;
  }

  const readyMs = performance.now() - tSpawn;
  const ready = JSON.parse(readyText);
  assert.equal(ready.ready, true, "ready payload must have ready=true");
  const port = Number(ready.listen_addr.split(":")[1]);
  const baseUrl = `http://127.0.0.1:${port}`;
  const health = await httpReq(`${baseUrl}/healthz`, { agent: false });
  assert.equal(health.status, 200, `/healthz failed: ${health.body}`);
  const startupMs = performance.now() - tSpawn;

  const producerToken = fs.readFileSync(path.join(dataDir, "producer.token"), "utf8").trim();
  const adminToken = fs.readFileSync(path.join(dataDir, "admin.token"), "utf8").trim();

  return {
    child,
    pid: child.pid,
    port,
    baseUrl,
    dataDir,
    ready,
    readyMs,
    startupMs,
    producerToken,
    adminToken,
    exitPromise,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

async function stopCollectorGraceful(collector) {
  if (!collector) return;
  try {
    const res = await httpReq(`${collector.baseUrl}/v1/admin/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${collector.adminToken}` },
      agent: false,
      timeoutMs: 15_000,
    });
    assert.equal(res.status, 200, `shutdown failed: ${res.status} ${res.body}`);
  } catch {
    collector.child.kill("SIGTERM");
  }
  let killTimer = null;
  const timeoutPromise = new Promise((resolve) => {
    killTimer = setTimeout(() => {
      try {
        collector.child.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
      resolve(collector.exitPromise);
    }, 30_000);
    if (typeof killTimer.unref === "function") {
      killTimer.unref();
    }
  });
  let ex;
  try {
    ex = await Promise.race([collector.exitPromise, timeoutPromise]);
  } finally {
    if (killTimer !== null) {
      clearTimeout(killTimer);
    }
  }
  assert.equal(ex.code, 0, `expected graceful shutdown exit 0, got code=${ex.code} signal=${ex.signal}`);
}

async function killCollectorImmediate(collector) {
  if (!collector) return;
  collector.child.kill("SIGKILL");
  await collector.exitPromise;
}

function fileSizeOrZero(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

async function getStatus(collector, agent = undefined) {
  const res = await httpReq(`${collector.baseUrl}/v1/admin/status`, {
    method: "GET",
    headers: { authorization: `Bearer ${collector.adminToken}` },
    agent,
  });
  assert.equal(res.status, 200, `status failed: ${res.status} ${res.body}`);
  return JSON.parse(res.body);
}

async function postBatch(collector, batchObj, agent) {
  const body = JSON.stringify(batchObj);
  const t0 = performance.now();
  const res = await httpReq(`${collector.baseUrl}/v1/bdev/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${collector.producerToken}`,
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    },
    body,
    agent,
  });
  const elapsedMs = performance.now() - t0;
  return { status: res.status, headers: res.headers, body: res.body, elapsedMs };
}

/**
 * Builds one pinned 100-event run with 10 distinct trace_ids AND 10 genuine
 * (connection_id, tx_id) transactions (each anchored by an HTTP event + tx_journal
 * DB query events so writer_known === true and every trace/tx is verified).
 */
function buildPinned100EventRun({
  runIdx,
  producerId,
  startSeq,
  baseTimeNs,
  projectId = "proj_bench",
  forkId = "fork_bench",
}) {
  const runId = `run_bench_${String(runIdx).padStart(4, "0")}`;
  const events = [];
  const expectedEventIds = [];
  const expectedTraceIds = new Set();
  const expectedTxIds = new Set();

  for (let j = 0; j < 100; j += 1) {
    const seq = startSeq + j;
    const tSlot = j % 10;
    const trId = traceHex(runIdx * 10 + tSlot);
    const rootSp = spanHex(runIdx * 100 + tSlot);
    const sp = spanHex(runIdx * 100 + j);
    const eventId = `evt_r${runIdx}_j${j}`;
    const connId = `conn_r${runIdx}_t${tSlot}`;
    const txId = `tx_r${runIdx}_t${tSlot}`;
    const timeNs = (baseTimeNs + BigInt(runIdx) * 1000n + BigInt(j)).toString();

    expectedEventIds.push(eventId);
    expectedTraceIds.add(trId);
    expectedTxIds.add(txId);

    if (j < 10) {
      // Trace root + transaction anchor HTTP event.
      events.push({
        contract_id: CONTRACT_ID,
        schema_version: SCHEMA_VERSION,
        event_id: eventId,
        producer_id: producerId,
        producer_seq: String(seq),
        kind: "http.request",
        evidence_source: "localhost_request",
        completeness: "complete",
        time_unix_ns: timeNs,
        trace_id: trId,
        span_id: sp,
        trace_flags: "01",
        project_id: projectId,
        fork_id: forkId,
        run_id: runId,
        request_id: `req_r${runIdx}_t${tSlot}`,
        connection_id: connId,
        tx_id: txId,
        payload: {
          method: "POST",
          route: `/api/orders/${tSlot}`,
          status_code: 200,
          body_omitted: true,
          target_host: "localhost",
        },
      });
    } else if (j % 3 === 1) {
      // Genuine committed tx_journal DB query inside the transaction.
      events.push({
        contract_id: CONTRACT_ID,
        schema_version: SCHEMA_VERSION,
        event_id: eventId,
        producer_id: producerId,
        producer_seq: String(seq),
        kind: "db.query",
        evidence_source: "tx_journal",
        completeness: "complete",
        durability: "committed",
        time_unix_ns: timeNs,
        trace_id: trId,
        span_id: sp,
        parent_span_id: rootSp,
        trace_flags: "01",
        project_id: projectId,
        fork_id: forkId,
        run_id: runId,
        connection_id: connId,
        tx_id: txId,
        payload: {
          engine: "postgres",
          operation: "update",
          statement_fingerprint: "UPDATE orders SET status = ? WHERE id = ?",
          params_omitted: true,
          table: "orders",
          row_count: 1,
        },
      });
    } else {
      // Child HTTP span in the same trace & run.
      events.push({
        contract_id: CONTRACT_ID,
        schema_version: SCHEMA_VERSION,
        event_id: eventId,
        producer_id: producerId,
        producer_seq: String(seq),
        kind: "http.request",
        evidence_source: "instrumented_span",
        completeness: "complete",
        time_unix_ns: timeNs,
        trace_id: trId,
        span_id: sp,
        parent_span_id: rootSp,
        trace_flags: "01",
        project_id: projectId,
        fork_id: forkId,
        run_id: runId,
        request_id: `req_r${runIdx}_t${tSlot}`,
        payload: {
          method: "GET",
          route: `/api/items/${tSlot}`,
          status_code: 200,
          body_omitted: true,
          target_host: "localhost",
        },
      });
    }
  }

  return {
    runId,
    projectId,
    forkId,
    events,
    expectedEventIdsSorted: expectedEventIds.slice().sort(),
    expectedTraceIdsSorted: Array.from(expectedTraceIds).sort(),
    expectedTxIdsSorted: Array.from(expectedTxIds).sort(),
  };
}

function assertExactRunView(view, expectedSpec) {
  assert.equal(view.ok, true, `run_view ok must be true for ${expectedSpec.runId}`);
  assert.equal(view.run_id, expectedSpec.runId, "run_id mismatch");
  assert.equal(view.run_evicted, false, "target run must not be evicted");
  assert.equal(view.truncated_by_slice_limit, false, "target run must not be truncated");
  assert.equal(
    view.attributed_events.length,
    expectedSpec.expectedEventIdsSorted.length,
    `attributed_events count mismatch for ${expectedSpec.runId}`,
  );
  assert.equal(view.conflicting_events.length, 0, "conflicting_events must be empty");

  const actualEventIds = [];
  const actualTraceIds = new Set();
  for (const ev of view.attributed_events) {
    actualEventIds.push(ev.event_id);
    assert.equal(ev.effective_run_id, expectedSpec.runId, `wrong effective_run_id on ${ev.event_id}`);
    assert.equal(ev.effective_project_id, expectedSpec.projectId, `wrong effective_project_id on ${ev.event_id}`);
    assert.equal(ev.effective_fork_id, expectedSpec.forkId, `wrong effective_fork_id on ${ev.event_id}`);
    assert.ok(ev.effective_trace_id, `missing effective_trace_id on ${ev.event_id}`);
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
    actualTxIds.push(tx.tx_id);
  }
  actualTxIds.sort();
  assert.deepEqual(actualTxIds, expectedSpec.expectedTxIdsSorted, "exact 10 tx_ids mismatch");
  assert.ok(
    view.sql_rows_fetched <= 300,
    `sql_rows_fetched=${view.sql_rows_fetched} exceeded bounded indexed budget (300)`,
  );
}

async function queryRunViewTimed(collector, runId, agent) {
  const t0 = performance.now();
  const res = await httpReq(`${collector.baseUrl}/v1/admin/runs/${encodeURIComponent(runId)}`, {
    method: "GET",
    headers: { authorization: `Bearer ${collector.adminToken}` },
    agent,
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(res.status, 200, `GET /v1/admin/runs/${runId} failed: ${res.status} ${res.body}`);
  return { view: JSON.parse(res.body), elapsedMs };
}

// ============================================================================
// Suite 1: 115,200-row 100-event run_view latency (cold + warm) + history curve
// ============================================================================
async function runSuiteRunView115k(binPath, mode, scratchRoot) {
  const isSmoke = mode === "smoke";
  const totalRuns = isSmoke ? 12 : 1152; // 1,200 rows in smoke; 115,200 rows in full
  const coldReps = isSmoke ? 2 : 5;
  const warmReps = isSmoke ? 6 : 30;
  const targetRunIdx = Math.floor(totalRuns / 2);

  const suiteDir = path.join(scratchRoot, "suite_run_view_115k");
  const dataDir = path.join(suiteDir, "data");
  const baseTimeNs = BigInt(Date.now()) * 1_000_000n;
  const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });

  let collector = await startCollector(binPath, dataDir, path.join(suiteDir, "ready-init.json"), [
    "--max-live-bytes",
    "2147483648",
    "--wal-checkpoint-frames",
    "65536",
  ]);

  const specsByRunIdx = new Map();
  const historyWindows = [];
  const windowRuns = isSmoke ? 4 : 100; // 10,000 rows per window in full (100 runs x 100 ev)
  const sampleRunIndices = new Set([targetRunIdx]);
  for (let i = 0; i < Math.min(warmReps, totalRuns); i += 1) {
    sampleRunIndices.add(Math.floor((i * totalRuns) / Math.min(warmReps, totalRuns)));
  }

  let totalAccepted = 0;
  let completionToVisibleMs = null;
  const tBuildStart = performance.now();

  try {
    // Use 4 concurrent producers to build the 115,200-row fixture quickly while
    // recording throughput at increasing history depth buckets.
    const producerCount = 4;
    const producerSeqs = Array.from({ length: producerCount }, () => 1);
    let nextRunIdx = 0;

    // Ingest in ordered waves of `windowRuns` so each history depth bucket
    // (0-10k, 10k-20k, ..., 40k-50k, ..., 105k-115.2k) is cleanly bounded!
    while (nextRunIdx < totalRuns) {
      const waveStartRun = nextRunIdx;
      const waveEndRun = Math.min(totalRuns, waveStartRun + windowRuns);
      const tWave0 = performance.now();
      let waveCursor = waveStartRun;

      const workers = Array.from({ length: producerCount }, (_, wIdx) =>
        (async () => {
          const producerId = `prod_fix_${wIdx}`;
          while (true) {
            const rIdx = waveCursor;
            waveCursor += 1;
            if (rIdx >= waveEndRun) break;

            const startSeq = producerSeqs[wIdx];
            producerSeqs[wIdx] += 100;
            const spec = buildPinned100EventRun({
              runIdx: rIdx,
              producerId,
              startSeq,
              baseTimeNs,
            });
            if (sampleRunIndices.has(rIdx)) {
              specsByRunIdx.set(rIdx, {
                runId: spec.runId,
                projectId: spec.projectId,
                forkId: spec.forkId,
                expectedEventIdsSorted: spec.expectedEventIdsSorted,
                expectedTraceIdsSorted: spec.expectedTraceIdsSorted,
                expectedTxIdsSorted: spec.expectedTxIdsSorted,
              });
            }

            const tSend = performance.now();
            const ack = await postBatch(
              collector,
              {
                contract_id: CONTRACT_ID,
                schema_version: SCHEMA_VERSION,
                batch_id: `bfix_${rIdx}`,
                producer_id: producerId,
                sent_unix_ns: (baseTimeNs + BigInt(rIdx) * 1000n).toString(),
                events: spec.events,
              },
              keepAliveAgent,
            );
            assert.equal(ack.status, 200, `fixture ingest failed on run ${rIdx}: ${ack.status} ${ack.body}`);
            const parsed = JSON.parse(ack.body);
            assert.equal(parsed.accepted, 100, `expected 100 accepted on run ${rIdx}`);
            totalAccepted += 100;

            if (rIdx === targetRunIdx) {
              const { view } = await queryRunViewTimed(collector, spec.runId, keepAliveAgent);
              completionToVisibleMs = performance.now() - tSend;
              assertExactRunView(view, specsByRunIdx.get(rIdx));
            }
          }
        })(),
      );
      await Promise.all(workers);
      const waveSec = (performance.now() - tWave0) / 1000;
      const waveRows = (waveEndRun - waveStartRun) * 100;
      historyWindows.push({
        start_rows: waveStartRun * 100,
        end_rows: waveEndRun * 100,
        events_per_sec: Number((waveRows / waveSec).toFixed(1)),
        elapsed_sec: Number(waveSec.toFixed(3)),
      });
      nextRunIdx = waveEndRun;
    }

    const buildSec = (performance.now() - tBuildStart) / 1000;
    const expectedRows = totalRuns * 100;
    assert.equal(totalAccepted, expectedRows);

    const statusBeforeRestart = await getStatus(collector, keepAliveAgent);
    assert.equal(statusBeforeRestart.retained_records, expectedRows);
    assert.equal(statusBeforeRestart.loss_ledger.sequence_gaps, "0");

    // Warm queries BEFORE restarting? No: do independent cold restarts first,
    // then warm queries on the final restarted instance so cold & warm are
    // measured cleanly on the fully populated 115,200-row database!
    const targetSpec = specsByRunIdx.get(targetRunIdx);
    const coldRunViewMs = [];
    const coldStartupMs = [];
    const coldSqlRowsFetched = [];

    for (let rep = 0; rep < coldReps; rep += 1) {
      await stopCollectorGraceful(collector);
      collector = null;
      const sqliteBytesBefore = fileSizeOrZero(path.join(dataDir, "bdev.sqlite"));
      const walBytesBefore = fileSizeOrZero(path.join(dataDir, "bdev.sqlite-wal"));
      assert.ok(sqliteBytesBefore > 0, "bdev.sqlite must exist on disk");
      assert.equal(walBytesBefore, 0, "graceful shutdown must truncate WAL to 0 bytes");

      collector = await startCollector(binPath, dataDir, path.join(suiteDir, `ready-cold-${rep}.json`), [
        "--max-live-bytes",
        "2147483648",
        "--wal-checkpoint-frames",
        "65536",
      ]);
      coldStartupMs.push(collector.startupMs);

      const { view, elapsedMs } = await queryRunViewTimed(collector, targetSpec.runId, keepAliveAgent);
      assertExactRunView(view, targetSpec);
      coldRunViewMs.push(elapsedMs);
      coldSqlRowsFetched.push(view.sql_rows_fetched);
    }

    // Warm queries: 5 repeats on targetRunIdx + remaining across distinct pinned runs
    // to prove warm performance isn't a single-run artifact, verifying ALL 100 events,
    // scope, 10 traces, and 10 transactions on EVERY query!
    const warmRunViewMs = [];
    const warmSqlRowsFetched = [];
    const sampleKeys = Array.from(specsByRunIdx.keys());
    for (let i = 0; i < warmReps; i += 1) {
      const rIdx = i < 5 ? targetRunIdx : sampleKeys[i % sampleKeys.length];
      const spec = specsByRunIdx.get(rIdx);
      const { view, elapsedMs } = await queryRunViewTimed(collector, spec.runId, keepAliveAgent);
      assertExactRunView(view, spec);
      warmRunViewMs.push(elapsedMs);
      warmSqlRowsFetched.push(view.sql_rows_fetched);
    }

    const dbBytes = fileSizeOrZero(path.join(dataDir, "bdev.sqlite"));
    const coldStats = summarize(coldRunViewMs);
    const warmStats = summarize(warmRunViewMs);
    const startupStats = summarize(coldStartupMs);

    assert.ok(coldStats.p95 < 100, `GATE FAILED: cold run_view p95=${coldStats.p95}ms >= 100ms`);
    assert.ok(warmStats.p95 < 100, `GATE FAILED: warm run_view p95=${warmStats.p95}ms >= 100ms`);

    const pickWindow = (targetEnd) => {
      let best = historyWindows[0];
      for (const w of historyWindows) {
        if (Math.abs(w.end_rows - targetEnd) < Math.abs(best.end_rows - targetEnd)) {
          best = w;
        }
      }
      return best;
    };

    return {
      pass: true,
      total_rows: expectedRows,
      total_runs: totalRuns,
      total_units: totalRuns * 10,
      db_bytes: dbBytes,
      db_mib: Number((dbBytes / (1024 * 1024)).toFixed(2)),
      fixture_build_sec: Number(buildSec.toFixed(2)),
      fixture_build_ev_per_sec: Number((expectedRows / buildSec).toFixed(1)),
      completion_to_visible_ms: Number(completionToVisibleMs.toFixed(3)),
      startup_open_ms: startupStats,
      cold_run_view_ms: coldStats,
      warm_run_view_ms: warmStats,
      sql_rows_fetched_cold_max: Math.max(...coldSqlRowsFetched),
      sql_rows_fetched_warm_max: Math.max(...warmSqlRowsFetched),
      verified_target_run: targetSpec.runId,
      verified_events_per_run: 100,
      verified_traces_per_run: 10,
      verified_txs_per_run: 10,
      ingest_by_history_depth: isSmoke
        ? historyWindows
        : {
            at_10k: pickWindow(10_000),
            at_50k: pickWindow(50_000),
            at_115k: pickWindow(expectedRows),
            all_windows: historyWindows,
          },
    };
  } finally {
    keepAliveAgent.destroy();
    if (collector) await stopCollectorGraceful(collector);
  }
}

// ============================================================================
// Suite 2: 49k-row startup open profiling (4,900 units + 49,000 units + crash WAL)
// ============================================================================
async function measureStartupRegime(binPath, scratchRoot, label, totalRows, eventsPerUnit, reps, testCrashWal) {
  const regimeDir = path.join(scratchRoot, `startup_${label}`);
  const dataDir = path.join(regimeDir, "data");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  const baseTimeNs = BigInt(Date.now()) * 1_000_000n;

  let collector = await startCollector(binPath, dataDir, path.join(regimeDir, "ready-init.json"), [
    "--max-live-bytes",
    "2147483648",
    "--wal-checkpoint-frames",
    "65536",
  ]);

  try {
    const batchSize = 100;
    const totalBatches = Math.ceil(totalRows / batchSize);
    let seq = 1;
    let unitCounter = 0;

    for (let b = 0; b < totalBatches; b += 1) {
      const count = Math.min(batchSize, totalRows - b * batchSize);
      const events = [];
      for (let j = 0; j < count; j += 1) {
        const globalIdx = b * batchSize + j;
        const unitIdx = Math.floor(globalIdx / eventsPerUnit);
        unitCounter = Math.max(unitCounter, unitIdx + 1);
        const trId = traceHex(500_000 + unitIdx);
        const sp = spanHex(500_000 + globalIdx);
        events.push({
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          event_id: `evt_st_${label}_${seq}`,
          producer_id: "prod_st",
          producer_seq: String(seq),
          kind: "http.request",
          evidence_source: "localhost_request",
          completeness: "complete",
          time_unix_ns: (baseTimeNs + BigInt(seq)).toString(),
          trace_id: trId,
          span_id: sp,
          trace_flags: "01",
          project_id: "proj_st",
          run_id: `run_st_${Math.floor(unitIdx / 10)}`,
          payload: {
            method: "GET",
            route: "/startup/probe",
            status_code: 200,
            body_omitted: true,
            target_host: "localhost",
          },
        });
        seq += 1;
      }
      const ack = await postBatch(
        collector,
        {
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          batch_id: `bst_${label}_${b}`,
          producer_id: "prod_st",
          sent_unix_ns: (baseTimeNs + BigInt(seq)).toString(),
          events,
        },
        agent,
      );
      assert.equal(ack.status, 200, `startup fixture ingest failed: ${ack.status} ${ack.body}`);
    }

    const st0 = await getStatus(collector, agent);
    assert.equal(st0.retained_records, totalRows);

    let crashRecoveryMs = null;
    let crashWalBytes = 0;
    if (testCrashWal) {
      // Kill without graceful shutdown while WAL holds uncheckpointed frames!
      crashWalBytes = fileSizeOrZero(path.join(dataDir, "bdev.sqlite-wal"));
      await killCollectorImmediate(collector);
      collector = null;
      collector = await startCollector(binPath, dataDir, path.join(regimeDir, "ready-crash.json"), [
        "--max-live-bytes",
        "2147483648",
        "--wal-checkpoint-frames",
        "65536",
      ]);
      crashRecoveryMs = Number(collector.startupMs.toFixed(3));
      const stAfterCrash = await getStatus(collector, agent);
      assert.equal(stAfterCrash.retained_records, totalRows, "crash recovery must retain all committed rows");
    }

    const cleanRestartMs = [];
    for (let r = 0; r < reps; r += 1) {
      await stopCollectorGraceful(collector);
      collector = null;
      assert.equal(fileSizeOrZero(path.join(dataDir, "bdev.sqlite-wal")), 0, "WAL must be truncated on clean shutdown");
      collector = await startCollector(binPath, dataDir, path.join(regimeDir, `ready-clean-${r}.json`), [
        "--max-live-bytes",
        "2147483648",
        "--wal-checkpoint-frames",
        "65536",
      ]);
      cleanRestartMs.push(collector.startupMs);
      const st = await getStatus(collector, agent);
      assert.equal(st.retained_records, totalRows);
    }

    const dbBytes = fileSizeOrZero(path.join(dataDir, "bdev.sqlite"));
    return {
      rows: totalRows,
      units: unitCounter,
      db_mib: Number((dbBytes / (1024 * 1024)).toFixed(2)),
      clean_restart_ms: summarize(cleanRestartMs),
      uncheckpointed_crash_open_ms: crashRecoveryMs,
      uncheckpointed_wal_mib: Number((crashWalBytes / (1024 * 1024)).toFixed(2)),
    };
  } finally {
    agent.destroy();
    if (collector) await stopCollectorGraceful(collector);
  }
}

async function runSuiteStartupOpen49k(binPath, mode, scratchRoot) {
  const isSmoke = mode === "smoke";
  const rows = isSmoke ? 1000 : 49_000;
  const reps = isSmoke ? 2 : 5;
  const suiteDir = path.join(scratchRoot, "suite_startup_open_49k");

  const tenEvPerUnit = await measureStartupRegime(binPath, suiteDir, "10ev_unit", rows, 10, reps, true);
  const oneEvPerUnit = await measureStartupRegime(binPath, suiteDir, "1ev_unit", rows, 1, reps, false);

  return {
    pass: true,
    rows_per_regime: rows,
    ten_events_per_unit: tenEvPerUnit,
    one_event_per_unit: oneEvPerUnit,
  };
}

// ============================================================================
// Suite 3: Sustained burst ingest (N>=5 reps, optional A/B) + 503 saturation
// ============================================================================
async function runSingleBurstRep(binPath, repDir, { warmupSec, measureSec, producers = 4, batchEvents = 100 }) {
  const dataDir = path.join(repDir, "data");
  const agent = new http.Agent({ keepAlive: true, maxSockets: producers * 2 + 4 });
  let collector = await startCollector(binPath, dataDir, path.join(repDir, "ready.json"), [
    "--max-live-bytes",
    "2147483648",
    "--wal-checkpoint-frames",
    "65536",
  ]);

  try {
    const baseTimeNs = BigInt(Date.now()) * 1_000_000n;
    const producerSeqs = Array.from({ length: producers }, () => 1);
    const batchCounters = Array.from({ length: producers }, () => 0);

    let totalSentAll = 0;
    let totalAcceptedAll = 0;
    let totalDuplicatesAll = 0;
    let totalRejectedAll = 0;
    let totalErrorsAll = 0;

    async function runPhase(durationSec, collectLatencies) {
      const deadline = performance.now() + durationSec * 1000;
      const tStart = performance.now();
      let phaseAccepted = 0;
      let phaseErrors = 0;
      const latencies = [];

      const workers = Array.from({ length: producers }, (_, w) =>
        (async () => {
          const producerId = `prod_burst_${w}`;
          while (performance.now() < deadline) {
            const bIdx = batchCounters[w];
            batchCounters[w] += 1;
            const runId = `run_bw${w}_${bIdx}`;
            const events = [];
            for (let j = 0; j < batchEvents; j += 1) {
              const seq = producerSeqs[w];
              producerSeqs[w] += 1;
              const tSlot = j % 10;
              events.push({
                contract_id: CONTRACT_ID,
                schema_version: SCHEMA_VERSION,
                event_id: `ev_b_${w}_${seq}`,
                producer_id: producerId,
                producer_seq: String(seq),
                kind: "http.request",
                evidence_source: "localhost_request",
                completeness: "complete",
                time_unix_ns: (baseTimeNs + BigInt(w) * 1_000_000_000n + BigInt(seq)).toString(),
                trace_id: traceHex(w * 100_000 + bIdx * 10 + tSlot),
                span_id: spanHex(w * 1_000_000 + seq),
                trace_flags: "01",
                project_id: "proj_burst",
                run_id: runId,
                payload: {
                  method: "GET",
                  route: `/api/burst/${tSlot}`,
                  status_code: 200,
                  body_omitted: true,
                  target_host: "localhost",
                },
              });
            }
            totalSentAll += batchEvents;
            const ack = await postBatch(
              collector,
              {
                contract_id: CONTRACT_ID,
                schema_version: SCHEMA_VERSION,
                batch_id: `bb_${w}_${bIdx}`,
                producer_id: producerId,
                sent_unix_ns: (baseTimeNs + BigInt(seqSafe(producerSeqs[w]))).toString(),
                events,
              },
              agent,
            );
            if (ack.status === 200) {
              const parsed = JSON.parse(ack.body);
              phaseAccepted += parsed.accepted;
              totalAcceptedAll += parsed.accepted;
              totalDuplicatesAll += parsed.duplicates;
              totalRejectedAll += parsed.rejected;
              if (collectLatencies) latencies.push(ack.elapsedMs);
            } else {
              phaseErrors += 1;
              totalErrorsAll += 1;
            }
          }
        })(),
      );

      await Promise.all(workers);
      const elapsedSec = (performance.now() - tStart) / 1000;
      return { phaseAccepted, phaseErrors, elapsedSec, latencies };
    }

    if (warmupSec > 0) {
      await runPhase(warmupSec, false);
    }

    const measured = await runPhase(measureSec, true);

    // Measure exact completion-to-visible latency on a fresh 100-event probe run immediately
    // after the sustained burst!
    const probeSeqStart = producerSeqs[0];
    producerSeqs[0] += batchEvents;
    const probeSpec = buildPinned100EventRun({
      runIdx: 9999,
      producerId: "prod_burst_0",
      startSeq: probeSeqStart,
      baseTimeNs: baseTimeNs + 50_000_000_000n,
    });
    totalSentAll += batchEvents;
    const tVis0 = performance.now();
    const probeAck = await postBatch(
      collector,
      {
        contract_id: CONTRACT_ID,
        schema_version: SCHEMA_VERSION,
        batch_id: `bb_probe_vis`,
        producer_id: "prod_burst_0",
        sent_unix_ns: (baseTimeNs + 50_000_000_000n).toString(),
        events: probeSpec.events,
      },
      agent,
    );
    assert.equal(probeAck.status, 200);
    const probeParsed = JSON.parse(probeAck.body);
    totalAcceptedAll += probeParsed.accepted;
    const { view: probeView } = await queryRunViewTimed(collector, probeSpec.runId, agent);
    const completionToVisibleMs = performance.now() - tVis0;
    assertExactRunView(probeView, probeSpec);

    const st = await getStatus(collector, agent);
    assert.equal(totalErrorsAll, 0, `burst rep had ${totalErrorsAll} HTTP errors`);
    assert.equal(totalDuplicatesAll, 0, `burst rep had ${totalDuplicatesAll} duplicates`);
    assert.equal(totalRejectedAll, 0, `burst rep had ${totalRejectedAll} rejected`);
    assert.equal(st.retained_records, totalAcceptedAll, "retained_records must equal totalAcceptedAll");
    assert.equal(totalAcceptedAll, totalSentAll, "totalAcceptedAll must equal totalSentAll");
    assert.equal(st.loss_ledger.sequence_gaps, "0", "sequence_gaps must be 0");

    return {
      events_per_sec: Number((measured.phaseAccepted / measured.elapsedSec).toFixed(1)),
      measured_events: measured.phaseAccepted,
      measured_sec: Number(measured.elapsedSec.toFixed(3)),
      total_retained: st.retained_records,
      errors: totalErrorsAll,
      batch_ack_ms: summarize(measured.latencies),
      completion_to_visible_ms: Number(completionToVisibleMs.toFixed(3)),
    };
  } finally {
    agent.destroy();
    if (collector) await stopCollectorGraceful(collector);
  }
}

function seqSafe(n) {
  return n > 0 ? n : 1;
}

async function runSaturation503Gate(binPath, satDir) {
  const dataDir = path.join(satDir, "data");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
  let collector = await startCollector(binPath, dataDir, path.join(satDir, "ready.json"), [
    "--max-live-bytes",
    "268435456",
    "--max-queue-events",
    "200",
    "--max-queue-bytes",
    "524288",
    "--max-batch-events",
    "100",
    "--max-batch-bytes",
    "262144",
  ]);

  try {
    const baseTimeNs = BigInt(Date.now()) * 1_000_000n;
    const workersCount = 16;
    const batchesPerWorker = 10;
    const batchEvents = 100;

    let okCount = 0;
    let accepted200Events = 0;
    let sat503Count = 0;
    let validRetryAfterCount = 0;
    let unexpectedStatusCount = 0;
    let retryAfterValues = [];

    const workers = Array.from({ length: workersCount }, (_, w) =>
      (async () => {
        const producerId = `prod_sat_${w}`;
        let seq = 1;
        for (let b = 0; b < batchesPerWorker; b += 1) {
          const events = [];
          const seqStart = seq;
          for (let j = 0; j < batchEvents; j += 1) {
            const s = seqStart + j;
            events.push({
              contract_id: CONTRACT_ID,
              schema_version: SCHEMA_VERSION,
              event_id: `ev_sat_${w}_${b}_${j}`,
              producer_id: producerId,
              producer_seq: String(s),
              kind: "http.request",
              evidence_source: "localhost_request",
              completeness: "complete",
              time_unix_ns: (baseTimeNs + BigInt(w) * 100000n + BigInt(s)).toString(),
              run_id: `run_sat_${w}_${b}`,
              payload: {
                method: "GET",
                route: "/sat",
                status_code: 200,
                body_omitted: true,
                target_host: "localhost",
              },
            });
          }
          const ack = await postBatch(
            collector,
            {
              contract_id: CONTRACT_ID,
              schema_version: SCHEMA_VERSION,
              batch_id: `bsat_${w}_${b}`,
              producer_id: producerId,
              sent_unix_ns: (baseTimeNs + BigInt(seqStart)).toString(),
              events,
            },
            agent,
          );
          if (ack.status === 200) {
            const parsed = JSON.parse(ack.body);
            okCount += 1;
            accepted200Events += parsed.accepted;
            seq = seqStart + batchEvents;
          } else if (ack.status === 503) {
            sat503Count += 1;
            const ra = ack.headers["retry-after"];
            if (ra !== undefined && /^\d+$/.test(String(ra).trim()) && Number(ra) >= 1) {
              validRetryAfterCount += 1;
              retryAfterValues.push(Number(ra));
            }
            // Rejected by queue saturation: do NOT advance producer_seq so next
            // accepted batch keeps monotonic sequence continuity.
          } else {
            unexpectedStatusCount += 1;
          }
        }
      })(),
    );
    await Promise.all(workers);

    const st = await getStatus(collector, agent);
    assert.equal(unexpectedStatusCount, 0, `saturation gate saw ${unexpectedStatusCount} non-200/503 responses`);
    assert.ok(sat503Count > 0, "saturation gate expected at least one HTTP 503 under 16x concurrent tiny-queue flood");
    assert.equal(validRetryAfterCount, sat503Count, "every HTTP 503 must include a numeric Retry-After >= 1 header");
    assert.equal(st.retained_records, accepted200Events, "retained_records must equal exact 200-accepted events");
    assert.equal(st.loss_ledger.sequence_gaps, "0", "saturated rejections must leave 0 sequence gaps");

    return {
      pass: true,
      ok_200_batches: okCount,
      accepted_200_events: accepted200Events,
      saturated_503_batches: sat503Count,
      valid_retry_after_503s: validRetryAfterCount,
      retry_after_seconds_values: Array.from(new Set(retryAfterValues)).sort((a, b) => a - b),
      unexpected_status_count: unexpectedStatusCount,
      retained_records: st.retained_records,
    };
  } finally {
    agent.destroy();
    if (collector) await stopCollectorGraceful(collector);
  }
}

function sdkTotalDropped(st) {
  return (
    (st.droppedQueueFull ?? 0) +
    (st.droppedQueueBytes ?? 0) +
    (st.droppedOversized ?? 0) +
    (st.droppedTransport ?? 0) +
    (st.droppedShutdown ?? 0)
  );
}

async function runSuiteIngestSustained(binPath, compareBinPath, mode, scratchRoot) {
  const isSmoke = mode === "smoke";
  const reps = isSmoke ? 2 : 5;
  const warmupSec = isSmoke ? 0.5 : 10;
  const measureSec = isSmoke ? 1.2 : 60;
  const suiteDir = path.join(scratchRoot, "suite_ingest_sustained");

  const candidateReps = [];
  const baselineReps = [];

  for (let r = 0; r < reps; r += 1) {
    // Alternate A/B order across rounds when compareBinary is supplied.
    const order = compareBinPath ? (r % 2 === 0 ? ["cand", "base"] : ["base", "cand"]) : ["cand"];
    for (const side of order) {
      const bin = side === "cand" ? binPath : compareBinPath;
      const repDir = path.join(suiteDir, `${side}_rep_${r}`);
      const res = await runSingleBurstRep(bin, repDir, { warmupSec, measureSec });
      if (side === "cand") {
        candidateReps.push(res);
      } else {
        baselineReps.push(res);
      }
      // Remove per-rep DB immediately so disk stays tidy across 5-10 heavy reps.
      fs.rmSync(repDir, { recursive: true, force: true });
    }
  }

  const candRates = candidateReps.map((x) => x.events_per_sec);
  const candVis = candidateReps.map((x) => x.completion_to_visible_ms);
  const candP95 = candidateReps.map((x) => x.batch_ack_ms.p95);

  const satGate = await runSaturation503Gate(binPath, path.join(suiteDir, "sat_503"));

  const out = {
    pass: true,
    reps,
    warmup_sec: warmupSec,
    measure_sec: measureSec,
    producers: 4,
    batch_events: 100,
    candidate_events_per_sec: summarize(candRates),
    candidate_batch_p95_ms: summarize(candP95),
    candidate_completion_to_visible_ms: summarize(candVis),
    candidate_reps: candidateReps,
    saturation_503_gate: satGate,
  };

  if (baselineReps.length > 0) {
    const baseRates = baselineReps.map((x) => x.events_per_sec);
    const baseStats = summarize(baseRates);
    const candStats = out.candidate_events_per_sec;
    out.baseline_events_per_sec = baseStats;
    out.baseline_reps = baselineReps;
    out.ab_speedup_ratio = Number((candStats.median / baseStats.median).toFixed(3));
  }

  return out;
}

// ============================================================================
// Suite 4: Producer-history growth (contiguous + fragmented alternating deletes)
// ============================================================================
async function runSuiteProducerHistoryGrowth(binPath, mode, scratchRoot) {
  const isSmoke = mode === "smoke";
  const contigBatches = isSmoke ? 10 : 200; // 1,000 rows in smoke; 20,000 rows in full
  const contigBatchSize = 100;
  const fragRuns = isSmoke ? 20 : 200; // 10 even deleted in smoke; 100 even deleted in full
  const fragPostBatches = isSmoke ? 5 : 50;

  const suiteDir = path.join(scratchRoot, "suite_producer_history");
  const dataDir = path.join(suiteDir, "data");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  let collector = await startCollector(binPath, dataDir, path.join(suiteDir, "ready.json"), [
    "--max-live-bytes",
    "1073741824",
    "--wal-checkpoint-frames",
    "65536",
  ]);

  try {
    const baseTimeNs = BigInt(Date.now()) * 1_000_000n;

    // Part A: Contiguous single-producer monotonic growth.
    const contigLatMs = [];
    let cSeq = 1;
    for (let b = 0; b < contigBatches; b += 1) {
      const events = [];
      for (let j = 0; j < contigBatchSize; j += 1) {
        events.push({
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          event_id: `ev_cg_${cSeq}`,
          producer_id: "prod_contig",
          producer_seq: String(cSeq),
          kind: "http.request",
          evidence_source: "localhost_request",
          completeness: "complete",
          time_unix_ns: (baseTimeNs + BigInt(cSeq)).toString(),
          run_id: `run_cg_${b}`,
          payload: { method: "GET", route: "/contig", status_code: 200, body_omitted: true, target_host: "localhost" },
        });
        cSeq += 1;
      }
      const ack = await postBatch(
        collector,
        {
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          batch_id: `bcg_${b}`,
          producer_id: "prod_contig",
          sent_unix_ns: (baseTimeNs + BigInt(cSeq)).toString(),
          events,
        },
        agent,
      );
      assert.equal(ack.status, 200);
      contigLatMs.push(ack.elapsedMs);
    }
    const qLen = Math.max(1, Math.floor(contigLatMs.length / 4));
    const contigEarly = summarize(contigLatMs.slice(0, qLen));
    const contigLate = summarize(contigLatMs.slice(-qLen));

    // Part B: Fragmented alternating deletes on a second producer (`prod_frag`).
    let fSeq = 1;
    let fAccepted = 0;
    for (let r = 0; r < fragRuns; r += 1) {
      const events = [];
      for (let j = 0; j < 2; j += 1) {
        events.push({
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          event_id: `ev_fg_${fSeq}`,
          producer_id: "prod_frag",
          producer_seq: String(fSeq),
          kind: "http.request",
          evidence_source: "localhost_request",
          completeness: "complete",
          time_unix_ns: (baseTimeNs + 100_000_000n + BigInt(fSeq)).toString(),
          run_id: `run_fg_${r}`,
          payload: { method: "GET", route: "/frag", status_code: 200, body_omitted: true, target_host: "localhost" },
        });
        fSeq += 1;
      }
      const ack = await postBatch(
        collector,
        {
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          batch_id: `bfg_init_${r}`,
          producer_id: "prod_frag",
          sent_unix_ns: (baseTimeNs + 100_000_000n + BigInt(fSeq)).toString(),
          events,
        },
        agent,
      );
      assert.equal(ack.status, 200);
      fAccepted += 2;
    }

    // Delete every even run (`run_fg_0`, `run_fg_2`, ...), creating `fragRuns/2` disjoint
    // deleted intervals interleaved with live odd intervals!
    let fDeleted = 0;
    const evenCount = Math.ceil(fragRuns / 2);
    for (let r = 0; r < fragRuns; r += 2) {
      const compact = r + 2 >= fragRuns; // compact on the final alternating delete
      const delRes = await httpReq(`${collector.baseUrl}/v1/admin/delete`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${collector.adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          run_id: `run_fg_${r}`,
          force_unpin: true,
          compact_storage: compact,
        }),
        agent,
      });
      assert.equal(delRes.status, 200, `frag delete failed: ${delRes.status} ${delRes.body}`);
      const delJson = JSON.parse(delRes.body);
      assert.equal(delJson.deleted_records, 2);
      fDeleted += delJson.deleted_records;
    }

    // Continue ingesting batches on `prod_frag` with fragmented ranges present.
    const postFragLatMs = [];
    for (let b = 0; b < fragPostBatches; b += 1) {
      const events = [];
      for (let j = 0; j < 20; j += 1) {
        events.push({
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          event_id: `ev_fg_post_${fSeq}`,
          producer_id: "prod_frag",
          producer_seq: String(fSeq),
          kind: "http.request",
          evidence_source: "localhost_request",
          completeness: "complete",
          time_unix_ns: (baseTimeNs + 200_000_000n + BigInt(fSeq)).toString(),
          run_id: `run_fg_post_${b}`,
          payload: { method: "GET", route: "/frag-post", status_code: 200, body_omitted: true, target_host: "localhost" },
        });
        fSeq += 1;
      }
      const ack = await postBatch(
        collector,
        {
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          batch_id: `bfg_post_${b}`,
          producer_id: "prod_frag",
          sent_unix_ns: (baseTimeNs + 200_000_000n + BigInt(fSeq)).toString(),
          events,
        },
        agent,
      );
      assert.equal(ack.status, 200);
      fAccepted += 20;
      postFragLatMs.push(ack.elapsedMs);
    }

    const st = await getStatus(collector, agent);
    const expectedRetained = contigBatches * contigBatchSize + fAccepted - fDeleted;
    assert.equal(st.retained_records, expectedRetained, "exact conservation failed after fragmented deletes");
    assert.equal(st.loss_ledger.sequence_gaps, "0", "fragmented alternating deletes must leave 0 sequence gaps");

    return {
      pass: true,
      contiguous_events: contigBatches * contigBatchSize,
      contiguous_early_batch_ms: contigEarly,
      contiguous_late_batch_ms: contigLate,
      fragmented_disjoint_deletes: evenCount,
      fragmented_deleted_records: fDeleted,
      post_fragmentation_batch_ms: summarize(postFragLatMs),
      total_retained_verified: st.retained_records,
      sequence_gaps: Number(st.loss_ledger.sequence_gaps),
    };
  } finally {
    agent.destroy();
    if (collector) await stopCollectorGraceful(collector);
  }
}

// ============================================================================
// Suite 5: Longer steady-state retention churn under active max_live_bytes cap
// ============================================================================
async function runSuiteRetentionChurn(binPath, mode, scratchRoot) {
  const isSmoke = mode === "smoke";
  const maxLiveBytes = isSmoke ? 1_048_576 : 8_388_608; // 1 MiB smoke / 8 MiB full
  const durationSec = isSmoke ? 1.5 : 30;
  const producers = 2;
  const batchEvents = 50;

  const suiteDir = path.join(scratchRoot, "suite_retention_churn");
  const dataDir = path.join(suiteDir, "data");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  let collector = await startCollector(binPath, dataDir, path.join(suiteDir, "ready.json"), [
    "--max-live-bytes",
    String(maxLiveBytes),
    "--wal-checkpoint-frames",
    "2048",
  ]);

  try {
    const baseTimeNs = BigInt(Date.now()) * 1_000_000n;
    const deadline = performance.now() + durationSec * 1000;
    const t0 = performance.now();
    let totalSent = 0;
    let totalAccepted = 0;
    let totalErrors = 0;
    const batchLatMs = [];

    const workers = Array.from({ length: producers }, (_, w) =>
      (async () => {
        const producerId = `prod_churn_${w}`;
        let seq = 1;
        let bIdx = 0;
        while (performance.now() < deadline) {
          const events = [];
          const runId = `run_ch_${w}_${bIdx}`;
          for (let j = 0; j < batchEvents; j += 1) {
            const s = seq;
            seq += 1;
            events.push({
              contract_id: CONTRACT_ID,
              schema_version: SCHEMA_VERSION,
              event_id: `ev_ch_${w}_${s}`,
              producer_id: producerId,
              producer_seq: String(s),
              kind: "http.request",
              evidence_source: "localhost_request",
              completeness: "complete",
              time_unix_ns: (baseTimeNs + BigInt(w) * 100_000_000n + BigInt(s)).toString(),
              trace_id: traceHex(700_000 + w * 100_000 + bIdx),
              span_id: spanHex(700_000 + w * 1_000_000 + s),
              trace_flags: "01",
              project_id: "proj_churn",
              run_id: runId,
              payload: {
                method: "POST",
                route: `/api/churn/${w}/${bIdx % 64}`,
                status_code: 200,
                body_omitted: true,
                target_host: "localhost",
              },
            });
          }
          totalSent += batchEvents;
          const ack = await postBatch(
            collector,
            {
              contract_id: CONTRACT_ID,
              schema_version: SCHEMA_VERSION,
              batch_id: `bch_${w}_${bIdx}`,
              producer_id: producerId,
              sent_unix_ns: (baseTimeNs + BigInt(seq)).toString(),
              events,
            },
            agent,
          );
          bIdx += 1;
          if (ack.status === 200) {
            const parsed = JSON.parse(ack.body);
            totalAccepted += parsed.accepted;
            batchLatMs.push(ack.elapsedMs);
          } else {
            totalErrors += 1;
          }
        }
      })(),
    );
    await Promise.all(workers);
    const elapsedSec = (performance.now() - t0) / 1000;

    const st = await getStatus(collector, agent);
    const evictedEvents = Number(st.loss_ledger.evicted_events);
    const seqGaps = Number(st.loss_ledger.sequence_gaps);

    assert.equal(totalErrors, 0, `retention churn saw ${totalErrors} HTTP errors`);
    assert.ok(evictedEvents > 0, `retention churn must actively evict events (got evicted_events=${evictedEvents})`);
    assert.equal(seqGaps, 0, `retention churn must leave 0 sequence gaps (got ${seqGaps})`);
    assert.equal(
      st.retained_records + evictedEvents,
      totalAccepted,
      `conservation drift: retained(${st.retained_records}) + evicted(${evictedEvents}) != accepted(${totalAccepted})`,
    );
    assert.equal(totalAccepted, totalSent, "accepted must equal sent");

    return {
      pass: true,
      duration_sec: Number(elapsedSec.toFixed(2)),
      max_live_bytes: maxLiveBytes,
      total_sent: totalSent,
      total_accepted: totalAccepted,
      retained_records: st.retained_records,
      evicted_events: evictedEvents,
      final_live_bytes: st.live_bytes,
      sequence_gaps: seqGaps,
      churn_events_per_sec: Number((totalAccepted / elapsedSec).toFixed(1)),
      batch_ack_ms: summarize(batchLatMs),
    };
  } finally {
    agent.destroy();
    if (collector) await stopCollectorGraceful(collector);
  }
}

// ============================================================================
// Suite 6: 3-way alternating SDK overhead (off / null_sink / full)
// ============================================================================
function startBenchAppServer(client) {
  return new Promise((resolve, reject) => {
    const handler = wrapHttpHandler(client, (req, res) => {
      client.recordDbQuery({
        engine: "postgres",
        operation: "select",
        statement_fingerprint: "SELECT id, total FROM orders WHERE id = ?",
        table: "orders",
        row_count: 1,
      });
      client.recordRedisCommand({
        command: "GET",
        key_pattern: "orders:*",
        hit: true,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    const server = http.createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch((err) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(err));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      activeServers.add(server);
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
    server.on("error", reject);
  });
}

async function closeServer(server) {
  if (!server) return;
  activeServers.delete(server);
  await new Promise((resolve) => server.close(() => resolve()));
}

async function runSuiteSdkOverhead(binPath, mode, scratchRoot) {
  const isSmoke = mode === "smoke";
  const rounds = isSmoke ? 2 : 6; // balanced 3-way rotations -> N=6 rounds/mode in full
  const requestsPerRound = isSmoke ? 150 : 1000;
  const concurrency = 4;

  const suiteDir = path.join(scratchRoot, "suite_sdk_overhead");
  const dataDir = path.join(suiteDir, "data");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
  let collector = await startCollector(binPath, dataDir, path.join(suiteDir, "ready.json"), [
    "--max-live-bytes",
    "1073741824",
    "--wal-checkpoint-frames",
    "65536",
  ]);

  const rotations = [
    ["off", "null_sink", "full"],
    ["null_sink", "full", "off"],
    ["full", "off", "null_sink"],
  ];

  const byMode = {
    off: { reqPerSec: [], p50Ms: [], p95Ms: [] },
    null_sink: { reqPerSec: [], p50Ms: [], p95Ms: [] },
    full: { reqPerSec: [], p50Ms: [], p95Ms: [], drainMs: [] },
  };

  try {
    let expectedCollectorRetained = 0;

    for (let r = 0; r < rounds; r += 1) {
      const order = rotations[r % rotations.length];
      for (const sdkMode of order) {
        const client = createDevToolsClient({
          mode: sdkMode,
          collectorUrl: collector.baseUrl,
          producerToken: collector.producerToken,
          maxBatchEvents: 100,
          maxQueueEvents: 8192,
          flushIntervalMs: 50,
          requestTimeoutMs: 5000,
          shutdownTimeoutMs: 15000,
          gzip: true,
        });
        assert.equal(client.config.maxBatchEvents, 100, "SDK maxBatchEvents option must apply");
        assert.equal(client.config.maxQueueEvents, 8192, "SDK maxQueueEvents option must apply");

        const app = await startBenchAppServer(client);
        const appAgent = new http.Agent({ keepAlive: true, maxSockets: concurrency * 2 });
        const latMs = [];

        try {
          // Warmup 20 requests outside timing for V8 / keep-alive socket priming.
          for (let w = 0; w < 20; w += 1) {
            const wr = await httpReq(`${app.baseUrl}/warm`, {
              headers: { "x-bdev-run-id": `run_sdk_warm_${r}_${sdkMode}` },
              agent: appAgent,
            });
            assert.equal(wr.status, 200);
          }
          if (sdkMode === "full") {
            await client.flush(10_000);
            expectedCollectorRetained += 20 * 3;
          }

          let nextReq = 0;
          const t0 = performance.now();
          const workers = Array.from({ length: concurrency }, () =>
            (async () => {
              while (true) {
                const idx = nextReq;
                nextReq += 1;
                if (idx >= requestsPerRound) break;
                const rt0 = performance.now();
                const resp = await httpReq(`${app.baseUrl}/api/orders/${idx % 16}`, {
                  headers: {
                    "x-bdev-run-id": `run_sdk_${r}_${sdkMode}_${idx % 10}`,
                    "x-bdev-project-id": "proj_sdk",
                  },
                  agent: appAgent,
                });
                const dt = performance.now() - rt0;
                assert.equal(resp.status, 200);
                latMs.push(dt);
              }
            })(),
          );
          await Promise.all(workers);
          const elapsedSec = (performance.now() - t0) / 1000;

          const tDrain = performance.now();
          await client.shutdown(15_000);
          const drainElapsedMs = performance.now() - tDrain;

          const st = client.stats();
          const dropped = sdkTotalDropped(st);
          assert.equal(dropped, 0, `SDK mode=${sdkMode} dropped ${dropped} events`);
          assert.equal(st.batchesFailed, 0, `SDK mode=${sdkMode} had ${st.batchesFailed} failed batches`);
          assert.equal(st.transportErrors, 0, `SDK mode=${sdkMode} had ${st.transportErrors} transportErrors`);
          assert.equal(st.internalErrors, 0, `SDK mode=${sdkMode} had ${st.internalErrors} internalErrors`);

          if (sdkMode === "off") {
            assert.equal(st.offered, 0, "SDK mode=off must offer 0 events");
            assert.equal(st.batchesSent, 0, "SDK mode=off must send 0 batches");
          } else if (sdkMode === "null_sink") {
            assert.equal(st.batchesSent, 0, "SDK mode=null_sink must send 0 network batches");
            assert.equal(
              st.eventsDiscardedNullSink,
              (20 + requestsPerRound) * 3,
              "SDK mode=null_sink must build and discard every emitted event",
            );
          } else if (sdkMode === "full") {
            assert.equal(
              st.acceptedEvents,
              (20 + requestsPerRound) * 3,
              "SDK mode=full acceptedEvents must match exact emitted events",
            );
            expectedCollectorRetained += requestsPerRound * 3;
            byMode.full.drainMs.push(drainElapsedMs);
          }
          const colSt = await getStatus(collector, agent);
          assert.equal(
            colSt.retained_records,
            expectedCollectorRetained,
            `SDK mode=${sdkMode} collector retained mismatch (${colSt.retained_records} vs ${expectedCollectorRetained})`,
          );

          const latSummary = summarize(latMs);
          byMode[sdkMode].reqPerSec.push(requestsPerRound / elapsedSec);
          byMode[sdkMode].p50Ms.push(latSummary.p50);
          byMode[sdkMode].p95Ms.push(latSummary.p95);
        } finally {
          appAgent.destroy();
          await closeServer(app.server);
        }
      }
    }

    const offRps = summarize(byMode.off.reqPerSec);
    const nullRps = summarize(byMode.null_sink.reqPerSec);
    const fullRps = summarize(byMode.full.reqPerSec);
    const offP50 = summarize(byMode.off.p50Ms);
    const nullP50 = summarize(byMode.null_sink.p50Ms);
    const fullP50 = summarize(byMode.full.p50Ms);

    return {
      pass: true,
      rounds_per_mode: rounds,
      requests_per_round: requestsPerRound,
      events_per_request: 3,
      concurrency,
      verified_collector_retained_full: expectedCollectorRetained,
      off: { req_per_sec: offRps, p50_ms: offP50, p95_ms: summarize(byMode.off.p95Ms) },
      null_sink: { req_per_sec: nullRps, p50_ms: nullP50, p95_ms: summarize(byMode.null_sink.p95Ms) },
      full: {
        req_per_sec: fullRps,
        p50_ms: fullP50,
        p95_ms: summarize(byMode.full.p95Ms),
        shutdown_drain_ms: summarize(byMode.full.drainMs),
      },
      overhead_vs_off_pct: {
        null_sink_rps_delta_pct: Number((((nullRps.median - offRps.median) / offRps.median) * 100).toFixed(2)),
        full_rps_delta_pct: Number((((fullRps.median - offRps.median) / offRps.median) * 100).toFixed(2)),
        null_sink_p50_added_ms: Number((nullP50.median - offP50.median).toFixed(3)),
        full_p50_added_ms: Number((fullP50.median - offP50.median).toFixed(3)),
      },
    };
  } finally {
    agent.destroy();
    if (collector) await stopCollectorGraceful(collector);
  }
}

// ============================================================================
// Suite 7: Concurrent workload gate (SDK + HTTP writers, 4 readers, delete, WAL)
// ============================================================================
async function runSuiteConcurrentWorkload(binPath, mode, scratchRoot) {
  const isSmoke = mode === "smoke";
  const durationSec = isSmoke ? 2.0 : 20;
  const disposableRunsCount = isSmoke ? 4 : 16;

  const suiteDir = path.join(scratchRoot, "suite_concurrent_workload");
  const dataDir = path.join(suiteDir, "data");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
  let unsubscribe;
  const checkpointFrames = 128;
  const collector = await startCollector(binPath, dataDir, path.join(suiteDir, "ready.json"), [
    "--max-live-bytes",
    "1073741824",
    "--wal-checkpoint-frames",
    String(checkpointFrames),
  ]);

  try {
    const baseTimeNs = BigInt(Date.now()) * 1_000_000n;

    // Seed 2 persistent readable runs + N disposable runs to delete under live load.
    const persistent = new Map();
    const disposable = new Map();
    const deleted = new Set();
    const writerRun = "run_conc_hw0_0";
    const issued = [];
    let acked = 0;
    let seedAccepted = 0;
    let seedSeq = 1;
    for (let i = 0; i < 2; i += 1) {
      const spec = buildPinned100EventRun({
        runIdx: 8000 + i,
        producerId: "prod_conc_seed",
        startSeq: seedSeq,
        baseTimeNs,
      });
      seedSeq += 100;
      const ack = await postBatch(
        collector,
        {
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          batch_id: `bc_seed_keep_${i}`,
          producer_id: "prod_conc_seed",
          sent_unix_ns: baseTimeNs.toString(),
          events: spec.events,
        },
        agent,
      );
      assert.equal(ack.status, 200);
      assert.equal(JSON.parse(ack.body).accepted, 100);
      persistent.set(spec.runId, spec);
      seedAccepted += 100;
    }

    const disposableRunIds = [];
    for (let d = 0; d < disposableRunsCount; d += 1) {
      const runId = `run_conc_del_${d}`;
      disposableRunIds.push(runId);
      const events = [];
      for (let j = 0; j < 25; j += 1) {
        const s = seedSeq;
        seedSeq += 1;
        events.push({
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          event_id: `ev_cdel_${d}_${j}`,
          producer_id: "prod_conc_seed",
          producer_seq: String(s),
          kind: "http.request",
          evidence_source: "localhost_request",
          completeness: "complete",
          time_unix_ns: (baseTimeNs + BigInt(s)).toString(),
          run_id: runId,
          payload: { method: "GET", route: `/del/${d}`, status_code: 200, body_omitted: true, target_host: "localhost" },
        });
      }
      const ack = await postBatch(
        collector,
        {
          contract_id: CONTRACT_ID,
          schema_version: SCHEMA_VERSION,
          batch_id: `bc_seed_del_${d}`,
          producer_id: "prod_conc_seed",
          sent_unix_ns: (baseTimeNs + BigInt(seedSeq)).toString(),
          events,
        },
        agent,
      );
      assert.equal(ack.status, 200);
      assert.equal(JSON.parse(ack.body).accepted, 25);
      const ids = events.map((ev) => ev.event_id);
      disposable.set(runId, ids);
      const { view } = await queryRunViewTimed(collector, runId, agent);
      assertDisposableView(view, runId, ids, false, false);
      seedAccepted += 25;
    }

    // Create 2 real Node SDK producers with generous retry/timeout settings.
    const sdkClients = [0, 1].map((idx) =>
      createDevToolsClient({
        mode: "full",
        collectorUrl: collector.baseUrl,
        producerToken: collector.producerToken,
        producerId: `prod_conc_sdk_${idx}`,
        maxBatchEvents: 100,
        maxQueueEvents: 8192,
        flushIntervalMs: 30,
        requestTimeoutMs: 5000,
        shutdownTimeoutMs: 20_000,
        maxRetries: 5,
        gzip: true,
      }),
    );

    const startedAt = performance.now();
    const deadline = startedAt + durationSec * 1000;
    let stopWriters = false;
    let stopReaders = false;

    let httpSent = 0;
    let httpAccepted = 0;
    let httpErrors = 0;
    let sdkOffered = 0;
    let deletedRecordsTotal = 0;
    let deleteErrors = 0;
    let deletesCompleted = 0;

    let readerOk = 0;
    let reader503 = 0;
    let readerUnexpectedErr = 0;
    const readerLatMs = [];

    const peakEvents = sdkClients.map(() => 0);
    const peakBytes = sdkClients.map(() => 0);
    const activeReaders = new Set();
    let activeDelete = null;
    let lastDelete = null;
    let maxDeleteMs = 0;
    const elapsed = () => Number((performance.now() - startedAt).toFixed(1));

    // The SDK queues offers synchronously. A refused offer has no HTTP response
    // of its own. Keep its transport history separate from direct batch POSTs.
    const latest = {};
    const failures = [];
    const statusCounts = {};
    function observeResponse({ request, response }) {
      let source;
      if (request.path === "/v1/bdev/events") source = request.agent === agent ? "http_writer" : "sdk";
      else if (request.path === "/v1/admin/delete") source = "delete";
      else if (request.path.startsWith("/v1/admin/runs/")) source = "reader";
      else return;
      const status = response.statusCode;
      const key = source + ":" + status;
      statusCounts[key] = (statusCounts[key] ?? 0) + 1;
      latest[source] = {
        elapsed_ms: elapsed(), source, status_code: status,
        retry_after: response.headers["retry-after"] ?? null,
      };
      if (status !== 200) {
        failures.push(latest[source]);
        if (failures.length > 16) failures.shift();
      }
    }
    const responses = diagnosticsChannel.channel("http.client.response.finish");
    responses.subscribe(observeResponse);
    unsubscribe = () => responses.unsubscribe(observeResponse);

    async function healthSnapshot(route) {
      try {
        const res = await httpReq(collector.baseUrl + route, {
          headers: route === "/healthz" ? {} : { authorization: `Bearer ${collector.adminToken}` },
          agent: false, timeoutMs: 2000,
        });
        const result = { status_code: res.status, retry_after: res.headers["retry-after"] ?? null };
        if (res.status === 200) {
          const { ok, db_generation, retained_records, live_bytes, pending_deletion, wal_frames, loss_ledger } =
            JSON.parse(res.body);
          Object.assign(result, { ok, db_generation, retained_records, live_bytes, pending_deletion, wal_frames, loss_ledger });
        }
        return result;
      } catch (err) {
        return { error: err.code ?? err.name };
      }
    }

    async function diagnose(trigger, details) {
      // Freeze workload state before the status request can wait behind a delete.
      const walPath = path.join(dataDir, "bdev.sqlite-wal");
      const walBytes = fileSizeOrZero(walPath);
      const snapshot = {
        trigger, elapsed_ms: elapsed(), ...details,
        sdk_clients: sdkClients.map((client, i) => {
          const stats = client.stats();
          return {
            stats, dropped: sdkTotalDropped(stats),
            peak_queue_events: Math.max(peakEvents[i], stats.queueLength),
            peak_queue_bytes: Math.max(peakBytes[i], stats.queueBytes),
          };
        }),
        active_phase: {
          reader_targets: [...activeReaders], deletes_completed: deletesCompleted,
          active_delete: activeDelete && { ...activeDelete, elapsed_ms: elapsed() - activeDelete.start_ms },
          last_delete: lastDelete,
          // The collector exposes WAL size, not whether a checkpoint is executing.
          checkpoint_threshold_frames: checkpointFrames, wal_bytes_on_disk: walBytes,
          checkpoint_in_progress: null,
        },
        http: { latest: { ...latest }, counts: { ...statusCounts }, recent_failures: [...failures] },
      };
      [snapshot.healthz, snapshot.collector_status] = await Promise.all([
        healthSnapshot("/healthz"), healthSnapshot("/v1/admin/status"),
      ]);
      snapshot.active_phase.wal_bytes_after_health_probe = fileSizeOrZero(walPath);
      console.error("[concurrent_workload] DIAGNOSTICS " + JSON.stringify(snapshot));
    }

    // 2 direct HTTP batch producers.
    const httpWriterTasks = [0, 1].map((w) =>
      (async () => {
        const producerId = `prod_conc_http_${w}`;
        let seq = 1;
        let b = 0;
        while (!stopWriters && performance.now() < deadline) {
          const events = [];
          const runId = `run_conc_hw${w}_${b % 20}`;
          for (let j = 0; j < 50; j += 1) {
            const s = seq;
            seq += 1;
            events.push({
              contract_id: CONTRACT_ID,
              schema_version: SCHEMA_VERSION,
              event_id: `ev_chw_${w}_${s}`,
              producer_id: producerId,
              producer_seq: String(s),
              kind: "http.request",
              evidence_source: "localhost_request",
              completeness: "complete",
              time_unix_ns: (baseTimeNs + 50_000_000n + BigInt(w) * 10_000_000n + BigInt(s)).toString(),
              trace_id: traceHex(900_000 + w * 100_000 + b),
              span_id: spanHex(900_000 + w * 1_000_000 + s),
              trace_flags: "01",
              project_id: "proj_conc",
              run_id: runId,
              payload: { method: "GET", route: `/conc/hw/${w}`, status_code: 200, body_omitted: true, target_host: "localhost" },
            });
          }
          if (runId === writerRun) issued.push(...events);
          httpSent += 50;
          const ack = await postBatch(
            collector,
            {
              contract_id: CONTRACT_ID,
              schema_version: SCHEMA_VERSION,
              batch_id: `bchw_${w}_${b}`,
              producer_id: producerId,
              sent_unix_ns: (baseTimeNs + 50_000_000n + BigInt(seq)).toString(),
              events,
            },
            agent,
          );
          b += 1;
          if (ack.status === 200) {
            const accepted = JSON.parse(ack.body).accepted;
            assert.equal(accepted, 50, "HTTP batch must commit atomically");
            if (runId === writerRun) acked += accepted;
            httpAccepted += accepted;
          } else {
            httpErrors += 1;
          }
        }
      })(),
    );

    // 2 Node SDK producers emitting continuously.
    const sdkWriterTasks = sdkClients.map((client, idx) =>
      (async () => {
        let i = 0;
        while (!stopWriters && performance.now() < deadline) {
          for (let burst = 0; burst < 20; burst += 1) {
            const res = client.recordHttpRequest({
              run_id: `run_conc_sdk${idx}_${i % 10}`,
              project_id: "proj_conc",
              method: "POST",
              route: `/conc/sdk/${idx}/${i % 8}`,
              status_code: 200,
            });
            if (!res?.accepted) {
              stopWriters = stopReaders = true;
              const reason = res?.droppedReason ?? (res == null ? "no_sdk_result" : "unspecified");
              await diagnose("sdk_offer_rejected", {
                producer_idx: idx, event_index: i, producer_seq: res?.producer_seq ?? null,
                rejection_reason: reason,
              });
              assert.fail(`SDK producer ${idx} rejected offer ${res?.producer_seq ?? i}: ${reason}`);
            }
            sdkOffered += 1;
            i += 1;
          }
          const stats = client.stats();
          peakEvents[idx] = Math.max(peakEvents[idx], stats.queueLength);
          peakBytes[idx] = Math.max(peakBytes[idx], stats.queueBytes);
          await sleep(15);
        }
      })(),
    );

    // 1 concurrent scoped deleter cycling through disposable runs (mixing compact=false and compact=true).
    const deleteTask = (async () => {
      const intervalMs = Math.max(50, Math.floor((durationSec * 1000) / (disposableRunIds.length + 1)));
      for (let d = 0; d < disposableRunIds.length; d += 1) {
        if (stopWriters) break;
        await sleep(intervalMs);
        if (stopWriters) break;
        activeDelete = { run_id: disposableRunIds[d], compact_storage: d % 4 === 3, start_ms: elapsed() };
        const delRes = await httpReq(`${collector.baseUrl}/v1/admin/delete`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${collector.adminToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            run_id: disposableRunIds[d],
            force_unpin: true,
            compact_storage: activeDelete.compact_storage,
          }),
          agent,
          timeoutMs: 30_000,
        });
        const durationMs = Number((elapsed() - activeDelete.start_ms).toFixed(1));
        maxDeleteMs = Math.max(maxDeleteMs, durationMs);
        lastDelete = { ...activeDelete, duration_ms: durationMs, status_code: delRes.status };
        activeDelete = null;
        if (delRes.status === 200) {
          const parsed = JSON.parse(delRes.body);
          lastDelete.wal_truncated = parsed.wal_truncated;
          lastDelete.vacuum_ran = parsed.vacuum_ran;
          lastDelete.copy_compacted = parsed.copy_compacted;
          const runId = disposableRunIds[d];
          assert.equal(parsed.deleted_records, 25, `wrong deletion count for ${runId}`);
          deleted.add(runId);
          const { view } = await queryRunViewTimed(collector, runId, agent);
          assertDisposableView(view, runId, disposable.get(runId), true, true);
          deletedRecordsTotal += parsed.deleted_records;
          deletesCompleted += 1;
        } else {
          deleteErrors += 1;
        }
      }
    })();

    // 4 concurrent run_view readers continuously querying active + disposable runs!
    const readerTargets = [...persistent.keys(), writerRun, disposableRunIds[0]];
    const readerCounts = readerTargets.map(() => 0);
    let firstReaderError;
    const readerTasks = [0, 1, 2, 3].map((rIdx) =>
      (async () => {
        const targetRun = readerTargets[rIdx];
        while (!stopReaders) {
          const deletedAtDispatch = deleted.has(targetRun);
          const ackedAtDispatch = acked;
          activeReaders.add(targetRun);
          const t0 = performance.now();
          try {
            const res = await httpReq(`${collector.baseUrl}/v1/admin/runs/${encodeURIComponent(targetRun)}`, {
              method: "GET",
              headers: { authorization: `Bearer ${collector.adminToken}` },
              agent,
              timeoutMs: 15_000,
            });
            const dt = performance.now() - t0;
            if (res.status === 200) {
              const parsed = JSON.parse(res.body);
              if (persistent.has(targetRun)) {
                assertExactRunView(parsed, persistent.get(targetRun));
              } else if (targetRun === writerRun) {
                assertWriterView(parsed, targetRun, issued, ackedAtDispatch);
              } else {
                const deleteStarted = deleted.has(targetRun) || activeDelete?.run_id === targetRun;
                assertDisposableView(parsed, targetRun, disposable.get(targetRun), deletedAtDispatch, deleteStarted);
              }
              readerCounts[rIdx] += 1;
              readerOk += 1;
              readerLatMs.push(dt);
            } else if (res.status === 503) {
              reader503 += 1;
            } else {
              readerUnexpectedErr += 1;
            }
          } catch (err) {
            firstReaderError ??= err;
            readerUnexpectedErr += 1;
          } finally {
            activeReaders.delete(targetRun);
          }
          await sleep(5);
        }
      })(),
    );

    const writers = [...httpWriterTasks, ...sdkWriterTasks, deleteTask];
    try {
      await Promise.all(writers);
    } finally {
      // On failure, settle outstanding requests before tearing down their collector.
      stopWriters = true;
      await Promise.allSettled(writers);
      try {
        for (const client of sdkClients) await client.shutdown(20_000);
      } finally {
        stopReaders = true;
        await Promise.all(readerTasks);
      }
    }

    let sdkDroppedTotal = 0;
    let sdkSentEventsTotal = 0;
    let sdkAcceptedEventsTotal = 0;
    let sdkRejectedEventsTotal = 0;
    let sdkTransportErrorsTotal = 0;
    let sdkBatchesFailedTotal = 0;
    let sdkInternalErrors = 0;
    for (const client of sdkClients) {
      const s = client.stats();
      sdkDroppedTotal += sdkTotalDropped(s);
      sdkSentEventsTotal += s.eventsSent ?? 0;
      sdkAcceptedEventsTotal += s.acceptedEvents ?? 0;
      sdkRejectedEventsTotal += s.rejectedEvents;
      sdkTransportErrorsTotal += s.transportErrors ?? 0;
      sdkBatchesFailedTotal += s.batchesFailed ?? 0;
      sdkInternalErrors += s.internalErrors ?? 0;
    }

    const st = await getStatus(collector, agent);
    const evictedEvents = Number(st.loss_ledger.evicted_events);
    const seqGaps = Number(st.loss_ledger.sequence_gaps);
    const totalExpectedSent = seedAccepted + httpSent + sdkOffered;
    const totalExpectedAccepted = seedAccepted + httpAccepted + sdkOffered;

    try {
      assert.equal(httpErrors, 0, `concurrent HTTP writers saw ${httpErrors} errors`);
      assert.equal(deleteErrors, 0, `concurrent deleter saw ${deleteErrors} errors`);
      assert.equal(sdkDroppedTotal, 0, `SDK producers dropped ${sdkDroppedTotal} events`);
      assert.equal(sdkBatchesFailedTotal, 0, `SDK producers had ${sdkBatchesFailedTotal} failed batches`);
      assert.equal(sdkTransportErrorsTotal, 0, `SDK producers had ${sdkTransportErrorsTotal} transport errors`);
      assert.equal(sdkAcceptedEventsTotal, sdkOffered, `SDK acceptedEvents (${sdkAcceptedEventsTotal}) != offered (${sdkOffered})`);
      assert.equal(sdkInternalErrors, 0, `SDK producers saw ${sdkInternalErrors} internalErrors`);
      if (firstReaderError) throw firstReaderError;
      assert.ok(readerCounts.every((n) => n > 0), "each concurrent reader must succeed");
      assert.equal(readerUnexpectedErr, 0, `concurrent readers saw ${readerUnexpectedErr} unexpected failures`);
      assert.equal(reader503, 0, `concurrent readers saw ${reader503} 503 busy rejections under normal 4-reader load`);
      assert.ok(readerOk > 0, "concurrent readers must complete successful queries");
      assert.equal(deletesCompleted, disposableRunsCount, "all scoped deletes must complete");
      assert.equal(deletedRecordsTotal, 25 * disposableRunsCount);
      for (const [runId, spec] of persistent) {
        assertExactRunView((await queryRunViewTimed(collector, runId, agent)).view, spec);
      }
      assert.ok(acked > 0, "active reader must have a committed target");
      assertWriterView((await queryRunViewTimed(collector, writerRun, agent)).view, writerRun, issued, acked);
      assert.equal(seqGaps, 0, `concurrent workload left ${seqGaps} sequence gaps`);
      assert.equal(
        st.retained_records + evictedEvents + deletedRecordsTotal,
        totalExpectedAccepted,
        `conservation failed: retained(${st.retained_records}) + evicted(${evictedEvents}) + deleted(${deletedRecordsTotal}) != accepted(${totalExpectedAccepted})`,
      );
      assert.equal(totalExpectedAccepted, totalExpectedSent, "accepted must equal sent");
      assert.equal(sdkSentEventsTotal, sdkOffered, "SDK sent count must equal offers");
      assert.equal(sdkRejectedEventsTotal, 0, "SDK rejected events");
      assert.equal(Number(st.loss_ledger.rejected_events), 0, "collector rejected events");
      assert.equal(Number(st.loss_ledger.sdk_reported_drops), 0, "collector recorded SDK drops");
    } catch (err) {
      await diagnose("concurrent_assertion_failed", { assertion: err.message });
      throw err;
    }

    return {
      pass: true,
      duration_sec: durationSec,
      http_writers: 2,
      sdk_writers: 2,
      concurrent_readers: 4,
      total_sent: totalExpectedSent,
      total_accepted: totalExpectedAccepted,
      retained_records: st.retained_records,
      evicted_events: evictedEvents,
      deleted_records: deletedRecordsTotal,
      deletes_completed: deletesCompleted,
      delete_max_ms: maxDeleteMs,
      sdk_peak_queue_events: peakEvents,
      sdk_peak_queue_bytes: peakBytes,
      sdk_rejected_events: sdkRejectedEventsTotal,
      sdk_offered: sdkOffered,
      sdk_sent_events: sdkSentEventsTotal,
      sdk_dropped_events: sdkDroppedTotal,
      http_writer_errors: httpErrors,
      reader_ok_queries: readerOk,
      verified_reads_by_run: Object.fromEntries(readerTargets.map((id, i) => [id, readerCounts[i]])),
      reader_503_count: reader503,
      reader_unexpected_errors: readerUnexpectedErr,
      reader_latency_ms: summarize(readerLatMs),
      sequence_gaps: seqGaps,
    };
  } finally {
    unsubscribe?.();
    agent.destroy();
    if (collector) await stopCollectorGraceful(collector);
  }
}

async function cleanupAll(scratchRoot, keepTemp) {
  for (const s of Array.from(activeServers)) {
    await closeServer(s);
  }
  for (const child of Array.from(activeChildren)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore already exited child.
    }
    activeChildren.delete(child);
  }
  if (!keepTemp && scratchRoot && fs.existsSync(scratchRoot)) {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bdev-p3-bench-"));

  const onSignal = async () => {
    await cleanupAll(scratchRoot, false);
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const binPath = await ensureReleaseBinary(opts, scratchRoot);
    if (opts.profileBurstSeconds > 0) {
      const res = await runSingleBurstRep(binPath, path.join(scratchRoot, "profile_burst"), {
        warmupSec: 3,
        measureSec: opts.profileBurstSeconds,
      });
      console.log(JSON.stringify({ profile_burst: res }, null, 2));
      return;
    }

    const report = {
      schema: "bdev.phase3-perf-gate/v1",
      mode: opts.mode,
      timestamp_utc: new Date().toISOString(),
      platform: {
        os: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        memory_gib: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
        node_version: process.version,
      },
      suites: {},
      all_passed: false,
    };

    const suiteRunners = {
      run_view_115k: () => runSuiteRunView115k(binPath, opts.mode, scratchRoot),
      startup_open_49k: () => runSuiteStartupOpen49k(binPath, opts.mode, scratchRoot),
      ingest_sustained: () => runSuiteIngestSustained(binPath, opts.compareBinary, opts.mode, scratchRoot),
      producer_history_growth: () => runSuiteProducerHistoryGrowth(binPath, opts.mode, scratchRoot),
      retention_churn: () => runSuiteRetentionChurn(binPath, opts.mode, scratchRoot),
      sdk_overhead: () => runSuiteSdkOverhead(binPath, opts.mode, scratchRoot),
      concurrent_workload: () => runSuiteConcurrentWorkload(binPath, opts.mode, scratchRoot),
    };

    const tAll = performance.now();
    for (const name of opts.suites) {
      const t0 = performance.now();
      console.log(`[bench] running suite: ${name} (${opts.mode})...`);
      const res = await suiteRunners[name]();
      res.suite_elapsed_sec = Number(((performance.now() - t0) / 1000).toFixed(2));
      report.suites[name] = res;
      console.log(`[bench] PASS ${name} (${res.suite_elapsed_sec}s)`);
    }

    report.total_elapsed_sec = Number(((performance.now() - tAll) / 1000).toFixed(2));
    report.all_passed = Object.values(report.suites).every((s) => s && s.pass === true);

    if (opts.outJson) {
      fs.mkdirSync(path.dirname(path.resolve(opts.outJson)), { recursive: true });
      fs.writeFileSync(opts.outJson, JSON.stringify(report, null, 2) + "\n", "utf8");
      console.log(`[bench] wrote JSON report to ${opts.outJson}`);
    }

    console.log(JSON.stringify(report, null, 2));
    assert.equal(report.all_passed, true, "one or more performance gate suites failed");
  } finally {
    await cleanupAll(scratchRoot, opts.keepTemp);
  }
}

main().catch((err) => {
  console.error("[bench] FAILED:", err);
  process.exit(1);
});
