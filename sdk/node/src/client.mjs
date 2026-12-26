import { createHash } from "node:crypto";
import {
  CONTRACT_ID,
  MAX_SAFE_UINT,
  MAX_U64,
  SCHEMA_VERSION,
  resolveConfig,
} from "./config.mjs";
import {
  CANONICAL_BDEV_HEADERS,
  createContextStore,
  generateOpaqueId,
  generateSpanId,
  isValidOpaqueId,
  isValidSpanId,
  isValidTraceFlags,
  isValidTraceId,
} from "./context.mjs";
import { instrumentedFetch, wrapHttpHandler } from "./http.mjs";
import {
  allowsCategoryForProject,
  normalizeContractHeaderName,
  normalizeRedisKeyPattern,
  redactErrorText,
  redactHeaders,
  redactSqlLiteral,
  redactUrl,
  sanitizeHost,
  scrubInlineSecrets,
  scrubLocalPaths,
  truncateUtf8Bytes,
} from "./redact.mjs";
import { createTransport, nowMonoNs, nowUnixNs } from "./transport.mjs";

const DB_KINDS = new Set(["db.query", "db.change", "db.snapshot_diff"]);
const VALID_EVENT_KINDS = new Set([
  "http.request",
  "db.query",
  "db.change",
  "db.snapshot_diff",
  "redis.command",
  "job.execution",
  "ai.call",
  "error.exception",
  "profiler.span",
  "check.invariant",
  "replay.execution",
]);
const VALID_EVIDENCE_SOURCES = new Set([
  "localhost_request",
  "instrumented_span",
  "tx_journal",
  "sqlite_changeset",
  "snapshot_diff",
  "explicit_check",
  "replay_engine",
  "profiler",
  "external_otlp",
]);
const VALID_COMPLETENESS = new Set(["complete", "truncated", "partial", "unknown"]);
const VALID_DURABILITY = new Set(["committed", "rolled_back", "unknown"]);
const VALID_LINK_KINDS = new Set(["job_origin", "replay_of", "caused_by", "references"]);
const VALID_DB_ENGINES = new Set(["postgres", "sqlite"]);
const VALID_DB_QUERY_OPS = new Set([
  "select",
  "insert",
  "update",
  "delete",
  "ddl",
  "tx_control",
  "other",
]);
const VALID_DB_CHANGE_OPS = new Set(["insert", "update", "delete"]);
const VALID_JOB_STATUSES = new Set([
  "queued",
  "started",
  "succeeded",
  "failed",
  "retrying",
  "dead_lettered",
]);
const VALID_PRICE_SOURCES = new Set([
  "provider_reported",
  "price_estimate",
  "fixed_fixture",
  "unknown",
]);
const VALID_CHECK_KINDS = new Set(["row_unchanged", "row_changed", "generic"]);
const VALID_CHECK_OUTCOMES = new Set([
  "passed",
  "failed",
  "inconclusive",
  "regression",
  "existing_failure",
  "unstable",
  "setup_failed",
  "obsolete",
]);
const VALID_HTTP_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "TRACE",
  "CONNECT",
]);
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const DECIMAL_U64_RE = /^(0|[1-9][0-9]{0,19})$/;

function toDecimalU64(val) {
  if (val === undefined || val === null) {
    return null;
  }
  if (typeof val === "bigint") {
    if (val < 0n || val > MAX_U64) {
      return null;
    }
    return val.toString();
  }
  if (typeof val === "number") {
    if (!Number.isInteger(val) || val < 0 || val > MAX_SAFE_UINT) {
      return null;
    }
    return String(val);
  }
  if (typeof val === "string" && DECIMAL_U64_RE.test(val)) {
    const big = BigInt(val);
    if (big >= 0n && big <= MAX_U64) {
      return val;
    }
  }
  return null;
}

function toSafeUint(val, min = 0) {
  if (val === undefined || val === null) {
    return null;
  }
  const n = Number(val);
  if (!Number.isInteger(n) || n < min || n > MAX_SAFE_UINT) {
    return null;
  }
  return n;
}

function sha256Digest(input) {
  const hash = createHash("sha256").update(String(input ?? "")).digest("hex");
  return `sha256:${hash}`;
}

function inferSqlOperation(sql) {
  const trimmed = String(sql ?? "").trim().toLowerCase();
  if (trimmed.startsWith("select") || trimmed.startsWith("with")) {
    return "select";
  }
  if (trimmed.startsWith("insert")) {
    return "insert";
  }
  if (trimmed.startsWith("update")) {
    return "update";
  }
  if (trimmed.startsWith("delete")) {
    return "delete";
  }
  if (
    trimmed.startsWith("create") ||
    trimmed.startsWith("alter") ||
    trimmed.startsWith("drop") ||
    trimmed.startsWith("truncate")
  ) {
    return "ddl";
  }
  if (
    trimmed.startsWith("begin") ||
    trimmed.startsWith("commit") ||
    trimmed.startsWith("rollback") ||
    trimmed.startsWith("savepoint")
  ) {
    return "tx_control";
  }
  return "other";
}

function sanitizeLinks(rawLinks) {
  if (!Array.isArray(rawLinks) || rawLinks.length === 0) {
    return undefined;
  }
  const out = [];
  for (const item of rawLinks) {
    if (!item || typeof item !== "object" || !VALID_LINK_KINDS.has(item.kind)) {
      continue;
    }
    const clean = { kind: item.kind };
    let hasTarget = false;
    if (isValidTraceId(item.trace_id)) {
      clean.trace_id = item.trace_id;
      hasTarget = true;
    }
    if (isValidSpanId(item.span_id)) {
      clean.span_id = item.span_id;
      hasTarget = true;
    }
    const opaqueTargets = [
      "run_id",
      "request_id",
      "event_id",
      "job_id",
      "checkpoint_id",
      "fork_id",
      "verification_id",
      "scenario_id",
    ];
    for (const key of opaqueTargets) {
      if (isValidOpaqueId(item[key])) {
        clean[key] = item[key];
        hasTarget = true;
      }
    }
    if (typeof item.label === "string" && item.label.length > 0) {
      const safeLabel = truncateUtf8Bytes(scrubInlineSecrets(item.label).text, 128).text;
      if (safeLabel.length > 0) {
        clean.label = safeLabel;
      }
    }
    if (hasTarget) {
      out.push(clean);
      if (out.length >= 64) {
        break;
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeCarrierConflicts(rawConflicts) {
  if (!Array.isArray(rawConflicts) || rawConflicts.length === 0) {
    return undefined;
  }
  const out = [];
  for (const item of rawConflicts) {
    if (!item || typeof item !== "object" || typeof item.field !== "string") {
      continue;
    }
    if (!Array.isArray(item.claims) || item.claims.length < 2) {
      continue;
    }
    const claims = [];
    for (const c of item.claims) {
      if (!c || typeof c !== "object") {
        continue;
      }
      const carrier = truncateUtf8Bytes(String(c.carrier ?? ""), 64).text;
      const value = truncateUtf8Bytes(String(c.value ?? ""), 256).text;
      if (carrier.length > 0 && value.length > 0) {
        claims.push({ carrier, value });
        if (claims.length >= 16) {
          break;
        }
      }
    }
    if (claims.length >= 2) {
      out.push({ field: item.field, claims });
      if (out.length >= 32) {
        break;
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function extractTopFrame(stack) {
  if (typeof stack !== "string" || stack.length === 0) {
    return null;
  }
  const lines = stack.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("at ")) {
      const scrubbed = scrubLocalPaths(scrubInlineSecrets(trimmed).text).text;
      return truncateUtf8Bytes(scrubbed, 512).text;
    }
  }
  return null;
}

export function createDevToolsClient(opts = {}, env = process.env) {
  const originalOpts = opts && typeof opts === "object" ? { ...opts } : {};
  const config = resolveConfig(originalOpts, env);
  const producerId = config.producerId ?? generateOpaqueId("prod", 12);
  const processRunId =
    config.processRunId === null
      ? null
      : config.processRunId ?? generateOpaqueId("proc", 8);

  const contextStore = createContextStore();
  const transport = createTransport({ config, producerId });
  let internalErrors = 0;

  function safeConfigSnapshot() {
    return Object.freeze({
      mode: config.mode,
      collectorOrigin: config.collector ? config.collector.origin : null,
      collectorIngestUrl: config.collector ? config.collector.ingestUrl : null,
      hasProducerToken: config.hasProducerToken,
      maxQueueEvents: config.maxQueueEvents,
      maxQueueBytes: config.maxQueueBytes,
      maxBatchEvents: config.maxBatchEvents,
      maxBatchBytes: config.maxBatchBytes,
      dropPolicy: config.dropPolicy,
      flushIntervalMs: config.flushIntervalMs,
      requestTimeoutMs: config.requestTimeoutMs,
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      maxRetries: config.maxRetries,
      gzip: config.gzip,
      allowedForwardHosts: config.allowedForwardHosts,
      syntheticOptIn: config.syntheticOptIn,
      defaultProjectId: config.defaultProjectId,
      defaultServiceId: config.defaultServiceId,
      maxFieldBytes: config.maxFieldBytes,
      warnings: config.warnings,
    });
  }

  function withContext(contextPatch, fn) {
    if (typeof fn !== "function") {
      throw new TypeError("withContext requires a callback function");
    }
    if (config.mode === "off") {
      return fn();
    }
    const parent = contextStore.get();
    const merged = parent ? { ...parent, ...contextPatch } : { ...contextPatch };
    return contextStore.run(merged, fn);
  }

  function getContext() {
    if (config.mode === "off") {
      return null;
    }
    return contextStore.get();
  }

  function resolveEventProjectId(input) {
    const ctx = contextStore.get();
    const candidate = input?.project_id ?? ctx?.project_id ?? config.defaultProjectId ?? null;
    return isValidOpaqueId(candidate) ? candidate : null;
  }

  function buildEnvelope(input) {
    if (!input || typeof input !== "object" || !VALID_EVENT_KINDS.has(input.kind)) {
      return null;
    }
    const ctx = contextStore.get();

    const conflicts = sanitizeCarrierConflicts(input.carrier_conflicts ?? ctx?.carrier_conflicts);
    const conflictedFields = new Set(conflicts ? conflicts.map((c) => c.field) : []);

    const eventId = isValidOpaqueId(input.event_id) ? input.event_id : generateOpaqueId("evt", 12);
    const evidenceSource = VALID_EVIDENCE_SOURCES.has(input.evidence_source)
      ? input.evidence_source
      : "instrumented_span";
    const completeness = VALID_COMPLETENESS.has(input.completeness)
      ? input.completeness
      : "complete";

    const startNsStr = toDecimalU64(input.time_unix_ns) ?? nowUnixNs().toString();
    const startNs = BigInt(startNsStr);

    let endNsStr = toDecimalU64(input.end_unix_ns);
    let durationNsStr = toDecimalU64(input.duration_ns);

    if (endNsStr !== null) {
      let endNs = BigInt(endNsStr);
      if (endNs < startNs) {
        endNs = startNs;
        endNsStr = endNs.toString();
      }
      durationNsStr = (endNs - startNs).toString();
    } else if (durationNsStr !== null) {
      const durNs = BigInt(durationNsStr);
      if (startNs + durNs <= MAX_U64) {
        endNsStr = (startNs + durNs).toString();
      }
    }

    const monoNsStr = toDecimalU64(input.mono_ns);

    const envelope = {
      contract_id: CONTRACT_ID,
      schema_version: SCHEMA_VERSION,
      event_id: eventId,
      producer_id: producerId,
      producer_seq: "0", // Overwritten strictly by transport.offer() before queue admission.
      kind: input.kind,
      evidence_source: evidenceSource,
      completeness,
      time_unix_ns: startNsStr,
      payload: input.payload,
    };

    if (DB_KINDS.has(input.kind)) {
      envelope.durability = VALID_DURABILITY.has(input.durability) ? input.durability : "unknown";
    }

    if (endNsStr !== null) {
      envelope.end_unix_ns = endNsStr;
    }
    if (durationNsStr !== null) {
      envelope.duration_ns = durationNsStr;
    }
    if (monoNsStr !== null) {
      envelope.mono_ns = monoNsStr;
    }

    // W3C trace context fields.
    if (conflictedFields.has("trace_id")) {
      envelope.trace_id = null;
    } else {
      const traceId = input.trace_id !== undefined ? input.trace_id : ctx?.trace_id;
      if (isValidTraceId(traceId)) {
        envelope.trace_id = traceId;
      }
    }

    let resolvedSpanId = null;
    if (conflictedFields.has("span_id")) {
      envelope.span_id = null;
    } else {
      const spanId = input.span_id !== undefined ? input.span_id : ctx?.span_id;
      if (isValidSpanId(spanId)) {
        envelope.span_id = spanId;
        resolvedSpanId = spanId;
      }
    }

    const parentSpanId =
      input.parent_span_id !== undefined ? input.parent_span_id : ctx?.parent_span_id;
    if (isValidSpanId(parentSpanId) && parentSpanId !== resolvedSpanId) {
      envelope.parent_span_id = parentSpanId;
    }

    const traceFlags = input.trace_flags !== undefined ? input.trace_flags : ctx?.trace_flags;
    if (isValidTraceFlags(traceFlags)) {
      envelope.trace_flags = traceFlags;
    }

    const tracestate = input.tracestate !== undefined ? input.tracestate : ctx?.tracestate;
    if (typeof tracestate === "string" && tracestate.length > 0) {
      const safeTs = truncateUtf8Bytes(scrubInlineSecrets(tracestate).text, 512).text;
      if (safeTs.length > 0) {
        envelope.tracestate = safeTs;
      }
    }

    // Canonical 15 correlation IDs + DB/job/AI execution IDs.
    for (const { field } of CANONICAL_BDEV_HEADERS) {
      if (conflictedFields.has(field)) {
        envelope[field] = null;
        continue;
      }
      if (field === "process_run_id") {
        const val =
          input.process_run_id !== undefined
            ? input.process_run_id
            : ctx?.process_run_id !== undefined
              ? ctx.process_run_id
              : processRunId;
        if (isValidOpaqueId(val)) {
          envelope.process_run_id = val;
        }
        continue;
      }
      let val = input[field] !== undefined ? input[field] : ctx?.[field];
      if (val === undefined && field === "project_id" && config.defaultProjectId) {
        val = config.defaultProjectId;
      }
      if (val === undefined && field === "service_id" && config.defaultServiceId) {
        val = config.defaultServiceId;
      }
      if (isValidOpaqueId(val)) {
        envelope[field] = val;
      }
    }

    const execFields = ["connection_id", "tx_id", "statement_id", "job_id", "model_call_id"];
    for (const field of execFields) {
      const val = input[field] !== undefined ? input[field] : ctx?.[field];
      if (isValidOpaqueId(val)) {
        envelope[field] = val;
      }
    }

    // Optional replay linkage fields (guard against self-reuse).
    if (isValidOpaqueId(input.replay_of_run_id) && input.replay_of_run_id !== envelope.run_id) {
      envelope.replay_of_run_id = input.replay_of_run_id;
    }
    if (
      isValidTraceId(input.replay_of_trace_id) &&
      input.replay_of_trace_id !== envelope.trace_id
    ) {
      envelope.replay_of_trace_id = input.replay_of_trace_id;
    }
    if (
      isValidOpaqueId(input.replay_of_request_id) &&
      input.replay_of_request_id !== envelope.request_id
    ) {
      envelope.replay_of_request_id = input.replay_of_request_id;
    }
    if (
      isValidOpaqueId(input.replay_of_event_id) &&
      input.replay_of_event_id !== envelope.event_id
    ) {
      envelope.replay_of_event_id = input.replay_of_event_id;
    }

    const links = sanitizeLinks(input.links);
    if (links) {
      envelope.links = links;
    }
    if (conflicts) {
      envelope.carrier_conflicts = conflicts;
    }

    return envelope;
  }

  function emitEvent(eventInput) {
    if (config.mode === "off") {
      return null;
    }
    try {
      const envelope = buildEnvelope(eventInput);
      if (!envelope) {
        internalErrors += 1;
        return null;
      }
      const offerRes = transport.offer(envelope);
      return {
        accepted: offerRes.accepted,
        event_id: envelope.event_id,
        producer_id: envelope.producer_id,
        producer_seq: envelope.producer_seq,
        droppedReason: offerRes.droppedReason,
      };
    } catch {
      internalErrors += 1;
      return null;
    }
  }

  function recordHttpRequest(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    try {
      const eventProjectId = resolveEventProjectId(input);
      const methodRaw = typeof input.method === "string" ? input.method.trim().toUpperCase() : "GET";
      const method = VALID_HTTP_METHODS.has(methodRaw) ? methodRaw : "GET";
      const urlRes = redactUrl(input.route ?? input.url ?? "/", {
        maxFieldBytes: config.maxFieldBytes,
      });
      const statusCode =
        Number.isInteger(input.status_code ?? input.statusCode) &&
        (input.status_code ?? input.statusCode) >= 100 &&
        (input.status_code ?? input.statusCode) <= 599
          ? (input.status_code ?? input.statusCode)
          : 200;

      const syntheticAllowed = allowsCategoryForProject(
        config.syntheticOptIn,
        "http_body",
        eventProjectId,
      );
      const bodyOmitted =
        syntheticAllowed && input.body_omitted === false ? false : true;

      const payload = {
        method,
        route: urlRes.route,
        status_code: statusCode,
        body_omitted: bodyOmitted,
        synthetic_payload_allowed: syntheticAllowed,
      };

      const rawHost = input.target_host ?? input.targetHost ?? urlRes.targetHost;
      const safeHost = sanitizeHost(rawHost);
      if (safeHost !== null) {
        payload.target_host = safeHost;
      }

      const rawRedactedNames = input.redacted_header_names ?? input.redactedHeaderNames;
      const redactedNamesSet = new Set();
      if (Array.isArray(rawRedactedNames)) {
        for (const n of rawRedactedNames) {
          redactedNamesSet.add(normalizeContractHeaderName(n));
        }
      }
      if (input.headers) {
        const hdrRes = redactHeaders(input.headers, { maxFieldBytes: config.maxFieldBytes });
        for (const n of hdrRes.redactedHeaderNames) {
          redactedNamesSet.add(n);
        }
      }
      if (redactedNamesSet.size > 0) {
        payload.redacted_header_names = Array.from(redactedNamesSet).sort().slice(0, 64);
      }

      return emitEvent({
        ...input,
        kind: "http.request",
        completeness:
          input.completeness ?? (urlRes.truncated ? "truncated" : "complete"),
        payload,
      });
    } catch {
      internalErrors += 1;
      return null;
    }
  }

  function recordDbQuery(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    try {
      const eventProjectId = resolveEventProjectId(input);
      const engine = VALID_DB_ENGINES.has(input.engine) ? input.engine : "postgres";
      const rawSql = String(input.statement_fingerprint ?? input.sql ?? "SELECT 1");
      const redactedSql = redactSqlLiteral(rawSql);
      const fpCapped = truncateUtf8Bytes(
        redactedSql.text.length > 0 ? redactedSql.text : "?",
        512,
      );
      const operation = VALID_DB_QUERY_OPS.has(input.operation)
        ? input.operation
        : inferSqlOperation(rawSql);

      const allowSqlParams = allowsCategoryForProject(
        config.syntheticOptIn,
        "sql_params",
        eventProjectId,
      );
      const paramsOmitted = allowSqlParams && input.params_omitted === false ? false : true;

      const payload = {
        engine,
        operation,
        statement_fingerprint: fpCapped.text,
        params_omitted: paramsOmitted,
      };

      if (typeof input.table === "string" && input.table.trim().length > 0) {
        payload.table = truncateUtf8Bytes(
          scrubInlineSecrets(input.table.trim()).text,
          128,
        ).text;
      }
      const rowCount = toSafeUint(input.row_count ?? input.rowCount, 0);
      if (rowCount !== null) {
        payload.row_count = rowCount;
      }

      const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
      const parentSpanId =
        input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

      return emitEvent({
        ...input,
        span_id: spanId,
        parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
        kind: "db.query",
        completeness: input.completeness ?? (fpCapped.truncated ? "truncated" : "complete"),
        payload,
      });
    } catch {
      internalErrors += 1;
      return null;
    }
  }

  function recordDbChange(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    try {
      const eventProjectId = resolveEventProjectId(input);
      const engine = VALID_DB_ENGINES.has(input.engine) ? input.engine : "postgres";
      const tableRaw = typeof input.table === "string" && input.table.trim().length > 0
        ? input.table.trim()
        : "unknown";
      const table = truncateUtf8Bytes(scrubInlineSecrets(tableRaw).text, 128).text || "unknown";
      const operation = VALID_DB_CHANGE_OPS.has(input.operation) ? input.operation : "update";

      let primaryKeyDigest;
      if (
        typeof input.primary_key_digest === "string" &&
        input.primary_key_digest.length > 0 &&
        input.primary_key_digest.length <= 128
      ) {
        primaryKeyDigest = input.primary_key_digest;
      } else {
        primaryKeyDigest = sha256Digest(input.primaryKey ?? input.primary_key ?? `${table}:unknown`);
      }

      const allowRowValues = allowsCategoryForProject(
        config.syntheticOptIn,
        "row_values",
        eventProjectId,
      );
      const valuesOmitted = allowRowValues && input.values_omitted === false ? false : true;

      const payload = {
        engine,
        table,
        operation,
        primary_key_digest: primaryKeyDigest,
        values_omitted: valuesOmitted,
      };

      const cols = input.changed_columns ?? input.changedColumns;
      if (Array.isArray(cols) && cols.length > 0) {
        payload.changed_columns = cols
          .filter((c) => typeof c === "string" && c.trim().length > 0)
          .slice(0, 256)
          .map((c) => truncateUtf8Bytes(scrubInlineSecrets(c.trim()).text, 128).text)
          .filter((c) => c.length > 0);
      }
      const rowCount = toSafeUint(input.row_count ?? input.rowCount, 1);
      if (rowCount !== null) {
        payload.row_count = rowCount;
      }

      const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
      const parentSpanId =
        input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

      return emitEvent({
        ...input,
        span_id: spanId,
        parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
        kind: "db.change",
        payload,
      });
    } catch {
      internalErrors += 1;
      return null;
    }
  }

  function recordRedisCommand(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    try {
      const eventProjectId = resolveEventProjectId(input);
      const rawCmd = String(input.command ?? "GET")
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9._-]/g, "_");
      const command = truncateUtf8Bytes(rawCmd.length > 0 ? rawCmd : "GET", 64).text || "GET";

      const allowRedisValue = allowsCategoryForProject(
        config.syntheticOptIn,
        "redis_value",
        eventProjectId,
      );
      const valueOmitted = allowRedisValue && input.value_omitted === false ? false : true;

      const payload = {
        command,
        value_omitted: valueOmitted,
      };

      const rawKey = input.key_pattern ?? input.key;
      if (typeof rawKey === "string" && rawKey.length > 0) {
        payload.key_pattern = normalizeRedisKeyPattern(rawKey).text;
      }

      const dbIndex = input.db_index ?? input.dbIndex;
      if (Number.isInteger(dbIndex) && dbIndex >= 0 && dbIndex <= 65535) {
        payload.db_index = dbIndex;
      }
      if (typeof input.hit === "boolean") {
        payload.hit = input.hit;
      }
      const pipeLen = toSafeUint(input.pipeline_length ?? input.pipelineLength, 1);
      if (pipeLen !== null) {
        payload.pipeline_length = pipeLen;
      }

      const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
      const parentSpanId =
        input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

      return emitEvent({
        ...input,
        span_id: spanId,
        parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
        kind: "redis.command",
        payload,
      });
    } catch {
      internalErrors += 1;
      return null;
    }
  }

  function recordJobExecution(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    try {
      const queueRaw = typeof input.queue === "string" && input.queue.trim().length > 0
        ? input.queue.trim()
        : "default";
      const jobNameRaw =
        typeof (input.job_name ?? input.jobName) === "string" &&
        (input.job_name ?? input.jobName).trim().length > 0
          ? (input.job_name ?? input.jobName).trim()
          : "anonymous_job";

      const status = VALID_JOB_STATUSES.has(input.status) ? input.status : "succeeded";
      const attemptNumber = toSafeUint(input.attempt_number ?? input.attemptNumber, 1) ?? 1;
      const maxAttempts = toSafeUint(input.max_attempts ?? input.maxAttempts, 1);

      const payload = {
        queue: truncateUtf8Bytes(scrubInlineSecrets(queueRaw).text, 128).text || "default",
        job_name: truncateUtf8Bytes(scrubInlineSecrets(jobNameRaw).text, 256).text || "job",
        status,
        attempt_number: attemptNumber,
      };
      if (maxAttempts !== null) {
        payload.max_attempts = maxAttempts;
      }

      const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
      const parentSpanId =
        input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

      return emitEvent({
        ...input,
        span_id: spanId,
        parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
        kind: "job.execution",
        payload,
      });
    } catch {
      internalErrors += 1;
      return null;
    }
  }

  function recordAiCall(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    try {
      const eventProjectId = resolveEventProjectId(input);
      const providerRaw =
        typeof input.provider === "string" && input.provider.trim().length > 0
          ? input.provider.trim()
          : "unknown";
      const modelRaw =
        typeof input.model === "string" && input.model.trim().length > 0
          ? input.model.trim()
          : "unknown";
      const priceSource = VALID_PRICE_SOURCES.has(input.price_source ?? input.priceSource)
        ? (input.price_source ?? input.priceSource)
        : "unknown";

      const allowAiContent = allowsCategoryForProject(
        config.syntheticOptIn,
        "ai_content",
        eventProjectId,
      );
      const promptOmitted = allowAiContent && input.prompt_omitted === false ? false : true;
      const outputOmitted = allowAiContent && input.output_omitted === false ? false : true;

      const payload = {
        provider: truncateUtf8Bytes(scrubInlineSecrets(providerRaw).text, 64).text || "unknown",
        model: truncateUtf8Bytes(scrubInlineSecrets(modelRaw).text, 128).text || "unknown",
        price_source: priceSource,
        prompt_omitted: promptOmitted,
        output_omitted: outputOmitted,
      };

      const inputTokens = toSafeUint(input.input_tokens ?? input.inputTokens, 0);
      if (inputTokens !== null) {
        payload.input_tokens = inputTokens;
      }
      const outputTokens = toSafeUint(input.output_tokens ?? input.outputTokens, 0);
      if (outputTokens !== null) {
        payload.output_tokens = outputTokens;
      }
      const cachedTokens = toSafeUint(input.cached_tokens ?? input.cachedTokens, 0);
      if (cachedTokens !== null) {
        payload.cached_tokens = cachedTokens;
      }
      const costNanoUsd = toDecimalU64(input.cost_nano_usd ?? input.costNanoUsd);
      if (costNanoUsd !== null) {
        payload.cost_nano_usd = costNanoUsd;
      }

      const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
      const parentSpanId =
        input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

      return emitEvent({
        ...input,
        span_id: spanId,
        parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
        kind: "ai.call",
        payload,
      });
    } catch {
      internalErrors += 1;
      return null;
    }
  }

  function recordError(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    try {
      const errObj = input instanceof Error ? input : input.error instanceof Error ? input.error : null;
      const meta = input instanceof Error ? {} : input;

      const rawType = meta.error_type ?? meta.errorType ?? errObj?.name ?? "Error";
      const errorType =
        truncateUtf8Bytes(scrubInlineSecrets(String(rawType)).text, 256).text || "Error";

      const rawMessage = meta.message ?? meta.message_redacted ?? errObj?.message ?? null;
      const redactedMsg =
        rawMessage !== null && rawMessage !== undefined
          ? redactErrorText(String(rawMessage), { maxBytes: 512 })
          : null;

      const rawTopFrame = meta.top_frame ?? meta.topFrame ?? extractTopFrame(errObj?.stack ?? meta.stack);
      const topFrame =
        typeof rawTopFrame === "string" && rawTopFrame.length > 0
          ? truncateUtf8Bytes(scrubLocalPaths(scrubInlineSecrets(rawTopFrame).text).text, 512).text
          : null;

      const fingerprintRaw = meta.fingerprint;
      const fingerprint =
        typeof fingerprintRaw === "string" && fingerprintRaw.length > 0
          ? truncateUtf8Bytes(scrubInlineSecrets(fingerprintRaw).text, 128).text
          : sha256Digest(`${errorType}:${topFrame ?? ""}`);

      const payload = {
        error_type: errorType,
        fingerprint,
        handled: typeof meta.handled === "boolean" ? meta.handled : true,
      };
      if (redactedMsg !== null) {
        payload.message_redacted = redactedMsg.text;
      }
      if (topFrame !== null) {
        payload.top_frame = topFrame;
      }

      const spanId = isValidSpanId(meta.span_id) ? meta.span_id : generateSpanId();
      const parentSpanId =
        meta.parent_span_id !== undefined ? meta.parent_span_id : contextStore.get()?.span_id;

      return emitEvent({
        ...meta,
        span_id: spanId,
        parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
        kind: "error.exception",
        completeness: meta.completeness ?? (redactedMsg?.truncated ? "truncated" : "complete"),
        payload,
      });
    } catch {
      internalErrors += 1;
      return null;
    }
  }

  function recordCheckInvariant(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    try {
      const checkNameRaw =
        typeof (input.check_name ?? input.checkName) === "string" &&
        (input.check_name ?? input.checkName).trim().length > 0
          ? (input.check_name ?? input.checkName).trim()
          : "unnamed_check";
      const checkKind = VALID_CHECK_KINDS.has(input.check_kind ?? input.checkKind)
        ? (input.check_kind ?? input.checkKind)
        : "generic";
      const targetKeyRaw =
        typeof (input.target_key ?? input.targetKey) === "string" &&
        (input.target_key ?? input.targetKey).trim().length > 0
          ? (input.target_key ?? input.targetKey).trim()
          : "unknown";
      let outcome = VALID_CHECK_OUTCOMES.has(input.outcome) ? input.outcome : "inconclusive";

      const beforeObserved = Boolean(input.before_observed ?? input.beforeObserved);
      const afterObserved = Boolean(input.after_observed ?? input.afterObserved);

      const rawBeforeDigest = input.before_digest ?? input.beforeDigest;
      const rawAfterDigest = input.after_digest ?? input.afterDigest;
      const beforeDigest =
        typeof rawBeforeDigest === "string" && SHA256_DIGEST_RE.test(rawBeforeDigest)
          ? rawBeforeDigest
          : null;
      const afterDigest =
        typeof rawAfterDigest === "string" && SHA256_DIGEST_RE.test(rawAfterDigest)
          ? rawAfterDigest
          : null;

      // Preserve semantic invariants: row_unchanged + passed requires both reads and matching digests.
      if (checkKind === "row_unchanged" && outcome === "passed") {
        if (!beforeObserved || !afterObserved) {
          outcome = "inconclusive";
        } else if (beforeDigest && afterDigest && beforeDigest !== afterDigest) {
          outcome = "failed";
        }
      }

      const payload = {
        check_name: truncateUtf8Bytes(scrubInlineSecrets(checkNameRaw).text, 128).text || "check",
        check_kind: checkKind,
        target_key:
          truncateUtf8Bytes(
            scrubLocalPaths(scrubInlineSecrets(targetKeyRaw).text).text,
            256,
          ).text || "unknown",
        outcome,
        before_observed: beforeObserved,
        after_observed: afterObserved,
      };
      if (beforeDigest !== null) {
        payload.before_digest = beforeDigest;
      }
      if (afterDigest !== null) {
        payload.after_digest = afterDigest;
      }
      if (typeof input.reason === "string") {
        payload.reason = redactErrorText(input.reason, { maxBytes: 512 }).text;
      }

      return emitEvent({
        ...input,
        kind: "check.invariant",
        evidence_source: input.evidence_source ?? "explicit_check",
        payload,
      });
    } catch {
      internalErrors += 1;
      return null;
    }
  }

  function stats() {
    return {
      ...transport.stats(),
      processRunId,
      internalErrors,
    };
  }

  function restartWorkerForTest(overrides = {}) {
    const nextOpts = { ...originalOpts, ...overrides };
    // Always mint a fresh producer_id on worker restart unless explicitly supplied in overrides.
    if (!Object.prototype.hasOwnProperty.call(overrides, "producerId")) {
      delete nextOpts.producerId;
    }
    if (!Object.prototype.hasOwnProperty.call(overrides, "processRunId")) {
      delete nextOpts.processRunId;
    }
    return createDevToolsClient(nextOpts, env);
  }

  const client = {
    mode: config.mode,
    producerId,
    processRunId,
    config: safeConfigSnapshot(),
    emitEvent,
    recordHttpRequest,
    recordDbQuery,
    recordDbChange,
    recordRedisCommand,
    recordJobExecution,
    recordAiCall,
    recordError,
    recordCheckInvariant,
    wrapHttpHandler(handler, handlerOpts) {
      return wrapHttpHandler(client, handler, handlerOpts);
    },
    instrumentedFetch(input, init, fetchOpts) {
      return instrumentedFetch(client, input, init, fetchOpts);
    },
    withContext,
    getContext,
    stats,
    flush(timeoutMs) {
      return transport.flush(timeoutMs);
    },
    shutdown(timeoutMs) {
      return transport.shutdown(timeoutMs);
    },
    restartWorkerForTest,
  };

  return client;
}
