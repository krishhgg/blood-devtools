import {
  buildOutboundPropagationHeaders,
  extractContextFromHeaders,
  generateOpaqueId,
  generateSpanId,
  generateTraceId,
  isValidSpanId,
  isValidTraceId,
} from "./context.mjs";
import {
  allowsCategoryForProject,
  isSafeHeader,
  normalizeContractHeaderName,
  redactHeaders,
  redactUrl,
  sanitizeHost,
} from "./redact.mjs";
import { nowMonoNs, nowUnixNs } from "./transport.mjs";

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

function normalizeHttpMethod(method) {
  const upper = typeof method === "string" ? method.trim().toUpperCase() : "GET";
  return VALID_HTTP_METHODS.has(upper) ? upper : "GET";
}

function clampStatusCode(code, fallback = 200) {
  const n = Number(code);
  if (Number.isInteger(n) && n >= 100 && n <= 599) {
    return n;
  }
  return fallback;
}

function collectSensitiveResponseHeaderNames(res) {
  const out = [];
  if (!res) {
    return out;
  }
  try {
    const names =
      typeof res.getHeaderNames === "function"
        ? res.getHeaderNames()
        : typeof res.getHeaders === "function"
          ? Object.keys(res.getHeaders())
          : [];
    for (const name of names) {
      if (!isSafeHeader(name)) {
        out.push(normalizeContractHeaderName(name));
      }
    }
  } catch {
    // Ignore header inspection errors fail-open.
  }
  return out;
}

function mergeRedactedHeaderNames(reqNames, resNames) {
  const set = new Set();
  for (const name of reqNames) {
    set.add(name);
  }
  for (const name of resNames) {
    set.add(name);
  }
  return Array.from(set).sort().slice(0, 64);
}

export function wrapHttpHandler(client, handler, options = {}) {
  if (typeof handler !== "function") {
    throw new TypeError("wrapHttpHandler requires a request handler function");
  }

  // Zero-allocation fast path when capture is off.
  if (client.mode === "off") {
    return handler;
  }

  return function bdevWrappedHttpHandler(req, res) {
    let requestCtx;
    let startUnixNs;
    let startMonoNs;
    let method;
    let routeResult;
    let targetHost;
    let reqRedactedNames;

    try {
      startUnixNs = nowUnixNs();
      startMonoNs = nowMonoNs();

      const ambientCarriers =
        typeof options.ambientCarriers === "function"
          ? options.ambientCarriers(req)
          : options.ambientCarriers;

      const extracted = extractContextFromHeaders(req?.headers, { ambientCarriers });
      const conflicted = new Set(extracted.carrier_conflicts.map((c) => c.field));

      let spanId = generateSpanId();
      if (extracted.parent_span_id && spanId === extracted.parent_span_id) {
        spanId = generateSpanId();
      }

      const traceId = conflicted.has("trace_id")
        ? null
        : isValidTraceId(extracted.trace_id)
          ? extracted.trace_id
          : generateTraceId();

      const requestId = conflicted.has("request_id")
        ? null
        : extracted.request_id ?? generateOpaqueId("req", 8);

      requestCtx = {
        ...extracted,
        trace_id: traceId,
        span_id: spanId,
        parent_span_id: conflicted.has("trace_id") ? null : extracted.parent_span_id,
        trace_flags: conflicted.has("trace_id") ? null : extracted.trace_flags ?? "01",
        request_id: requestId,
      };

      if (!conflicted.has("project_id") && !requestCtx.project_id && client.config.defaultProjectId) {
        requestCtx.project_id = client.config.defaultProjectId;
      }
      if (!conflicted.has("service_id") && !requestCtx.service_id && client.config.defaultServiceId) {
        requestCtx.service_id = client.config.defaultServiceId;
      }

      method = normalizeHttpMethod(req?.method);
      const rawRoute =
        typeof options.routeResolver === "function" ? options.routeResolver(req) : req?.url || "/";
      routeResult = redactUrl(rawRoute, { maxFieldBytes: client.config.maxFieldBytes });
      targetHost = sanitizeHost(req?.headers?.host);
      reqRedactedNames = redactHeaders(req?.headers, {
        maxFieldBytes: client.config.maxFieldBytes,
      }).redactedHeaderNames;

      let finished = false;
      let recorded = false;

      const recordOnce = (aborted) => {
        if (recorded) {
          return;
        }
        recorded = true;
        try {
          const endMonoNs = nowMonoNs();
          const durationNs = endMonoNs >= startMonoNs ? endMonoNs - startMonoNs : 0n;
          const endUnixNs = startUnixNs + durationNs;

          const resRedactedNames = collectSensitiveResponseHeaderNames(res);
          const redactedHeaderNames = mergeRedactedHeaderNames(reqRedactedNames, resRedactedNames);
          const statusCode = aborted
            ? res?.headersSent
              ? clampStatusCode(res.statusCode, 499)
              : 499
            : clampStatusCode(res?.statusCode, 200);

          const completeness = aborted
            ? "partial"
            : routeResult.truncated
              ? "truncated"
              : "complete";

          const syntheticAllowed = allowsCategoryForProject(
            client.config.syntheticOptIn,
            "http_body",
            requestCtx.project_id ?? null,
          );

          client.withContext(requestCtx, () => {
            client.recordHttpRequest({
              method,
              route: routeResult.route,
              status_code: statusCode,
              body_omitted: true,
              target_host: targetHost,
              redacted_header_names: redactedHeaderNames,
              synthetic_payload_allowed: syntheticAllowed,
              time_unix_ns: startUnixNs,
              end_unix_ns: endUnixNs,
              duration_ns: durationNs,
              mono_ns: startMonoNs,
              completeness,
              evidence_source: options.evidenceSource ?? "instrumented_span",
            });
          });
        } catch {
          // Fail-open: never surface telemetry errors to HTTP request lifecycle.
        }
      };

      if (res && typeof res.once === "function") {
        res.once("finish", () => {
          finished = true;
          recordOnce(false);
        });
        res.once("close", () => {
          if (!finished) {
            recordOnce(true);
          }
        });
      }
      if (req && typeof req.once === "function") {
        req.once("aborted", () => {
          if (!finished) {
            recordOnce(true);
          }
        });
      }
    } catch {
      // Fail-open: execute user handler cleanly even if instrumentation setup fails.
      return handler(req, res);
    }

    return client.withContext(requestCtx, () => handler(req, res));
  };
}

function resolveFetchUrl(input) {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  if (input && typeof input === "object" && typeof input.url === "string") {
    return input.url;
  }
  return String(input ?? "");
}

function resolveFetchMethod(input, init) {
  if (init && typeof init.method === "string") {
    return normalizeHttpMethod(init.method);
  }
  if (input && typeof input === "object" && typeof input.method === "string") {
    return normalizeHttpMethod(input.method);
  }
  return "GET";
}

function cloneHeaders(input, init) {
  const merged = new Headers();
  if (input && typeof input === "object" && input.headers) {
    const base = new Headers(input.headers);
    for (const [k, v] of base.entries()) {
      merged.set(k, v);
    }
  }
  if (init && init.headers) {
    const extra = new Headers(init.headers);
    for (const [k, v] of extra.entries()) {
      merged.set(k, v);
    }
  }
  return merged;
}

export async function instrumentedFetch(client, input, init = {}, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new TypeError("instrumentedFetch requires global fetch or options.fetchImpl");
  }

  // Zero-allocation fast path when capture is off.
  if (client.mode === "off") {
    return fetchImpl(input, init);
  }

  const startUnixNs = nowUnixNs();
  const startMonoNs = nowMonoNs();
  const rawUrl = resolveFetchUrl(input);
  const method = resolveFetchMethod(input, init);
  const parentCtx = client.getContext();

  let childSpanId = generateSpanId();
  if (parentCtx?.span_id && childSpanId === parentCtx.span_id) {
    childSpanId = generateSpanId();
  }

  const headers = cloneHeaders(input, init);
  const prop = buildOutboundPropagationHeaders(parentCtx, rawUrl, {
    allowedForwardHosts: client.config.allowedForwardHosts,
    spanId: childSpanId,
  });

  if (prop.allowed) {
    for (const [k, v] of Object.entries(prop.headers)) {
      if (!headers.has(k) || k === "traceparent") {
        headers.set(k, v);
      }
    }
  } else {
    for (const stripName of prop.stripHeaders) {
      headers.delete(stripName);
    }
    for (const name of Array.from(headers.keys())) {
      if (name.toLowerCase().startsWith("x-bdev-")) {
        headers.delete(name);
      }
    }
  }

  const urlRedacted = redactUrl(rawUrl, { maxFieldBytes: client.config.maxFieldBytes });
  const reqRedactedNames = redactHeaders(headers, {
    maxFieldBytes: client.config.maxFieldBytes,
  }).redactedHeaderNames;

  const parentSpanId =
    parentCtx?.span_id && isValidSpanId(parentCtx.span_id) && parentCtx.span_id !== childSpanId
      ? parentCtx.span_id
      : null;

  const emitFetchEvent = (statusCode, resHeaders, aborted) => {
    try {
      const endMonoNs = nowMonoNs();
      const durationNs = endMonoNs >= startMonoNs ? endMonoNs - startMonoNs : 0n;
      const endUnixNs = startUnixNs + durationNs;

      const resRedacted = resHeaders
        ? redactHeaders(resHeaders, { maxFieldBytes: client.config.maxFieldBytes })
            .redactedHeaderNames
        : [];
      const redactedHeaderNames = mergeRedactedHeaderNames(reqRedactedNames, resRedacted);

      const syntheticAllowed = allowsCategoryForProject(
        client.config.syntheticOptIn,
        "http_body",
        parentCtx?.project_id ?? client.config.defaultProjectId ?? null,
      );

      client.recordHttpRequest({
        method,
        route: urlRedacted.route,
        status_code: clampStatusCode(statusCode, 599),
        body_omitted: true,
        target_host: urlRedacted.targetHost,
        redacted_header_names: redactedHeaderNames,
        synthetic_payload_allowed: syntheticAllowed,
        span_id: childSpanId,
        parent_span_id: parentSpanId,
        time_unix_ns: startUnixNs,
        end_unix_ns: endUnixNs,
        duration_ns: durationNs,
        mono_ns: startMonoNs,
        completeness: aborted ? "partial" : urlRedacted.truncated ? "truncated" : "complete",
        evidence_source: options.evidenceSource ?? "instrumented_span",
      });
    } catch {
      // Fail-open: never disturb outbound fetch result.
    }
  };

  try {
    const nextInit = { ...init, headers };
    const response = await fetchImpl(input, nextInit);
    emitFetchEvent(response?.status ?? 200, response?.headers, false);
    return response;
  } catch (err) {
    emitFetchEvent(599, null, true);
    throw err;
  }
}
