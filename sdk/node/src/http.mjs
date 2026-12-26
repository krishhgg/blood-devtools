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

      if (!conflicted.has("process_run_id") && client.processRunId !== null) {
        delete requestCtx.process_run_id;
      }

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

function resolveWireFetchMethod(input, init) {
  if (init && typeof init.method === "string" && init.method.trim().length > 0) {
    return init.method.trim();
  }
  if (input && typeof input === "object" && typeof input.method === "string" && input.method.trim().length > 0) {
    return input.method.trim();
  }
  return "GET";
}

function resolveFetchSignal(input, init) {
  if (init && Object.prototype.hasOwnProperty.call(init, "signal")) {
    return init.signal;
  }
  if (input && typeof input === "object" && "signal" in input) {
    return input.signal;
  }
  return undefined;
}

function isRequestObject(input) {
  return typeof Request !== "undefined" && input instanceof Request;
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

  const requestInput = isRequestObject(input) ? input : null;
  const hasInitBody = Object.prototype.hasOwnProperty.call(safeInit, "body");
  const effectiveSignal = resolveFetchSignal(input, safeInit);

  // Preserve caller's base headers without SDK-injected propagation headers so every
  // redirect hop re-evaluates the forwarding allowlist from scratch.
  const baseHeaders = cloneHeaders(input, safeInit);
  const collectedReqRedacted = new Set();

  let currentUrl = initialUrl;
  let currentMethod = resolveWireFetchMethod(input, safeInit);
  let currentBody = hasInitBody ? safeInit.body : undefined;
  let clonedRequestForRedirect = null;
  if (
    requestInput &&
    !hasInitBody &&
    callerRedirectMode === "follow" &&
    requestInput.body !== null &&
    typeof requestInput.clone === "function"
  ) {
    try {
      clonedRequestForRedirect = requestInput.clone();
    } catch {
      clonedRequestForRedirect = null;
    }
  }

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
      if (hop > 0 && effectiveSignal?.aborted) {
        const reason = effectiveSignal.reason;
        throw reason instanceof Error
          ? reason
          : new DOMException("The operation was aborted.", "AbortError");
      }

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
      if (effectiveSignal !== undefined) {
        hopInit.signal = effectiveSignal;
      }

      if (hop === 0 && requestInput && !hasInitBody) {
        // Let native fetch use Request's own body and duplex semantics on the initial hop.
        delete hopInit.body;
      } else if (currentBody !== undefined && currentBody !== null) {
        hopInit.body = currentBody;
        if (
          hopInit.duplex === undefined &&
          typeof ReadableStream !== "undefined" &&
          currentBody instanceof ReadableStream
        ) {
          hopInit.duplex = "half";
        }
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
        clonedRequestForRedirect?.body?.cancel?.().catch(() => {});
        clonedRequestForRedirect = null;
        break;
      }

      if (callerRedirectMode === "manual") {
        clonedRequestForRedirect?.body?.cancel?.().catch(() => {});
        clonedRequestForRedirect = null;
        break;
      }

      if (callerRedirectMode === "error") {
        clonedRequestForRedirect?.body?.cancel?.().catch(() => {});
        clonedRequestForRedirect = null;
        response?.body?.cancel?.().catch(() => {});
        throw new TypeError("fetch failed: unexpected redirect");
      }

      if (hop >= maxRedirects) {
        clonedRequestForRedirect?.body?.cancel?.().catch(() => {});
        clonedRequestForRedirect = null;
        response?.body?.cancel?.().catch(() => {});
        throw new TypeError("fetch failed: redirect count exceeded");
      }

      let nextUrlObj;
      try {
        nextUrlObj = new URL(location, currentUrl);
      } catch {
        clonedRequestForRedirect?.body?.cancel?.().catch(() => {});
        clonedRequestForRedirect = null;
        response?.body?.cancel?.().catch(() => {});
        throw new TypeError("fetch failed: invalid redirect Location header");
      }

      if (nextUrlObj.protocol !== "http:" && nextUrlObj.protocol !== "https:") {
        clonedRequestForRedirect?.body?.cancel?.().catch(() => {});
        clonedRequestForRedirect = null;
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
      const upperMethod = currentMethod.toUpperCase();
      if (
        ((status === 301 || status === 302) && upperMethod === "POST") ||
        (status === 303 && upperMethod !== "GET" && upperMethod !== "HEAD")
      ) {
        currentMethod = "GET";
        currentBody = undefined;
        clonedRequestForRedirect?.body?.cancel?.().catch(() => {});
        clonedRequestForRedirect = null;
        for (const h of BODY_HEADER_NAMES) {
          baseHeaders.delete(h);
        }
      } else if (hop === 0 && !hasInitBody && clonedRequestForRedirect) {
        // Carry over original Request body for 307/308 redirects preserving method and body.
        currentBody = clonedRequestForRedirect.body;
        clonedRequestForRedirect = null;
      }

      response?.body?.cancel?.().catch(() => {});
      currentUrl = nextUrlObj.toString();
    }

    emitFetchEvent(currentUrl, currentMethod, response?.status ?? 200, response?.headers, false);
    return response;
  } catch (err) {
    clonedRequestForRedirect?.body?.cancel?.().catch(() => {});
    emitFetchEvent(currentUrl, currentMethod, 599, null, true);
    throw err;
  }
}
