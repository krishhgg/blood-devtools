import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import {
  DEFAULT_ALLOWED_FORWARD_HOSTS,
  OPAQUE_ID_RE,
  canonicalizeHostPattern,
} from "./config.mjs";
import { truncateUtf8Bytes } from "./redact.mjs";

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const TRACE_FLAGS_RE = /^[0-9a-f]{2}$/;
const ZERO_TRACE_ID = "00000000000000000000000000000000";
const ZERO_SPAN_ID = "0000000000000000";

export const CANONICAL_BDEV_HEADERS = Object.freeze([
  Object.freeze({ header: "x-bdev-project-id", field: "project_id" }),
  Object.freeze({ header: "x-bdev-worktree-id", field: "worktree_id" }),
  Object.freeze({ header: "x-bdev-preview-id", field: "preview_id" }),
  Object.freeze({ header: "x-bdev-group-id", field: "group_id" }),
  Object.freeze({ header: "x-bdev-service-id", field: "service_id" }),
  Object.freeze({ header: "x-bdev-scenario-id", field: "scenario_id" }),
  Object.freeze({ header: "x-bdev-checkpoint-id", field: "checkpoint_id" }),
  Object.freeze({ header: "x-bdev-fork-id", field: "fork_id" }),
  Object.freeze({ header: "x-bdev-verification-id", field: "verification_id" }),
  Object.freeze({ header: "x-bdev-run-id", field: "run_id" }),
  Object.freeze({ header: "x-bdev-process-run-id", field: "process_run_id" }),
  Object.freeze({ header: "x-bdev-action-id", field: "action_id" }),
  Object.freeze({ header: "x-bdev-request-id", field: "request_id" }),
  Object.freeze({ header: "x-bdev-replay-id", field: "replay_id" }),
  Object.freeze({ header: "x-bdev-attempt-id", field: "attempt_id" }),
]);

export const ALL_BDEV_HEADER_NAMES = Object.freeze(
  CANONICAL_BDEV_HEADERS.map((entry) => entry.header),
);

export const CARRIER_FIELDS = Object.freeze([
  "project_id",
  "worktree_id",
  "preview_id",
  "group_id",
  "service_id",
  "scenario_id",
  "checkpoint_id",
  "fork_id",
  "verification_id",
  "run_id",
  "process_run_id",
  "action_id",
  "request_id",
  "replay_id",
  "attempt_id",
  "trace_id",
  "span_id",
]);

const CARRIER_FIELD_SET = new Set(CARRIER_FIELDS);

const TRACESTATE_SHORT_KEYS = Object.freeze({
  p: "project_id",
  project_id: "project_id",
  w: "worktree_id",
  worktree_id: "worktree_id",
  pv: "preview_id",
  preview_id: "preview_id",
  g: "group_id",
  group_id: "group_id",
  sv: "service_id",
  service_id: "service_id",
  sc: "scenario_id",
  scenario_id: "scenario_id",
  cp: "checkpoint_id",
  checkpoint_id: "checkpoint_id",
  f: "fork_id",
  fork_id: "fork_id",
  vr: "verification_id",
  verification_id: "verification_id",
  r: "run_id",
  run_id: "run_id",
  pr: "process_run_id",
  process_run_id: "process_run_id",
  a: "action_id",
  action_id: "action_id",
  rq: "request_id",
  request_id: "request_id",
  rp: "replay_id",
  replay_id: "replay_id",
  at: "attempt_id",
  attempt_id: "attempt_id",
});

export function isValidTraceId(value) {
  return typeof value === "string" && TRACE_ID_RE.test(value) && value !== ZERO_TRACE_ID;
}

export function isValidSpanId(value) {
  return typeof value === "string" && SPAN_ID_RE.test(value) && value !== ZERO_SPAN_ID;
}

export function isValidTraceFlags(value) {
  return typeof value === "string" && TRACE_FLAGS_RE.test(value);
}

export function isValidOpaqueId(value) {
  return typeof value === "string" && OPAQUE_ID_RE.test(value);
}

export function generateTraceId() {
  for (let i = 0; i < 8; i += 1) {
    const candidate = randomBytes(16).toString("hex");
    if (candidate !== ZERO_TRACE_ID) {
      return candidate;
    }
  }
  return "00000000000000000000000000000001";
}

export function generateSpanId() {
  for (let i = 0; i < 8; i += 1) {
    const candidate = randomBytes(8).toString("hex");
    if (candidate !== ZERO_SPAN_ID) {
      return candidate;
    }
  }
  return "0000000000000001";
}

export function generateOpaqueId(prefix = "id", byteLength = 12) {
  const safePrefix = typeof prefix === "string" && /^[A-Za-z0-9][A-Za-z0-9._~-]{0,30}$/.test(prefix)
    ? prefix
    : "id";
  return `${safePrefix}_${randomBytes(byteLength).toString("hex")}`;
}

export function parseTraceparent(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length < 55 || trimmed.length > 256) {
    return null;
  }
  const parts = trimmed.split("-");
  if (parts.length < 4) {
    return null;
  }
  const [version, traceId, parentSpanId, traceFlags] = parts;
  if (!/^[0-9a-f]{2}$/.test(version) || version === "ff") {
    return null;
  }
  if (version === "00" && parts.length !== 4) {
    return null;
  }
  if (!isValidTraceId(traceId) || !isValidSpanId(parentSpanId) || !isValidTraceFlags(traceFlags)) {
    return null;
  }
  return {
    version,
    trace_id: traceId,
    parent_span_id: parentSpanId,
    trace_flags: traceFlags,
  };
}

export function formatTraceparent({ trace_id, span_id, trace_flags = "01" }) {
  if (!isValidTraceId(trace_id) || !isValidSpanId(span_id)) {
    return null;
  }
  const flags = isValidTraceFlags(trace_flags) ? trace_flags : "01";
  return `00-${trace_id}-${span_id}-${flags}`;
}

export function parseTracestate(raw) {
  if (typeof raw !== "string") {
    return { raw: null, claims: [] };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { raw: null, claims: [] };
  }
  const bounded = truncateUtf8Bytes(trimmed, 512).text;
  const claims = [];

  for (const member of bounded.split(",")) {
    const entry = member.trim();
    const eq = entry.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const vendor = entry.slice(0, eq).trim();
    const val = entry.slice(eq + 1).trim();
    if (vendor !== "bdev" || val.length === 0) {
      continue;
    }
    for (const pair of val.split(";")) {
      const p = pair.trim();
      const colon = p.indexOf(":");
      if (colon <= 0) {
        continue;
      }
      const shortKey = p.slice(0, colon).trim();
      const claimVal = p.slice(colon + 1).trim();
      const field = TRACESTATE_SHORT_KEYS[shortKey];
      if (field && isValidOpaqueId(claimVal)) {
        claims.push({ field, carrier: "tracestate", value: claimVal });
      }
    }
  }

  return { raw: bounded, claims };
}

function readHeaderValues(headers, targetLower) {
  if (!headers) {
    return [];
  }
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const v = headers.get(targetLower);
    return v === null ? [] : [v];
  }
  if (headers instanceof Map) {
    const out = [];
    for (const [k, v] of headers.entries()) {
      if (String(k).toLowerCase() === targetLower && v !== undefined && v !== null) {
        if (Array.isArray(v)) {
          out.push(...v.map(String));
        } else {
          out.push(String(v));
        }
      }
    }
    return out;
  }
  if (typeof headers === "object") {
    const out = [];
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === targetLower && v !== undefined && v !== null) {
        if (Array.isArray(v)) {
          out.push(...v.map(String));
        } else {
          out.push(String(v));
        }
      }
    }
    return out;
  }
  return [];
}

function isValidFieldValue(field, value) {
  if (field === "trace_id") {
    return isValidTraceId(value);
  }
  if (field === "span_id") {
    return isValidSpanId(value);
  }
  return isValidOpaqueId(value);
}

function addClaim(claimsByField, field, carrier, value) {
  if (!CARRIER_FIELD_SET.has(field)) {
    return;
  }
  if (!isValidFieldValue(field, value)) {
    return;
  }
  const safeCarrier = truncateUtf8Bytes(String(carrier || "unknown"), 64).text || "unknown";
  const safeValue = truncateUtf8Bytes(String(value), 256).text;
  if (!safeValue) {
    return;
  }
  let list = claimsByField.get(field);
  if (!list) {
    list = [];
    claimsByField.set(field, list);
  }
  list.push({ carrier: safeCarrier, value: safeValue });
}

function resolveClaimsMap(claimsByField) {
  const resolved = Object.create(null);
  const conflicts = [];

  for (const field of CARRIER_FIELDS) {
    const rawClaims = claimsByField.get(field);
    if (!rawClaims || rawClaims.length === 0) {
      continue;
    }

    const uniqueValues = new Set(rawClaims.map((c) => c.value));
    if (uniqueValues.size === 1) {
      resolved[field] = rawClaims[0].value;
      continue;
    }

    // Multiple distinct values: never silently pick a winner.
    resolved[field] = null;

    // Deduplicate identical (carrier, value) pairs and sort deterministically.
    const seenPair = new Set();
    const deduped = [];
    for (const claim of rawClaims) {
      const key = `${claim.carrier}\0${claim.value}`;
      if (!seenPair.has(key)) {
        seenPair.add(key);
        deduped.push(claim);
      }
    }
    deduped.sort((a, b) => {
      if (a.carrier !== b.carrier) {
        return a.carrier < b.carrier ? -1 : 1;
      }
      return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
    });

    if (deduped.length >= 2 && conflicts.length < 32) {
      conflicts.push({
        field,
        claims: deduped.slice(0, 16),
      });
    }
  }

  return { resolved, carrier_conflicts: conflicts };
}

/**
 * Extracts W3C traceparent, tracestate, and all 15 canonical x-bdev-* headers,
 * merging optional ambient/env carrier claims and surfacing disagreements in
 * `carrier_conflicts[]` without silently picking a winner.
 */
export function extractContextFromHeaders(headers, options = {}) {
  const claimsByField = new Map();

  // 1. Parse W3C traceparent (may contain multiple values if duplicate headers arrived).
  const traceparentValues = readHeaderValues(headers, "traceparent");
  let parentSpanId = null;
  let traceFlags = null;
  const parsedTraceparents = [];
  for (const rawVal of traceparentValues) {
    for (const segment of rawVal.split(",")) {
      const parsed = parseTraceparent(segment);
      if (parsed) {
        parsedTraceparents.push(parsed);
        addClaim(claimsByField, "trace_id", "traceparent", parsed.trace_id);
      }
    }
  }
  if (parsedTraceparents.length > 0) {
    const distinctTraceIds = new Set(parsedTraceparents.map((p) => p.trace_id));
    if (distinctTraceIds.size === 1) {
      parentSpanId = parsedTraceparents[0].parent_span_id;
      traceFlags = parsedTraceparents[0].trace_flags;
    }
  }

  // 2. Parse W3C tracestate (and extract any `bdev=` vendor claims).
  const tracestateValues = readHeaderValues(headers, "tracestate");
  let tracestateRaw = null;
  if (tracestateValues.length > 0) {
    const joined = tracestateValues.join(",");
    const parsedTs = parseTracestate(joined);
    tracestateRaw = parsedTs.raw;
    for (const claim of parsedTs.claims) {
      addClaim(claimsByField, claim.field, claim.carrier, claim.value);
    }
  }

  // 3. Parse all 15 canonical x-bdev-* correlation headers.
  for (const { header, field } of CANONICAL_BDEV_HEADERS) {
    const values = readHeaderValues(headers, header);
    for (const rawVal of values) {
      // OpaqueId never allows commas, so comma-joined duplicate headers represent multiple claims.
      for (const part of rawVal.split(",")) {
        const trimmed = part.trim();
        if (trimmed.length > 0) {
          addClaim(claimsByField, field, header, trimmed);
        }
      }
    }
  }

  // 4. Merge optional explicit ambient / env carrier claims (e.g. header vs env conflict detection).
  if (options.ambientCarriers && typeof options.ambientCarriers === "object") {
    for (const [field, claimSpec] of Object.entries(options.ambientCarriers)) {
      if (!claimSpec) {
        continue;
      }
      if (typeof claimSpec === "string") {
        addClaim(claimsByField, field, "env", claimSpec);
      } else if (typeof claimSpec === "object" && typeof claimSpec.value === "string") {
        addClaim(claimsByField, field, claimSpec.carrier || "env", claimSpec.value);
      }
    }
  }

  const { resolved, carrier_conflicts } = resolveClaimsMap(claimsByField);
  const conflictedFields = new Set(carrier_conflicts.map((c) => c.field));

  const ctx = {
    trace_id: conflictedFields.has("trace_id") ? null : resolved.trace_id ?? null,
    span_id: conflictedFields.has("span_id") ? null : resolved.span_id ?? null,
    parent_span_id: conflictedFields.has("trace_id") ? null : parentSpanId,
    trace_flags: conflictedFields.has("trace_id") ? null : traceFlags,
    tracestate: tracestateRaw,
    carrier_conflicts,
  };

  for (const { field } of CANONICAL_BDEV_HEADERS) {
    if (conflictedFields.has(field)) {
      ctx[field] = null;
    } else if (resolved[field] !== undefined) {
      ctx[field] = resolved[field];
    }
  }

  return ctx;
}

export function isAllowedLocalTarget(targetUrl, allowedHosts = DEFAULT_ALLOWED_FORWARD_HOSTS) {
  let parsed;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  const hostname = canonicalizeHostPattern(parsed.hostname);
  if (!hostname) {
    return false;
  }

  for (const rawPattern of allowedHosts) {
    const pattern = canonicalizeHostPattern(rawPattern);
    if (!pattern || pattern === "*") {
      continue;
    }
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // e.g. ".bdev.localhost"
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) {
        const prefix = hostname.slice(0, hostname.length - suffix.length);
        // Require valid non-empty DNS labels before the suffix (no leading/trailing dot or empty label).
        if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(prefix)) {
          return true;
        }
      }
    } else if (hostname === pattern) {
      return true;
    }
  }

  return false;
}

function sanitizeOutboundTracestate(rawTracestate, conflictedFields) {
  if (typeof rawTracestate !== "string" || rawTracestate.length === 0 || rawTracestate.length > 512) {
    return null;
  }
  if (!conflictedFields || conflictedFields.size === 0) {
    return rawTracestate;
  }

  const keptMembers = [];
  for (const member of rawTracestate.split(",")) {
    const trimmed = member.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      keptMembers.push(trimmed);
      continue;
    }
    const vendor = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (vendor !== "bdev") {
      keptMembers.push(trimmed);
      continue;
    }
    const keptPairs = [];
    for (const pair of val.split(";")) {
      const p = pair.trim();
      if (p.length === 0) {
        continue;
      }
      const colon = p.indexOf(":");
      if (colon <= 0) {
        keptPairs.push(p);
        continue;
      }
      const shortKey = p.slice(0, colon).trim();
      const field = TRACESTATE_SHORT_KEYS[shortKey];
      if (field && conflictedFields.has(field)) {
        continue;
      }
      keptPairs.push(p);
    }
    if (keptPairs.length > 0) {
      keptMembers.push(`bdev=${keptPairs.join(";")}`);
    }
  }

  const result = keptMembers.join(",");
  return result.length > 0 && result.length <= 512 ? result : null;
}

/**
 * Builds outbound propagation headers strictly gated by the local-target allowlist.
 * NEVER attaches x-bdev-* or baggage headers for non-allowlisted third-party hosts,
 * and strips disputed bdev claims from outbound tracestate.
 */
export function buildOutboundPropagationHeaders(ctx, targetUrl, options = {}) {
  const allowedHosts = options.allowedForwardHosts ?? DEFAULT_ALLOWED_FORWARD_HOSTS;
  const allowed = isAllowedLocalTarget(targetUrl, allowedHosts);

  if (!allowed) {
    return {
      allowed: false,
      headers: Object.create(null),
      stripHeaders: [...ALL_BDEV_HEADER_NAMES, "baggage", "traceparent", "tracestate"],
    };
  }

  const headers = Object.create(null);
  if (!ctx || typeof ctx !== "object") {
    return { allowed: true, headers, stripHeaders: [] };
  }

  const conflictedFields = new Set(
    Array.isArray(ctx.carrier_conflicts) ? ctx.carrier_conflicts.map((c) => c.field) : [],
  );

  const traceId = !conflictedFields.has("trace_id") && isValidTraceId(ctx.trace_id) ? ctx.trace_id : null;
  const spanId = isValidSpanId(options.spanId)
    ? options.spanId
    : isValidSpanId(ctx.span_id)
      ? ctx.span_id
      : null;

  if (traceId && spanId) {
    const tp = formatTraceparent({
      trace_id: traceId,
      span_id: spanId,
      trace_flags: ctx.trace_flags ?? "01",
    });
    if (tp) {
      headers.traceparent = tp;
    }
  }

  const outboundTracestate = sanitizeOutboundTracestate(ctx.tracestate, conflictedFields);
  if (outboundTracestate !== null) {
    headers.tracestate = outboundTracestate;
  }

  for (const { header, field } of CANONICAL_BDEV_HEADERS) {
    if (conflictedFields.has(field)) {
      continue;
    }
    const val = ctx[field];
    if (isValidOpaqueId(val)) {
      headers[header] = val;
    }
  }

  return { allowed: true, headers, stripHeaders: [] };
}

export function cloneContextSnapshot(context) {
  if (!context || typeof context !== "object") {
    return null;
  }
  const snap = { ...context };
  if (Array.isArray(context.carrier_conflicts)) {
    snap.carrier_conflicts = context.carrier_conflicts.map((c) =>
      c && typeof c === "object"
        ? {
            ...c,
            claims: Array.isArray(c.claims)
              ? c.claims.map((cl) => (cl && typeof cl === "object" ? { ...cl } : cl))
              : c.claims,
          }
        : c,
    );
  }
  return snap;
}

export function createContextStore() {
  const als = new AsyncLocalStorage();
  return {
    get() {
      return als.getStore() ?? null;
    },
    snapshot() {
      return cloneContextSnapshot(als.getStore());
    },
    run(context, fn) {
      return als.run(context, fn);
    },
    runExact(snapshot, fn) {
      if (!snapshot || typeof snapshot !== "object") {
        return als.run(undefined, fn);
      }
      const exact = cloneContextSnapshot(snapshot);
      return als.run(exact ?? undefined, fn);
    },
  };
}
