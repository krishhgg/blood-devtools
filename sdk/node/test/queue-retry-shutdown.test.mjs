import assert from "node:assert/strict";
import test from "node:test";
import { createDevToolsClient, createTransport, resolveConfig } from "../src/index.mjs";
import {
  assertValidBatch,
  getClosedLoopbackPort,
  startHttpServer,
  startMockCollector,
} from "./helpers.mjs";

function computeTotalSequenceGaps(seqs) {
  if (seqs.length === 0) {
    return 0;
  }
  const sorted = [...seqs].sort((a, b) => a - b);
  let gaps = sorted[0] - 1; // Leading gap before first delivered sequence (starts at 1).
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] > sorted[i - 1] + 1) {
      gaps += sorted[i] - sorted[i - 1] - 1;
    }
  }
  return gaps;
}

test("bounded queue (drop_newest) increments producer_seq BEFORE drop and reconciles gaps + dropped_before_batch 100%", async () => {
  let releaseFirstBatch;
  let firstBatchArrivedResolve;
  const firstBatchGate = new Promise((r) => {
    releaseFirstBatch = r;
  });
  const firstBatchArrived = new Promise((resolve) => {
    firstBatchArrivedResolve = resolve;
  });

  const collector = await startMockCollector({
    onRequest: async (_req, res, rec) => {
      if (rec.attemptIndex === 0) {
        firstBatchArrivedResolve();
        await firstBatchGate;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    },
  });

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      maxQueueEvents: 3,
      maxBatchEvents: 1,
      flushIntervalMs: 0,
      dropPolicy: "drop_newest",
    });

    // Event 1 immediately starts draining and pauses inside the mock collector.
    const offer1 = client.recordHttpRequest({ method: "GET", route: "/e/1", status_code: 200 });
    assert.equal(offer1.accepted, true);
    assert.equal(offer1.producer_seq, "1");
    await firstBatchArrived;

    // While collector is paused on event 1, queue holds at most 3 events (seqs 2, 3, 4).
    // Events 5, 6, 7 MUST consume producer_seq 5, 6, 7 BEFORE being dropped!
    const offeredResults = [offer1];
    for (let i = 2; i <= 7; i += 1) {
      offeredResults.push(
        client.recordHttpRequest({ method: "GET", route: `/e/${i}`, status_code: 200 }),
      );
    }

    assert.deepEqual(
      offeredResults.map((r) => r.producer_seq),
      ["1", "2", "3", "4", "5", "6", "7"],
      "producer_seq must increment strictly before queue drop decision",
    );
    assert.deepEqual(
      offeredResults.map((r) => r.accepted),
      [true, true, true, true, false, false, false],
    );
    assert.equal(client.stats().droppedQueueFull, 3);

    // Unpause collector and let queued events 2, 3, 4 drain.
    releaseFirstBatch();
    await client.flush(2000);

    // Offer event 8 so pending dropped_before_batch ("3") rides on the next batch.
    const offer8 = client.recordHttpRequest({ method: "GET", route: "/e/8", status_code: 200 });
    assert.equal(offer8.accepted, true);
    assert.equal(offer8.producer_seq, "8");
    await client.flush(2000);

    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const deliveredSeqs = collector.allEvents().map((e) => Number(e.producer_seq));
    assert.deepEqual(deliveredSeqs, [1, 2, 3, 4, 8]);

    const sumDroppedBefore = collector.batches.reduce(
      (acc, b) => acc + Number(b.dropped_before_batch || "0"),
      0,
    );
    const visibleGaps = computeTotalSequenceGaps(deliveredSeqs);

    assert.equal(sumDroppedBefore, 3);
    assert.equal(visibleGaps, 3);
    assert.equal(
      deliveredSeqs.length + sumDroppedBefore,
      8,
      "delivered + dropped_before_batch must reconcile 100% with offered events",
    );

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("bounded queue (drop_oldest) reconciles leading sequence gaps and dropped_before_batch 100%", async () => {
  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      maxQueueEvents: 3,
      maxBatchEvents: 10,
      flushIntervalMs: 0,
      dropPolicy: "drop_oldest",
    });

    // Offer 6 events before flushing with queue cap 3: seqs 1, 2, 3 evicted; 4, 5, 6 survive.
    for (let i = 1; i <= 6; i += 1) {
      const r = client.recordHttpRequest({ method: "GET", route: `/ring/${i}`, status_code: 200 });
      assert.equal(r.producer_seq, String(i));
    }

    await client.flush(2000);
    assert.equal(collector.batches.length, 1);
    assertValidBatch(collector.batches[0]);

    const batch = collector.batches[0];
    const deliveredSeqs = batch.events.map((e) => Number(e.producer_seq));
    assert.deepEqual(deliveredSeqs, [4, 5, 6]);
    assert.equal(batch.dropped_before_batch, "3");
    assert.equal(computeTotalSequenceGaps(deliveredSeqs), 3);
    assert.equal(deliveredSeqs.length + Number(batch.dropped_before_batch), 6);

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("503 Retry-After retries preserve IDENTICAL batch_id, producer_id, dropped_before_batch, and events across all 3 attempts", async () => {
  let attemptCount = 0;
  const collector = await startMockCollector({
    onRequest: async (_req, res) => {
      attemptCount += 1;
      if (attemptCount <= 2) {
        res.statusCode = 503;
        res.setHeader("Retry-After", "0");
        res.end(JSON.stringify({ error: "busy" }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    },
  });

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      maxQueueEvents: 2,
      maxBatchEvents: 5,
      flushIntervalMs: 0,
      dropPolicy: "drop_oldest",
      maxRetries: 3,
      retryBaseDelayMs: 5,
    });

    // Offer 4 events into cap-2 drop_oldest queue so dropped_before_batch is non-zero ("2").
    for (let i = 1; i <= 4; i += 1) {
      client.recordHttpRequest({ method: "POST", route: `/retry/${i}`, status_code: 201 });
    }

    const flushRes = await client.flush(3000);
    assert.equal(flushRes.ok, true);
    assert.equal(collector.requests.length, 3, "expected 2 failed 503 attempts + 1 successful 200");

    const [a1, a2, a3] = collector.requests;
    for (const rec of [a1, a2, a3]) {
      assertValidBatch(rec.batch);
    }

    assert.equal(a1.batch.dropped_before_batch, "2");
    assert.equal(a2.batch.batch_id, a1.batch.batch_id);
    assert.equal(a3.batch.batch_id, a1.batch.batch_id);
    assert.equal(a2.batch.producer_id, a1.batch.producer_id);
    assert.equal(a3.batch.producer_id, a1.batch.producer_id);
    assert.equal(a2.batch.dropped_before_batch, a1.batch.dropped_before_batch);
    assert.equal(a3.batch.dropped_before_batch, a1.batch.dropped_before_batch);
    assert.deepEqual(a2.batch.events, a1.batch.events);
    assert.deepEqual(a3.batch.events, a1.batch.events);
    assert.equal(a2.text, a1.text);
    assert.equal(a3.text, a1.text);

    const st = client.stats();
    assert.equal(st.batchesRetried, 2);
    assert.equal(st.batchesSent, 1);
    assert.equal(st.eventsSent, 2);

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("shutdown flushes buffered events on healthy collector and exits within timeout when collector hangs or refuses", async () => {
  // 1. Healthy collector: shutdown flushes buffered events cleanly.
  const healthy = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: healthy.url,
      flushIntervalMs: 60_000,
      maxBatchEvents: 50,
    });
    for (let i = 0; i < 5; i += 1) {
      client.recordHttpRequest({ method: "GET", route: `/shutdown/${i}`, status_code: 200 });
    }
    assert.equal(healthy.batches.length, 0, "events should still be buffered before shutdown");

    const res = await client.shutdown(2000);
    assert.equal(res.ok, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.droppedShutdown, 0);
    assert.equal(healthy.allEvents().length, 5);
    for (const batch of healthy.batches) {
      assertValidBatch(batch);
    }

    // Idempotent second shutdown call.
    const res2 = await client.shutdown(2000);
    assert.deepEqual(res2, res);
  } finally {
    await healthy.close();
  }

  // 2. Hung collector: shutdown finishes bounded within timeout without throwing.
  const hung = await startHttpServer((_req, _res) => {
    // Intentionally never respond.
  });
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: hung.url,
      flushIntervalMs: 0,
      requestTimeoutMs: 10_000,
      maxRetries: 2,
    });
    client.recordHttpRequest({ method: "GET", route: "/hung", status_code: 200 });

    const start = Date.now();
    const res = await client.shutdown(200);
    const elapsed = Date.now() - start;

    assert.equal(res.timedOut, true);
    assert.ok(elapsed < 1000, `shutdown on hung collector must finish within bounded timeout (took ${elapsed}ms)`);
  } finally {
    await hung.close();
  }

  // 3. Refused collector (closed port): shutdown finishes cleanly without throwing.
  const closedPort = await getClosedLoopbackPort();
  const refusedClient = createDevToolsClient({
    mode: "full",
    collectorUrl: `http://127.0.0.1:${closedPort}`,
    flushIntervalMs: 0,
    maxRetries: 1,
    retryBaseDelayMs: 10,
  });
  refusedClient.recordHttpRequest({ method: "GET", route: "/refused", status_code: 200 });
  const start = Date.now();
  const refusedRes = await refusedClient.shutdown(1000);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1000, `shutdown on refused port took ${elapsed}ms`);
  assert.equal(typeof refusedRes.droppedShutdown, "number");
  assert.ok(refusedClient.stats().transportErrors >= 1);
});

test("fail-open: user HTTP handler returns 200 OK immediately when collector port is closed or hung", async () => {
  const uncaughtErrors = [];
  const unhandledRejections = [];
  const onUncaught = (err) => uncaughtErrors.push(err);
  const onUnhandled = (err) => unhandledRejections.push(err);
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUnhandled);

  const closedPort = await getClosedLoopbackPort();
  const hungCollector = await startHttpServer((_req, _res) => {
    // Intentionally stall forever.
  });

  const closedClient = createDevToolsClient({
    mode: "full",
    collectorUrl: `http://127.0.0.1:${closedPort}`,
    maxBatchEvents: 1,
    flushIntervalMs: 0,
    maxRetries: 0,
    requestTimeoutMs: 500,
  });
  const hungClient = createDevToolsClient({
    mode: "full",
    collectorUrl: hungCollector.url,
    maxBatchEvents: 1,
    flushIntervalMs: 0,
    maxRetries: 0,
    requestTimeoutMs: 500,
  });

  const appClosed = await startHttpServer(
    closedClient.wrapHttpHandler((_req, res) => {
      res.statusCode = 200;
      res.end("ok-closed");
    }),
  );
  const appHung = await startHttpServer(
    hungClient.wrapHttpHandler((_req, res) => {
      res.statusCode = 200;
      res.end("ok-hung");
    }),
  );

  try {
    // Closed collector port.
    const t0 = Date.now();
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${appClosed.url}/health`);
      assert.equal(r.status, 200);
      assert.equal(await r.text(), "ok-closed");
    }
    const closedElapsed = Date.now() - t0;
    assert.ok(closedElapsed < 1000, `handlers must not stall on closed collector (took ${closedElapsed}ms)`);

    // Hung collector port.
    const t1 = Date.now();
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${appHung.url}/health`);
      assert.equal(r.status, 200);
      assert.equal(await r.text(), "ok-hung");
    }
    const hungElapsed = Date.now() - t1;
    assert.ok(hungElapsed < 1000, `handlers must not stall on hung collector (took ${hungElapsed}ms)`);

    await closedClient.shutdown(200);
    await hungClient.shutdown(200);

    assert.equal(uncaughtErrors.length, 0);
    assert.equal(unhandledRejections.length, 0);
  } finally {
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUnhandled);
    await appClosed.close();
    await appHung.close();
    await hungCollector.close();
  }
});

test("non-retryable 400 stops immediately and exhausted 503 carries dropped count onto next accepted batch", async () => {
  let mode = "reject400";
  const collector = await startMockCollector({
    onRequest: async (_req, res) => {
      if (mode === "reject400") {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "bad_request" }));
        return;
      }
      if (mode === "always503") {
        res.statusCode = 503;
        res.setHeader("Retry-After", "0");
        res.end(JSON.stringify({ error: "saturated" }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    },
  });

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      maxBatchEvents: 10,
      flushIntervalMs: 0,
      maxRetries: 2,
      retryBaseDelayMs: 1,
    });

    // 400 must not retry.
    client.recordHttpRequest({ method: "GET", route: "/bad", status_code: 200 });
    await client.flush(1000);
    assert.equal(collector.requests.length, 1);
    assert.equal(client.stats().batchesRejected, 1);
    assert.equal(client.stats().batchesRetried, 0);

    // Exhausted 503 (3 attempts total: 1 initial + 2 retries) drops 2 events and carries them forward.
    mode = "always503";
    client.recordHttpRequest({ method: "GET", route: "/drop-a", status_code: 200 });
    client.recordHttpRequest({ method: "GET", route: "/drop-b", status_code: 200 });
    await client.flush(1000);
    assert.equal(collector.requests.length, 4);
    assert.equal(client.stats().batchesFailed, 1);

    // Next batch succeeds and reports dropped_before_batch: "2" for the undelivered 503 batch.
    mode = "ok";
    client.recordHttpRequest({ method: "GET", route: "/recovered", status_code: 200 });
    await client.flush(1000);
    assert.equal(collector.requests.length, 5);
    const recoveredBatch = collector.requests[4].batch;
    assertValidBatch(recoveredBatch);
    assert.equal(recoveredBatch.dropped_before_batch, "2");
    assert.equal(recoveredBatch.events[0].producer_seq, "4");

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("maxQueueBytes bound and oversized event rejection increment producer_seq before drop", async () => {
  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      maxQueueEvents: 10,
      maxQueueBytes: 900,
      maxBatchBytes: 900,
      maxBatchEvents: 10,
      flushIntervalMs: 0,
      dropPolicy: "drop_newest",
    });

    const r1 = client.recordHttpRequest({ method: "GET", route: "/s1", status_code: 200 });
    // Second event pushes queueBytes past 900 bytes and drops with seq "2".
    const r2 = client.recordHttpRequest({
      method: "GET",
      route: `/s2${"/item".repeat(90)}`,
      status_code: 200,
    });
    assert.equal(r1.accepted, true);
    assert.equal(r1.producer_seq, "1");
    assert.equal(r2.accepted, false);
    assert.equal(r2.producer_seq, "2");

    await client.flush(1000);

    // Third event fits after queue drains and reports dropped_before_batch: "1".
    const r3 = client.recordHttpRequest({ method: "GET", route: "/s3", status_code: 200 });
    assert.equal(r3.accepted, true);
    assert.equal(r3.producer_seq, "3");
    await client.flush(1000);

    assert.equal(collector.batches.length, 2);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    assert.equal(collector.batches[0].dropped_before_batch, "0");
    assert.equal(collector.batches[1].dropped_before_batch, "1");
    assert.deepEqual(
      collector.allEvents().map((e) => e.producer_seq),
      ["1", "3"],
    );

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("ambiguous commit-then-reset followed by 503 retry does NOT falsely inflate dropped_before_batch", async () => {
  const storedEvents = [];
  let attempt = 0;

  const collector = await startMockCollector({
    onRequest: async (req, res, rec) => {
      attempt += 1;
      if (attempt === 1) {
        // Collector commits batch 1, then TCP connection resets before response ack (ambiguous!).
        storedEvents.push(...rec.batch.events);
        req.socket.destroy();
        return;
      }
      if (attempt === 2) {
        // Retry of batch 1 hits 503 and exhausts maxRetries: 1.
        res.statusCode = 503;
        res.setHeader("Retry-After", "0");
        res.end(JSON.stringify({ error: "busy" }));
        return;
      }
      // Subsequent batch 2 succeeds.
      storedEvents.push(...rec.batch.events);
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    },
  });

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      maxBatchEvents: 1,
      flushIntervalMs: 0,
      maxRetries: 1,
      retryBaseDelayMs: 5,
    });

    client.recordHttpRequest({ method: "GET", route: "/ambiguous-1", status_code: 200 });
    await client.flush(2000);

    client.recordHttpRequest({ method: "GET", route: "/after-ambiguous-2", status_code: 200 });
    await client.flush(2000);

    assert.equal(collector.requests.length, 3);
    const batch2 = collector.requests[2].batch;
    assertValidBatch(batch2);
    assert.deepEqual(
      storedEvents.map((e) => e.producer_seq),
      ["1", "2"],
    );
    assert.equal(
      batch2.dropped_before_batch,
      "0",
      "ambiguity from attempt 1 must prevent falsely reporting delivered seq 1 as dropped",
    );

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("actual serialized batch wrapper size enforces maxBatchBytes even with a 128-character producerId", async () => {
  const collector = await startMockCollector();
  try {
    const longProducerId = "p".repeat(128);
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerId: longProducerId,
      maxBatchBytes: 1000,
      maxQueueBytes: 4000,
      maxBatchEvents: 10,
      flushIntervalMs: 0,
      gzip: false,
    });

    // Oversized event with 128-char producerId + long static route that previously exceeded 1000 bytes.
    const bigRes = client.recordHttpRequest({
      method: "GET",
      route: "/items".repeat(20),
      status_code: 200,
    });
    assert.equal(bigRes.producer_seq, "1");
    assert.equal(bigRes.accepted, false);
    assert.equal(bigRes.droppedReason, "oversized");

    // Two small events that each fit individually, verifying serialized wire body NEVER exceeds maxBatchBytes.
    const small1 = client.recordHttpRequest({ method: "GET", route: "/ok1", status_code: 200 });
    const small2 = client.recordHttpRequest({ method: "GET", route: "/ok2", status_code: 200 });
    assert.equal(small1.accepted, true);
    assert.equal(small1.producer_seq, "2");
    assert.equal(small2.accepted, true);
    assert.equal(small2.producer_seq, "3");

    await client.flush(2000);
    assert.ok(collector.requests.length >= 1);

    for (const rec of collector.requests) {
      assertValidBatch(rec.batch);
      assert.ok(
        rec.rawByteLength <= 1000,
        `serialized batch body (${rec.rawByteLength} bytes) exceeded maxBatchBytes (1000)`,
      );
    }

    assert.equal(collector.requests[0].batch.dropped_before_batch, "1");
    assert.deepEqual(
      collector.allEvents().map((e) => e.producer_seq),
      ["2", "3"],
    );

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("drop_oldest uses O(1) head-indexed queue under 100,000-event saturation and reconciles drops cleanly", async () => {
  let firstBatchResolve;
  const firstBatchArrived = new Promise((resolve) => {
    firstBatchResolve = resolve;
  });

  const collector = await startMockCollector({
    onRequest: async (_req, res, rec) => {
      if (rec.attemptIndex === 0) {
        firstBatchResolve(rec.batch);
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    },
  });

  try {
    const config = resolveConfig({
      mode: "full",
      collectorUrl: collector.url,
      maxQueueEvents: 100_000,
      maxQueueBytes: 128 * 1024 * 1024,
      maxBatchEvents: 1000,
      flushIntervalMs: 0,
      dropPolicy: "drop_oldest",
    });
    const transport = createTransport({ config, producerId: "prod_ring_perf_01" });

    const makeEnvelope = (n) => ({
      contract_id: "bdev.run-trace-linkage/1.0.0-rc1",
      schema_version: "1.0.0-rc1",
      event_id: `evt_perf_${n}`,
      producer_id: "prod_ring_perf_01",
      producer_seq: "0",
      kind: "http.request",
      evidence_source: "instrumented_span",
      completeness: "complete",
      time_unix_ns: "1735200000000000000",
      payload: {
        method: "GET",
        route: "/p",
        status_code: 200,
        body_omitted: true,
      },
    });

    // Pre-fill 100,000 events synchronously before any microtask drain runs.
    for (let i = 1; i <= 100_000; i += 1) {
      transport.offer(makeEnvelope(i));
    }
    assert.equal(transport.stats().queueLength, 100_000);
    assert.equal(transport.stats().droppedQueueFull, 0);

    // Measure 10,000 saturated drop_oldest offers (must stay O(1) amortized, < 250 ms).
    const t0 = performance.now();
    for (let i = 100_001; i <= 110_000; i += 1) {
      transport.offer(makeEnvelope(i));
    }
    const saturatedMs = performance.now() - t0;

    assert.ok(
      saturatedMs < 250,
      `10,000 saturated drop_oldest offers on 100,000-event queue must be O(1) (took ${saturatedMs.toFixed(1)}ms)`,
    );
    const st = transport.stats();
    assert.equal(st.offered, 110_000);
    assert.equal(st.droppedQueueFull, 10_000);
    assert.equal(st.queueLength, 100_000);
    assert.equal(st.nextProducerSeq, "110001");

    // Verify first drained batch accurately reports dropped_before_batch: "10000" starting at seq "10001".
    const firstBatch = await firstBatchArrived;
    assertValidBatch(firstBatch);
    assert.equal(firstBatch.dropped_before_batch, "10000");
    assert.equal(firstBatch.events.length, 1000);
    assert.equal(firstBatch.events[0].producer_seq, "10001");
    assert.equal(firstBatch.events[999].producer_seq, "11000");

    await transport.shutdown(200);
  } finally {
    await collector.close();
  }
});

test("drop_oldest coalesces pending background drain microtasks under 10,000-event saturation", async () => {
  const collector = await startMockCollector();
  const origQueueMicrotask = globalThis.queueMicrotask;
  let scheduledMicrotasks = 0;

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      maxQueueEvents: 1,
      maxBatchEvents: 1,
      flushIntervalMs: 0,
      dropPolicy: "drop_oldest",
    });

    globalThis.queueMicrotask = (fn) => {
      scheduledMicrotasks += 1;
      return origQueueMicrotask(fn);
    };

    try {
      for (let i = 1; i <= 10_000; i += 1) {
        client.recordHttpRequest({ method: "GET", route: "/burst", status_code: 200 });
      }
    } finally {
      globalThis.queueMicrotask = origQueueMicrotask;
    }

    assert.equal(
      scheduledMicrotasks,
      1,
      `10,000 synchronous saturated offers must schedule exactly 1 coalesced drain microtask (got ${scheduledMicrotasks})`,
    );

    await client.flush(2000);
    assert.equal(collector.batches.length, 1);
    const batch = collector.batches[0];
    assertValidBatch(batch);
    assert.equal(batch.dropped_before_batch, "9999");
    assert.equal(batch.events.length, 1);
    assert.equal(batch.events[0].producer_seq, "10000");

    await client.shutdown(500);
  } finally {
    globalThis.queueMicrotask = origQueueMicrotask;
    await collector.close();
  }
});

test("transport parses collector 2xx batch receipts and separates accepted, duplicate, and rejected event counters", async () => {
  const responses = [
    // Batch 1 (3 events): full accept
    { body: JSON.stringify({ ok: true, accepted: 3, duplicates: 0, rejected: 0 }) },
    // Batch 2 (3 events): accepted + duplicates
    { body: JSON.stringify({ ok: true, accepted: 1, duplicates: 2, rejected: 0 }) },
    // Batch 3 (5 events): partial rejection
    { body: JSON.stringify({ ok: true, accepted: 2, duplicates: 1, rejected: 2 }) },
    // Batch 4 (2 events): all members rejected in 2xx using snake_case counts
    { body: JSON.stringify({ ok: true, accepted_count: 0, duplicate_count: 0, rejected_count: 2 }) },
    // Batch 5 (2 events): empty 200 fallback
    { body: "" },
    // Batch 6 (1 event): oversized > 64 KiB 200 body bounded fallback
    { body: " ".repeat(70 * 1024) },
  ];
  let idx = 0;

  const collector = await startMockCollector({
    onRequest: (_req, res) => {
      const next = responses[idx] ?? { body: JSON.stringify({ ok: true }) };
      idx += 1;
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(next.body);
    },
  });

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      maxBatchEvents: 10,
      flushIntervalMs: 0,
      gzip: false,
    });

    const sendBatch = async (count, prefix) => {
      for (let i = 0; i < count; i += 1) {
        client.recordHttpRequest({ method: "GET", route: `/${prefix}/${i}`, status_code: 200 });
      }
      await client.flush(2000);
    };

    // Batch 1: 3 accepted
    await sendBatch(3, "b1");
    let st = client.stats();
    assert.equal(st.acceptedEvents, 3);
    assert.equal(st.duplicateEvents, 0);
    assert.equal(st.rejectedEvents, 0);
    assert.equal(st.eventsSent, 3);
    assert.equal(st.batchesSent, 1);
    assert.equal(st.batchesPartiallyRejected, 0);
    assert.equal(st.batchesRejected, 0);

    // Batch 2: 1 accepted, 2 duplicates
    await sendBatch(3, "b2");
    st = client.stats();
    assert.equal(st.acceptedEvents, 4);
    assert.equal(st.duplicateEvents, 2);
    assert.equal(st.rejectedEvents, 0);
    assert.equal(st.eventsSent, 6);
    assert.equal(st.batchesSent, 2);

    // Batch 3: 2 accepted, 1 duplicate, 2 rejected (partial rejection)
    await sendBatch(5, "b3");
    st = client.stats();
    assert.equal(st.acceptedEvents, 6);
    assert.equal(st.duplicateEvents, 3);
    assert.equal(st.rejectedEvents, 2);
    assert.equal(st.eventsSent, 9); // rejected events NOT counted as delivered
    assert.equal(st.droppedTransport, 2);
    assert.equal(st.batchesSent, 3);
    assert.equal(st.batchesPartiallyRejected, 1);
    assert.equal(st.batchesRejected, 0);

    // Batch 4: 0 accepted, 0 duplicates, 2 rejected (all rejected in 2xx)
    await sendBatch(2, "b4");
    st = client.stats();
    assert.equal(st.acceptedEvents, 6);
    assert.equal(st.duplicateEvents, 3);
    assert.equal(st.rejectedEvents, 4);
    assert.equal(st.eventsSent, 9);
    assert.equal(st.droppedTransport, 4);
    assert.equal(st.batchesSent, 3);
    assert.equal(st.batchesPartiallyRejected, 1);
    assert.equal(st.batchesRejected, 1);

    // Batch 5: empty 200 body falls back safely to full accept (2 events)
    await sendBatch(2, "b5");
    st = client.stats();
    assert.equal(st.acceptedEvents, 8);
    assert.equal(st.eventsSent, 11);
    assert.equal(st.batchesSent, 4);

    // Batch 6: oversized > 64 KiB 200 body stays bounded and falls back safely (1 event)
    await sendBatch(1, "b6");
    st = client.stats();
    assert.equal(st.acceptedEvents, 9);
    assert.equal(st.duplicateEvents, 3);
    assert.equal(st.rejectedEvents, 4);
    assert.equal(st.eventsSent, 12);
    assert.equal(st.batchesSent, 5);

    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});
