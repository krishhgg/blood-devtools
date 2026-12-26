import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_BDEV_HEADER_NAMES,
  CANONICAL_BDEV_HEADERS,
  REDACTED_MALFORMED_URL,
  createDevToolsClient,
  isAllowedLocalTarget,
  normalizeAllowedForwardHosts,
  normalizeRedisKeyPattern,
  parseRetryAfterMs,
  redactSqlLiteral,
  redactUrl,
  validateCollectorUrl,
} from "../src/index.mjs";
import {
  assertValidBatch,
  startHttpServer,
  startMockCollector,
} from "./helpers.mjs";

test("collectorUrl validates loopback-only by default and rejects embedded credentials or wildcard allowlists", () => {
  assert.throws(
    () => validateCollectorUrl("https://remote-collector.example.com"),
    /loopback/i,
  );
  assert.throws(
    () => createDevToolsClient({ mode: "full", collectorUrl: "http://10.0.0.5:4318" }),
    /loopback/i,
  );
  assert.throws(
    () => validateCollectorUrl("http://admin:SUPER_SECRET_PASS@127.0.0.1:4318"),
    (err) => {
      assert.match(err.message, /userinfo/i);
      assert.ok(!err.message.includes("SUPER_SECRET_PASS"), "error must never echo credentials");
      return true;
    },
  );
  assert.throws(() => normalizeAllowedForwardHosts(["*"]), /Wildcard|Disallowed/i);

  // Valid loopback URLs resolve cleanly.
  assert.equal(
    validateCollectorUrl("http://127.0.0.1:4318").ingestUrl,
    "http://127.0.0.1:4318/v1/bdev/events",
  );
  assert.equal(
    validateCollectorUrl("http://localhost:4318/v1/bdev/events").ingestUrl,
    "http://localhost:4318/v1/bdev/events",
  );
  assert.equal(
    validateCollectorUrl("http://[::1]:4318").ingestUrl,
    "http://[::1]:4318/v1/bdev/events",
  );
});

test("x-bdev-* headers forward ONLY to allowlisted loopback/local hosts and NEVER to third-party or spoofed hosts", async () => {
  // Unit checks on isAllowedLocalTarget.
  assert.equal(isAllowedLocalTarget("http://127.0.0.1:4000/api"), true);
  assert.equal(isAllowedLocalTarget("http://localhost:3000/api"), true);
  assert.equal(isAllowedLocalTarget("http://[::1]:4312/api"), true);
  assert.equal(isAllowedLocalTarget("http://api-prev-01.bdev.localhost:4312/api"), true);
  assert.equal(isAllowedLocalTarget("https://third-party.example.com/hook"), false);
  assert.equal(isAllowedLocalTarget("https://localhost.evil.com/hook"), false);
  assert.equal(isAllowedLocalTarget("https://127.0.0.1.evil.com/hook"), false);
  assert.equal(isAllowedLocalTarget("https://evilbdev.localhost/hook"), false);
  assert.equal(isAllowedLocalTarget("https://evil.com/localhost"), false);
  assert.equal(isAllowedLocalTarget("https://127.0.0.1@evil.com/api"), false);

  const collector = await startMockCollector();
  const localTarget = await startHttpServer((req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ headers: req.headers }));
  });

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
    });

    const fullContext = {
      trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
      span_id: "00f067aa0ba902b7",
      trace_flags: "01",
      tracestate: "bdev=r:run_allow_01",
    };
    for (const { field } of CANONICAL_BDEV_HEADERS) {
      fullContext[field] = `id_${field}`;
    }

    await client.withContext(fullContext, async () => {
      // 1. Real loopback target (127.0.0.1): all 15 x-bdev-* + traceparent + tracestate forwarded.
      const resLocal = await client.instrumentedFetch(`${localTarget.url}/local`);
      const localJson = await resLocal.json();
      assert.ok(localJson.headers.traceparent.startsWith("00-4bf92f3577b34da6a3ce929d0e0e4736-"));
      assert.equal(localJson.headers.tracestate, "bdev=r:run_allow_01");
      for (const { header, field } of CANONICAL_BDEV_HEADERS) {
        assert.equal(localJson.headers[header], `id_${field}`, `expected ${header} on 127.0.0.1`);
      }

      // 2. Allowlisted *.bdev.localhost and [::1] via mock fetchImpl.
      for (const allowedUrl of [
        "http://api-prev-01.bdev.localhost:4312/internal",
        "http://[::1]:4312/internal",
        "http://localhost:4312/internal",
      ]) {
        let sentHeaders = null;
        await client.instrumentedFetch(
          allowedUrl,
          {},
          {
            fetchImpl: async (_u, init) => {
              sentHeaders = init.headers;
              return new Response("ok", { status: 200 });
            },
          },
        );
        for (const { header, field } of CANONICAL_BDEV_HEADERS) {
          assert.equal(sentHeaders.get(header), `id_${field}`, `expected ${header} on ${allowedUrl}`);
        }
      }

      // 3. Third-party and spoofed hosts: ZERO x-bdev-* and ZERO baggage headers ever sent!
      for (const blockedUrl of [
        "https://third-party.example.com/v1/webhook",
        "https://localhost.evil.com/v1/webhook",
        "https://evilbdev.localhost/v1/webhook",
        "https://127.0.0.1@evil.com/v1/webhook",
      ]) {
        let sentHeaders = null;
        await client.instrumentedFetch(
          blockedUrl,
          {
            headers: {
              Accept: "application/json",
              baggage: "userId=alice,bdevRun=run_leak",
              "x-bdev-run-id": "run_manual_leak_attempt",
              "x-bdev-custom": "custom_leak_attempt",
            },
          },
          {
            fetchImpl: async (_u, init) => {
              sentHeaders = init.headers;
              return new Response("ok", { status: 200 });
            },
          },
        );
        assert.equal(sentHeaders.get("accept"), "application/json");
        assert.equal(sentHeaders.get("baggage"), null, `baggage leaked to ${blockedUrl}`);
        assert.equal(sentHeaders.get("traceparent"), null, `traceparent leaked to ${blockedUrl}`);
        assert.equal(sentHeaders.get("tracestate"), null, `tracestate leaked to ${blockedUrl}`);
        assert.equal(sentHeaders.get("x-bdev-custom"), null, `custom x-bdev-* leaked to ${blockedUrl}`);
        for (const header of ALL_BDEV_HEADER_NAMES) {
          assert.equal(sentHeaders.get(header), null, `${header} leaked to ${blockedUrl}`);
        }
      }
    });

    await client.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    await client.shutdown(500);
  } finally {
    await localTarget.close();
    await collector.close();
  }
});

test("secret canaries are absent from every emitted envelope and batch even under project-scoped synthetic opt-in", async () => {
  const canaries = [
    "CANARY_BEARER_TOKEN_9911",
    "CANARY_PROXY_AUTH_9900",
    "CANARY_COOKIE_SID_8822",
    "CANARY_RESP_COOKIE_8833",
    "sk_live_CANARY_API_KEY_7733",
    "CANARY_QUERY_TOKEN_6644",
    "CANARY_URL_PASS_5555",
    "CANARY_SQL_SECRET_4466",
    "CANARY_REDIS_SESSION_3377",
    "CANARY_PG_DETAIL_2288",
    "CANARY_AI_PROMPT_1199",
    "CANARY_AI_OUTPUT_1188",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJDQU5BUllfSldUIn0.c2lnbmF0dXJlMTIz",
    "CANARY_PEM_BODY_LINE",
    "secretdevuser",
    "CANARY_PRODUCER_TOKEN_0099",
  ];

  const collector = await startMockCollector();
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    producerToken: "CANARY_PRODUCER_TOKEN_0099",
    projectId: "proj_synth_allowed",
    flushIntervalMs: 0,
    syntheticOptIn: {
      projectId: "proj_synth_allowed",
      syntheticOptIn: true,
      localTestTarget: true,
      allowHttpBodies: true,
      allowSqlParams: true,
      allowRowValues: true,
      allowRedisValues: true,
      allowAiContent: true,
    },
  });

  const app = await startHttpServer(
    client.wrapHttpHandler(async (req, res) => {
      // Outbound fetch with credentials and query token.
      await client.instrumentedFetch(
        `http://admin:CANARY_URL_PASS_5555@127.0.0.1:${collector.port}/ignored-by-mock?token=CANARY_QUERY_TOKEN_6644`,
        {
          headers: {
            Authorization: "Bearer CANARY_BEARER_TOKEN_9911",
            Cookie: "sid=CANARY_COOKIE_SID_8822",
            "X-Api-Key": "sk_live_CANARY_API_KEY_7733",
          },
        },
        {
          fetchImpl: async () =>
            new Response("ok", {
              status: 200,
              headers: { "set-cookie": "sid=CANARY_RESP_COOKIE_8833" },
            }),
        },
      );

      client.recordDbQuery({
        engine: "postgres",
        sql: "SELECT * FROM users WHERE secret = 'CANARY_SQL_SECRET_4466' AND note = $$CANARY_SQL_SECRET_4466$$",
        table: "users",
      });

      client.recordRedisCommand({
        command: "SET",
        key: "session:CANARY_REDIS_SESSION_3377",
        value: "CANARY_REDIS_SESSION_3377",
      });

      client.recordAiCall({
        provider: "openai",
        model: "gpt-test",
        price_source: "fixed_fixture",
        prompt: "CANARY_AI_PROMPT_1199",
        output: "CANARY_AI_OUTPUT_1188",
      });

      const err = new Error(
        "failed auth with Bearer CANARY_BEARER_TOKEN_9911 and jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJDQU5BUllfSldUIn0.c2lnbmF0dXJlMTIz\n" +
          "DETAIL: Key (token)=(CANARY_PG_DETAIL_2288) already exists.\n" +
          "-----BEGIN RSA PRIVATE KEY-----\nCANARY_PEM_BODY_LINE\n-----END RSA PRIVATE KEY-----",
      );
      err.stack = "Error: fail\n    at handler (/Users/secretdevuser/repo/server.mjs:10:5)";
      client.recordError({ error: err, handled: true });

      res.statusCode = 200;
      res.setHeader("set-cookie", "sid=CANARY_RESP_COOKIE_8833; HttpOnly");
      res.end("ok");
    }),
  );

  try {
    // 1. Request targeting matching project_id (synthetic opt-in active, credentials STILL excluded).
    const r1 = await fetch(`${app.url}/api/v1/checkout?api_key=CANARY_QUERY_TOKEN_6644`, {
      method: "POST",
      headers: {
        "x-bdev-project-id": "proj_synth_allowed",
        "x-bdev-run-id": "run_sec_01",
        Authorization: "Bearer CANARY_BEARER_TOKEN_9911",
        "Proxy-Authorization": "Basic CANARY_PROXY_AUTH_9900",
        Cookie: "session=CANARY_COOKIE_SID_8822",
        "X-Api-Key": "sk_live_CANARY_API_KEY_7733",
      },
    });
    assert.equal(r1.status, 200);
    await r1.text();

    // 2. Request targeting a DIFFERENT project_id (synthetic opt-in must be denied!).
    const r2 = await fetch(`${app.url}/api/v1/other?token=CANARY_QUERY_TOKEN_6644`, {
      headers: {
        "x-bdev-project-id": "proj_other_default_deny",
        "x-bdev-run-id": "run_sec_02",
        Authorization: "Bearer CANARY_BEARER_TOKEN_9911",
      },
    });
    assert.equal(r2.status, 200);
    await r2.text();

    await client.flush(2000);
    assert.ok(collector.batches.length >= 1);

    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const serializedAllBatches = JSON.stringify(collector.batches);
    const serializedStats = JSON.stringify(client.stats());
    const serializedConfig = JSON.stringify(client.config);

    for (const canary of canaries) {
      assert.ok(
        !serializedAllBatches.includes(canary),
        `SECRET LEAK in emitted batch JSON: found ${canary}`,
      );
      assert.ok(
        !serializedStats.includes(canary),
        `SECRET LEAK in client.stats(): found ${canary}`,
      );
      assert.ok(
        !serializedConfig.includes(canary),
        `SECRET LEAK in client.config: found ${canary}`,
      );
    }

    // Verify project scoping of synthetic_payload_allowed.
    const events = collector.allEvents();
    const synthHttp = events.find(
      (e) => e.kind === "http.request" && e.run_id === "run_sec_01" && e.payload.route === "/api/v1/checkout",
    );
    const otherHttp = events.find(
      (e) => e.kind === "http.request" && e.run_id === "run_sec_02" && e.payload.route === "/api/v1/other",
    );
    assert.ok(synthHttp && otherHttp);
    assert.equal(synthHttp.payload.synthetic_payload_allowed, true);
    assert.equal(otherHttp.payload.synthetic_payload_allowed, false);
    assert.ok(synthHttp.payload.redacted_header_names.includes("authorization"));
    assert.ok(synthHttp.payload.redacted_header_names.includes("proxy-authorization"));
    assert.ok(synthHttp.payload.redacted_header_names.includes("cookie"));
    assert.ok(synthHttp.payload.redacted_header_names.includes("set-cookie"));
    assert.ok(synthHttp.payload.redacted_header_names.includes("x-api-key"));

    await client.shutdown(500);
  } finally {
    await app.close();
    await collector.close();
  }
});

test("redaction helpers handle malformed URLs, SQL literals, Redis keys, and Retry-After edge cases", () => {
  const badUrl = redactUrl("http://user:TOP_SECRET_MALFORMED@host\n/path");
  assert.equal(badUrl.malformed, true);
  assert.equal(badUrl.url, REDACTED_MALFORMED_URL);
  assert.equal(badUrl.route, "/[REDACTED]");
  assert.ok(!JSON.stringify(badUrl).includes("TOP_SECRET_MALFORMED"));

  const sql1 = redactSqlLiteral(
    "SELECT \"user_id\", col1 FROM users WHERE id = $1 AND bio = E'it\\'s secret' AND age = 42",
  );
  assert.equal(sql1.text, 'SELECT "user_id", col1 FROM users WHERE id = $1 AND bio = ? AND age = ?');
  assert.ok(!sql1.text.includes("secret"));

  const sqlFailClosed = redactSqlLiteral("SELECT * FROM users WHERE name = 'foo\\' OR secret = 'leak'");
  assert.ok(!sqlFailClosed.text.includes("leak"));

  assert.equal(normalizeRedisKeyPattern("sidebar:user:12345").text, "sidebar:user:<id>");
  assert.equal(
    normalizeRedisKeyPattern("cache:550e8400-e29b-41d4-a716-446655440000:10.0.0.1").text,
    "cache:<uuid>:<ip>",
  );
  assert.equal(normalizeRedisKeyPattern("session:abc123def456:extra").text, "session:<redacted>:<redacted>");

  assert.equal(parseRetryAfterMs("0", 2000), 0);
  assert.equal(parseRetryAfterMs("1", 2000), 1000);
  assert.equal(parseRetryAfterMs("999", 2000), 2000);
  assert.equal(parseRetryAfterMs("invalid", 2000), null);
});
