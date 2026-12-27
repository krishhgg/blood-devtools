import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { deflateSync, gzipSync } from "node:zlib";
import { createDevToolsClient } from "../src/index.mjs";
import {
  REPO_ROOT,
  assertValidBatch,
  startHttpServer,
  startMockCollector,
} from "./helpers.mjs";

const execFileAsync = promisify(execFile);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function resolveBloodBinaryOrNull() {
  const candidates = [];
  if (process.env.BLOOD_BIN) {
    candidates.push(process.env.BLOOD_BIN);
  }
  candidates.push(path.join(os.homedir(), ".blood", "bin", "blood"));
  candidates.push("blood");
  for (const cand of candidates) {
    const probe = spawnSync(cand, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (probe.status === 0) {
      return cand;
    }
  }
  return null;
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

function scanDirectoryForCanaries(rootDir, canaries) {
  const hits = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (entry.name === "producer.token" || entry.name === "admin.token") {
        continue;
      }
      const raw = fs.readFileSync(full);
      for (const canary of canaries) {
        if (raw.includes(Buffer.from(canary, "utf8"))) {
          hits.push({ file: full, canary });
        }
      }
    }
  }
  return hits;
}

test("BDEV_MODE=off, null_sink, and full parity across wrapHttpHandler and instrumentedFetch", async () => {
  const collector = await startMockCollector();
  const upstream = await startHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });

  try {
    // 1. BDEV_MODE=off: zero active handles delta, zero network I/O, exact handler passthrough.
    const handlesBefore = process._getActiveHandles().length;
    const offClient = createDevToolsClient(
      {},
      { BDEV_MODE: "off", BDEV_COLLECTOR_URL: collector.url },
    );
    assert.equal(offClient.mode, "off");
    const rawHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("off-ok");
    };
    assert.equal(offClient.wrapHttpHandler(rawHandler), rawHandler);

    const mockOffRes = await offClient.instrumentedFetch(
      `${upstream.url}/off-mock`,
      {},
      { fetchImpl: async () => new Response("mock-off", { status: 200 }) },
    );
    assert.equal(mockOffRes.status, 200);
    await mockOffRes.text();
    const handlesAfter = process._getActiveHandles().length;
    assert.equal(handlesAfter, handlesBefore, "off mode must allocate zero active handles");

    const offRes = await offClient.instrumentedFetch(`${upstream.url}/off-check`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(offRes.status, 200);
    await offRes.text();
    await offClient.flush(500);
    assert.equal(collector.requests.length, 0, "off mode must perform zero collector network I/O");
    await offClient.shutdown(500);

    // 2. BDEV_MODE=null_sink: full SDK pipeline runs with zero collector network bytes.
    const nullClient = createDevToolsClient(
      { flushIntervalMs: 0 },
      { BDEV_MODE: "null_sink", BDEV_COLLECTOR_URL: collector.url },
    );
    assert.equal(nullClient.mode, "null_sink");
    const nullApp = await startHttpServer(
      nullClient.wrapHttpHandler(async (_req, res) => {
        const down = await nullClient.instrumentedFetch(`${upstream.url}/null-down`);
        await down.text();
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"mode":"null_sink"}');
      }),
    );
    try {
      const rNull = await fetch(`${nullApp.url}/null-entry`, {
        headers: { "x-bdev-run-id": "run_mode_null_01" },
      });
      assert.equal(rNull.status, 200);
      await rNull.text();
      await nullClient.flush(2000);
      const nsStats = nullClient.stats();
      assert.ok(nsStats.enqueued >= 2, "null_sink must run full event pipeline");
      assert.ok(nsStats.batchesDiscardedNullSink >= 1, "null_sink must discard built batches");
      assert.ok(nsStats.eventsDiscardedNullSink >= 2, "null_sink must count discarded events");
      assert.ok(nsStats.serializedBytes > 0, "null_sink must serialize batch JSON");
      assert.equal(nsStats.batchesSent, 0, "null_sink must send zero batches over the network");
      assert.equal(collector.requests.length, 0, "null_sink must send zero network bytes to collector");
    } finally {
      await nullApp.close();
      await nullClient.shutdown(500);
    }

    // 3. BDEV_MODE=full: real ingest into collector with valid Draft 2020-12 envelopes.
    const fullClient = createDevToolsClient(
      { flushIntervalMs: 0 },
      {
        BDEV_MODE: "full",
        BDEV_COLLECTOR_URL: collector.url,
        BDEV_PRODUCER_TOKEN: "test-producer-token",
      },
    );
    assert.equal(fullClient.mode, "full");
    const fullApp = await startHttpServer(
      fullClient.wrapHttpHandler(async (_req, res) => {
        const down = await fullClient.instrumentedFetch(`${upstream.url}/full-down`);
        await down.text();
        res.writeHead(201, { "content-type": "application/json" });
        res.end('{"mode":"full"}');
      }),
    );
    try {
      const rFull = await fetch(`${fullApp.url}/full-entry`, {
        headers: { "x-bdev-run-id": "run_mode_full_01" },
      });
      assert.equal(rFull.status, 201);
      await rFull.text();
      await fullClient.flush(2000);
      assert.ok(collector.batches.length >= 1, "full mode must deliver batches to collector");
      for (const batch of collector.batches) {
        assertValidBatch(batch);
      }
      const events = collector.allEvents();
      const inbound = events.find((e) => e.payload.route === "/full-entry");
      const outbound = events.find((e) => e.payload.route === "/full-down");
      assert.ok(inbound && outbound);
      assert.equal(inbound.payload.direction, "inbound");
      assert.equal(inbound.payload.status_code, 201);
      assert.equal(inbound.payload.outcome, "completed");
      assert.equal(outbound.payload.direction, "outbound");
      assert.equal(outbound.payload.status_code, 200);
      assert.equal(outbound.payload.outcome, "completed");
      assert.equal(outbound.parent_span_id, inbound.span_id);
      assert.equal(outbound.trace_id, inbound.trace_id);
    } finally {
      await fullApp.close();
      await fullClient.shutdown(500);
    }
  } finally {
    await upstream.close();
    await collector.close();
  }
});

test("cancellation, socket destroy, timeout, handler throw, and network error record status_code: null and never 200", async () => {
  const collector = await startMockCollector();
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    producerToken: "tok_cancel_01",
    flushIntervalMs: 0,
  });

  const hungSockets = [];
  const abortSeen = deferred();
  const slowServer = await startHttpServer(
    client.wrapHttpHandler(async (req, res) => {
      if (req.url === "/hang-socket") {
        hungSockets.push(res);
        req.once("close", () => abortSeen.resolve(true));
        return;
      }
      if (req.url === "/hang-timeout") {
        await new Promise((r) => setTimeout(r, 1000));
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end("late");
        }
        return;
      }
      if (req.url === "/throw-before-headers") {
        throw new Error("boom with Bearer CANARY_ERR_SECRET_4411");
      }
      res.writeHead(200);
      res.end("ok");
    }),
  );

  // Reserve and immediately close a loopback port to produce deterministic ECONNREFUSED.
  const closedPort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });

  try {
    // 1. Outbound AbortController abort -> outcome: client_aborted, status_code: null.
    const ac = new AbortController();
    const abortFetchPromise = client.withContext(
      { run_id: "run_cancel_01", request_id: "req_out_abort" },
      () =>
        client.instrumentedFetch(`${slowServer.url}/hang-timeout`, {
          signal: ac.signal,
        }),
    );
    setTimeout(() => ac.abort(new DOMException("cancelled by test", "AbortError")), 25);
    await assert.rejects(() => abortFetchPromise);

    // 2. Outbound AbortSignal.timeout -> outcome: timeout, status_code: null.
    await assert.rejects(() =>
      client.withContext({ run_id: "run_cancel_01", request_id: "req_out_timeout" }, () =>
        client.instrumentedFetch(`${slowServer.url}/hang-timeout`, {
          signal: AbortSignal.timeout(30),
        }),
      ),
    );

    // 3. Outbound network failure (ECONNREFUSED) -> outcome: connection_error, status_code: null.
    await assert.rejects(() =>
      client.withContext({ run_id: "run_cancel_01", request_id: "req_out_refused" }, () =>
        client.instrumentedFetch(`http://127.0.0.1:${closedPort}/unreachable`),
      ),
    );

    // 4. Inbound raw TCP client socket destroy before response headers -> outcome: client_aborted, status_code: null.
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: slowServer.port }, () => {
        sock.write(
          `POST /hang-socket HTTP/1.1\r\nHost: 127.0.0.1:${slowServer.port}\r\nx-bdev-run-id: run_cancel_01\r\nx-bdev-request-id: req_in_destroy\r\nContent-Length: 4\r\n\r\ntest`,
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 30);
      });
      sock.on("error", reject);
    });
    await abortSeen.promise;
    await new Promise((r) => setTimeout(r, 30));

    // 5. Inbound async handler rejection before headers -> outcome: handler_error, status_code: null, secret scrubbed.
    const directWrapped = client.wrapHttpHandler(async () => {
      throw new Error("handler failed Authorization: Bearer CANARY_HANDLER_ERR_7722");
    });
    const fakeReq = {
      method: "POST",
      url: "/throw-unit",
      headers: {
        host: "127.0.0.1:4000",
        "x-bdev-run-id": "run_cancel_01",
        "x-bdev-request-id": "req_in_throw",
      },
      once() {},
    };
    const fakeRes = {
      headersSent: false,
      statusCode: 200,
      getHeaders() {
        return {};
      },
      once() {},
    };
    await assert.rejects(() => directWrapped(fakeReq, fakeRes), /handler failed/);

    await client.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const events = collector.allEvents();
    const outAbort = events.find(
      (e) => e.request_id === "req_out_abort" && e.payload.direction === "outbound",
    );
    const outTimeout = events.find(
      (e) => e.request_id === "req_out_timeout" && e.payload.direction === "outbound",
    );
    const outRefused = events.find(
      (e) => e.request_id === "req_out_refused" && e.payload.direction === "outbound",
    );
    const inDestroy = events.find(
      (e) => e.request_id === "req_in_destroy" && e.payload.direction === "inbound",
    );
    const inThrow = events.find(
      (e) => e.request_id === "req_in_throw" && e.payload.direction === "inbound",
    );

    assert.ok(outAbort, "missing outbound abort event");
    assert.equal(outAbort.payload.outcome, "client_aborted");
    assert.equal(outAbort.payload.status_code, null);
    assert.equal(outAbort.completeness, "partial");

    assert.ok(outTimeout, "missing outbound timeout event");
    assert.equal(outTimeout.payload.outcome, "timeout");
    assert.equal(outTimeout.payload.status_code, null);
    assert.equal(outTimeout.completeness, "partial");

    assert.ok(outRefused, "missing outbound connection_error event");
    assert.equal(outRefused.payload.outcome, "connection_error");
    assert.equal(outRefused.payload.status_code, null);
    assert.equal(outRefused.completeness, "partial");

    assert.ok(inDestroy, "missing inbound socket destroy event");
    assert.equal(inDestroy.payload.outcome, "client_aborted");
    assert.equal(inDestroy.payload.status_code, null);
    assert.equal(inDestroy.completeness, "partial");

    assert.ok(inThrow, "missing inbound handler_error event");
    assert.equal(inThrow.payload.outcome, "handler_error");
    assert.equal(inThrow.payload.status_code, null);
    assert.equal(inThrow.completeness, "partial");
    assert.ok(!JSON.stringify(inThrow).includes("CANARY_HANDLER_ERR_7722"));
  } finally {
    for (const r of hungSockets) {
      try {
        r.socket?.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }
    await slowServer.close();
    await client.shutdown(500);
    await collector.close();
  }
});

test("instrumentedFetch captures independent 301/302/307/308 redirect hops and strips x-bdev-*/traceparent/tracestate on non-allowlisted hop targets", async () => {
  const collector = await startMockCollector();
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    producerToken: "tok_redir_01",
    // Allow ONLY 127.0.0.1 — intentionally exclude `localhost` so a redirect to
    // `http://localhost:<port>` exercises real non-allowlisted header stripping!
    allowedForwardHosts: ["127.0.0.1"],
    flushIntervalMs: 0,
  });

  const hopHeaderLog = [];
  const server = await startHttpServer((req, res) => {
    hopHeaderLog.push({
      path: req.url,
      host: req.headers.host,
      method: req.method,
      headers: { ...req.headers },
    });
    const base127 = `http://127.0.0.1:${server.port}`;
    const baseLocalhost = `http://localhost:${server.port}`;

    if (req.url.startsWith("/hop-301")) {
      res.writeHead(301, { location: `${base127}/hop-302?secret=CANARY_Q_301` });
      res.end();
      return;
    }
    if (req.url.startsWith("/hop-302")) {
      res.writeHead(302, { location: `${base127}/hop-307?api_key=CANARY_Q_302` });
      res.end();
      return;
    }
    if (req.url.startsWith("/hop-307")) {
      res.writeHead(307, { location: `${base127}/hop-308?token=CANARY_Q_307` });
      res.end();
      return;
    }
    if (req.url.startsWith("/hop-308")) {
      // Final hop jumps to non-allowlisted host `localhost`!
      res.writeHead(308, { location: `${baseLocalhost}/final-untrusted` });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"landed":true}');
  });

  try {
    const res = await client.withContext(
      {
        run_id: "run_redir_01",
        request_id: "req_redir_chain",
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        span_id: "00f067aa0ba902b7",
        tracestate: "vendor=1,bdev_run_id=run_redir_01",
      },
      () =>
        client.instrumentedFetch(`http://127.0.0.1:${server.port}/hop-301?token=CANARY_INIT_Q`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bdev-run-id": "run_redir_01",
            traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            tracestate: "vendor=1",
            baggage: "env=dev",
          },
          body: '{"step":1}',
        }),
    );

    assert.equal(res.status, 200);
    assert.equal(res.redirected, true);
    assert.equal(await res.text(), '{"landed":true}');

    // Verify hop-by-hop header forwarding vs non-allowlisted stripping.
    assert.equal(hopHeaderLog.length, 5);
    assert.equal(hopHeaderLog[0].headers["x-bdev-run-id"], "run_redir_01");
    assert.ok(hopHeaderLog[0].headers.traceparent, "allowlisted hop 0 must receive traceparent");
    assert.equal(hopHeaderLog[3].headers["x-bdev-run-id"], "run_redir_01");

    const untrustedHop = hopHeaderLog[4];
    assert.equal(untrustedHop.path, "/final-untrusted");
    for (const k of Object.keys(untrustedHop.headers)) {
      assert.ok(!k.startsWith("x-bdev-"), `non-allowlisted hop leaked ${k}`);
    }
    assert.equal(untrustedHop.headers.traceparent, undefined, "non-allowlisted hop must strip traceparent");
    assert.equal(untrustedHop.headers.tracestate, undefined, "non-allowlisted hop must strip tracestate");
    assert.equal(untrustedHop.headers.baggage, undefined, "non-allowlisted hop must strip baggage");

    await client.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const ev = collector.allEvents().find((e) => e.request_id === "req_redir_chain");
    assert.ok(ev);
    assert.equal(ev.payload.direction, "outbound");
    assert.equal(ev.payload.outcome, "redirected");
    assert.equal(ev.payload.status_code, 200);
    assert.equal(ev.payload.route, "/final-untrusted");
    assert.ok(Array.isArray(ev.payload.redirect_hops));
    assert.equal(ev.payload.redirect_hops.length, 4);
    assert.deepEqual(
      ev.payload.redirect_hops.map((h) => h.status_code),
      [301, 302, 307, 308],
    );
    assert.deepEqual(
      ev.payload.redirect_hops.map((h) => h.hop_index),
      [0, 1, 2, 3],
    );
    assert.equal(ev.payload.redirect_hops[0].method, "POST");
    assert.equal(ev.payload.redirect_hops[1].method, "GET", "301 on POST converts hop 1 to GET");
    assert.equal(ev.payload.redirect_hops[0].provenance, "fetch_wrapper");

    const serialized = JSON.stringify(collector.batches);
    for (const canary of ["CANARY_INIT_Q", "CANARY_Q_301", "CANARY_Q_302", "CANARY_Q_307"]) {
      assert.ok(!serialized.includes(canary), `query canary leaked in redirect_hops: ${canary}`);
    }
  } finally {
    await server.close();
    await client.shutdown(500);
    await collector.close();
  }
});

test("bounded SSE streaming, binary bodies, gzip/deflate compression, independent req/res truncation, and zero credential leaks under synthetic opt-in", async () => {
  const collector = await startMockCollector();
  const canaries = [
    "CANARY_SSE_PASS_1001",
    "CANARY_SSE_TOK_1002",
    "CANARY_BIN_SECRET_2001",
    "CANARY_GZ_REQ_PASS_3001",
    "CANARY_DF_RES_KEY_3002",
    "CANARY_AUTH_HDR_4001",
    "CANARY_COOKIE_HDR_4002",
    "CANARY_SET_COOKIE_4003",
  ];

  const synthClient = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    producerToken: "tok_media_01",
    projectId: "proj_media_synth",
    flushIntervalMs: 0,
    syntheticOptIn: {
      projectId: "proj_media_synth",
      syntheticOptIn: true,
      localTestTarget: true,
      allowHttpBodies: true,
    },
  });

  const denyClient = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    producerToken: "tok_media_01",
    projectId: "proj_media_deny",
    flushIntervalMs: 0,
  });

  const app = await startHttpServer(
    synthClient.wrapHttpHandler(async (req, res) => {
      const chunks = [];
      for await (const c of req) {
        chunks.push(c);
      }

      if (req.url === "/sse-40") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "set-cookie": "sid=CANARY_SET_COOKIE_4003; HttpOnly",
        });
        for (let i = 0; i < 40; i += 1) {
          res.write(
            `event: delta\ndata: {"seq":${i},"password":["CANARY_SSE_PASS_1001"],"token":"CANARY_SSE_TOK_1002","msg":"chunk-${i}"}\n\n`,
          );
        }
        res.end();
        return;
      }

      if (req.url === "/sse-abort") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: part\ndata: {"seq":0}\n\n`);
        res.write(`event: part\ndata: {"seq":1}\n\n`);
        // Keep stream open until client cancels/disconnects.
        setTimeout(() => {
          if (!res.writableEnded) {
            res.end();
          }
        }, 500);
        return;
      }

      if (req.url === "/binary") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0xff]), Buffer.from("CANARY_BIN_SECRET_2001")]));
        return;
      }

      if (req.url === "/compressed") {
        const respJson = JSON.stringify({
          status: "compressed-ok",
          api_key: "CANARY_DF_RES_KEY_3002",
        });
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "deflate",
          "set-cookie": "session=CANARY_SET_COOKIE_4003",
        });
        res.end(deflateSync(Buffer.from(respJson, "utf8")));
        return;
      }

      if (req.url === "/trunc-req-large") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("tiny-response-body");
        return;
      }

      if (req.url === "/trunc-res-large") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("R".repeat(6000));
        return;
      }

      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    }),
  );

  try {
    // 1. Outbound + Inbound SSE (>32 events) under synthetic opt-in AND default-deny.
    const sseSynthRes = await synthClient.withContext(
      { run_id: "run_media_01", request_id: "req_sse_synth", project_id: "proj_media_synth" },
      () =>
        synthClient.instrumentedFetch(`${app.url}/sse-40`, {
          headers: {
            Authorization: "Bearer CANARY_AUTH_HDR_4001",
            Cookie: "sid=CANARY_COOKIE_HDR_4002",
          },
        }),
    );
    assert.equal(sseSynthRes.status, 200);
    await sseSynthRes.text();

    const sseDenyRes = await denyClient.withContext(
      { run_id: "run_media_01", request_id: "req_sse_deny", project_id: "proj_media_deny" },
      () => denyClient.instrumentedFetch(`${app.url}/sse-40`),
    );
    assert.equal(sseDenyRes.status, 200);
    await sseDenyRes.text();

    // 2. Outbound SSE mid-stream abort via reader.cancel().
    const sseAbortRes = await synthClient.withContext(
      { run_id: "run_media_01", request_id: "req_sse_abort", project_id: "proj_media_synth" },
      () => synthClient.instrumentedFetch(`${app.url}/sse-abort`),
    );
    const reader = sseAbortRes.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    await reader.cancel("stop-early");

    // 3. Binary request + response under synthetic opt-in -> MUST stay omitted & is_binary: true.
    const binPayload = Buffer.concat([Buffer.from([0x00, 0x05, 0x09]), Buffer.from("CANARY_BIN_SECRET_2001")]);
    const binRes = await synthClient.withContext(
      { run_id: "run_media_01", request_id: "req_binary", project_id: "proj_media_synth" },
      () =>
        synthClient.instrumentedFetch(`${app.url}/binary`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: binPayload,
        }),
    );
    assert.equal(binRes.status, 200);
    await binRes.arrayBuffer();

    // 4. Compressed gzip JSON request + deflate JSON response under synthetic opt-in.
    const gzReq = gzipSync(
      Buffer.from(
        JSON.stringify({ item: "widget-42", password: ["CANARY_GZ_REQ_PASS_3001"] }),
        "utf8",
      ),
    );
    const compRes = await synthClient.withContext(
      { run_id: "run_media_01", request_id: "req_compressed", project_id: "proj_media_synth" },
      () =>
        synthClient.instrumentedFetch(`${app.url}/compressed`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            Authorization: "Bearer CANARY_AUTH_HDR_4001",
          },
          body: gzReq,
        }),
    );
    assert.equal(compRes.status, 200);
    await compRes.text();

    // 5. Independent request vs response truncation flags.
    const tReqLarge = await synthClient.withContext(
      { run_id: "run_media_01", request_id: "req_trunc_a", project_id: "proj_media_synth" },
      () =>
        synthClient.instrumentedFetch(`${app.url}/trunc-req-large`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "Q".repeat(6000),
        }),
    );
    await tReqLarge.text();

    const tResLarge = await synthClient.withContext(
      { run_id: "run_media_01", request_id: "req_trunc_b", project_id: "proj_media_synth" },
      () =>
        synthClient.instrumentedFetch(`${app.url}/trunc-res-large`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "tiny-request",
        }),
    );
    await tResLarge.text();

    // Let any closed-stream inbound handlers flush their event callbacks.
    await new Promise((r) => setTimeout(r, 40));
    await synthClient.flush(2000);
    await denyClient.flush(2000);

    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    // Zero credential canaries anywhere in emitted batches even under synthetic opt-in!
    const allBatchJson = JSON.stringify(collector.batches);
    for (const canary of canaries) {
      assert.ok(!allBatchJson.includes(canary), `CREDENTIAL LEAK: found ${canary}`);
    }

    const events = collector.allEvents();

    // Check SSE synthetic opt-in (outbound + inbound).
    const sseOutSynth = events.find(
      (e) => e.request_id === "req_sse_synth" && e.payload.direction === "outbound",
    );
    assert.ok(sseOutSynth);
    assert.equal(sseOutSynth.payload.streaming, true);
    assert.equal(sseOutSynth.payload.stream_protocol, "sse");
    assert.equal(sseOutSynth.payload.stream_event_count, 40);
    assert.equal(sseOutSynth.payload.stream_events.length, 32);
    assert.equal(sseOutSynth.payload.stream_truncated, true);
    assert.equal(sseOutSynth.payload.stream_events[0].event_type, "delta");
    assert.ok(sseOutSynth.payload.stream_events[0].data_preview.includes('"msg":"chunk-0"'));
    assert.ok(sseOutSynth.payload.stream_events[0].data_preview.includes("[REDACTED]"));
    assert.ok(sseOutSynth.payload.redacted_header_names.includes("authorization"));
    assert.ok(sseOutSynth.payload.redacted_header_names.includes("cookie"));
    assert.ok(sseOutSynth.payload.redacted_header_names.includes("set-cookie"));

    // Check SSE default-deny strips all data_preview while keeping metadata.
    const sseOutDeny = events.find(
      (e) => e.request_id === "req_sse_deny" && e.payload.direction === "outbound",
    );
    assert.ok(sseOutDeny);
    assert.equal(sseOutDeny.payload.stream_event_count, 40);
    assert.equal(sseOutDeny.payload.stream_events.length, 32);
    assert.equal(sseOutDeny.payload.stream_truncated, true);
    for (const item of sseOutDeny.payload.stream_events) {
      assert.equal(item.data_preview, undefined, "default-deny must strip SSE data_preview");
    }

    // Check SSE mid-stream abort.
    const sseOutAbort = events.find(
      (e) => e.request_id === "req_sse_abort" && e.payload.direction === "outbound",
    );
    assert.ok(sseOutAbort);
    assert.equal(sseOutAbort.payload.outcome, "client_aborted");
    assert.equal(sseOutAbort.completeness, "partial");
    assert.equal(sseOutAbort.payload.stream_truncated, true);

    // Check binary omitted on both sides.
    const binIn = events.find(
      (e) => e.request_id === "req_binary" && e.payload.direction === "inbound",
    );
    assert.ok(binIn);
    assert.equal(binIn.payload.request_is_binary, true);
    assert.equal(binIn.payload.response_is_binary, true);
    assert.equal(binIn.payload.request_body_omitted, true);
    assert.equal(binIn.payload.response_body_omitted, true);
    assert.equal(binIn.payload.request_body_preview, undefined);
    assert.equal(binIn.payload.response_body_preview, undefined);

    // Check compressed gzip request + deflate response under synthetic opt-in.
    const compIn = events.find(
      (e) => e.request_id === "req_compressed" && e.payload.direction === "inbound",
    );
    assert.ok(compIn);
    assert.equal(compIn.payload.request_content_encoding, "gzip");
    assert.equal(compIn.payload.response_content_encoding, "deflate");
    assert.equal(compIn.payload.request_is_binary, false);
    assert.equal(compIn.payload.response_is_binary, false);
    assert.ok(compIn.payload.request_body_preview.includes("widget-42"));
    assert.ok(compIn.payload.request_body_preview.includes("[REDACTED]"));
    assert.ok(compIn.payload.response_body_preview.includes("compressed-ok"));
    assert.ok(compIn.payload.response_body_preview.includes("[REDACTED]"));

    // Check independent request vs response truncation flags (both inbound and outbound!).
    const truncAIn = events.find(
      (e) => e.request_id === "req_trunc_a" && e.payload.direction === "inbound",
    );
    const truncBIn = events.find(
      (e) => e.request_id === "req_trunc_b" && e.payload.direction === "inbound",
    );
    assert.ok(truncAIn && truncBIn);
    assert.equal(truncAIn.payload.request_body_truncated, true);
    assert.equal(truncAIn.payload.response_body_truncated, false);
    assert.equal(truncBIn.payload.request_body_truncated, false);
    assert.equal(truncBIn.payload.response_body_truncated, true);

    const truncAOut = events.find(
      (e) => e.request_id === "req_trunc_a" && e.payload.direction === "outbound",
    );
    const truncBOut = events.find(
      (e) => e.request_id === "req_trunc_b" && e.payload.direction === "outbound",
    );
    assert.ok(truncAOut && truncBOut);
    assert.equal(truncAOut.payload.request_body_truncated, true);
    assert.equal(truncAOut.payload.response_body_truncated, false);
    assert.equal(truncBOut.payload.request_body_truncated, false);
    assert.equal(truncBOut.payload.response_body_truncated, true);
  } finally {
    await app.close();
    await synthClient.shutdown(500);
    await denyClient.shutdown(500);
    await collector.close();
  }
});

test("same-route shared-run concurrent isolation and live HTTP API / live CLI / offline CLI byte-identical JSON parity through real bdev-devtools", async (t) => {
  let binPath = process.env.BDEV_BINARY && fs.existsSync(process.env.BDEV_BINARY)
    ? process.env.BDEV_BINARY
    : null;
  const bloodBin = binPath ? null : resolveBloodBinaryOrNull();

  if (!binPath && !bloodBin) {
    if (process.env.BDEV_REQUIRE_COLLECTOR_E2E === "1") {
      assert.fail("BDEV_REQUIRE_COLLECTOR_E2E=1 set but neither BDEV_BINARY nor blood toolchain is available");
    }
    t.skip("bdev-devtools binary and blood toolchain unavailable in Node-only environment");
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bdev-http-insp-e2e-"));
  const dataDir = path.join(tmpRoot, "data");
  const readyFile = path.join(tmpRoot, "ready.json");
  let collectorProc = null;
  let downstream = null;
  let app = null;
  let sdkClient = null;

  try {
    if (!binPath) {
      binPath = path.join(tmpRoot, "bdev-devtools");
      const buildDb = path.join(tmpRoot, "blood-build.db");
      await execFileAsync(bloodBin, ["build", "bdev.app.main", "--db", buildDb, "-o", binPath], {
        cwd: REPO_ROOT,
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
      });
    }

    collectorProc = spawn(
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
      ],
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );

    const exitPromise = new Promise((resolve) => {
      collectorProc.once("exit", (code, signal) => resolve({ code, signal }));
    });

    const ready = JSON.parse(await waitForFile(readyFile, 15_000));
    const collectorUrl = `http://${ready.listen_addr}`;
    const producerToken = fs.readFileSync(path.join(dataDir, "producer.token"), "utf8").trim();
    const adminToken = fs.readFileSync(path.join(dataDir, "admin.token"), "utf8").trim();

    sdkClient = createDevToolsClient({
      mode: "full",
      collectorUrl,
      producerToken,
      projectId: "proj_http_e2e_p3a",
      flushIntervalMs: 0,
    });

    downstream = await startHttpServer((req, res) => {
      if (req.url === "/redir-sse") {
        res.writeHead(307, { location: `http://127.0.0.1:${downstream.port}/sse-final` });
        res.end();
        return;
      }
      if (req.url === "/sse-final") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (let i = 0; i < 36; i += 1) {
          res.write(`event: tick\ndata: {"n":${i}}\n\n`);
        }
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });

    // Barrier forces Request A and Request B to overlap simultaneously on `/api/v1/orders`
    // inside the exact same `run_id`.
    const bothInFlight = deferred();
    let activeOnOrders = 0;
    const abortObserved = deferred();

    app = await startHttpServer(
      sdkClient.wrapHttpHandler(async (req, res) => {
        const reqTag = req.headers["x-bdev-request-id"];
        if (reqTag === "req_conc_abort") {
          req.once("close", () => abortObserved.resolve(true));
          return;
        }

        const chunks = [];
        for await (const c of req) {
          chunks.push(c);
        }

        activeOnOrders += 1;
        if (activeOnOrders === 2) {
          bothInFlight.resolve(true);
        }
        await bothInFlight.promise;

        if (reqTag === "req_conc_alpha") {
          const sseResp = await sdkClient.instrumentedFetch(`${downstream.url}/redir-sse`);
          assert.equal(sseResp.status, 200);
          await sseResp.text();
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie": "sid=CANARY_DISK_SETCOOKIE_777; HttpOnly",
          });
          res.end(JSON.stringify({ handled: "alpha" }));
          return;
        }

        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ handled: "beta" }));
      }),
    );

    const runId = "run_e2e_http_parity_01";
    const [respAlpha, respBeta] = await Promise.all([
      fetch(`${app.url}/api/v1/orders`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "x-bdev-run-id": runId,
          "x-bdev-request-id": "req_conc_alpha",
          Authorization: "Bearer CANARY_DISK_AUTH_999",
        },
        body: "A".repeat(6000),
      }),
      fetch(`${app.url}/api/v1/orders`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "x-bdev-run-id": runId,
          "x-bdev-request-id": "req_conc_beta",
          Cookie: "session=CANARY_DISK_COOKIE_888",
        },
        body: "small-beta",
      }),
    ]);

    assert.equal(respAlpha.status, 200);
    assert.equal(respBeta.status, 201);
    await respAlpha.text();
    await respBeta.text();

    // Third request on the exact same route and run aborts before headers -> status_code: null.
    const abortCtrl = new AbortController();
    const abortReqPromise = fetch(`${app.url}/api/v1/orders`, {
      method: "POST",
      headers: {
        "x-bdev-run-id": runId,
        "x-bdev-request-id": "req_conc_abort",
      },
      body: "will-abort",
      signal: abortCtrl.signal,
    }).catch(() => {});
    setTimeout(() => abortCtrl.abort(), 25);
    await abortReqPromise;
    await abortObserved.promise;
    await new Promise((r) => setTimeout(r, 30));

    await sdkClient.flush(5000);
    await sdkClient.shutdown(2000);
    sdkClient = null;

    // 1. Live HTTP API queries.
    const apiGet = async (apiPath) => {
      const r = await fetch(`${collectorUrl}${apiPath}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(r.status, 200, `GET ${apiPath} failed with ${r.status}`);
      return r.text();
    };

    const liveApiAll = await apiGet(`/api/v1/runs/${runId}/http`);
    const liveApiAlpha = await apiGet(
      `/api/v1/runs/${runId}/http?route=%2Fapi%2Fv1%2Forders&request_id=req_conc_alpha`,
    );
    const liveApiAbort = await apiGet(
      `/api/v1/runs/${runId}/http?outcome=client_aborted&missing_status_only=true`,
    );

    const parsedAll = JSON.parse(liveApiAll);
    assert.equal(parsedAll.count, 4, `expected 4 HTTP exchanges, got ${parsedAll.count}`);

    const alphaSummary = parsedAll.exchanges.find(
      (e) => e.request_id === "req_conc_alpha" && e.direction === "inbound",
    );
    const betaSummary = parsedAll.exchanges.find(
      (e) => e.request_id === "req_conc_beta" && e.direction === "inbound",
    );
    const abortSummary = parsedAll.exchanges.find(
      (e) => e.request_id === "req_conc_abort" && e.direction === "inbound",
    );
    const outboundSummary = parsedAll.exchanges.find((e) => e.direction === "outbound");

    assert.ok(alphaSummary && betaSummary && abortSummary && outboundSummary);
    assert.notEqual(alphaSummary.event_id, betaSummary.event_id);
    assert.notEqual(alphaSummary.span_id, betaSummary.span_id);
    assert.equal(alphaSummary.status_code, 200);
    assert.equal(betaSummary.status_code, 201);
    assert.equal(abortSummary.status_code, null);
    assert.equal(abortSummary.outcome, "client_aborted");
    assert.equal(outboundSummary.outcome, "redirected");
    assert.equal(outboundSummary.redirect_hop_count, 1);
    assert.equal(outboundSummary.stream_event_count, 36);

    const liveApiDetailAlpha = await apiGet(`/api/v1/http/${alphaSummary.event_id}`);
    const liveApiDetailAbort = await apiGet(`/api/v1/http/${abortSummary.event_id}`);
    const liveApiDetailOut = await apiGet(`/api/v1/http/${outboundSummary.event_id}`);

    const detailAlpha = JSON.parse(liveApiDetailAlpha).exchange;
    assert.equal(detailAlpha.request_body_truncated, true);
    assert.equal(detailAlpha.response_body_truncated, false);
    assert.ok(detailAlpha.redacted_header_names.includes("authorization"));
    assert.ok(detailAlpha.redacted_header_names.includes("set-cookie"));

    const detailOut = JSON.parse(liveApiDetailOut).exchange;
    assert.equal(detailOut.redirect_hops.length, 1);
    assert.equal(detailOut.redirect_hops[0].status_code, 307);
    assert.equal(detailOut.stream_events.length, 32);
    assert.equal(detailOut.stream_truncated, true);

    // 2. Live CLI `--json` queries (using --url + --token) MUST be byte-identical to live HTTP API.
    const runBin = async (args) => {
      const { stdout } = await execFileAsync(binPath, args, {
        cwd: REPO_ROOT,
        timeout: 15_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return stdout.trim();
    };

    const liveCliAll = await runBin([
      "http",
      "list",
      "--run",
      runId,
      "--url",
      collectorUrl,
      "--token",
      adminToken,
      "--json",
    ]);
    const liveCliAlpha = await runBin([
      "http",
      "list",
      "--run",
      runId,
      "--route",
      "/api/v1/orders",
      "--request-id",
      "req_conc_alpha",
      "--url",
      collectorUrl,
      "--token",
      adminToken,
      "--json",
    ]);
    const liveCliAbort = await runBin([
      "http",
      "list",
      "--run",
      runId,
      "--outcome",
      "client_aborted",
      "--missing-status-only",
      "--url",
      collectorUrl,
      "--token",
      adminToken,
      "--json",
    ]);
    const liveCliDetailAlpha = await runBin([
      "http",
      "show",
      alphaSummary.event_id,
      "--url",
      collectorUrl,
      "--token",
      adminToken,
      "--json",
    ]);
    const liveCliDetailAbort = await runBin([
      "http",
      "show",
      abortSummary.event_id,
      "--url",
      collectorUrl,
      "--token",
      adminToken,
      "--json",
    ]);
    const liveCliDetailOut = await runBin([
      "http",
      "show",
      outboundSummary.event_id,
      "--url",
      collectorUrl,
      "--token",
      adminToken,
      "--json",
    ]);

    assert.equal(liveCliAll, liveApiAll, "live CLI http list JSON must match live HTTP API byte-for-byte");
    assert.equal(liveCliAlpha, liveApiAlpha, "live CLI filtered http list JSON must match live HTTP API byte-for-byte");
    assert.equal(liveCliAbort, liveApiAbort, "live CLI aborted filter JSON must match live HTTP API byte-for-byte");
    assert.equal(liveCliDetailAlpha, liveApiDetailAlpha, "live CLI http show (alpha) JSON must match live HTTP API byte-for-byte");
    assert.equal(liveCliDetailAbort, liveApiDetailAbort, "live CLI http show (abort) JSON must match live HTTP API byte-for-byte");
    assert.equal(liveCliDetailOut, liveApiDetailOut, "live CLI http show (outbound) JSON must match live HTTP API byte-for-byte");

    // Verify human-readable CLI output also succeeds cleanly.
    const liveText = await runBin([
      "http",
      "show",
      abortSummary.event_id,
      "--url",
      collectorUrl,
      "--token",
      adminToken,
    ]);
    assert.ok(liveText.includes("status=null"), `expected status=null in text view: ${liveText}`);
    assert.ok(liveText.includes("outcome=client_aborted"));

    // 3. Shut down collector gracefully, then verify offline read-only bsqlite CLI produces
    // BYTE-IDENTICAL JSON across every list, filter, and detail query!
    const shutResp = await fetch(`${collectorUrl}/v1/admin/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(shutResp.status, 200);
    const exitInfo = await exitPromise;
    assert.equal(exitInfo.code, 0, "collector should exit cleanly on shutdown");
    collectorProc = null;

    const offlineCliAll = await runBin([
      "http",
      "list",
      "--run",
      runId,
      "--data-dir",
      dataDir,
      "--json",
    ]);
    const offlineCliAlpha = await runBin([
      "http",
      "list",
      "--run",
      runId,
      "--route",
      "/api/v1/orders",
      "--request-id",
      "req_conc_alpha",
      "--data-dir",
      dataDir,
      "--json",
    ]);
    const offlineCliAbort = await runBin([
      "http",
      "list",
      "--run",
      runId,
      "--outcome",
      "client_aborted",
      "--missing-status-only",
      "--data-dir",
      dataDir,
      "--json",
    ]);
    const offlineCliDetailAlpha = await runBin([
      "http",
      "show",
      alphaSummary.event_id,
      "--data-dir",
      dataDir,
      "--json",
    ]);
    const offlineCliDetailAbort = await runBin([
      "http",
      "show",
      abortSummary.event_id,
      "--data-dir",
      dataDir,
      "--json",
    ]);
    const offlineCliDetailOut = await runBin([
      "http",
      "show",
      outboundSummary.event_id,
      "--data-dir",
      dataDir,
      "--json",
    ]);

    assert.equal(offlineCliAll, liveApiAll, "offline CLI http list JSON must be byte-identical to live API/CLI");
    assert.equal(offlineCliAlpha, liveApiAlpha, "offline CLI filtered http list JSON must be byte-identical");
    assert.equal(offlineCliAbort, liveApiAbort, "offline CLI aborted filter JSON must be byte-identical");
    assert.equal(offlineCliDetailAlpha, liveApiDetailAlpha, "offline CLI http show (alpha) JSON must be byte-identical");
    assert.equal(offlineCliDetailAbort, liveApiDetailAbort, "offline CLI http show (abort) JSON must be byte-identical");
    assert.equal(offlineCliDetailOut, liveApiDetailOut, "offline CLI http show (outbound) JSON must be byte-identical");

    // 4. Zero credential canaries on disk in SQLite/WAL data directory.
    const leaks = scanDirectoryForCanaries(dataDir, [
      "CANARY_DISK_AUTH_999",
      "CANARY_DISK_COOKIE_888",
      "CANARY_DISK_SETCOOKIE_777",
    ]);
    assert.deepEqual(leaks, [], `credential canaries found on disk: ${JSON.stringify(leaks)}`);
  } finally {
    if (sdkClient) {
      await sdkClient.shutdown(500).catch(() => {});
    }
    if (app) {
      await app.close().catch(() => {});
    }
    if (downstream) {
      await downstream.close().catch(() => {});
    }
    if (collectorProc && collectorProc.exitCode === null) {
      collectorProc.kill("SIGKILL");
      await new Promise((resolve) => {
        collectorProc.once("exit", resolve);
        setTimeout(resolve, 2000).unref();
      });
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("instrumentedFetch resolves immediately on open chunked streaming responses under synthetic opt-in and handles early cancel without deadlock", async () => {
  const collector = await startMockCollector();
  const synthClient = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    producerToken: "tok_stream_nonblock_01",
    projectId: "proj_stream_nb",
    flushIntervalMs: 0,
    syntheticOptIn: {
      projectId: "proj_stream_nb",
      syntheticOptIn: true,
      localTestTarget: true,
      allowHttpBodies: true,
    },
  });

  const releaseChunk2 = deferred();
  const cancelResClosed = deferred();
  const openResList = [];

  const server = await startHttpServer((req, res) => {
    if (req.url === "/chunked-open") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.write("first-chunk\n");
      openResList.push(res);
      releaseChunk2.promise.then(() => {
        if (!res.writableEnded) {
          res.write("second-chunk\n");
          res.end();
        }
      });
      return;
    }
    if (req.url === "/chunked-cancel") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.write("early-chunk\n");
      openResList.push(res);
      res.once("close", () => cancelResClosed.resolve(true));
      return;
    }
    res.writeHead(200);
    res.end("ok");
  });

  try {
    // 1. Open chunked response MUST resolve immediately on headers before releaseChunk2 fires.
    const t0 = Date.now();
    const res = await synthClient.withContext(
      { run_id: "run_nb_01", request_id: "req_nb_open", project_id: "proj_stream_nb" },
      () => synthClient.instrumentedFetch(`${server.url}/chunked-open`),
    );
    const resolveMs = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.ok(resolveMs < 1000, `instrumentedFetch blocked for ${resolveMs}ms waiting for open chunked body`);

    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(Buffer.from(first.value).toString("utf8"), "first-chunk\n");

    // Release second chunk and close stream.
    releaseChunk2.resolve(true);
    const restChunks = [];
    while (true) {
      const step = await reader.read();
      if (step.done) {
        break;
      }
      restChunks.push(Buffer.from(step.value).toString("utf8"));
    }
    assert.equal(restChunks.join(""), "second-chunk\n");

    // 2. Cancelling an open chunked response early MUST resolve immediately and close server socket.
    const resCancel = await synthClient.withContext(
      { run_id: "run_nb_01", request_id: "req_nb_cancel", project_id: "proj_stream_nb" },
      () => synthClient.instrumentedFetch(`${server.url}/chunked-cancel`),
    );
    const cReader = resCancel.body.getReader();
    const cFirst = await cReader.read();
    assert.equal(Buffer.from(cFirst.value).toString("utf8"), "early-chunk\n");
    await cReader.cancel("caller-done-early");
    await Promise.race([
      cancelResClosed.promise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("server socket did not close on cancel")), 2000)),
    ]);

    await synthClient.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const events = collector.allEvents();
    const openEv = events.find((e) => e.request_id === "req_nb_open");
    const cancelEv = events.find((e) => e.request_id === "req_nb_cancel");
    assert.ok(openEv);
    assert.equal(openEv.payload.outcome, "completed");
    assert.equal(openEv.payload.response_body_preview, "first-chunk\nsecond-chunk\n");
    assert.ok(cancelEv);
    assert.equal(cancelEv.payload.outcome, "client_aborted");
    assert.equal(cancelEv.completeness, "partial");
  } finally {
    releaseChunk2.resolve(true);
    for (const r of openResList) {
      try {
        r.socket?.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }
    await server.close();
    await synthClient.shutdown(500);
    await collector.close();
  }
});

test("SSE parser preserves multibyte UTF-8 characters split across network chunks on both inbound and outbound streams", async () => {
  const collector = await startMockCollector();
  const synthClient = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    producerToken: "tok_sse_utf8_01",
    projectId: "proj_sse_utf8",
    flushIntervalMs: 0,
    syntheticOptIn: {
      projectId: "proj_sse_utf8",
      syntheticOptIn: true,
      localTestTarget: true,
      allowHttpBodies: true,
    },
  });

  // `data: café\n\n` where `é` is UTF-8 bytes 0xC3 0xA9; split right between 0xC3 and 0xA9!
  const fullEventBuf = Buffer.from("data: café\n\n", "utf8");
  const splitIdx = fullEventBuf.indexOf(0xc3) + 1;
  assert.ok(splitIdx > 0 && fullEventBuf[splitIdx] === 0xa9);
  const part1 = fullEventBuf.subarray(0, splitIdx);
  const part2 = fullEventBuf.subarray(splitIdx);

  const server = await startHttpServer(
    synthClient.wrapHttpHandler(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(part1);
      await new Promise((r) => setTimeout(r, 25));
      res.write(part2);
      res.end();
    }),
  );

  try {
    const res = await synthClient.withContext(
      { run_id: "run_utf8_01", request_id: "req_sse_utf8", project_id: "proj_sse_utf8" },
      () => synthClient.instrumentedFetch(`${server.url}/sse-utf8`),
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "data: café\n\n");

    await new Promise((r) => setTimeout(r, 30));
    await synthClient.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const events = collector.allEvents();
    const inbound = events.find(
      (e) => e.request_id === "req_sse_utf8" && e.payload.direction === "inbound",
    );
    const outbound = events.find(
      (e) => e.request_id === "req_sse_utf8" && e.payload.direction === "outbound",
    );
    assert.ok(inbound && outbound);

    for (const ev of [inbound, outbound]) {
      assert.equal(ev.payload.stream_event_count, 1);
      assert.equal(ev.payload.stream_events.length, 1);
      assert.equal(ev.payload.stream_events[0].data_preview, "café");
      assert.equal(ev.payload.stream_events[0].bytes, Buffer.byteLength("café", "utf8"));
      assert.ok(!ev.payload.stream_events[0].data_preview.includes("\uFFFD"));
    }
  } finally {
    await server.close();
    await synthClient.shutdown(500);
    await collector.close();
  }
});

test("observed SSE, observeResponseBody, and synthetic responses preserve native url, type, and redirected metadata on both response and response.clone()", async () => {
  const collector = await startMockCollector();
  const synthClient = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    producerToken: "tok_meta_01",
    projectId: "proj_meta",
    flushIntervalMs: 0,
    syntheticOptIn: {
      projectId: "proj_meta",
      syntheticOptIn: true,
      localTestTarget: true,
      allowHttpBodies: true,
    },
  });

  const server = await startHttpServer((req, res) => {
    if (req.url === "/sse-meta") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: hello\n\n");
      return;
    }
    if (req.url === "/redir-to-sse") {
      res.writeHead(302, { location: `${server.url}/sse-meta` });
      res.end();
      return;
    }
    if (req.url === "/plain-meta") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("plain-body");
      return;
    }
    res.writeHead(200);
    res.end("ok");
  });

  try {
    // 1. Direct SSE response + recursive clones.
    const sseRes = await synthClient.instrumentedFetch(`${server.url}/sse-meta`);
    const sseClone1 = sseRes.clone();
    const sseClone2 = sseClone1.clone();
    assert.equal(sseRes.url, `${server.url}/sse-meta`);
    assert.equal(sseRes.type, "basic");
    assert.equal(sseRes.redirected, false);
    assert.equal(sseClone1.url, `${server.url}/sse-meta`);
    assert.equal(sseClone1.type, "basic");
    assert.equal(sseClone1.redirected, false);
    assert.equal(sseClone2.url, `${server.url}/sse-meta`);
    assert.equal(sseClone2.type, "basic");
    assert.equal(new URL("./next", sseClone1.url).toString(), `${server.url}/next`);
    assert.equal(await sseRes.text(), "data: hello\n\n");
    assert.equal(await sseClone1.text(), "data: hello\n\n");
    assert.equal(await sseClone2.text(), "data: hello\n\n");

    // 2. Redirected SSE response + clone.
    const redirSse = await synthClient.instrumentedFetch(`${server.url}/redir-to-sse`);
    const redirClone = redirSse.clone();
    assert.equal(redirSse.url, `${server.url}/sse-meta`);
    assert.equal(redirSse.type, "basic");
    assert.equal(redirSse.redirected, true);
    assert.equal(redirClone.url, `${server.url}/sse-meta`);
    assert.equal(redirClone.type, "basic");
    assert.equal(redirClone.redirected, true);
    await redirSse.text();
    await redirClone.text();

    // 3. observeResponseBody: true + clone.
    const obsRes = await synthClient.instrumentedFetch(
      `${server.url}/plain-meta`,
      {},
      { observeResponseBody: true },
    );
    const obsClone = obsRes.clone();
    assert.equal(obsRes.url, `${server.url}/plain-meta`);
    assert.equal(obsRes.type, "basic");
    assert.equal(obsClone.url, `${server.url}/plain-meta`);
    assert.equal(obsClone.type, "basic");
    assert.equal(await obsRes.text(), "plain-body");
    assert.equal(await obsClone.text(), "plain-body");

    // 4. Synthetic non-SSE tee-captured response + clone.
    const synRes = await synthClient.withContext(
      { run_id: "run_meta_01", project_id: "proj_meta" },
      () => synthClient.instrumentedFetch(`${server.url}/plain-meta`),
    );
    const synClone = synRes.clone();
    assert.equal(synRes.url, `${server.url}/plain-meta`);
    assert.equal(synRes.type, "basic");
    assert.equal(synClone.url, `${server.url}/plain-meta`);
    assert.equal(synClone.type, "basic");
    assert.equal(await synRes.text(), "plain-body");
    assert.equal(await synClone.text(), "plain-body");

    await synthClient.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
  } finally {
    await server.close();
    await synthClient.shutdown(500);
    await collector.close();
  }
});

test("deferred HTTP stream cancellation, completion, and wrapHttpHandler finish/abort preserve exact originating context snapshot with zero ambient bleed", async () => {
  const collector = await startMockCollector();
  // Enable synthetic opt-in ONLY for unrelated context B's project_id to also prove
  // ambient project_id B cannot accidentally unlock synthetic_payload_allowed on A/unscoped!
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    producerToken: "tok_ctx_iso_01",
    flushIntervalMs: 0,
    syntheticOptIn: {
      projectId: "proj_unrelated_B",
      syntheticOptIn: true,
      localTestTarget: true,
      allowHttpBodies: true,
    },
  });

  const unrelatedCtxB = {
    run_id: "run_unrelated_B",
    request_id: "req_unrelated_B",
    project_id: "proj_unrelated_B",
    fork_id: "fork_unrelated_B",
    trace_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    span_id: "bbbbbbbbbbbbbbbb",
    tx_id: "tx_unrelated_B",
    connection_id: "conn_unrelated_B",
  };

  const openResList = [];
  const server = await startHttpServer((req, res) => {
    if (req.url === "/sse-open") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write("data: tick-1\n\n");
      openResList.push(res);
      return;
    }
    if (req.url === "/sse-complete") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write("data: done-1\n\n");
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write("data: done-2\n\n");
          res.end();
        }
      }, 25);
      return;
    }
    if (req.url === "/chunked-open-cancel") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.write("open-chunk-1\n");
      openResList.push(res);
      return;
    }
    if (req.url === "/chunked-complete") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.write("chunk-a\n");
      setTimeout(() => {
        if (!res.writableEnded) {
          res.end("chunk-b\n");
        }
      }, 25);
      return;
    }
    res.writeHead(200);
    res.end("ok");
  });

  const abortHit = deferred();
  const inboundApp = await startHttpServer(
    client.wrapHttpHandler(async (req, res) => {
      if (req.url === "/inbound-finish-in-b") {
        // Complete the response inside a nested unrelated context B.
        await new Promise((r) => setTimeout(r, 15));
        client.withContext(unrelatedCtxB, () => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("finished-in-b");
        });
        return;
      }
      if (req.url === "/inbound-abort-in-b") {
        openResList.push(res);
        client.withContext(unrelatedCtxB, () => {
          req.once("close", () => abortHit.resolve(true));
        });
        return;
      }
      res.writeHead(200);
      res.end("ok");
    }),
  );

  try {
    // 1a. Unscoped SSE instrumentedFetch cancelled inside unrelated context B.
    assert.equal(client.getContext(), null);
    const unscopedCancelRes = await client.instrumentedFetch(`${server.url}/sse-open`);
    await client.withContext(unrelatedCtxB, async () => {
      const reader = unscopedCancelRes.body.getReader();
      await reader.read();
      await reader.cancel("cancel-inside-B");
    });

    // 1b. Unscoped SSE instrumentedFetch fully consumed inside unrelated context B.
    assert.equal(client.getContext(), null);
    const unscopedDoneRes = await client.instrumentedFetch(`${server.url}/sse-complete`);
    await client.withContext(unrelatedCtxB, async () => {
      const body = await unscopedDoneRes.text();
      assert.ok(body.includes("done-2"));
    });

    // 1c. Unscoped chunked observed response fully consumed inside unrelated context B.
    assert.equal(client.getContext(), null);
    const unscopedChunkRes = await client.instrumentedFetch(
      `${server.url}/chunked-complete`,
      {},
      { observeResponseBody: true },
    );
    await client.withContext(unrelatedCtxB, async () => {
      assert.equal(await unscopedChunkRes.text(), "chunk-a\nchunk-b\n");
    });

    // 2a. Partial-context (ONLY run_id: A) SSE instrumentedFetch cancelled inside unrelated context B.
    const partialCancelRes = await client.withContext({ run_id: "run_partial_cancel_A" }, () =>
      client.instrumentedFetch(`${server.url}/sse-open`),
    );
    await client.withContext(unrelatedCtxB, async () => {
      const reader = partialCancelRes.body.getReader();
      await reader.read();
      await reader.cancel("cancel-partial-inside-B");
    });

    // 2b. Partial-context (ONLY run_id: A) SSE instrumentedFetch fully consumed inside unrelated context B.
    const partialDoneRes = await client.withContext({ run_id: "run_partial_done_A" }, () =>
      client.instrumentedFetch(`${server.url}/sse-complete`),
    );
    await client.withContext(unrelatedCtxB, async () => {
      const body = await partialDoneRes.text();
      assert.ok(body.includes("done-2"));
    });

    // 3a. wrapHttpHandler deferred response finish invoked inside nested unrelated context B.
    const inFinResp = await fetch(`${inboundApp.url}/inbound-finish-in-b`, {
      headers: {
        "x-bdev-run-id": "run_inbound_A",
        "x-bdev-request-id": "req_inbound_A",
      },
    });
    assert.equal(inFinResp.status, 200);
    assert.equal(await inFinResp.text(), "finished-in-b");

    // 3b. wrapHttpHandler deferred abort while socket listener registered inside unrelated context B.
    const inAbortCtrl = new AbortController();
    const inAbortPromise = fetch(`${inboundApp.url}/inbound-abort-in-b`, {
      headers: {
        "x-bdev-run-id": "run_inbound_abort_A",
        "x-bdev-request-id": "req_inbound_abort_A",
      },
      signal: inAbortCtrl.signal,
    }).catch(() => {});
    setTimeout(() => inAbortCtrl.abort(), 25);
    await inAbortPromise;
    await abortHit.promise;

    // 3c. Direct wrapped handler invocation while outer ambient context B is active on ALS.
    let seenInHandlerCtx = null;
    const directWrapped = client.wrapHttpHandler((_req, res) => {
      seenInHandlerCtx = client.getContext();
      res.statusCode = 200;
      res.emit("finish");
    });
    const listeners = new Map();
    const fakeReq = {
      method: "GET",
      url: "/direct-ambient-b-check",
      headers: {
        host: "127.0.0.1:4000",
        "x-bdev-run-id": "run_direct_A",
        "x-bdev-request-id": "req_direct_A",
      },
      once() {},
    };
    const fakeRes = {
      headersSent: true,
      statusCode: 200,
      getHeaders() {
        return {};
      },
      once(evName, fn) {
        listeners.set(evName, fn);
      },
      emit(evName) {
        listeners.get(evName)?.();
      },
    };
    client.withContext(unrelatedCtxB, () => {
      directWrapped(fakeReq, fakeRes);
    });
    assert.equal(seenInHandlerCtx?.run_id, "run_direct_A");
    assert.equal(seenInHandlerCtx?.fork_id, undefined, "outer ambient fork_id B must not bleed into wrapHttpHandler");
    assert.equal(seenInHandlerCtx?.project_id, undefined, "outer ambient project_id B must not bleed into wrapHttpHandler");
    assert.equal(seenInHandlerCtx?.tx_id, undefined, "outer ambient tx_id B must not bleed into wrapHttpHandler");

    await new Promise((r) => setTimeout(r, 40));
    await client.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const events = collector.allEvents();
    const assertNoBleedFromB = (ev, label) => {
      assert.ok(ev, `missing event for ${label}`);
      assert.notEqual(ev.run_id, unrelatedCtxB.run_id, `${label} leaked run_id B`);
      assert.notEqual(ev.request_id, unrelatedCtxB.request_id, `${label} leaked request_id B`);
      assert.notEqual(ev.project_id, unrelatedCtxB.project_id, `${label} leaked project_id B`);
      assert.notEqual(ev.fork_id, unrelatedCtxB.fork_id, `${label} leaked fork_id B`);
      assert.notEqual(ev.trace_id, unrelatedCtxB.trace_id, `${label} leaked trace_id B`);
      assert.notEqual(ev.parent_span_id, unrelatedCtxB.span_id, `${label} leaked parent_span_id B`);
      assert.notEqual(ev.tx_id, unrelatedCtxB.tx_id, `${label} leaked tx_id B`);
      assert.notEqual(ev.connection_id, unrelatedCtxB.connection_id, `${label} leaked connection_id B`);
      assert.equal(
        ev.payload.synthetic_payload_allowed,
        false,
        `${label} must not unlock synthetic_payload_allowed from unrelated project_id B`,
      );
    };

    const evUnscopedCancel = events.find(
      (e) => e.payload.route === "/sse-open" && e.run_id === undefined,
    );
    const evUnscopedDone = events.find(
      (e) => e.payload.route === "/sse-complete" && e.run_id === undefined,
    );
    const evUnscopedChunk = events.find((e) => e.payload.route === "/chunked-complete");
    const evPartialCancel = events.find((e) => e.run_id === "run_partial_cancel_A");
    const evPartialDone = events.find((e) => e.run_id === "run_partial_done_A");
    const evInboundFin = events.find((e) => e.run_id === "run_inbound_A");
    const evInboundAbort = events.find((e) => e.run_id === "run_inbound_abort_A");
    const evDirectAmbient = events.find((e) => e.run_id === "run_direct_A");

    // 1. Unscoped requests must remain completely unscoped.
    for (const [ev, label] of [
      [evUnscopedCancel, "unscoped SSE cancel"],
      [evUnscopedDone, "unscoped SSE complete"],
      [evUnscopedChunk, "unscoped chunked complete"],
    ]) {
      assertNoBleedFromB(ev, label);
      assert.equal(ev.run_id, undefined, `${label} must keep run_id absent`);
      assert.equal(ev.request_id, undefined, `${label} must keep request_id absent`);
      assert.equal(ev.project_id, undefined, `${label} must keep project_id absent`);
      assert.equal(ev.fork_id, undefined, `${label} must keep fork_id absent`);
      assert.equal(ev.trace_id, undefined, `${label} must keep trace_id absent`);
    }
    assert.equal(evUnscopedCancel.payload.outcome, "client_aborted");
    assert.equal(evUnscopedDone.payload.outcome, "completed");
    assert.equal(evUnscopedChunk.payload.outcome, "completed");

    // 2. Partial-context requests must keep ONLY run_id A and zero fields from B.
    for (const [ev, expectedRun, expectedOutcome, label] of [
      [evPartialCancel, "run_partial_cancel_A", "client_aborted", "partial SSE cancel"],
      [evPartialDone, "run_partial_done_A", "completed", "partial SSE complete"],
    ]) {
      assertNoBleedFromB(ev, label);
      assert.equal(ev.run_id, expectedRun);
      assert.equal(ev.payload.outcome, expectedOutcome);
      assert.equal(ev.request_id, undefined, `${label} must not inherit request_id from B`);
      assert.equal(ev.project_id, undefined, `${label} must not inherit project_id from B`);
      assert.equal(ev.fork_id, undefined, `${label} must not inherit fork_id from B`);
      assert.equal(ev.trace_id, undefined, `${label} must not inherit trace_id from B`);
    }

    // 3. wrapHttpHandler events must keep ONLY their exact inbound context.
    assertNoBleedFromB(evInboundFin, "wrapHttpHandler finish-in-B");
    assert.equal(evInboundFin.request_id, "req_inbound_A");
    assert.equal(evInboundFin.payload.outcome, "completed");

    assertNoBleedFromB(evInboundAbort, "wrapHttpHandler abort-in-B");
    assert.equal(evInboundAbort.request_id, "req_inbound_abort_A");
    assert.equal(evInboundAbort.payload.outcome, "client_aborted");
    assert.equal(evInboundAbort.payload.status_code, null);

    assertNoBleedFromB(evDirectAmbient, "wrapHttpHandler direct ambient-B");
    assert.equal(evDirectAmbient.request_id, "req_direct_A");
    assert.equal(evDirectAmbient.fork_id, undefined);
    assert.equal(evDirectAmbient.project_id, undefined);

    // 4. Synthetic non-SSE tee preview branch cancelled & completed inside unrelated context B.
    const teeClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_ctx_iso_tee_01",
      flushIntervalMs: 0,
      syntheticOptIn: {
        projectId: "proj_tee_A",
        syntheticOptIn: true,
        localTestTarget: true,
        allowHttpBodies: true,
      },
    });
    try {
      const teeDoneRes = await teeClient.withContext(
        { run_id: "run_tee_done_A", project_id: "proj_tee_A" },
        () => teeClient.instrumentedFetch(`${server.url}/chunked-complete`),
      );
      await teeClient.withContext(unrelatedCtxB, async () => {
        assert.equal(await teeDoneRes.text(), "chunk-a\nchunk-b\n");
      });

      const teeCancelRes = await teeClient.withContext(
        { run_id: "run_tee_cancel_A", project_id: "proj_tee_A" },
        () => teeClient.instrumentedFetch(`${server.url}/chunked-open-cancel`),
      );
      await teeClient.withContext(unrelatedCtxB, async () => {
        const r = teeCancelRes.body.getReader();
        await r.read();
        await r.cancel("tee-cancel-in-B");
      });

      await teeClient.flush(2000);
      for (const batch of collector.batches) {
        assertValidBatch(batch);
      }
      const allEvs = collector.allEvents();
      const evTeeDone = allEvs.find((e) => e.run_id === "run_tee_done_A");
      const evTeeCancel = allEvs.find((e) => e.run_id === "run_tee_cancel_A");
      assert.ok(evTeeDone && evTeeCancel);
      assert.equal(evTeeDone.project_id, "proj_tee_A");
      assert.equal(evTeeDone.payload.response_body_preview, "chunk-a\nchunk-b\n");
      assert.equal(evTeeDone.request_id, undefined, "tee synthetic preview must not inherit request_id B");
      assert.equal(evTeeDone.fork_id, undefined, "tee synthetic preview must not inherit fork_id B");
      assert.equal(evTeeDone.trace_id, undefined, "tee synthetic preview must not inherit trace_id B");
      assert.equal(evTeeCancel.project_id, "proj_tee_A");
      assert.equal(evTeeCancel.payload.outcome, "client_aborted");
      assert.equal(evTeeCancel.request_id, undefined);
      assert.equal(evTeeCancel.fork_id, undefined);
      assert.equal(evTeeCancel.trace_id, undefined);
    } finally {
      await teeClient.shutdown(500);
    }
  } finally {
    for (const r of openResList) {
      try {
        r.socket?.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }
    await inboundApp.close();
    await server.close();
    await client.shutdown(500);
    await collector.close();
  }
});
