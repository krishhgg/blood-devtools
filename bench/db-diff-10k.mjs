#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createDevToolsClient, createSqliteInspector } from "../sdk/node/src/index.mjs";
import { createPostgresInspector } from "../sdk/node-pg/src/index.mjs";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const requireFromNodePg = createRequire(new URL("../sdk/node-pg/package.json", import.meta.url));
const pg = requireFromNodePg("pg");

const EPHEMERAL_DB_PREFIX = "bdev_pg_test_";
const VALID_ENGINES = ["sqlite", "postgres"];

function parseArgs(argv) {
  const opts = {
    mode: "full",
    runs: null,
    rows: null,
    engines: ["sqlite", "postgres"],
    binary: process.env.BDEV_BINARY || null,
    outJson: null,
    includeRunView: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--smoke") {
      opts.mode = "smoke";
    } else if (a === "--full") {
      opts.mode = "full";
    } else if (a === "--include-run-view") {
      opts.includeRunView = true;
    } else if (a === "--runs") {
      opts.runs = Number(argv[++i]);
    } else if (a.startsWith("--runs=")) {
      opts.runs = Number(a.slice("--runs=".length));
    } else if (a === "--rows") {
      opts.rows = Number(argv[++i]);
    } else if (a.startsWith("--rows=")) {
      opts.rows = Number(a.slice("--rows=".length));
    } else if (a === "--engines") {
      opts.engines = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a.startsWith("--engines=")) {
      opts.engines = a
        .slice("--engines=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === "--binary") {
      opts.binary = argv[++i];
    } else if (a.startsWith("--binary=")) {
      opts.binary = a.slice("--binary=".length);
    } else if (a === "--out-json") {
      opts.outJson = argv[++i];
    } else if (a.startsWith("--out-json=")) {
      opts.outJson = a.slice("--out-json=".length);
    } else if (a === "-h" || a === "--help") {
      console.log(`Usage: node bench/db-diff-10k.mjs [options]

Options:
  --full                    10,000 rows, N=5 alternating runs (default)
  --smoke                   1,000 rows, N=1 fast CI smoke check
  --runs <N>                Override repetition count per engine (default 5 full / 1 smoke)
  --rows <N>                Override mutated row count (multiple of 10, default 10000 / 1000)
  --engines <list>          Comma-separated engines: sqlite,postgres (default)
  --binary <path>           Prebuilt bdev-devtools binary (or env BDEV_BINARY)
  --out-json <path>         Write structured JSON report to path
  --include-run-view        Also query GET /v1/admin/runs/<run_id> (O(K^2) on large single-tx runs)
`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }

  if (opts.runs === null) {
    opts.runs = opts.mode === "smoke" ? 1 : 5;
  }
  if (opts.rows === null) {
    opts.rows = opts.mode === "smoke" ? 1_000 : 10_000;
  }
  assert.ok(Number.isInteger(opts.runs) && opts.runs >= 1, `--runs must be an integer >= 1 (got ${opts.runs})`);
  assert.ok(
    Number.isInteger(opts.rows) && opts.rows >= 10 && opts.rows % 10 === 0,
    `--rows must be a positive multiple of 10 (got ${opts.rows})`,
  );
  assert.ok(opts.engines.length >= 1, "--engines must specify at least one engine");
  for (const e of opts.engines) {
    assert.ok(VALID_ENGINES.includes(e), `Unknown engine '${e}'. Expected sqlite or postgres`);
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

async function resolveBloodVersion() {
  try {
    const { stdout } = await execFileAsync(resolveBloodBinary(), ["--version"], {
      cwd: REPO_ROOT,
      timeout: 10_000,
    });
    return stdout.trim();
  } catch {
    return "unknown";
  }
}

async function ensureBinary(opts, scratchRoot) {
  if (opts.binary) {
    assert.ok(fs.existsSync(opts.binary), `Specified --binary does not exist: ${opts.binary}`);
    return {
      binPath: path.resolve(opts.binary),
      buildMode: "external_binary",
    };
  }
  const outBin = path.join(scratchRoot, "bdev-devtools-release");
  const buildDb = path.join(scratchRoot, "blood-db-diff-10k.db");
  const bloodBin = resolveBloodBinary();
  await execFileAsync(bloodBin, ["build", "--release", "bdev.app.main", "--db", buildDb, "-o", outBin], {
    cwd: REPO_ROOT,
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(fs.existsSync(outBin), "Release binary build did not produce output file");
  return {
    binPath: outBin,
    buildMode: "release",
  };
}

function resolveBasePgConfig(env = process.env) {
  if (typeof env.DATABASE_URL === "string" && env.DATABASE_URL.trim().length > 0) {
    const parsed = new URL(env.DATABASE_URL.trim());
    return {
      host: parsed.hostname || "127.0.0.1",
      port: parsed.port ? Number(parsed.port) : 5432,
      user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      database: parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.slice(1) : "postgres",
    };
  }
  return {
    host: env.PGHOST || "127.0.0.1",
    port: env.PGPORT ? Number(env.PGPORT) : 5432,
    user: env.PGUSER || undefined,
    password: env.PGPASSWORD || undefined,
    database: env.PGDATABASE || "postgres",
  };
}

async function createEphemeralPgDatabase(env = process.env) {
  const base = resolveBasePgConfig(env);
  const dbName = `${EPHEMERAL_DB_PREFIX}${randomBytes(6).toString("hex")}`;
  const adminClient = new pg.Client({ ...base, database: "postgres" });
  await adminClient.connect();
  let serverVersion = "";
  try {
    const verNumRes = await adminClient.query("SHOW server_version_num");
    const verNum = Number(verNumRes.rows[0]?.server_version_num ?? 0);
    if (verNum < 160000) {
      throw new Error(`Expected PostgreSQL 16+, got server_version_num=${verNum}`);
    }
    const verRes = await adminClient.query("SHOW server_version");
    serverVersion = String(verRes.rows[0]?.server_version ?? "");
    await adminClient.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await adminClient.end();
  }

  let dropped = false;
  async function drop() {
    if (dropped) return;
    dropped = true;
    if (!dbName.startsWith(EPHEMERAL_DB_PREFIX)) {
      throw new Error(`Refusing to drop non-ephemeral database: ${dbName}`);
    }
    const dropClient = new pg.Client({ ...base, database: "postgres" });
    await dropClient.connect();
    try {
      await dropClient.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } finally {
      await dropClient.end();
    }
  }

  return {
    dbName,
    dbConfig: { ...base, database: dbName },
    serverVersion,
    drop,
  };
}

function summarize(values) {
  const s = values.slice().sort((a, b) => a - b);
  if (s.length === 0) {
    return { n: 0, median: 0, min: 0, max: 0, p95: 0, mean: 0 };
  }
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  const p95Idx = Math.min(s.length - 1, Math.max(0, Math.ceil(0.95 * s.length) - 1));
  const mean = s.reduce((acc, v) => acc + v, 0) / s.length;
  return {
    n: s.length,
    median: Number(median.toFixed(3)),
    min: Number(s[0].toFixed(3)),
    max: Number(s[s.length - 1].toFixed(3)),
    p95: Number(s[p95Idx].toFixed(3)),
    mean: Number(mean.toFixed(3)),
  };
}

function httpReq(urlStr, { method = "GET", headers = {}, body = null, agent = undefined, timeoutMs = 60_000 } = {}) {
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
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms: ${method} ${urlStr}`)));
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForFile(filePath, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, "utf8").trim();
      if (text.length > 0) return text;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for readiness file: ${filePath}`);
}

async function startCollector(binPath, dataDir, readyFile) {
  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(
    binPath,
    [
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
      "--max-live-bytes",
      "536870912",
      "--max-queue-events",
      "32768",
      "--max-queue-bytes",
      "67108864",
      "--max-batch-events",
      "1000",
      "--max-batch-bytes",
      "4194304",
      "--wal-checkpoint-frames",
      "65536",
    ],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => {
    stdout += c.toString("utf8");
  });
  child.stderr.on("data", (c) => {
    stderr += c.toString("utf8");
  });

  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  let readyText;
  try {
    readyText = await Promise.race([
      waitForFile(readyFile, 30_000),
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
  }

  const ready = JSON.parse(readyText);
  assert.equal(ready.ready, true);
  const baseUrl = `http://${ready.listen_addr}`;
  const producerToken = fs.readFileSync(path.join(dataDir, "producer.token"), "utf8").trim();
  const adminToken = fs.readFileSync(path.join(dataDir, "admin.token"), "utf8").trim();

  return {
    child,
    baseUrl,
    producerToken,
    adminToken,
    exitPromise,
  };
}

async function stopCollector(collector) {
  if (!collector) return;
  try {
    await httpReq(`${collector.baseUrl}/v1/admin/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${collector.adminToken}` },
      agent: false,
      timeoutMs: 15_000,
    });
  } catch {
    try {
      collector.child.kill("SIGTERM");
    } catch {
      // Ignore already exited child.
    }
  }
  const ex = await Promise.race([
    collector.exitPromise,
    new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          collector.child.kill("SIGKILL");
        } catch {
          // Ignore already exited child.
        }
        resolve(collector.exitPromise);
      }, 15_000);
      t.unref();
    }),
  ]);
  assert.equal(ex.code, 0, `Collector shutdown exited with code=${ex.code}, signal=${ex.signal}`);
}

async function queryAndVerifyRun({
  collector,
  runId,
  engine,
  expectedRows,
  insertCount,
  updateCount,
  deleteCount,
  expectedDbQueries,
  includeRunView,
  agent,
}) {
  const expectedTotalEvents = expectedRows + expectedDbQueries + 1;

  // Phase 4a: Paginated event inspection verifying every db.change row, unique PK digest, and op count.
  const tEvents0 = performance.now();
  let cursor = null;
  let pagesFetched = 0;
  let changeTotal = 0;
  let insSeen = 0;
  let updSeen = 0;
  let delSeen = 0;
  let txSeen = 0;
  let querySeen = 0;
  const uniquePkDigests = new Set();

  for (let guard = 0; guard < 100; guard += 1) {
    const qs = cursor
      ? `run_id=${encodeURIComponent(runId)}&limit=1000&cursor=${encodeURIComponent(cursor)}`
      : `run_id=${encodeURIComponent(runId)}&limit=1000`;
    const evResp = await httpReq(`${collector.baseUrl}/v1/admin/events?${qs}`, {
      headers: { authorization: `Bearer ${collector.adminToken}` },
      agent,
    });
    assert.equal(evResp.status, 200, `GET /v1/admin/events?${qs} failed: ${evResp.body}`);
    const page = JSON.parse(evResp.body);
    pagesFetched += 1;

    for (const row of page.events) {
      const rec = row.record;
      assert.equal(rec.run_id, runId, `Unexpected run_id on stored event: ${rec.run_id}`);
      if (rec.kind === "db.change") {
        assert.equal(rec.payload.engine, engine);
        assert.equal(rec.payload.table, "items");
        assert.equal(rec.durability, "committed");
        assert.match(rec.payload.primary_key_digest, /^sha256:[0-9a-f]{64}$/);
        uniquePkDigests.add(rec.payload.primary_key_digest);
        changeTotal += 1;
        if (rec.payload.operation === "insert") insSeen += 1;
        else if (rec.payload.operation === "update") updSeen += 1;
        else if (rec.payload.operation === "delete") delSeen += 1;
      } else if (rec.kind === "db.tx") {
        assert.equal(rec.durability, "committed");
        assert.equal(rec.completeness, "complete");
        assert.equal(rec.payload.affected_row_count, expectedRows);
        txSeen += 1;
      } else if (rec.kind === "db.query") {
        querySeen += 1;
      }
    }

    if (!page.next_cursor) {
      break;
    }
    cursor = page.next_cursor;
  }
  const queryEventsPaginatedMs = performance.now() - tEvents0;

  assert.equal(changeTotal, expectedRows, `Expected ${expectedRows} db.change rows, got ${changeTotal}`);
  assert.equal(
    uniquePkDigests.size,
    expectedRows,
    `Expected ${expectedRows} unique PK digests, got ${uniquePkDigests.size}`,
  );
  assert.equal(insSeen, insertCount, `Expected ${insertCount} insert rows, got ${insSeen}`);
  assert.equal(updSeen, updateCount, `Expected ${updateCount} update rows, got ${updSeen}`);
  assert.equal(delSeen, deleteCount, `Expected ${deleteCount} delete rows, got ${delSeen}`);
  assert.equal(txSeen, 1, `Expected 1 db.tx event, got ${txSeen}`);
  assert.equal(querySeen, expectedDbQueries, `Expected ${expectedDbQueries} db.query events, got ${querySeen}`);

  // Phase 4b: Run summary index inspection (GET /v1/admin/runs).
  const tRunsList0 = performance.now();
  const runsResp = await httpReq(`${collector.baseUrl}/v1/admin/runs?limit=50`, {
    headers: { authorization: `Bearer ${collector.adminToken}` },
    agent,
  });
  const queryRunsListMs = performance.now() - tRunsList0;
  assert.equal(runsResp.status, 200, `GET /v1/admin/runs failed: ${runsResp.body}`);
  const runsPage = JSON.parse(runsResp.body);
  const runSummary = runsPage.runs.find((r) => r.run_id === runId);
  assert.ok(runSummary, `GET /v1/admin/runs missing summary for ${runId}`);
  assert.equal(runSummary.record_count, expectedTotalEvents);

  let queryRunViewMs = 0;
  let sqlRowsFetched = null;
  if (includeRunView) {
    const tRunView0 = performance.now();
    const rvResp = await httpReq(`${collector.baseUrl}/v1/admin/runs/${encodeURIComponent(runId)}`, {
      headers: { authorization: `Bearer ${collector.adminToken}` },
      agent,
      timeoutMs: 300_000,
    });
    queryRunViewMs = performance.now() - tRunView0;
    assert.equal(rvResp.status, 200, `GET /v1/admin/runs/${runId} failed: ${rvResp.body}`);
    const runView = JSON.parse(rvResp.body);
    assert.equal(runView.truncated_by_slice_limit, false, "run_view must not truncate");
    assert.equal(runView.attributed_events.length, expectedTotalEvents);
    assert.equal(runView.transactions.length, 1);
    assert.equal(runView.transactions[0].writer_known, true);
    sqlRowsFetched = runView.sql_rows_fetched;
  }

  // Confirm collector status conservation and zero losses.
  const statusResp = await httpReq(`${collector.baseUrl}/v1/admin/status`, {
    headers: { authorization: `Bearer ${collector.adminToken}` },
    agent,
  });
  assert.equal(statusResp.status, 200);
  const statusJson = JSON.parse(statusResp.body);
  assert.equal(statusJson.retained_records, expectedTotalEvents);
  assert.equal(String(statusJson.loss_ledger.rejected_events), "0");
  assert.equal(String(statusJson.loss_ledger.sequence_gaps), "0");
  assert.equal(String(statusJson.loss_ledger.sdk_reported_drops), "0");

  return {
    queryRunsListMs,
    queryRunViewMs,
    queryEventsPaginatedMs,
    queryInspectMs: queryEventsPaginatedMs + queryRunsListMs + queryRunViewMs,
    pagesFetched,
    sqlRowsFetched,
  };
}

function assertZeroSdkDrops(sdkStats) {
  assert.equal(sdkStats.droppedQueueFull, 0, `SDK droppedQueueFull=${sdkStats.droppedQueueFull}`);
  assert.equal(sdkStats.droppedQueueBytes, 0, `SDK droppedQueueBytes=${sdkStats.droppedQueueBytes}`);
  assert.equal(sdkStats.droppedOversized, 0, `SDK droppedOversized=${sdkStats.droppedOversized}`);
  assert.equal(sdkStats.droppedTransport, 0, `SDK droppedTransport=${sdkStats.droppedTransport}`);
  assert.equal(sdkStats.rejectedEvents, 0, `SDK rejectedEvents=${sdkStats.rejectedEvents}`);
  assert.equal(sdkStats.transportErrors, 0, `SDK transportErrors=${sdkStats.transportErrors}`);
  assert.equal(sdkStats.internalErrors, 0, `SDK internalErrors=${sdkStats.internalErrors}`);
}

async function runSqliteIteration({
  binPath,
  iterDir,
  roundIdx,
  rows,
  insertCount,
  updateCount,
  deleteCount,
  includeRunView,
}) {
  const existingCount = updateCount + deleteCount;
  const dataDir = path.join(iterDir, "collector-data");
  const readyFile = path.join(iterDir, "ready.json");
  const appDbPath = path.join(iterDir, "bench.sqlite");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });

  let collector = null;
  let db = null;
  let sdkClient = null;

  try {
    collector = await startCollector(binPath, dataDir, readyFile);
    db = new DatabaseSync(appDbPath);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    const sqliteVersion = String(db.prepare("SELECT sqlite_version() AS v").get().v);
    db.exec(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY NOT NULL,
        bucket TEXT NOT NULL,
        payload_tag TEXT NOT NULL,
        amount INTEGER NOT NULL
      );
    `);

    // Pre-seed rows to be updated and deleted outside the measured transaction.
    db.exec("BEGIN IMMEDIATE");
    db.exec(`
      WITH RECURSIVE cnt(x) AS (
        VALUES(1)
        UNION ALL
        SELECT x + 1 FROM cnt WHERE x < ${existingCount}
      )
      INSERT INTO items (id, bucket, payload_tag, amount)
      SELECT x, 'seed', 'seed_' || x, x FROM cnt
    `);
    db.exec("COMMIT");

    sdkClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.baseUrl,
      producerToken: collector.producerToken,
      projectId: "proj_bench_10k",
      flushIntervalMs: 0,
      maxQueueEvents: 65_536,
      maxQueueBytes: 64 * 1024 * 1024,
      maxBatchEvents: 500,
      maxBatchBytes: 2 * 1024 * 1024,
      requestTimeoutMs: 30_000,
      shutdownTimeoutMs: 30_000,
      gzip: true,
    });

    const inspector = createSqliteInspector(db, {
      client: sdkClient,
      mode: "sqlite_changeset",
      beginMode: "IMMEDIATE",
    });

    const runId = `run_bench_sq_r${roundIdx}`;
    const traceId = `1000000000000000000000000000${String(roundIdx + 1).padStart(4, "0")}`;
    const spanId = `100000000000${String(roundIdx + 1).padStart(4, "0")}`;

    let tDmlStart = 0;
    let tDmlEnd = 0;
    let tBeforeCommit = 0;
    let tCommitStart = 0;
    let tCommitEnd = 0;
    let rawChangesetBytes = 0;

    const tWallStart = performance.now();
    const txRes = await sdkClient.withContext(
      { run_id: runId, request_id: `req_sq_${roundIdx}`, trace_id: traceId, span_id: spanId },
      () =>
        inspector.transaction(
          (tx) => {
            tDmlStart = performance.now();
            tx.exec(`
              WITH RECURSIVE cnt(x) AS (
                VALUES(${existingCount + 1})
                UNION ALL
                SELECT x + 1 FROM cnt WHERE x < ${existingCount + insertCount}
              )
              INSERT INTO items (id, bucket, payload_tag, amount)
              SELECT x, 'ins', 'tag_' || x, x * 10 FROM cnt
            `);
            tx.exec(`UPDATE items SET bucket = 'upd', amount = amount + 1 WHERE id BETWEEN 1 AND ${updateCount}`);
            tx.exec(`DELETE FROM items WHERE id BETWEEN ${updateCount + 1} AND ${existingCount}`);
            tDmlEnd = performance.now();
          },
          {
            beforeCommit({ rawChangeset }) {
              tBeforeCommit = performance.now();
              rawChangesetBytes = rawChangeset ? rawChangeset.byteLength : 0;
            },
            commitExecutor(conn, sql) {
              tCommitStart = performance.now();
              conn.exec(sql);
              tCommitEnd = performance.now();
            },
          },
        ),
    );
    const tAfterTx = performance.now();

    assert.equal(txRes.durability, "committed");
    assert.equal(txRes.completeness, "complete");
    assert.equal(txRes.sessionChanges.length, rows);

    const tIngestStart = performance.now();
    const flushRes = await sdkClient.flush(120_000);
    const tIngestEnd = performance.now();
    assert.equal(flushRes.ok, true, "SQLite SDK flush failed");

    const sdkStats = sdkClient.stats();
    assertZeroSdkDrops(sdkStats);

    const queryRes = await queryAndVerifyRun({
      collector,
      runId,
      engine: "sqlite",
      expectedRows: rows,
      insertCount,
      updateCount,
      deleteCount,
      expectedDbQueries: 3,
      includeRunView,
      agent,
    });
    const tWallEnd = performance.now();

    const dmlMs = tDmlEnd - tDmlStart;
    const precommitExtractMs = tBeforeCommit - tDmlEnd;
    const commitMs = tCommitEnd - tCommitStart;
    const decodeEnqueueMs = tAfterTx - tCommitEnd;
    const dbWriteMs = dmlMs + commitMs;
    const captureDecodeMs = precommitExtractMs + decodeEnqueueMs;
    const ingestMs = tIngestEnd - tIngestStart;
    const totalE2eMs = tWallEnd - tWallStart;

    return {
      round: roundIdx,
      engine: "sqlite",
      sqliteVersion,
      rows,
      raw_changeset_bytes: rawChangesetBytes,
      batches_sent: sdkStats.batchesSent,
      serialized_bytes: sdkStats.serializedBytes,
      compressed_bytes: sdkStats.compressedBytes,
      db_write_ms: Number(dbWriteMs.toFixed(3)),
      dml_ms: Number(dmlMs.toFixed(3)),
      commit_ms: Number(commitMs.toFixed(3)),
      capture_decode_ms: Number(captureDecodeMs.toFixed(3)),
      precommit_extract_ms: Number(precommitExtractMs.toFixed(3)),
      decode_enqueue_ms: Number(decodeEnqueueMs.toFixed(3)),
      ingest_ms: Number(ingestMs.toFixed(3)),
      query_inspect_ms: Number(queryRes.queryInspectMs.toFixed(3)),
      query_runs_list_ms: Number(queryRes.queryRunsListMs.toFixed(3)),
      query_run_view_ms: Number(queryRes.queryRunViewMs.toFixed(3)),
      query_events_paginated_ms: Number(queryRes.queryEventsPaginatedMs.toFixed(3)),
      total_e2e_ms: Number(totalE2eMs.toFixed(3)),
      rows_per_sec: Number((rows / (totalE2eMs / 1000)).toFixed(1)),
      sql_rows_fetched: queryRes.sqlRowsFetched,
      pages_fetched: queryRes.pagesFetched,
    };
  } finally {
    agent.destroy();
    await sdkClient?.shutdown(5_000).catch(() => {});
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
    await stopCollector(collector).catch(() => {});
  }
}

async function runPostgresIteration({
  binPath,
  iterDir,
  roundIdx,
  rows,
  insertCount,
  updateCount,
  deleteCount,
  includeRunView,
}) {
  const existingCount = updateCount + deleteCount;
  const dataDir = path.join(iterDir, "collector-data");
  const readyFile = path.join(iterDir, "ready.json");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });

  let collector = null;
  let ephemeralPg = null;
  let pool = null;
  let sdkClient = null;

  try {
    collector = await startCollector(binPath, dataDir, readyFile);
    ephemeralPg = await createEphemeralPgDatabase();
    pool = new pg.Pool({ ...ephemeralPg.dbConfig, max: 2 });

    await pool.query(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        bucket TEXT NOT NULL,
        payload_tag TEXT NOT NULL,
        amount INTEGER NOT NULL
      );
    `);

    // Pre-seed rows before installing triggers so seeding is outside the measured diff transaction.
    await pool.query(
      `INSERT INTO items (id, bucket, payload_tag, amount)
       SELECT g, 'seed', 'seed_' || g, g
       FROM generate_series(1, $1) AS g`,
      [existingCount],
    );

    sdkClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.baseUrl,
      producerToken: collector.producerToken,
      projectId: "proj_bench_10k",
      flushIntervalMs: 0,
      maxQueueEvents: 65_536,
      maxQueueBytes: 64 * 1024 * 1024,
      maxBatchEvents: 500,
      maxBatchBytes: 2 * 1024 * 1024,
      requestTimeoutMs: 30_000,
      shutdownTimeoutMs: 30_000,
      gzip: true,
    });

    let tBeforeCommit = 0;
    let tJournalReadStart = 0;
    let tJournalReadEnd = 0;
    let journalRowsCount = 0;

    const inspector = createPostgresInspector({
      client: sdkClient,
      pool,
      hooks: {
        onBeforeCommit() {
          tBeforeCommit = performance.now();
        },
        async onReadJournal({ defaultRead }) {
          tJournalReadStart = performance.now();
          const res = await defaultRead();
          tJournalReadEnd = performance.now();
          journalRowsCount = res.rows.length;
          return res;
        },
      },
    });
    await inspector.install();
    const trackRes = await inspector.trackTable({ table: "items" });
    assert.equal(trackRes.tracked, true);

    const runId = `run_bench_pg_r${roundIdx}`;
    const traceId = `2000000000000000000000000000${String(roundIdx + 1).padStart(4, "0")}`;
    const spanId = `200000000000${String(roundIdx + 1).padStart(4, "0")}`;

    const tWallStart = performance.now();
    await sdkClient.withContext(
      { run_id: runId, request_id: `req_pg_${roundIdx}`, trace_id: traceId, span_id: spanId },
      () =>
        inspector.withTransaction(async (conn) => {
          await conn.query(
            `INSERT INTO items (id, bucket, payload_tag, amount)
             SELECT g, 'ins', 'tag_' || g, g * 10
             FROM generate_series($1::int, $2::int) AS g`,
            [existingCount + 1, existingCount + insertCount],
          );
          await conn.query(
            `UPDATE items SET bucket = 'upd', amount = amount + 1 WHERE id BETWEEN 1 AND $1`,
            [updateCount],
          );
          await conn.query(
            `DELETE FROM items WHERE id BETWEEN $1 AND $2`,
            [updateCount + 1, existingCount],
          );
        }),
    );
    const tAfterTx = performance.now();

    assert.equal(journalRowsCount, rows, `Expected ${rows} PG tx_journal rows, got ${journalRowsCount}`);

    const tIngestStart = performance.now();
    const flushRes = await sdkClient.flush(120_000);
    const tIngestEnd = performance.now();
    assert.equal(flushRes.ok, true, "PostgreSQL SDK flush failed");

    const sdkStats = sdkClient.stats();
    assertZeroSdkDrops(sdkStats);

    const queryRes = await queryAndVerifyRun({
      collector,
      runId,
      engine: "postgres",
      expectedRows: rows,
      insertCount,
      updateCount,
      deleteCount,
      expectedDbQueries: 5,
      includeRunView,
      agent,
    });
    const tWallEnd = performance.now();

    const dmlAndTriggersMs = tBeforeCommit - tWallStart;
    const commitMs = tJournalReadStart - tBeforeCommit;
    const journalReadMs = tJournalReadEnd - tJournalReadStart;
    const enqueueMs = tAfterTx - tJournalReadEnd;
    const dbWriteMs = dmlAndTriggersMs + commitMs;
    const captureDecodeMs = journalReadMs + enqueueMs;
    const ingestMs = tIngestEnd - tIngestStart;
    const totalE2eMs = tWallEnd - tWallStart;

    return {
      round: roundIdx,
      engine: "postgres",
      postgresVersion: ephemeralPg.serverVersion,
      rows,
      journal_rows: journalRowsCount,
      batches_sent: sdkStats.batchesSent,
      serialized_bytes: sdkStats.serializedBytes,
      compressed_bytes: sdkStats.compressedBytes,
      db_write_ms: Number(dbWriteMs.toFixed(3)),
      dml_and_triggers_ms: Number(dmlAndTriggersMs.toFixed(3)),
      commit_ms: Number(commitMs.toFixed(3)),
      capture_decode_ms: Number(captureDecodeMs.toFixed(3)),
      journal_read_ms: Number(journalReadMs.toFixed(3)),
      enqueue_ms: Number(enqueueMs.toFixed(3)),
      ingest_ms: Number(ingestMs.toFixed(3)),
      query_inspect_ms: Number(queryRes.queryInspectMs.toFixed(3)),
      query_runs_list_ms: Number(queryRes.queryRunsListMs.toFixed(3)),
      query_run_view_ms: Number(queryRes.queryRunViewMs.toFixed(3)),
      query_events_paginated_ms: Number(queryRes.queryEventsPaginatedMs.toFixed(3)),
      total_e2e_ms: Number(totalE2eMs.toFixed(3)),
      rows_per_sec: Number((rows / (totalE2eMs / 1000)).toFixed(1)),
      sql_rows_fetched: queryRes.sqlRowsFetched,
      pages_fetched: queryRes.pagesFetched,
    };
  } finally {
    agent.destroy();
    await sdkClient?.shutdown(5_000).catch(() => {});
    await pool?.end().catch(() => {});
    await ephemeralPg?.drop().catch(() => {});
    await stopCollector(collector).catch(() => {});
  }
}

function summarizeEngineRuns(engineName, runs) {
  const dbWrite = summarize(runs.map((r) => r.db_write_ms));
  const captureDecode = summarize(runs.map((r) => r.capture_decode_ms));
  const ingest = summarize(runs.map((r) => r.ingest_ms));
  const queryInspect = summarize(runs.map((r) => r.query_inspect_ms));
  const totalE2e = summarize(runs.map((r) => r.total_e2e_ms));
  const rowsPerSec = summarize(runs.map((r) => r.rows_per_sec));

  const denom = totalE2e.median > 0 ? totalE2e.median : 1;
  const shares = {
    db_write_pct: Number(((dbWrite.median / denom) * 100).toFixed(1)),
    capture_decode_pct: Number(((captureDecode.median / denom) * 100).toFixed(1)),
    ingest_pct: Number(((ingest.median / denom) * 100).toFixed(1)),
    query_inspect_pct: Number(((queryInspect.median / denom) * 100).toFixed(1)),
  };

  const phaseEntries = [
    { key: "db_write", median: dbWrite.median, pct: shares.db_write_pct },
    { key: "capture_decode", median: captureDecode.median, pct: shares.capture_decode_pct },
    { key: "ingest", median: ingest.median, pct: shares.ingest_pct },
    { key: "query_inspect", median: queryInspect.median, pct: shares.query_inspect_pct },
  ].sort((a, b) => b.median - a.median);

  const top = phaseEntries[0];
  const mechanismByPhase = {
    db_write:
      engineName === "postgres"
        ? "PostgreSQL DML execution plus per-row PL/pgSQL audit trigger writes into _bdev_audit.tx_journal and WAL commit"
        : "SQLite WAL DML execution and PRAGMA synchronous=FULL commit",
    capture_decode:
      engineName === "postgres"
        ? "SELECT from _bdev_audit.tx_journal and SDK db.change envelope construction"
        : "Pre-commit sqlite3session changeset materialization, JS binary changeset decode, and SDK db.change envelope construction",
    ingest:
      "SDK batch JSON serialization/gzip, loopback HTTP POST, and single-writer collector SQLite WAL persistence with PRAGMA synchronous=FULL",
    query_inspect:
      "Paginated /v1/admin/events JSON inspection across all mutated rows plus /v1/admin/runs index lookup",
  };

  const detailPhases =
    engineName === "sqlite"
      ? {
          dml_ms: summarize(runs.map((r) => r.dml_ms)),
          commit_ms: summarize(runs.map((r) => r.commit_ms)),
          precommit_extract_ms: summarize(runs.map((r) => r.precommit_extract_ms)),
          decode_enqueue_ms: summarize(runs.map((r) => r.decode_enqueue_ms)),
          query_events_paginated_ms: summarize(runs.map((r) => r.query_events_paginated_ms)),
          query_runs_list_ms: summarize(runs.map((r) => r.query_runs_list_ms)),
          ...(runs.some((r) => r.query_run_view_ms > 0)
            ? { query_run_view_ms: summarize(runs.map((r) => r.query_run_view_ms)) }
            : {}),
        }
      : {
          dml_and_triggers_ms: summarize(runs.map((r) => r.dml_and_triggers_ms)),
          commit_ms: summarize(runs.map((r) => r.commit_ms)),
          journal_read_ms: summarize(runs.map((r) => r.journal_read_ms)),
          enqueue_ms: summarize(runs.map((r) => r.enqueue_ms)),
          query_events_paginated_ms: summarize(runs.map((r) => r.query_events_paginated_ms)),
          query_runs_list_ms: summarize(runs.map((r) => r.query_runs_list_ms)),
          ...(runs.some((r) => r.query_run_view_ms > 0)
            ? { query_run_view_ms: summarize(runs.map((r) => r.query_run_view_ms)) }
            : {}),
        };

  return {
    engine: engineName,
    runs: runs.length,
    rows_per_run: runs[0].rows,
    dropped_events: 0,
    errors: 0,
    total_e2e_ms: totalE2e,
    rows_per_sec: rowsPerSec,
    phases_ms: {
      db_write: dbWrite,
      capture_decode: captureDecode,
      ingest,
      query_inspect: queryInspect,
    },
    phase_details_ms: detailPhases,
    phase_shares_pct: shares,
    dominant_limiter: {
      phase: top.key,
      median_ms: top.median,
      share_pct: top.pct,
      explanation: mechanismByPhase[top.key],
    },
    per_round: runs.map((r) => ({
      round: r.round,
      total_e2e_ms: r.total_e2e_ms,
      rows_per_sec: r.rows_per_sec,
      db_write_ms: r.db_write_ms,
      capture_decode_ms: r.capture_decode_ms,
      ingest_ms: r.ingest_ms,
      query_inspect_ms: r.query_inspect_ms,
    })),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const insertCount = Math.floor(opts.rows * 0.5);
  const updateCount = Math.floor(opts.rows * 0.3);
  const deleteCount = opts.rows - insertCount - updateCount;
  assert.equal(insertCount + updateCount + deleteCount, opts.rows);

  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bdev-db-diff-10k-"));
  const sqliteRuns = [];
  const postgresRuns = [];
  const alternatingOrder = [];
  let sqliteVersion = null;
  let postgresVersion = null;

  try {
    const { binPath, buildMode } = await ensureBinary(opts, scratchRoot);
    const bloodVersion = await resolveBloodVersion();

    for (let round = 0; round < opts.runs; round += 1) {
      const order =
        opts.engines.length === 2
          ? round % 2 === 0
            ? ["sqlite", "postgres"]
            : ["postgres", "sqlite"]
          : opts.engines.slice();
      alternatingOrder.push({ round, order });

      for (const eng of order) {
        const iterDir = path.join(scratchRoot, `r${round}-${eng}`);
        fs.mkdirSync(iterDir, { recursive: true });
        if (eng === "sqlite") {
          const res = await runSqliteIteration({
            binPath,
            iterDir,
            roundIdx: round,
            rows: opts.rows,
            insertCount,
            updateCount,
            deleteCount,
            includeRunView: opts.includeRunView,
          });
          sqliteVersion = res.sqliteVersion;
          sqliteRuns.push(res);
        } else {
          const res = await runPostgresIteration({
            binPath,
            iterDir,
            roundIdx: round,
            rows: opts.rows,
            insertCount,
            updateCount,
            deleteCount,
            includeRunView: opts.includeRunView,
          });
          postgresVersion = res.postgresVersion;
          postgresRuns.push(res);
        }
        fs.rmSync(iterDir, { recursive: true, force: true });
      }
    }

    const cpus = os.cpus();
    const report = {
      ok: true,
      benchmark: "db-diff-10k",
      mode: opts.mode,
      recorded_at: new Date().toISOString(),
      workload: {
        rows: opts.rows,
        inserts: insertCount,
        updates: updateCount,
        deletes: deleteCount,
        runs_per_engine: opts.runs,
        alternating_order: alternatingOrder,
        query_endpoints: opts.includeRunView
          ? ["/v1/admin/events (paginated)", "/v1/admin/runs", "/v1/admin/runs/<run_id>"]
          : ["/v1/admin/events (paginated)", "/v1/admin/runs"],
        dropped_events: 0,
        errors: 0,
      },
      environment: {
        platform: process.platform,
        arch: process.arch,
        os_release: os.release(),
        cpu_model: cpus[0]?.model ?? "unknown",
        cpu_cores: cpus.length,
        total_mem_gib: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
        node_version: process.version,
        blood_version: bloodVersion,
        binary_build_mode: buildMode,
        sqlite_version: sqliteVersion,
        postgres_version: postgresVersion,
      },
      results: {
        ...(sqliteRuns.length > 0
          ? { sqlite_precommit_changeset: summarizeEngineRuns("sqlite", sqliteRuns) }
          : {}),
        ...(postgresRuns.length > 0
          ? { postgres16_tx_journal: summarizeEngineRuns("postgres", postgresRuns) }
          : {}),
      },
    };

    if (opts.outJson) {
      const outPath = path.resolve(opts.outJson);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`bench/db-diff-10k failed: ${err.stack ?? err.message}`);
  process.exit(1);
});
