#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createDevToolsClient, wrapHttpHandler } from "../../../../sdk/node/src/index.mjs";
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
];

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

    // Known-good: real OTLP ingest across Protobuf/JSON and plain/gzip for all 3 signals.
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
    assert.ok(
      BigInt(statusAfterOtlp.loss_ledger.foreign_otlp_unknown_completeness_records) > 0n,
      "OTLP ingest must increment foreign_otlp_unknown_completeness_records",
    );

    const otlpRecordCounts = {};
    for (const rk of ["generic_span", "generic_log", "generic_metric"]) {
      const evResp = await httpRequest(`${state.url}/v1/admin/events?record_kind=${rk}`, {
        method: "GET",
        headers: { authorization: `Bearer ${tokens.adminToken}` },
      });
      assert.equal(evResp.status, 200);
      const parsed = JSON.parse(evResp.body);
      assert.ok(parsed.events.length > 0, `Expected persisted OTLP records for record_kind=${rk}`);
      otlpRecordCounts[rk] = parsed.events.length;
    }

    writeJsonArtifact(path.join(outDir, "run-a.json"), runA);
    writeJsonArtifact(path.join(outDir, "run-b.json"), runB);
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
    });

    return {
      feature: "ingest-and-attribution",
      ok: true,
      artifacts: [
        "ingest-and-attribution/run-a.json",
        "ingest-and-attribution/run-b.json",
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

async function driveRedactionExportAndDeletion(state, evidenceDir) {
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
  assert.equal(selfDeclEvents.length, 3);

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
  const exportJsonlRaw = fs.readFileSync(exportJsonlPath, "utf8");
  assert.ok(exportJsonlRaw.trim().split("\n").length >= 3);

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
    results: canaryScanResults,
  });

  // Known-good + side-effect check: physical deletion scrubs disk bytes and increments db_generation.
  const deleteCanary = "verify-delete-canary-8a4c6e2f910b";
  const deleteEvent = {
    contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
    schema_version: EXPECTED_SCHEMA_VERSION,
    event_id: "evt_verify_delete_target_01",
    producer_id: "prod_verify_delete",
    producer_seq: "1",
    kind: "http.request",
    evidence_source: "instrumented_span",
    completeness: "complete",
    time_unix_ns: (BigInt(Date.now()) * 1_000_000n).toString(),
    trace_id: "22222222222222222222222222222222",
    span_id: "2222222222222222",
    request_id: "req_verify_delete_target_01",
    project_id: "proj_verify",
    run_id: "run_verify_delete_target",
    payload: {
      method: "GET",
      route: `/api/${deleteCanary}`,
      status_code: 200,
      body_omitted: true,
    },
  };
  const delIngRes = await httpRequest(`${state.url}/v1/bdev/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.producerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(deleteEvent),
  });
  assert.equal(delIngRes.status, 200, `Delete target ingest failed: ${delIngRes.body}`);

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
    1,
    "Delete target run must have 1 attributed event before deletion",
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
  assert.ok(deleteOut.deleted_records >= 1);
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

  writeJsonArtifact(path.join(outDir, "delete-proof.json"), {
    feature: "redaction-export-and-deletion",
    delete_canary: deleteCanary,
    pre_delete_disk_hits: preDeleteDiskHits,
    db_generation_before: statusBeforeDelete.db_generation,
    delete_output: deleteOut,
    post_delete_disk_hits: postDeleteDiskHits,
    deleted_run_attributed_count: deletedRunView.attributed_events.length,
    non_target_run_survived: runIdsAfter.has("run_verify_self_declared"),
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

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(
      "Usage: drive.mjs --state <scratch-dir>/instance.json --evidence-dir <dir> --feature <collector-lifecycle-and-auth|ingest-and-attribution|redaction-export-and-deletion|fail-open-node-sdk|all>",
    );
    return;
  }

  const statePath = path.resolve(requireStringFlag(flags, "state"));
  const evidenceDir = path.resolve(requireStringFlag(flags, "evidence-dir"));
  const featureArg = requireStringFlag(flags, "feature");

  const state = readState(statePath);
  assertSeparateDirectories(state.scratch_dir, evidenceDir);

  assert.equal(isPidAlive(state.pid), true, `Recorded collector PID ${state.pid} is not running`);
  const cmd = await readPidCommand(state.pid);
  assert.ok(
    looksLikeCollectorCommand(cmd, state.binary, state.data_dir),
    `PID ${state.pid} does not match recorded collector serve instance`,
  );

  const selected = featureArg === "all" ? ALL_FEATURES : [featureArg];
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
      results.push(await driveRedactionExportAndDeletion(state, evidenceDir));
    } else if (name === "fail-open-node-sdk") {
      results.push(await driveFailOpenNodeSdk(statePath, state, evidenceDir));
    }
  }

  const summaryPath = path.join(evidenceDir, "drive-summary.json");
  writeJsonArtifact(summaryPath, {
    ok: true,
    step: "drive",
    recorded_at: new Date().toISOString(),
    features_run: selected,
    results,
  });

  console.log(
    JSON.stringify({
      ok: true,
      features_run: selected,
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
