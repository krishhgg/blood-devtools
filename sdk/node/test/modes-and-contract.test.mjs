import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { promisify } from "node:util";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import {
  CONTRACT_ID,
  SCHEMA_VERSION,
  createDevToolsClient,
  resolveConfig,
  validateCollectorUrl,
} from "../src/index.mjs";
import {
  REPO_ROOT,
  assertValidBatch,
  assertValidEnvelope,
  startHttpServer,
  startMockCollector,
} from "./helpers.mjs";

const execFileAsync = promisify(execFile);

test("off mode creates zero active handles, performs zero network I/O, and passes through handlers", async () => {
  const collector = await startMockCollector();
  try {
    const handlesBefore = process._getActiveHandles().length;
    const client = createDevToolsClient({
      mode: "off",
      collectorUrl: collector.url,
      producerToken: "tok_off_mode_secret",
      flushIntervalMs: 10,
    });

    assert.equal(client.mode, "off");
    assert.equal(client.getContext(), null);

    const rawHandler = (req, res) => {
      res.statusCode = 200;
      res.end("ok");
    };
    const wrapped = client.wrapHttpHandler(rawHandler);
    assert.equal(wrapped, rawHandler, "off mode wrapHttpHandler must return handler unchanged");

    assert.equal(
      client.recordHttpRequest({ method: "GET", route: "/health", status_code: 200 }),
      null,
    );
    assert.equal(client.recordDbQuery({ engine: "postgres", sql: "SELECT 1" }), null);
    assert.equal(client.recordRedisCommand({ command: "GET", key: "user:42" }), null);

    let capturedHeaders = null;
    await client.instrumentedFetch(
      "http://127.0.0.1:4312/ping",
      { headers: { accept: "application/json" } },
      {
        fetchImpl: async (_input, init) => {
          capturedHeaders = init?.headers;
          return new Response("pong", { status: 200 });
        },
      },
    );
    assert.deepEqual(capturedHeaders, { accept: "application/json" });

    const flushRes = await client.flush();
    assert.equal(flushRes.ok, true);
    const shutdownRes = await client.shutdown();
    assert.equal(shutdownRes.ok, true);

    const handlesAfter = process._getActiveHandles().length;
    assert.equal(handlesAfter, handlesBefore, "off mode must not allocate active handles");
    assert.equal(collector.requests.length, 0);
    assert.equal(client.stats().offered, 0);
    assert.equal(client.stats().batchesBuilt, 0);
  } finally {
    await collector.close();
  }
});

test("invalid BDEV_MODE env var fails open to off mode without throwing", () => {
  const cfg = resolveConfig({}, { BDEV_MODE: "not_a_real_mode" });
  assert.equal(cfg.mode, "off");
  assert.ok(cfg.warnings.includes("invalid_bdev_mode_fallback_off"));

  const defaultCfg = resolveConfig({}, {});
  assert.equal(defaultCfg.mode, "off");
});

test("null_sink mode runs full pipeline (context, redaction, sequencing, serialization, gzip) with zero network bytes", async () => {
  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "null_sink",
      collectorUrl: collector.url,
      producerToken: "tok_null_sink_unused",
      flushIntervalMs: 0,
      maxBatchEvents: 2,
      gzip: "always",
    });

    client.withContext(
      {
        run_id: "run_null_sink_01",
        project_id: "proj_null_01",
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        span_id: "00f067aa0ba902b7",
      },
      () => {
        const r1 = client.recordHttpRequest({
          method: "POST",
          route: "/api/v1/orders?token=secret123",
          status_code: 201,
          headers: { Authorization: "Bearer supersecret" },
        });
        assert.equal(r1.accepted, true);
        assert.equal(r1.producer_seq, "1");

        const r2 = client.recordDbQuery({
          engine: "postgres",
          sql: "SELECT * FROM orders WHERE id = 42 AND email = 'alice@example.com'",
          table: "orders",
          row_count: 1,
        });
        assert.equal(r2.accepted, true);
        assert.equal(r2.producer_seq, "2");
      },
    );

    const flushRes = await client.flush(1000);
    assert.equal(flushRes.ok, true);

    const st = client.stats();
    assert.equal(st.mode, "null_sink");
    assert.equal(st.offered, 2);
    assert.equal(st.enqueued, 2);
    assert.equal(st.batchesBuilt, 1);
    assert.equal(st.batchesDiscardedNullSink, 1);
    assert.equal(st.eventsDiscardedNullSink, 2);
    assert.equal(st.batchesSent, 0);
    assert.equal(st.eventsSent, 0);
    assert.ok(st.serializedBytes > 0, "null_sink must serialize batch JSON");
    assert.ok(st.compressedBytes > 0, "null_sink must run gzip compression when configured");
    assert.equal(collector.requests.length, 0, "null_sink must send zero HTTP requests");

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("full mode delivers gzip and plain JSON IngestBatch with bearer auth and validates 100% of event kinds against Draft 2020-12 schema", async () => {
  const collector = await startMockCollector();
  const producerToken = "bdev_prod_token_test_0123456789";

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken,
      projectId: "proj_conformance_01",
      serviceId: "svc_api_01",
      flushIntervalMs: 0,
      maxBatchEvents: 50,
      gzip: true,
      gzipThresholdBytes: 128,
    });

    // Ensure token is never exposed via config snapshot or stats.
    assert.equal(client.config.hasProducerToken, true);
    assert.ok(!JSON.stringify(client.config).includes(producerToken));
    assert.ok(!JSON.stringify(client.stats()).includes(producerToken));

    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const rootSpanId = "00f067aa0ba902b7";

    client.withContext(
      {
        trace_id: traceId,
        span_id: rootSpanId,
        trace_flags: "01",
        tracestate: "bdev=r:run_conform_01",
        run_id: "run_conform_01",
        action_id: "act_conform_01",
        request_id: "req_conform_01",
      },
      () => {
        // 1. http.request (also pass forbidden read-time fields + durability to verify stripping)
        client.recordHttpRequest({
          method: "POST",
          route: "/api/v1/orders?debug=secret",
          status_code: 201,
          target_host: "api-prev-01.bdev.localhost:4312",
          headers: { Authorization: "Bearer tok_1", Cookie: "sid=abc", "Content-Type": "application/json" },
          attribution: "direct",
          link_state: "root",
          ingest_seq: "99",
          durability: "committed",
        });

        // 2. db.query (postgres)
        client.recordDbQuery({
          engine: "postgres",
          sql: "INSERT INTO orders (user_id, note) VALUES (42, 'secret note') RETURNING id",
          table: "orders",
          row_count: 1,
          durability: "committed",
          connection_id: "conn_pg_01",
          tx_id: "tx_pg_01",
          statement_id: "stmt_01",
        });

        // 3. db.change (sqlite)
        client.recordDbChange({
          engine: "sqlite",
          table: "orders",
          operation: "update",
          primaryKey: "orders:42",
          changed_columns: ["status", "updated_at"],
          row_count: 1,
          durability: "committed",
        });

        // 4. redis.command
        client.recordRedisCommand({
          command: "set",
          key: "session:supersecrettoken123456",
          db_index: 0,
          hit: false,
          pipeline_length: 1,
        });

        // 5. job.execution with multi-origin links
        client.recordJobExecution({
          queue: "billing-digest",
          job_name: "GenerateInvoiceDigest",
          status: "succeeded",
          attempt_number: 2,
          max_attempts: 5,
          job_id: "job_77",
          attempt_id: "att_77_2",
          links: [
            {
              kind: "job_origin",
              trace_id: traceId,
              span_id: rootSpanId,
              run_id: "run_conform_01",
              request_id: "req_conform_01",
              label: "origin_1",
            },
          ],
        });

        // 6. ai.call (attempt passing raw prompt/output, which must be omitted)
        client.recordAiCall({
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          price_source: "provider_reported",
          input_tokens: 120,
          output_tokens: 45,
          cached_tokens: 10,
          cost_nano_usd: 1500000n,
          model_call_id: "mc_01",
          prompt: "NEVER_EMIT_THIS_PROMPT",
          output: "NEVER_EMIT_THIS_OUTPUT",
        });

        // 7. error.exception from Error with Postgres DETAIL and local path
        const err = new Error(
          "duplicate key value violates unique constraint\nDETAIL: Key (email)=(alice@secret.test) already exists.",
        );
        err.stack = "Error: boom\n    at createOrder (/Users/alice/work/app/orders.mjs:42:11)";
        client.recordError({ error: err, handled: true });

        // 8. check.invariant (valid row_unchanged passed + guard on incomplete row_unchanged)
        const digest =
          "sha256:6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b";
        client.recordCheckInvariant({
          check_name: "unchanged_ledger_row",
          check_kind: "row_unchanged",
          target_key: "ledger_accounts:acct_001",
          outcome: "passed",
          before_observed: true,
          after_observed: true,
          before_digest: digest,
          after_digest: digest,
          reason: "before and after keyed reads matched",
        });
        client.recordCheckInvariant({
          check_name: "missing_after_read_guard",
          check_kind: "row_unchanged",
          target_key: "ledger_accounts:acct_002",
          outcome: "passed",
          before_observed: true,
          after_observed: false,
        });

        // 9. db.snapshot_diff via emitEvent
        client.emitEvent({
          kind: "db.snapshot_diff",
          evidence_source: "snapshot_diff",
          durability: "committed",
          payload: {
            engine: "postgres",
            before_ref: "cp_before_01",
            after_ref: "cp_after_01",
            table: "orders",
            rows_added: 1,
            rows_updated: 0,
            rows_deleted: 0,
            values_omitted: true,
          },
        });

        // 10. profiler.span via emitEvent
        client.emitEvent({
          kind: "profiler.span",
          evidence_source: "profiler",
          payload: {
            name: "renderOrderSummary",
            category: "app",
            self_time_ns: "1250000",
            alloc_bytes: "4096",
          },
        });

        // 11. replay.execution via emitEvent (fresh run_id/trace_id distinct from replay_of_*)
        client.emitEvent({
          kind: "replay.execution",
          evidence_source: "replay_engine",
          replay_id: "rep_01",
          run_id: "run_replay_fresh_02",
          trace_id: "deadbeefcafebabe0123456789abcdef",
          replay_of_run_id: "run_conform_01",
          replay_of_trace_id: traceId,
          payload: {
            replay_mode: "synthetic_session",
            status: "succeeded",
            auth_token_class: "single_use_replay_token",
            synthetic_session_used: true,
            target_route: "/api/v1/orders",
            http_status_code: 201,
          },
        });
      },
    );

    const flushRes = await client.flush(2000);
    assert.equal(flushRes.ok, true);
    assert.equal(collector.requests.length, 1);

    const reqRec = collector.requests[0];
    assert.equal(reqRec.method, "POST");
    assert.equal(reqRec.url, "/v1/bdev/events");
    assert.equal(reqRec.headers["content-type"], "application/json");
    assert.equal(reqRec.headers.authorization, `Bearer ${producerToken}`);
    assert.equal(reqRec.gzipped, true, "full mode should gzip batches above threshold");
    assert.ok(
      reqRec.rawByteLength < Buffer.byteLength(reqRec.text, "utf8"),
      "gzipped wire payload should be smaller than uncompressed JSON",
    );

    const batch = reqRec.batch;
    assert.equal(batch.contract_id, CONTRACT_ID);
    assert.equal(batch.schema_version, SCHEMA_VERSION);
    assert.equal(batch.events.length, 12);
    assertValidBatch(batch);

    // Check specific redactions & semantic guards.
    const httpEv = batch.events[0];
    assert.equal(httpEv.payload.route, "/api/v1/orders");
    assert.deepEqual(httpEv.payload.redacted_header_names, ["authorization", "cookie"]);
    assert.equal("attribution" in httpEv, false);
    assert.equal("link_state" in httpEv, false);
    assert.equal("ingest_seq" in httpEv, false);
    assert.equal("durability" in httpEv, false);

    const dbEv = batch.events[1];
    assert.equal(dbEv.durability, "committed");
    assert.ok(!dbEv.payload.statement_fingerprint.includes("secret note"));
    assert.equal(dbEv.payload.params_omitted, true);

    const redisEv = batch.events[3];
    assert.equal(redisEv.payload.command, "SET");
    assert.equal(redisEv.payload.key_pattern, "session:<redacted>");
    assert.equal(redisEv.payload.value_omitted, true);

    const errEv = batch.events[6];
    assert.ok(!errEv.payload.message_redacted.includes("alice@secret.test"));
    assert.ok(errEv.payload.message_redacted.includes("DETAIL: [REDACTED]"));
    assert.ok(!errEv.payload.top_frame.includes("/Users/alice"));
    assert.ok(errEv.payload.top_frame.includes("<local-path>"));

    const incompleteCheck = batch.events[8];
    assert.equal(incompleteCheck.payload.outcome, "inconclusive");

    // Verify plain JSON (gzip: false) also delivers cleanly.
    const plainClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken,
      gzip: false,
      flushIntervalMs: 0,
    });
    plainClient.recordHttpRequest({ method: "GET", route: "/plain", status_code: 200 });
    await plainClient.flush(2000);
    assert.equal(collector.requests.length, 2);
    assert.equal(collector.requests[1].gzipped, false);
    assertValidBatch(collector.requests[1].batch);

    await client.shutdown(1000);
    await plainClient.shutdown(1000);
  } finally {
    await collector.close();
  }
});

test("wrapHttpHandler captures both normal completion and client-aborted partial requests as valid envelopes", async () => {
  const collector = await startMockCollector();
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    flushIntervalMs: 0,
  });

  const abortGate = {};
  abortGate.promise = new Promise((resolve) => {
    abortGate.resolve = resolve;
  });

  const app = await startHttpServer(
    client.wrapHttpHandler((req, res) => {
      if (req.url === "/hang-for-abort") {
        res.setHeader("set-cookie", "session=SHOULD_BE_REDACTED");
        req.on("close", () => abortGate.resolve());
        return;
      }
      res.statusCode = 200;
      res.setHeader("set-cookie", "session=RESP_COOKIE_CANARY");
      res.end("done");
    }),
  );

  try {
    // Normal completion.
    const res = await fetch(`${app.url}/ok?secret=1`, {
      headers: {
        authorization: "Bearer req_secret",
        "x-bdev-run-id": "run_http_lifecycle_01",
      },
    });
    assert.equal(res.status, 200);
    await res.text();

    // Client abort before response finishes.
    const controller = new AbortController();
    const abortedPromise = fetch(`${app.url}/hang-for-abort`, {
      signal: controller.signal,
      headers: { "x-bdev-run-id": "run_http_abort_02" },
    }).catch(() => {});
    setTimeout(() => controller.abort(), 30);
    await abortedPromise;
    await abortGate.promise;
    // Allow close listener tick to enqueue.
    await new Promise((r) => setTimeout(r, 25));

    await client.flush(2000);
    const events = collector.allEvents();
    assert.equal(events.length, 2);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const okEv = events.find((e) => e.run_id === "run_http_lifecycle_01");
    const abortEv = events.find((e) => e.run_id === "run_http_abort_02");
    assert.ok(okEv);
    assert.equal(okEv.completeness, "complete");
    assert.equal(okEv.payload.status_code, 200);
    assert.equal(okEv.payload.route, "/ok");
    assert.ok(okEv.payload.redacted_header_names.includes("authorization"));
    assert.ok(okEv.payload.redacted_header_names.includes("set-cookie"));

    assert.ok(abortEv);
    assert.equal(abortEv.completeness, "partial");
    assert.equal(abortEv.payload.outcome, "client_aborted");
    assert.equal(abortEv.payload.status_code, null);

    for (const ev of events) {
      assertValidEnvelope(ev);
    }

    await client.shutdown(1000);
  } finally {
    await app.close();
    await collector.close();
  }
});

test("unreferenced SDK flush timers never hang Node process exit", async () => {
  const script = `
    import { createDevToolsClient } from "./sdk/node/src/index.mjs";
    const client = createDevToolsClient({
      mode: "null_sink",
      flushIntervalMs: 30000,
    });
    client.recordHttpRequest({ method: "GET", route: "/unref-check", status_code: 200 });
  `;
  const start = Date.now();
  await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    timeout: 5000,
  });
  const elapsedMs = Date.now() - start;
  assert.ok(elapsedMs < 3000, `process should exit naturally despite 30s timer (took ${elapsedMs}ms)`);
});

test("full mode delivers valid IngestBatch to an IPv6 loopback collector (http://[::1]:port)", async (t) => {
  const parsed = validateCollectorUrl("http://[::1]:4318");
  assert.equal(parsed.hostname, "::1", "transport hostname must strip IPv6 brackets");
  assert.equal(parsed.ingestUrl, "http://[::1]:4318/v1/bdev/events", "URL must preserve IPv6 brackets");

  const receivedBatches = [];
  const openSockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const isGzip = String(req.headers["content-encoding"] || "").toLowerCase() === "gzip";
      const decoded = isGzip ? gunzipSync(raw) : raw;
      receivedBatches.push(JSON.parse(decoded.toString("utf8")));
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });
  });
  server.on("connection", (s) => {
    openSockets.add(s);
    s.on("close", () => openSockets.delete(s));
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "::1", resolve);
    });
  } catch (err) {
    if (err?.code === "EADDRNOTAVAIL" || err?.code === "EAFNOSUPPORT") {
      t.skip(`IPv6 loopback ::1 unavailable on host (${err.code})`);
      return;
    }
    throw err;
  }

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: `http://[::1]:${port}`,
      flushIntervalMs: 0,
    });
    client.recordHttpRequest({ method: "GET", route: "/ipv6-check", status_code: 200 });
    const flushRes = await client.flush(2000);
    assert.equal(flushRes.ok, true);
    assert.equal(receivedBatches.length, 1);
    assertValidBatch(receivedBatches[0]);
    assert.equal(receivedBatches[0].events[0].payload.route, "/ipv6-check");
    await client.shutdown(500);
  } finally {
    for (const s of openSockets) {
      s.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
  }
});

test("full mode unreferences background delivery sockets so short-lived processes exit despite a hanging collector", async () => {
  let connectionOpenedResolve;
  const connectionOpened = new Promise((resolve) => {
    connectionOpenedResolve = resolve;
  });

  const hung = await startHttpServer((_req, _res) => {
    connectionOpenedResolve();
    // Intentionally never reply.
  });

  try {
    const script = `
      import { createDevToolsClient } from "./sdk/node/src/index.mjs";
      const client = createDevToolsClient({
        mode: "full",
        collectorUrl: ${JSON.stringify(hung.url)},
        maxBatchEvents: 1,
        flushIntervalMs: 0,
        requestTimeoutMs: 10000,
        maxRetries: 3,
      });
      client.recordHttpRequest({ method: "POST", route: "/bg-socket-unref", status_code: 200 });
      // Wait briefly so the background TCP socket connects to the hanging collector before script end.
      setTimeout(() => {}, 60);
    `;
    const start = Date.now();
    await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      timeout: 4000,
    });
    const elapsedMs = Date.now() - start;
    await Promise.race([connectionOpened, new Promise((r) => setTimeout(r, 200))]);
    assert.ok(
      elapsedMs < 2000,
      `full-mode process should exit promptly despite hanging collector socket (took ${elapsedMs}ms)`,
    );
  } finally {
    await hung.close();
  }
});
