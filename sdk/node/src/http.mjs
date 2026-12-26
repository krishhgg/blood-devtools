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
  isSafeHeader,
  normalizeContractHeaderName,
  redactHeaders,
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

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 20;
const CROSS_ORIGIN_STRIP_HEADERS = ["authorization", "proxy-authorization", "cookie", "host"];
const BODY_HEADER_NAMES = [
  "content-length",
  "content-type",
  "content-encoding",
  "content-language",
  "content-location",
];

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
    const receiver = this;
    let requestCtx;
    let startUnixNs;
    let startMonoNs;
    let method;
    let rawRoute;
    let rawHost;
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
      rawRoute =
        typeof options.routeResolver === "function" ? options.routeResolver(req) : req?.url || "/";
      rawHost = req?.headers?.host;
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

          const completeness = aborted ? "partial" : "complete";

          client.withContext(requestCtx, () => {
            client.recordHttpRequest({
              method,
              route: rawRoute,
              status_code: statusCode,
              body_omitted: true,
              target_host: rawHost,
              redacted_header_names: redactedHeaderNames,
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
      // Fail-open: preserve receiver and execute user handler cleanly.
      return handler.call(receiver, req, res);
    }

    return client.withContext(requestCtx, () => handler.call(receiver, req, res));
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

function resolveRedirectMode(input, init) {
  const mode =
    init && typeof init.redirect === "string"
      ? init.redirect
      : input && typeof input === "object" && typeof input.redirect === "string"
        ? input.redirect
        : "follow";
  if (mode === "manual" || mode === "error" || mode === "follow") {
    return mode;
  }
  return "follow";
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

function applyHopPropagationHeaders(baseHeaders, parentCtx, targetUrl, allowedForwardHosts, spanId) {
  const headers = new Headers(baseHeaders);
  const prop = buildOutboundPropagationHeaders(parentCtx, targetUrl, {
    allowedForwardHosts,
    spanId,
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

  return headers;
}

function safeOrigin(urlStr) {
  try {
    return new URL(urlStr).origin;
  } catch {
    return null;
  }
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

  const safeInit = init && typeof init === "object" ? init : {};
  const startUnixNs = nowUnixNs();
  const startMonoNs = nowMonoNs();
  const initialUrl = resolveFetchUrl(input);
  const callerRedirectMode = resolveRedirectMode(input, safeInit);
  const maxRedirects =
    Number.isInteger(options.maxRedirects) && options.maxRedirects >= 0
      ? options.maxRedirects
      : DEFAULT_MAX_REDIRECTS;
  const parentCtx = client.getContext();

  let childSpanId = generateSpanId();
  if (parentCtx?.span_id && childSpanId === parentCtx.span_id) {
    childSpanId = generateSpanId();
  }

  const parentSpanId =
    parentCtx?.span_id && isValidSpanId(parentCtx.span_id) && parentCtx.span_id !== childSpanId
      ? parentCtx.span_id
      : null;

  // Preserve caller's base headers without SDK-injected propagation headers so every
  // redirect hop re-evaluates the forwarding allowlist from scratch.
  const baseHeaders = cloneHeaders(input, safeInit);
  const collectedReqRedacted = new Set();

  let currentUrl = initialUrl;
  let currentMethod = resolveFetchMethod(input, safeInit);
  let currentBody =
    Object.prototype.hasOwnProperty.call(safeInit, "body")
      ? safeInit.body
      : input && typeof input === "object" && "body" in input
        ? input.body
        : undefined;

  const emitFetchEvent = (finalUrl, finalMethod, statusCode, resHeaders, aborted) => {
    try {
      const endMonoNs = nowMonoNs();
      const durationNs = endMonoNs >= startMonoNs ? endMonoNs - startMonoNs : 0n;
      const endUnixNs = startUnixNs + durationNs;

      const resRedacted = resHeaders
        ? redactHeaders(resHeaders, { maxFieldBytes: client.config.maxFieldBytes })
            .redactedHeaderNames
        : [];
      const redactedHeaderNames = mergeRedactedHeaderNames(
        Array.from(collectedReqRedacted),
        resRedacted,
      );

      client.recordHttpRequest({
        method: finalMethod,
        route: finalUrl,
        status_code: clampStatusCode(statusCode, 599),
        body_omitted: true,
        redacted_header_names: redactedHeaderNames,
        span_id: childSpanId,
        parent_span_id: parentSpanId,
        time_unix_ns: startUnixNs,
        end_unix_ns: endUnixNs,
        duration_ns: durationNs,
        mono_ns: startMonoNs,
        completeness: aborted ? "partial" : "complete",
        evidence_source: options.evidenceSource ?? "instrumented_span",
      });
    } catch {
      // Fail-open: never disturb outbound fetch result.
    }
  };

  try {
    let response;
    for (let hop = 0; ; hop += 1) {
      const hopHeaders = applyHopPropagationHeaders(
        baseHeaders,
        parentCtx,
        currentUrl,
        client.config.allowedForwardHosts,
        childSpanId,
      );

      for (const name of redactHeaders(hopHeaders, { maxFieldBytes: client.config.maxFieldBytes })
        .redactedHeaderNames) {
        collectedReqRedacted.add(name);
      }

      const hopInit = {
        ...safeInit,
        method: currentMethod,
        headers: hopHeaders,
        redirect: "manual",
      };
      if (currentBody !== undefined && currentBody !== null) {
        hopInit.body = currentBody;
      } else {
        delete hopInit.body;
      }

      const hopInput = hop === 0 ? input : currentUrl;
      response = await fetchImpl(hopInput, hopInit);

      const status = response?.status ?? 200;
      const location =
        response?.headers && typeof response.headers.get === "function"
          ? response.headers.get("location")
          : null;

      if (!REDIRECT_STATUSES.has(status) || !location) {
        break;
      }

      if (callerRedirectMode === "manual") {
        break;
      }

      if (callerRedirectMode === "error") {
        response?.body?.cancel?.().catch(() => {});
        throw new TypeError("fetch failed: unexpected redirect");
      }

      if (hop >= maxRedirects) {
        response?.body?.cancel?.().catch(() => {});
        throw new TypeError("fetch failed: redirect count exceeded");
      }

      let nextUrlObj;
      try {
        nextUrlObj = new URL(location, currentUrl);
      } catch {
        response?.body?.cancel?.().catch(() => {});
        throw new TypeError("fetch failed: invalid redirect Location header");
      }

      if (nextUrlObj.protocol !== "http:" && nextUrlObj.protocol !== "https:") {
        response?.body?.cancel?.().catch(() => {});
        throw new TypeError(`fetch failed: unsupported redirect protocol ${nextUrlObj.protocol}`);
      }

      // Apply Fetch spec cross-origin sensitive header stripping.
      const prevOrigin = safeOrigin(currentUrl);
      if (prevOrigin && nextUrlObj.origin !== prevOrigin) {
        for (const h of CROSS_ORIGIN_STRIP_HEADERS) {
          baseHeaders.delete(h);
        }
      }

      // Apply Fetch spec method/body conversion for 301/302/303 redirects.
      if (
        ((status === 301 || status === 302) && currentMethod === "POST") ||
        (status === 303 && currentMethod !== "GET" && currentMethod !== "HEAD")
      ) {
        currentMethod = "GET";
        currentBody = undefined;
        for (const h of BODY_HEADER_NAMES) {
          baseHeaders.delete(h);
        }
      }

      response?.body?.cancel?.().catch(() => {});
      currentUrl = nextUrlObj.toString();
    }

    emitFetchEvent(currentUrl, currentMethod, response?.status ?? 200, response?.headers, false);
    return response;
  } catch (err) {
    emitFetchEvent(currentUrl, currentMethod, 599, null, true);
    throw err;
  }
}
