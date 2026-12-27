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
  sanitizeDbColumnValues,
  sanitizeHost,
  sanitizeHttpHeaderEntries,
  sanitizeHttpRedirectHops,
  sanitizeHttpStreamEvents,
  sanitizeStructuredPreview,
  scrubEmbeddedUrls,
  scrubInlineSecrets,
  scrubLocalPaths,
  truncateUtf8Bytes,
} from "./redact.mjs";
import { createTransport, nowUnixNs } from "./transport.mjs";

const DB_KINDS = new Set(["db.query", "db.change", "db.snapshot_diff", "db.tx"]);
const VALID_EVENT_KINDS = new Set([
  "http.request",
  "db.query",
  "db.change",
  "db.snapshot_diff",
  "db.tx",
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
const VALID_REPLAY_MODES = new Set(["dry_run", "synthetic_session", "isolated_fork"]);
const VALID_REPLAY_STATUSES = new Set(["started", "succeeded", "failed", "blocked"]);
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
const VALID_HTTP_DIRECTIONS = new Set(["inbound", "outbound"]);
const VALID_HTTP_OUTCOMES = new Set([
  "completed",
  "client_aborted",
  "handler_error",
  "connection_error",
  "timeout",
  "redirected",
]);
const VALID_HTTP_STREAM_PROTOCOLS = new Set(["sse", "chunked", "other"]);
const VALID_HTTP_PERSISTENCE_OUTCOMES = new Set(["committed", "rolled_back", "unknown", "none"]);
const VALID_DB_TX_OUTCOMES = new Set([
  "committed",
  "rolled_back",
  "aborted",
  "ambiguous_commit",
  "committed_journal_missing",
]);
const VALID_DB_SAVEPOINT_ACTIONS = new Set(["savepoint", "release", "rollback_to"]);
const VALID_DB_TABLE_CAPTURE_MODES = new Set([
  "tx_journal",
  "sqlite_changeset",
  "temp_trigger",
  "snapshot_diff",
  "statement_only",
  "unsupported",
]);
const VALID_DB_COVERAGE_COMPLETENESS = new Set(["complete", "partial", "unsupported"]);
const VALID_DB_CHANGE_CAPTURE_MODES = new Set([
  "tx_journal",
  "sqlite_changeset",
  "temp_trigger",
  "snapshot_diff",
]);
const HTTP_ALLOW_NULL_STATUS_OUTCOMES = new Set([
  "client_aborted",
  "handler_error",
  "connection_error",
  "timeout",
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

function scrubTextField(raw, maxBytes, fallback = "") {
  const urlClean = scrubEmbeddedUrls(String(raw ?? "")).text;
  const scrubbed = scrubLocalPaths(scrubInlineSecrets(urlClean).text).text;
  const capped = truncateUtf8Bytes(scrubbed, maxBytes);
  return {
    text: capped.text.length > 0 ? capped.text : fallback,
    truncated: capped.truncated,
  };
}

function sanitizeLinks(rawLinks, envelopeSelf) {
  if (!Array.isArray(rawLinks) || rawLinks.length === 0) {
    return undefined;
  }
  const out = [];
  for (const item of rawLinks) {
    if (!item || typeof item !== "object" || !VALID_LINK_KINDS.has(item.kind)) {
      continue;
    }
    const isReplayOf = item.kind === "replay_of";
    const clean = { kind: item.kind };
    let hasTarget = false;
    if (
      isValidTraceId(item.trace_id) &&
      (!isReplayOf || item.trace_id !== envelopeSelf?.trace_id)
    ) {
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
      if (!isValidOpaqueId(item[key])) {
        continue;
      }
      if (
        isReplayOf &&
        ((key === "run_id" && item[key] === envelopeSelf?.run_id) ||
          (key === "request_id" && item[key] === envelopeSelf?.request_id) ||
          (key === "event_id" && item[key] === envelopeSelf?.event_id))
      ) {
        continue;
      }
      clean[key] = item[key];
      hasTarget = true;
    }
    if (typeof item.label === "string" && item.label.length > 0) {
      const safeLabel = scrubTextField(item.label, 128).text;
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
      const carrier = scrubTextField(c.carrier ?? "", 64).text;
      const value = scrubTextField(c.value ?? "", 256).text;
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
      return scrubTextField(trimmed, 512).text;
    }
  }
  return null;
}

function sanitizeTableCoverageItem(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const table = scrubTextField(raw.table ?? "", 128).text;
  if (table.length === 0) {
    return null;
  }
  const captureMode = VALID_DB_TABLE_CAPTURE_MODES.has(raw.capture_mode)
    ? raw.capture_mode
    : "unsupported";
  const completeness = VALID_DB_COVERAGE_COMPLETENESS.has(raw.completeness)
    ? raw.completeness
    : "unsupported";
  const out = {
    table,
    capture_mode: captureMode,
    completeness,
  };
  if (typeof raw.reason === "string") {
    out.reason = redactErrorText(raw.reason, { maxBytes: 256 }).text;
  }
  return out;
}

/**
 * Shared default-deny payload sanitizer enforced at the emitEvent() boundary
 * for ALL 12 event kinds (including Phase 3 HTTP and DB extensions). Strips
 * non-schema fields and redacts credentials, URL query strings/userinfo, SQL
 * literals, Redis values/tokens, AI content, Postgres DETAIL/STATEMENT clauses,
 * inline secrets, and local paths.
 */
function sanitizePayloadForKind(kind, rawPayload, eventProjectId, config) {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return null;
  }

  let truncated = false;

  switch (kind) {
    case "http.request": {
      const methodRaw =
        typeof rawPayload.method === "string" ? rawPayload.method.trim().toUpperCase() : "GET";
      const method = VALID_HTTP_METHODS.has(methodRaw) ? methodRaw : "GET";
      const urlRes = redactUrl(rawPayload.route ?? rawPayload.url ?? "/", {
        maxFieldBytes: config.maxFieldBytes,
      });
      if (urlRes.truncated) {
        truncated = true;
      }

      const outcome = VALID_HTTP_OUTCOMES.has(rawPayload.outcome) ? rawPayload.outcome : null;
      const rawStatus = rawPayload.status_code ?? rawPayload.statusCode;
      let statusCode;
      if (Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
        statusCode = rawStatus;
      } else if (outcome !== null && HTTP_ALLOW_NULL_STATUS_OUTCOMES.has(outcome)) {
        statusCode = null;
      } else {
        statusCode = 200;
      }

      const syntheticAllowed = allowsCategoryForProject(
        config.syntheticOptIn,
        "http_body",
        eventProjectId,
      );
      const bodyOmitted = syntheticAllowed && rawPayload.body_omitted === false ? false : true;

      const payload = {
        method,
        route: urlRes.route,
        status_code: statusCode,
        body_omitted: bodyOmitted,
        synthetic_payload_allowed: syntheticAllowed,
      };

      const rawHost = rawPayload.target_host ?? rawPayload.targetHost ?? urlRes.targetHost;
      const safeHost = sanitizeHost(rawHost);
      if (safeHost !== null) {
        payload.target_host = safeHost;
      }

      const nameSet = new Set();
      const rawNames = rawPayload.redacted_header_names ?? rawPayload.redactedHeaderNames;
      if (Array.isArray(rawNames)) {
        for (const n of rawNames) {
          nameSet.add(normalizeContractHeaderName(n));
        }
      }
      if (rawPayload.headers) {
        for (const n of redactHeaders(rawPayload.headers, { maxFieldBytes: config.maxFieldBytes })
          .redactedHeaderNames) {
          nameSet.add(n);
        }
      }

      if (VALID_HTTP_DIRECTIONS.has(rawPayload.direction)) {
        payload.direction = rawPayload.direction;
      }
      if (outcome !== null) {
        payload.outcome = outcome;
      }
      if (typeof rawPayload.error_code === "string" && rawPayload.error_code.trim().length > 0) {
        const ec = scrubTextField(rawPayload.error_code.trim(), 128);
        if (ec.text.length > 0) {
          payload.error_code = ec.text;
        }
      }
      const rawErrMsg = rawPayload.error_message_redacted ?? rawPayload.errorMessage;
      if (typeof rawErrMsg === "string") {
        const em = redactErrorText(rawErrMsg, { maxBytes: 512 });
        payload.error_message_redacted = em.text;
        if (em.truncated) {
          truncated = true;
        }
      }

      if (rawPayload.request_headers !== undefined) {
        const reqH = sanitizeHttpHeaderEntries(rawPayload.request_headers);
        if (reqH.truncated) {
          truncated = true;
        }
        for (const n of reqH.redactedHeaderNames) {
          nameSet.add(n);
        }
        if (reqH.entries.length > 0) {
          payload.request_headers = reqH.entries;
        }
      }
      if (rawPayload.response_headers !== undefined) {
        const resH = sanitizeHttpHeaderEntries(rawPayload.response_headers);
        if (resH.truncated) {
          truncated = true;
        }
        for (const n of resH.redactedHeaderNames) {
          nameSet.add(n);
        }
        if (resH.entries.length > 0) {
          payload.response_headers = resH.entries;
        }
      }

      if (nameSet.size > 0) {
        payload.redacted_header_names = Array.from(nameSet).sort().slice(0, 64);
      }

      let reqBodyOmitted = bodyOmitted;
      if (typeof rawPayload.request_body_omitted === "boolean") {
        reqBodyOmitted = syntheticAllowed && !bodyOmitted ? rawPayload.request_body_omitted : true;
        payload.request_body_omitted = reqBodyOmitted;
      } else if (!syntheticAllowed && rawPayload.request_body_preview !== undefined) {
        reqBodyOmitted = true;
        payload.request_body_omitted = true;
      }
      let resBodyOmitted = bodyOmitted;
      if (typeof rawPayload.response_body_omitted === "boolean") {
        resBodyOmitted = syntheticAllowed && !bodyOmitted ? rawPayload.response_body_omitted : true;
        payload.response_body_omitted = resBodyOmitted;
      } else if (!syntheticAllowed && rawPayload.response_body_preview !== undefined) {
        resBodyOmitted = true;
        payload.response_body_omitted = true;
      }

      if (typeof rawPayload.request_body_truncated === "boolean") {
        payload.request_body_truncated = rawPayload.request_body_truncated;
      }
      if (typeof rawPayload.response_body_truncated === "boolean") {
        payload.response_body_truncated = rawPayload.response_body_truncated;
      }
      const reqBytes = toSafeUint(rawPayload.request_body_bytes, 0);
      if (reqBytes !== null) {
        payload.request_body_bytes = reqBytes;
      }
      const resBytes = toSafeUint(rawPayload.response_body_bytes, 0);
      if (resBytes !== null) {
        payload.response_body_bytes = resBytes;
      }
      if (typeof rawPayload.request_content_type === "string" && rawPayload.request_content_type.trim().length > 0) {
        const ct = scrubTextField(rawPayload.request_content_type.trim(), 256);
        if (ct.text.length > 0) {
          payload.request_content_type = ct.text;
        }
      }
      if (typeof rawPayload.response_content_type === "string" && rawPayload.response_content_type.trim().length > 0) {
        const ct = scrubTextField(rawPayload.response_content_type.trim(), 256);
        if (ct.text.length > 0) {
          payload.response_content_type = ct.text;
        }
      }
      if (typeof rawPayload.request_content_encoding === "string" && rawPayload.request_content_encoding.trim().length > 0) {
        const ce = scrubTextField(rawPayload.request_content_encoding.trim(), 64);
        if (ce.text.length > 0) {
          payload.request_content_encoding = ce.text;
        }
      }
      if (typeof rawPayload.response_content_encoding === "string" && rawPayload.response_content_encoding.trim().length > 0) {
        const ce = scrubTextField(rawPayload.response_content_encoding.trim(), 64);
        if (ce.text.length > 0) {
          payload.response_content_encoding = ce.text;
        }
      }
      if (typeof rawPayload.request_is_binary === "boolean") {
        payload.request_is_binary = rawPayload.request_is_binary;
      }
      if (typeof rawPayload.response_is_binary === "boolean") {
        payload.response_is_binary = rawPayload.response_is_binary;
      }

      if (
        syntheticAllowed &&
        !bodyOmitted &&
        !reqBodyOmitted &&
        payload.request_is_binary !== true &&
        typeof rawPayload.request_body_preview === "string"
      ) {
        const bp = sanitizeStructuredPreview(rawPayload.request_body_preview, {
          maxBytes: 4096,
          contentType: payload.request_content_type,
        });
        if (bp.omitted) {
          reqBodyOmitted = true;
          payload.request_body_omitted = true;
        } else {
          payload.request_body_preview = bp.text;
          if (bp.truncated) {
            payload.request_body_truncated = true;
            truncated = true;
          }
        }
      }
      if (
        syntheticAllowed &&
        !bodyOmitted &&
        !resBodyOmitted &&
        payload.response_is_binary !== true &&
        typeof rawPayload.response_body_preview === "string"
      ) {
        const bp = sanitizeStructuredPreview(rawPayload.response_body_preview, {
          maxBytes: 4096,
          contentType: payload.response_content_type,
        });
        if (bp.omitted) {
          resBodyOmitted = true;
          payload.response_body_omitted = true;
        } else {
          payload.response_body_preview = bp.text;
          if (bp.truncated) {
            payload.response_body_truncated = true;
            truncated = true;
          }
        }
      }

      if (typeof rawPayload.streaming === "boolean") {
        payload.streaming = rawPayload.streaming;
      }
      if (VALID_HTTP_STREAM_PROTOCOLS.has(rawPayload.stream_protocol)) {
        payload.stream_protocol = rawPayload.stream_protocol;
      }
      const streamCount = toSafeUint(rawPayload.stream_event_count, 0);
      if (streamCount !== null) {
        payload.stream_event_count = streamCount;
      }
      const streamBytes = toSafeUint(rawPayload.stream_bytes_captured, 0);
      if (streamBytes !== null) {
        payload.stream_bytes_captured = streamBytes;
      }
      let streamTruncated =
        typeof rawPayload.stream_truncated === "boolean" ? rawPayload.stream_truncated : undefined;
      if (Array.isArray(rawPayload.stream_events)) {
        const sevRes = sanitizeHttpStreamEvents(rawPayload.stream_events, {
          allowPreview: syntheticAllowed && !bodyOmitted && !resBodyOmitted,
        });
        if (sevRes.truncated) {
          streamTruncated = true;
          truncated = true;
        }
        if (sevRes.events.length > 0) {
          payload.stream_events = sevRes.events;
        }
      }
      if (streamTruncated !== undefined) {
        payload.stream_truncated = streamTruncated;
      }

      if (Array.isArray(rawPayload.redirect_hops)) {
        const hopsRes = sanitizeHttpRedirectHops(rawPayload.redirect_hops);
        if (hopsRes.truncated) {
          truncated = true;
        }
        if (hopsRes.hops.length > 0) {
          payload.redirect_hops = hopsRes.hops;
        }
      }

      const firstByteNs = toDecimalU64(rawPayload.first_byte_ns);
      let lastByteNs = toDecimalU64(rawPayload.last_byte_ns);
      if (firstByteNs !== null) {
        payload.first_byte_ns = firstByteNs;
        if (lastByteNs !== null && BigInt(lastByteNs) < BigInt(firstByteNs)) {
          lastByteNs = firstByteNs;
        }
      }
      if (lastByteNs !== null) {
        payload.last_byte_ns = lastByteNs;
      }
      const handlerDurNs = toDecimalU64(rawPayload.handler_duration_ns);
      if (handlerDurNs !== null) {
        payload.handler_duration_ns = handlerDurNs;
      }
      if (VALID_HTTP_PERSISTENCE_OUTCOMES.has(rawPayload.persistence_outcome)) {
        payload.persistence_outcome = rawPayload.persistence_outcome;
      }

      return { payload, truncated };
    }

    case "db.tx": {
      const engine = VALID_DB_ENGINES.has(rawPayload.engine) ? rawPayload.engine : "postgres";
      const txId = isValidOpaqueId(rawPayload.tx_id)
        ? rawPayload.tx_id
        : generateOpaqueId("tx", 8);
      const connectionId = isValidOpaqueId(rawPayload.connection_id)
        ? rawPayload.connection_id
        : generateOpaqueId("conn", 8);
      const outcome = VALID_DB_TX_OUTCOMES.has(rawPayload.outcome)
        ? rawPayload.outcome
        : "committed";
      const statementCount = toSafeUint(rawPayload.statement_count, 0) ?? 0;

      const payload = {
        engine,
        tx_id: txId,
        connection_id: connectionId,
        outcome,
        autocommit: Boolean(rawPayload.autocommit),
        statement_count: statementCount,
      };
      if (typeof rawPayload.deferred_constraint_failed === "boolean") {
        payload.deferred_constraint_failed = rawPayload.deferred_constraint_failed;
      }
      if (typeof rawPayload.pool_reused_connection === "boolean") {
        payload.pool_reused_connection = rawPayload.pool_reused_connection;
      }
      const svBefore = toSafeUint(rawPayload.schema_version_before, 0);
      if (svBefore !== null) {
        payload.schema_version_before = svBefore;
      }
      const svAfter = toSafeUint(rawPayload.schema_version_after, 0);
      if (svAfter !== null) {
        payload.schema_version_after = svAfter;
      }
      if (Array.isArray(rawPayload.savepoints)) {
        const sps = [];
        for (const sp of rawPayload.savepoints) {
          if (sps.length >= 64) {
            truncated = true;
            break;
          }
          if (!sp || typeof sp !== "object") {
            continue;
          }
          const name = scrubTextField(sp.name ?? "", 128).text;
          if (name.length === 0) {
            continue;
          }
          const action = VALID_DB_SAVEPOINT_ACTIONS.has(sp.action) ? sp.action : "savepoint";
          sps.push({
            name,
            ordinal: toSafeUint(sp.ordinal, 0) ?? sps.length,
            action,
            depth: toSafeUint(sp.depth, 0) ?? 0,
          });
        }
        if (sps.length > 0) {
          payload.savepoints = sps;
        }
      }
      let truncCov = Boolean(rawPayload.truncated_table_coverage);
      if (Array.isArray(rawPayload.table_coverage)) {
        const covs = [];
        for (const tc of rawPayload.table_coverage) {
          if (covs.length >= 64) {
            truncCov = true;
            truncated = true;
            break;
          }
          const cleanTc = sanitizeTableCoverageItem(tc);
          if (cleanTc !== null) {
            covs.push(cleanTc);
          }
        }
        if (covs.length > 0) {
          payload.table_coverage = covs;
        }
      }
      if (truncCov || typeof rawPayload.truncated_table_coverage === "boolean") {
        payload.truncated_table_coverage = truncCov;
      }
      const affected = toSafeUint(rawPayload.affected_row_count, 0);
      if (affected !== null) {
        payload.affected_row_count = affected;
      }
      const durNs = toDecimalU64(rawPayload.duration_ns);
      if (durNs !== null) {
        payload.duration_ns = durNs;
      }
      if (typeof rawPayload.has_truncate === "boolean") {
        payload.has_truncate = rawPayload.has_truncate;
      }
      if (typeof rawPayload.journal_vs_session_disagreement === "boolean") {
        payload.journal_vs_session_disagreement = rawPayload.journal_vs_session_disagreement;
      }
      if (typeof rawPayload.disagreement_summary === "string") {
        const ds = redactErrorText(rawPayload.disagreement_summary, { maxBytes: 512 });
        payload.disagreement_summary = ds.text;
        if (ds.truncated) {
          truncated = true;
        }
      }
      return { payload, truncated };
    }

    case "db.query": {
      const engine = VALID_DB_ENGINES.has(rawPayload.engine) ? rawPayload.engine : "postgres";
      const dialectHint =
        typeof rawPayload.engine === "string" && rawPayload.engine.trim().length > 0
          ? rawPayload.engine.trim().toLowerCase()
          : engine;
      const rawSql = String(rawPayload.statement_fingerprint ?? rawPayload.sql ?? "SELECT 1");
      const redSql = redactSqlLiteral(rawSql, { engine: dialectHint });
      const pathClean = scrubLocalPaths(redSql.text).text;
      const fpCapped = truncateUtf8Bytes(pathClean.length > 0 ? pathClean : "?", 512);
      if (fpCapped.truncated) {
        truncated = true;
      }
      const operation = VALID_DB_QUERY_OPS.has(rawPayload.operation)
        ? rawPayload.operation
        : inferSqlOperation(rawSql);

      const allowSqlParams = allowsCategoryForProject(
        config.syntheticOptIn,
        "sql_params",
        eventProjectId,
      );
      const paramsOmitted = allowSqlParams && rawPayload.params_omitted === false ? false : true;

      const payload = {
        engine,
        operation,
        statement_fingerprint: fpCapped.text,
        params_omitted: paramsOmitted,
      };

      if (typeof rawPayload.table === "string" && rawPayload.table.trim().length > 0) {
        const tbl = scrubTextField(rawPayload.table.trim(), 128);
        if (tbl.text.length > 0) {
          payload.table = tbl.text;
        }
      }
      const rowCount = toSafeUint(rawPayload.row_count ?? rawPayload.rowCount, 0);
      if (rowCount !== null) {
        payload.row_count = rowCount;
      }
      if (isValidOpaqueId(rawPayload.tx_id)) {
        payload.tx_id = rawPayload.tx_id;
      }
      if (isValidOpaqueId(rawPayload.connection_id)) {
        payload.connection_id = rawPayload.connection_id;
      }
      if (typeof rawPayload.savepoint_name === "string" && rawPayload.savepoint_name.trim().length > 0) {
        const sp = scrubTextField(rawPayload.savepoint_name.trim(), 128);
        if (sp.text.length > 0) {
          payload.savepoint_name = sp.text;
        }
      }
      const durNs = toDecimalU64(rawPayload.duration_ns);
      if (durNs !== null) {
        payload.duration_ns = durNs;
      }
      if (typeof rawPayload.autocommit === "boolean") {
        payload.autocommit = rawPayload.autocommit;
      }
      if (typeof rawPayload.statement_only === "boolean") {
        payload.statement_only = rawPayload.statement_only;
      }
      if (typeof rawPayload.is_truncate === "boolean") {
        payload.is_truncate = rawPayload.is_truncate;
      }
      if (typeof rawPayload.error_code === "string" && rawPayload.error_code.trim().length > 0) {
        const ec = scrubTextField(rawPayload.error_code.trim(), 128);
        if (ec.text.length > 0) {
          payload.error_code = ec.text;
        }
      }
      const rawErrMsg = rawPayload.error_message_redacted ?? rawPayload.errorMessage;
      if (typeof rawErrMsg === "string") {
        const em = redactErrorText(rawErrMsg, { maxBytes: 512 });
        payload.error_message_redacted = em.text;
        if (em.truncated) {
          truncated = true;
        }
      }

      return { payload, truncated };
    }

    case "db.change": {
      const engine = VALID_DB_ENGINES.has(rawPayload.engine) ? rawPayload.engine : "postgres";
      const table = scrubTextField(rawPayload.table ?? "unknown", 128, "unknown").text;
      const operation = VALID_DB_CHANGE_OPS.has(rawPayload.operation)
        ? rawPayload.operation
        : "update";

      let primaryKeyDigest;
      if (
        typeof rawPayload.primary_key_digest === "string" &&
        SHA256_DIGEST_RE.test(rawPayload.primary_key_digest)
      ) {
        primaryKeyDigest = rawPayload.primary_key_digest;
      } else if (
        typeof rawPayload.primary_key_digest === "string" &&
        rawPayload.primary_key_digest.length > 0
      ) {
        primaryKeyDigest = scrubTextField(
          rawPayload.primary_key_digest,
          128,
          sha256Digest(`${table}:unknown`),
        ).text;
      } else {
        primaryKeyDigest = sha256Digest(
          rawPayload.primaryKey ?? rawPayload.primary_key ?? `${table}:unknown`,
        );
      }

      const allowRowValues = allowsCategoryForProject(
        config.syntheticOptIn,
        "row_values",
        eventProjectId,
      );
      const valuesOmitted = allowRowValues && rawPayload.values_omitted === false ? false : true;

      const payload = {
        engine,
        table,
        operation,
        primary_key_digest: primaryKeyDigest,
        values_omitted: valuesOmitted,
      };

      const cols = rawPayload.changed_columns ?? rawPayload.changedColumns;
      if (Array.isArray(cols) && cols.length > 0) {
        payload.changed_columns = cols
          .filter((c) => typeof c === "string" && c.trim().length > 0)
          .slice(0, 256)
          .map((c) => scrubTextField(c.trim(), 128).text)
          .filter((c) => c.length > 0);
      }
      const rowCount = toSafeUint(rawPayload.row_count ?? rawPayload.rowCount, 1);
      if (rowCount !== null) {
        payload.row_count = rowCount;
      }
      if (isValidOpaqueId(rawPayload.tx_id)) {
        payload.tx_id = rawPayload.tx_id;
      }
      if (typeof rawPayload.savepoint_name === "string" && rawPayload.savepoint_name.trim().length > 0) {
        const sp = scrubTextField(rawPayload.savepoint_name.trim(), 128);
        if (sp.text.length > 0) {
          payload.savepoint_name = sp.text;
        }
      }
      if (VALID_DB_CHANGE_CAPTURE_MODES.has(rawPayload.capture_mode)) {
        payload.capture_mode = rawPayload.capture_mode;
      }
      if (typeof rawPayload.is_net_change === "boolean") {
        payload.is_net_change = rawPayload.is_net_change;
      }
      if (Array.isArray(rawPayload.primary_key_columns) && rawPayload.primary_key_columns.length > 0) {
        if (rawPayload.primary_key_columns.length > 32) {
          truncated = true;
        }
        payload.primary_key_columns = rawPayload.primary_key_columns
          .filter((c) => typeof c === "string" && c.trim().length > 0)
          .slice(0, 32)
          .map((c) => scrubTextField(c.trim(), 128).text)
          .filter((c) => c.length > 0);
      }
      if (typeof rawPayload.primary_key_changed === "boolean") {
        payload.primary_key_changed = rawPayload.primary_key_changed;
      }
      if (typeof rawPayload.old_primary_key_digest === "string" && rawPayload.old_primary_key_digest.length > 0) {
        payload.old_primary_key_digest = SHA256_DIGEST_RE.test(rawPayload.old_primary_key_digest)
          ? rawPayload.old_primary_key_digest
          : scrubTextField(rawPayload.old_primary_key_digest, 128).text;
      }
      if (typeof rawPayload.via_cascade_or_trigger === "boolean") {
        payload.via_cascade_or_trigger = rawPayload.via_cascade_or_trigger;
      }

      let approvedCols = [];
      if (Array.isArray(rawPayload.approved_columns) && rawPayload.approved_columns.length > 0) {
        if (rawPayload.approved_columns.length > 64) {
          truncated = true;
        }
        approvedCols = rawPayload.approved_columns
          .filter((c) => typeof c === "string" && c.trim().length > 0)
          .slice(0, 64)
          .map((c) => scrubTextField(c.trim(), 128).text)
          .filter((c) => c.length > 0);
        if (approvedCols.length > 0) {
          payload.approved_columns = approvedCols;
        }
      }
      if (Array.isArray(rawPayload.before_values)) {
        const bv = sanitizeDbColumnValues(rawPayload.before_values, approvedCols, {
          allowValues: allowRowValues && !valuesOmitted,
        });
        if (bv.truncated) {
          truncated = true;
        }
        if (bv.values.length > 0) {
          payload.before_values = bv.values;
        }
      }
      if (Array.isArray(rawPayload.after_values)) {
        const av = sanitizeDbColumnValues(rawPayload.after_values, approvedCols, {
          allowValues: allowRowValues && !valuesOmitted,
        });
        if (av.truncated) {
          truncated = true;
        }
        if (av.values.length > 0) {
          payload.after_values = av.values;
        }
      }

      return { payload, truncated };
    }

    case "db.snapshot_diff": {
      const engine = VALID_DB_ENGINES.has(rawPayload.engine) ? rawPayload.engine : "postgres";
      const beforeRef = isValidOpaqueId(rawPayload.before_ref)
        ? rawPayload.before_ref
        : generateOpaqueId("cp", 8);
      const afterRef = isValidOpaqueId(rawPayload.after_ref)
        ? rawPayload.after_ref
        : generateOpaqueId("cp", 8);
      const table = scrubTextField(rawPayload.table ?? "unknown", 128, "unknown").text;
      const allowRowValues = allowsCategoryForProject(
        config.syntheticOptIn,
        "row_values",
        eventProjectId,
      );
      const valuesOmitted = allowRowValues && rawPayload.values_omitted === false ? false : true;

      const payload = {
        engine,
        before_ref: beforeRef,
        after_ref: afterRef,
        table,
        rows_added: toSafeUint(rawPayload.rows_added, 0) ?? 0,
        rows_updated: toSafeUint(rawPayload.rows_updated, 0) ?? 0,
        rows_deleted: toSafeUint(rawPayload.rows_deleted, 0) ?? 0,
        values_omitted: valuesOmitted,
      };
      if (typeof rawPayload.causal_attribution_allowed === "boolean") {
        payload.causal_attribution_allowed = rawPayload.causal_attribution_allowed;
      }
      if (Array.isArray(rawPayload.coverage_notes) && rawPayload.coverage_notes.length > 0) {
        if (rawPayload.coverage_notes.length > 32) {
          truncated = true;
        }
        const notes = rawPayload.coverage_notes
          .filter((n) => typeof n === "string" && n.trim().length > 0)
          .slice(0, 32)
          .map((n) => redactErrorText(n.trim(), { maxBytes: 256 }).text)
          .filter((n) => n.length > 0);
        if (notes.length > 0) {
          payload.coverage_notes = notes;
        }
      }
      if (rawPayload.table_coverage && typeof rawPayload.table_coverage === "object") {
        const cleanTc = sanitizeTableCoverageItem(rawPayload.table_coverage);
        if (cleanTc !== null) {
          payload.table_coverage = cleanTc;
        }
      }
      if (typeof rawPayload.target_primary_key_digest === "string" && rawPayload.target_primary_key_digest.length > 0) {
        payload.target_primary_key_digest = SHA256_DIGEST_RE.test(rawPayload.target_primary_key_digest)
          ? rawPayload.target_primary_key_digest
          : scrubTextField(rawPayload.target_primary_key_digest, 128).text;
      }
      if (typeof rawPayload.unchanged_verified === "boolean") {
        const hasDiff =
          payload.rows_added > 0 || payload.rows_updated > 0 || payload.rows_deleted > 0;
        if (rawPayload.unchanged_verified && !payload.target_primary_key_digest && hasDiff) {
          payload.unchanged_verified = false;
        } else {
          payload.unchanged_verified = rawPayload.unchanged_verified;
        }
      }

      return { payload, truncated };
    }

    case "redis.command": {
      const rawCmd = String(rawPayload.command ?? "GET")
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9._-]/g, "_");
      const command = truncateUtf8Bytes(rawCmd.length > 0 ? rawCmd : "GET", 64).text || "GET";

      const allowRedisValue = allowsCategoryForProject(
        config.syntheticOptIn,
        "redis_value",
        eventProjectId,
      );
      const valueOmitted = allowRedisValue && rawPayload.value_omitted === false ? false : true;

      const payload = {
        command,
        value_omitted: valueOmitted,
      };

      const rawKey = rawPayload.key_pattern ?? rawPayload.key;
      if (typeof rawKey === "string" && rawKey.length > 0) {
        const normKey = normalizeRedisKeyPattern(rawKey);
        payload.key_pattern = normKey.text;
        if (normKey.truncated) {
          truncated = true;
        }
      }

      const dbIndex = rawPayload.db_index ?? rawPayload.dbIndex;
      if (Number.isInteger(dbIndex) && dbIndex >= 0 && dbIndex <= 65535) {
        payload.db_index = dbIndex;
      }
      if (typeof rawPayload.hit === "boolean") {
        payload.hit = rawPayload.hit;
      }
      const pipeLen = toSafeUint(rawPayload.pipeline_length ?? rawPayload.pipelineLength, 1);
      if (pipeLen !== null) {
        payload.pipeline_length = pipeLen;
      }

      return { payload, truncated };
    }

    case "job.execution": {
      const queue = scrubTextField(rawPayload.queue ?? "default", 128, "default").text;
      const jobName = scrubTextField(
        rawPayload.job_name ?? rawPayload.jobName ?? "anonymous_job",
        256,
        "anonymous_job",
      ).text;
      const status = VALID_JOB_STATUSES.has(rawPayload.status) ? rawPayload.status : "succeeded";
      const attemptNumber =
        toSafeUint(rawPayload.attempt_number ?? rawPayload.attemptNumber, 1) ?? 1;
      const maxAttempts = toSafeUint(rawPayload.max_attempts ?? rawPayload.maxAttempts, 1);

      const payload = {
        queue,
        job_name: jobName,
        status,
        attempt_number: attemptNumber,
      };
      if (maxAttempts !== null) {
        payload.max_attempts = maxAttempts;
      }

      return { payload, truncated };
    }

    case "ai.call": {
      const provider = scrubTextField(rawPayload.provider ?? "unknown", 64, "unknown").text;
      const model = scrubTextField(rawPayload.model ?? "unknown", 128, "unknown").text;
      const priceSource = VALID_PRICE_SOURCES.has(
        rawPayload.price_source ?? rawPayload.priceSource,
      )
        ? (rawPayload.price_source ?? rawPayload.priceSource)
        : "unknown";

      const allowAiContent = allowsCategoryForProject(
        config.syntheticOptIn,
        "ai_content",
        eventProjectId,
      );
      const promptOmitted = allowAiContent && rawPayload.prompt_omitted === false ? false : true;
      const outputOmitted = allowAiContent && rawPayload.output_omitted === false ? false : true;

      const payload = {
        provider,
        model,
        price_source: priceSource,
        prompt_omitted: promptOmitted,
        output_omitted: outputOmitted,
      };

      const inputTokens = toSafeUint(rawPayload.input_tokens ?? rawPayload.inputTokens, 0);
      if (inputTokens !== null) {
        payload.input_tokens = inputTokens;
      }
      const outputTokens = toSafeUint(rawPayload.output_tokens ?? rawPayload.outputTokens, 0);
      if (outputTokens !== null) {
        payload.output_tokens = outputTokens;
      }
      const cachedTokens = toSafeUint(rawPayload.cached_tokens ?? rawPayload.cachedTokens, 0);
      if (cachedTokens !== null) {
        payload.cached_tokens = cachedTokens;
      }
      const costNanoUsd = toDecimalU64(rawPayload.cost_nano_usd ?? rawPayload.costNanoUsd);
      if (costNanoUsd !== null) {
        payload.cost_nano_usd = costNanoUsd;
      }

      return { payload, truncated };
    }

    case "error.exception": {
      const errorType = scrubTextField(
        rawPayload.error_type ?? rawPayload.errorType ?? "Error",
        256,
        "Error",
      ).text;

      const rawMessage = rawPayload.message_redacted ?? rawPayload.message;
      const redactedMsg =
        typeof rawMessage === "string"
          ? redactErrorText(rawMessage, { maxBytes: 512 })
          : null;
      if (redactedMsg?.truncated) {
        truncated = true;
      }

      const rawTopFrame = rawPayload.top_frame ?? rawPayload.topFrame;
      const topFrame =
        typeof rawTopFrame === "string" && rawTopFrame.length > 0
          ? scrubTextField(rawTopFrame, 512).text
          : null;

      let fingerprint;
      if (
        typeof rawPayload.fingerprint === "string" &&
        SHA256_DIGEST_RE.test(rawPayload.fingerprint)
      ) {
        fingerprint = rawPayload.fingerprint;
      } else if (
        typeof rawPayload.fingerprint === "string" &&
        rawPayload.fingerprint.length > 0
      ) {
        fingerprint = scrubTextField(
          rawPayload.fingerprint,
          128,
          sha256Digest(`${errorType}:${topFrame ?? ""}`),
        ).text;
      } else {
        fingerprint = sha256Digest(`${errorType}:${topFrame ?? ""}`);
      }

      const payload = {
        error_type: errorType,
        fingerprint,
        handled: typeof rawPayload.handled === "boolean" ? rawPayload.handled : true,
      };
      if (redactedMsg !== null) {
        payload.message_redacted = redactedMsg.text;
      }
      if (topFrame !== null) {
        payload.top_frame = topFrame;
      }

      return { payload, truncated };
    }

    case "profiler.span": {
      const nameRes = scrubTextField(rawPayload.name ?? "span", 256, "span");
      if (nameRes.truncated) {
        truncated = true;
      }
      const category = scrubTextField(rawPayload.category ?? "app", 64, "app").text;
      const selfTimeNs = toDecimalU64(rawPayload.self_time_ns) ?? "0";
      const payload = {
        name: nameRes.text,
        category,
        self_time_ns: selfTimeNs,
      };
      const allocBytes = toDecimalU64(rawPayload.alloc_bytes);
      if (allocBytes !== null) {
        payload.alloc_bytes = allocBytes;
      }
      return { payload, truncated };
    }

    case "check.invariant": {
      const checkName = scrubTextField(
        rawPayload.check_name ?? rawPayload.checkName ?? "unnamed_check",
        128,
        "unnamed_check",
      ).text;
      const checkKind = VALID_CHECK_KINDS.has(rawPayload.check_kind ?? rawPayload.checkKind)
        ? (rawPayload.check_kind ?? rawPayload.checkKind)
        : "generic";
      const targetKey = scrubTextField(
        rawPayload.target_key ?? rawPayload.targetKey ?? "unknown",
        256,
        "unknown",
      ).text;
      let outcome = VALID_CHECK_OUTCOMES.has(rawPayload.outcome)
        ? rawPayload.outcome
        : "inconclusive";

      const beforeObserved = Boolean(rawPayload.before_observed ?? rawPayload.beforeObserved);
      const afterObserved = Boolean(rawPayload.after_observed ?? rawPayload.afterObserved);

      const rawBefore = rawPayload.before_digest ?? rawPayload.beforeDigest;
      const rawAfter = rawPayload.after_digest ?? rawPayload.afterDigest;
      const beforeDigest =
        typeof rawBefore === "string" && SHA256_DIGEST_RE.test(rawBefore) ? rawBefore : null;
      const afterDigest =
        typeof rawAfter === "string" && SHA256_DIGEST_RE.test(rawAfter) ? rawAfter : null;

      if (checkKind === "row_unchanged" && outcome === "passed") {
        if (!beforeObserved || !afterObserved) {
          outcome = "inconclusive";
        } else if (beforeDigest && afterDigest && beforeDigest !== afterDigest) {
          outcome = "failed";
        }
      }

      const payload = {
        check_name: checkName,
        check_kind: checkKind,
        target_key: targetKey,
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
      if (typeof rawPayload.reason === "string") {
        const redReason = redactErrorText(rawPayload.reason, { maxBytes: 512 });
        payload.reason = redReason.text;
        if (redReason.truncated) {
          truncated = true;
        }
      }

      return { payload, truncated };
    }

    case "replay.execution": {
      const replayMode = VALID_REPLAY_MODES.has(rawPayload.replay_mode)
        ? rawPayload.replay_mode
        : "dry_run";
      const status = VALID_REPLAY_STATUSES.has(rawPayload.status) ? rawPayload.status : "started";
      const payload = {
        replay_mode: replayMode,
        status,
        auth_token_class: "single_use_replay_token",
        synthetic_session_used: Boolean(rawPayload.synthetic_session_used),
      };
      if (typeof rawPayload.target_route === "string" && rawPayload.target_route.length > 0) {
        const routeRes = redactUrl(rawPayload.target_route, {
          maxFieldBytes: config.maxFieldBytes,
        });
        payload.target_route = routeRes.route;
        if (routeRes.truncated) {
          truncated = true;
        }
      }
      if (
        Number.isInteger(rawPayload.http_status_code) &&
        rawPayload.http_status_code >= 100 &&
        rawPayload.http_status_code <= 599
      ) {
        payload.http_status_code = rawPayload.http_status_code;
      }
      return { payload, truncated };
    }

    default:
      return null;
  }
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

  function runWithExactContext(snapshot, fn) {
    if (typeof fn !== "function") {
      throw new TypeError("runWithExactContext requires a callback function");
    }
    if (config.mode === "off") {
      return fn();
    }
    return contextStore.runExact(snapshot, fn);
  }

  function getContext() {
    if (config.mode === "off") {
      return null;
    }
    return contextStore.get();
  }

  function buildEnvelope(input) {
    if (!input || typeof input !== "object" || !VALID_EVENT_KINDS.has(input.kind)) {
      return null;
    }
    const ctx = contextStore.get();

    const conflicts = sanitizeCarrierConflicts(input.carrier_conflicts ?? ctx?.carrier_conflicts);
    const conflictedFields = new Set(conflicts ? conflicts.map((c) => c.field) : []);

    // Determine effective event project_id before sanitizing payload so project-scoped
    // synthetic opt-in checks use the exact same resolved project_id as the envelope.
    let resolvedProjectId = null;
    if (!conflictedFields.has("project_id")) {
      const candidateProj =
        input.project_id !== undefined
          ? input.project_id
          : ctx?.project_id !== undefined
            ? ctx.project_id
            : config.defaultProjectId;
      if (isValidOpaqueId(candidateProj)) {
        resolvedProjectId = candidateProj;
      }
    }

    let payloadForSanitize = input.payload;
    if (input.kind === "db.tx" && input.payload && typeof input.payload === "object") {
      payloadForSanitize = {
        ...input.payload,
        tx_id: input.payload.tx_id ?? input.tx_id ?? ctx?.tx_id,
        connection_id:
          input.payload.connection_id ?? input.connection_id ?? ctx?.connection_id,
      };
    }

    const sanitizedPayloadResult = sanitizePayloadForKind(
      input.kind,
      payloadForSanitize,
      resolvedProjectId,
      config,
    );
    if (!sanitizedPayloadResult) {
      return null;
    }

    const eventId = isValidOpaqueId(input.event_id) ? input.event_id : generateOpaqueId("evt", 12);
    const evidenceSource = VALID_EVIDENCE_SOURCES.has(input.evidence_source)
      ? input.evidence_source
      : "instrumented_span";
    let completeness = VALID_COMPLETENESS.has(input.completeness)
      ? input.completeness
      : "complete";
    if (sanitizedPayloadResult.truncated && completeness === "complete") {
      completeness = "truncated";
    }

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
      payload: sanitizedPayloadResult.payload,
    };

    if (DB_KINDS.has(input.kind)) {
      envelope.durability = VALID_DURABILITY.has(input.durability) ? input.durability : "unknown";
      if (
        input.kind === "db.tx" &&
        sanitizedPayloadResult.payload.outcome === "committed_journal_missing"
      ) {
        envelope.durability = "committed";
        if (envelope.completeness === "complete" || envelope.completeness === "unknown") {
          envelope.completeness = "partial";
        }
      }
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
      const safeTs = scrubTextField(tracestate, 512).text;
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
            : processRunId !== null
              ? processRunId
              : ctx?.process_run_id;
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
    if (input.kind === "db.tx") {
      envelope.tx_id = sanitizedPayloadResult.payload.tx_id;
      envelope.connection_id = sanitizedPayloadResult.payload.connection_id;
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

    const links = sanitizeLinks(input.links, envelope);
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
    return emitEvent({
      ...input,
      kind: "http.request",
      payload: {
        ...input,
        method: input.method,
        route: input.route ?? input.url ?? "/",
        status_code: input.status_code !== undefined ? input.status_code : input.statusCode,
        body_omitted: input.body_omitted,
        target_host: input.target_host ?? input.targetHost,
        redacted_header_names: input.redacted_header_names ?? input.redactedHeaderNames,
        headers: input.headers,
      },
    });
  }

  function recordDbTx(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    const ctx = contextStore.get();
    const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
    const parentSpanId =
      input.parent_span_id !== undefined ? input.parent_span_id : ctx?.span_id;
    const txId = input.tx_id ?? ctx?.tx_id;
    const connectionId = input.connection_id ?? ctx?.connection_id;

    return emitEvent({
      ...input,
      tx_id: txId,
      connection_id: connectionId,
      span_id: spanId,
      parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
      kind: "db.tx",
      payload: {
        ...input,
        engine: input.engine,
        tx_id: txId,
        connection_id: connectionId,
        outcome: input.outcome,
        autocommit: input.autocommit,
        statement_count: input.statement_count,
      },
    });
  }

  function recordDbQuery(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
    const parentSpanId =
      input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

    return emitEvent({
      ...input,
      span_id: spanId,
      parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
      kind: "db.query",
      payload: {
        ...input,
        engine: input.engine,
        operation: input.operation,
        statement_fingerprint: input.statement_fingerprint ?? input.sql ?? "SELECT 1",
        params_omitted: input.params_omitted,
        table: input.table,
        row_count: input.row_count ?? input.rowCount,
      },
    });
  }

  function recordDbChange(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
    const parentSpanId =
      input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

    return emitEvent({
      ...input,
      span_id: spanId,
      parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
      kind: "db.change",
      payload: {
        ...input,
        engine: input.engine,
        table: input.table,
        operation: input.operation,
        primary_key_digest: input.primary_key_digest,
        primaryKey: input.primaryKey ?? input.primary_key,
        values_omitted: input.values_omitted,
        changed_columns: input.changed_columns ?? input.changedColumns,
        row_count: input.row_count ?? input.rowCount,
      },
    });
  }

  function recordDbSnapshotDiff(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    return emitEvent({
      ...input,
      kind: "db.snapshot_diff",
      evidence_source: input.evidence_source ?? "snapshot_diff",
      payload: {
        ...input,
        engine: input.engine,
        before_ref: input.before_ref,
        after_ref: input.after_ref,
        table: input.table,
        rows_added: input.rows_added,
        rows_updated: input.rows_updated,
        rows_deleted: input.rows_deleted,
        values_omitted: input.values_omitted,
      },
    });
  }

  function recordRedisCommand(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
    const parentSpanId =
      input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

    return emitEvent({
      ...input,
      span_id: spanId,
      parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
      kind: "redis.command",
      payload: {
        command: input.command,
        value_omitted: input.value_omitted,
        key_pattern: input.key_pattern ?? input.key,
        db_index: input.db_index ?? input.dbIndex,
        hit: input.hit,
        pipeline_length: input.pipeline_length ?? input.pipelineLength,
      },
    });
  }

  function recordJobExecution(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
    const parentSpanId =
      input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

    return emitEvent({
      ...input,
      span_id: spanId,
      parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
      kind: "job.execution",
      payload: {
        queue: input.queue,
        job_name: input.job_name ?? input.jobName,
        status: input.status,
        attempt_number: input.attempt_number ?? input.attemptNumber,
        max_attempts: input.max_attempts ?? input.maxAttempts,
      },
    });
  }

  function recordAiCall(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    const spanId = isValidSpanId(input.span_id) ? input.span_id : generateSpanId();
    const parentSpanId =
      input.parent_span_id !== undefined ? input.parent_span_id : contextStore.get()?.span_id;

    return emitEvent({
      ...input,
      span_id: spanId,
      parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
      kind: "ai.call",
      payload: {
        provider: input.provider,
        model: input.model,
        price_source: input.price_source ?? input.priceSource,
        prompt_omitted: input.prompt_omitted,
        output_omitted: input.output_omitted,
        input_tokens: input.input_tokens ?? input.inputTokens,
        output_tokens: input.output_tokens ?? input.outputTokens,
        cached_tokens: input.cached_tokens ?? input.cachedTokens,
        cost_nano_usd: input.cost_nano_usd ?? input.costNanoUsd,
      },
    });
  }

  function recordError(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    const errObj =
      input instanceof Error ? input : input?.error instanceof Error ? input.error : null;
    const meta = input instanceof Error ? {} : input && typeof input === "object" ? input : {};

    const spanId = isValidSpanId(meta.span_id) ? meta.span_id : generateSpanId();
    const parentSpanId =
      meta.parent_span_id !== undefined ? meta.parent_span_id : contextStore.get()?.span_id;

    return emitEvent({
      ...meta,
      span_id: spanId,
      parent_span_id: parentSpanId !== spanId ? parentSpanId : null,
      kind: "error.exception",
      payload: {
        error_type: meta.error_type ?? meta.errorType ?? errObj?.name ?? "Error",
        fingerprint: meta.fingerprint,
        handled: meta.handled,
        message_redacted: meta.message ?? meta.message_redacted ?? errObj?.message ?? null,
        top_frame:
          meta.top_frame ?? meta.topFrame ?? extractTopFrame(errObj?.stack ?? meta.stack),
      },
    });
  }

  function recordCheckInvariant(input = {}) {
    if (config.mode === "off") {
      return null;
    }
    return emitEvent({
      ...input,
      kind: "check.invariant",
      evidence_source: input.evidence_source ?? "explicit_check",
      payload: {
        check_name: input.check_name ?? input.checkName,
        check_kind: input.check_kind ?? input.checkKind,
        target_key: input.target_key ?? input.targetKey,
        outcome: input.outcome,
        before_observed: input.before_observed ?? input.beforeObserved,
        after_observed: input.after_observed ?? input.afterObserved,
        before_digest: input.before_digest ?? input.beforeDigest,
        after_digest: input.after_digest ?? input.afterDigest,
        reason: input.reason,
      },
    });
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
    recordDbTx,
    recordDbQuery,
    recordDbChange,
    recordDbSnapshotDiff,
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
    runWithExactContext,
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
