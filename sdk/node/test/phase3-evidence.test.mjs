import assert from "node:assert/strict";
import test from "node:test";
import { createDevToolsClient } from "../src/client.mjs";
import {
  isSafeContractMetaKey,
  isSensitiveKey,
  sanitizeDbColumnValues,
  sanitizeHttpHeaderEntries,
  sanitizeHttpRedirectHops,
  sanitizeHttpStreamEvents,
} from "../src/redact.mjs";
import { assertValidBatch, assertValidEnvelope, startMockCollector } from "./helpers.mjs";

test("Phase 3 SDK redaction helpers enforce default-deny headers, redirect URL scrubbing, SSE caps, and approved DB columns", () => {
  assert.equal(isSafeContractMetaKey("primary_key_columns"), true);
  assert.equal(isSafeContractMetaKey("journal_vs_session_disagreement"), true);
  assert.equal(isSensitiveKey("primary_key_columns"), false);
  assert.equal(isSensitiveKey("password_hash"), true);

  const hdrs = sanitizeHttpHeaderEntries([
    { name: "Authorization", value: "Bearer CANARY_SDK_AUTH" },
    { name: "Cookie", value: "session=CANARY_SDK_COOKIE" },
    { name: "X-Api-Key", value: "sk-CANARY_API_KEY_99999999" },
    { name: "Content-Type", value: "application/json" },
  ]);
  assert.equal(hdrs.redacted, true);
  assert.deepEqual(hdrs.redactedHeaderNames, ["authorization", "cookie", "x-api-key"]);
  assert.equal(hdrs.entries[0].value_redacted, null);
  assert.equal(hdrs.entries[0].redacted, true);
  assert.equal(hdrs.entries[3].name, "content-type");
  assert.equal(hdrs.entries[3].value_redacted, "application/json");
  assert.equal(hdrs.entries[3].redacted, false);

  const hops = sanitizeHttpRedirectHops([
    {
      hop_index: 0,
      method: "GET",
      url_redacted: "https://user:CANARY_PASS@api.local:8443/reset/CANARY_TOK?code=CANARY_Q#CANARY_FRAG",
      target_host: "user:CANARY_HOST_PASS@api.local:8443",
      status_code: 302,
      duration_ns: 1200000n,
      provenance: "fetch_wrapper",
    },
  ]);
  assert.equal(hops.hops.length, 1);
  assert.ok(!JSON.stringify(hops.hops).includes("CANARY_"));
  assert.equal(hops.hops[0].duration_ns, "1200000");

  const streamDefault = sanitizeHttpStreamEvents(
    [{ index: 0, event_type: "msg", bytes: 12, data_preview: "CANARY_SSE_DATA", truncated: false }],
    { allowPreview: false },
  );
  assert.equal(streamDefault.events[0].data_preview, undefined);

  const streamSynth = sanitizeHttpStreamEvents(
    [{ index: 0, event_type: "msg", bytes: 12, data_preview: "ok Bearer CANARY_SSE_TOK", truncated: false }],
    { allowPreview: true },
  );
  assert.ok(streamSynth.events[0].data_preview.includes("ok"));
  assert.ok(!streamSynth.events[0].data_preview.includes("CANARY_SSE_TOK"));

  const colVals = sanitizeDbColumnValues(
    [
      { column: "status", value_preview: "paid", value_type: "text", redacted: false },
      { column: "password_hash", value_preview: "CANARY_PW", value_type: "text", redacted: false },
      { column: "secret_note", value_preview: "CANARY_UNAPPROVED", value_type: "text", redacted: false },
    ],
    ["status", "password_hash"],
    { allowValues: true },
  );
  assert.equal(colVals.values.length, 2);
  assert.equal(colVals.values[0].column, "status");
  assert.equal(colVals.values[0].value_preview, "paid");
  assert.equal(colVals.values[1].column, "password_hash");
  assert.equal(colVals.values[1].value_preview, null);
  assert.equal(colVals.values[1].redacted, true);
  assert.ok(!JSON.stringify(colVals.values).includes("CANARY_"));
});

test("Phase 3 SDK emits schema-valid HTTP cancellation (null status), SSE, redirects, db.tx, db.query, db.change, and db.snapshot_diff events", async () => {
  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_p3_sdk_test",
      projectId: "proj_p3_sdk",
      flushIntervalMs: 0,
      maxBatchEvents: 20,
      gzip: "never",
      syntheticOptIn: {
        syntheticOptIn: true,
        localTestTarget: true,
        projectId: "proj_p3_sdk",
        allowHttpBodies: true,
        allowRowValues: true,
      },
    });

    client.withContext(
      {
        run_id: "run_p3_sdk_01",
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        span_id: "00f067aa0ba902b7",
      },
      () => {
        client.recordHttpRequest({
          method: "GET",
          route: "/api/v1/timeout",
          status_code: null,
          body_omitted: true,
          direction: "outbound",
          outcome: "timeout",
          error_code: "ETIMEDOUT",
          error_message_redacted: "PG DETAIL: Key (secret)=(CANARY_ERR_DETAIL) timed out",
          persistence_outcome: "unknown",
        });

        client.recordHttpRequest({
          method: "POST",
          route: "/api/v1/stream",
          status_code: 200,
          body_omitted: false,
          direction: "outbound",
          outcome: "redirected",
          request_headers: [
            { name: "authorization", value: "Bearer CANARY_SYNTH_AUTH" },
            { name: "content-type", value: "application/json" },
          ],
          request_body_omitted: false,
          response_body_omitted: false,
          request_body_bytes: 24,
          response_body_bytes: 120,
          request_body_preview: '{"item":"widget","token":"CANARY_BODY_TOK"}',
          response_body_preview: "data: synthetic-ok",
          streaming: true,
          stream_protocol: "sse",
          stream_event_count: 1,
          stream_bytes_captured: 18,
          stream_events: [
            { index: 0, event_type: "delta", bytes: 18, data_preview: "hello", truncated: false },
          ],
          redirect_hops: [
            {
              hop_index: 0,
              method: "POST",
              url_redacted: "http://127.0.0.1:4000/old?api_key=CANARY_HOP",
              status_code: 307,
              duration_ns: 2000000n,
              provenance: "fetch_wrapper",
            },
          ],
          first_byte_ns: 5000000n,
          last_byte_ns: 15000000n,
          handler_duration_ns: 12000000n,
          persistence_outcome: "committed",
        });

        client.recordDbTx({
          engine: "postgres",
          tx_id: "tx_sdk_01",
          connection_id: "conn_sdk_01",
          evidence_source: "tx_journal",
          outcome: "committed_journal_missing",
          autocommit: false,
          pool_reused_connection: true,
          savepoints: [
            { name: "sp1", ordinal: 0, action: "savepoint", depth: 1 },
            { name: "sp1", ordinal: 1, action: "release", depth: 0 },
          ],
          table_coverage: [
            {
              table: "orders",
              capture_mode: "tx_journal",
              completeness: "partial",
              reason: "DETAIL: Key (x)=(CANARY_COV_DETAIL) journal missing",
            },
          ],
          statement_count: 3,
          affected_row_count: 2,
          duration_ns: 4000000n,
          has_truncate: true,
          journal_vs_session_disagreement: true,
          disagreement_summary: "session counted 2 rows, journal unavailable",
        });

        client.recordDbQuery({
          engine: "postgres",
          sql: "UPDATE orders SET total = 99 WHERE id = 7",
          tx_id: "tx_sdk_01",
          connection_id: "conn_sdk_01",
          savepoint_name: "sp1",
          duration_ns: 900000n,
          autocommit: false,
          statement_only: false,
          is_truncate: false,
          error_code: "23505",
          error_message_redacted: "DETAIL: Key (email)=(CANARY_QUERY_DETAIL) already exists",
        });

        client.recordDbChange({
          engine: "sqlite",
          table: "items",
          operation: "update",
          evidence_source: "sqlite_changeset",
          durability: "committed",
          tx_id: "tx_sq_01",
          connection_id: "conn_sq_01",
          capture_mode: "sqlite_changeset",
          is_net_change: true,
          primary_key_columns: ["id"],
          primary_key_changed: true,
          old_primary_key_digest:
            "sha256:6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
          via_cascade_or_trigger: false,
          values_omitted: false,
          approved_columns: ["status", "api_key"],
          before_values: [
            { column: "status", value_preview: "draft", value_type: "text", redacted: false },
            { column: "api_key", value_preview: "CANARY_DB_COL_SECRET", value_type: "text", redacted: false },
            { column: "unapproved", value_preview: "CANARY_DB_UNAPPROVED", value_type: "text", redacted: false },
          ],
          after_values: [
            { column: "status", value_preview: "published", value_type: "text", redacted: false },
          ],
        });

        client.recordDbSnapshotDiff({
          engine: "sqlite",
          before_ref: "cp_before_01",
          after_ref: "cp_after_01",
          table: "accounts",
          rows_added: 0,
          rows_updated: 0,
          rows_deleted: 0,
          values_omitted: true,
          causal_attribution_allowed: false,
          unchanged_verified: true,
          target_primary_key_digest:
            "sha256:6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
          coverage_notes: ["noncausal before/after checkpoint proof"],
          table_coverage: {
            table: "accounts",
            capture_mode: "snapshot_diff",
            completeness: "complete",
          },
        });
      },
    );

    const flushRes = await client.flush();
    assert.equal(flushRes.ok, true);
    await client.shutdown();

    assert.equal(collector.requests.length, 1);
    const batch = collector.batches[0];
    assert.ok(batch, "expected parsed batch");
    assertValidBatch(batch);
    assert.equal(batch.events.length, 6);

    const rawSerialized = JSON.stringify(batch);
    assert.ok(!rawSerialized.includes("CANARY_"), `leaked canary in batch: ${rawSerialized}`);

    for (const ev of batch.events) {
      assertValidEnvelope(ev);
    }

    const [httpTimeout, httpRich, dbTx, dbQuery, dbChange, dbSnap] = batch.events;
    assert.equal(httpTimeout.payload.status_code, null);
    assert.equal(httpTimeout.payload.outcome, "timeout");
    assert.equal(httpRich.payload.request_headers[0].redacted, true);
    assert.equal(httpRich.payload.request_headers[0].value_redacted, null);
    assert.equal(httpRich.payload.body_omitted, false);
    assert.ok(httpRich.payload.request_body_preview.includes('"item":"widget"'));
    assert.equal(httpRich.payload.stream_protocol, "sse");
    assert.equal(httpRich.payload.stream_events[0].data_preview, "hello");
    assert.equal(httpRich.payload.redirect_hops.length, 1);
    assert.equal(dbTx.kind, "db.tx");
    assert.equal(dbTx.durability, "committed");
    assert.equal(dbTx.completeness, "partial");
    assert.equal(dbQuery.payload.tx_id, "tx_sdk_01");
    assert.equal(dbChange.payload.is_net_change, true);
    assert.equal(dbChange.payload.before_values.length, 2);
    assert.equal(dbChange.payload.before_values[1].redacted, true);
    assert.equal(dbChange.payload.before_values[1].value_preview, null);
    assert.equal(dbSnap.payload.causal_attribution_allowed, false);
    assert.equal(dbSnap.payload.unchanged_verified, true);
  } finally {
    await collector.close();
  }
});
