import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  CANONICAL_BDEV_HEADERS,
  createDevToolsClient,
  extractContextFromHeaders,
  parseTraceparent,
} from "../src/index.mjs";
import {
  assertValidBatch,
  assertValidEnvelope,
  startHttpServer,
  startMockCollector,
} from "./helpers.mjs";

test("20 concurrent overlapping AsyncLocalStorage requests on identical route have ZERO context contamination", async () => {
  const collector = await startMockCollector();
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    flushIntervalMs: 0,
    maxBatchEvents: 200,
  });

  const downstream = await startHttpServer((req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        run_id: req.headers["x-bdev-run-id"],
        fork_id: req.headers["x-bdev-fork-id"],
        traceparent: req.headers.traceparent,
      }),
    );
  });

  const app = await startHttpServer(
    client.wrapHttpHandler(async (req, res) => {
      const idx = Number(req.headers["x-request-index"] || "0");
      // Interleave execution order aggressively across async boundaries.
      await new Promise((r) => setTimeout(r, ((20 - idx) % 7) * 5));

      const ctxBeforeDb = client.getContext();
      client.recordDbQuery({
        engine: "postgres",
        sql: `SELECT * FROM orders WHERE tenant_id = ${idx}`,
        table: "orders",
        row_count: 1,
      });

      await new Promise((r) => setTimeout(r, (idx % 5) * 4));

      client.recordRedisCommand({
        command: "GET",
        key: `orders:cache:${idx}`,
        hit: true,
      });

      const downRes = await client.instrumentedFetch(`${downstream.url}/downstream`);
      const downJson = await downRes.json();

      const ctxAfterAsync = client.getContext();
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          beforeRunId: ctxBeforeDb.run_id,
          afterRunId: ctxAfterAsync.run_id,
          forkId: ctxAfterAsync.fork_id,
          traceId: ctxAfterAsync.trace_id,
          spanId: ctxAfterAsync.span_id,
          downstream: downJson,
        }),
      );
    }),
  );

  try {
    const N = 20;
    const specs = Array.from({ length: N }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(2, "0");
      return {
        index: i,
        runId: `run_concurrent_${String(i).padStart(2, "0")}`,
        forkId: `fk_concurrent_${String(i).padStart(2, "0")}`,
        requestId: `req_concurrent_${String(i).padStart(2, "0")}`,
        traceId: `aa${hex}00000000000000000000000000${hex}`,
        upstreamSpanId: `11${hex}0000000000${hex}`,
      };
    });

    // Fire all 20 overlapping requests concurrently to the EXACT same route and port.
    const responses = await Promise.all(
      specs.map(async (spec) => {
        const res = await fetch(`${app.url}/api/v1/orders`, {
          method: "POST",
          headers: {
            "x-request-index": String(spec.index),
            "x-bdev-run-id": spec.runId,
            "x-bdev-fork-id": spec.forkId,
            "x-bdev-request-id": spec.requestId,
            traceparent: `00-${spec.traceId}-${spec.upstreamSpanId}-01`,
          },
        });
        assert.equal(res.status, 200);
        return { spec, body: await res.json() };
      }),
    );

    // Every response must reflect only its own request's context and downstream propagation.
    for (const { spec, body } of responses) {
      assert.equal(body.beforeRunId, spec.runId);
      assert.equal(body.afterRunId, spec.runId);
      assert.equal(body.forkId, spec.forkId);
      assert.equal(body.traceId, spec.traceId);
      assert.equal(body.downstream.run_id, spec.runId);
      assert.equal(body.downstream.fork_id, spec.forkId);
      assert.ok(body.downstream.traceparent.startsWith(`00-${spec.traceId}-`));
    }

    await client.flush(3000);
    assert.ok(collector.batches.length >= 1);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const events = collector.allEvents();
    // 4 events per request: inbound http.request, db.query, redis.command, outbound http.request.
    assert.equal(events.length, N * 4);

    for (const spec of specs) {
      const mine = events.filter((e) => e.run_id === spec.runId);
      assert.equal(mine.length, 4, `expected 4 events for ${spec.runId}, got ${mine.length}`);

      const inboundHttp = mine.find(
        (e) => e.kind === "http.request" && e.payload.route === "/api/v1/orders",
      );
      const outboundHttp = mine.find(
        (e) => e.kind === "http.request" && e.payload.route === "/downstream",
      );
      const dbEv = mine.find((e) => e.kind === "db.query");
      const redisEv = mine.find((e) => e.kind === "redis.command");

      assert.ok(inboundHttp && outboundHttp && dbEv && redisEv);

      for (const ev of mine) {
        assert.equal(ev.fork_id, spec.forkId);
        assert.equal(ev.request_id, spec.requestId);
        assert.equal(ev.trace_id, spec.traceId);
        assert.equal(ev.process_run_id, client.processRunId);
        assert.notEqual(ev.process_run_id, ev.run_id);
      }

      assert.equal(inboundHttp.parent_span_id, spec.upstreamSpanId);
      assert.equal(dbEv.parent_span_id, inboundHttp.span_id);
      assert.equal(redisEv.parent_span_id, inboundHttp.span_id);
      assert.equal(outboundHttp.parent_span_id, inboundHttp.span_id);
    }

    await client.shutdown(1000);
  } finally {
    await app.close();
    await downstream.close();
    await collector.close();
  }
});

test("all 15 canonical x-bdev-* headers, W3C traceparent validation, and carrier conflict preservation", async () => {
  // Invalid traceparent values are rejected cleanly.
  assert.equal(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"), null);
  assert.equal(parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01"), null);
  assert.equal(parseTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"), null);
  assert.equal(parseTraceparent("00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01"), null);

  // Extract all 15 canonical x-bdev-* headers.
  const allHeaders = {
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    tracestate: "bdev=r:val_run_id",
  };
  for (const { header, field } of CANONICAL_BDEV_HEADERS) {
    allHeaders[header] = `val_${field}`;
  }
  const extracted = extractContextFromHeaders(allHeaders);
  assert.equal(extracted.carrier_conflicts.length, 0);
  assert.equal(extracted.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
  assert.equal(extracted.parent_span_id, "00f067aa0ba902b7");
  for (const { field } of CANONICAL_BDEV_HEADERS) {
    assert.equal(extracted[field], `val_${field}`);
  }

  // Detect disagreement between x-bdev-run-id and tracestate, and between header and ambient env.
  const conflictCtx = extractContextFromHeaders(
    {
      "x-bdev-run-id": "run_header_alpha",
      tracestate: "bdev=r:run_tracestate_beta",
      "x-bdev-fork-id": "fk_header_1, fk_header_2",
      "x-bdev-project-id": "proj_hdr_1",
    },
    {
      ambientCarriers: {
        project_id: { carrier: "env:BDEV_PROJECT_ID", value: "proj_env_2" },
      },
    },
  );

  assert.equal(conflictCtx.run_id, null);
  assert.equal(conflictCtx.fork_id, null);
  assert.equal(conflictCtx.project_id, null);
  assert.equal(conflictCtx.carrier_conflicts.length, 3);

  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
    });
    client.withContext(conflictCtx, () => {
      client.recordHttpRequest({
        method: "POST",
        route: "/api/v1/webhooks/local",
        status_code: 202,
      });
    });
    await client.flush(1000);
    assert.equal(collector.batches.length, 1);
    assertValidBatch(collector.batches[0]);

    const ev = collector.allEvents()[0];
    assertValidEnvelope(ev);
    assert.equal(ev.run_id, null);
    assert.equal(ev.fork_id, null);
    assert.equal(ev.project_id, null);
    assert.equal(ev.carrier_conflicts.length, 3);

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("worker restart mints fresh producer_id, restarts producer_seq at 1, and separates process_run_id from run_id", async () => {
  const collector = await startMockCollector();
  try {
    const worker1 = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
    });

    worker1.withContext({ run_id: "run_job_batch_01" }, () => {
      worker1.recordJobExecution({
        queue: "emails",
        job_name: "SendReceipt",
        status: "started",
        attempt_number: 1,
        job_id: "job_001",
      });
      worker1.recordJobExecution({
        queue: "emails",
        job_name: "SendReceipt",
        status: "succeeded",
        attempt_number: 1,
        job_id: "job_001",
      });
    });
    await worker1.flush(1000);
    await worker1.shutdown(1000);

    // Restart worker via restartWorkerForTest().
    const worker2 = worker1.restartWorkerForTest();
    assert.notEqual(worker2.producerId, worker1.producerId);
    assert.notEqual(worker2.processRunId, worker1.processRunId);

    worker2.withContext({ run_id: "run_request_02" }, () => {
      worker2.recordHttpRequest({
        method: "GET",
        route: "/api/v1/status",
        status_code: 200,
      });
    });
    await worker2.flush(1000);
    await worker2.shutdown(1000);

    // Separate direct fresh client instance also mints fresh producer_id.
    const worker3 = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
    });
    assert.notEqual(worker3.producerId, worker1.producerId);
    assert.notEqual(worker3.producerId, worker2.producerId);
    worker3.recordHttpRequest({ method: "GET", route: "/ping", status_code: 200, run_id: "run_req_03" });
    await worker3.flush(1000);
    await worker3.shutdown(1000);

    assert.equal(collector.batches.length, 3);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const w1Events = collector.batches[0].events;
    const w2Events = collector.batches[1].events;
    const w3Events = collector.batches[2].events;

    assert.deepEqual(
      w1Events.map((e) => e.producer_seq),
      ["1", "2"],
    );
    assert.equal(w1Events[0].run_id, "run_job_batch_01");
    assert.equal(w1Events[0].process_run_id, worker1.processRunId);
    assert.notEqual(w1Events[0].process_run_id, w1Events[0].run_id);

    assert.deepEqual(
      w2Events.map((e) => e.producer_seq),
      ["1"],
    );
    assert.equal(w2Events[0].producer_id, worker2.producerId);
    assert.equal(w2Events[0].run_id, "run_request_02");
    assert.equal(w2Events[0].process_run_id, worker2.processRunId);
    assert.notEqual(w2Events[0].process_run_id, w2Events[0].run_id);

    assert.deepEqual(
      w3Events.map((e) => e.producer_seq),
      ["1"],
    );
    assert.equal(w3Events[0].producer_id, worker3.producerId);
  } finally {
    await collector.close();
  }
});

test("wrapHttpHandler preserves the HTTP server `this` receiver across off, null_sink, full, and setup-fallback paths", async () => {
  const collector = await startMockCollector();
  try {
    for (const mode of ["off", "null_sink", "full"]) {
      const client = createDevToolsClient({
        mode,
        collectorUrl: collector.url,
        flushIntervalMs: 0,
      });

      let observedThis = null;
      const server = http.createServer();
      const listener = client.wrapHttpHandler(function regularListener(_req, res) {
        observedThis = this;
        res.statusCode = 200;
        res.end("ok");
      });
      server.on("request", listener);

      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/receiver-${mode}`);
        assert.equal(res.status, 200);
        await res.text();
        assert.equal(observedThis, server, `handler receiver must equal http.Server in ${mode} mode`);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
      await client.flush(1000);
      await client.shutdown(500);
    }

    // Also verify instrumentation-setup fallback catch path preserves `this`.
    const fallbackClient = createDevToolsClient({
      mode: "null_sink",
      flushIntervalMs: 0,
    });
    let fallbackThis = null;
    const fallbackServer = http.createServer();
    fallbackServer.on(
      "request",
      fallbackClient.wrapHttpHandler(
        function fallbackListener(_req, res) {
          fallbackThis = this;
          res.statusCode = 200;
          res.end("fallback-ok");
        },
        {
          routeResolver() {
            throw new Error("simulated setup failure");
          },
        },
      ),
    );
    await new Promise((resolve) => fallbackServer.listen(0, "127.0.0.1", resolve));
    const { port: fbPort } = fallbackServer.address();
    try {
      const res = await fetch(`http://127.0.0.1:${fbPort}/fallback`);
      assert.equal(res.status, 200);
      await res.text();
      assert.equal(fallbackThis, fallbackServer, "fallback catch path must preserve http.Server receiver");
    } finally {
      await new Promise((resolve) => fallbackServer.close(resolve));
    }
    await fallbackClient.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("wrapHttpHandler preserves local client.processRunId when inbound requests carry a different x-bdev-process-run-id", async () => {
  const collector = await startMockCollector();
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    processRunId: "proc_service_B",
    flushIntervalMs: 0,
  });

  const app = await startHttpServer(
    client.wrapHttpHandler((_req, res) => {
      client.recordDbQuery({
        engine: "sqlite",
        sql: "SELECT 1",
        durability: "committed",
      });
      res.statusCode = 200;
      res.end("ok");
    }),
  );

  try {
    const res = await fetch(`${app.url}/inbound-proc`, {
      headers: {
        "x-bdev-run-id": "run_upstream_42",
        "x-bdev-process-run-id": "proc_service_A",
      },
    });
    assert.equal(res.status, 200);
    await res.text();

    await client.flush(2000);
    assert.equal(collector.batches.length, 1);
    assertValidBatch(collector.batches[0]);

    const events = collector.allEvents();
    assert.equal(events.length, 2);
    for (const ev of events) {
      assert.equal(ev.run_id, "run_upstream_42");
      assert.equal(
        ev.process_run_id,
        "proc_service_B",
        "emitting service must preserve its own local processRunId over inbound x-bdev-process-run-id",
      );
    }

    await client.shutdown(500);
  } finally {
    await app.close();
    await collector.close();
  }
});

test("outbound propagation excludes conflicted bdev claims from tracestate while preserving non-conflicted claims", async () => {
  const collector = await startMockCollector();
  const downstreamHeadersLog = [];
  const downstream = await startHttpServer((req, res) => {
    downstreamHeadersLog.push({ ...req.headers });
    res.statusCode = 200;
    res.end("ok");
  });

  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    flushIntervalMs: 0,
  });

  const app = await startHttpServer(
    client.wrapHttpHandler(async (_req, res) => {
      await client.instrumentedFetch(`${downstream.url}/next`);
      res.statusCode = 200;
      res.end("ok");
    }),
  );

  try {
    // Case 1: tracestate has both a conflicted bdev run_id and a non-conflicted fork_id + vendor key.
    const r1 = await fetch(`${app.url}/conflict-mixed`, {
      headers: {
        "x-bdev-run-id": "run_header_alpha",
        "x-bdev-fork-id": "fk_agreed_01",
        tracestate: "congo=t61rcWkgMzE,bdev=r:run_tracestate_beta;f:fk_agreed_01",
      },
    });
    assert.equal(r1.status, 200);
    await r1.text();

    // Case 2: tracestate has ONLY the conflicted bdev run_id.
    const r2 = await fetch(`${app.url}/conflict-only`, {
      headers: {
        "x-bdev-run-id": "run_header_alpha",
        tracestate: "bdev=r:run_tracestate_beta",
      },
    });
    assert.equal(r2.status, 200);
    await r2.text();

    assert.equal(downstreamHeadersLog.length, 2);

    // Downstream for case 1 must NOT receive disputed run_id in header OR tracestate.
    assert.equal(downstreamHeadersLog[0]["x-bdev-run-id"], undefined);
    assert.equal(downstreamHeadersLog[0]["x-bdev-fork-id"], "fk_agreed_01");
    assert.equal(downstreamHeadersLog[0].tracestate, "congo=t61rcWkgMzE,bdev=f:fk_agreed_01");
    const extractedDownstream1 = extractContextFromHeaders(downstreamHeadersLog[0]);
    assert.equal(extractedDownstream1.run_id, undefined);
    assert.equal(extractedDownstream1.fork_id, "fk_agreed_01");

    // Downstream for case 2 must omit tracestate entirely rather than forwarding disputed r:run_tracestate_beta.
    assert.equal(downstreamHeadersLog[1]["x-bdev-run-id"], undefined);
    assert.equal(downstreamHeadersLog[1].tracestate, undefined);
    const extractedDownstream2 = extractContextFromHeaders(downstreamHeadersLog[1]);
    assert.equal(extractedDownstream2.run_id, undefined);

    await client.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    await client.shutdown(500);
  } finally {
    await app.close();
    await downstream.close();
    await collector.close();
  }
});
