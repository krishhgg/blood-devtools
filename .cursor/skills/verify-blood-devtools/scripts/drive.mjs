#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import {
  computePrimaryKeyDigest,
  createDevToolsClient,
  createSqliteInspector,
  instrumentedFetch,
  wrapHttpHandler,
} from "../../../../sdk/node/src/index.mjs";
import {
  EXPECTED_SCHEMA_VERSION,
  EXPECTED_SERVICE,
  OTLP_FIXTURES_DIR,
  REPO_ROOT,
  assertSeparateDirectories,
  checkTokenFiles,
  execFileAsync,
  httpRequest,
  isPidAlive,
  looksLikeCollectorCommand,
  parseCliFlags,
  rawTcpHttpRequest,
  readPidCommand,
  readState,
  requireStringFlag,
  runCli,
  runCliJson,
  sanitizeReadyForArtifact,
  scanDataDirForBytes,
  startCollectorDetached,
  stopCollectorGracefully,
  writeJsonArtifact,
  writeStateAtomic,
} from "./lib.mjs";

const ALL_FEATURES = [
  "collector-lifecycle-and-auth",
  "ingest-and-attribution",
  "redaction-export-and-deletion",
  "fail-open-node-sdk",
  "http-and-db-evidence-contract",
  "http-inspector",
  "sqlite-inspector",
  "postgres-inspector",
  "dual-db-conversation-42",
];

const EPHEMERAL_PG_PREFIX = "bdev_pg_test_";

function startInstrumentedAppServer(client, { onItemsRequestEnter = null } = {}) {
  return new Promise((resolve, reject) => {
    const handler = wrapHttpHandler(client, async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/api/items") {
        const delayMs = Number(url.searchParams.get("delay_ms") ?? "0");
        const runTag = String(req.headers["x-bdev-run-id"] ?? "none");
        if (typeof onItemsRequestEnter === "function") {
          await onItemsRequestEnter(runTag);
        }
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        client.recordDbQuery({
          engine: "postgres",
          operation: "select",
          statement: `SELECT id, name FROM items WHERE run_tag = '${runTag}' AND api_key = 'CANARY_VERIFY_SQL_PARAM_777'`,
          table: "items",
          row_count: 2,
        });
        client.recordRedisCommand({
          command: "SET",
          key: `session:${runTag}:CANARY_VERIFY_REDIS_KEY_888`,
          value: "CANARY_VERIFY_REDIS_VAL_888",
          hit: true,
        });
        client.recordAiCall({
          provider: "openai",
          model: "gpt-4o-mini",
          prompt: "CANARY_VERIFY_AI_PROMPT_999",
          output: "CANARY_VERIFY_AI_OUTPUT_999",
          input_tokens: 42,
          output_tokens: 18,
        });
        client.recordError({
          error_type: "DatabaseError",
          message:
            'invalid input syntax for type integer: "a"synthetic-private-row-canary"\n' +
            "request failed for /account/reset/qmwzptlskavhxrneubjfcio",
          handled: true,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, route: "/api/items", run_id: runTag }));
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

async function closeServer(server) {
  if (!server) {
    return;
  }
  await new Promise((resolve) => server.close(() => resolve()));
}

async function restartCollectorAndUpdateState(statePath, state) {
  const nextIndex = (state.restart_count ?? 0) + 2;
  const readyFile = path.join(state.scratch_dir, `ready-${nextIndex}.json`);
  const stdoutLogPath = path.join(state.scratch_dir, `collector-${nextIndex}.stdout.log`);
  const stderrLogPath = path.join(state.scratch_dir, `collector-${nextIndex}.stderr.log`);

  const restarted = await startCollectorDetached({
    binPath: state.binary,
    dataDir: state.data_dir,
    readyFile,
    stdoutLogPath,
    stderrLogPath,
    onSpawned: (pid) => {
      state.pid = pid;
      if (!Array.isArray(state.pid_history)) {
        state.pid_history = [];
      }
      if (!state.pid_history.includes(pid)) {
        state.pid_history.push(pid);
      }
      state.status = "restarting";
      writeStateAtomic(statePath, state);
    },
  });

  state.pid = restarted.pid;
  state.url = restarted.baseUrl;
  state.port = restarted.port;
  state.ready_file = readyFile;
  state.stdout_log = stdoutLogPath;
  state.stderr_log = stderrLogPath;
  state.version = restarted.ready.version;
  state.schema_version = restarted.doctor.schema_version;
  state.db_generation = restarted.ready.db_generation;
  state.restart_count = (state.restart_count ?? 0) + 1;
  state.status = "ready";
  writeStateAtomic(statePath, state);
  return restarted;
}

async function driveCollectorLifecycleAndAuth(statePath, state, evidenceDir) {
  const outDir = path.join(evidenceDir, "collector-lifecycle-and-auth");
  fs.mkdirSync(outDir, { recursive: true });
  const tokens = checkTokenFiles(state.data_dir);

  // Known-good: /healthz minimal 3-key liveness payload.
  const healthzResp = await httpRequest(`${state.url}/healthz`);
  assert.equal(healthzResp.status, 200);
  const healthzJson = JSON.parse(healthzResp.body);
  assert.deepEqual(healthzJson, {
    ok: true,
    service: EXPECTED_SERVICE,
    schema_version: EXPECTED_SCHEMA_VERSION,
  });

  // Known-broken: missing and invalid bearer token -> 401 + WWW-Authenticate: Bearer.
  const auth401Checks = [];
  for (const [method, endpoint] of [
    ["GET", "/v1/admin/status"],
    ["POST", "/v1/bdev/events"],
    ["POST", "/v1/traces"],
  ]) {
    const missing = await httpRequest(`${state.url}${endpoint}`, { method });
    assert.equal(missing.status, 401, `${method} ${endpoint} without token must return 401`);
    assert.equal(missing.headers["www-authenticate"], "Bearer");

    const invalid = await httpRequest(`${state.url}${endpoint}`, {
      method,
      headers: { authorization: `Bearer ${"f".repeat(64)}` },
    });
    assert.equal(invalid.status, 401, `${method} ${endpoint} with bad token must return 401`);
    assert.equal(invalid.headers["www-authenticate"], "Bearer");
    auth401Checks.push({
      method,
      endpoint,
      missing_status: missing.status,
      missing_www_authenticate: missing.headers["www-authenticate"],
      invalid_status: invalid.status,
      invalid_www_authenticate: invalid.headers["www-authenticate"],
    });
  }

  // Known-broken: wrong-role bearer tokens -> 403.
  const role403Checks = [];
  for (const [method, endpoint, body] of [
    ["GET", "/v1/admin/status", null],
    ["GET", "/v1/admin/runs", null],
    ["POST", "/v1/admin/delete", JSON.stringify({ run_id: "run_verify_lifecycle" })],
    ["POST", "/v1/admin/export", JSON.stringify({})],
  ]) {
    const res = await httpRequest(`${state.url}${endpoint}`, {
      method,
      headers: {
        authorization: `Bearer ${tokens.producerToken}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body,
    });
    assert.equal(res.status, 403, `Producer token on ${method} ${endpoint} must return 403`);
    role403Checks.push({ token_role: "producer", method, endpoint, status: res.status });
  }

  for (const endpoint of ["/v1/bdev/events", "/v1/traces", "/v1/logs", "/v1/metrics"]) {
    const res = await httpRequest(`${state.url}${endpoint}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.adminToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(res.status, 403, `Admin token on POST ${endpoint} must return 403`);
    role403Checks.push({ token_role: "admin", method: "POST", endpoint, status: res.status });
  }

  // Known-broken: spoofed Host and cross-site Origin -> 403 (even on /healthz).
  const spoofedHostRaw = await rawTcpHttpRequest(
    state.port,
    `GET /healthz HTTP/1.1\r\nHost: evil.example:${state.port}\r\nConnection: close\r\n\r\n`,
  );
  const spoofedHostLine = spoofedHostRaw.split("\r\n")[0];
  assert.ok(spoofedHostLine.startsWith("HTTP/1.1 403"), `Spoofed Host must return 403, got ${spoofedHostLine}`);

  const crossOriginHealthRaw = await rawTcpHttpRequest(
    state.port,
    `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${state.port}\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n`,
  );
  const crossOriginHealthLine = crossOriginHealthRaw.split("\r\n")[0];
  assert.ok(
    crossOriginHealthLine.startsWith("HTTP/1.1 403"),
    `Cross-site Origin on /healthz must return 403, got ${crossOriginHealthLine}`,
  );

  const crossOriginAdmin = await httpRequest(`${state.url}/v1/admin/status`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${tokens.adminToken}`,
      origin: "https://evil.example",
    },
  });
  assert.equal(crossOriginAdmin.status, 403, "Cross-site Origin on /v1/admin/status must return 403");

  // Known-broken: oversized Content-Length -> 413 with limit_bytes.
  const limitBytes = 4 * 1024 * 1024;
  const oversizedRaw = await rawTcpHttpRequest(
    state.port,
    `POST /v1/bdev/events HTTP/1.1\r\nHost: 127.0.0.1:${state.port}\r\nAuthorization: Bearer ${tokens.producerToken}\r\nContent-Type: application/json\r\nContent-Length: ${limitBytes + 1024}\r\nConnection: close\r\n\r\n`,
  );
  const oversizedLine = oversizedRaw.split("\r\n")[0];
  assert.ok(oversizedLine.startsWith("HTTP/1.1 413"), `Oversized Content-Length must return 413, got ${oversizedLine}`);
  assert.ok(oversizedRaw.includes(`"limit_bytes":${limitBytes}`), "413 body must report configured limit_bytes");

  // Known-broken: non-loopback serve host and non-loopback CLI URL rejected.
  const nonLoopbackServe = await runCli(
    state.binary,
    ["serve", "--data-dir", path.join(state.scratch_dir, "unused-nonloopback"), "--host", "0.0.0.0", "--port", "0"],
    { expectExitCode: 1 },
  );
  const nonLoopbackDoctor = await runCli(
    state.binary,
    ["doctor", "--url", "http://example.com:4318", "--token-file", state.admin_token_file, "--json"],
    { expectExitCode: 1 },
  );

  writeJsonArtifact(path.join(outDir, "security-controls.json"), {
    feature: "collector-lifecycle-and-auth",
    healthz: healthzJson,
    token_check: tokens.summary,
    auth_401_checks: auth401Checks,
    wrong_role_403_checks: role403Checks,
    spoofed_host_status_line: spoofedHostLine,
    cross_origin_healthz_status_line: crossOriginHealthLine,
    cross_origin_admin_status: crossOriginAdmin.status,
    oversized_413_status_line: oversizedLine,
    non_loopback_serve_exit_code: nonLoopbackServe.code,
    non_loopback_doctor_exit_code: nonLoopbackDoctor.code,
  });

  // Ingest one causally anchored probe event so offline queries and restart persistence verify real records.
  const probeEvent = {
    contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
    schema_version: EXPECTED_SCHEMA_VERSION,
    event_id: "evt_verify_lifecycle_01",
    producer_id: "prod_verify_lifecycle",
    producer_seq: "1",
    kind: "http.request",
    evidence_source: "instrumented_span",
    completeness: "complete",
    time_unix_ns: (BigInt(Date.now()) * 1_000_000n).toString(),
    trace_id: "11111111111111111111111111111111",
    span_id: "1111111111111111",
    request_id: "req_verify_lifecycle_01",
    project_id: "proj_verify",
    run_id: "run_verify_lifecycle",
    payload: {
      method: "GET",
      route: "/api/lifecycle-probe",
      status_code: 200,
      body_omitted: true,
    },
  };
  const probeRes = await httpRequest(`${state.url}/v1/bdev/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.producerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(probeEvent),
  });
  assert.equal(probeRes.status, 200, `Lifecycle probe ingest failed: ${probeRes.body}`);

  const statusBefore = (
    await runCliJson(state.binary, [
      "status",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ])
  ).json;
  assert.ok(statusBefore.retained_records >= 1);

  const oldPid = state.pid;
  const stopRes = await stopCollectorGracefully({
    binPath: state.binary,
    dataDir: state.data_dir,
    url: state.url,
    adminTokenFile: state.admin_token_file,
    pid: oldPid,
  });
  assert.equal(stopRes.method, "graceful_shutdown", "Collector must exit cleanly via shutdown CLI");
  assert.equal(isPidAlive(oldPid), false, `Old collector PID ${oldPid} must be dead after shutdown`);

  // Offline CLI queries while collector is stopped.
  const offlineStatus = (
    await runCliJson(state.binary, ["status", "--data-dir", state.data_dir, "--json"])
  ).json;
  assert.equal(offlineStatus.retained_records, statusBefore.retained_records);
  assert.equal(offlineStatus.db_generation, statusBefore.db_generation);
  assert.deepEqual(offlineStatus.loss_ledger, statusBefore.loss_ledger);

  const offlineRuns = (
    await runCliJson(state.binary, ["runs", "--data-dir", state.data_dir, "--json"])
  ).json;
  assert.ok(
    offlineRuns.runs.some((r) => r.run_id === "run_verify_lifecycle"),
    "Offline runs listing must include run_verify_lifecycle",
  );

  const offlineRun = (
    await runCliJson(state.binary, [
      "run",
      "run_verify_lifecycle",
      "--data-dir",
      state.data_dir,
      "--json",
    ])
  ).json;
  assert.equal(
    offlineRun.attributed_events.length,
    1,
    `Offline run_verify_lifecycle must have 1 attributed event (got ${offlineRun.attributed_events.length})`,
  );

  // Restart collector against the same --data-dir and confirm token reuse and persistence.
  const restarted = await restartCollectorAndUpdateState(statePath, state);
  const tokensAfter = checkTokenFiles(state.data_dir);
  assert.equal(tokensAfter.producerToken, tokens.producerToken, "producer.token must be reused across restart");
  assert.equal(tokensAfter.adminToken, tokens.adminToken, "admin.token must be reused across restart");

  const statusAfter = (
    await runCliJson(state.binary, [
      "status",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ])
  ).json;
  assert.equal(statusAfter.retained_records, statusBefore.retained_records);
  assert.equal(statusAfter.db_generation, statusBefore.db_generation);
  assert.deepEqual(statusAfter.loss_ledger, statusBefore.loss_ledger);

  writeJsonArtifact(path.join(outDir, "restart-and-offline.json"), {
    feature: "collector-lifecycle-and-auth",
    old_pid: oldPid,
    new_pid: restarted.pid,
    shutdown: stopRes,
    restarted_ready: sanitizeReadyForArtifact(restarted.ready),
    tokens_reused_across_restart: true,
    status_before: statusBefore,
    offline_status: offlineStatus,
    offline_run_attributed_count: offlineRun.attributed_events.length,
    status_after: statusAfter,
  });

  return {
    feature: "collector-lifecycle-and-auth",
    ok: true,
    artifacts: [
      "collector-lifecycle-and-auth/security-controls.json",
      "collector-lifecycle-and-auth/restart-and-offline.json",
    ],
  };
}

async function driveIngestAndAttribution(state, evidenceDir) {
  const outDir = path.join(evidenceDir, "ingest-and-attribution");
  fs.mkdirSync(outDir, { recursive: true });
  const tokens = checkTokenFiles(state.data_dir);

  const sdkClient = createDevToolsClient({
    mode: "full",
    collectorUrl: state.url,
    producerToken: tokens.producerToken,
    flushIntervalMs: 50,
    gzip: true,
    requestTimeoutMs: 2_000,
  });
  let appServer = null;
  let releaseBarrier = null;
  try {
    let enteredCount = 0;
    let resolveBothActive;
    const bothActivePromise = new Promise((resolve) => {
      resolveBothActive = resolve;
    });
    const barrierPromise = new Promise((resolve) => {
      releaseBarrier = resolve;
    });

    appServer = await startInstrumentedAppServer(sdkClient, {
      onItemsRequestEnter: async () => {
        enteredCount += 1;
        if (enteredCount === 2) {
          resolveBothActive();
        }
        await barrierPromise;
      },
    });

    // Known-good: overlapping concurrent requests to the exact same route never cross-contaminate.
    const concurrentRequests = Promise.all([
      httpRequest(`${appServer.baseUrl}/api/items?delay_ms=25`, {
        method: "GET",
        headers: {
          "x-bdev-run-id": "run_verify_a",
          "x-bdev-fork-id": "fork_verify_a",
          "x-bdev-project-id": "proj_verify",
          authorization: "Bearer CANARY_VERIFY_AUTH_HEADER_111",
          cookie: "session=CANARY_VERIFY_COOKIE_HEADER_222",
        },
      }),
      httpRequest(`${appServer.baseUrl}/api/items?delay_ms=10`, {
        method: "GET",
        headers: {
          "x-bdev-run-id": "run_verify_b",
          "x-bdev-fork-id": "fork_verify_b",
          "x-bdev-project-id": "proj_verify",
          authorization: "Bearer CANARY_VERIFY_AUTH_HEADER_333",
          cookie: "session=CANARY_VERIFY_COOKIE_HEADER_444",
        },
      }),
    ]);

    // Known-broken / negative control: emit unscoped background DB query outside request context
    // WHILE both concurrent HTTP requests are actively in flight.
    await bothActivePromise;
    assert.equal(sdkClient.getContext(), null, "Unscoped control must run outside active request context");
    const unscopedEventId = "evt_verify_unscoped_bg_01";
    sdkClient.recordDbQuery({
      event_id: unscopedEventId,
      engine: "postgres",
      operation: "select",
      statement: "SELECT count(*) FROM background_jobs WHERE state = 'pending'",
      table: "background_jobs",
      row_count: 3,
    });
    releaseBarrier();
    releaseBarrier = null;

    const [respA, respB] = await concurrentRequests;
    assert.equal(respA.status, 200);
    assert.equal(respB.status, 200);

    await sdkClient.flush();

    const runA = (
      await runCliJson(state.binary, [
        "run",
        "run_verify_a",
        "--url",
        state.url,
        "--token-file",
        state.admin_token_file,
        "--json",
      ])
    ).json;
    const runB = (
      await runCliJson(state.binary, [
        "run",
        "run_verify_b",
        "--url",
        state.url,
        "--token-file",
        state.admin_token_file,
        "--json",
      ])
    ).json;

    assert.ok(runA.attributed_events.length >= 4, "run_verify_a must have >= 4 attributed events");
    assert.ok(runB.attributed_events.length >= 4, "run_verify_b must have >= 4 attributed events");
    for (const ev of runA.attributed_events) {
      assert.equal(ev.effective_run_id, "run_verify_a");
      assert.equal(ev.effective_fork_id, "fork_verify_a");
    }
    for (const ev of runB.attributed_events) {
      assert.equal(ev.effective_run_id, "run_verify_b");
      assert.equal(ev.effective_fork_id, "fork_verify_b");
    }

    const tracesA = new Set(runA.attributed_events.map((e) => e.effective_trace_id).filter(Boolean));
    const tracesB = new Set(runB.attributed_events.map((e) => e.effective_trace_id).filter(Boolean));
    assert.ok(tracesA.size >= 1 && tracesB.size >= 1);
    for (const t of tracesA) {
      assert.ok(!tracesB.has(t), "Overlapping same-route requests must have distinct trace_ids");
    }

    // P2.1: Durable ingest_seq on /v1/admin/runs/<run_id> must match /v1/admin/events.
    const ingestSeqParity = {};
    for (const [targetRunId, runViewObj] of [
      ["run_verify_a", runA],
      ["run_verify_b", runB],
    ]) {
      const evResp = await httpRequest(
        `${state.url}/v1/admin/events?run_id=${encodeURIComponent(targetRunId)}&limit=100`,
        {
          method: "GET",
          headers: { authorization: `Bearer ${tokens.adminToken}` },
        },
      );
      assert.equal(evResp.status, 200, `GET /v1/admin/events for ${targetRunId} failed: ${evResp.body}`);
      const evRows = JSON.parse(evResp.body).events;
      const durableByEventId = new Map(
        evRows
          .filter((row) => row.record && row.record.event_id)
          .map((row) => [row.record.event_id, String(row.ingest_seq)]),
      );
      assert.ok(durableByEventId.size >= 4, `Expected >= 4 durable events for ${targetRunId}`);
      const matchedPairs = [];
      for (const attr of runViewObj.attributed_events) {
        const expectedSeq = durableByEventId.get(attr.event_id);
        assert.equal(
          String(attr.ingest_seq),
          expectedSeq,
          `RunView ingest_seq for ${attr.event_id} must match durable /v1/admin/events ingest_seq`,
        );
        matchedPairs.push({ event_id: attr.event_id, ingest_seq: String(attr.ingest_seq) });
      }
      ingestSeqParity[targetRunId] = matchedPairs;
    }

    // P1.4: Shared run_id across two distinct (project_id, fork_id) scopes returns two distinct scoped summaries in /v1/admin/runs.
    const scopeNow = BigInt(Date.now()) * 1_000_000n;
    const sharedScopeBatch = {
      contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
      schema_version: EXPECTED_SCHEMA_VERSION,
      batch_id: "batch_verify_shared_scope",
      producer_id: "prod_verify_shared_scope",
      sent_unix_ns: scopeNow.toString(),
      dropped_before_batch: "0",
      events: [
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: EXPECTED_SCHEMA_VERSION,
          event_id: "evt_verify_scope_1a",
          producer_id: "prod_verify_shared_scope",
          producer_seq: "1",
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: (scopeNow + 1n).toString(),
          trace_id: "33333333333333333333333333333331",
          span_id: "3333333333333331",
          project_id: "proj_verify_scope_1",
          fork_id: "fork_verify_scope_1",
          run_id: "run_verify_shared_scope",
          payload: { method: "GET", route: "/scope/1a", status_code: 200, body_omitted: true },
        },
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: EXPECTED_SCHEMA_VERSION,
          event_id: "evt_verify_scope_1b",
          producer_id: "prod_verify_shared_scope",
          producer_seq: "2",
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: (scopeNow + 2n).toString(),
          trace_id: "33333333333333333333333333333332",
          span_id: "3333333333333332",
          project_id: "proj_verify_scope_1",
          fork_id: "fork_verify_scope_1",
          run_id: "run_verify_shared_scope",
          payload: { method: "GET", route: "/scope/1b", status_code: 200, body_omitted: true },
        },
        {
          contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
          schema_version: EXPECTED_SCHEMA_VERSION,
          event_id: "evt_verify_scope_2a",
          producer_id: "prod_verify_shared_scope",
          producer_seq: "3",
          kind: "http.request",
          evidence_source: "instrumented_span",
          completeness: "complete",
          time_unix_ns: (scopeNow + 3n).toString(),
          trace_id: "44444444444444444444444444444441",
          span_id: "4444444444444441",
          project_id: "proj_verify_scope_2",
          fork_id: "fork_verify_scope_2",
          run_id: "run_verify_shared_scope",
          payload: { method: "GET", route: "/scope/2a", status_code: 200, body_omitted: true },
        },
      ],
    };
    const sharedScopeRes = await httpRequest(`${state.url}/v1/bdev/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.producerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(sharedScopeBatch),
    });
    assert.equal(sharedScopeRes.status, 200, `Shared scope batch failed: ${sharedScopeRes.body}`);

    const pagedRuns = [];
    let runsCursor = null;
    for (let guard = 0; guard < 30; guard += 1) {
      const qs = runsCursor ? `?limit=2&cursor=${encodeURIComponent(runsCursor)}` : "?limit=2";
      const runsPageRes = await httpRequest(`${state.url}/v1/admin/runs${qs}`, {
        method: "GET",
        headers: { authorization: `Bearer ${tokens.adminToken}` },
      });
      assert.equal(runsPageRes.status, 200, `GET /v1/admin/runs${qs} failed: ${runsPageRes.body}`);
      const pageJson = JSON.parse(runsPageRes.body);
      pagedRuns.push(...pageJson.runs);
      if (!pageJson.next_cursor) {
        break;
      }
      runsCursor = pageJson.next_cursor;
    }
    const sharedSummaries = pagedRuns.filter((r) => r.run_id === "run_verify_shared_scope");
    assert.equal(
      sharedSummaries.length,
      2,
      `Expected 2 distinct composite scopes for run_verify_shared_scope, got ${JSON.stringify(sharedSummaries)}`,
    );
    assert.ok(
      sharedSummaries.some(
        (r) =>
          r.project_id === "proj_verify_scope_1" &&
          r.fork_id === "fork_verify_scope_1" &&
          r.record_count === 2,
      ),
      "Missing (proj_verify_scope_1, fork_verify_scope_1) summary",
    );
    assert.ok(
      sharedSummaries.some(
        (r) =>
          r.project_id === "proj_verify_scope_2" &&
          r.fork_id === "fork_verify_scope_2" &&
          r.record_count === 1,
      ),
      "Missing (proj_verify_scope_2, fork_verify_scope_2) summary",
    );

    assert.ok(
      runA.observed_during_run.some(
        (e) => e.event_id === unscopedEventId && e.attribution === "observed_during_run",
      ),
      "Unscoped concurrent event must appear in observed_during_run",
    );
    assert.ok(
      !runA.attributed_events.some((e) => e.event_id === unscopedEventId),
      "Unscoped concurrent event must not appear in run_verify_a attributed_events",
    );
    assert.ok(
      !runB.attributed_events.some((e) => e.event_id === unscopedEventId),
      "Unscoped concurrent event must not appear in run_verify_b attributed_events",
    );

    // Known-broken / negative control: late carrier conflict surfaces in conflicting_events.
    const httpReqEvent = runA.attributed_events.find((e) => e.kind === "http.request");
    assert.ok(httpReqEvent, "run_verify_a must include an http.request event");

    const conflictResp = await httpRequest(`${state.url}/v1/admin/conflicts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        event_id: httpReqEvent.event_id,
        field: "run_id",
        claims: [
          { carrier: "http_header", value: "run_verify_a" },
          { carrier: "late_carrier", value: "run_verify_conflicting_late" },
        ],
      }),
    });
    assert.equal(conflictResp.status, 200, `POST /v1/admin/conflicts failed: ${conflictResp.body}`);

    const runAAfterConflict = (
      await runCliJson(state.binary, [
        "run",
        "run_verify_a",
        "--url",
        state.url,
        "--token-file",
        state.admin_token_file,
        "--json",
      ])
    ).json;
    assert.ok(
      runAAfterConflict.conflicting_events.some(
        (e) => e.event_id === httpReqEvent.event_id && e.attribution === "conflicting",
      ),
      "Late conflict event must move to conflicting_events",
    );
    assert.ok(
      !runAAfterConflict.attributed_events.some((e) => e.event_id === httpReqEvent.event_id),
      "Late conflict event must leave attributed_events",
    );

    // Known-good: real OTLP ingest across Protobuf/JSON and plain/gzip for all 3 signals
    // (generated from real OpenTelemetry JS SDK providers: 2 spans, 3 logs, 5 metric points = 10 deduplicated records).
    const statusBeforeOtlp = (
      await runCliJson(state.binary, [
        "status",
        "--url",
        state.url,
        "--token-file",
        state.admin_token_file,
        "--json",
      ])
    ).json;
    const foreignBeforeOtlp = BigInt(statusBeforeOtlp.loss_ledger.foreign_otlp_unknown_completeness_records);

    const otlpMatrix = [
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
    const otlpResults = [];
    for (const tc of otlpMatrix) {
      const raw = fs.readFileSync(path.join(OTLP_FIXTURES_DIR, tc.file));
      const payload = tc.gzip ? gzipSync(raw) : raw;
      const headers = {
        authorization: `Bearer ${tokens.producerToken}`,
        "content-type": tc.contentType,
        "content-length": String(payload.byteLength),
      };
      if (tc.gzip) {
        headers["content-encoding"] = "gzip";
      }
      const res = await httpRequest(`${state.url}${tc.endpoint}`, {
        method: "POST",
        headers,
        body: payload,
      });
      assert.equal(res.status, 200, `OTLP ${tc.endpoint} (${tc.file}, gzip=${tc.gzip}) failed: ${res.body}`);
      const respContentType = String(res.headers["content-type"] ?? "").toLowerCase();
      if (tc.contentType === "application/x-protobuf") {
        assert.equal(
          respContentType,
          "application/x-protobuf",
          `OTLP Protobuf ${tc.endpoint} must reply with application/x-protobuf (got ${respContentType})`,
        );
        assert.equal(
          res.rawBody.byteLength,
          0,
          `OTLP Protobuf full-success ${tc.endpoint} must return empty Export*ServiceResponse bytes (got ${res.rawBody.byteLength})`,
        );
        otlpResults.push({
          endpoint: tc.endpoint,
          fixture: tc.file,
          gzip: tc.gzip,
          status: res.status,
          response_content_type: respContentType,
          response_bytes: res.rawBody.byteLength,
        });
      } else {
        assert.equal(
          respContentType,
          "application/json",
          `OTLP JSON ${tc.endpoint} must reply with application/json (got ${respContentType})`,
        );
        const parsedAck = JSON.parse(res.body);
        assert.equal(parsedAck.ok, true);
        otlpResults.push({
          endpoint: tc.endpoint,
          fixture: tc.file,
          gzip: tc.gzip,
          status: res.status,
          response_content_type: respContentType,
          body: parsedAck,
        });
      }
    }

    const statusAfterOtlp = (
      await runCliJson(state.binary, [
        "status",
        "--url",
        state.url,
        "--token-file",
        state.admin_token_file,
        "--json",
      ])
    ).json;
    const foreignAfterOtlp = BigInt(statusAfterOtlp.loss_ledger.foreign_otlp_unknown_completeness_records);
    assert.equal(
      foreignAfterOtlp - foreignBeforeOtlp,
      10n,
      `Expected 10 deduplicated OTLP records (2 spans + 3 logs + 5 metrics), got ${foreignAfterOtlp - foreignBeforeOtlp}`,
    );

    const expectedOtlpCounts = {
      generic_span: 2,
      generic_log: 3,
      generic_metric: 5,
    };
    const otlpRecordCounts = {};
    for (const rk of ["generic_span", "generic_log", "generic_metric"]) {
      const evResp = await httpRequest(`${state.url}/v1/admin/events?record_kind=${rk}`, {
        method: "GET",
        headers: { authorization: `Bearer ${tokens.adminToken}` },
      });
      assert.equal(evResp.status, 200);
      const parsed = JSON.parse(evResp.body);
      assert.equal(
        parsed.events.length,
        expectedOtlpCounts[rk],
        `Expected ${expectedOtlpCounts[rk]} persisted OTLP records for record_kind=${rk}, got ${parsed.events.length}`,
      );
      otlpRecordCounts[rk] = parsed.events.length;
    }

    // P2.4: OTLP-only run (run_sdk_01) exposes generic_records in /v1/admin/runs/run_sdk_01 instead of appearing empty.
    const otlpRunResp = await httpRequest(`${state.url}/v1/admin/runs/run_sdk_01`, {
      method: "GET",
      headers: { authorization: `Bearer ${tokens.adminToken}` },
    });
    assert.equal(otlpRunResp.status, 200, `GET /v1/admin/runs/run_sdk_01 failed: ${otlpRunResp.body}`);
    const otlpRunView = JSON.parse(otlpRunResp.body);
    assert.equal(otlpRunView.attributed_events.length, 0, "OTLP-only run_sdk_01 must keep attributed_events empty");
    assert.equal(otlpRunView.generic_record_count, 10, `Expected generic_record_count=10 for run_sdk_01, got ${otlpRunView.generic_record_count}`);
    assert.equal(otlpRunView.generic_records.length, 10);
    const otlpRunKinds = new Set(otlpRunView.generic_records.map((r) => r.record_kind));
    assert.ok(
      otlpRunKinds.has("generic_span") && otlpRunKinds.has("generic_log") && otlpRunKinds.has("generic_metric"),
      `run_sdk_01 generic_records must include span, log, and metric kinds (got ${Array.from(otlpRunKinds).join(", ")})`,
    );

    writeJsonArtifact(path.join(outDir, "run-a.json"), runA);
    writeJsonArtifact(path.join(outDir, "run-b.json"), runB);
    writeJsonArtifact(path.join(outDir, "ingest-seq-parity.json"), {
      feature: "ingest-and-attribution",
      parity_verified: true,
      runs: ingestSeqParity,
    });
    writeJsonArtifact(path.join(outDir, "composite-run-scopes.json"), {
      feature: "ingest-and-attribution",
      run_id: "run_verify_shared_scope",
      distinct_scope_count: sharedSummaries.length,
      summaries: sharedSummaries,
    });
    writeJsonArtifact(path.join(outDir, "run-a-after-conflict.json"), {
      conflict_response: JSON.parse(conflictResp.body),
      run_view: runAAfterConflict,
    });
    writeJsonArtifact(path.join(outDir, "otlp-ingest.json"), {
      feature: "ingest-and-attribution",
      otlp_cases: otlpResults,
      persisted_counts: otlpRecordCounts,
      foreign_otlp_unknown_completeness_records:
        statusAfterOtlp.loss_ledger.foreign_otlp_unknown_completeness_records,
      otlp_only_run_sdk_01: {
        run_id: otlpRunView.run_id,
        attributed_events_count: otlpRunView.attributed_events.length,
        generic_record_count: otlpRunView.generic_record_count,
        record_kinds: Array.from(otlpRunKinds).sort(),
      },
    });

    return {
      feature: "ingest-and-attribution",
      ok: true,
      artifacts: [
        "ingest-and-attribution/run-a.json",
        "ingest-and-attribution/run-b.json",
        "ingest-and-attribution/ingest-seq-parity.json",
        "ingest-and-attribution/composite-run-scopes.json",
        "ingest-and-attribution/run-a-after-conflict.json",
        "ingest-and-attribution/otlp-ingest.json",
      ],
    };
  } finally {
    if (releaseBarrier) {
      releaseBarrier();
    }
    await sdkClient.shutdown();
    await closeServer(appServer?.server);
  }
}

async function driveRedactionExportAndDeletion(statePath, state, evidenceDir) {
  const outDir = path.join(evidenceDir, "redaction-export-and-deletion");
  fs.mkdirSync(outDir, { recursive: true });
  const tokens = checkTokenFiles(state.data_dir);

  // Known-good: send SDK request carrying Authorization, Cookie, SQL, Redis, and AI canaries
  // so standalone runs of this feature still prove default-deny redaction end to end.
  const redactClient = createDevToolsClient({
    mode: "full",
    collectorUrl: state.url,
    producerToken: tokens.producerToken,
    flushIntervalMs: 50,
    gzip: true,
    requestTimeoutMs: 2_000,
  });
  let redactServer = null;
  try {
    redactServer = await startInstrumentedAppServer(redactClient);
    const redactResp = await httpRequest(`${redactServer.baseUrl}/api/items`, {
      method: "GET",
      headers: {
        "x-bdev-run-id": "run_verify_redaction_sdk",
        "x-bdev-project-id": "proj_verify",
        authorization: "Bearer CANARY_VERIFY_REDACT_AUTH_101",
        cookie: "session=CANARY_VERIFY_REDACT_COOKIE_202",
      },
    });
    assert.equal(redactResp.status, 200);
    await redactClient.flush();
  } finally {
    await redactClient.shutdown(500);
    await closeServer(redactServer?.server);
  }

  // Known-broken / negative control: self-declared project_id must NEVER unlock SyntheticOptIn.
  const nowNs = (BigInt(Date.now()) * 1_000_000n).toString();
  const selfDeclaredBatch = {
    contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
    schema_version: EXPECTED_SCHEMA_VERSION,
    batch_id: "batch_verify_untrusted_optin",
    producer_id: "prod_verify_untrusted_optin",
    sent_unix_ns: nowNs,
    dropped_before_batch: "0",
    events: [
      {
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: "evt_verify_self_decl_http",
        producer_id: "prod_verify_untrusted_optin",
        producer_seq: "1",
        kind: "http.request",
        evidence_source: "instrumented_span",
        completeness: "complete",
        time_unix_ns: nowNs,
        project_id: "proj_self_declared_optin",
        run_id: "run_verify_self_declared",
        payload: {
          method: "POST",
          route: "/v1/secret?token=CANARY_VERIFY_SELF_DECL_QUERY_555",
          status_code: 200,
          body_omitted: false,
          synthetic_payload_allowed: true,
        },
      },
      {
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: "evt_verify_self_decl_sql",
        producer_id: "prod_verify_untrusted_optin",
        producer_seq: "2",
        kind: "db.query",
        evidence_source: "instrumented_span",
        completeness: "complete",
        time_unix_ns: nowNs,
        project_id: "proj_self_declared_optin",
        run_id: "run_verify_self_declared",
        payload: {
          engine: "postgres",
          operation: "select",
          statement_fingerprint:
            "SELECT * FROM secrets WHERE token = 'CANARY_VERIFY_SELF_DECL_SQL_666'",
          params_omitted: false,
        },
      },
      {
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: "evt_verify_redaction_redis",
        producer_id: "prod_verify_untrusted_optin",
        producer_seq: "3",
        kind: "redis.command",
        evidence_source: "instrumented_span",
        completeness: "complete",
        time_unix_ns: nowNs,
        project_id: "proj_self_declared_optin",
        run_id: "run_verify_self_declared",
        payload: {
          command: "SET",
          key_pattern: "session:CANARY_VERIFY_REDIS_RAW_KEY_321",
          value_omitted: false,
        },
      },
      {
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: "evt_verify_raw_p1_1_error",
        producer_id: "prod_verify_untrusted_optin",
        producer_seq: "4",
        kind: "error.exception",
        evidence_source: "instrumented_span",
        completeness: "complete",
        time_unix_ns: nowNs,
        project_id: "proj_self_declared_optin",
        run_id: "run_verify_self_declared",
        payload: {
          error_type: "DatabaseError",
          fingerprint: "err_fp_verify_p1_1",
          message_redacted:
            'invalid input syntax for type integer: "a"synthetic-private-row-canary"\n' +
            "request failed for /account/reset/qmwzptlskavhxrneubjfcio",
          handled: true,
        },
      },
    ],
  };

  const batchRes = await httpRequest(`${state.url}/v1/bdev/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.producerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(selfDeclaredBatch),
  });
  assert.equal(batchRes.status, 200, `Self-declared opt-in batch failed: ${batchRes.body}`);

  const selfDeclEventsResp = await httpRequest(
    `${state.url}/v1/admin/events?run_id=run_verify_self_declared`,
    {
      method: "GET",
      headers: { authorization: `Bearer ${tokens.adminToken}` },
    },
  );
  assert.equal(selfDeclEventsResp.status, 200);
  const selfDeclEvents = JSON.parse(selfDeclEventsResp.body).events;
  assert.equal(selfDeclEvents.length, 4);

  const httpEv = selfDeclEvents.find((e) => e.record.event_id === "evt_verify_self_decl_http");
  const sqlEv = selfDeclEvents.find((e) => e.record.event_id === "evt_verify_self_decl_sql");
  const redisEv = selfDeclEvents.find((e) => e.record.event_id === "evt_verify_redaction_redis");
  assert.equal(httpEv.record.payload.body_omitted, true);
  assert.equal(httpEv.record.payload.synthetic_payload_allowed, false);
  assert.equal(sqlEv.record.payload.params_omitted, true);
  assert.equal(redisEv.record.payload.value_omitted, true);

  writeJsonArtifact(path.join(outDir, "self-declared-optin-check.json"), {
    feature: "redaction-export-and-deletion",
    ingest_status: batchRes.status,
    stored_events: selfDeclEvents,
  });

  // Known-good: sanitized JSON bundle and JSONL export via CLI.
  const exportJsonPath = path.join(outDir, "export-bundle.json");
  const exportJsonMeta = (
    await runCliJson(state.binary, [
      "export",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--format",
      "json",
      "--out",
      exportJsonPath,
      "--json",
    ])
  ).json;
  assert.equal(exportJsonMeta.ok, true);
  const exportJsonRaw = fs.readFileSync(exportJsonPath, "utf8");
  const exportBundle = JSON.parse(exportJsonRaw);
  assert.ok(exportBundle.exported_records >= 3);

  // P2.5: /v1/admin/export emits X-Bdev-Export-Truncated / X-Bdev-Export-Count headers (and X-Bdev-Next-Cursor when truncated).
  const httpExportTruncated = await httpRequest(`${state.url}/v1/admin/export`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.adminToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ format: "jsonl", max_records: 2 }),
  });
  assert.equal(httpExportTruncated.status, 200, `Truncated HTTP export failed: ${httpExportTruncated.body}`);
  assert.equal(httpExportTruncated.headers["x-bdev-export-truncated"], "true");
  assert.equal(httpExportTruncated.headers["x-bdev-export-count"], "2");
  assert.ok(
    httpExportTruncated.headers["x-bdev-next-cursor"],
    "Truncated /v1/admin/export must emit X-Bdev-Next-Cursor",
  );

  const httpExportFull = await httpRequest(`${state.url}/v1/admin/export`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.adminToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ format: "jsonl" }),
  });
  assert.equal(httpExportFull.status, 200, `Full HTTP export failed: ${httpExportFull.body}`);
  assert.equal(httpExportFull.headers["x-bdev-export-truncated"], "false");
  assert.ok(
    Number(httpExportFull.headers["x-bdev-export-count"]) >= 4,
    `Expected X-Bdev-Export-Count >= 4, got ${httpExportFull.headers["x-bdev-export-count"]}`,
  );

  const exportJsonlPath = path.join(outDir, "export.jsonl");
  const exportJsonlMeta = (
    await runCliJson(state.binary, [
      "export",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--format",
      "jsonl",
      "--out",
      exportJsonlPath,
      "--json",
    ])
  ).json;
  assert.equal(exportJsonlMeta.ok, true);
  assert.equal(exportJsonlMeta.truncated, false);
  const exportJsonlRaw = fs.readFileSync(exportJsonlPath, "utf8");
  const exportJsonlLines = exportJsonlRaw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  assert.equal(
    exportJsonlLines.length,
    exportJsonlMeta.exported_records,
    `CLI JSONL export line count (${exportJsonlLines.length}) must match exported_records (${exportJsonlMeta.exported_records})`,
  );
  assert.ok(exportJsonlLines.length >= 4);
  for (const line of exportJsonlLines) {
    JSON.parse(line);
  }

  const allEventsResp = await httpRequest(`${state.url}/v1/admin/events?limit=1000`, {
    method: "GET",
    headers: { authorization: `Bearer ${tokens.adminToken}` },
  });
  assert.equal(allEventsResp.status, 200);

  // Verify zero secret canaries across API, both exports, and raw SQLite/WAL disk files.
  const secretCanaries = [
    "CANARY_VERIFY_REDACT_AUTH_101",
    "CANARY_VERIFY_REDACT_COOKIE_202",
    "CANARY_VERIFY_AUTH_HEADER_111",
    "CANARY_VERIFY_COOKIE_HEADER_222",
    "CANARY_VERIFY_AUTH_HEADER_333",
    "CANARY_VERIFY_COOKIE_HEADER_444",
    "CANARY_VERIFY_SQL_PARAM_777",
    "CANARY_VERIFY_REDIS_KEY_888",
    "CANARY_VERIFY_REDIS_VAL_888",
    "CANARY_VERIFY_AI_PROMPT_999",
    "CANARY_VERIFY_AI_OUTPUT_999",
    "CANARY_VERIFY_SELF_DECL_QUERY_555",
    "CANARY_VERIFY_SELF_DECL_SQL_666",
    "CANARY_VERIFY_REDIS_RAW_KEY_321",
    "synthetic-private-row-canary",
    "qmwzptlskavhxrneubjfcio",
    "CANARY_AUTH_TOKEN_999",
    "CANARY_COOKIE_SECRET",
    "CANARY_URL_PASS",
    "CANARY_QUERY_SECRET",
    "CANARY_FRAG",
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
    "CANARY_METRIC_AUTH",
    "CANARY_METRIC_SQL_SSN",
  ];

  const canaryScanResults = [];
  for (const canary of secretCanaries) {
    const apiHit = allEventsResp.body.includes(canary);
    const jsonExportHit = exportJsonRaw.includes(canary);
    const jsonlExportHit = exportJsonlRaw.includes(canary);
    const diskHits = scanDataDirForBytes(state.data_dir, canary);
    assert.equal(apiHit, false, `/v1/admin/events leaked canary ${canary}`);
    assert.equal(jsonExportHit, false, `JSON export leaked canary ${canary}`);
    assert.equal(jsonlExportHit, false, `JSONL export leaked canary ${canary}`);
    assert.equal(
      diskHits.length,
      0,
      `Raw SQLite/WAL disk scan leaked canary ${canary} in ${diskHits.join(", ")}`,
    );
    canaryScanResults.push({
      canary,
      api_hit: false,
      json_export_hit: false,
      jsonl_export_hit: false,
      disk_hits: [],
    });
  }

  writeJsonArtifact(path.join(outDir, "disk-canary-scan.json"), {
    feature: "redaction-export-and-deletion",
    checked_canaries: canaryScanResults.length,
    zero_leaks: true,
    export_json_bytes: exportJsonMeta.bytes_written,
    export_jsonl_bytes: exportJsonlMeta.bytes_written,
    export_jsonl_records: exportJsonlMeta.exported_records,
    export_jsonl_truncated: exportJsonlMeta.truncated,
    http_export_truncated_headers: {
      truncated: httpExportTruncated.headers["x-bdev-export-truncated"],
      count: httpExportTruncated.headers["x-bdev-export-count"],
      has_next_cursor: Boolean(httpExportTruncated.headers["x-bdev-next-cursor"]),
    },
    http_export_full_headers: {
      truncated: httpExportFull.headers["x-bdev-export-truncated"],
      count: httpExportFull.headers["x-bdev-export-count"],
    },
    results: canaryScanResults,
  });

  // Known-good + side-effect check: physical deletion scrubs disk bytes, increments db_generation,
  // and refuses byte-identical batch retransmission both live and after collector restart.
  const deleteCanary = "verify-delete-canary-8a4c6e2f910b";
  const delBaseNs = BigInt(Date.now()) * 1_000_000n;
  const deleteBatchLen = 3;
  const makeDeleteBatch = (batchId, runId, seqOffset, count, includeCanary) => {
    const events = [];
    for (let i = 1; i <= count; i += 1) {
      const seq = seqOffset + i;
      events.push({
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: `evt_verify_delete_${runId}_${seq}`,
        producer_id: "prod_verify_delete",
        producer_seq: String(seq),
        kind: "http.request",
        evidence_source: "instrumented_span",
        completeness: "complete",
        time_unix_ns: (delBaseNs + BigInt(seq)).toString(),
        trace_id: `2222222222222222222222222222${String(seq).padStart(4, "0")}`,
        span_id: `222222222222${String(seq).padStart(4, "0")}`,
        trace_flags: "01",
        request_id: `req_verify_delete_${seq}`,
        project_id: "proj_verify",
        run_id: runId,
        payload: {
          method: "GET",
          route: includeCanary && i === 1 ? `/api/${deleteCanary}` : `/api/delete-check/${runId}/${i}`,
          status_code: 200,
          body_omitted: true,
        },
      });
    }
    return JSON.stringify({
      contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
      schema_version: EXPECTED_SCHEMA_VERSION,
      batch_id: batchId,
      producer_id: "prod_verify_delete",
      sent_unix_ns: (delBaseNs + BigInt(seqOffset)).toString(),
      dropped_before_batch: "0",
      events,
    });
  };

  const deleteBatchRaw = makeDeleteBatch(
    "batch_verify_delete_target",
    "run_verify_delete_target",
    0,
    deleteBatchLen,
    true,
  );
  const siblingBatchRaw = makeDeleteBatch(
    "batch_verify_delete_sibling",
    "run_verify_delete_sibling",
    deleteBatchLen,
    2,
    false,
  );

  const delIngRes = await httpRequest(`${state.url}/v1/bdev/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.producerToken}`,
      "content-type": "application/json",
    },
    body: deleteBatchRaw,
  });
  assert.equal(delIngRes.status, 200, `Delete target batch ingest failed: ${delIngRes.body}`);
  const delIngAck = JSON.parse(delIngRes.body);
  assert.equal(delIngAck.accepted, deleteBatchLen, `Expected ${deleteBatchLen} accepted, got ${delIngRes.body}`);
  assert.equal(delIngAck.rejected, 0);

  const sibIngRes = await httpRequest(`${state.url}/v1/bdev/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.producerToken}`,
      "content-type": "application/json",
    },
    body: siblingBatchRaw,
  });
  assert.equal(sibIngRes.status, 200, `Delete sibling batch ingest failed: ${sibIngRes.body}`);
  const sibIngAck = JSON.parse(sibIngRes.body);
  assert.equal(sibIngAck.accepted, 2, `Expected 2 accepted for sibling run, got ${sibIngRes.body}`);
  assert.equal(sibIngAck.rejected, 0);

  const preDeleteRunView = (
    await runCliJson(state.binary, [
      "run",
      "run_verify_delete_target",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ])
  ).json;
  assert.equal(
    preDeleteRunView.attributed_events.length,
    deleteBatchLen,
    `Delete target run must have ${deleteBatchLen} attributed events before deletion`,
  );

  const preDeleteDiskHits = scanDataDirForBytes(state.data_dir, deleteCanary);
  assert.ok(
    preDeleteDiskHits.length > 0,
    "Pre-delete disk scan must find delete canary bytes before deletion",
  );

  const statusBeforeDelete = (
    await runCliJson(state.binary, [
      "status",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ])
  ).json;

  const deleteOut = (
    await runCliJson(state.binary, [
      "delete",
      "--run-id",
      "run_verify_delete_target",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ])
  ).json;
  assert.equal(deleteOut.ok, true);
  assert.equal(deleteOut.deleted_records, deleteBatchLen);
  assert.ok(BigInt(deleteOut.db_generation) > BigInt(statusBeforeDelete.db_generation));

  const runsAfterDelete = (
    await runCliJson(state.binary, [
      "runs",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ])
  ).json;
  const runIdsAfter = new Set(runsAfterDelete.runs.map((r) => r.run_id));
  assert.ok(!runIdsAfter.has("run_verify_delete_target"), "Deleted run must leave runs list");
  assert.ok(runIdsAfter.has("run_verify_self_declared"), "Non-target run must survive deletion");
  assert.ok(runIdsAfter.has("run_verify_delete_sibling"), "Same-producer sibling run must survive deletion");

  const deletedRunView = (
    await runCliJson(state.binary, [
      "run",
      "run_verify_delete_target",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ])
  ).json;
  assert.equal(deletedRunView.attributed_events.length, 0);

  const postDeleteDiskHits = scanDataDirForBytes(state.data_dir, deleteCanary);
  assert.equal(
    postDeleteDiskHits.length,
    0,
    `Deleted canary bytes survived on disk in: ${postDeleteDiskHits.join(", ")}`,
  );

  // Live identical retransmission refusal: byte-identical deleted batch must be refused (accepted=0, rejected=batch_len).
  const liveRetransRes = await httpRequest(`${state.url}/v1/bdev/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.producerToken}`,
      "content-type": "application/json",
    },
    body: deleteBatchRaw,
  });
  assert.equal(liveRetransRes.status, 200, `Live retransmit request failed: ${liveRetransRes.body}`);
  const liveRetransAck = JSON.parse(liveRetransRes.body);
  assert.equal(liveRetransAck.accepted, 0, `Live deleted-run retransmit must accept 0, got ${liveRetransRes.body}`);
  assert.equal(
    liveRetransAck.rejected,
    deleteBatchLen,
    `Live deleted-run retransmit must reject ${deleteBatchLen}, got ${liveRetransRes.body}`,
  );

  const liveDeletedEventsRes = await httpRequest(
    `${state.url}/v1/admin/events?run_id=run_verify_delete_target`,
    {
      method: "GET",
      headers: { authorization: `Bearer ${tokens.adminToken}` },
    },
  );
  assert.equal(liveDeletedEventsRes.status, 200);
  const liveDeletedEventCount = JSON.parse(liveDeletedEventsRes.body).events.length;
  assert.equal(liveDeletedEventCount, 0, "Deleted run must remain at 0 events after live retransmission");
  assert.equal(
    scanDataDirForBytes(state.data_dir, deleteCanary).length,
    0,
    "Live refused retransmission must not rewrite deleted canary bytes on disk",
  );

  // Post-restart identical retransmission refusal: restart on the same --data-dir and re-verify refusal.
  const preRestartPid = state.pid;
  const stopForRetrans = await stopCollectorGracefully({
    binPath: state.binary,
    dataDir: state.data_dir,
    url: state.url,
    adminTokenFile: state.admin_token_file,
    pid: preRestartPid,
  });
  assert.equal(stopForRetrans.method, "graceful_shutdown", "Collector must exit cleanly before deletion-refusal restart");
  assert.equal(isPidAlive(preRestartPid), false, `Collector PID ${preRestartPid} must exit before restart`);

  const restartedForRetrans = await restartCollectorAndUpdateState(statePath, state);

  const postRestartRetransRes = await httpRequest(`${state.url}/v1/bdev/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.producerToken}`,
      "content-type": "application/json",
    },
    body: deleteBatchRaw,
  });
  assert.equal(
    postRestartRetransRes.status,
    200,
    `Post-restart retransmit request failed: ${postRestartRetransRes.body}`,
  );
  const postRestartRetransAck = JSON.parse(postRestartRetransRes.body);
  assert.equal(
    postRestartRetransAck.accepted,
    0,
    `Post-restart deleted-run retransmit must accept 0, got ${postRestartRetransRes.body}`,
  );
  assert.equal(
    postRestartRetransAck.rejected,
    deleteBatchLen,
    `Post-restart deleted-run retransmit must reject ${deleteBatchLen}, got ${postRestartRetransRes.body}`,
  );

  const postRestartDeletedEventsRes = await httpRequest(
    `${state.url}/v1/admin/events?run_id=run_verify_delete_target`,
    {
      method: "GET",
      headers: { authorization: `Bearer ${tokens.adminToken}` },
    },
  );
  assert.equal(postRestartDeletedEventsRes.status, 200);
  const postRestartDeletedEventCount = JSON.parse(postRestartDeletedEventsRes.body).events.length;
  assert.equal(
    postRestartDeletedEventCount,
    0,
    "Deleted run must remain at 0 events after post-restart retransmission",
  );

  const postRestartSiblingEventsRes = await httpRequest(
    `${state.url}/v1/admin/events?run_id=run_verify_delete_sibling`,
    {
      method: "GET",
      headers: { authorization: `Bearer ${tokens.adminToken}` },
    },
  );
  assert.equal(postRestartSiblingEventsRes.status, 200);
  const postRestartSiblingEventCount = JSON.parse(postRestartSiblingEventsRes.body).events.length;
  assert.equal(
    postRestartSiblingEventCount,
    2,
    "Same-producer sibling run must retain 2 events across deletion and restart",
  );
  const postRetransDiskHits = scanDataDirForBytes(state.data_dir, deleteCanary);
  assert.equal(
    postRetransDiskHits.length,
    0,
    `Deleted canary bytes reappeared on disk after post-restart retransmit: ${postRetransDiskHits.join(", ")}`,
  );

  writeJsonArtifact(path.join(outDir, "delete-proof.json"), {
    feature: "redaction-export-and-deletion",
    delete_canary: deleteCanary,
    deleted_batch_len: deleteBatchLen,
    pre_delete_disk_hits: preDeleteDiskHits,
    db_generation_before: statusBeforeDelete.db_generation,
    delete_output: deleteOut,
    post_delete_disk_hits: postDeleteDiskHits,
    deleted_run_attributed_count: deletedRunView.attributed_events.length,
    non_target_run_survived: runIdsAfter.has("run_verify_self_declared"),
    sibling_run_survived: postRestartSiblingEventCount === 2,
    live_retransmit_refusal: {
      status: liveRetransRes.status,
      accepted: liveRetransAck.accepted,
      rejected: liveRetransAck.rejected,
      deleted_run_events: liveDeletedEventCount,
    },
    post_restart_retransmit_refusal: {
      previous_pid: preRestartPid,
      restarted_pid: restartedForRetrans.pid,
      restarted_ready: sanitizeReadyForArtifact(restartedForRetrans.ready),
      status: postRestartRetransRes.status,
      accepted: postRestartRetransAck.accepted,
      rejected: postRestartRetransAck.rejected,
      deleted_run_events: postRestartDeletedEventCount,
      sibling_run_events: postRestartSiblingEventCount,
      post_retransmit_disk_hits: postRetransDiskHits,
    },
  });

  return {
    feature: "redaction-export-and-deletion",
    ok: true,
    artifacts: [
      "redaction-export-and-deletion/self-declared-optin-check.json",
      "redaction-export-and-deletion/export-bundle.json",
      "redaction-export-and-deletion/export.jsonl",
      "redaction-export-and-deletion/disk-canary-scan.json",
      "redaction-export-and-deletion/delete-proof.json",
    ],
  };
}

async function runSdkModeSubprocess(modeValue, collectorUrl, producerToken) {
  const inlineCode = `
    import assert from "node:assert/strict";
    import { createDevToolsClient, resolveConfig } from "./sdk/node/src/index.mjs";
    const cfg = resolveConfig({ collectorUrl: process.env.BDEV_COLLECTOR_URL, producerToken: process.env.BDEV_PRODUCER_TOKEN });
    const handlesBefore = process._getActiveHandles().length;
    const client = createDevToolsClient({
      collectorUrl: process.env.BDEV_COLLECTOR_URL,
      producerToken: process.env.BDEV_PRODUCER_TOKEN,
      flushIntervalMs: 0,
      maxBatchEvents: 2,
      gzip: "always",
    });
    const rawHandler = (_req, res) => { res.statusCode = 200; res.end("ok"); };
    const wrappedSameRef = client.wrapHttpHandler(rawHandler) === rawHandler;
    client.withContext(
      {
        run_id: "run_verify_sdk_mode",
        project_id: "proj_verify",
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        span_id: "00f067aa0ba902b7",
      },
      () => {
        client.recordHttpRequest({ method: "GET", route: "/api/mode-check?token=SECRET_MODE_1", status_code: 200 });
        client.recordDbQuery({ engine: "postgres", sql: "SELECT 1 WHERE key = 'SECRET_MODE_2'" });
      },
    );
    await client.flush(1000);
    const stats = client.stats();
    await client.shutdown(500);
    const handlesAfter = process._getActiveHandles().length;
    assert.ok(!JSON.stringify(stats).includes(process.env.BDEV_PRODUCER_TOKEN), "SDK stats leaked producer token");
    console.log(JSON.stringify({
      requested_env_mode: process.env.BDEV_MODE,
      resolved_mode: cfg.mode,
      warnings: cfg.warnings,
      wrapped_same_ref: wrappedSameRef,
      handles_delta: handlesAfter - handlesBefore,
      stats,
    }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", inlineCode], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      BDEV_MODE: modeValue,
      BDEV_COLLECTOR_URL: collectorUrl,
      BDEV_PRODUCER_TOKEN: producerToken,
    },
    timeout: 15_000,
  });
  return JSON.parse(stdout.trim());
}

async function driveFailOpenNodeSdk(statePath, state, evidenceDir) {
  const outDir = path.join(evidenceDir, "fail-open-node-sdk");
  fs.mkdirSync(outDir, { recursive: true });
  const tokens = checkTokenFiles(state.data_dir);

  const statusBeforeModes = (
    await runCliJson(state.binary, [
      "status",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ])
  ).json;

  // Known-good / negative control: BDEV_MODE=off sends zero network traffic and keeps handler unchanged.
  const offProbe = await runSdkModeSubprocess("off", state.url, tokens.producerToken);
  assert.equal(offProbe.resolved_mode, "off");
  assert.equal(offProbe.wrapped_same_ref, true);
  assert.equal(offProbe.handles_delta, 0);
  assert.equal(offProbe.stats.offered, 0);
  assert.equal(offProbe.stats.batchesSent, 0);

  // Known-good / negative control: invalid BDEV_MODE fails open to off with warning.
  const invalidModeProbe = await runSdkModeSubprocess("invalid_mode_test", state.url, tokens.producerToken);
  assert.equal(invalidModeProbe.resolved_mode, "off");
  assert.ok(invalidModeProbe.warnings.includes("invalid_bdev_mode_fallback_off"));
  assert.equal(invalidModeProbe.stats.batchesSent, 0);

  // Known-good: BDEV_MODE=null_sink runs full serialization + gzip pipeline with zero network bytes.
  const nullSinkProbe = await runSdkModeSubprocess("null_sink", state.url, tokens.producerToken);
  assert.equal(nullSinkProbe.resolved_mode, "null_sink");
  assert.equal(nullSinkProbe.wrapped_same_ref, false);
  assert.equal(nullSinkProbe.stats.offered, 2);
  assert.equal(nullSinkProbe.stats.batchesDiscardedNullSink, 1);
  assert.equal(nullSinkProbe.stats.eventsDiscardedNullSink, 2);
  assert.equal(nullSinkProbe.stats.batchesSent, 0);
  assert.ok(nullSinkProbe.stats.serializedBytes > 0);
  assert.ok(nullSinkProbe.stats.compressedBytes > 0);

  const statusAfterNonNetworkModes = (
    await runCliJson(state.binary, [
      "status",
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ])
  ).json;
  assert.equal(
    statusAfterNonNetworkModes.retained_records,
    statusBeforeModes.retained_records,
    "off, invalid, and null_sink modes must write zero records to collector",
  );

  // Known-good + known-broken: BDEV_MODE=full delivers while collector is up, then fails open (200 OK) when collector is down.
  const sdkClient = createDevToolsClient(
    {
      collectorUrl: state.url,
      producerToken: tokens.producerToken,
      flushIntervalMs: 50,
      requestTimeoutMs: 1_000,
    },
    { BDEV_MODE: "full" },
  );
  assert.equal(sdkClient.mode, "full");
  let appServer = null;
  try {
    appServer = await startInstrumentedAppServer(sdkClient);

    const upResp = await httpRequest(`${appServer.baseUrl}/api/items`, {
      method: "GET",
      headers: {
        "x-bdev-run-id": "run_verify_failopen_up",
        "x-bdev-project-id": "proj_verify",
      },
    });
    assert.equal(upResp.status, 200);
    await sdkClient.flush();

    const runUp = (
      await runCliJson(state.binary, [
        "run",
        "run_verify_failopen_up",
        "--url",
        state.url,
        "--token-file",
        state.admin_token_file,
        "--json",
      ])
    ).json;
    assert.ok(runUp.attributed_events.length >= 4, "Collector must ingest full-mode request before shutdown");

    const stoppedPid = state.pid;
    const stopRes = await stopCollectorGracefully({
      binPath: state.binary,
      dataDir: state.data_dir,
      url: state.url,
      adminTokenFile: state.admin_token_file,
      pid: stoppedPid,
    });
    assert.equal(isPidAlive(stoppedPid), false, "Collector must be stopped before fail-open probe");

    const t0 = Date.now();
    const downResp = await httpRequest(`${appServer.baseUrl}/api/items`, {
      method: "GET",
      headers: {
        "x-bdev-run-id": "run_verify_failopen_down",
        "x-bdev-project-id": "proj_verify",
      },
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(downResp.status, 200, "Instrumented app must return 200 OK when collector is down");
    assert.ok(elapsedMs < 1_500, `Collector-down request stalled for ${elapsedMs}ms`);
    const downBody = JSON.parse(downResp.body);
    assert.equal(downBody.ok, true);

    await sdkClient.shutdown(1_000);
    await closeServer(appServer.server);
    appServer = null;

    // Restart collector so the running instance remains ready for follow-up commands and cleanup.
    const restarted = await restartCollectorAndUpdateState(statePath, state);

    writeJsonArtifact(path.join(outDir, "sdk-modes-and-fail-open.json"), {
      feature: "fail-open-node-sdk",
      retained_records_before_modes: statusBeforeModes.retained_records,
      retained_records_after_non_network_modes: statusAfterNonNetworkModes.retained_records,
      off_mode: offProbe,
      invalid_mode: invalidModeProbe,
      null_sink_mode: nullSinkProbe,
      full_mode_up_status: upResp.status,
      full_mode_up_attributed_events: runUp.attributed_events.length,
      collector_stopped_pid: stoppedPid,
      collector_stop_method: stopRes.method,
      collector_down_status: downResp.status,
      collector_down_elapsed_ms: elapsedMs,
      collector_down_response: downBody,
      restarted_pid: restarted.pid,
      restarted_ready: sanitizeReadyForArtifact(restarted.ready),
    });

    return {
      feature: "fail-open-node-sdk",
      ok: true,
      artifacts: ["fail-open-node-sdk/sdk-modes-and-fail-open.json"],
    };
  } finally {
    try {
      await sdkClient.shutdown(500);
    } catch {
      // Ignore shutdown errors in finally block.
    }
    await closeServer(appServer?.server);
  }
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

async function probePostgres16() {
  let pg;
  try {
    const requireFromNodePg = createRequire(
      new URL("../../../../sdk/node-pg/package.json", import.meta.url),
    );
    pg = requireFromNodePg("pg");
  } catch (err) {
    return {
      available: false,
      reason: `sdk/node-pg dependency 'pg' could not be loaded: ${err.message}`,
      missing_precondition: "Install pinned sdk/node-pg dependencies via `npm --prefix sdk/node-pg ci --ignore-scripts`",
    };
  }

  const baseConfig = resolveBasePgConfig(process.env);
  const client = new pg.Client({
    ...baseConfig,
    database: "postgres",
    connectionTimeoutMillis: 3_000,
  });
  try {
    await client.connect();
    const verNumRes = await client.query("SHOW server_version_num");
    const verNum = Number(verNumRes.rows[0]?.server_version_num ?? 0);
    if (verNum < 160000) {
      return {
        available: false,
        reason: `PostgreSQL version too old: server_version_num=${verNum} (expected >= 160000)`,
        missing_precondition: "PostgreSQL 16+ reachable via PGHOST/PGPORT/PGUSER/PGPASSWORD/DATABASE_URL",
      };
    }
    const verRes = await client.query("SHOW server_version");
    return {
      available: true,
      pg,
      baseConfig,
      serverVersion: String(verRes.rows[0]?.server_version ?? ""),
    };
  } catch (err) {
    return {
      available: false,
      reason: `Unable to reach PostgreSQL 16 at ${baseConfig.host}:${baseConfig.port}: ${err.message}`,
      missing_precondition: "Running PostgreSQL 16 server reachable via PGHOST/PGPORT/PGUSER/PGPASSWORD/DATABASE_URL",
    };
  } finally {
    await client.end().catch(() => {});
  }
}

async function createEphemeralPgDb(pg, baseConfig) {
  const dbName = `${EPHEMERAL_PG_PREFIX}${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ ...baseConfig, database: "postgres" });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end();
  }
  let dropped = false;
  async function drop() {
    if (dropped) return;
    dropped = true;
    if (!dbName.startsWith(EPHEMERAL_PG_PREFIX)) {
      throw new Error(`Refusing to drop non-ephemeral database: ${dbName}`);
    }
    const cleaner = new pg.Client({ ...baseConfig, database: "postgres" });
    await cleaner.connect();
    try {
      await cleaner.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } finally {
      await cleaner.end();
    }
  }
  return {
    dbName,
    dbConfig: { ...baseConfig, database: dbName },
    drop,
  };
}

function sqliteIntPkDigest(tableName, intVal) {
  const bi = BigInt(intVal);
  return computePrimaryKeyDigest(tableName, [{ type: "integer", value: bi, text: bi.toString() }]);
}

function sqliteTextPkDigest(tableName, textVal) {
  const str = String(textVal);
  return computePrimaryKeyDigest(tableName, [
    { type: "text", value: str, byteLength: Buffer.byteLength(str, "utf8") },
  ]);
}

async function driveHttpAndDbEvidenceContract(state, evidenceDir) {
  const outDir = path.join(evidenceDir, "http-and-db-evidence-contract");
  fs.mkdirSync(outDir, { recursive: true });
  const tokens = checkTokenFiles(state.data_dir);

  // 1. Run canonical JSON Schema and shared fixture validator.
  const validatorRes = await execFileAsync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "ci", "validate-contract.mjs")],
    { cwd: REPO_ROOT, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
  );

  // 2. Post real Phase 3 contract shapes into live collector and confirm acceptance and storage.
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const runId = "run_verify_p3_contract";
  const traceId = "55555555555555555555555555555555";
  const rootSpanId = "5555555555555551";
  const txId = "tx_verify_p3_contract_01";
  const connId = "conn_verify_p3_contract_01";
  const pkDigest = `sha256:${"a".repeat(64)}`;
  const rowDigest = `sha256:${"b".repeat(64)}`;

  const phase3Batch = {
    contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
    schema_version: EXPECTED_SCHEMA_VERSION,
    batch_id: "batch_verify_p3_contract",
    producer_id: "prod_verify_p3_contract",
    sent_unix_ns: nowNs.toString(),
    dropped_before_batch: "0",
    events: [
      {
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: "evt_verify_p3_http_null_status",
        producer_id: "prod_verify_p3_contract",
        producer_seq: "1",
        kind: "http.request",
        evidence_source: "localhost_request",
        completeness: "partial",
        time_unix_ns: (nowNs + 1n).toString(),
        trace_id: traceId,
        span_id: rootSpanId,
        trace_flags: "01",
        project_id: "proj_verify",
        run_id: runId,
        request_id: "req_verify_p3_contract_01",
        payload: {
          method: "POST",
          route: "/api/phase3-contract-abort",
          direction: "inbound",
          status_code: null,
          outcome: "client_aborted",
          body_omitted: true,
        },
      },
      {
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: "evt_verify_p3_db_tx",
        producer_id: "prod_verify_p3_contract",
        producer_seq: "2",
        kind: "db.tx",
        evidence_source: "tx_journal",
        completeness: "complete",
        durability: "committed",
        time_unix_ns: (nowNs + 2n).toString(),
        trace_id: traceId,
        span_id: "5555555555555552",
        parent_span_id: rootSpanId,
        trace_flags: "01",
        project_id: "proj_verify",
        run_id: runId,
        connection_id: connId,
        tx_id: txId,
        payload: {
          engine: "postgres",
          tx_id: txId,
          connection_id: connId,
          outcome: "committed",
          autocommit: false,
          statement_count: 3,
          affected_row_count: 1,
          savepoints: [
            { name: "sp1", ordinal: 0, action: "savepoint", depth: 1 },
            { name: "sp1", ordinal: 1, action: "release", depth: 0 },
          ],
          table_coverage: [
            { table: "items", capture_mode: "tx_journal", completeness: "complete" },
          ],
        },
      },
      {
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: "evt_verify_p3_db_change",
        producer_id: "prod_verify_p3_contract",
        producer_seq: "3",
        kind: "db.change",
        evidence_source: "tx_journal",
        completeness: "complete",
        durability: "committed",
        time_unix_ns: (nowNs + 3n).toString(),
        trace_id: traceId,
        span_id: "5555555555555553",
        parent_span_id: rootSpanId,
        trace_flags: "01",
        project_id: "proj_verify",
        run_id: runId,
        connection_id: connId,
        tx_id: txId,
        payload: {
          engine: "postgres",
          table: "items",
          operation: "update",
          primary_key_digest: pkDigest,
          primary_key_columns: ["id"],
          values_omitted: true,
          changed_columns: ["status"],
          row_count: 1,
          tx_id: txId,
          capture_mode: "tx_journal",
          is_net_change: false,
        },
      },
      {
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: "evt_verify_p3_snapshot_diff",
        producer_id: "prod_verify_p3_contract",
        producer_seq: "4",
        kind: "db.snapshot_diff",
        evidence_source: "snapshot_diff",
        completeness: "complete",
        durability: "committed",
        time_unix_ns: (nowNs + 4n).toString(),
        project_id: "proj_verify",
        run_id: runId,
        payload: {
          engine: "sqlite",
          before_ref: "cp_p3_before",
          after_ref: "cp_p3_after",
          table: "items",
          rows_added: 0,
          rows_updated: 0,
          rows_deleted: 0,
          values_omitted: true,
          causal_attribution_allowed: false,
          unchanged_verified: true,
        },
      },
      {
        contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
        schema_version: EXPECTED_SCHEMA_VERSION,
        event_id: "evt_verify_p3_check_inv",
        producer_id: "prod_verify_p3_contract",
        producer_seq: "5",
        kind: "check.invariant",
        evidence_source: "explicit_check",
        completeness: "complete",
        time_unix_ns: (nowNs + 5n).toString(),
        project_id: "proj_verify",
        run_id: runId,
        payload: {
          check_name: "p3_contract_row_unchanged",
          check_kind: "row_unchanged",
          target_key: `items:${pkDigest}`,
          outcome: "passed",
          before_observed: true,
          after_observed: true,
          before_digest: rowDigest,
          after_digest: rowDigest,
          reason: "before and after digests match",
        },
      },
    ],
  };

  const postRes = await httpRequest(`${state.url}/v1/bdev/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.producerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(phase3Batch),
  });
  assert.equal(postRes.status, 200, `Phase 3 contract batch failed: ${postRes.body}`);
  const ack = JSON.parse(postRes.body);
  assert.equal(ack.accepted, 5);
  assert.equal(ack.rejected, 0);

  const evRes = await httpRequest(
    `${state.url}/v1/admin/events?run_id=${encodeURIComponent(runId)}&limit=50`,
    { headers: { authorization: `Bearer ${tokens.adminToken}` } },
  );
  assert.equal(evRes.status, 200);
  const stored = JSON.parse(evRes.body).events.map((row) => row.record);
  assert.equal(stored.length, 5);
  const storedHttp = stored.find((e) => e.event_id === "evt_verify_p3_http_null_status");
  assert.equal(storedHttp.payload.status_code, null);
  assert.equal(storedHttp.payload.outcome, "client_aborted");

  writeJsonArtifact(path.join(outDir, "contract-and-evidence.json"), {
    feature: "http-and-db-evidence-contract",
    ok: true,
    validate_contract_exit_code: 0,
    validate_contract_summary: validatorRes.stdout.trim().split(/\r?\n/).slice(-3),
    ingested_events: ack.accepted,
    rejected_events: ack.rejected,
    stored_kinds: stored.map((e) => e.kind),
    nullable_status_verified: storedHttp.payload.status_code === null,
  });

  return {
    feature: "http-and-db-evidence-contract",
    ok: true,
    artifacts: ["http-and-db-evidence-contract/contract-and-evidence.json"],
  };
}

async function driveHttpInspector(statePath, state, evidenceDir) {
  const outDir = path.join(evidenceDir, "http-inspector");
  fs.mkdirSync(outDir, { recursive: true });
  const tokens = checkTokenFiles(state.data_dir);

  const sdkClient = createDevToolsClient({
    mode: "full",
    collectorUrl: state.url,
    producerToken: tokens.producerToken,
    projectId: "proj_verify",
    flushIntervalMs: 0,
    maxBatchEvents: 50,
    gzip: true,
  });

  let downstream = null;
  let app = null;
  let releaseOrderBarrier = null;
  let orderReqs = null;

  try {
    downstream = await new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        if (req.url === "/redirect-to-sse") {
          res.writeHead(302, { location: `http://127.0.0.1:${srv.address().port}/sse-feed` });
          res.end();
          return;
        }
        if (req.url === "/sse-feed") {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          res.write("event: tick\ndata: one\n\n");
          res.write("event: tick\ndata: two\n\n");
          res.end();
          return;
        }
        if (req.url === "/slow-abort") {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200);
              res.end("late");
            }
          }, 1_500).unref();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        resolve({ server: srv, baseUrl: `http://127.0.0.1:${addr.port}` });
      });
      srv.on("error", reject);
    });

    let enteredOrders = 0;
    let resolveBothOrders;
    const bothOrdersActive = new Promise((r) => {
      resolveBothOrders = r;
    });
    const orderBarrier = new Promise((r) => {
      releaseOrderBarrier = r;
    });

    const wrappedHandler = wrapHttpHandler(sdkClient, async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/api/v1/orders") {
        enteredOrders += 1;
        if (enteredOrders === 2) {
          resolveBothOrders();
        }
        await orderBarrier;
        const tag = String(req.headers["x-bdev-request-id"] ?? "none");
        if (tag === "req_verify_http_order_a") {
          const sseRes = await instrumentedFetch(sdkClient, `${downstream.baseUrl}/redirect-to-sse`);
          await sseRes.text();
          sdkClient.recordDbQuery({
            event_id: "evt_verify_http_non_http_db",
            engine: "postgres",
            operation: "select",
            statement: "SELECT id FROM orders WHERE id = 1",
            table: "orders",
            row_count: 1,
          });
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "sid=CANARY_VERIFY_HTTP_SETCOOKIE_901; HttpOnly",
        });
        res.end(JSON.stringify({ ok: true, request_id: tag }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    app = await new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        Promise.resolve(wrappedHandler(req, res)).catch((err) => {
          if (!res.headersSent) res.writeHead(500);
          res.end(err.message);
        });
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        resolve({ server: srv, baseUrl: `http://127.0.0.1:${addr.port}` });
      });
      srv.on("error", reject);
    });

    const runId = "run_verify_http_insp";

    // Two overlapping requests to the exact same route in the same run_id.
    orderReqs = Promise.all([
      httpRequest(`${app.baseUrl}/api/v1/orders`, {
        method: "GET",
        headers: {
          "x-bdev-run-id": runId,
          "x-bdev-request-id": "req_verify_http_order_a",
          "x-bdev-project-id": "proj_verify",
          authorization: "Bearer CANARY_VERIFY_HTTP_AUTH_902",
          cookie: "session=CANARY_VERIFY_HTTP_COOKIE_903",
        },
      }),
      httpRequest(`${app.baseUrl}/api/v1/orders`, {
        method: "GET",
        headers: {
          "x-bdev-run-id": runId,
          "x-bdev-request-id": "req_verify_http_order_b",
          "x-bdev-project-id": "proj_verify",
        },
      }),
    ]);

    await bothOrdersActive;
    releaseOrderBarrier();
    releaseOrderBarrier = null;

    const [rA, rB] = await orderReqs;
    orderReqs = null;
    assert.equal(rA.status, 200);
    assert.equal(rB.status, 200);

    // Outbound aborted request -> outcome: client_aborted, status_code: null.
    const ac = new AbortController();
    const abortPromise = sdkClient.withContext(
      { run_id: runId, request_id: "req_verify_http_abort", project_id: "proj_verify" },
      () => instrumentedFetch(sdkClient, `${downstream.baseUrl}/slow-abort`, { signal: ac.signal }),
    );
    setTimeout(() => ac.abort(new DOMException("cancelled by verify", "AbortError")), 25);
    await assert.rejects(() => abortPromise);

    await sdkClient.flush(5_000);
    await sdkClient.shutdown(1_000);

    // Negative auth / Host / Origin / 404 controls on /api/v1/runs/<id>/http and /api/v1/http/<id>.
    const noAuth = await httpRequest(`${state.url}/api/v1/runs/${runId}/http`);
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.headers["www-authenticate"], "Bearer");

    const prodRole = await httpRequest(`${state.url}/api/v1/runs/${runId}/http`, {
      headers: { authorization: `Bearer ${tokens.producerToken}` },
    });
    assert.equal(prodRole.status, 403);

    const badOrigin = await httpRequest(`${state.url}/api/v1/runs/${runId}/http`, {
      headers: { authorization: `Bearer ${tokens.adminToken}`, origin: "https://evil.example" },
    });
    assert.equal(badOrigin.status, 403);

    const nonHttp404 = await httpRequest(`${state.url}/api/v1/http/evt_verify_http_non_http_db`, {
      headers: { authorization: `Bearer ${tokens.adminToken}` },
    });
    assert.equal(nonHttp404.status, 404, "Non-HTTP db.query event ID must return 404 on /api/v1/http/<id>");

    // Live API vs live CLI parity.
    const liveApiListRes = await httpRequest(`${state.url}/api/v1/runs/${runId}/http`, {
      headers: { authorization: `Bearer ${tokens.adminToken}` },
    });
    assert.equal(liveApiListRes.status, 200);
    const liveApiListRaw = liveApiListRes.body.trim();
    const liveCliListRes = await runCli(state.binary, [
      "http",
      "list",
      "--run",
      runId,
      "--url",
      state.url,
      "--token-file",
      state.admin_token_file,
      "--json",
    ]);
    assert.equal(liveCliListRes.stdout.trim(), liveApiListRaw, "Live CLI http list must match live API byte-for-byte");

    const parsedList = JSON.parse(liveApiListRaw);
    assert.ok(parsedList.exchanges.length >= 4, `Expected >= 4 HTTP exchanges, got ${parsedList.exchanges.length}`);

    const orderA = parsedList.exchanges.find((x) => x.request_id === "req_verify_http_order_a" && x.direction === "inbound");
    const orderB = parsedList.exchanges.find((x) => x.request_id === "req_verify_http_order_b" && x.direction === "inbound");
    const abortedEx = parsedList.exchanges.find((x) => x.request_id === "req_verify_http_abort");
    const redirectedSse = parsedList.exchanges.find((x) => x.direction === "outbound" && x.redirect_hop_count >= 1);
    assert.ok(orderA && orderB, "Missing overlapping same-route inbound exchanges");
    assert.notEqual(orderA.span_id, orderB.span_id, "Overlapping same-route requests must have distinct span_ids");
    assert.ok(abortedEx, "Missing aborted outbound exchange");
    assert.equal(abortedEx.status_code, null);
    assert.equal(abortedEx.outcome, "client_aborted");
    assert.ok(redirectedSse, "Missing redirected SSE outbound exchange");
    assert.equal(redirectedSse.streaming, true);

    // Verify http show live API vs live CLI parity on redirected SSE + aborted exchange.
    const showSnapshots = [];
    for (const ex of [orderA, abortedEx, redirectedSse]) {
      const apiShow = await httpRequest(`${state.url}/api/v1/http/${ex.event_id}`, {
        headers: { authorization: `Bearer ${tokens.adminToken}` },
      });
      assert.equal(apiShow.status, 200);
      const cliShow = await runCli(state.binary, [
        "http",
        "show",
        ex.event_id,
        "--url",
        state.url,
        "--token-file",
        state.admin_token_file,
        "--json",
      ]);
      assert.equal(cliShow.stdout.trim(), apiShow.body.trim(), `Live CLI http show mismatch for ${ex.event_id}`);
      showSnapshots.push({ eventId: ex.event_id, liveRaw: apiShow.body.trim() });
    }

    const sseDetail = JSON.parse(showSnapshots[2].liveRaw).exchange;
    assert.ok(sseDetail.redirect_hops.length >= 1, "Redirected SSE detail must record redirect_hops");
    assert.ok(sseDetail.summary.stream_event_count >= 2, "Redirected SSE detail must record stream_event_count >= 2");
    assert.ok(sseDetail.stream_events.length >= 2, "Redirected SSE detail must record stream_events");

    // Stop collector cleanly, verify offline --data-dir CLI byte-for-byte parity, then restart!
    const oldPid = state.pid;
    const stopRes = await stopCollectorGracefully({
      binPath: state.binary,
      dataDir: state.data_dir,
      url: state.url,
      adminTokenFile: state.admin_token_file,
      pid: oldPid,
    });
    assert.equal(stopRes.method, "graceful_shutdown");
    assert.equal(isPidAlive(oldPid), false);

    const offlineList = await runCli(state.binary, [
      "http",
      "list",
      "--run",
      runId,
      "--data-dir",
      state.data_dir,
      "--json",
    ]);
    assert.equal(offlineList.stdout.trim(), liveApiListRaw, "Offline CLI http list must match live API byte-for-byte");

    for (const snap of showSnapshots) {
      const offlineShow = await runCli(state.binary, [
        "http",
        "show",
        snap.eventId,
        "--data-dir",
        state.data_dir,
        "--json",
      ]);
      assert.equal(offlineShow.stdout.trim(), snap.liveRaw, `Offline CLI http show mismatch for ${snap.eventId}`);
    }

    // Raw disk scan for HTTP credential canaries while collector is stopped.
    for (const canary of [
      "CANARY_VERIFY_HTTP_SETCOOKIE_901",
      "CANARY_VERIFY_HTTP_AUTH_902",
      "CANARY_VERIFY_HTTP_COOKIE_903",
    ]) {
      assert.deepEqual(scanDataDirForBytes(state.data_dir, canary), [], `HTTP canary ${canary} leaked to disk`);
    }

    const restarted = await restartCollectorAndUpdateState(statePath, state);

    writeJsonArtifact(path.join(outDir, "http-inspector-proof.json"), {
      feature: "http-inspector",
      ok: true,
      run_id: runId,
      exchanges_count: parsedList.exchanges.length,
      overlapping_same_route_isolated: orderA.span_id !== orderB.span_id,
      aborted_status_code: abortedEx.status_code,
      aborted_outcome: abortedEx.outcome,
      redirect_hops_recorded: sseDetail.redirect_hops.length,
      stream_events_recorded: sseDetail.summary.stream_event_count,
      negative_controls: {
        missing_token_status: noAuth.status,
        producer_role_status: prodRole.status,
        cross_origin_status: badOrigin.status,
        non_http_event_status: nonHttp404.status,
      },
      live_cli_offline_parity: {
        list_bytes: Buffer.byteLength(liveApiListRaw, "utf8"),
        shows_checked: showSnapshots.length,
        byte_identical: true,
      },
      zero_disk_canaries: true,
      restarted_pid: restarted.pid,
    });

    return {
      feature: "http-inspector",
      ok: true,
      artifacts: ["http-inspector/http-inspector-proof.json"],
    };
  } finally {
    if (releaseOrderBarrier) {
      releaseOrderBarrier();
      releaseOrderBarrier = null;
    }
    if (orderReqs) {
      await Promise.race([
        orderReqs.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 3_000).unref()),
      ]);
      orderReqs = null;
    }
    await sdkClient.shutdown(500).catch(() => {});
    await closeServer(app?.server);
    await closeServer(downstream?.server);
  }
}

async function driveSqliteInspector(state, evidenceDir) {
  const outDir = path.join(evidenceDir, "sqlite-inspector");
  fs.mkdirSync(outDir, { recursive: true });
  const tokens = checkTokenFiles(state.data_dir);

  const dbPath = path.join(state.scratch_dir, "sqlite-inspector-verify.sqlite");
  const connA = new DatabaseSync(dbPath);
  const connB = new DatabaseSync(dbPath);
  const sdkClient = createDevToolsClient({
    mode: "full",
    collectorUrl: state.url,
    producerToken: tokens.producerToken,
    projectId: "proj_verify",
    flushIntervalMs: 0,
    maxBatchEvents: 50,
    gzip: true,
  });

  try {
    connA.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA recursive_triggers = OFF;");
    connB.exec("PRAGMA busy_timeout = 5000;");
    connA.exec(`
      CREATE TABLE kv_verify (k TEXT PRIMARY KEY NOT NULL, val TEXT, password TEXT, raw_blob BLOB);
      CREATE TABLE uniq_verify (id INTEGER PRIMARY KEY NOT NULL, code TEXT UNIQUE, label TEXT);
      CREATE TABLE nopk_verify (note TEXT);
      INSERT INTO kv_verify VALUES ('k_drv', 'v0', 'CANARY_VERIFY_SQ_PW_0', X'010203');
      INSERT INTO uniq_verify VALUES (1, 'c1', 'initial');
    `);

    const runId = "run_verify_sqlite_insp";
    const traceId = "66666666666666666666666666666666";
    const spanId = "6666666666666661";

    const insp = createSqliteInspector(connA, {
      client: sdkClient,
      mode: "dual",
      beginMode: "IMMEDIATE",
    });

    let connBTxResult = null;
    let disagreeTxResult = null;

    await sdkClient.withContext({ run_id: runId, trace_id: traceId, span_id: spanId }, async () => {
      // 1. Connection B overwrite isolation (D4).
      connBTxResult = await insp.transaction(
        (tx) => {
          tx.prepare("UPDATE kv_verify SET val = ?, password = ?, raw_blob = ? WHERE k = ?").run(
            "v1",
            "CANARY_VERIFY_SQ_PW_1",
            Buffer.from("CANARY_VERIFY_SQ_BLOB_1", "utf8"),
            "k_drv",
          );
        },
        {
          commitExecutor(db, sql) {
            db.exec(sql);
            connB.exec("BEGIN IMMEDIATE");
            connB
              .prepare("UPDATE kv_verify SET val = ?, password = ? WHERE k = ?")
              .run("v2", "CANARY_VERIFY_SQ_PW_2", "k_drv");
            connB.exec("COMMIT");
          },
        },
      );

      // 2. Dual-source disagreement under recursive_triggers=0 (INSERT OR REPLACE).
      disagreeTxResult = await insp.transaction((tx) => {
        tx.prepare("INSERT OR REPLACE INTO uniq_verify VALUES (?, ?, ?)").run(2n, "c1", "replaced");
      });

      // 3. Rollback negative control -> durability: rolled_back, 0 db.change.
      await assert.rejects(
        () =>
          insp.transaction((tx) => {
            tx.prepare("INSERT INTO uniq_verify VALUES (?, ?, ?)").run(99n, "c99", "rolled_back");
            throw new Error("INTENTIONAL_SQLITE_ROLLBACK");
          }),
        /INTENTIONAL_SQLITE_ROLLBACK/,
      );

      // 4. Noncausal snapshot_diff + row_unchanged invariant.
      const snapBefore = insp.captureSnapshot({ refId: "cp_sq_drv_b", tables: ["uniq_verify"] });
      const snapAfter = insp.captureSnapshot({ refId: "cp_sq_drv_a", tables: ["uniq_verify"] });
      insp.diffSnapshots(snapBefore, snapAfter, { concurrentWritersPossible: true });
      insp.verifyRowInvariant(snapBefore, snapAfter, {
        table: "uniq_verify",
        primaryKeyDigest: sqliteIntPkDigest("uniq_verify", 2n),
        checkKind: "row_unchanged",
        checkName: "verify_sqlite_row_2_unchanged",
      });
    });

    assert.equal(connA.prepare("SELECT val FROM kv_verify WHERE k = 'k_drv'").get().val, "v2");
    assert.equal(connBTxResult.sessionChanges.length, 1);
    assert.equal(connBTxResult.sessionChanges[0].primary_key_digest, sqliteTextPkDigest("kv_verify", "k_drv"));
    assert.equal(disagreeTxResult.journalVsSessionDisagreement, true);

    const flushRes = await sdkClient.flush(5_000);
    assert.equal(flushRes.ok, true);
    await sdkClient.shutdown(1_000);

    const evRes = await httpRequest(
      `${state.url}/v1/admin/events?run_id=${encodeURIComponent(runId)}&limit=100`,
      { headers: { authorization: `Bearer ${tokens.adminToken}` } },
    );
    assert.equal(evRes.status, 200);
    const records = JSON.parse(evRes.body).events.map((row) => row.record);

    const dbTxs = records.filter((r) => r.kind === "db.tx");
    const dbChanges = records.filter((r) => r.kind === "db.change");
    const dbSnaps = records.filter((r) => r.kind === "db.snapshot_diff");
    const checks = records.filter((r) => r.kind === "check.invariant");

    assert.equal(dbTxs.length, 3, `Expected 3 db.tx events (2 committed + 1 rolled_back), got ${dbTxs.length}`);
    assert.ok(dbTxs.some((t) => t.durability === "rolled_back"), "Missing rolled_back SQLite db.tx");
    assert.ok(
      dbTxs.some((t) => t.payload.journal_vs_session_disagreement === true),
      "Persisted SQLite db.tx must preserve dual-source disagreement",
    );
    assert.ok(
      dbTxs.some((t) =>
        (t.payload.table_coverage || []).some((c) => c.table === "nopk_verify" && c.completeness === "partial"),
      ),
      "Persisted SQLite db.tx must preserve rowid-only no-PK coverage gap",
    );
    assert.ok(dbChanges.some((c) => c.evidence_source === "sqlite_changeset"));
    assert.ok(dbChanges.some((c) => c.evidence_source === "tx_journal" && c.completeness === "partial"));
    assert.equal(dbSnaps.length, 1);
    assert.equal(dbSnaps[0].payload.causal_attribution_allowed, false);
    assert.equal(dbSnaps[0].payload.unchanged_verified, true);
    assert.equal(checks.length, 1);
    assert.equal(checks[0].payload.outcome, "passed");

    for (const canary of [
      "CANARY_VERIFY_SQ_PW_0",
      "CANARY_VERIFY_SQ_PW_1",
      "CANARY_VERIFY_SQ_PW_2",
      "CANARY_VERIFY_SQ_BLOB_1",
    ]) {
      assert.equal(evRes.body.includes(canary), false, `SQLite API response leaked ${canary}`);
      assert.deepEqual(scanDataDirForBytes(state.data_dir, canary), [], `SQLite disk/WAL leaked ${canary}`);
    }

    writeJsonArtifact(path.join(outDir, "sqlite-inspector-proof.json"), {
      feature: "sqlite-inspector",
      ok: true,
      run_id: runId,
      db_tx_count: dbTxs.length,
      db_change_count: dbChanges.length,
      connection_b_isolation_verified: true,
      dual_source_disagreement_preserved: true,
      nopk_coverage_gap_reported: true,
      rolled_back_tx_recorded: true,
      noncausal_snapshot_diff_verified: true,
      row_unchanged_check_passed: true,
      zero_disk_canaries: true,
    });

    return {
      feature: "sqlite-inspector",
      ok: true,
      artifacts: ["sqlite-inspector/sqlite-inspector-proof.json"],
    };
  } finally {
    await sdkClient.shutdown(500).catch(() => {});
    try {
      connA.close();
    } catch {
      // Ignore close error.
    }
    try {
      connB.close();
    } catch {
      // Ignore close error.
    }
  }
}

async function drivePostgresInspector(state, evidenceDir, { requirePg, explicitFeature }) {
  const outDir = path.join(evidenceDir, "postgres-inspector");
  fs.mkdirSync(outDir, { recursive: true });

  const probe = await probePostgres16();
  if (!probe.available) {
    const skipInfo = {
      feature: "postgres-inspector",
      ok: false,
      skipped: true,
      reason: probe.reason,
      attempted_command: "drive.mjs --feature postgres-inspector",
      missing_precondition: probe.missing_precondition,
    };
    if (requirePg || explicitFeature) {
      throw new Error(
        `postgres-inspector requires reachable PostgreSQL 16 (--require-pg or explicit feature): ${probe.reason} (${probe.missing_precondition})`,
      );
    }
    writeJsonArtifact(path.join(outDir, "postgres-inspector-skipped.json"), skipInfo);
    return {
      ...skipInfo,
      artifacts: ["postgres-inspector/postgres-inspector-skipped.json"],
    };
  }

  const tokens = checkTokenFiles(state.data_dir);
  const { createPostgresInspector, verifyPgRowInvariant, computePgPkDigest } = await import(
    "../../../../sdk/node-pg/src/index.mjs"
  );

  const ephemeral = await createEphemeralPgDb(probe.pg, probe.baseConfig);
  const pool = new probe.pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const externalClient = new probe.pg.Client(ephemeral.dbConfig);
  const sdkClient = createDevToolsClient({
    mode: "full",
    collectorUrl: state.url,
    producerToken: tokens.producerToken,
    projectId: "proj_verify",
    processRunId: "proc_verify_pg_insp",
    flushIntervalMs: 0,
    maxBatchEvents: 50,
    gzip: true,
  });

  try {
    await externalClient.connect();
    await pool.query(`
      CREATE TABLE pg_verify_accounts (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        api_key TEXT NOT NULL
      );
      INSERT INTO pg_verify_accounts VALUES
        (1, 'locked', 'CANARY_VERIFY_PG_SEED_PW', 'sk-CANARY_VERIFY_PG_SEED_KEY');
    `);

    const inspector = createPostgresInspector({ client: sdkClient, pool });
    await inspector.install();
    await inspector.trackTable({ table: "pg_verify_accounts" });
    const startWatermark = await inspector.captureJournalWatermark();

    const runId = "run_verify_pg_insp";
    const traceId = "77777777777777777777777777777777";
    const spanId = "7777777777777771";

    await sdkClient.withContext(
      { run_id: runId, request_id: "req_verify_pg_insp_01", trace_id: traceId, span_id: spanId },
      async () => {
        await verifyPgRowInvariant(
          pool,
          sdkClient,
          {
            checkName: "pg_verify_account_1_unchanged",
            checkKind: "row_unchanged",
            table: "pg_verify_accounts",
            pkColumns: ["id"],
            pkValues: [1],
          },
          async () => {
            // Committed tx with savepoint rollback + surviving row + concurrent external write.
            await inspector.withTransaction(async (conn) => {
              await conn.query(
                `INSERT INTO pg_verify_accounts VALUES (2, 'active', 'CANARY_VERIFY_PG_PW_2', 'sk-CANARY_VERIFY_PG_KEY_2')`,
              );
              await conn.query("SAVEPOINT sp_drop");
              await conn.query(
                `INSERT INTO pg_verify_accounts VALUES (3, 'temp', 'CANARY_VERIFY_PG_PW_3', 'sk-CANARY_VERIFY_PG_KEY_3')`,
              );
              await conn.query("ROLLBACK TO SAVEPOINT sp_drop");
              await conn.query("RELEASE SAVEPOINT sp_drop");

              await externalClient.query(
                `INSERT INTO pg_verify_accounts VALUES (99, 'external', 'CANARY_VERIFY_PG_EXT_PW', 'sk-CANARY_VERIFY_PG_EXT_KEY')`,
              );
            });

            // Full rollback negative control.
            await assert.rejects(
              () =>
                inspector.withTransaction(async (conn) => {
                  await conn.query(
                    `INSERT INTO pg_verify_accounts VALUES (4, 'rolled_back', 'CANARY_VERIFY_PG_RB_PW', 'sk-CANARY_VERIFY_PG_RB_KEY')`,
                  );
                  throw new Error("INTENTIONAL_PG_ROLLBACK");
                }),
              /INTENTIONAL_PG_ROLLBACK/,
            );
          },
        );
      },
    );

    const extFlushed = await inspector.flushObservedExternalWrites(pool, { afterSeq: startWatermark });
    assert.equal(extFlushed.count, 1, `Expected 1 external PG write, got ${extFlushed.count}`);

    const flushRes = await sdkClient.flush(5_000);
    assert.equal(flushRes.ok, true);
    await sdkClient.shutdown(1_000);

    // Inspect _bdev_audit.tx_journal directly for pre-journal credential exclusion.
    const journalDump = JSON.stringify((await pool.query("SELECT * FROM _bdev_audit.tx_journal")).rows);
    assert.equal(journalDump.includes("CANARY_VERIFY_PG_"), false, "PostgreSQL tx_journal leaked credential canary");

    const runResp = await httpRequest(`${state.url}/v1/admin/runs/${encodeURIComponent(runId)}`, {
      headers: { authorization: `Bearer ${tokens.adminToken}` },
    });
    assert.equal(runResp.status, 200);
    const runView = JSON.parse(runResp.body);
    assert.ok(
      runView.observed_during_run.some((e) => e.kind === "db.change" && e.attribution === "observed_during_run"),
      "External PG writer must land in observed_during_run",
    );

    const evResp = await httpRequest(
      `${state.url}/v1/admin/events?run_id=${encodeURIComponent(runId)}&limit=100`,
      { headers: { authorization: `Bearer ${tokens.adminToken}` } },
    );
    assert.equal(evResp.status, 200);
    const records = JSON.parse(evResp.body).events.map((row) => row.record);
    const dbTxs = records.filter((r) => r.kind === "db.tx");
    const dbChanges = records.filter((r) => r.kind === "db.change");
    const checks = records.filter((r) => r.kind === "check.invariant");

    assert.equal(dbTxs.length, 2, "Expected 1 committed + 1 rolled_back PG db.tx");
    assert.ok(dbTxs.some((t) => t.durability === "committed"));
    assert.ok(dbTxs.some((t) => t.durability === "rolled_back"));
    assert.equal(dbChanges.length, 1, "Savepoint-dropped row 3 and rolled-back row 4 must emit 0 db.change rows");
    assert.equal(dbChanges[0].payload.primary_key_digest, computePgPkDigest("pg_verify_accounts", ["id"], ["2"]));
    assert.equal(checks.length, 1);
    assert.equal(checks[0].payload.outcome, "passed");

    assert.equal(runResp.body.includes("CANARY_VERIFY_PG_"), false, "Run API leaked PG canary");
    assert.equal(evResp.body.includes("CANARY_VERIFY_PG_"), false, "Events API leaked PG canary");
    assert.deepEqual(
      scanDataDirForBytes(state.data_dir, "CANARY_VERIFY_PG_"),
      [],
      "Collector SQLite/WAL on disk leaked PG canary",
    );

    writeJsonArtifact(path.join(outDir, "postgres-inspector-proof.json"), {
      feature: "postgres-inspector",
      ok: true,
      postgres_version: probe.serverVersion,
      run_id: runId,
      committed_tx_count: dbTxs.filter((t) => t.durability === "committed").length,
      rolled_back_tx_count: dbTxs.filter((t) => t.durability === "rolled_back").length,
      committed_db_changes: dbChanges.length,
      observed_during_run_external_changes: extFlushed.count,
      row_unchanged_check_passed: true,
      zero_tx_journal_canaries: true,
      zero_disk_canaries: true,
    });

    return {
      feature: "postgres-inspector",
      ok: true,
      artifacts: ["postgres-inspector/postgres-inspector-proof.json"],
    };
  } finally {
    await sdkClient.shutdown(500).catch(() => {});
    await externalClient.end().catch(() => {});
    await pool.end().catch(() => {});
    await ephemeral.drop().catch(() => {});
  }
}

async function driveDualDbConversation42(state, evidenceDir, { requirePg, explicitFeature }) {
  const outDir = path.join(evidenceDir, "dual-db-conversation-42");
  fs.mkdirSync(outDir, { recursive: true });

  const probe = await probePostgres16();
  if (!probe.available) {
    const skipInfo = {
      feature: "dual-db-conversation-42",
      ok: false,
      skipped: true,
      reason: probe.reason,
      attempted_command: "node scripts/e2e/phase3-dual-db-conversation42.mjs",
      missing_precondition: probe.missing_precondition,
    };
    if (requirePg || explicitFeature) {
      throw new Error(
        `dual-db-conversation-42 requires reachable PostgreSQL 16 (--require-pg or explicit feature): ${probe.reason} (${probe.missing_precondition})`,
      );
    }
    writeJsonArtifact(path.join(outDir, "conversation-42-skipped.json"), skipInfo);
    return {
      ...skipInfo,
      artifacts: ["dual-db-conversation-42/conversation-42-skipped.json"],
    };
  }

  const outJsonPath = path.join(outDir, "conversation-42-proof.json");
  await execFileAsync(
    process.execPath,
    [
      path.join(REPO_ROOT, "scripts", "e2e", "phase3-dual-db-conversation42.mjs"),
      "--binary",
      state.binary,
      "--out-json",
      outJsonPath,
    ],
    {
      cwd: REPO_ROOT,
      env: process.env,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );

  assert.ok(fs.existsSync(outJsonPath), `Missing Conversation 42 proof artifact: ${outJsonPath}`);
  const proof = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
  assert.equal(proof.ok, true, "Dual-DB Conversation 42 proof reported ok != true");

  return {
    feature: "dual-db-conversation-42",
    ok: true,
    artifacts: ["dual-db-conversation-42/conversation-42-proof.json"],
  };
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(
      `Usage: drive.mjs --state <scratch-dir>/instance.json --evidence-dir <dir> --feature <${ALL_FEATURES.join("|")}|all> [--require-pg]`,
    );
    return;
  }

  const statePath = path.resolve(requireStringFlag(flags, "state"));
  const evidenceDir = path.resolve(requireStringFlag(flags, "evidence-dir"));
  const featureArg = requireStringFlag(flags, "feature");
  const requirePg = Boolean(flags["require-pg"]);

  const state = readState(statePath);
  assertSeparateDirectories(state.scratch_dir, evidenceDir);

  assert.equal(isPidAlive(state.pid), true, `Recorded collector PID ${state.pid} is not running`);
  const cmd = await readPidCommand(state.pid);
  assert.ok(
    looksLikeCollectorCommand(cmd, state.binary, state.data_dir),
    `PID ${state.pid} does not match recorded collector serve instance`,
  );

  const selected = featureArg === "all" ? ALL_FEATURES : [featureArg];
  const explicitSingle = featureArg !== "all";
  for (const name of selected) {
    if (!ALL_FEATURES.includes(name)) {
      throw new Error(`Unknown --feature '${name}'. Expected one of: ${ALL_FEATURES.join(", ")}, all`);
    }
  }

  const results = [];
  for (const name of selected) {
    if (name === "collector-lifecycle-and-auth") {
      results.push(await driveCollectorLifecycleAndAuth(statePath, state, evidenceDir));
    } else if (name === "ingest-and-attribution") {
      results.push(await driveIngestAndAttribution(state, evidenceDir));
    } else if (name === "redaction-export-and-deletion") {
      results.push(await driveRedactionExportAndDeletion(statePath, state, evidenceDir));
    } else if (name === "fail-open-node-sdk") {
      results.push(await driveFailOpenNodeSdk(statePath, state, evidenceDir));
    } else if (name === "http-and-db-evidence-contract") {
      results.push(await driveHttpAndDbEvidenceContract(state, evidenceDir));
    } else if (name === "http-inspector") {
      results.push(await driveHttpInspector(statePath, state, evidenceDir));
    } else if (name === "sqlite-inspector") {
      results.push(await driveSqliteInspector(state, evidenceDir));
    } else if (name === "postgres-inspector") {
      results.push(
        await drivePostgresInspector(state, evidenceDir, {
          requirePg,
          explicitFeature: explicitSingle,
        }),
      );
    } else if (name === "dual-db-conversation-42") {
      results.push(
        await driveDualDbConversation42(state, evidenceDir, {
          requirePg,
          explicitFeature: explicitSingle,
        }),
      );
    }
  }

  const passedFeatures = results.filter((r) => r.ok && !r.skipped).map((r) => r.feature);
  const skippedFeatures = results.filter((r) => r.skipped).map((r) => r.feature);
  const allFeaturesPassed = skippedFeatures.length === 0 && passedFeatures.length === selected.length;

  const summaryPath = path.join(evidenceDir, "drive-summary.json");
  writeJsonArtifact(summaryPath, {
    ok: allFeaturesPassed,
    all_features_passed: allFeaturesPassed,
    require_pg: requirePg,
    step: "drive",
    recorded_at: new Date().toISOString(),
    features_run: selected,
    passed_features: passedFeatures,
    skipped_features: skippedFeatures,
    results,
  });

  console.log(
    JSON.stringify({
      ok: allFeaturesPassed,
      all_features_passed: allFeaturesPassed,
      require_pg: requirePg,
      features_run: selected,
      passed_features: passedFeatures,
      skipped_features: skippedFeatures,
      summary_file: summaryPath,
      active_pid: state.pid,
      active_url: state.url,
    }),
  );
}

main().catch((err) => {
  console.error(`verify-blood-devtools drive failed: ${err.stack ?? err.message}`);
  process.exit(1);
});
