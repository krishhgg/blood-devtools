import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "../../..");

const validatorPkgPath = path.join(REPO_ROOT, "contracts/validator/package.json");
const requireFromValidator = createRequire(validatorPkgPath);
const Ajv2020 = requireFromValidator("ajv/dist/2020");

const schemaPath = path.join(REPO_ROOT, "contracts/run-trace-linkage.schema.json");
const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));

const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateEnvelopeFn = ajv.compile(schema);
const validateBatchFn = ajv.compile({
  $schema: schema.$schema,
  $ref: `${schema.$id}#/$defs/IngestBatch`,
});

const MAX_U64 = 18446744073709551615n;

function formatAjvErrors(errors) {
  if (!errors || errors.length === 0) {
    return "no schema errors reported";
  }
  return errors
    .map((err) => `${err.instancePath || "/"} ${err.keyword}: ${err.message}`)
    .join("; ");
}

function assertU64String(value, field) {
  if (value === undefined || value === null) {
    return;
  }
  const big = BigInt(value);
  assert.ok(big >= 0n && big <= MAX_U64, `${field} overflowed u64: ${value}`);
}

export function assertValidEnvelope(envelope) {
  const ok = validateEnvelopeFn(envelope);
  assert.ok(
    ok,
    `IngestEventEnvelope failed Draft 2020-12 schema: ${formatAjvErrors(validateEnvelopeFn.errors)}\n${JSON.stringify(envelope, null, 2)}`,
  );

  // Blood semantic invariants (mirroring pkg/contract/ingest.blood).
  assertU64String(envelope.producer_seq, "producer_seq");
  assertU64String(envelope.time_unix_ns, "time_unix_ns");
  assertU64String(envelope.end_unix_ns, "end_unix_ns");
  assertU64String(envelope.duration_ns, "duration_ns");
  assertU64String(envelope.mono_ns, "mono_ns");

  if (envelope.end_unix_ns !== undefined && envelope.end_unix_ns !== null) {
    const start = BigInt(envelope.time_unix_ns);
    const end = BigInt(envelope.end_unix_ns);
    assert.ok(end >= start, `end_before_start: ${end} < ${start}`);
    if (envelope.duration_ns !== undefined && envelope.duration_ns !== null) {
      assert.equal(end - start, BigInt(envelope.duration_ns), "duration_mismatch");
    }
  }

  if (envelope.span_id && envelope.parent_span_id) {
    assert.notEqual(envelope.parent_span_id, envelope.span_id, "self_parent_span");
  }

  if (envelope.replay_of_trace_id && envelope.trace_id) {
    assert.notEqual(envelope.replay_of_trace_id, envelope.trace_id, "replay_reuses_trace_id");
  }
  if (envelope.replay_of_run_id && envelope.run_id) {
    assert.notEqual(envelope.replay_of_run_id, envelope.run_id, "replay_reuses_run_id");
  }
  if (envelope.replay_of_request_id && envelope.request_id) {
    assert.notEqual(envelope.replay_of_request_id, envelope.request_id, "replay_reuses_request_id");
  }
  if (envelope.replay_of_event_id && envelope.event_id) {
    assert.notEqual(envelope.replay_of_event_id, envelope.event_id, "replay_reuses_event_id");
  }

  if (Array.isArray(envelope.links)) {
    for (const link of envelope.links) {
      if (link.kind === "replay_of") {
        if (link.trace_id && envelope.trace_id) {
          assert.notEqual(link.trace_id, envelope.trace_id, "replay_reuses_trace_id");
        }
        if (link.run_id && envelope.run_id) {
          assert.notEqual(link.run_id, envelope.run_id, "replay_reuses_run_id");
        }
        if (link.request_id && envelope.request_id) {
          assert.notEqual(link.request_id, envelope.request_id, "replay_reuses_request_id");
        }
        if (link.event_id && envelope.event_id) {
          assert.notEqual(link.event_id, envelope.event_id, "replay_reuses_event_id");
        }
      }
    }
  }

  if (
    (envelope.evidence_source === "tx_journal" ||
      envelope.evidence_source === "sqlite_changeset") &&
    envelope.kind.startsWith("db.")
  ) {
    assert.ok(envelope.tx_id, "tx_journal_missing_tx_id");
    assert.ok(envelope.connection_id, "tx_evidence_missing_connection_id");
  }

  if (Array.isArray(envelope.carrier_conflicts)) {
    for (const conflict of envelope.carrier_conflicts) {
      const resolved = envelope[conflict.field];
      assert.ok(
        resolved === null || resolved === undefined,
        `carrier_conflict_resolved_field_set for ${conflict.field}: ${resolved}`,
      );
    }
  }

  if (envelope.kind === "check.invariant") {
    const p = envelope.payload;
    if (p.check_kind === "row_unchanged" && p.outcome === "passed") {
      assert.equal(p.before_observed, true, "incomplete_row_invariant: before_observed");
      assert.equal(p.after_observed, true, "incomplete_row_invariant: after_observed");
      if (p.before_digest && p.after_digest) {
        assert.equal(p.before_digest, p.after_digest, "contradictory_row_invariant");
      }
    }
  }

  if (envelope.kind === "ai.call" && envelope.payload.cost_nano_usd !== undefined) {
    assertU64String(envelope.payload.cost_nano_usd, "payload.cost_nano_usd");
  }
  if (envelope.kind === "profiler.span") {
    assertU64String(envelope.payload.self_time_ns, "payload.self_time_ns");
    assertU64String(envelope.payload.alloc_bytes, "payload.alloc_bytes");
  }
  if (envelope.kind === "http.request") {
    const p = envelope.payload;
    const effOutcome = p.outcome ?? "completed";
    if (effOutcome === "completed" || effOutcome === "redirected") {
      assert.ok(
        Number.isInteger(p.status_code) && p.status_code >= 100 && p.status_code <= 599,
        "http_completed_missing_status_code",
      );
    }
    assertU64String(p.first_byte_ns, "payload.first_byte_ns");
    assertU64String(p.last_byte_ns, "payload.last_byte_ns");
    assertU64String(p.handler_duration_ns, "payload.handler_duration_ns");
    if (p.first_byte_ns && p.last_byte_ns) {
      assert.ok(BigInt(p.last_byte_ns) >= BigInt(p.first_byte_ns), "end_before_start");
    }
    const synthOk = p.synthetic_payload_allowed === true;
    if (p.request_body_preview !== undefined && p.request_body_preview !== null) {
      assert.ok(
        synthOk && !p.body_omitted && p.request_body_omitted !== true,
        "http_unapproved_body_preview",
      );
    }
    if (p.response_body_preview !== undefined && p.response_body_preview !== null) {
      assert.ok(
        synthOk && !p.body_omitted && p.response_body_omitted !== true,
        "http_unapproved_body_preview",
      );
    }
    if (Array.isArray(p.stream_events)) {
      for (const sev of p.stream_events) {
        if (sev.data_preview !== undefined && sev.data_preview !== null) {
          assert.ok(
            synthOk && !p.body_omitted && p.response_body_omitted !== true,
            "http_unapproved_body_preview",
          );
        }
      }
    }
  }
  if (envelope.kind === "db.tx") {
    const p = envelope.payload;
    if (envelope.tx_id) {
      assert.equal(p.tx_id, envelope.tx_id, "db_tx_id_mismatch");
    }
    if (envelope.connection_id) {
      assert.equal(p.connection_id, envelope.connection_id, "db_connection_id_mismatch");
    }
    assertU64String(p.duration_ns, "payload.duration_ns");
    if (p.outcome === "committed_journal_missing") {
      assert.equal(envelope.durability, "committed", "db_tx_outcome_durability_mismatch");
      assert.ok(
        envelope.completeness === "partial" || envelope.completeness === "truncated",
        "db_tx_outcome_durability_mismatch",
      );
    }
  }
  if (envelope.kind === "db.query") {
    const p = envelope.payload;
    assertU64String(p.duration_ns, "payload.duration_ns");
    if (p.tx_id && envelope.tx_id) {
      assert.equal(p.tx_id, envelope.tx_id, "db_tx_id_mismatch");
    }
    if (p.connection_id && envelope.connection_id) {
      assert.equal(p.connection_id, envelope.connection_id, "db_connection_id_mismatch");
    }
  }
  if (envelope.kind === "db.change") {
    const p = envelope.payload;
    if (p.tx_id && envelope.tx_id) {
      assert.equal(p.tx_id, envelope.tx_id, "db_tx_id_mismatch");
    }
    if (p.values_omitted) {
      assert.equal((p.before_values || []).length, 0, "db_values_present_when_omitted");
      assert.equal((p.after_values || []).length, 0, "db_values_present_when_omitted");
    }
    const approved = new Set(p.approved_columns || []);
    for (const cv of [...(p.before_values || []), ...(p.after_values || [])]) {
      assert.ok(approved.has(cv.column), `db_unapproved_column_value: ${cv.column}`);
    }
  }
}

export function assertValidBatch(batch) {
  const ok = validateBatchFn(batch);
  assert.ok(
    ok,
    `IngestBatch failed Draft 2020-12 schema: ${formatAjvErrors(validateBatchFn.errors)}\n${JSON.stringify(batch, null, 2)}`,
  );

  assertU64String(batch.sent_unix_ns, "sent_unix_ns");
  assertU64String(batch.dropped_before_batch, "dropped_before_batch");

  for (const ev of batch.events) {
    assert.equal(ev.producer_id, batch.producer_id, "batch_producer_mismatch");
    assertValidEnvelope(ev);
  }
}

export async function startMockCollector(options = {}) {
  const requests = [];
  const batches = [];
  const openSockets = new Set();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const rawBody = Buffer.concat(chunks);
      const isGzip = String(req.headers["content-encoding"] || "").toLowerCase() === "gzip";
      let text = "";
      let parsed = null;
      try {
        const decoded = isGzip ? gunzipSync(rawBody) : rawBody;
        text = decoded.toString("utf8");
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }

      const record = {
        attemptIndex: requests.length,
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        gzipped: isGzip,
        rawByteLength: rawBody.byteLength,
        text,
        batch: parsed,
      };
      requests.push(record);
      if (parsed) {
        batches.push(parsed);
      }

      if (typeof options.onRequest === "function") {
        await options.onRequest(req, res, record);
        return;
      }

      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });

  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    ingestUrl: `http://127.0.0.1:${port}/v1/bdev/events`,
    requests,
    batches,
    allEvents() {
      return batches.flatMap((b) => b.events || []);
    },
    async close() {
      for (const socket of openSockets) {
        socket.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function startHttpServer(handler) {
  const openSockets = new Set();
  const server = http.createServer(handler);
  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      for (const socket of openSockets) {
        socket.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function getClosedLoopbackPort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}
