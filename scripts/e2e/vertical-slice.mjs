#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { createDevToolsClient, wrapHttpHandler } from "../../sdk/node/src/index.mjs";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const OTLP_FIXTURES_DIR = path.join(REPO_ROOT, "pkg", "otlp", "fixtures");

const activeChildren = new Set();
const activeServers = new Set();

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

async function runCli(binPath, args, { expectExitCode = 0, env = process.env } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, args, {
      cwd: REPO_ROOT,
      env,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(
      0,
      expectExitCode,
      `Expected exit code ${expectExitCode}, got 0 for ${args.join(" ")}\nstdout: ${stdout}\nstderr: ${stderr}`,
    );
    return { code: 0, stdout, stderr };
  } catch (err) {
    const code = typeof err.code === "number" ? err.code : 1;
    assert.equal(
      code,
      expectExitCode,
      `CLI failed for [${args.join(" ")}] (expected exit ${expectExitCode}, got ${code})\nstdout: ${err.stdout ?? ""}\nstderr: ${err.stderr ?? ""}`,
    );
    return { code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

async function runCliJson(binPath, args) {
  const { stdout, stderr } = await runCli(binPath, args, { expectExitCode: 0 });
  try {
    return JSON.parse(stdout.trim());
  } catch (err) {
    throw new Error(
      `Failed to parse JSON from [${args.join(" ")}]: ${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`,
    );
  }
}

async function waitForFile(filePath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8").trim();
      if (content.length > 0) {
        return content;
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for readiness file: ${filePath}`);
}

async function startCollector(binPath, dataDir, readyFile, extraArgs = []) {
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

  let readyText;
  try {
    readyText = await Promise.race([
      waitForFile(readyFile, 15_000),
      exitPromise.then(({ code, signal }) => {
        throw new Error(
          `bdev-devtools serve exited before readiness (code=${code}, signal=${signal})\nstdout: ${stdout}\nstderr: ${stderr}`,
        );
      }),
    ]);
  } catch (err) {
    child.kill("SIGKILL");
    await exitPromise;
    throw err;
  }

  const ready = JSON.parse(readyText);
  assert.equal(ready.ready, true, "ready payload must have ready=true");
  assert.match(ready.listen_addr, /^127\.0\.0\.1:\d+$/, "listen_addr must be loopback IPv4 with port");
  const port = Number(ready.listen_addr.split(":")[1]);
  assert.ok(port > 0 && port <= 65535, "bound ephemeral port must be valid");

  // Wait briefly for stdout flush of readiness line.
  const deadline = Date.now() + 3000;
  while (!stdout.includes("\n") && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const stdoutLines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  assert.equal(stdoutLines.length, 1, `expected exactly one stdout readiness line, got ${stdoutLines.length}`);
  const stdoutReady = JSON.parse(stdoutLines[0]);
  assert.deepEqual(stdoutReady, ready, "stdout readiness JSON must match ready file");

  return {
    child,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    ready,
    getStdout: () => stdout,
    getStderr: () => stderr,
    exitPromise,
  };
}

function rawTcpHttpRequest(port, rawHttp) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawHttp);
    });
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
    socket.setTimeout(5000, () => {
      socket.destroy(new Error("raw TCP request timed out"));
    });
  });
}

function httpRequest(urlStr, { method = "GET", headers = {}, body = null } = {}) {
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
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rawBody = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: rawBody.toString("utf8"),
            rawBody,
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

function collectFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function scanDataDirForBytes(dataDir, needleStr) {
  const needle = Buffer.from(needleStr, "utf8");
  const matches = [];
  for (const file of collectFilesRecursive(dataDir)) {
    const base = path.basename(file);
    if (base === "producer.token" || base === "admin.token") {
      continue;
    }
    const raw = fs.readFileSync(file);
    if (raw.includes(needle)) {
      matches.push(file);
    }
  }
  return matches;
}

async function buildCollectorBinary(tmpRoot) {
  if (process.env.BDEV_BINARY && fs.existsSync(process.env.BDEV_BINARY)) {
    return process.env.BDEV_BINARY;
  }
  const bloodBin = resolveBloodBinary();
  const outBin = path.join(tmpRoot, "bdev-devtools");
  const buildDb = path.join(tmpRoot, "blood-build.db");
  console.log("[e2e] building bdev-devtools binary...");
  await execFileAsync(bloodBin, ["build", "bdev.app.main", "--db", buildDb, "-o", outBin], {
    cwd: REPO_ROOT,
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(fs.existsSync(outBin), "compiled bdev-devtools binary must exist");
  return outBin;
}

function startInstrumentedAppServer(client) {
  return new Promise((resolve, reject) => {
    const handler = wrapHttpHandler(client, async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/api/items") {
        const delayMs = Number(url.searchParams.get("delay_ms") ?? "0");
        const runTag = String(req.headers["x-bdev-run-id"] ?? "none");
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }

        // Emit child DB query, Redis command, and AI call inside the active request context
        // with synthetic secret canaries that must be redacted at default-deny boundaries.
        client.recordDbQuery({
          engine: "postgres",
          operation: "select",
          statement: `SELECT id, name FROM items WHERE run_tag = '${runTag}' AND api_key = 'CANARY_SDK_SQL_PARAM_777'`,
          table: "items",
          row_count: 2,
        });
        client.recordRedisCommand({
          command: "SET",
          key: `session:${runTag}:CANARY_SDK_REDIS_KEY_888`,
          value: "CANARY_SDK_REDIS_VAL_888",
          hit: true,
        });
        client.recordAiCall({
          provider: "openai",
          model: "gpt-4o-mini",
          prompt: "CANARY_SDK_AI_PROMPT_999",
          output: "CANARY_SDK_AI_OUTPUT_999",
          input_tokens: 42,
          output_tokens: 18,
        });
        // P1.1: PG embedded-quote diagnostic and free-text relative URL canaries via SDK.
        client.recordError({
          error_type: "DatabaseError",
          message:
            "Key (email)=(o''neil_CANARY_SDK_PG_QUOTE_101@example.com) already exists.\n" +
            "DETAIL: Key (token)=(a''b_CANARY_SDK_PG_DETAIL_102) already exists.\n" +
            "failed fetching /api/reset?token=CANARY_SDK_REL_URL_QUERY_103&next=/home and /oauth/callback/tok_CANARY_SDK_REL_URL_PATH_104",
          handled: true,
        });

        const payload = JSON.stringify({ ok: true, route: "/api/items", run_id: runTag });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(payload);
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
    });

    const server = http.createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
    });

    server.listen(0, "127.0.0.1", () => {
      activeServers.add(server);
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
    server.on("error", reject);
  });
}

async function closeHttpServer(server) {
  if (!server) {
    return;
  }
  activeServers.delete(server);
  await new Promise((resolve) => server.close(() => resolve()));
}

async function cleanupAll(tmpRoot) {
  for (const server of Array.from(activeServers)) {
    await closeHttpServer(server);
  }
  for (const child of Array.from(activeChildren)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore already exited children.
    }
    activeChildren.delete(child);
  }
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bdev-vertical-slice-"));
  const dataDir = path.join(tmpRoot, "data");
  const readyFile1 = path.join(tmpRoot, "ready-1.json");
  const readyFile2 = path.join(tmpRoot, "ready-2.json");

  let appServer = null;
  let sdkClient = null;
  let collector = null;

  const onSignal = async () => {
    await cleanupAll(tmpRoot);
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const binPath = await buildCollectorBinary(tmpRoot);
    const verRes = await runCli(binPath, ["--version"]);
    assert.match(verRes.stdout, /bdev-devtools/);

    // Launch collector on a fresh empty data directory with ephemeral port.
    collector = await startCollector(binPath, dataDir, readyFile1);
    const producerTokenFile = path.join(dataDir, "producer.token");
    const adminTokenFile = path.join(dataDir, "admin.token");

    assert.ok(fs.existsSync(producerTokenFile), "producer.token must be created");
    assert.ok(fs.existsSync(adminTokenFile), "admin.token must be created");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(producerTokenFile).mode & 0o777, 0o600, "producer.token must be 0600");
      assert.equal(fs.statSync(adminTokenFile).mode & 0o777, 0o600, "admin.token must be 0600");
    }

    const producerToken = fs.readFileSync(producerTokenFile, "utf8").trim();
    const adminToken = fs.readFileSync(adminTokenFile, "utf8").trim();
    assert.equal(producerToken.length, 64, "producer token must be 32 random bytes hex");
    assert.equal(adminToken.length, 64, "admin token must be 32 random bytes hex");
    assert.notEqual(producerToken, adminToken, "producer and admin tokens must differ");

    // Never leak tokens in readiness output or stderr.
    assert.ok(!collector.getStdout().includes(producerToken), "stdout must never contain producer token");
    assert.ok(!collector.getStdout().includes(adminToken), "stdout must never contain admin token");
    assert.ok(!collector.getStderr().includes(producerToken), "stderr must never contain producer token");
    assert.ok(!collector.getStderr().includes(adminToken), "stderr must never contain admin token");

    // Verify doctor CLI command against running collector.
    const doctorOut = await runCliJson(binPath, [
      "doctor",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(doctorOut.ok, true);
    assert.equal(doctorOut.healthz_ok, true);
    assert.equal(doctorOut.admin_auth_ok, true);
    assert.equal(doctorOut.store_ready, true);
    assert.equal(doctorOut.redaction_mode, "default_deny");

    // -------------------------------------------------------------------------
    // Proof 1: Concurrent same-route isolation via real sdk/node HTTP server
    // -------------------------------------------------------------------------
    sdkClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.baseUrl,
      producerToken,
      flushIntervalMs: 50,
      gzip: true,
      requestTimeoutMs: 2000,
    });
    appServer = await startInstrumentedAppServer(sdkClient);

    const [respA, respB] = await Promise.all([
      httpRequest(`${appServer.baseUrl}/api/items?delay_ms=40`, {
        method: "GET",
        headers: {
          "x-bdev-run-id": "run_iso_a",
          "x-bdev-fork-id": "fork_a",
          "x-bdev-project-id": "proj_e2e",
          authorization: "Bearer CANARY_SDK_AUTH_HEADER_111",
          cookie: "session=CANARY_SDK_COOKIE_HEADER_222",
        },
      }),
      httpRequest(`${appServer.baseUrl}/api/items?delay_ms=15`, {
        method: "GET",
        headers: {
          "x-bdev-run-id": "run_iso_b",
          "x-bdev-fork-id": "fork_b",
          "x-bdev-project-id": "proj_e2e",
          authorization: "Bearer CANARY_SDK_AUTH_HEADER_333",
          cookie: "session=CANARY_SDK_COOKIE_HEADER_444",
        },
      }),
    ]);
    assert.equal(respA.status, 200);
    assert.equal(respB.status, 200);

    // -------------------------------------------------------------------------
    // Proof 2: Unscoped concurrent activity (observed_during_run)
    // -------------------------------------------------------------------------
    const unscopedEventId = "evt_unscoped_bg_01";
    sdkClient.recordDbQuery({
      event_id: unscopedEventId,
      engine: "postgres",
      operation: "select",
      statement: "SELECT count(*) FROM background_jobs WHERE state = 'pending'",
      table: "background_jobs",
      row_count: 3,
    });

    await sdkClient.flush();

    const runA = await runCliJson(binPath, [
      "run",
      "run_iso_a",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    const runB = await runCliJson(binPath, [
      "run",
      "run_iso_b",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);

    assert.ok(runA.attributed_events.length >= 4, `expected >= 4 attributed events for run_iso_a, got ${runA.attributed_events.length}`);
    assert.ok(runB.attributed_events.length >= 4, `expected >= 4 attributed events for run_iso_b, got ${runB.attributed_events.length}`);

    for (const ev of runA.attributed_events) {
      assert.equal(ev.effective_run_id, "run_iso_a", "run_iso_a must contain zero cross-run events");
      assert.equal(ev.effective_fork_id, "fork_a", "run_iso_a must contain zero cross-fork events");
    }
    for (const ev of runB.attributed_events) {
      assert.equal(ev.effective_run_id, "run_iso_b", "run_iso_b must contain zero cross-run events");
      assert.equal(ev.effective_fork_id, "fork_b", "run_iso_b must contain zero cross-fork events");
    }

    const tracesA = new Set(runA.attributed_events.map((e) => e.effective_trace_id).filter(Boolean));
    const tracesB = new Set(runB.attributed_events.map((e) => e.effective_trace_id).filter(Boolean));
    assert.ok(tracesA.size >= 1 && tracesB.size >= 1, "both runs must have distinct trace_ids");
    for (const t of tracesA) {
      assert.ok(!tracesB.has(t), "overlapping same-route requests must never share a trace_id");
    }

    // P2.1: Verify attributed_events[*].ingest_seq in RunView matches durable ingest_seq from /v1/admin/events.
    for (const [targetRunId, runViewObj] of [
      ["run_iso_a", runA],
      ["run_iso_b", runB],
    ]) {
      const evByRunResp = await httpRequest(
        `${collector.baseUrl}/v1/admin/events?run_id=${encodeURIComponent(targetRunId)}&limit=100`,
        {
          method: "GET",
          headers: { authorization: `Bearer ${adminToken}` },
        },
      );
      assert.equal(evByRunResp.status, 200);
      const evByRun = JSON.parse(evByRunResp.body).events;
      const durableSeqByEventId = new Map(
        evByRun
          .filter((row) => row.record && row.record.event_id)
          .map((row) => [row.record.event_id, String(row.ingest_seq)]),
      );
      assert.ok(durableSeqByEventId.size >= 4, `expected >= 4 durable events for ${targetRunId}`);
      for (const attr of runViewObj.attributed_events) {
        assert.equal(
          String(attr.ingest_seq),
          durableSeqByEventId.get(attr.event_id),
          `RunView ingest_seq for ${attr.event_id} must match durable /v1/admin/events ingest_seq`,
        );
      }
    }

    // Proof 2 assertions: unscoped event appears in observed_during_run, NEVER attributed_events.
    assert.ok(
      runA.observed_during_run.some((e) => e.event_id === unscopedEventId && e.attribution === "observed_during_run"),
      "unscoped concurrent event must surface explicitly in observed_during_run",
    );
    assert.ok(
      !runA.attributed_events.some((e) => e.event_id === unscopedEventId),
      "unscoped concurrent event must never be falsely attributed to run_iso_a",
    );
    assert.ok(
      !runB.attributed_events.some((e) => e.event_id === unscopedEventId),
      "unscoped concurrent event must never be falsely attributed to run_iso_b",
    );

    const runsList = await runCliJson(binPath, [
      "runs",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    const listedRunIds = new Set(runsList.runs.map((r) => r.run_id));
    assert.ok(listedRunIds.has("run_iso_a") && listedRunIds.has("run_iso_b"), "runs endpoint must list both runs");
    console.log("[e2e] Proof 1 (concurrent same-route isolation) + Proof 2 (observed_during_run): PASS");

    // -------------------------------------------------------------------------
    // Proof 3: Late carrier conflict surfaces deterministically in conflicting_events
    // -------------------------------------------------------------------------
    const targetConflictEvent = runA.attributed_events.find((e) => e.kind === "http.request");
    assert.ok(targetConflictEvent, "run_iso_a must contain an http.request event");

    const conflictResp = await httpRequest(`${collector.baseUrl}/v1/admin/conflicts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        event_id: targetConflictEvent.event_id,
        field: "run_id",
        claims: [
          { carrier: "http_header", value: "run_iso_a" },
          { carrier: "late_carrier", value: "run_conflicting_late" },
        ],
      }),
    });
    assert.equal(conflictResp.status, 200, `conflict endpoint failed: ${conflictResp.body}`);

    const runAConflict = await runCliJson(binPath, [
      "run",
      "run_iso_a",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.ok(
      runAConflict.conflicting_events.some(
        (e) => e.event_id === targetConflictEvent.event_id && e.attribution === "conflicting",
      ),
      "late conflict event must appear in conflicting_events",
    );
    assert.ok(
      !runAConflict.attributed_events.some((e) => e.event_id === targetConflictEvent.event_id),
      "conflicting event must not remain in attributed_events",
    );
    console.log("[e2e] Proof 3 (late carrier conflict): PASS");

    // -------------------------------------------------------------------------
    // Proof 4: Persistence across collector restart + offline --data-dir queries
    // -------------------------------------------------------------------------
    const statusBeforeRestart = await runCliJson(binPath, [
      "status",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);

    const shutRes = await runCliJson(binPath, [
      "shutdown",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(shutRes.ok, true);
    assert.equal(shutRes.shutting_down, true);

    const exit1 = await collector.exitPromise;
    assert.equal(exit1.code, 0, `collector shutdown exited cleanly with code 0 (got ${exit1.code})`);
    collector = null;

    // Offline CLI queries while collector is stopped.
    const offlineStatus = await runCliJson(binPath, ["status", "--data-dir", dataDir, "--json"]);
    assert.equal(offlineStatus.retained_records, statusBeforeRestart.retained_records);
    assert.equal(offlineStatus.db_generation, statusBeforeRestart.db_generation);
    assert.deepEqual(offlineStatus.loss_ledger, statusBeforeRestart.loss_ledger);

    const offlineRuns = await runCliJson(binPath, ["runs", "--data-dir", dataDir, "--json"]);
    const offlineRunIds = new Set(offlineRuns.runs.map((r) => r.run_id));
    assert.ok(offlineRunIds.has("run_iso_a") && offlineRunIds.has("run_iso_b"));

    const offlineRunA = await runCliJson(binPath, ["run", "run_iso_a", "--data-dir", dataDir, "--json"]);
    assert.equal(offlineRunA.conflicting_events.length, runAConflict.conflicting_events.length);
    assert.equal(offlineRunA.observed_during_run.length, runAConflict.observed_during_run.length);

    // Restart collector against the same data directory and verify persistence + token reuse.
    collector = await startCollector(binPath, dataDir, readyFile2);
    assert.equal(fs.readFileSync(producerTokenFile, "utf8").trim(), producerToken, "producer.token must be reused");
    assert.equal(fs.readFileSync(adminTokenFile, "utf8").trim(), adminToken, "admin.token must be reused");

    const statusAfterRestart = await runCliJson(binPath, [
      "status",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(statusAfterRestart.retained_records, statusBeforeRestart.retained_records);
    assert.equal(statusAfterRestart.db_generation, statusBeforeRestart.db_generation);
    assert.deepEqual(statusAfterRestart.loss_ledger, statusBeforeRestart.loss_ledger);

    const runAAfterRestart = await runCliJson(binPath, [
      "run",
      "run_iso_a",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(runAAfterRestart.conflicting_events.length, runAConflict.conflicting_events.length);
    assert.equal(runAAfterRestart.observed_during_run.length, runAConflict.observed_during_run.length);
    console.log("[e2e] Proof 4 (persistence across restart + offline CLI): PASS");

    // -------------------------------------------------------------------------
    // Proof 5: Real OTLP ingest (Protobuf & JSON, gzip & plain)
    // -------------------------------------------------------------------------
    const otlpCases = [
      { endpoint: "/v1/traces", file: "traces.pb", contentType: "application/x-protobuf", gzip: false },
      { endpoint: "/v1/traces", file: "traces.pb", contentType: "application/x-protobuf", gzip: true },
      { endpoint: "/v1/traces", file: "traces.json", contentType: "application/json", gzip: false },
      { endpoint: "/v1/traces", file: "traces.json", contentType: "application/json", gzip: true },
      { endpoint: "/v1/logs", file: "logs.pb", contentType: "application/x-protobuf", gzip: false },
      { endpoint: "/v1/logs", file: "logs.pb", contentType: "application/x-protobuf", gzip: true },
      { endpoint: "/v1/logs", file: "logs.json", contentType: "application/json", gzip: false },
      { endpoint: "/v1/logs", file: "logs.json", contentType: "application/json", gzip: true },
      { endpoint: "/v1/metrics", file: "metrics.pb", contentType: "application/x-protobuf", gzip: false },
      { endpoint: "/v1/metrics", file: "metrics.pb", contentType: "application/x-protobuf", gzip: true },
      { endpoint: "/v1/metrics", file: "metrics.json", contentType: "application/json", gzip: false },
      { endpoint: "/v1/metrics", file: "metrics.json", contentType: "application/json", gzip: true },
    ];

    for (const tc of otlpCases) {
      const raw = fs.readFileSync(path.join(OTLP_FIXTURES_DIR, tc.file));
      const payload = tc.gzip ? gzipSync(raw) : raw;
      const headers = {
        authorization: `Bearer ${producerToken}`,
        "content-type": tc.contentType,
        "content-length": String(payload.byteLength),
      };
      if (tc.gzip) {
        headers["content-encoding"] = "gzip";
      }
      const res = await httpRequest(`${collector.baseUrl}${tc.endpoint}`, {
        method: "POST",
        headers,
        body: payload,
      });
      assert.equal(res.status, 200, `OTLP ${tc.endpoint} (${tc.file}, gzip=${tc.gzip}) failed: ${res.body}`);
      const respCt = String(res.headers["content-type"] ?? "").toLowerCase();
      if (tc.contentType === "application/x-protobuf") {
        assert.equal(
          respCt,
          "application/x-protobuf",
          `OTLP protobuf ${tc.endpoint} must reply with application/x-protobuf (got ${respCt})`,
        );
        assert.equal(
          res.rawBody.byteLength,
          0,
          `OTLP protobuf full-success response must be empty Export*ServiceResponse bytes (got ${res.rawBody.byteLength} bytes)`,
        );
      } else {
        assert.equal(
          respCt,
          "application/json",
          `OTLP JSON ${tc.endpoint} must reply with application/json (got ${respCt})`,
        );
        const parsedAck = JSON.parse(res.body);
        assert.equal(parsedAck.ok, true);
      }
    }

    // Verify identical /v1/logs retries deduplicate cleanly (both Protobuf and JSON)
    // without inflating retained_records.
    const statusBeforeLogRetry = await runCliJson(binPath, [
      "status",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    const logsPbRaw = fs.readFileSync(path.join(OTLP_FIXTURES_DIR, "logs.pb"));
    const logsPbRetry = await httpRequest(`${collector.baseUrl}/v1/logs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/x-protobuf",
        "content-length": String(logsPbRaw.byteLength),
      },
      body: logsPbRaw,
    });
    assert.equal(logsPbRetry.status, 200);
    assert.equal(String(logsPbRetry.headers["content-type"] ?? "").toLowerCase(), "application/x-protobuf");
    assert.equal(logsPbRetry.rawBody.byteLength, 0);

    const logsJsonRaw = fs.readFileSync(path.join(OTLP_FIXTURES_DIR, "logs.json"));
    const logsJsonRetry = await httpRequest(`${collector.baseUrl}/v1/logs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
        "content-length": String(logsJsonRaw.byteLength),
      },
      body: logsJsonRaw,
    });
    assert.equal(logsJsonRetry.status, 200);
    const logsJsonRetryAck = JSON.parse(logsJsonRetry.body);
    assert.equal(logsJsonRetryAck.accepted, 0, "identical /v1/logs retry must accept 0 new records");
    assert.ok(logsJsonRetryAck.duplicates > 0, "identical /v1/logs retry must report duplicates > 0");

    const statusAfterLogRetry = await runCliJson(binPath, [
      "status",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(
      statusAfterLogRetry.retained_records,
      statusBeforeLogRetry.retained_records,
      "retrying identical /v1/logs payloads must not inflate retained_records",
    );

    // Verify mixed valid + invalid OTLP trace batch persists decode-stage rejection in loss_ledger.
    const rejBefore = BigInt(statusAfterLogRetry.loss_ledger.rejected_events);
    const mixedTracePayload = JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "bbbbbbbbbbbbbbbb",
                  name: "e2e_valid_span",
                  startTimeUnixNano: String(Date.now() * 1_000_000),
                  endTimeUnixNano: String(Date.now() * 1_000_000),
                },
                {
                  traceId: "not_valid_hex",
                  spanId: "cccccccccccccccc",
                  name: "e2e_invalid_span",
                  startTimeUnixNano: String(Date.now() * 1_000_000),
                  endTimeUnixNano: String(Date.now() * 1_000_000),
                },
              ],
            },
          ],
        },
      ],
    });
    const mixedRes = await httpRequest(`${collector.baseUrl}/v1/traces`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: mixedTracePayload,
    });
    assert.equal(mixedRes.status, 200, `mixed OTLP traces failed: ${mixedRes.body}`);
    const mixedAck = JSON.parse(mixedRes.body);
    assert.equal(mixedAck.accepted, 1);
    assert.equal(mixedAck.rejected, 1);
    assert.equal(mixedAck.partialSuccess.rejectedSpans, 1);

    const statusAfterOtlp = await runCliJson(binPath, [
      "status",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(
      BigInt(statusAfterOtlp.loss_ledger.rejected_events),
      rejBefore + 1n,
      "mixed OTLP JSON decode-stage rejection must persist in durable loss_ledger.rejected_events",
    );

    // Also verify mixed valid + invalid OTLP Protobuf request replies with Protobuf
    // ExportTraceServiceResponse partial_success (field 1 -> rejected_spans = 1) and
    // increments durable loss_ledger.rejected_events.
    const tracesPbRaw = fs.readFileSync(path.join(OTLP_FIXTURES_DIR, "traces.pb"));
    const invalidSpan = Buffer.from([
      0x0a, 0x03, 0x01, 0x02, 0x03, // invalid 3-byte trace_id
      0x12, 0x08, 1, 2, 3, 4, 5, 6, 7, 8, // 8-byte span_id
    ]);
    const scopeSpans = Buffer.concat([Buffer.from([0x12, invalidSpan.byteLength]), invalidSpan]);
    const resourceSpans = Buffer.concat([Buffer.from([0x12, scopeSpans.byteLength]), scopeSpans]);
    const invalidTraceReq = Buffer.concat([Buffer.from([0x0a, resourceSpans.byteLength]), resourceSpans]);
    const mixedPbPayload = Buffer.concat([tracesPbRaw, invalidTraceReq]);
    const mixedPbRes = await httpRequest(`${collector.baseUrl}/v1/traces`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/x-protobuf",
        "content-length": String(mixedPbPayload.byteLength),
      },
      body: mixedPbPayload,
    });
    assert.equal(mixedPbRes.status, 200, `mixed OTLP protobuf traces failed: ${mixedPbRes.body}`);
    assert.equal(
      String(mixedPbRes.headers["content-type"] ?? "").toLowerCase(),
      "application/x-protobuf",
      "mixed OTLP protobuf partial rejection must reply with application/x-protobuf",
    );
    assert.ok(
      mixedPbRes.rawBody.byteLength >= 4 &&
        mixedPbRes.rawBody[0] === 0x0a &&
        mixedPbRes.rawBody[2] === 0x08 &&
        mixedPbRes.rawBody[3] === 0x01,
      `expected ExportTraceServiceResponse partial_success with rejected_spans=1, got hex=${mixedPbRes.rawBody.toString("hex")}`,
    );

    const statusAfterMixedPb = await runCliJson(binPath, [
      "status",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(
      BigInt(statusAfterMixedPb.loss_ledger.rejected_events),
      rejBefore + 2n,
      "mixed OTLP protobuf decode-stage rejection must persist in durable loss_ledger.rejected_events",
    );
    assert.ok(
      BigInt(statusAfterOtlp.loss_ledger.foreign_otlp_unknown_completeness_records) > 0n,
      "foreign OTLP records must increment foreign_otlp_unknown_completeness_records",
    );

    // P2.4: OTLP-only run (`run_otlp_only_01`) exposes generic_records while keeping attributed_events empty.
    const otlpOnlyNowNs = String(Date.now() * 1_000_000);
    const otlpOnlyPayload = JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "bdev.run_id", value: { stringValue: "run_otlp_only_01" } },
              { key: "bdev.project_id", value: { stringValue: "proj_e2e" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "1234567890abcdef1234567890abcdef",
                  spanId: "1234567890abcdef",
                  name: "otlp_only_span",
                  startTimeUnixNano: otlpOnlyNowNs,
                  endTimeUnixNano: otlpOnlyNowNs,
                },
              ],
            },
          ],
        },
      ],
    });
    const otlpOnlyRes = await httpRequest(`${collector.baseUrl}/v1/traces`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: otlpOnlyPayload,
    });
    assert.equal(otlpOnlyRes.status, 200, `OTLP-only span ingest failed: ${otlpOnlyRes.body}`);

    const otlpOnlyRunView = await runCliJson(binPath, [
      "run",
      "run_otlp_only_01",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(otlpOnlyRunView.attributed_events.length, 0, "OTLP-only run must keep attributed_events empty");
    assert.ok(otlpOnlyRunView.generic_record_count >= 1, "OTLP-only run must report generic_record_count >= 1");
    assert.equal(otlpOnlyRunView.generic_records.length, otlpOnlyRunView.generic_record_count);
    assert.equal(otlpOnlyRunView.generic_records[0].record_kind, "generic_span");

    for (const rk of ["generic_span", "generic_log", "generic_metric"]) {
      const evResp = await httpRequest(`${collector.baseUrl}/v1/admin/events?record_kind=${rk}`, {
        method: "GET",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      assert.equal(evResp.status, 200);
      const evJson = JSON.parse(evResp.body);
      assert.ok(evJson.events.length > 0, `expected persisted OTLP records for record_kind=${rk}`);
    }
    console.log("[e2e] Proof 5 (real OTLP Protobuf/JSON + gzip/plain ingest + P2.4 OTLP-only run view): PASS");

    // -------------------------------------------------------------------------
    // Proof 6: Security boundary & default-deny redaction enforcement
    // -------------------------------------------------------------------------
    // 6a. /healthz minimal liveness (zero store paths/counts/tokens).
    const healthzResp = await httpRequest(`${collector.baseUrl}/healthz`);
    assert.equal(healthzResp.status, 200);
    const healthzJson = JSON.parse(healthzResp.body);
    assert.deepEqual(healthzJson, {
      ok: true,
      service: "bdev-devtools",
      schema_version: "1.0.0-rc1",
    });

    // 6b. Missing / invalid token -> 401 + WWW-Authenticate: Bearer.
    for (const [method, endpoint] of [
      ["GET", "/v1/admin/status"],
      ["POST", "/v1/bdev/events"],
      ["POST", "/v1/traces"],
    ]) {
      const missingRes = await httpRequest(`${collector.baseUrl}${endpoint}`, { method });
      assert.equal(missingRes.status, 401, `${method} ${endpoint} without token must return 401`);
      assert.equal(missingRes.headers["www-authenticate"], "Bearer");

      const badRes = await httpRequest(`${collector.baseUrl}${endpoint}`, {
        method,
        headers: { authorization: `Bearer ${"f".repeat(64)}` },
      });
      assert.equal(badRes.status, 401, `${method} ${endpoint} with bad token must return 401`);
      assert.equal(badRes.headers["www-authenticate"], "Bearer");
    }

    // 6c. Producer token rejected on admin endpoints with 403.
    for (const [method, endpoint, body] of [
      ["GET", "/v1/admin/status", null],
      ["GET", "/v1/admin/runs", null],
      ["POST", "/v1/admin/delete", JSON.stringify({ run_id: "run_iso_a" })],
      ["POST", "/v1/admin/export", JSON.stringify({})],
    ]) {
      const res = await httpRequest(`${collector.baseUrl}${endpoint}`, {
        method,
        headers: {
          authorization: `Bearer ${producerToken}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body,
      });
      assert.equal(res.status, 403, `producer token on ${method} ${endpoint} must return 403`);
    }

    // 6d. Admin token rejected on producer ingest endpoints with 403.
    for (const endpoint of ["/v1/bdev/events", "/v1/traces", "/v1/logs", "/v1/metrics"]) {
      const res = await httpRequest(`${collector.baseUrl}${endpoint}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      assert.equal(res.status, 403, `admin token on POST ${endpoint} must return 403`);
    }

    // 6e. Spoofed Host & cross-site Origin rejected with 403 (even on /healthz).
    const spoofedHost = await rawTcpHttpRequest(
      collector.port,
      `GET /healthz HTTP/1.1\r\nHost: evil.example:${collector.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.ok(spoofedHost.startsWith("HTTP/1.1 403"), `spoofed Host must be 403, got: ${spoofedHost.split("\r\n")[0]}`);

    const crossOriginHealth = await rawTcpHttpRequest(
      collector.port,
      `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${collector.port}\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n`,
    );
    assert.ok(
      crossOriginHealth.startsWith("HTTP/1.1 403"),
      `cross-site Origin on /healthz must be 403, got: ${crossOriginHealth.split("\r\n")[0]}`,
    );

    const crossOriginAdmin = await httpRequest(`${collector.baseUrl}/v1/admin/status`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${adminToken}`,
        origin: "https://evil.example",
      },
    });
    assert.equal(crossOriginAdmin.status, 403, "cross-site Origin on /v1/admin/status must be 403");

    // 6e-2. Oversized ingest request rejected with 413 reporting configured limit_bytes.
    const oversizedLimit = 4 * 1024 * 1024;
    const oversizedResp = await rawTcpHttpRequest(
      collector.port,
      `POST /v1/bdev/events HTTP/1.1\r\nHost: 127.0.0.1:${collector.port}\r\nAuthorization: Bearer ${producerToken}\r\nContent-Type: application/json\r\nContent-Length: ${oversizedLimit + 1024}\r\nConnection: close\r\n\r\n`,
    );
    assert.ok(oversizedResp.startsWith("HTTP/1.1 413"), `oversized Content-Length must return 413, got: ${oversizedResp.split("\r\n")[0]}`);
    assert.ok(oversizedResp.includes(`"limit_bytes":${oversizedLimit}`), "413 response must report configured limit_bytes");

    // 6f. Self-declared bdev.project_id in telemetry MUST NOT unlock SyntheticOptIn.
    const nowNsStr = (BigInt(Date.now()) * 1_000_000n).toString();
    const selfDeclaredBatch = {
      contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
      schema_version: "1.0.0-rc1",
      batch_id: "batch_untrusted_optin",
      producer_id: "prod_untrusted_optin",
      sent_unix_ns: nowNsStr,
      dropped_before_batch: "0",
      events: [
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: "1.0.0-rc1",
          event_id: "evt_self_decl_http",
          producer_id: "prod_untrusted_optin",
          producer_seq: "1",
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: nowNsStr,
          project_id: "proj_self_declared_optin",
          run_id: "run_self_declared",
          payload: {
            method: "POST",
            route: "/v1/secret?token=CANARY_SELF_DECLARED_QUERY_555",
            status_code: 200,
            body_omitted: false,
            synthetic_payload_allowed: true,
          },
        },
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: "1.0.0-rc1",
          event_id: "evt_self_decl_sql",
          producer_id: "prod_untrusted_optin",
          producer_seq: "2",
          kind: "db.query",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: nowNsStr,
          project_id: "proj_self_declared_optin",
          run_id: "run_self_declared",
          payload: {
            engine: "postgres",
            operation: "select",
            statement_fingerprint: "SELECT * FROM secrets WHERE token = 'CANARY_SELF_DECLARED_SQL_666'",
            params_omitted: false,
          },
        },
        // P1.1: Raw collector PG embedded-quote + free-text relative URL canaries.
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: "1.0.0-rc1",
          event_id: "evt_raw_pg_relurl_canary",
          producer_id: "prod_untrusted_optin",
          producer_seq: "3",
          kind: "error.exception",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: nowNsStr,
          project_id: "proj_self_declared_optin",
          run_id: "run_self_declared",
          payload: {
            error_type: "DatabaseError",
            fingerprint: "err_fp_raw_pg_relurl",
            message_redacted:
              "Key (email)=(o''neil_CANARY_RAW_PG_QUOTE_201@example.com) already exists.\n" +
              "DETAIL: Key (token)=(x''y_CANARY_RAW_PG_DETAIL_202) already exists.\n" +
              "failed request /api/reset?token=CANARY_RAW_REL_URL_QUERY_203&next=/home and /oauth/callback/tok_CANARY_RAW_REL_URL_PATH_204",
            handled: true,
          },
        },
      ],
    };
    const selfDeclRes = await httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(selfDeclaredBatch),
    });
    assert.equal(selfDeclRes.status, 200, `self-declared batch failed: ${selfDeclRes.body}`);

    const selfDeclEventsResp = await httpRequest(`${collector.baseUrl}/v1/admin/events?run_id=run_self_declared`, {
      method: "GET",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(selfDeclEventsResp.status, 200);
    const selfDeclEvents = JSON.parse(selfDeclEventsResp.body).events;
    assert.equal(selfDeclEvents.length, 3);
    const httpEv = selfDeclEvents.find((e) => e.record.event_id === "evt_self_decl_http");
    const sqlEv = selfDeclEvents.find((e) => e.record.event_id === "evt_self_decl_sql");
    assert.equal(httpEv.record.payload.body_omitted, true, "self-declared project_id must not unlock body_omitted=false");
    assert.equal(httpEv.record.payload.synthetic_payload_allowed, false);
    assert.equal(sqlEv.record.payload.params_omitted, true, "self-declared project_id must not unlock params_omitted=false");

    // 6g. Verify ZERO secret canaries appear in API responses, sanitized export, or raw DB/WAL bytes on disk.
    const allEventsResp = await httpRequest(`${collector.baseUrl}/v1/admin/events?limit=1000`, {
      method: "GET",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(allEventsResp.status, 200);

    const exportOutFile = path.join(tmpRoot, "export.json");
    const exportCliMeta = await runCliJson(binPath, [
      "export",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--out",
      exportOutFile,
      "--json",
    ]);
    assert.equal(exportCliMeta.ok, true);
    const exportPayload = fs.readFileSync(exportOutFile, "utf8");
    const parsedExport = JSON.parse(exportPayload);
    assert.ok(parsedExport.exported_records > 0);

    const secretCanaries = [
      "CANARY_SDK_AUTH_HEADER_111",
      "CANARY_SDK_COOKIE_HEADER_222",
      "CANARY_SDK_AUTH_HEADER_333",
      "CANARY_SDK_COOKIE_HEADER_444",
      "CANARY_SDK_SQL_PARAM_777",
      "CANARY_SDK_REDIS_KEY_888",
      "CANARY_SDK_REDIS_VAL_888",
      "CANARY_SDK_AI_PROMPT_999",
      "CANARY_SDK_AI_OUTPUT_999",
      "CANARY_SDK_PG_QUOTE_101",
      "CANARY_SDK_PG_DETAIL_102",
      "CANARY_SDK_REL_URL_QUERY_103",
      "CANARY_SDK_REL_URL_PATH_104",
      "CANARY_RAW_PG_QUOTE_201",
      "CANARY_RAW_PG_DETAIL_202",
      "CANARY_RAW_REL_URL_QUERY_203",
      "CANARY_RAW_REL_URL_PATH_204",
      "CANARY_SELF_DECLARED_QUERY_555",
      "CANARY_SELF_DECLARED_SQL_666",
      "CANARY_AUTH_TOKEN_999",
      "CANARY_COOKIE_SECRET",
      "CANARY_URL_PASS",
      "CANARY_QUERY_SECRET",
      "CANARY_SQL_EMAIL@example.com",
      "CANARY_AI_PROMPT_TOP_SECRET",
      "CANARY_AI_OUTPUT_TOP_SECRET",
      "CANARY_PG_DETAIL_ROW",
      "CANARY_OPENAI_KEY_12345678",
      "CANARY_REDIS_VALUE_SECRET",
      "CANARY_REDIS_CMD_SECRET",
      "CANARY_STATUS_SECRET",
      "CANARY_LOG_BODY_SECRET",
      "CANARY_LOG_API_KEY",
      "CANARY_LOG_URL_PASS",
      "CANARY_OAUTH_CODE",
      "CANARY_LOG_BODY_DUPLICATE",
    ];

    for (const canary of secretCanaries) {
      assert.ok(!allEventsResp.body.includes(canary), `API /v1/admin/events leaked canary: ${canary}`);
      assert.ok(!exportPayload.includes(canary), `sanitized export leaked canary: ${canary}`);
      const diskHits = scanDataDirForBytes(dataDir, canary);
      assert.equal(
        diskHits.length,
        0,
        `raw SQLite/WAL files on disk leaked secret canary ${canary} in: ${diskHits.join(", ")}`,
      );
    }
    console.log("[e2e] Proof 6 (auth, Host/Origin, default-deny redaction, P1.1 PG/relURL, zero disk secret leaks): PASS");

    // -------------------------------------------------------------------------
    // Proof 6b (P1.4, P1.5, P2.5): Composite (project_id, fork_id, run_id) scopes,
    // concurrent WAL reads + writes, and >1,000-record paginated JSONL export
    // -------------------------------------------------------------------------
    const scopeNow = BigInt(Date.now()) * 1_000_000n;
    const sharedScopeBatch = {
      contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
      schema_version: "1.0.0-rc1",
      batch_id: "batch_shared_scope",
      producer_id: "prod_shared_scope",
      sent_unix_ns: scopeNow.toString(),
      dropped_before_batch: "0",
      events: [
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: "1.0.0-rc1",
          event_id: "evt_sh_1",
          producer_id: "prod_shared_scope",
          producer_seq: "1",
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: (scopeNow + 1n).toString(),
          project_id: "proj_scope_1",
          fork_id: "fork_scope_1",
          run_id: "run_shared_e2e",
          payload: { method: "GET", route: "/s1", status_code: 200, body_omitted: true },
        },
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: "1.0.0-rc1",
          event_id: "evt_sh_2",
          producer_id: "prod_shared_scope",
          producer_seq: "2",
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: (scopeNow + 2n).toString(),
          project_id: "proj_scope_1",
          fork_id: "fork_scope_1",
          run_id: "run_shared_e2e",
          payload: { method: "GET", route: "/s1b", status_code: 200, body_omitted: true },
        },
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: "1.0.0-rc1",
          event_id: "evt_sh_3",
          producer_id: "prod_shared_scope",
          producer_seq: "3",
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: (scopeNow + 3n).toString(),
          project_id: "proj_scope_2",
          fork_id: "fork_scope_2",
          run_id: "run_shared_e2e",
          payload: { method: "GET", route: "/s2", status_code: 200, body_omitted: true },
        },
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: "1.0.0-rc1",
          event_id: "evt_sh_4",
          producer_id: "prod_shared_scope",
          producer_seq: "4",
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: (scopeNow + 4n).toString(),
          project_id: "proj_scope_1",
          run_id: "run_shared_e2e",
          payload: { method: "GET", route: "/s3", status_code: 200, body_omitted: true },
        },
      ],
    };
    const shRes = await httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(sharedScopeBatch),
    });
    assert.equal(shRes.status, 200, `shared scope batch failed: ${shRes.body}`);

    // Paginate /v1/admin/runs with limit=2 and verify all 3 composite entries for run_shared_e2e appear distinctly.
    const pagedRuns = [];
    let runsCursor = null;
    for (let guard = 0; guard < 30; guard += 1) {
      const qs = runsCursor ? `?limit=2&cursor=${encodeURIComponent(runsCursor)}` : "?limit=2";
      const rPageRes = await httpRequest(`${collector.baseUrl}/v1/admin/runs${qs}`, {
        method: "GET",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      assert.equal(rPageRes.status, 200, `runs page failed: ${rPageRes.body}`);
      const rPage = JSON.parse(rPageRes.body);
      pagedRuns.push(...rPage.runs);
      if (!rPage.next_cursor) {
        break;
      }
      runsCursor = rPage.next_cursor;
    }
    const sharedSummaries = pagedRuns.filter((r) => r.run_id === "run_shared_e2e");
    assert.equal(sharedSummaries.length, 3, `expected 3 distinct composite scopes for run_shared_e2e, got ${JSON.stringify(sharedSummaries)}`);
    assert.ok(sharedSummaries.some((r) => r.project_id === "proj_scope_1" && r.fork_id === "fork_scope_1" && r.record_count === 2));
    assert.ok(sharedSummaries.some((r) => r.project_id === "proj_scope_2" && r.fork_id === "fork_scope_2" && r.record_count === 1));
    assert.ok(sharedSummaries.some((r) => r.project_id === "proj_scope_1" && r.fork_id === null && r.record_count === 1));

    // P2.5 + P1.5: Ingest 1,200 events in run_export_bulk concurrently with WAL read queries.
    const bulkBaseNs = BigInt(Date.now()) * 1_000_000n;
    const bulkWritePromises = [];
    for (let b = 0; b < 12; b += 1) {
      const events = [];
      for (let j = 0; j < 100; j += 1) {
        const seq = b * 100 + j + 1;
        events.push({
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: "1.0.0-rc1",
          event_id: `evt_bulk_${seq}`,
          producer_id: "prod_bulk_export",
          producer_seq: String(seq),
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: (bulkBaseNs + BigInt(seq)).toString(),
          project_id: "proj_e2e",
          run_id: "run_export_bulk",
          payload: { method: "GET", route: "/bulk", status_code: 200, body_omitted: true },
        });
      }
      const payload = JSON.stringify({
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: "1.0.0-rc1",
        batch_id: `batch_bulk_${b}`,
        producer_id: "prod_bulk_export",
        sent_unix_ns: bulkBaseNs.toString(),
        dropped_before_batch: "0",
        events,
      });
      bulkWritePromises.push(
        httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${producerToken}`,
            "content-type": "application/json",
          },
          body: payload,
        }),
      );
    }
    const concurrentReadPromises = [
      httpRequest(`${collector.baseUrl}/v1/admin/status`, {
        method: "GET",
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      httpRequest(`${collector.baseUrl}/v1/admin/runs/run_iso_a`, {
        method: "GET",
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      httpRequest(`${collector.baseUrl}/v1/admin/events?run_id=run_iso_a&limit=50`, {
        method: "GET",
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    ];
    const [bulkWriteResults, concurrentReadResults] = await Promise.all([
      Promise.all(bulkWritePromises),
      Promise.all(concurrentReadPromises),
    ]);
    for (const r of bulkWriteResults) {
      assert.equal(r.status, 200, `bulk ingest failed: ${r.body}`);
    }
    for (const r of concurrentReadResults) {
      assert.equal(r.status, 200, `concurrent WAL read failed: ${r.body}`);
    }

    // Single-page HTTP /v1/admin/export must explicitly report X-Bdev-Export-Truncated + X-Bdev-Next-Cursor.
    const httpExp1 = await httpRequest(`${collector.baseUrl}/v1/admin/export`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ run_id: "run_export_bulk", format: "jsonl" }),
    });
    assert.equal(httpExp1.status, 200);
    assert.equal(httpExp1.headers["x-bdev-export-truncated"], "true");
    assert.equal(httpExp1.headers["x-bdev-export-count"], "1000");
    assert.ok(httpExp1.headers["x-bdev-next-cursor"], "truncated export must emit X-Bdev-Next-Cursor");

    // CLI bdev-devtools export --format jsonl (no --max-records) must drain all 1,200 lines cleanly.
    const bulkJsonlOut = path.join(tmpRoot, "bulk-export.jsonl");
    const bulkCliMeta = await runCliJson(binPath, [
      "export",
      "--run-id",
      "run_export_bulk",
      "--format",
      "jsonl",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--out",
      bulkJsonlOut,
      "--json",
    ]);
    assert.equal(bulkCliMeta.ok, true);
    assert.equal(bulkCliMeta.exported_records, 1200);
    assert.equal(bulkCliMeta.truncated, false);
    const bulkLines = fs
      .readFileSync(bulkJsonlOut, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    assert.equal(bulkLines.length, 1200, `CLI JSONL export must write all 1,200 lines (got ${bulkLines.length})`);
    for (const line of [bulkLines[0], bulkLines[999], bulkLines[1199]]) {
      assert.ok(JSON.parse(line).event_id.startsWith("evt_bulk_"));
    }
    console.log("[e2e] Proof 6b (P1.4 composite scopes, P1.5 concurrent WAL reads, P2.5 1,200-line JSONL export): PASS");

    // -------------------------------------------------------------------------
    // Proof 6c (P2 concurrent-read contention): 3 concurrent readers x 60 reads
    // (180 GET /v1/admin/runs/<id>) overlapping with 60 concurrent writer batches
    // -> 180/180 HTTP 200, 60/60 writes HTTP 200, zero HTTP 500s, exact counts.
    // -------------------------------------------------------------------------
    const ctBaseNs = BigInt(Date.now()) * 1_000_000n;
    const ctTargetEvents = [];
    for (let i = 1; i <= 20; i += 1) {
      ctTargetEvents.push({
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: "1.0.0-rc1",
        event_id: `evt_ct_target_${i}`,
        producer_id: "prod_ct_target",
        producer_seq: String(i),
        kind: "http.request",
        evidence_source: "instrumented_span",
        completeness: "complete",
        time_unix_ns: (ctBaseNs + BigInt(i)).toString(),
        trace_id: `1000000000000000000000000000${String(i).padStart(4, "0")}`,
        span_id: `200000000000${String(i).padStart(4, "0")}`,
        trace_flags: "01",
        project_id: "proj_e2e",
        run_id: "run_contention_target",
        request_id: `req_ct_target_${i}`,
        payload: { method: "GET", route: "/contention/target", status_code: 200, body_omitted: true },
      });
    }
    const ctSeedRes = await httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: "1.0.0-rc1",
        batch_id: "batch_ct_target",
        producer_id: "prod_ct_target",
        sent_unix_ns: ctBaseNs.toString(),
        dropped_before_batch: "0",
        events: ctTargetEvents,
      }),
    });
    assert.equal(ctSeedRes.status, 200, `contention target seed failed: ${ctSeedRes.body}`);

    const readerTasks = [0, 1, 2].map(async (readerId) => {
      let okCount = 0;
      let err500Count = 0;
      for (let iter = 0; iter < 60; iter += 1) {
        const res = await httpRequest(`${collector.baseUrl}/v1/admin/runs/run_contention_target`, {
          method: "GET",
          headers: { authorization: `Bearer ${adminToken}` },
        });
        if (res.status === 500) {
          err500Count += 1;
        }
        assert.equal(
          res.status,
          200,
          `contention reader ${readerId} iter ${iter} returned HTTP ${res.status}: ${res.body}`,
        );
        const parsed = JSON.parse(res.body);
        assert.equal(
          parsed.attributed_events.length,
          20,
          `contention reader ${readerId} iter ${iter} expected 20 attributed_events, got ${parsed.attributed_events.length}`,
        );
        okCount += 1;
      }
      return { okCount, err500Count };
    });

    const writerTask = (async () => {
      let writeOkCount = 0;
      for (let w = 0; w < 60; w += 1) {
        const events = [];
        for (let k = 0; k < 5; k += 1) {
          const seq = w * 5 + k + 1;
          events.push({
            contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
            schema_version: "1.0.0-rc1",
            event_id: `evt_ct_write_${seq}`,
            producer_id: "prod_ct_writer",
            producer_seq: String(seq),
            kind: "http.request",
            evidence_source: "instrumented_span",
            completeness: "complete",
            time_unix_ns: (ctBaseNs + BigInt(1000 + seq)).toString(),
            trace_id: `3000000000000000000000000000${String(seq).padStart(4, "0")}`,
            span_id: `400000000000${String(seq).padStart(4, "0")}`,
            trace_flags: "01",
            project_id: "proj_e2e",
            run_id: "run_contention_writer",
            request_id: `req_ct_write_${seq}`,
            payload: { method: "POST", route: "/contention/write", status_code: 200, body_omitted: true },
          });
        }
        const res = await httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${producerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
            schema_version: "1.0.0-rc1",
            batch_id: `batch_ct_write_${w}`,
            producer_id: "prod_ct_writer",
            sent_unix_ns: (ctBaseNs + BigInt(1000 + w)).toString(),
            dropped_before_batch: "0",
            events,
          }),
        });
        assert.equal(res.status, 200, `contention writer batch ${w} returned HTTP ${res.status}: ${res.body}`);
        writeOkCount += 1;
      }
      return writeOkCount;
    })();

    const [readerResults, writerOkCount] = await Promise.all([Promise.all(readerTasks), writerTask]);
    const totalReadsOk = readerResults.reduce((acc, r) => acc + r.okCount, 0);
    const totalReads500 = readerResults.reduce((acc, r) => acc + r.err500Count, 0);
    assert.equal(totalReadsOk, 180, `expected 180/180 reads HTTP 200, got ${totalReadsOk}`);
    assert.equal(totalReads500, 0, `expected 0 HTTP 500 reads, got ${totalReads500}`);
    assert.equal(writerOkCount, 60, `expected 60/60 writes HTTP 200, got ${writerOkCount}`);

    const writerRunView = await runCliJson(binPath, [
      "run",
      "run_contention_writer",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(writerRunView.attributed_events.length, 300, "all 60x5=300 concurrent writer events must persist");
    console.log("[e2e] Proof 6c (P2 concurrent-read contention: 180/180 reads 200, 60/60 writes 200, 0 HTTP 500): PASS");

    // -------------------------------------------------------------------------
    // Proof 7: Physical user deletion increments db_generation & scrubs disk bytes
    // -------------------------------------------------------------------------
    const deleteCanaryRoute = "delete-canary-9f3a8c7e1b2d";
    const deleteEvent = {
      contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
      schema_version: "1.0.0-rc1",
      event_id: "evt_delete_target_01",
      producer_id: "prod_delete_test",
      producer_seq: "1",
      kind: "http.request",
      evidence_source: "instrumented_span",
      completeness: "complete",
      time_unix_ns: (BigInt(Date.now()) * 1_000_000n).toString(),
      project_id: "proj_e2e",
      run_id: "run_delete_target",
      payload: {
        method: "GET",
        route: `/api/${deleteCanaryRoute}`,
        status_code: 200,
        body_omitted: true,
      },
    };
    const delIngRes = await httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(deleteEvent),
    });
    assert.equal(delIngRes.status, 200, `delete target ingest failed: ${delIngRes.body}`);
    assert.ok(
      scanDataDirForBytes(dataDir, deleteCanaryRoute).length > 0,
      "canary bytes must be present on disk before physical deletion",
    );

    const statusPreDelete = await runCliJson(binPath, [
      "status",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    const genBeforeDelete = BigInt(statusPreDelete.db_generation);

    const delOut = await runCliJson(binPath, [
      "delete",
      "--run-id",
      "run_delete_target",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(delOut.ok, true);
    assert.ok(delOut.deleted_records >= 1, "delete must report deleted_records >= 1");
    assert.ok(BigInt(delOut.db_generation) > genBeforeDelete, "delete must increment db_generation");

    const runsAfterDelete = await runCliJson(binPath, [
      "runs",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    const idsAfterDelete = new Set(runsAfterDelete.runs.map((r) => r.run_id));
    assert.ok(!idsAfterDelete.has("run_delete_target"), "deleted run must disappear from runs listing");
    assert.ok(idsAfterDelete.has("run_iso_b"), "non-target run run_iso_b must survive deletion");

    const deletedRunView = await runCliJson(binPath, [
      "run",
      "run_delete_target",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(deletedRunView.attributed_events.length, 0, "deleted run must have 0 attributed_events");

    const survivingDiskHits = scanDataDirForBytes(dataDir, deleteCanaryRoute);
    assert.equal(
      survivingDiskHits.length,
      0,
      `deleted canary bytes survived on disk in: ${survivingDiskHits.join(", ")}`,
    );
    console.log("[e2e] Proof 7 (physical user deletion + zero deleted canary bytes on disk): PASS");

    // -------------------------------------------------------------------------
    // Proof 7b: Scoped user deletion refuses byte-identical retransmission both
    // LIVE and AFTER collector restart on the same --data-dir while sibling run
    // from the same producer stays intact.
    // -------------------------------------------------------------------------
    const delRetransBaseNs = BigInt(Date.now()) * 1_000_000n;
    const makeDelRetransBatch = (batchId, runId, seqOffset) => {
      const events = [];
      for (let i = 1; i <= 10; i += 1) {
        const seq = seqOffset + i;
        events.push({
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: "1.0.0-rc1",
          event_id: `evt_del_rt_${seq}`,
          producer_id: "prod_del_retransmit",
          producer_seq: String(seq),
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: (delRetransBaseNs + BigInt(seq)).toString(),
          trace_id: `5000000000000000000000000000${String(seq).padStart(4, "0")}`,
          span_id: `600000000000${String(seq).padStart(4, "0")}`,
          trace_flags: "01",
          project_id: "proj_del_retransmit",
          run_id: runId,
          request_id: `req_del_rt_${seq}`,
          payload: { method: "GET", route: `/del-rt/${runId}/${i}`, status_code: 200, body_omitted: true },
        });
      }
      return JSON.stringify({
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: "1.0.0-rc1",
        batch_id: batchId,
        producer_id: "prod_del_retransmit",
        sent_unix_ns: (delRetransBaseNs + BigInt(seqOffset)).toString(),
        dropped_before_batch: "0",
        events,
      });
    };

    const batchRun1Raw = makeDelRetransBatch("batch_del_e2e_1", "run_del_e2e_1", 0);
    const batchRun2Raw = makeDelRetransBatch("batch_del_e2e_2", "run_del_e2e_2", 10);

    const ingRun1Res = await httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: batchRun1Raw,
    });
    assert.equal(ingRun1Res.status, 200, `run_del_e2e_1 initial ingest failed: ${ingRun1Res.body}`);
    const ingRun1Ack = JSON.parse(ingRun1Res.body);
    assert.equal(ingRun1Ack.accepted, 10, `expected 10 accepted for run_del_e2e_1, got ${ingRun1Res.body}`);
    assert.equal(ingRun1Ack.rejected, 0);

    const ingRun2Res = await httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: batchRun2Raw,
    });
    assert.equal(ingRun2Res.status, 200, `run_del_e2e_2 initial ingest failed: ${ingRun2Res.body}`);
    const ingRun2Ack = JSON.parse(ingRun2Res.body);
    assert.equal(ingRun2Ack.accepted, 10, `expected 10 accepted for run_del_e2e_2, got ${ingRun2Res.body}`);
    assert.equal(ingRun2Ack.rejected, 0);

    // Delete only run_del_e2e_1 via POST /v1/admin/delete.
    const delRun1Res = await httpRequest(`${collector.baseUrl}/v1/admin/delete`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ run_id: "run_del_e2e_1" }),
    });
    assert.equal(delRun1Res.status, 200, `delete run_del_e2e_1 failed: ${delRun1Res.body}`);
    const delRun1Out = JSON.parse(delRun1Res.body);
    assert.equal(delRun1Out.deleted_records, 10, `expected deleted_records == 10, got ${delRun1Res.body}`);

    // Retransmit byte-identical original run_del_e2e_1 batch LIVE -> must refuse all 10.
    const liveRetransRes = await httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: batchRun1Raw,
    });
    assert.equal(liveRetransRes.status, 200, `live retransmit failed: ${liveRetransRes.body}`);
    const liveRetransAck = JSON.parse(liveRetransRes.body);
    assert.equal(liveRetransAck.accepted, 0, `live retransmit must accept 0, got ${liveRetransRes.body}`);
    assert.equal(liveRetransAck.rejected, 10, `live retransmit must reject 10, got ${liveRetransRes.body}`);

    const evRun1LiveRes = await httpRequest(`${collector.baseUrl}/v1/admin/events?run_id=run_del_e2e_1`, {
      method: "GET",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(evRun1LiveRes.status, 200);
    assert.equal(JSON.parse(evRun1LiveRes.body).events.length, 0, "run_del_e2e_1 must stay at 0 events after live retransmit");

    // Restart collector on the SAME --data-dir and re-verify deletion + identical retransmit refusal.
    const shutPreRetrans = await runCliJson(binPath, [
      "shutdown",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(shutPreRetrans.ok, true);
    const exitPreRetrans = await collector.exitPromise;
    assert.equal(exitPreRetrans.code, 0, "collector shutdown before Proof 7b restart must exit 0");
    collector = null;

    const readyFile3 = path.join(tmpRoot, "ready-3.json");
    collector = await startCollector(binPath, dataDir, readyFile3);

    const evRun1PostRestartPreRes = await httpRequest(`${collector.baseUrl}/v1/admin/events?run_id=run_del_e2e_1`, {
      method: "GET",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(evRun1PostRestartPreRes.status, 200);
    assert.equal(
      JSON.parse(evRun1PostRestartPreRes.body).events.length,
      0,
      "run_del_e2e_1 must still return 0 events immediately after restart",
    );

    const postRestartRetransRes = await httpRequest(`${collector.baseUrl}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${producerToken}`,
        "content-type": "application/json",
      },
      body: batchRun1Raw,
    });
    assert.equal(postRestartRetransRes.status, 200, `post-restart retransmit failed: ${postRestartRetransRes.body}`);
    const postRestartRetransAck = JSON.parse(postRestartRetransRes.body);
    assert.equal(
      postRestartRetransAck.accepted,
      0,
      `post-restart retransmit must accept 0, got ${postRestartRetransRes.body}`,
    );
    assert.equal(
      postRestartRetransAck.rejected,
      10,
      `post-restart retransmit must reject 10, got ${postRestartRetransRes.body}`,
    );

    const evRun1PostRestartRes = await httpRequest(`${collector.baseUrl}/v1/admin/events?run_id=run_del_e2e_1`, {
      method: "GET",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(evRun1PostRestartRes.status, 200);
    assert.equal(
      JSON.parse(evRun1PostRestartRes.body).events.length,
      0,
      "run_del_e2e_1 must stay at 0 events after post-restart retransmit",
    );

    const evRun2PostRestartRes = await httpRequest(`${collector.baseUrl}/v1/admin/events?run_id=run_del_e2e_2`, {
      method: "GET",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(evRun2PostRestartRes.status, 200);
    assert.equal(
      JSON.parse(evRun2PostRestartRes.body).events.length,
      10,
      "sibling run_del_e2e_2 must remain intact with 10 events across deletion and restart",
    );
    console.log("[e2e] Proof 7b (scoped user-deletion live + post-restart identical retransmission refusal): PASS");

    // -------------------------------------------------------------------------
    // Proof 8: Collector-down fail-open (app stays 200 OK without hanging)
    // -------------------------------------------------------------------------
    const shut2 = await runCliJson(binPath, [
      "shutdown",
      "--url",
      collector.baseUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    assert.equal(shut2.ok, true);
    const exit2 = await collector.exitPromise;
    assert.equal(exit2.code, 0, "second collector shutdown must exit 0");
    collector = null;

    const t0 = Date.now();
    const downResp = await httpRequest(`${appServer.baseUrl}/api/items`, {
      method: "GET",
      headers: {
        "x-bdev-run-id": "run_collector_down",
        "x-bdev-project-id": "proj_e2e",
      },
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(downResp.status, 200, "instrumented app must fail open with 200 OK when collector is down");
    assert.ok(elapsedMs < 1500, `collector-down user request must not stall (took ${elapsedMs}ms)`);
    assert.equal(JSON.parse(downResp.body).ok, true);

    await sdkClient.shutdown();
    sdkClient = null;
    await closeHttpServer(appServer.server);
    appServer = null;
    console.log("[e2e] Proof 8 (collector-down fail-open): PASS");
    // -------------------------------------------------------------------------
    // Proof 8b (P2.3): Startup reduced --max-live-bytes cap enforced on restart
    // -------------------------------------------------------------------------
    const capDataDir = path.join(tmpRoot, "size-cap-data");
    const capReady1 = path.join(tmpRoot, "cap-ready-1.json");
    const capReady2 = path.join(tmpRoot, "cap-ready-2.json");
    let capCollector = await startCollector(binPath, capDataDir, capReady1, ["--max-live-bytes", "1048576"]);
    const capProdTok = fs.readFileSync(path.join(capDataDir, "producer.token"), "utf8").trim();
    const capAdminFile = path.join(capDataDir, "admin.token");
    const capNow = BigInt(Date.now()) * 1_000_000n;
    const capEvents = [];
    for (let i = 1; i <= 20; i += 1) {
      capEvents.push({
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: "1.0.0-rc1",
        event_id: `evt_cap_${i}`,
        producer_id: "prod_cap_repro",
        producer_seq: String(i),
        kind: "http.request",
        evidence_source: "instrumented_span",
        completeness: "complete",
        time_unix_ns: (capNow + BigInt(i)).toString(),
        project_id: "proj_cap",
        run_id: `run_cap_${i}`,
        payload: {
          method: "GET",
          route: `/api/cap-pad/${"x".repeat(400)}/${i}`,
          status_code: 200,
          body_omitted: true,
        },
      });
    }
    const capIngRes = await httpRequest(`${capCollector.baseUrl}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${capProdTok}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: "1.0.0-rc1",
        batch_id: "batch_cap_repro",
        producer_id: "prod_cap_repro",
        sent_unix_ns: capNow.toString(),
        dropped_before_batch: "0",
        events: capEvents,
      }),
    });
    assert.equal(capIngRes.status, 200, `size-cap seed ingest failed: ${capIngRes.body}`);
    const capPreStatus = await runCliJson(binPath, [
      "status",
      "--url",
      capCollector.baseUrl,
      "--token-file",
      capAdminFile,
      "--json",
    ]);
    assert.equal(capPreStatus.retained_records, 20);
    assert.ok(capPreStatus.live_bytes > 4096, `expected > 4096 live_bytes before restart, got ${capPreStatus.live_bytes}`);

    await runCliJson(binPath, [
      "shutdown",
      "--url",
      capCollector.baseUrl,
      "--token-file",
      capAdminFile,
      "--json",
    ]);
    const capExit1 = await capCollector.exitPromise;
    assert.equal(capExit1.code, 0);

    // Restart with reduced --max-live-bytes 1024 and verify startup enforces cap with zero new writes.
    capCollector = await startCollector(binPath, capDataDir, capReady2, ["--max-live-bytes", "1024"]);
    const capPostStatus = await runCliJson(binPath, [
      "status",
      "--url",
      capCollector.baseUrl,
      "--token-file",
      capAdminFile,
      "--json",
    ]);
    assert.ok(
      capPostStatus.live_bytes <= 1024,
      `startup must enforce reduced --max-live-bytes 1024 (got live_bytes=${capPostStatus.live_bytes})`,
    );
    assert.ok(capPostStatus.retained_records < 20, "reduced startup size cap must evict excess records");
    assert.ok(BigInt(capPostStatus.loss_ledger.evicted_events) > 0n, "startup size eviction must record evicted_events");

    await runCliJson(binPath, [
      "shutdown",
      "--url",
      capCollector.baseUrl,
      "--token-file",
      capAdminFile,
      "--json",
    ]);
    const capExit2 = await capCollector.exitPromise;
    assert.equal(capExit2.code, 0);
    console.log("[e2e] Proof 8b (P2.3 startup reduced --max-live-bytes enforcement): PASS");

    console.log("[e2e] ALL VERTICAL-SLICE E2E PROOFS PASSED");
  } finally {
    if (sdkClient) {
      try {
        await sdkClient.shutdown();
      } catch {
        // Ignore cleanup errors.
      }
    }
    await cleanupAll(tmpRoot);
  }
}

main().catch((err) => {
  console.error("[e2e] FAILED:", err);
  process.exit(1);
});
