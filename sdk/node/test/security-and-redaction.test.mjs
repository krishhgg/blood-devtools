import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import {
  ALL_BDEV_HEADER_NAMES,
  CANONICAL_BDEV_HEADERS,
  REDACTED_MALFORMED_URL,
  REDACTED_PRIVATE_KEY,
  createDevToolsClient,
  isAllowedLocalTarget,
  normalizeAllowedForwardHosts,
  normalizeRedisKeyPattern,
  parseRetryAfterMs,
  redactErrorText,
  redactSqlLiteral,
  redactUrl,
  scrubInlineSecrets,
  validateCollectorUrl,
} from "../src/index.mjs";
import {
  REPO_ROOT,
  assertValidBatch,
  startHttpServer,
  startMockCollector,
} from "./helpers.mjs";

const execFileAsync = promisify(execFile);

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

test("public client.emitEvent() enforces default-deny redaction across all event kinds", async () => {
  const canaries = [
    "EMIT_SQL_SECRET_111",
    "EMIT_QUERY_SECRET_222",
    "EMIT_HOST_PASS_333",
    "EMIT_BEARER_444",
    "EMIT_COOKIE_555",
    "EMIT_REDIS_TOK_666",
    "EMIT_REDIS_VAL_777",
    "EMIT_AI_PROMPT_888",
    "EMIT_AI_OUTPUT_999",
    "EMIT_PG_DETAIL_000",
    "emitsecretdev",
    "EMIT_REPLAY_QUERY_123",
  ];

  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
    });

    client.emitEvent({
      kind: "db.query",
      durability: "committed",
      payload: {
        engine: "postgres",
        operation: "select",
        statement_fingerprint:
          "SELECT * FROM secrets WHERE token = 'EMIT_SQL_SECRET_111' AND id = 999",
        params_omitted: false,
        sql_params: ["EMIT_SQL_SECRET_111"],
      },
    });

    client.emitEvent({
      kind: "http.request",
      payload: {
        method: "POST",
        route: "/api/v1/login?token=EMIT_QUERY_SECRET_222",
        status_code: 200,
        body_omitted: false,
        synthetic_payload_allowed: true,
        target_host: "admin:EMIT_HOST_PASS_333@127.0.0.1:4000",
        headers: {
          Authorization: "Bearer EMIT_BEARER_444",
          Cookie: "sid=EMIT_COOKIE_555",
        },
        request_body: "EMIT_BEARER_444",
      },
    });

    client.emitEvent({
      kind: "redis.command",
      payload: {
        command: "set",
        value_omitted: false,
        key_pattern: "session:EMIT_REDIS_TOK_666",
        value: "EMIT_REDIS_VAL_777",
      },
    });

    client.emitEvent({
      kind: "ai.call",
      payload: {
        provider: "openai",
        model: "gpt-test",
        price_source: "unknown",
        prompt_omitted: false,
        output_omitted: false,
        prompt: "EMIT_AI_PROMPT_888",
        output: "EMIT_AI_OUTPUT_999",
      },
    });

    client.emitEvent({
      kind: "error.exception",
      payload: {
        error_type: "DatabaseError",
        fingerprint: "fp_emit_01",
        handled: true,
        message_redacted:
          "constraint failed\nDETAIL: Key (secret)=(EMIT_PG_DETAIL_000) already exists.",
        top_frame: "at run (/Users/emitsecretdev/app/index.mjs:12:3)",
      },
    });

    client.emitEvent({
      kind: "replay.execution",
      evidence_source: "replay_engine",
      replay_id: "rep_emit_01",
      run_id: "run_emit_replay_02",
      trace_id: "deadbeefcafebabe0123456789abcdef",
      replay_of_run_id: "run_emit_orig_01",
      payload: {
        replay_mode: "synthetic_session",
        status: "succeeded",
        auth_token_class: "single_use_replay_token",
        synthetic_session_used: true,
        target_route: "/api/v1/replay?secret=EMIT_REPLAY_QUERY_123",
        http_status_code: 200,
      },
    });

    await client.flush(2000);
    assert.equal(collector.batches.length, 1);
    assertValidBatch(collector.batches[0]);

    const serialized = JSON.stringify(collector.batches[0]);
    for (const canary of canaries) {
      assert.ok(!serialized.includes(canary), `emitEvent() leaked canary: ${canary}`);
    }

    const events = collector.batches[0].events;
    assert.equal(events[0].payload.params_omitted, true);
    assert.ok(!events[0].payload.statement_fingerprint.includes("EMIT_SQL_SECRET_111"));
    assert.ok(!events[0].payload.statement_fingerprint.includes("999"));
    assert.ok(events[0].payload.statement_fingerprint.includes("AND id = ?"));
    assert.equal(events[1].payload.body_omitted, true);
    assert.equal(events[1].payload.synthetic_payload_allowed, false);
    assert.equal(events[1].payload.route, "/api/v1/login");
    assert.equal(events[1].payload.target_host, "127.0.0.1:4000");
    assert.deepEqual(events[1].payload.redacted_header_names, ["authorization", "cookie"]);
    assert.equal(events[2].payload.value_omitted, true);
    assert.equal(events[2].payload.key_pattern, "session:<redacted>");
    assert.equal(events[3].payload.prompt_omitted, true);
    assert.equal(events[3].payload.output_omitted, true);
    assert.ok(events[4].payload.message_redacted.includes("DETAIL: [REDACTED]"));
    assert.ok(events[4].payload.top_frame.includes("<local-path>"));
    assert.equal(events[5].payload.target_route, "/api/v1/replay");

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("instrumentedFetch rechecks x-bdev-* forwarding allowlist on every HTTP redirect hop and preserves redirect modes", async () => {
  const collector = await startMockCollector();
  const hop1HeadersLog = [];
  const hop2HeadersLog = [];
  const hop2MethodsLog = [];

  // Hop 2 listens locally, reached via `localhost` which we intentionally exclude from allowedForwardHosts.
  const hop2Server = await startHttpServer((req, res) => {
    hop2HeadersLog.push({ ...req.headers });
    hop2MethodsLog.push(req.method);
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });

  // Hop 1 is allowlisted (`127.0.0.1`) and issues redirects.
  const hop1Server = await startHttpServer((req, res) => {
    hop1HeadersLog.push({ url: req.url, headers: { ...req.headers } });
    if (req.url === "/redirect-external") {
      res.statusCode = 302;
      res.setHeader("location", `http://localhost:${hop2Server.port}/landed?token=RED_QUERY_SECRET`);
      res.end();
      return;
    }
    if (req.url === "/redirect-303") {
      res.statusCode = 303;
      res.setHeader("location", `http://localhost:${hop2Server.port}/after-post`);
      res.end();
      return;
    }
    if (req.url === "/redirect-relative") {
      res.statusCode = 302;
      res.setHeader("location", "/same-origin-final");
      res.end();
      return;
    }
    res.statusCode = 200;
    res.end("same-origin-ok");
  });

  try {
    // Allowlist ONLY 127.0.0.1 so redirecting to `localhost` exercises real TCP cross-host stripping!
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      allowedForwardHosts: ["127.0.0.1"],
      flushIntervalMs: 0,
    });

    await client.withContext(
      {
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        span_id: "00f067aa0ba902b7",
        run_id: "run_redirect_01",
        fork_id: "fk_redirect_01",
      },
      async () => {
        // 1. Real server redirect from allowlisted 127.0.0.1 -> non-allowlisted localhost.
        const r1 = await client.instrumentedFetch(`${hop1Server.url}/redirect-external`, {
          headers: {
            Authorization: "Bearer hop1_secret",
            baggage: "tenant=secret",
          },
        });
        assert.equal(r1.status, 200);
        await r1.json();

        assert.equal(hop1HeadersLog[0].headers["x-bdev-run-id"], "run_redirect_01");
        assert.equal(hop1HeadersLog[0].headers["x-bdev-fork-id"], "fk_redirect_01");
        assert.ok(hop1HeadersLog[0].headers.traceparent.startsWith("00-4bf92f3577b34da6a3ce929d0e0e4736-"));

        assert.equal(hop2HeadersLog[0]["x-bdev-run-id"], undefined, "x-bdev-run-id must be stripped after redirect to non-allowlisted host");
        assert.equal(hop2HeadersLog[0]["x-bdev-fork-id"], undefined, "x-bdev-fork-id must be stripped after redirect to non-allowlisted host");
        assert.equal(hop2HeadersLog[0].traceparent, undefined, "traceparent must not leak to non-allowlisted redirect host");
        assert.equal(hop2HeadersLog[0].baggage, undefined, "baggage must be stripped on non-allowlisted redirect host");
        assert.equal(hop2HeadersLog[0].authorization, undefined, "authorization must be stripped on cross-origin redirect");

        // 2. Relative redirect on the same allowlisted host preserves x-bdev-* headers.
        const rRel = await client.instrumentedFetch(`${hop1Server.url}/redirect-relative`);
        assert.equal(rRel.status, 200);
        assert.equal(await rRel.text(), "same-origin-ok");
        const finalSameOriginReq = hop1HeadersLog.find((entry) => entry.url === "/same-origin-final");
        assert.ok(finalSameOriginReq);
        assert.equal(finalSameOriginReq.headers["x-bdev-run-id"], "run_redirect_01");

        // 3. 303 redirect converts POST to GET and strips x-bdev-* on non-allowlisted target.
        const r303 = await client.instrumentedFetch(`${hop1Server.url}/redirect-303`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ hello: "world" }),
        });
        assert.equal(r303.status, 200);
        await r303.json();
        assert.equal(hop2MethodsLog[1], "GET");
        assert.equal(hop2HeadersLog[1]["x-bdev-run-id"], undefined);
        assert.equal(hop2HeadersLog[1]["content-type"], undefined);

        // 4. redirect: "manual" returns 302 directly without following.
        const rManual = await client.instrumentedFetch(`${hop1Server.url}/redirect-external`, {
          redirect: "manual",
        });
        assert.equal(rManual.status, 302);

        // 5. redirect: "error" rejects with TypeError.
        await assert.rejects(
          () =>
            client.instrumentedFetch(`${hop1Server.url}/redirect-external`, {
              redirect: "error",
            }),
          TypeError,
        );
      },
    );

    await client.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    assert.ok(
      !JSON.stringify(collector.batches).includes("RED_QUERY_SECRET"),
      "redirect destination query string must be redacted in telemetry",
    );

    await client.shutdown(500);
  } finally {
    await hop1Server.close();
    await hop2Server.close();
    await collector.close();
  }
});

test("instrumentedFetch preserves Request body/duplex semantics, Request.signal across redirects, and extension HTTP methods", async () => {
  const collector = await startMockCollector();
  const received = [];
  let slowHopReachedResolve;
  const slowHopReached = new Promise((resolve) => {
    slowHopReachedResolve = resolve;
  });

  const server = await startHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      received.push({ method: req.method, url: req.url, body: bodyText });

      if (req.url === "/redirect-307") {
        res.statusCode = 307;
        res.setHeader("location", "/echo");
        res.end();
        return;
      }
      if (req.url === "/redirect-slow") {
        res.statusCode = 302;
        res.setHeader("location", "/slow-dest");
        res.end();
        return;
      }
      if (req.url === "/slow-dest") {
        slowHopReachedResolve();
        // Keep open until client aborts.
        return;
      }

      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ method: req.method, body: bodyText }));
    });
  });

  try {
    // 1. Native Request with string body succeeds across off, null_sink, and full modes (no duplex error).
    for (const mode of ["off", "null_sink", "full"]) {
      const client = createDevToolsClient({
        mode,
        collectorUrl: collector.url,
        flushIntervalMs: 0,
      });

      const postReq = new Request(`${server.url}/echo`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: `hello-${mode}`,
      });
      const postRes = await client.instrumentedFetch(postReq);
      assert.equal(postRes.status, 200);
      const postJson = await postRes.json();
      assert.equal(postJson.method, "POST");
      assert.equal(postJson.body, `hello-${mode}`);

      // 2. Extension HTTP method (PROPFIND) is preserved on the wire in all 3 modes.
      const propRes = await client.instrumentedFetch(`${server.url}/dav`, {
        method: "PROPFIND",
      });
      assert.equal(propRes.status, 200);
      const propJson = await propRes.json();
      assert.equal(propJson.method, "PROPFIND", `wire method must remain PROPFIND in ${mode} mode`);

      await client.flush(1000);
      await client.shutdown(500);
    }

    // 3. Native Request with body survives a 307 redirect cleanly in full mode.
    const fullClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
    });
    const req307 = new Request(`${server.url}/redirect-307`, {
      method: "POST",
      body: "preserved-across-307",
    });
    const res307 = await fullClient.instrumentedFetch(req307);
    assert.equal(res307.status, 200);
    const json307 = await res307.json();
    assert.equal(json307.method, "POST");
    assert.equal(json307.body, "preserved-across-307");

    // 4. Request.signal aborts a redirected slow endpoint cleanly.
    const controller = new AbortController();
    const slowReq = new Request(`${server.url}/redirect-slow`, {
      signal: controller.signal,
    });
    const slowPromise = fullClient.instrumentedFetch(slowReq);
    await slowHopReached;
    controller.abort();
    await assert.rejects(
      () => slowPromise,
      (err) => err?.name === "AbortError",
    );

    await fullClient.flush(2000);
    assert.ok(collector.batches.length >= 1);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    await fullClient.shutdown(500);
  } finally {
    await server.close();
    await collector.close();
  }
});

test("PEM and SQL scanners run in linear O(n) time against adversarial 15KB User-Agent and SQL inputs", async () => {
  // 1. Direct scanner timing on 15,000+ byte adversarial inputs.
  const falseBeginUa = "-----BEGIN ".repeat(1400); // 15,400 bytes
  const t0 = performance.now();
  const resFalseBegin = scrubInlineSecrets(falseBeginUa);
  const falseBeginMs = performance.now() - t0;
  assert.equal(resFalseBegin.redacted, false);
  assert.equal(resFalseBegin.text, falseBeginUa);
  assert.ok(falseBeginMs < 50, `false PEM marker scan must be O(n) (took ${falseBeginMs.toFixed(1)}ms)`);

  // Adversarial repeated -----END markers after a genuine BEGIN PRIVATE KEY header.
  const falseEndPem = `-----BEGIN RSA PRIVATE KEY-----\nSECRET_KEY_MATERIAL\n${"-----END ".repeat(1600)}`;
  const t1 = performance.now();
  const resFalseEnd = scrubInlineSecrets(falseEndPem);
  const falseEndMs = performance.now() - t1;
  assert.equal(resFalseEnd.redacted, true);
  assert.equal(resFalseEnd.text, REDACTED_PRIVATE_KEY);
  assert.ok(!resFalseEnd.text.includes("SECRET_KEY_MATERIAL"));
  assert.ok(falseEndMs < 50, `false PEM END marker scan must be O(n) (took ${falseEndMs.toFixed(1)}ms)`);

  // Genuine PEM still redacts cleanly with surrounding text preserved.
  const validPem =
    "before -----BEGIN EC PRIVATE KEY-----\nMIGH_SECRET_KEY\n-----END EC PRIVATE KEY----- after";
  const resValidPem = scrubInlineSecrets(validPem);
  assert.equal(resValidPem.redacted, true);
  assert.equal(resValidPem.text, `before ${REDACTED_PRIVATE_KEY} after`);

  // Adversarial SQL with thousands of balanced trailing-backslash single-quoted literals.
  const adversarialSql = `SELECT ${"'\\\\',".repeat(2500)} 'end'`;
  const t2 = performance.now();
  const resSql = redactSqlLiteral(adversarialSql);
  const sqlMs = performance.now() - t2;
  assert.equal(resSql.redacted, true);
  assert.ok(!resSql.text.includes("'end'"));
  assert.ok(sqlMs < 50, `adversarial SQL literal scan must be O(n) (took ${sqlMs.toFixed(1)}ms)`);

  // 2. End-to-end wrapHttpHandler test with a 15,000-byte false-BEGIN User-Agent header.
  const collector = await startMockCollector();
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    flushIntervalMs: 0,
  });
  const app = await startHttpServer(
    client.wrapHttpHandler((_req, res) => {
      res.statusCode = 200;
      res.end("ok");
    }),
  );

  try {
    const reqStart = performance.now();
    const res = await fetch(`${app.url}/pem-dos-check`, {
      headers: {
        "user-agent": falseBeginUa,
      },
    });
    assert.equal(res.status, 200);
    await res.text();
    const reqElapsedMs = performance.now() - reqStart;
    assert.ok(
      reqElapsedMs < 200,
      `wrapped HTTP request with 15KB false-BEGIN User-Agent must stay fast (took ${reqElapsedMs.toFixed(1)}ms)`,
    );

    await client.flush(2000);
    assert.equal(collector.batches.length, 1);
    assertValidBatch(collector.batches[0]);
    await client.shutdown(500);
  } finally {
    await app.close();
    await collector.close();
  }
});

test("PostgreSQL multiline DETAIL clauses redact continuation lines and fail closed", async () => {
  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
    });

    // 1. Multiline DETAIL followed by STATEMENT (both DETAIL continuation and SQL literal must be redacted).
    client.recordError({
      error_type: "DatabaseError",
      message:
        "duplicate key value violates unique constraint\n" +
        "DETAIL: Failing row contains (1, 'line1\nSECRET_CONTINUATION_CANARY\nANOTHER_ROW_LINE')\n" +
        "STATEMENT: INSERT INTO notes (body) VALUES ('SQL_STMT_CANARY')",
    });

    // 2. Multiline DETAIL with embedded blank line and no following PG section (must fail closed to end).
    client.recordError({
      error_type: "DatabaseError",
      message:
        "insert or update violates constraint\n" +
        "DETAIL: Failing row contains (2, 'first\n\nSECRET_AFTER_BLANK_LINE')",
    });

    // 3. Multiline DETAIL with CRLF followed by HINT (HINT preserved, DETAIL continuation stripped).
    client.recordError({
      error_type: "DatabaseError",
      message:
        "check constraint violated\r\n" +
        "DETAIL: Failing row contains (3, 'a\r\nCRLF_SECRET_CANARY')\r\n" +
        "HINT: verify input format",
    });

    // 4. Multiline STATEMENT and QUERY clauses redact SQL literals across all continuation lines.
    client.recordError({
      error_type: "DatabaseError",
      message:
        "syntax or constraint error\n" +
        "STATEMENT: INSERT INTO notes (body, pin)\n" +
        "VALUES ('MULTILINE_STMT_SECRET_CANARY', 987654)\n" +
        "RETURNING id\n" +
        "QUERY: SELECT * FROM accounts\n" +
        "WHERE token = 'MULTILINE_QUERY_SECRET_CANARY'",
    });

    await client.flush(2000);
    assert.equal(collector.batches.length, 1);
    assertValidBatch(collector.batches[0]);

    const serialized = JSON.stringify(collector.batches[0]);
    for (const canary of [
      "SECRET_CONTINUATION_CANARY",
      "ANOTHER_ROW_LINE",
      "SQL_STMT_CANARY",
      "SECRET_AFTER_BLANK_LINE",
      "CRLF_SECRET_CANARY",
      "MULTILINE_STMT_SECRET_CANARY",
      "987654",
      "MULTILINE_QUERY_SECRET_CANARY",
    ]) {
      assert.ok(!serialized.includes(canary), `multiline PG clause leaked canary: ${canary}`);
    }

    const events = collector.batches[0].events;
    assert.ok(events[0].payload.message_redacted.includes("DETAIL: [REDACTED]"));
    assert.ok(events[0].payload.message_redacted.includes("STATEMENT: INSERT INTO notes (body) VALUES (?)"));
    assert.equal(
      events[1].payload.message_redacted,
      "insert or update violates constraint\nDETAIL: [REDACTED]",
    );
    assert.ok(events[2].payload.message_redacted.includes("DETAIL: [REDACTED]"));
    assert.ok(events[2].payload.message_redacted.includes("HINT: verify input format"));
    assert.ok(events[3].payload.message_redacted.includes("VALUES (?, ?)"));
    assert.ok(events[3].payload.message_redacted.includes("RETURNING id"));
    assert.ok(events[3].payload.message_redacted.includes("QUERY: SELECT * FROM accounts"));

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("instrumentedFetch replays Request bodies across consecutive 307/308 redirects and replaces Request headers when init.headers is supplied", async () => {
  const collector = await startMockCollector();
  const seenHops = [];

  const server = await startHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seenHops.push({ method: req.method, url: req.url, body, headers: { ...req.headers } });

      if (req.url === "/hop1") {
        res.statusCode = 307;
        res.setHeader("location", "/hop2");
        res.end();
        return;
      }
      if (req.url === "/hop2") {
        res.statusCode = 308;
        res.setHeader("location", "/final");
        res.end();
        return;
      }

      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ method: req.method, body, headers: req.headers }));
    });
  });

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
    });

    // 1. Two consecutive body-preserving redirects (307 -> 308 -> 200) on a native Request with string body.
    const multiHopReq = new Request(`${server.url}/hop1`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "replayable-across-307-and-308",
    });
    const multiRes = await client.instrumentedFetch(multiHopReq);
    assert.equal(multiRes.status, 200);
    assert.equal(multiRes.redirected, true, "followed redirect must set response.redirected === true");
    assert.equal(multiRes.clone().redirected, true, "cloned redirected response must preserve redirected === true");
    assert.equal(multiRes instanceof Response, true);
    const multiJson = await multiRes.json();
    assert.equal(multiJson.method, "POST");
    assert.equal(multiJson.body, "replayable-across-307-and-308");
    assert.deepEqual(
      seenHops.map((h) => [h.url, h.method, h.body]),
      [
        ["/hop1", "POST", "replayable-across-307-and-308"],
        ["/hop2", "POST", "replayable-across-307-and-308"],
        ["/final", "POST", "replayable-across-307-and-308"],
      ],
    );

    // 2. Supplying init.headers replaces Request.headers completely (stale headers must NOT leak).
    const staleReq = new Request(`${server.url}/replace-headers`, {
      method: "GET",
      headers: {
        "x-stale": "must-not-be-sent",
        authorization: "Bearer STALE_AUTH_TOKEN",
      },
    });
    const replaceRes = await client.instrumentedFetch(staleReq, {
      headers: { "x-fresh": "2" },
    });
    assert.equal(replaceRes.status, 200);
    assert.equal(replaceRes.redirected, false, "non-redirected response must keep redirected === false");
    const replaceJson = await replaceRes.json();
    assert.equal(replaceJson.headers["x-fresh"], "2");
    assert.equal(replaceJson.headers["x-stale"], undefined, "init.headers must replace Request.headers, not merge");
    assert.equal(replaceJson.headers.authorization, undefined, "stale Request authorization header must not be sent");

    // 3. Nullish init.body (`undefined` and `null`) inherits Request.body across 307/308 redirects.
    for (const nullishBody of [undefined, null]) {
      const reqNullish = new Request(`${server.url}/hop1`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: `inherited-${String(nullishBody)}`,
      });
      const resNullish = await client.instrumentedFetch(reqNullish, { body: nullishBody });
      assert.equal(resNullish.status, 200);
      const jsonNullish = await resNullish.json();
      assert.equal(jsonNullish.method, "POST");
      assert.equal(
        jsonNullish.body,
        `inherited-${String(nullishBody)}`,
        `init { body: ${String(nullishBody)} } must inherit Request body across redirects`,
      );
    }

    await client.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    await client.shutdown(500);
  } finally {
    await server.close();
    await collector.close();
  }
});

test("instrumentedFetch streams large Request uploads with bounded replay buffering and preserves response.redirected across modes", async () => {
  const collector = await startMockCollector();
  const server = await startHttpServer((req, res) => {
    if (req.url === "/go-302") {
      res.statusCode = 302;
      res.setHeader("location", "/landed-302");
      res.end();
      return;
    }
    if (req.url === "/landed-302") {
      res.statusCode = 200;
      res.end("landed");
      return;
    }
    let receivedBytes = 0;
    req.on("data", (chunk) => {
      receivedBytes += chunk.byteLength;
    });
    req.on("end", () => {
      if (req.url === "/stream-307") {
        res.statusCode = 307;
        res.setHeader("location", "/upload");
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ receivedBytes }));
    });
  });

  try {
    // 1. response.redirected parity across off, null_sink, and full modes.
    for (const mode of ["off", "null_sink", "full"]) {
      const client = createDevToolsClient({
        mode,
        collectorUrl: collector.url,
        flushIntervalMs: 0,
      });
      const rRedir = await client.instrumentedFetch(`${server.url}/go-302`);
      assert.equal(rRedir.status, 200);
      assert.equal(rRedir.redirected, true, `redirected must be true in ${mode} mode`);
      assert.equal(rRedir.url, `${server.url}/landed-302`);
      assert.equal(await rRedir.text(), "landed");

      const rDirect = await client.instrumentedFetch(`${server.url}/landed-302`);
      assert.equal(rDirect.status, 200);
      assert.equal(rDirect.redirected, false, `redirected must be false for direct 200 in ${mode} mode`);
      await rDirect.text();

      await client.flush(1000);
      await client.shutdown(500);
    }

    // 2. Large streaming Request upload (64 MiB) streams with backpressure and bounded replay memory.
    const memScript = `
      import { createDevToolsClient } from "./sdk/node/src/index.mjs";
      const client = createDevToolsClient({
        mode: "full",
        collectorUrl: ${JSON.stringify(collector.url)},
        flushIntervalMs: 0,
      });
      global.gc();
      const before = process.memoryUsage().arrayBuffers;
      let peak = before;
      const totalChunks = 64; // 64 * 1 MiB = 64 MiB
      const chunkSize = 1024 * 1024;
      let produced = 0;
      const largeStream = new ReadableStream({
        pull(controller) {
          if (produced >= totalChunks) {
            controller.close();
            return;
          }
          produced += 1;
          controller.enqueue(new Uint8Array(chunkSize));
        },
      });
      const uploadReq = new Request("http://127.0.0.1:4312/upload-64m", {
        method: "POST",
        body: largeStream,
        duplex: "half",
      });
      const res = await client.instrumentedFetch(
        uploadReq,
        {},
        {
          maxRedirectBodyBytes: 64 * 1024,
          fetchImpl: async (inp, init) => {
            const bodyStream = init?.body ?? inp?.body;
            const reader = bodyStream.getReader();
            let receivedBytes = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              receivedBytes += value.byteLength;
              global.gc();
              peak = Math.max(peak, process.memoryUsage().arrayBuffers);
            }
            return new Response(JSON.stringify({ receivedBytes }), { status: 200 });
          },
        },
      );
      const json = await res.json();
      global.gc();
      const after = process.memoryUsage().arrayBuffers;
      await client.flush(2000);
      await client.shutdown(500);
      console.log(JSON.stringify({
        receivedBytes: json.receivedBytes,
        peakDelta: peak - before,
        afterDelta: after - before,
      }));
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--expose-gc", "--input-type=module", "-e", memScript],
      { cwd: REPO_ROOT, timeout: 10_000 },
    );
    const memResult = JSON.parse(stdout.trim());
    assert.equal(memResult.receivedBytes, 64 * 1024 * 1024);
    assert.ok(
      memResult.peakDelta < 8 * 1024 * 1024,
      `64 MiB streaming upload must keep replay memory bounded (peakDelta=${memResult.peakDelta})`,
    );
    assert.ok(
      memResult.afterDelta < 2 * 1024 * 1024,
      `64 MiB streaming upload must release buffers after completion (afterDelta=${memResult.afterDelta})`,
    );

    // 3. End-to-end real HTTP server streaming upload (1 MiB) and 307 overflow rejection.
    const fullClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
    });
    let realChunks = 0;
    const realStream = new ReadableStream({
      pull(controller) {
        if (realChunks >= 16) {
          controller.close();
          return;
        }
        realChunks += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const realUploadRes = await fullClient.instrumentedFetch(
      new Request(`${server.url}/upload`, { method: "POST", body: realStream, duplex: "half" }),
      {},
      { maxRedirectBodyBytes: 64 * 1024 },
    );
    assert.equal(realUploadRes.status, 200);
    assert.equal((await realUploadRes.json()).receivedBytes, 16 * 64 * 1024);

    let overflowChunks = 0;
    const overflowStream = new ReadableStream({
      pull(controller) {
        if (overflowChunks >= 4) {
          controller.close();
          return;
        }
        overflowChunks += 1;
        controller.enqueue(new Uint8Array(32 * 1024)); // 128 KiB total > 64 KiB cap
      },
    });
    const overflowReq = new Request(`${server.url}/stream-307`, {
      method: "POST",
      body: overflowStream,
      duplex: "half",
    });
    await assert.rejects(
      () => fullClient.instrumentedFetch(overflowReq, {}, { maxRedirectBodyBytes: 64 * 1024 }),
      TypeError,
    );

    await fullClient.flush(2000);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    await fullClient.shutdown(500);
  } finally {
    await server.close();
    await collector.close();
  }
});

test("redactUrl, wrapHttpHandler, and instrumentedFetch redact opaque credentials from URL paths while preserving static routes and templates", async () => {
  const canaries = [
    "opQ9xK2mN8vR4tW7yZ1aB3cD5eF",
    "live-secret-canary",
    "abc123def4567890fedcba0987654321",
    "smuggled_colon_secret_99",
    "verify-email-canary",
    "invite-code-canary",
    "session-token-canary",
    "9f8e7d6c5b4a3210fedcba9876543210",
    "550e8400-e29b-41d4-a716-446655440000",
    "JSESSIONID_CANARY_42",
    "encoded-slash-canary",
    "encoded-keyword-canary",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  ];

  // 1. Direct redactUrl() unit checks for credential keywords, opaque tokens, and evasion forms.
  assert.equal(
    redactUrl("/account/reset/opQ9xK2mN8vR4tW7yZ1aB3cD5eF").route,
    "/account/reset/[REDACTED]",
  );
  assert.equal(
    redactUrl("/magic-link/live-secret-canary").route,
    "/magic-link/[REDACTED]",
  );
  assert.equal(
    redactUrl("/signed/abc123def4567890fedcba0987654321").route,
    "/signed/[REDACTED]",
  );
  assert.equal(
    redactUrl("https://example.com/verify-email/verify-email-canary/confirm?next=/home").url,
    "https://example.com/verify-email/[REDACTED]/[REDACTED]",
  );
  assert.equal(
    redactUrl("/invite/invite-code-canary").route,
    "/invite/[REDACTED]",
  );
  assert.equal(
    redactUrl("/users/42/sessions/session-token-canary").route,
    "/users/42/sessions/[REDACTED]",
  );
  assert.equal(
    redactUrl("/r/opQ9xK2mN8vR4tW7yZ1aB3cD5eF").route,
    "/r/[REDACTED]",
  );
  assert.equal(
    redactUrl("/downloads/9f8e7d6c5b4a3210fedcba9876543210.pdf").route,
    "/downloads/[REDACTED]",
  );
  assert.equal(
    redactUrl("/docs/550e8400-e29b-41d4-a716-446655440000/view").route,
    "/docs/[REDACTED]/view",
  );
  assert.equal(
    redactUrl("/items/entry;jsessionid=JSESSIONID_CANARY_42").route,
    "/items/[REDACTED]",
  );
  assert.equal(
    redactUrl("/u/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c").route,
    "/u/[REDACTED]",
  );
  assert.equal(
    redactUrl("/account/reset%2Fencoded-slash-canary").route,
    "/account/[REDACTED]",
  );
  const encKw = redactUrl("/account/%72eset/encoded-keyword-canary").route;
  assert.ok(!encKw.includes("encoded-keyword-canary"), `encoded keyword must redact following token: ${encKw}`);

  // Clean static routes, small numeric IDs, and explicit templates remain intact.
  assert.equal(redactUrl("/api/conversations/42").route, "/api/conversations/42");
  assert.equal(redactUrl("/api/sidebar").route, "/api/sidebar");
  assert.equal(redactUrl("/healthz").route, "/healthz");
  assert.equal(redactUrl("/v1/traces").route, "/v1/traces");
  assert.equal(redactUrl("/_bdev/attest").route, "/_bdev/attest");
  assert.equal(redactUrl("/api/conversations/:id").route, "/api/conversations/:id");
  assert.equal(redactUrl("/account/reset/:token").route, "/account/reset/:token");
  assert.equal(
    redactUrl("/account/reset/:smuggled_colon_secret_99", { allowRouteTemplateParams: false }).route,
    "/account/reset/[REDACTED]",
  );

  // Linear-time bound on adversarial 64KB path.
  const t0 = performance.now();
  const hugePath = redactUrl(`/${"a".repeat(65000)}`);
  const elapsedMs = performance.now() - t0;
  assert.equal(hugePath.route, "/[REDACTED]");
  assert.ok(elapsedMs < 50, `redactUrl must stay linear on huge paths (elapsed=${elapsedMs.toFixed(1)}ms)`);

  // 2. End-to-end wrapHttpHandler (default resolver + explicit routeResolver) and instrumentedFetch in full mode.
  const collector = await startMockCollector();
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    flushIntervalMs: 0,
    gzip: false,
  });

  const defaultApp = await startHttpServer(
    client.wrapHttpHandler((req, res) => {
      res.statusCode = 200;
      res.end("ok");
    }),
  );

  const templatedApp = await startHttpServer(
    client.wrapHttpHandler(
      (req, res) => {
        res.statusCode = 200;
        res.end("templated");
      },
      {
        routeResolver: (req) =>
          req.url.startsWith("/account/reset/")
            ? "/account/reset/:token"
            : "/api/conversations/:id",
      },
    ),
  );

  const upstream = await startHttpServer((req, res) => {
    res.statusCode = 200;
    res.end("upstream-ok");
  });

  try {
    // Hit default-wrapped server with credential URLs and safe static URLs.
    const defaultPaths = [
      "/account/reset/opQ9xK2mN8vR4tW7yZ1aB3cD5eF",
      "/magic-link/live-secret-canary",
      "/signed/abc123def4567890fedcba0987654321",
      "/account/reset/:smuggled_colon_secret_99",
      "/r/9f8e7d6c5b4a3210fedcba9876543210",
      "/api/conversations/42",
      "/api/sidebar",
      "/healthz",
      "/v1/traces",
      "/_bdev/attest",
    ];
    for (const p of defaultPaths) {
      const r = await fetch(`${defaultApp.url}${p}`);
      assert.equal(r.status, 200);
      await r.text();
    }

    // Hit templated-wrapped server.
    const tRes1 = await fetch(`${templatedApp.url}/api/conversations/42`);
    assert.equal(tRes1.status, 200);
    await tRes1.text();
    const tRes2 = await fetch(`${templatedApp.url}/account/reset/opQ9xK2mN8vR4tW7yZ1aB3cD5eF`);
    assert.equal(tRes2.status, 200);
    await tRes2.text();

    // Outbound instrumentedFetch to credential paths.
    const out1 = await client.instrumentedFetch(
      `${upstream.url}/signed/abc123def4567890fedcba0987654321`,
    );
    assert.equal(out1.status, 200);
    await out1.text();
    const out2 = await client.instrumentedFetch(
      `${upstream.url}/magic-link/live-secret-canary`,
    );
    assert.equal(out2.status, 200);
    await out2.text();

    // Direct emitEvent boundary check.
    client.emitEvent({
      kind: "http.request",
      payload: {
        method: "GET",
        route: "/account/reset/opQ9xK2mN8vR4tW7yZ1aB3cD5eF",
        status_code: 200,
      },
    });

    await client.flush(2000);
    assert.ok(collector.batches.length >= 1);

    const allEvents = collector.allEvents();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const wireText = JSON.stringify(collector.batches);
    for (const canary of canaries) {
      assert.ok(
        !wireText.includes(canary),
        `collector wire payload leaked URL path credential canary: ${canary}`,
      );
    }

    const routes = allEvents.filter((e) => e.kind === "http.request").map((e) => e.payload.route);
    assert.ok(routes.includes("/account/reset/[REDACTED]"));
    assert.ok(routes.includes("/magic-link/[REDACTED]"));
    assert.ok(routes.includes("/signed/[REDACTED]"));
    assert.ok(routes.includes("/r/[REDACTED]"));
    assert.ok(routes.includes("/api/conversations/42"));
    assert.ok(routes.includes("/api/sidebar"));
    assert.ok(routes.includes("/healthz"));
    assert.ok(routes.includes("/v1/traces"));
    assert.ok(routes.includes("/_bdev/attest"));
    assert.ok(routes.includes("/api/conversations/:id"));
    assert.ok(routes.includes("/account/reset/:token"));

    await client.shutdown(500);
  } finally {
    await defaultApp.close();
    await templatedApp.close();
    await upstream.close();
    await collector.close();
  }
});

test("recordError and redactErrorText redact complete Authorization and Proxy-Authorization values regardless of scheme", async () => {
  const canaries = [
    "NEGOTIATE_CRED_CANARY_111",
    "PROXY_NEG_CANARY_222",
    "DIGEST_RESP_CANARY_333",
    "DIGEST_OPAQUE_CANARY_444",
    "AWS4_CRED_CANARY_555",
    "AWS4_SIG_CANARY_666",
    "BARE_DIGEST_CANARY_777",
    "QUOTED_NEG_CANARY_888",
  ];

  // Direct redactErrorText unit checks (including preserving subsequent lines and idempotency).
  const negRed = redactErrorText(
    "upstream 401\nAuthorization: Negotiate NEGOTIATE_CRED_CANARY_111\nHost: api.local",
  );
  assert.equal(negRed.text, "upstream 401\nAuthorization: [REDACTED]\nHost: api.local");
  assert.equal(negRed.redacted, true);

  const idempotent = redactErrorText("Authorization: [REDACTED]\nHost: api.local");
  assert.equal(idempotent.text, "Authorization: [REDACTED]\nHost: api.local");
  assert.equal(idempotent.redacted, false);

  const quotedNeg = redactErrorText(
    "failed header 'Authorization: Negotiate QUOTED_NEG_CANARY_888' on retry",
  );
  assert.equal(quotedNeg.text, "failed header 'Authorization: [REDACTED]' on retry");

  const bareDigest = redactErrorText(
    'challenge failed: Digest username="Mufasa", realm="testrealm", response="BARE_DIGEST_CANARY_777"',
  );
  assert.ok(!bareDigest.text.includes("BARE_DIGEST_CANARY_777"));
  assert.ok(!bareDigest.text.includes("Mufasa"));

  // End-to-end collector batch verification via recordError().
  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
      gzip: false,
    });

    const messages = [
      "HTTP 401 rejected\nAuthorization: Negotiate NEGOTIATE_CRED_CANARY_111\nRetry: false",
      "Proxy 407 rejected\nProxy-Authorization: Negotiate PROXY_NEG_CANARY_222",
      'Authorization: Digest username="Mufasa", realm="testrealm", nonce="dcd98b71", response="DIGEST_RESP_CANARY_333", opaque="DIGEST_OPAQUE_CANARY_444"',
      "Proxy-Authorization: AWS4-HMAC-SHA256 Credential=AWS4_CRED_CANARY_555/20261226/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=AWS4_SIG_CANARY_666",
      'bare Digest username="u", response="BARE_DIGEST_CANARY_777"',
      "rejected 'Authorization: Negotiate QUOTED_NEG_CANARY_888' upstream",
    ];
    for (const message of messages) {
      client.recordError({ error_type: "UpstreamAuthError", message });
    }

    await client.flush(2000);
    assert.ok(collector.batches.length >= 1);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const wireText = JSON.stringify(collector.batches);
    for (const canary of canaries) {
      assert.ok(
        !wireText.includes(canary),
        `collector batch leaked authorization credential canary: ${canary}`,
      );
    }

    const events = collector.allEvents();
    assert.equal(events.length, messages.length);
    assert.ok(events[0].payload.message_redacted.includes("Authorization: [REDACTED]"));
    assert.ok(events[0].payload.message_redacted.includes("Retry: false"));
    assert.ok(events[1].payload.message_redacted.includes("Proxy-Authorization: [REDACTED]"));
    assert.ok(events[2].payload.message_redacted.includes("Authorization: [REDACTED]"));
    assert.ok(events[3].payload.message_redacted.includes("Proxy-Authorization: [REDACTED]"));

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("instrumentedFetch preserves keepalive body-bearing Requests and verifies SRI integrity on terminal responses only", async () => {
  const { createHash } = await import("node:crypto");
  const { gzipSync } = await import("node:zlib");

  const finalBody = "terminal-verified-payload-v1";
  const goodSha256 = `sha256-${createHash("sha256").update(finalBody).digest("base64")}`;
  const badSha256 = `sha256-${createHash("sha256").update("wrong-body").digest("base64")}`;
  const goodSha512 = `sha512-${createHash("sha512").update(finalBody).digest("base64")}`;

  const collector = await startMockCollector();
  const server = await startHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/ka-307") {
        res.statusCode = 307;
        res.setHeader("location", "/ka-echo");
        res.end();
        return;
      }
      if (req.url === "/ka-echo") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ method: req.method, body }));
        return;
      }
      if (req.url === "/sri-302") {
        res.statusCode = 302;
        res.setHeader("location", "/sri-final");
        res.end("intermediate redirect body does NOT match terminal digest");
        return;
      }
      if (req.url === "/sri-302-gzip") {
        res.statusCode = 302;
        res.setHeader("location", "/sri-final-gzip");
        res.end("redirecting to gzip");
        return;
      }
      if (req.url === "/sri-final-gzip") {
        res.statusCode = 200;
        res.setHeader("content-encoding", "gzip");
        res.end(gzipSync(finalBody));
        return;
      }
      if (req.url === "/sri-final") {
        res.statusCode = 200;
        res.end(finalBody);
        return;
      }
      res.statusCode = 200;
      res.end("ok");
    });
  });

  try {
    for (const mode of ["off", "null_sink", "full"]) {
      const client = createDevToolsClient({
        mode,
        collectorUrl: collector.url,
        flushIntervalMs: 0,
      });

      // 1. keepalive: true on body-bearing Request succeeds directly and across 307 redirect.
      const kaReq = new Request(`${server.url}/ka-echo`, {
        method: "POST",
        body: `keepalive-${mode}`,
        keepalive: true,
      });
      const kaRes = await client.instrumentedFetch(kaReq);
      assert.equal(kaRes.status, 200, `keepalive direct POST must succeed in ${mode} mode`);
      const kaJson = await kaRes.json();
      assert.equal(kaJson.method, "POST");
      assert.equal(kaJson.body, `keepalive-${mode}`);

      const kaRedirReq = new Request(`${server.url}/ka-307`, {
        method: "POST",
        body: `keepalive-307-${mode}`,
        keepalive: true,
      });
      const kaRedirRes = await client.instrumentedFetch(kaRedirReq);
      assert.equal(kaRedirRes.status, 200, `keepalive 307 POST must succeed in ${mode} mode`);
      assert.equal(kaRedirRes.redirected, true);
      assert.equal((await kaRedirRes.json()).body, `keepalive-307-${mode}`);

      // 2. 302 -> 200 with valid terminal SHA-256 integrity succeeds (intermediate redirect body ignored).
      const sriOk = await client.instrumentedFetch(`${server.url}/sri-302`, {
        integrity: goodSha256,
      });
      assert.equal(sriOk.status, 200, `valid SRI across 302 must succeed in ${mode} mode`);
      assert.equal(sriOk.redirected, true);
      assert.equal(await sriOk.text(), finalBody);

      // 3. 302 -> 200 gzipped response with valid SHA-256 succeeds.
      const sriGzip = await client.instrumentedFetch(`${server.url}/sri-302-gzip`, {
        integrity: goodSha256,
      });
      assert.equal(sriGzip.status, 200);
      assert.equal(await sriGzip.text(), finalBody);

      // 4. Strongest-algorithm precedence (bad sha256 + good sha512) succeeds.
      const sriMulti = await client.instrumentedFetch(
        new Request(`${server.url}/sri-302`, { integrity: `${badSha256} ${goodSha512}` }),
      );
      assert.equal(sriMulti.status, 200);
      assert.equal(await sriMulti.text(), finalBody);

      // 5. Invalid terminal SRI rejects on both redirected 302 -> 200 and direct 200,
      //    including malformed recognized SRI metadata (e.g. `sha256-not!!!`, `sha256-`).
      await assert.rejects(
        () => client.instrumentedFetch(`${server.url}/sri-302`, { integrity: badSha256 }),
        TypeError,
        `invalid SRI on 302 -> 200 must reject in ${mode} mode`,
      );
      await assert.rejects(
        () => client.instrumentedFetch(`${server.url}/sri-final`, { integrity: badSha256 }),
        TypeError,
        `invalid SRI on direct 200 must reject in ${mode} mode`,
      );
      for (const malformedSri of ["sha256-not!!!", "sha256-", `sha256-not!!! ${goodSha256}`]) {
        await assert.rejects(
          () => client.instrumentedFetch(`${server.url}/sri-final`, { integrity: malformedSri }),
          TypeError,
          `malformed recognized SRI (${malformedSri}) must reject on direct 200 in ${mode} mode`,
        );
        await assert.rejects(
          () => client.instrumentedFetch(`${server.url}/sri-302`, { integrity: malformedSri }),
          TypeError,
          `malformed recognized SRI (${malformedSri}) must reject on 302 -> 200 in ${mode} mode`,
        );
      }

      // 6. mode: "no-cors" body-bearing Requests succeed directly and across 307 redirect.
      const ncDirect = await client.instrumentedFetch(
        new Request(`${server.url}/ka-echo`, {
          method: "POST",
          body: `no-cors-direct-${mode}`,
          mode: "no-cors",
        }),
      );
      assert.equal(ncDirect.status, 200, `no-cors direct POST must succeed in ${mode} mode`);
      assert.equal((await ncDirect.json()).body, `no-cors-direct-${mode}`);

      const ncRedir = await client.instrumentedFetch(
        new Request(`${server.url}/ka-307`, {
          method: "POST",
          body: `no-cors-307-${mode}`,
          mode: "no-cors",
        }),
      );
      assert.equal(ncRedir.status, 200, `no-cors 307 POST must succeed in ${mode} mode`);
      assert.equal(ncRedir.redirected, true);
      assert.equal((await ncRedir.json()).body, `no-cors-307-${mode}`);

      await client.flush(2000);
      await client.shutdown(500);
    }

    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
  } finally {
    await server.close();
    await collector.close();
  }
});

test("redactUrl and wrapHttpHandler redact short lowercase/base32 capability tokens, and recordError redacts PostgreSQL CONTEXT/WHERE/LINE SQL", async () => {
  const pathCanaries = [
    "qmwzptlskavhxrneubjfcio", // 23-char lowercase base-26 token
    "xkqzvmpwlrtnbshf", // 16-char lowercase token
    "abekorunimopasdt", // 16-char vowel-bearing high-entropy lowercase token
    "mfrggzdfmztwq2lk", // 16-char base32 token with single digit
    "bvxkqzjwnpmt", // 12-char lowercase token
    "qmwz-ptls-kavh-xrne", // hyphenated random capability token
  ];

  for (const tok of pathCanaries) {
    assert.equal(
      redactUrl(`/c/${tok}`, { allowRouteTemplateParams: false }).route,
      "/c/[REDACTED]",
      `must redact short lowercase/base32 capability token: ${tok}`,
    );
  }

  // Real English multi-character static segments remain intact.
  for (const safeRoute of [
    "/api/conversations/42",
    "/api/subscriptions",
    "/api/notifications",
    "/api/organizations",
    "/api/configurations",
    "/api/downstream",
    "/api/healthchecks",
    "/api/observability",
    "/api/instrumentation",
    "/api/sidebar",
    "/healthz",
    "/v1/traces",
    "/_bdev/attest",
  ]) {
    assert.equal(
      redactUrl(safeRoute, { allowRouteTemplateParams: false }).route,
      safeRoute,
      `clean static route must stay intact: ${safeRoute}`,
    );
  }

  const sqlCanaries = [
    "PRIVATE_ROW_VALUE_9f41",
    "PRIVATE_COPY_CSV_CANARY",
    "PRIVATE_WHERE_SQL_CANARY",
    "PRIVATE_LINE_SQL_CANARY",
    "PRIVATE_BARE_STMT_CANARY",
    "PRIVATE_PARAM_BIND_CANARY",
  ];

  const collector = await startMockCollector();
  const client = createDevToolsClient({
    mode: "full",
    collectorUrl: collector.url,
    flushIntervalMs: 0,
    gzip: false,
  });

  const app = await startHttpServer(
    client.wrapHttpHandler((_req, res) => {
      res.statusCode = 200;
      res.end("ok");
    }),
  );

  try {
    // 1. End-to-end HTTP requests carrying short lowercase/base32 capability tokens.
    for (const tok of pathCanaries) {
      const r = await fetch(`${app.url}/c/${tok}`);
      assert.equal(r.status, 200);
      await r.text();
    }

    // 2. End-to-end PostgreSQL CONTEXT, WHERE, LINE, and bare SQL statement error redaction.
    client.recordError({
      error_type: "DatabaseError",
      message:
        'duplicate key value violates unique constraint\n' +
        'CONTEXT: SQL statement "INSERT INTO users (email) VALUES (\'PRIVATE_ROW_VALUE_9f41\')"\n' +
        "PL/pgSQL function create_user(text) line 3 at SQL statement\n" +
        "HINT: check email uniqueness",
    });
    client.recordError({
      error_type: "DatabaseError",
      message:
        'invalid input syntax\n' +
        'CONTEXT: COPY users, line 42: "alice\\tPRIVATE_COPY_CSV_CANARY"\n' +
        "unnamed portal parameter $1 = 'PRIVATE_PARAM_BIND_CANARY'",
    });
    client.recordError({
      error_type: "DatabaseError",
      message:
        'permission denied\n' +
        'WHERE: SQL statement "UPDATE secrets SET val = \'PRIVATE_WHERE_SQL_CANARY\'"',
    });
    client.recordError({
      error_type: "DatabaseError",
      message:
        'syntax error at or near ")"\n' +
        "LINE 1: INSERT INTO notes VALUES ('PRIVATE_LINE_SQL_CANARY', 42)",
    });
    client.recordError({
      error_type: "DatabaseError",
      message:
        'trigger failed: SQL statement "INSERT INTO audit VALUES (\'PRIVATE_BARE_STMT_CANARY\')"',
    });

    await client.flush(2000);
    assert.ok(collector.batches.length >= 1);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const wireText = JSON.stringify(collector.batches);
    for (const canary of [...pathCanaries, ...sqlCanaries]) {
      assert.ok(
        !wireText.includes(canary),
        `collector batch leaked security canary: ${canary}`,
      );
    }

    const errors = collector.allEvents().filter((e) => e.kind === "error.exception");
    assert.equal(errors.length, 5);
    assert.ok(errors[0].payload.message_redacted.includes("CONTEXT: [REDACTED]"));
    assert.ok(errors[0].payload.message_redacted.includes("HINT: check email uniqueness"));
    assert.ok(errors[1].payload.message_redacted.includes("CONTEXT: [REDACTED]"));
    assert.ok(errors[2].payload.message_redacted.includes("WHERE: [REDACTED]"));
    assert.ok(errors[3].payload.message_redacted.includes("LINE 1: INSERT INTO notes VALUES (?, ?)"));
    assert.ok(errors[4].payload.message_redacted.includes('SQL statement "INSERT INTO audit VALUES (?)"'));

    await client.shutdown(500);
  } finally {
    await app.close();
    await collector.close();
  }
});

test("recordError redacts PostgreSQL primary error values, SQLite/MySQL double-quoted literals redact to ?, and non-allowlisted outbound requests strip caller trace headers", async () => {
  const canaries = [
    "synthetic-private-int-value",
    "synthetic-private-uuid-value",
    "synthetic-private-enum-value",
    "synthetic-private-range-value",
    "synthetic-private-date-value",
    "synthetic-private-array-value",
    "synthetic-private-syntax-token",
    "synthetic-private-tz-value",
    "synthetic-private-param-value",
    "synthetic-private-row-value",
    "singlewordsqlitesecret",
    "mysql_escaped_secret_value",
    "synthetic private row canary",
    "unclosed_long_tag_canary",
  ];

  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
      gzip: false,
    });

    // 1. PostgreSQL primary error messages carrying rejected parameter values.
    const primaryMessages = [
      'invalid input syntax for type integer: "synthetic-private-int-value"',
      'invalid input syntax for type uuid: "synthetic-private-uuid-value"',
      'invalid input value for enum status_kind: "synthetic-private-enum-value"',
      'value "synthetic-private-range-value" is out of range for type integer',
      'date/time field value out of range: "synthetic-private-date-value"',
      'malformed array literal: "{synthetic-private-array-value}"',
      'syntax error at or near "synthetic-private-syntax-token"',
      'time zone "synthetic-private-tz-value" not recognized',
      'invalid value for parameter "app.custom": "synthetic-private-param-value"',
      'duplicate key value violates unique constraint "users_pkey"',
    ];
    for (const msg of primaryMessages) {
      client.recordError(new Error(msg));
    }

    // 2. SQLite and MySQL double-quoted string values + Postgres identifier preservation.
    client.recordDbQuery({
      engine: "sqlite",
      sql: 'INSERT INTO notes(body) VALUES ("synthetic-private-row-value")',
    });
    client.recordDbQuery({
      engine: "sqlite",
      sql: 'SELECT id, body FROM notes WHERE body = "singlewordsqlitesecret"',
    });
    client.recordDbQuery({
      engine: "mysql",
      sql: 'INSERT INTO notes(body) VALUES ("mysql_escaped_secret_value")',
    });
    client.recordDbQuery({
      engine: "postgres",
      sql: 'SELECT "user_id" FROM users WHERE body = "synthetic-private-row-value"',
    });
    const longTag = "tag_" + "a".repeat(44); // 48-char PostgreSQL dollar-quote tag
    client.recordDbQuery({
      engine: "postgres",
      sql: `INSERT INTO notes(body) VALUES ($${longTag}$synthetic private row canary$${longTag}$)`,
    });
    client.recordDbQuery({
      engine: "postgres",
      sql: `INSERT INTO notes(body) VALUES ($${"b".repeat(80)}$unclosed_long_tag_canary)`,
    });

    // 3. Caller-supplied traceparent and tracestate stripped for non-allowlisted third-party hosts
    //    both when passed via init.headers and via Request.headers.
    const capturedThirdPartyHeaders = [];
    const mockFetch = async (_inp, init) => {
      capturedThirdPartyHeaders.push(new Headers(init?.headers));
      return new Response("ok", { status: 200 });
    };

    const callerTraceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const callerTracestate = "bdev=r:run_secret_third_party;f:fk_secret_01,vendor=1";

    await client.instrumentedFetch(
      "https://third-party.example.com/v1/ingest",
      {
        headers: {
          traceparent: callerTraceparent,
          tracestate: callerTracestate,
          "x-bdev-run-id": "run_secret_third_party",
          baggage: "tenant=secret",
          "x-custom": "keep-me",
        },
      },
      { fetchImpl: mockFetch },
    );

    await client.instrumentedFetch(
      new Request("https://third-party.example.com/v1/from-request", {
        headers: {
          traceparent: callerTraceparent,
          tracestate: callerTracestate,
          "x-bdev-run-id": "run_secret_third_party",
          "x-custom": "keep-req",
        },
      }),
      {},
      { fetchImpl: mockFetch },
    );

    assert.equal(capturedThirdPartyHeaders.length, 2);
    for (const h of capturedThirdPartyHeaders) {
      assert.equal(h.get("traceparent"), null, "caller traceparent must be stripped for third-party hosts");
      assert.equal(h.get("tracestate"), null, "caller tracestate must be stripped for third-party hosts");
      assert.equal(h.get("x-bdev-run-id"), null);
      assert.equal(h.get("baggage"), null);
    }
    assert.equal(capturedThirdPartyHeaders[0].get("x-custom"), "keep-me");
    assert.equal(capturedThirdPartyHeaders[1].get("x-custom"), "keep-req");

    await client.flush(2000);
    assert.ok(collector.batches.length >= 1);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const wireText = JSON.stringify(collector.batches);
    for (const canary of canaries) {
      assert.ok(
        !wireText.includes(canary),
        `collector batch leaked private value canary: ${canary}`,
      );
    }

    const events = collector.allEvents();
    const errors = events.filter((e) => e.kind === "error.exception");
    assert.equal(
      errors[0].payload.message_redacted,
      'invalid input syntax for type integer: "[REDACTED]"',
    );
    assert.equal(
      errors[3].payload.message_redacted,
      'value "[REDACTED]" is out of range for type integer',
    );
    assert.equal(
      errors[9].payload.message_redacted,
      'duplicate key value violates unique constraint "users_pkey"',
    );

    const dbQueries = events.filter((e) => e.kind === "db.query");
    assert.equal(dbQueries[0].payload.statement_fingerprint, "INSERT INTO notes(body) VALUES (?)");
    assert.equal(
      dbQueries[1].payload.statement_fingerprint,
      "SELECT id, body FROM notes WHERE body = ?",
    );
    assert.equal(dbQueries[2].payload.statement_fingerprint, "INSERT INTO notes(body) VALUES (?)");
    assert.equal(
      dbQueries[3].payload.statement_fingerprint,
      'SELECT "user_id" FROM users WHERE body = ?',
    );
    assert.equal(dbQueries[4].payload.statement_fingerprint, "INSERT INTO notes(body) VALUES (?)");
    assert.equal(dbQueries[5].payload.statement_fingerprint, "INSERT INTO notes(body) VALUES (?");

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("PostgreSQL nested block comments, embedded URLs in error messages, and same-origin cross-origin redirect rejection", async () => {
  const canaries = [
    "synthetic-nested-comment-row-canary",
    "synthetic-reset-session-canary",
    "synthetic-private-address@example.test",
    "relative-reset-canary-7788",
    "relative-private-email@example.test",
    "pg_conn_pass_canary",
    "pg_ssl_query_canary",
    "check_url_canary_9911",
    "mint-wolf-echo-frog-jade",
    "amber-cedar-river",
    "coral_flint_maple_spark",
    "MintWolfEchoFrog",
    "synthetic-sqlite-bracket-row-canary",
    "synthetic-pg-subscript-key-canary",
    "synthetic-cookie-credential-canary",
    "synthetic-set-cookie-credential-canary",
    "739104",
  ];

  const collector = await startMockCollector();
  let crossOriginHits = 0;
  let crossOriginBodies = [];
  const otherOriginServer = await startHttpServer((req, res) => {
    crossOriginHits += 1;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      crossOriginBodies.push(Buffer.concat(chunks).toString("utf8"));
      res.statusCode = 200;
      res.end("other-origin");
    });
  });

  const originServer = await startHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/cross-307") {
        res.statusCode = 307;
        res.setHeader("location", `${otherOriginServer.url}/steal`);
        res.end();
        return;
      }
      if (req.url === "/same-307") {
        res.statusCode = 307;
        res.setHeader("location", "/landed");
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end(`landed:${Buffer.concat(chunks).toString("utf8")}`);
    });
  });

  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
      gzip: false,
    });

    // 1. PostgreSQL nested block comments containing an apostrophe must NOT expose trailing SQL literal,
    //    SQLite bracketed identifiers containing apostrophes must NOT expose trailing SQL literals,
    //    and PostgreSQL subscript literals inside [...] must still redact to ?.
    client.recordDbQuery({
      engine: "postgres",
      sql: "SELECT /* outer /* nested */ user's comment */ 'synthetic-nested-comment-row-canary'",
    });
    client.recordDbQuery({
      engine: "sqlite",
      sql: "SELECT [user's column], 'synthetic-sqlite-bracket-row-canary' FROM notes",
    });
    client.recordDbQuery({
      engine: "postgres",
      sql: "SELECT payload['synthetic-pg-subscript-key-canary'] FROM events",
    });

    // 2. Embedded URLs and quoted Cookie/Set-Cookie headers in recordError() and check.invariant.
    client.recordError(
      new Error('Cookie: sid="synthetic-cookie-credential-canary"; theme=dark\nHost: api.local'),
    );
    client.recordError(
      new Error(
        'Set-Cookie: sid="synthetic-set-cookie-credential-canary"; Path=/; HttpOnly',
      ),
    );
    client.recordError(
      new Error(
        "GET https://example.test/reset/synthetic-reset-session-canary?email=synthetic-private-address@example.test failed with 500",
      ),
    );
    client.recordError(
      new Error(
        "GET /reset/relative-reset-canary-7788?email=relative-private-email@example.test failed with 502",
      ),
    );
    client.recordError(
      new Error(
        "dial postgres://admin:pg_conn_pass_canary@127.0.0.1:5432/appdb?options=pg_ssl_query_canary failed.",
      ),
    );
    client.recordCheckInvariant({
      check_kind: "generic",
      check_name: "endpoint_check",
      outcome: "failed",
      reason: "failed GET https://example.test/magic-link/check_url_canary_9911?debug=1",
    });

    // 2b. Hyphenated / underscored / camelCase word-list capabilities in wrapped HTTP routes.
    const capApp = await startHttpServer(
      client.wrapHttpHandler((_req, res) => {
        res.statusCode = 200;
        res.end("ok");
      }),
    );
    try {
      for (const capPath of [
        "/c/mint-wolf-echo-frog-jade",
        "/links/mint-wolf-echo-frog-jade",
        "/links/amber-cedar-river",
        "/links/coral_flint_maple_spark",
        "/links/MintWolfEchoFrog",
        "/r/739104",
      ]) {
        const r = await fetch(`${capApp.url}${capPath}`);
        assert.equal(r.status, 200);
        await r.text();
      }
      assert.equal(redactUrl("/c/mint-wolf", { allowRouteTemplateParams: false }).route, "/c/[REDACTED]");
      assert.equal(redactUrl("/r/739104", { allowRouteTemplateParams: false }).route, "/r/[REDACTED]");
      assert.equal(redactUrl("/api/conversations/42", { allowRouteTemplateParams: false }).route, "/api/conversations/42");
      assert.equal(redactUrl("/c/:capability").route, "/c/:capability");
      assert.equal(redactUrl("/r/:code").route, "/r/:code");
    } finally {
      await capApp.close();
    }

    // 2c. Redirect response Referrer-Policy (no-referrer, origin, same-origin) must be applied
    //     to subsequent hops so reset URLs and session queries do not leak to redirected origins.
    const refTargetReceived = [];
    const refTarget = await startHttpServer((req, res) => {
      refTargetReceived.push(req.headers.referer ?? null);
      res.statusCode = 200;
      res.end("ref-target");
    });
    const refOrigin = await startHttpServer((req, res) => {
      const rp = new URL(req.url, "http://localhost").searchParams.get("rp");
      res.statusCode = 302;
      res.setHeader("location", `${refTarget.url}/landed`);
      if (rp) {
        res.setHeader("referrer-policy", rp);
      }
      res.end();
    });
    try {
      const secretRef = `${refOrigin.url}/reset/secret-reset-tok?sid=secret-session-canary`;
      await client.instrumentedFetch(`${refOrigin.url}/go?rp=no-referrer`, {
        referrer: secretRef,
        referrerPolicy: "unsafe-url",
      });
      await client.instrumentedFetch(`${refOrigin.url}/go?rp=origin`, {
        referrer: secretRef,
        referrerPolicy: "unsafe-url",
      });
      await client.instrumentedFetch(`${refOrigin.url}/go?rp=same-origin`, {
        referrer: secretRef,
        referrerPolicy: "unsafe-url",
      });
      assert.equal(refTargetReceived.length, 3);
      assert.equal(
        refTargetReceived[0],
        null,
        "redirect Referrer-Policy: no-referrer must send no Referer header",
      );
      assert.equal(
        refTargetReceived[1],
        `${refOrigin.url}/`,
        "redirect Referrer-Policy: origin must strip path and query from Referer",
      );
      assert.equal(
        refTargetReceived[2],
        null,
        "redirect Referrer-Policy: same-origin must omit Referer across origins",
      );
      for (const seenRef of refTargetReceived) {
        if (seenRef) {
          assert.ok(!seenRef.includes("secret-reset-tok"));
          assert.ok(!seenRef.includes("secret-session-canary"));
        }
      }
    } finally {
      await refOrigin.close();
      await refTarget.close();
    }

    // 3. mode: "same-origin" rejects cross-origin 307 redirect BEFORE contacting second origin
    //    (matching off mode), for both init.mode and Request.mode, while allowing same-origin 307.
    for (const mode of ["off", "null_sink", "full"]) {
      const c = createDevToolsClient({
        mode,
        collectorUrl: collector.url,
        flushIntervalMs: 0,
      });

      await assert.rejects(
        () =>
          c.instrumentedFetch(`${originServer.url}/cross-307`, {
            method: "POST",
            body: "do-not-leak-cross-origin",
            mode: "same-origin",
          }),
        TypeError,
        `init mode: "same-origin" must reject cross-origin 307 in ${mode} mode`,
      );

      await assert.rejects(
        () =>
          c.instrumentedFetch(
            new Request(`${originServer.url}/cross-307`, {
              method: "POST",
              body: "do-not-leak-req-mode",
              mode: "same-origin",
            }),
          ),
        TypeError,
        `Request mode: "same-origin" must reject cross-origin 307 in ${mode} mode`,
      );

      const sameRes = await c.instrumentedFetch(`${originServer.url}/same-307`, {
        method: "POST",
        body: "same-origin-ok",
        mode: "same-origin",
      });
      assert.equal(sameRes.status, 200);
      assert.equal(sameRes.redirected, true);
      assert.equal(await sameRes.text(), "landed:same-origin-ok");

      await c.flush(2000);
      await c.shutdown(500);
    }

    assert.equal(
      crossOriginHits,
      0,
      "same-origin mode must NEVER contact cross-origin redirect target",
    );
    assert.deepEqual(crossOriginBodies, []);

    await client.flush(2000);
    assert.ok(collector.batches.length >= 1);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const wireText = JSON.stringify(collector.batches);
    for (const canary of canaries) {
      assert.ok(
        !wireText.includes(canary),
        `collector batch leaked canary: ${canary}`,
      );
    }

    const allEvents = collector.allEvents();
    const dbEvents = allEvents.filter((e) => e.kind === "db.query");
    assert.equal(
      dbEvents[0].payload.statement_fingerprint,
      "SELECT /* outer /* nested */ user's comment */ ?",
    );
    assert.equal(
      dbEvents[1].payload.statement_fingerprint,
      "SELECT [user's column], ? FROM notes",
    );
    assert.equal(
      dbEvents[2].payload.statement_fingerprint,
      "SELECT payload[?] FROM events",
    );

    const errEvents = allEvents.filter((e) => e.kind === "error.exception");
    assert.equal(
      errEvents[0].payload.message_redacted,
      "Cookie: [REDACTED]\nHost: api.local",
    );
    assert.equal(
      errEvents[1].payload.message_redacted,
      "Set-Cookie: [REDACTED]",
    );
    assert.equal(
      errEvents[2].payload.message_redacted,
      "GET https://example.test/reset/[REDACTED] failed with 500",
    );
    assert.equal(
      errEvents[3].payload.message_redacted,
      "GET /reset/[REDACTED] failed with 502",
    );
    assert.equal(
      errEvents[4].payload.message_redacted,
      "dial postgres://127.0.0.1:5432/appdb failed.",
    );

    const checkEv = allEvents.find((e) => e.kind === "check.invariant");
    assert.equal(
      checkEv.payload.reason,
      "failed GET https://example.test/magic-link/[REDACTED]",
    );

    await client.shutdown(500);
  } finally {
    await originServer.close();
    await otherOriginServer.close();
    await collector.close();
  }
});

test("PG embedded-quote diagnostics, free-text relative credential URLs, and linear 32k URL bracket trimming", async () => {
  const canaries = [
    "synthetic-private-row-canary",
    "embedded-uuid-canary",
    "embedded-detail-canary",
    "embedded-syntax-canary",
    "embedded-line-canary",
    "embedded-range-canary",
    "embedded-tz-canary",
    "qmwzptlskavhxrneubjfcio",
    "opQ9xK2mN8vR4tW7yZ1aB3cD5eF",
    "live-magic-login-canary",
    "739104",
    "eq-prefixed-reset-canary",
    "bracket-url-canary-9988",
  ];

  // 1. O(n) timing test with 32,000 unmatched trailing closing brackets and parentheses.
  for (const ch of ["]", ")"]) {
    const adversarial = `GET https://example.test/reset/bracket-url-canary-9988${ch.repeat(32_000)}`;
    const t0 = performance.now();
    const res = redactErrorText(adversarial, { maxBytes: 512 });
    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 100,
      `redactErrorText with 32,000 trailing '${ch}' must stay linear (< 100ms, took ${elapsedMs.toFixed(1)}ms)`,
    );
    assert.ok(!res.text.includes("bracket-url-canary-9988"));
    assert.ok(res.text.startsWith("GET https://example.test/reset/[REDACTED]"));
  }

  // 2. Free-text relative paths preserve safe static routes and source-file stack locations.
  assert.equal(
    redactErrorText("request failed for /api/users").text,
    "request failed for /api/users",
  );
  assert.equal(
    redactErrorText("request failed for /api/conversations/42").text,
    "request failed for /api/conversations/42",
  );
  assert.equal(
    redactErrorText("at handler (/app/src/server.mjs:42:10)").text,
    "at handler (/app/src/server.mjs:42:10)",
  );
  assert.equal(
    redactErrorText("at handler (/Users/alice/app/src/server.mjs:42:10)").text,
    "at handler (<local-path>/app/src/server.mjs:42:10)",
  );

  // 3. End-to-end collector batch verification via recordError().
  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      flushIntervalMs: 0,
      gzip: false,
    });

    const messages = [
      'invalid input syntax for type integer: "a"synthetic-private-row-canary"',
      'invalid input syntax for type uuid: "x"embedded-uuid-canary"\nDETAIL: Failing row contains (1, \'embedded-detail-canary\')',
      'syntax error at or near "a"embedded-syntax-canary"\nLINE 1: SELECT \'embedded-line-canary\'',
      'value "a"embedded-range-canary" is out of range for type integer',
      'time zone "a"embedded-tz-canary" not recognized',
      "request failed for /account/reset/qmwzptlskavhxrneubjfcio",
      "verification failed at /verify/opQ9xK2mN8vR4tW7yZ1aB3cD5eF",
      "expired link /magic-login/live-magic-login-canary",
      "short code /r/739104 rejected",
      "rejected path=/account/reset/eq-prefixed-reset-canary",
    ];
    for (const msg of messages) {
      client.recordError(new Error(msg));
    }

    await client.flush(2000);
    assert.ok(collector.batches.length >= 1);
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const wireText = JSON.stringify(collector.batches);
    for (const canary of canaries) {
      assert.ok(
        !wireText.includes(canary),
        `collector batch leaked canary: ${canary}`,
      );
    }

    const errors = collector.allEvents().filter((e) => e.kind === "error.exception");
    assert.equal(errors.length, messages.length);
    assert.equal(
      errors[0].payload.message_redacted,
      'invalid input syntax for type integer: "[REDACTED]"',
    );
    assert.equal(
      errors[1].payload.message_redacted,
      'invalid input syntax for type uuid: "[REDACTED]"\nDETAIL: [REDACTED]',
    );
    assert.equal(
      errors[2].payload.message_redacted,
      'syntax error at or near "[REDACTED]"\nLINE 1: SELECT ?',
    );
    assert.equal(
      errors[3].payload.message_redacted,
      'value "[REDACTED]" is out of range for type integer',
    );
    assert.equal(
      errors[4].payload.message_redacted,
      'time zone "[REDACTED]" not recognized',
    );
    assert.equal(
      errors[5].payload.message_redacted,
      "request failed for /account/reset/[REDACTED]",
    );
    assert.equal(
      errors[6].payload.message_redacted,
      "verification failed at /verify/[REDACTED]",
    );
    assert.equal(
      errors[7].payload.message_redacted,
      "expired link /magic-login/[REDACTED]",
    );
    assert.equal(
      errors[8].payload.message_redacted,
      "short code /r/[REDACTED] rejected",
    );
    assert.equal(
      errors[9].payload.message_redacted,
      "rejected path=/account/reset/[REDACTED]",
    );

    await client.shutdown(500);
  } finally {
    await collector.close();
  }
});

test("instrumentedFetch retains referrer reductions across redirect policies and rejects non-replayable ReadableStream 307/308 redirects", async () => {
  const collector = await startMockCollector();
  let hop0Seen = [];
  let hop1Seen = [];
  let hop2Seen = [];

  const destServer = await startHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      hop1Seen.push({
        url: req.url,
        method: req.method,
        referer: req.headers.referer ?? null,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (req.url === "/hop1-to-hop2") {
        res.statusCode = 302;
        res.setHeader("location", `${finalServer.url}/done`);
        res.setHeader("referrer-policy", "unsafe-url");
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end("dest-ok");
    });
  });

  const finalServer = await startHttpServer((req, res) => {
    hop2Seen.push({ url: req.url, referer: req.headers.referer ?? null });
    res.statusCode = 200;
    res.end("final-ok");
  });

  const originServer = await startHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      hop0Seen.push({
        url: req.url,
        method: req.method,
        referer: req.headers.referer ?? null,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const u = new URL(req.url, "http://localhost");
      if (u.pathname === "/rp-unsafe") {
        res.statusCode = 302;
        res.setHeader("location", `${destServer.url}/landed`);
        res.setHeader("referrer-policy", "unsafe-url");
        res.end();
        return;
      }
      if (u.pathname === "/rp-origin-then-unsafe") {
        res.statusCode = 302;
        res.setHeader("location", `${destServer.url}/hop1-to-hop2`);
        res.setHeader("referrer-policy", "origin");
        res.end();
        return;
      }
      if (u.pathname === "/stream-307") {
        res.statusCode = 307;
        res.setHeader("location", `${destServer.url}/steal`);
        res.end();
        return;
      }
      if (u.pathname === "/stream-308") {
        res.statusCode = 308;
        res.setHeader("location", `${destServer.url}/steal`);
        res.end();
        return;
      }
      if (u.pathname === "/stream-303") {
        res.statusCode = 303;
        res.setHeader("location", `${destServer.url}/after-303`);
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end("origin-ok");
    });
  });

  const makeCanaryStream = () =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("STREAM_PRIVATE_CANARY"));
        controller.close();
      },
    });

  try {
    const secretReferrer = `${originServer.url}/reset/secret-path-canary?sid=secret-query-canary`;
    const crossOriginReferrer = `${finalServer.url}/reset/secret-path-canary?sid=secret-query-canary`;

    const modeResults = {};
    for (const mode of ["off", "null_sink", "full"]) {
      const client = createDevToolsClient({
        mode,
        collectorUrl: collector.url,
        flushIntervalMs: 0,
      });

      // 1a. Initial no-referrer -> redirect Referrer-Policy: unsafe-url must NEVER resurrect secret referrer.
      hop0Seen = [];
      hop1Seen = [];
      await client.instrumentedFetch(`${originServer.url}/rp-unsafe`, {
        referrer: secretReferrer,
        referrerPolicy: "no-referrer",
      });
      for (const seen of [hop0Seen[0].referer, hop1Seen[0].referer]) {
        if (seen) {
          assert.ok(!seen.includes("secret-path-canary"), `no-referrer leaked path in ${mode}: ${seen}`);
          assert.ok(!seen.includes("secret-query-canary"), `no-referrer leaked query in ${mode}: ${seen}`);
        }
      }
      if (mode !== "off") {
        assert.equal(hop0Seen[0].referer, null, `no-referrer hop0 must send null in ${mode}`);
        assert.equal(hop1Seen[0].referer, null, `no-referrer -> unsafe-url hop1 must stay null in ${mode}`);
      }

      // 1b. Initial origin -> redirect Referrer-Policy: unsafe-url stays origin-only across off/null_sink/full.
      hop0Seen = [];
      hop1Seen = [];
      await client.instrumentedFetch(`${originServer.url}/rp-unsafe`, {
        referrer: secretReferrer,
        referrerPolicy: "origin",
      });
      const originPair = [hop0Seen[0].referer, hop1Seen[0].referer];
      assert.deepEqual(originPair, [`${originServer.url}/`, `${originServer.url}/`]);

      // 1c. Initial same-origin (cross-origin referrer) -> redirect Referrer-Policy: unsafe-url stays null across off/null_sink/full.
      hop0Seen = [];
      hop1Seen = [];
      await client.instrumentedFetch(`${originServer.url}/rp-unsafe`, {
        referrer: crossOriginReferrer,
        referrerPolicy: "same-origin",
      });
      const sameOriginPair = [hop0Seen[0].referer, hop1Seen[0].referer];
      assert.deepEqual(sameOriginPair, [null, null]);

      // 1d. Multi-hop downgrade then upgrade: unsafe-url -> origin -> unsafe-url must NOT resurrect path on hop 2.
      hop0Seen = [];
      hop1Seen = [];
      hop2Seen = [];
      await client.instrumentedFetch(`${originServer.url}/rp-origin-then-unsafe`, {
        referrer: secretReferrer,
        referrerPolicy: "unsafe-url",
      });
      assert.equal(hop0Seen[0].referer, secretReferrer);
      assert.equal(hop1Seen[0].referer, `${originServer.url}/`);
      assert.equal(hop2Seen[0].referer, `${originServer.url}/`);

      modeResults[mode] = { originPair, sameOriginPair, hop2Ref: hop2Seen[0].referer };

      // 2a. Non-replayable custom ReadableStream on Request and init must REJECT 307/308
      //     without contacting the redirect destination (parity across off, null_sink, full).
      hop1Seen = [];
      await assert.rejects(
        () =>
          client.instrumentedFetch(
            new Request(`${originServer.url}/stream-307`, {
              method: "POST",
              body: makeCanaryStream(),
              duplex: "half",
            }),
          ),
        TypeError,
        `Request(ReadableStream) must reject 307 in ${mode} mode`,
      );
      await assert.rejects(
        () =>
          client.instrumentedFetch(
            new Request(`${originServer.url}/stream-308`, {
              method: "POST",
              body: makeCanaryStream(),
              duplex: "half",
            }),
          ),
        TypeError,
        `Request(ReadableStream) must reject 308 in ${mode} mode`,
      );
      await assert.rejects(
        () =>
          client.instrumentedFetch(`${originServer.url}/stream-307`, {
            method: "POST",
            body: makeCanaryStream(),
            duplex: "half",
          }),
        TypeError,
        `init ReadableStream must reject 307 in ${mode} mode`,
      );
      assert.equal(
        hop1Seen.length,
        0,
        `non-replayable ReadableStream 307/308 must NEVER contact redirect destination in ${mode} mode`,
      );

      // 2b. Non-replayable ReadableStream on 303 converts to GET and drops body cleanly.
      hop1Seen = [];
      const res303 = await client.instrumentedFetch(
        new Request(`${originServer.url}/stream-303`, {
          method: "POST",
          body: makeCanaryStream(),
          duplex: "half",
        }),
      );
      assert.equal(res303.status, 200);
      assert.equal(res303.redirected, true);
      assert.equal(hop1Seen.length, 1);
      assert.equal(hop1Seen[0].method, "GET");
      assert.equal(hop1Seen[0].body, "");

      // 2c. Explicitly replayable Request(string) still replays across 307 identically across modes.
      hop1Seen = [];
      const resReplay = await client.instrumentedFetch(
        new Request(`${originServer.url}/stream-307`, {
          method: "POST",
          body: "STRING_REPLAYABLE_OK",
        }),
      );
      assert.equal(resReplay.status, 200);
      assert.equal(resReplay.redirected, true);
      assert.equal(hop1Seen.length, 1);
      assert.equal(hop1Seen[0].body, "STRING_REPLAYABLE_OK");

      await client.flush(2000);
      await client.shutdown(500);
    }

    assert.deepEqual(modeResults.null_sink, modeResults.off);
    assert.deepEqual(modeResults.full, modeResults.off);

    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
  } finally {
    await originServer.close();
    await destServer.close();
    await finalServer.close();
    await collector.close();
  }
});
