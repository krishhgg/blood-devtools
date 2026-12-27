import { createHash } from "node:crypto";
import { constants as zlibConstants, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import {
  buildOutboundPropagationHeaders,
  cloneContextSnapshot,
  extractContextFromHeaders,
  generateOpaqueId,
  generateSpanId,
  generateTraceId,
  isValidSpanId,
  isValidTraceId,
} from "./context.mjs";
import {
  allowsCategoryForProject,
  normalizeContractHeaderName,
  redactErrorText,
  redactHeaders,
  redactUrl,
  sanitizeHttpHeaderEntries,
  sanitizeStructuredPreview,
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
const MAX_REDIRECT_HOPS_RECORDED = 16;
const DEFAULT_MAX_REDIRECT_BODY_BYTES = 256 * 1024;
const KEEPALIVE_MAX_BODY_BYTES = 64 * 1024;
const MAX_PREVIEW_BYTES = 4096;
const MAX_COMPRESSED_CAPTURE_BYTES = 16 * 1024;
const MAX_DECOMPRESS_BYTES = 64 * 1024;
const MAX_STREAM_EVENTS = 32;
const MAX_SSE_LINE_BUFFER_BYTES = 16 * 1024;
const MAX_SSE_EVENT_DATA_CAPTURE_BYTES = 2048;
const MAX_BINARY_SNIFF_BYTES = 512;

const SRI_ALG_PRIORITY = { sha256: 1, sha384: 2, sha512: 3 };
const VALID_REFERRER_POLICIES = new Set([
  "no-referrer",
  "no-referrer-when-downgrade",
  "same-origin",
  "origin",
  "strict-origin",
  "origin-when-cross-origin",
  "strict-origin-when-cross-origin",
  "unsafe-url",
]);
const CROSS_ORIGIN_STRIP_HEADERS = ["authorization", "proxy-authorization", "cookie", "host"];
const BODY_HEADER_NAMES = [
  "content-length",
  "content-type",
  "content-encoding",
  "content-language",
  "content-location",
];

const TEXT_MEDIA_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/ecmascript",
  "application/x-www-form-urlencoded",
  "application/graphql",
  "application/ndjson",
  "application/x-ndjson",
  "application/ld+json",
  "application/problem+json",
]);

const BINARY_MEDIA_TYPES = new Set([
  "application/octet-stream",
  "application/pdf",
  "application/zip",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/wasm",
  "application/protobuf",
  "application/x-protobuf",
  "application/grpc",
  "application/msgpack",
  "application/cbor",
  "application/vnd.ms-excel",
]);

function normalizeHttpMethod(method) {
  const upper = typeof method === "string" ? method.trim().toUpperCase() : "GET";
  return VALID_HTTP_METHODS.has(upper) ? upper : "GET";
}

function clampStatusCode(code, fallback = null) {
  const n = Number(code);
  if (Number.isInteger(n) && n >= 100 && n <= 599) {
    return n;
  }
  return fallback;
}

function clampMaxPreviewBytes(raw) {
  if (Number.isInteger(raw) && raw > 0) {
    return Math.min(raw, MAX_PREVIEW_BYTES);
  }
  return MAX_PREVIEW_BYTES;
}

function normalizeSingleHeaderValue(raw) {
  if (raw === undefined || raw === null) {
    return null;
  }
  const s = Array.isArray(raw) ? raw.join(", ") : String(raw);
  const trimmed = s.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseContentTypeHeader(raw) {
  const s = normalizeSingleHeaderValue(raw);
  return s !== null ? s.slice(0, 256) : null;
}

function parseContentEncodingHeader(raw) {
  const s = normalizeSingleHeaderValue(raw);
  return s !== null ? s.toLowerCase().slice(0, 64) : null;
}

function parseContentLength(raw) {
  const s = normalizeSingleHeaderValue(raw);
  if (s === null || !/^[0-9]+$/.test(s)) {
    return null;
  }
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function baseMediaType(contentType) {
  if (typeof contentType !== "string" || contentType.length === 0) {
    return "";
  }
  return contentType.toLowerCase().split(";")[0].trim();
}

function isSseContentType(contentType) {
  return baseMediaType(contentType) === "text/event-stream";
}

function isBinaryContentType(contentType) {
  const media = baseMediaType(contentType);
  if (media.length === 0) {
    return null;
  }
  if (media.startsWith("text/") || TEXT_MEDIA_TYPES.has(media) || media.endsWith("+json") || media.endsWith("+xml")) {
    return false;
  }
  if (
    BINARY_MEDIA_TYPES.has(media) ||
    media.startsWith("image/") ||
    media.startsWith("audio/") ||
    media.startsWith("video/") ||
    media.startsWith("font/")
  ) {
    return true;
  }
  return null;
}

function bufferLooksBinary(buf) {
  if (!buf || buf.byteLength === 0) {
    return false;
  }
  const limit = Math.min(buf.byteLength, MAX_BINARY_SNIFF_BYTES);
  let nonPrintable = 0;
  for (let i = 0; i < limit; i += 1) {
    const b = buf[i];
    if (b === 0) {
      return true;
    }
    if ((b < 32 && b !== 9 && b !== 10 && b !== 13) || b === 127) {
      nonPrintable += 1;
    }
  }
  return nonPrintable * 10 > limit;
}

function isSupportedCompression(contentEncoding) {
  if (typeof contentEncoding !== "string" || contentEncoding.length === 0) {
    return false;
  }
  const first = contentEncoding.split(",")[0].trim().toLowerCase();
  return first === "gzip" || first === "x-gzip" || first === "deflate";
}

function isGzipMagic(buf) {
  return buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function isZlibDeflateMagic(buf) {
  if (buf.byteLength < 2) {
    return false;
  }
  const cmf = buf[0];
  const flg = buf[1];
  return (cmf & 0x0f) === 8 && ((cmf << 8) + flg) % 31 === 0;
}

/**
 * Safely decompresses bounded gzip/deflate buffers with a strict `maxOutputLength`
 * cap against zip bombs. Handles already-decompressed Fetch (Undici) responses
 * transparently when compressed wire magic bytes are absent.
 */
function tryDecompressBounded(buf, contentEncoding, inputTruncated, alreadyDecoded = false) {
  if (!buf || buf.byteLength === 0 || !isSupportedCompression(contentEncoding)) {
    return { buffer: buf, truncated: inputTruncated, failed: false };
  }
  const alg = contentEncoding.split(",")[0].trim().toLowerCase();
  const opts = {
    maxOutputLength: MAX_DECOMPRESS_BYTES,
    ...(inputTruncated ? { finishFlush: zlibConstants.Z_SYNC_FLUSH } : {}),
  };

  if (alg === "gzip" || alg === "x-gzip") {
    if (!isGzipMagic(buf)) {
      if (alreadyDecoded) {
        return { buffer: buf, truncated: inputTruncated, failed: false };
      }
      return { buffer: null, truncated: true, failed: true };
    }
    try {
      const out = gunzipSync(buf, opts);
      return { buffer: out, truncated: inputTruncated, failed: false };
    } catch (err) {
      if (err?.code === "ERR_BUFFER_TOO_LARGE") {
        return { buffer: null, truncated: true, failed: true };
      }
      try {
        const out = gunzipSync(buf, {
          maxOutputLength: MAX_DECOMPRESS_BYTES,
          finishFlush: zlibConstants.Z_SYNC_FLUSH,
        });
        return { buffer: out, truncated: true, failed: false };
      } catch {
        return { buffer: null, truncated: true, failed: true };
      }
    }
  }

  if (alg === "deflate") {
    if (alreadyDecoded && !isZlibDeflateMagic(buf) && !bufferLooksBinary(buf)) {
      return { buffer: buf, truncated: inputTruncated, failed: false };
    }
    try {
      const out = inflateSync(buf, opts);
      return { buffer: out, truncated: inputTruncated, failed: false };
    } catch {
      try {
        const out = inflateRawSync(buf, opts);
        return { buffer: out, truncated: inputTruncated, failed: false };
      } catch {
        if (alreadyDecoded) {
          return { buffer: buf, truncated: inputTruncated, failed: false };
        }
        return { buffer: null, truncated: true, failed: true };
      }
    }
  }

  return { buffer: buf, truncated: inputTruncated, failed: false };
}

function toChunkBuffer(chunk, encoding) {
  if (chunk === null || chunk === undefined || typeof chunk === "function") {
    return null;
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) {
    return Buffer.from(chunk);
  }
  if (typeof chunk === "string") {
    const enc = typeof encoding === "string" && Buffer.isEncoding(encoding) ? encoding : "utf8";
    return Buffer.from(chunk, enc);
  }
  return null;
}

/**
 * Bounded incremental SSE (`text/event-stream`) parser.
 * Counts all events and total bytes accurately while retaining at most 32 bounded
 * `stream_events` entries and stripping `data_preview` unless `capturePreview` is true.
 */
function createSseParser(capturePreview) {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const events = [];
  let eventCount = 0;
  let bytesCaptured = 0;
  let streamTruncated = false;

  let pendingLine = "";
  let lineOverflow = false;
  let currentEventType = null;
  let currentDataLines = [];
  let currentDataCapturedBytes = 0;
  let currentEventBytes = 0;
  let currentEventTruncated = false;
  let hasActiveEventFields = false;

  const flushEvent = (markIncomplete) => {
    if (!hasActiveEventFields) {
      return;
    }
    const index = eventCount;
    eventCount += 1;
    const isTrunc = Boolean(currentEventTruncated || markIncomplete);
    if (isTrunc) {
      streamTruncated = true;
    }
    if (events.length < MAX_STREAM_EVENTS) {
      const entry = {
        index,
        bytes: currentEventBytes,
        truncated: isTrunc,
      };
      if (currentEventType !== null && currentEventType.length > 0) {
        entry.event_type = currentEventType;
      }
      if (capturePreview && currentDataLines.length > 0) {
        entry.data_preview = currentDataLines.join("\n");
      }
      events.push(entry);
    } else {
      streamTruncated = true;
    }

    currentEventType = null;
    currentDataLines = [];
    currentDataCapturedBytes = 0;
    currentEventBytes = 0;
    currentEventTruncated = false;
    hasActiveEventFields = false;
  };

  const processLine = (rawLine, wasOverflow) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 && !wasOverflow) {
      flushEvent(false);
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    if (field === "event") {
      hasActiveEventFields = true;
      currentEventType = value.trim().slice(0, 128);
      if (wasOverflow) {
        currentEventTruncated = true;
      }
      return;
    }

    if (field === "data") {
      hasActiveEventFields = true;
      const valBytes = Buffer.byteLength(value, "utf8");
      currentEventBytes += valBytes + (currentDataLines.length > 0 ? 1 : 0);
      if (wasOverflow) {
        currentEventTruncated = true;
      }
      if (capturePreview && events.length < MAX_STREAM_EVENTS) {
        if (currentDataCapturedBytes + valBytes <= MAX_SSE_EVENT_DATA_CAPTURE_BYTES) {
          currentDataLines.push(value);
          currentDataCapturedBytes += valBytes;
        } else {
          const remaining = Math.max(0, MAX_SSE_EVENT_DATA_CAPTURE_BYTES - currentDataCapturedBytes);
          if (remaining > 0) {
            currentDataLines.push(value.slice(0, remaining));
            currentDataCapturedBytes += remaining;
          }
          currentEventTruncated = true;
        }
      } else if (valBytes > 1024) {
        currentEventTruncated = true;
      }
      return;
    }

    if (field === "id" || field === "retry") {
      hasActiveEventFields = true;
    }
  };

  const feedDecodedText = (text) => {
    if (!text || text.length === 0) {
      return;
    }
    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 10) {
        const piece = text.slice(start, i);
        if (lineOverflow) {
          processLine(pendingLine, true);
        } else {
          processLine(pendingLine + piece, false);
        }
        pendingLine = "";
        lineOverflow = false;
        start = i + 1;
      }
    }
    if (start < text.length) {
      const tail = text.slice(start);
      if (!lineOverflow) {
        if (
          Buffer.byteLength(pendingLine, "utf8") + Buffer.byteLength(tail, "utf8") <=
          MAX_SSE_LINE_BUFFER_BYTES
        ) {
          pendingLine += tail;
        } else {
          const room = Math.max(
            0,
            MAX_SSE_LINE_BUFFER_BYTES - Buffer.byteLength(pendingLine, "utf8"),
          );
          if (room > 0) {
            pendingLine += tail.slice(0, room);
          }
          lineOverflow = true;
          currentEventTruncated = true;
          streamTruncated = true;
        }
      }
    }
  };

  return {
    pushBuffer(buf) {
      if (!buf || buf.byteLength === 0) {
        return;
      }
      bytesCaptured += buf.byteLength;
      feedDecodedText(decoder.decode(buf, { stream: true }));
    },
    finish(aborted) {
      const trailing = decoder.decode();
      if (trailing.length > 0) {
        feedDecodedText(trailing);
      }
      if (pendingLine.length > 0 || lineOverflow) {
        processLine(pendingLine, lineOverflow || aborted);
        pendingLine = "";
        lineOverflow = false;
      }
      if (hasActiveEventFields) {
        flushEvent(aborted);
      }
      if (aborted) {
        streamTruncated = true;
      }
      return {
        streaming: true,
        stream_protocol: "sse",
        stream_event_count: eventCount,
        stream_bytes_captured: bytesCaptured,
        stream_truncated: streamTruncated,
        stream_events: events,
      };
    },
  };
}

function finalizeBodyCapture({
  chunks,
  totalBytes,
  overflow,
  contentType,
  contentEncoding,
  binaryByCt,
  sniffBinary,
  syntheticAllowed,
  maxPreviewBytes,
  alreadyDecoded = false,
  incomplete = false,
}) {
  const compressed = isSupportedCompression(contentEncoding);
  const captureCap = compressed ? MAX_COMPRESSED_CAPTURE_BYTES : maxPreviewBytes;

  if (!syntheticAllowed) {
    const isBinary =
      binaryByCt !== null ? binaryByCt : compressed ? false : Boolean(sniffBinary);
    const truncated = Boolean(incomplete || overflow || totalBytes > captureCap);
    return {
      omitted: true,
      truncated,
      bytes: totalBytes,
      contentType,
      contentEncoding,
      isBinary,
      preview: undefined,
    };
  }

  if (binaryByCt === true) {
    return {
      omitted: true,
      truncated: Boolean(incomplete || overflow || totalBytes > maxPreviewBytes),
      bytes: totalBytes,
      contentType,
      contentEncoding,
      isBinary: true,
      preview: undefined,
    };
  }

  if (totalBytes === 0 || !chunks || chunks.length === 0) {
    return {
      omitted: true,
      truncated: Boolean(incomplete || overflow || totalBytes > captureCap),
      bytes: totalBytes,
      contentType,
      contentEncoding,
      isBinary: binaryByCt === true,
      preview: undefined,
    };
  }

  const rawBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  let decodedBuf = rawBuf;
  let truncated = Boolean(incomplete || overflow || (!compressed && totalBytes > maxPreviewBytes));

  if (compressed) {
    const dec = tryDecompressBounded(rawBuf, contentEncoding, Boolean(overflow || incomplete), alreadyDecoded);
    if (dec.failed || !dec.buffer) {
      return {
        omitted: true,
        truncated: true,
        bytes: totalBytes,
        contentType,
        contentEncoding,
        isBinary: binaryByCt === true,
        preview: undefined,
      };
    }
    decodedBuf = dec.buffer;
    if (dec.truncated || decodedBuf.byteLength > maxPreviewBytes) {
      truncated = true;
    }
  }

  const isBinary = binaryByCt !== null ? binaryByCt : bufferLooksBinary(decodedBuf);
  if (isBinary) {
    return {
      omitted: true,
      truncated,
      bytes: totalBytes,
      contentType,
      contentEncoding,
      isBinary: true,
      preview: undefined,
    };
  }

  const rawText = decodedBuf.toString("utf8");
  const san = sanitizeStructuredPreview(rawText, {
    maxBytes: maxPreviewBytes,
    contentType: contentType ?? "",
  });
  if (san.omitted) {
    return {
      omitted: true,
      truncated: Boolean(truncated || san.truncated),
      bytes: totalBytes,
      contentType,
      contentEncoding,
      isBinary: false,
      preview: undefined,
    };
  }

  return {
    omitted: false,
    truncated: Boolean(truncated || san.truncated),
    bytes: totalBytes,
    contentType,
    contentEncoding,
    isBinary: false,
    preview: san.text,
  };
}

function recordWriteHeadHeaders(targetMap, args) {
  if (!args || args.length < 2) {
    return;
  }
  const rawHeaders = typeof args[1] === "string" ? args[2] : args[1];
  if (!rawHeaders || typeof rawHeaders !== "object") {
    return;
  }
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const k = String(rawHeaders[i] ?? "").trim().toLowerCase();
      if (k.length > 0) {
        const v = rawHeaders[i + 1];
        if (targetMap.has(k)) {
          const prev = targetMap.get(k);
          targetMap.set(k, Array.isArray(prev) ? [...prev, v] : [prev, v]);
        } else {
          targetMap.set(k, v);
        }
      }
    }
    return;
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.trim().toLowerCase();
    if (lower.length > 0 && v !== undefined) {
      targetMap.set(lower, v);
    }
  }
}

function collectResponseHeadersObject(res, writeHeadMap) {
  const merged = Object.create(null);
  try {
    if (res && typeof res.getHeaders === "function") {
      const hdrs = res.getHeaders();
      if (hdrs && typeof hdrs === "object") {
        for (const [k, v] of Object.entries(hdrs)) {
          if (v !== undefined) {
            merged[k.toLowerCase()] = v;
          }
        }
      }
    }
  } catch {
    // Ignore header inspection errors fail-open.
  }
  if (writeHeadMap) {
    for (const [k, v] of writeHeadMap.entries()) {
      if (v !== undefined) {
        merged[k] = v;
      }
    }
  }
  return merged;
}

function mergeRedactedHeaderNames(reqNames, resNames) {
  const set = new Set();
  for (const name of reqNames) {
    set.add(normalizeContractHeaderName(name));
  }
  for (const name of resNames) {
    set.add(normalizeContractHeaderName(name));
  }
  return Array.from(set).sort().slice(0, 64);
}

function formatScrubbedError(err, fallbackCode, fallbackMessage) {
  const rawCode =
    (typeof err?.cause?.code === "string" && err.cause.code) ||
    (typeof err?.code === "string" && err.code) ||
    (typeof err?.name === "string" && err.name) ||
    fallbackCode;
  const msgParts = [];
  if (typeof err?.message === "string" && err.message.trim().length > 0) {
    msgParts.push(err.message.trim());
  }
  if (
    typeof err?.cause?.message === "string" &&
    err.cause.message.trim().length > 0 &&
    !msgParts.includes(err.cause.message.trim())
  ) {
    msgParts.push(err.cause.message.trim());
  }
  const rawMsg = msgParts.length > 0 ? msgParts.join(": ") : fallbackMessage;
  return {
    errorCode: String(rawCode).slice(0, 128),
    errorMessage: redactErrorText(rawMsg, { maxBytes: 512 }).text,
  };
}

function classifyFetchError(err, signal) {
  const reason = signal?.reason;
  const errCode = err?.cause?.code || err?.code || "";
  const errName = err?.cause?.name || err?.name || "";
  const reasonName = reason?.name || "";

  const isTimeout =
    errName === "TimeoutError" ||
    reasonName === "TimeoutError" ||
    errCode === "ETIMEDOUT" ||
    errCode === "UND_ERR_HEADERS_TIMEOUT" ||
    errCode === "UND_ERR_BODY_TIMEOUT" ||
    errCode === "UND_ERR_CONNECT_TIMEOUT";

  if (isTimeout) {
    const info = formatScrubbedError(err, errCode || "TIMEOUT", "HTTP request timed out");
    return {
      outcome: "timeout",
      errorCode: info.errorCode,
      errorMessage: info.errorMessage,
    };
  }

  const isAbort =
    Boolean(signal?.aborted) ||
    errName === "AbortError" ||
    errCode === "ABORT_ERR";

  if (isAbort) {
    const info = formatScrubbedError(err, "ABORT_ERR", "HTTP request aborted");
    return {
      outcome: "client_aborted",
      errorCode: info.errorCode,
      errorMessage: info.errorMessage,
    };
  }

  const info = formatScrubbedError(err, "FETCH_ERROR", "HTTP connection failed");
  return {
    outcome: "connection_error",
    errorCode: info.errorCode,
    errorMessage: info.errorMessage,
  };
}

function runWithExactSnapshot(client, snapshot, fn) {
  if (typeof client.runWithExactContext === "function") {
    return client.runWithExactContext(snapshot, fn);
  }
  return snapshot ? client.withContext(snapshot, fn) : fn();
}

export function wrapHttpHandler(client, handler, options = {}) {
  if (typeof handler !== "function") {
    throw new TypeError("wrapHttpHandler requires a request handler function");
  }

  // Zero-allocation fast path when capture is off.
  if (client.mode === "off") {
    return handler;
  }

  const maxPreviewBytes = clampMaxPreviewBytes(options.maxBodyPreviewBytes);

  return function bdevWrappedHttpHandler(req, res) {
    const receiver = this;
    let requestCtx;
    let startUnixNs;
    let startMonoNs;
    let method;
    let rawRoute;
    let rawHost;
    let reqHeaderSan;
    let syntheticAllowed = false;
    let recordOnce;
    let finished = false;
    let recorded = false;
    let handlerEndMonoNs = null;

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
      requestCtx = cloneContextSnapshot(requestCtx);

      const eventProjectId = requestCtx.project_id ?? client.config.defaultProjectId ?? null;
      syntheticAllowed = allowsCategoryForProject(
        client.config.syntheticOptIn,
        "http_body",
        eventProjectId,
      );

      method = normalizeHttpMethod(req?.method);
      const hasCustomRouteResolver = typeof options.routeResolver === "function";
      const resolvedRouteInput = hasCustomRouteResolver
        ? options.routeResolver(req)
        : req?.url || "/";
      rawRoute = redactUrl(resolvedRouteInput, {
        maxFieldBytes: client.config.maxFieldBytes,
        allowRouteTemplateParams: hasCustomRouteResolver,
      }).route;
      rawHost = req?.headers?.host;
      reqHeaderSan = sanitizeHttpHeaderEntries(req?.headers);

      // Passive inbound request body observation via `req.push` (never switches
      // IncomingMessage into flowing mode).
      const reqContentType = parseContentTypeHeader(req?.headers?.["content-type"]);
      const reqContentEncoding = parseContentEncodingHeader(req?.headers?.["content-encoding"]);
      const reqCompressed = isSupportedCompression(reqContentEncoding);
      const reqBinaryByCt = isBinaryContentType(reqContentType);
      const reqExpectedLen = parseContentLength(req?.headers?.["content-length"]);
      const reqCaptureCap =
        syntheticAllowed && reqBinaryByCt !== true
          ? reqCompressed
            ? MAX_COMPRESSED_CAPTURE_BYTES
            : maxPreviewBytes + 1
          : 0;

      const reqChunks = [];
      let reqCapturedBytes = 0;
      let reqBodyBytes = 0;
      let reqOverflow = false;
      let reqSniffBinary = false;
      let reqSniffedBytes = 0;

      if (req && typeof req.push === "function") {
        const origPush = req.push;
        req.push = function bdevObserveReqPush(chunk, encoding) {
          try {
            const buf = toChunkBuffer(chunk, encoding);
            if (buf && buf.byteLength > 0) {
              reqBodyBytes += buf.byteLength;
              if (reqBinaryByCt === null && !reqCompressed && !reqSniffBinary && reqSniffedBytes < MAX_BINARY_SNIFF_BYTES) {
                const remain = MAX_BINARY_SNIFF_BYTES - reqSniffedBytes;
                const slice = buf.byteLength > remain ? buf.subarray(0, remain) : buf;
                if (bufferLooksBinary(slice)) {
                  reqSniffBinary = true;
                }
                reqSniffedBytes += slice.byteLength;
              }
              if (reqCaptureCap > 0) {
                if (reqCapturedBytes < reqCaptureCap) {
                  const room = reqCaptureCap - reqCapturedBytes;
                  const take = buf.byteLength > room ? buf.subarray(0, room) : buf;
                  reqChunks.push(Buffer.from(take));
                  reqCapturedBytes += take.byteLength;
                  if (buf.byteLength > room) {
                    reqOverflow = true;
                  }
                } else {
                  reqOverflow = true;
                }
              }
            }
          } catch {
            // Fail-open on request body inspection.
          }
          return origPush.apply(this, arguments);
        };
      }

      // Passive outbound response observation (`writeHead`, `write`, `end`).
      const writeHeadHeaders = new Map();
      const resChunks = [];
      let resCapturedBytes = 0;
      let resBodyBytes = 0;
      let resOverflow = false;
      let resSniffBinary = false;
      let resSniffedBytes = 0;
      let firstByteMonoNs = null;
      let lastByteMonoNs = null;
      let resMetaResolved = false;
      let resContentType = null;
      let resContentEncoding = null;
      let resCompressed = false;
      let resBinaryByCt = null;
      let resIsSse = false;
      let sseParser = null;
      let sseCompressedChunks = null;
      let sseCompressedCapturedBytes = 0;
      let sseCompressedOverflow = false;

      const ensureResMeta = () => {
        if (resMetaResolved) {
          return;
        }
        const merged = collectResponseHeadersObject(res, writeHeadHeaders);
        resContentType = parseContentTypeHeader(merged["content-type"]);
        resContentEncoding = parseContentEncodingHeader(merged["content-encoding"]);
        resCompressed = isSupportedCompression(resContentEncoding);
        resBinaryByCt = isBinaryContentType(resContentType);
        resIsSse = isSseContentType(resContentType);
        if (resIsSse) {
          if (resCompressed) {
            sseCompressedChunks = [];
          } else {
            sseParser = createSseParser(syntheticAllowed);
          }
        }
        resMetaResolved = true;
      };

      const observeResChunk = (chunk, encoding) => {
        try {
          const buf = toChunkBuffer(chunk, encoding);
          if (!buf || buf.byteLength === 0) {
            return;
          }
          const now = nowMonoNs();
          if (firstByteMonoNs === null) {
            firstByteMonoNs = now;
          }
          lastByteMonoNs = now;
          ensureResMeta();

          resBodyBytes += buf.byteLength;

          if (resIsSse) {
            if (resCompressed && sseCompressedChunks !== null) {
              if (sseCompressedCapturedBytes < MAX_COMPRESSED_CAPTURE_BYTES) {
                const room = MAX_COMPRESSED_CAPTURE_BYTES - sseCompressedCapturedBytes;
                const take = buf.byteLength > room ? buf.subarray(0, room) : buf;
                sseCompressedChunks.push(Buffer.from(take));
                sseCompressedCapturedBytes += take.byteLength;
                if (buf.byteLength > room) {
                  sseCompressedOverflow = true;
                }
              } else {
                sseCompressedOverflow = true;
              }
            } else if (sseParser) {
              sseParser.pushBuffer(buf);
            }
            return;
          }

          if (resBinaryByCt === null && !resCompressed && !resSniffBinary && resSniffedBytes < MAX_BINARY_SNIFF_BYTES) {
            const remain = MAX_BINARY_SNIFF_BYTES - resSniffedBytes;
            const slice = buf.byteLength > remain ? buf.subarray(0, remain) : buf;
            if (bufferLooksBinary(slice)) {
              resSniffBinary = true;
            }
            resSniffedBytes += slice.byteLength;
          }

          const resCaptureCap =
            syntheticAllowed && resBinaryByCt !== true
              ? resCompressed
                ? MAX_COMPRESSED_CAPTURE_BYTES
                : maxPreviewBytes + 1
              : 0;
          if (resCaptureCap > 0) {
            if (resCapturedBytes < resCaptureCap) {
              const room = resCaptureCap - resCapturedBytes;
              const take = buf.byteLength > room ? buf.subarray(0, room) : buf;
              resChunks.push(Buffer.from(take));
              resCapturedBytes += take.byteLength;
              if (buf.byteLength > room) {
                resOverflow = true;
              }
            } else {
              resOverflow = true;
            }
          }
        } catch {
          // Fail-open on response body inspection.
        }
      };

      if (res && typeof res.writeHead === "function") {
        const origWriteHead = res.writeHead;
        res.writeHead = function bdevObserveWriteHead() {
          try {
            recordWriteHeadHeaders(writeHeadHeaders, arguments);
          } catch {
            // Fail-open.
          }
          return origWriteHead.apply(this, arguments);
        };
      }

      if (res && typeof res.write === "function") {
        const origWrite = res.write;
        res.write = function bdevObserveWrite(chunk, encoding) {
          observeResChunk(chunk, encoding);
          return origWrite.apply(this, arguments);
        };
      }

      if (res && typeof res.end === "function") {
        const origEnd = res.end;
        res.end = function bdevObserveEnd(chunk, encoding) {
          observeResChunk(chunk, encoding);
          return origEnd.apply(this, arguments);
        };
      }

      recordOnce = ({ aborted = false, handlerError = null } = {}) => {
        if (recorded) {
          return;
        }
        recorded = true;
        try {
          const endMonoNs = nowMonoNs();
          const durationNs = endMonoNs >= startMonoNs ? endMonoNs - startMonoNs : 0n;
          const endUnixNs = startUnixNs + durationNs;

          const mergedResHeaders = collectResponseHeadersObject(res, writeHeadHeaders);
          const resHeaderSan = sanitizeHttpHeaderEntries(mergedResHeaders);
          const redactedHeaderNames = mergeRedactedHeaderNames(
            reqHeaderSan.redactedHeaderNames,
            resHeaderSan.redactedHeaderNames,
          );

          if (!resMetaResolved) {
            resContentType = parseContentTypeHeader(mergedResHeaders["content-type"]);
            resContentEncoding = parseContentEncodingHeader(mergedResHeaders["content-encoding"]);
            resCompressed = isSupportedCompression(resContentEncoding);
            resBinaryByCt = isBinaryContentType(resContentType);
            resIsSse = isSseContentType(resContentType);
          }

          const effectiveReqBytes =
            reqBodyBytes > 0 ? reqBodyBytes : reqExpectedLen !== null ? reqExpectedLen : 0;
          const reqIncomplete =
            aborted && reqExpectedLen !== null && reqBodyBytes < reqExpectedLen;

          const reqCap = finalizeBodyCapture({
            chunks: reqChunks,
            totalBytes: effectiveReqBytes,
            overflow: reqOverflow,
            contentType: reqContentType,
            contentEncoding: reqContentEncoding,
            binaryByCt: reqBinaryByCt,
            sniffBinary: reqSniffBinary,
            syntheticAllowed,
            maxPreviewBytes,
            alreadyDecoded: false,
            incomplete: reqIncomplete,
          });

          let sseResult = null;
          if (resIsSse) {
            if (resCompressed && sseCompressedChunks !== null && sseCompressedChunks.length > 0) {
              const rawSseBuf = Buffer.concat(sseCompressedChunks);
              const dec = tryDecompressBounded(
                rawSseBuf,
                resContentEncoding,
                Boolean(sseCompressedOverflow || aborted),
                false,
              );
              const parser = createSseParser(syntheticAllowed);
              if (!dec.failed && dec.buffer) {
                parser.pushBuffer(dec.buffer);
              }
              sseResult = parser.finish(Boolean(aborted || dec.truncated || dec.failed));
            } else if (sseParser) {
              sseResult = sseParser.finish(aborted);
            } else {
              sseResult = {
                streaming: true,
                stream_protocol: "sse",
                stream_event_count: 0,
                stream_bytes_captured: resBodyBytes,
                stream_truncated: Boolean(aborted),
                stream_events: [],
              };
            }
          }

          const resCap = resIsSse
            ? {
                omitted: !syntheticAllowed,
                truncated: Boolean(sseResult?.stream_truncated || aborted),
                bytes: resBodyBytes,
                contentType: resContentType,
                contentEncoding: resContentEncoding,
                isBinary: false,
                preview: undefined,
              }
            : finalizeBodyCapture({
                chunks: resChunks,
                totalBytes: resBodyBytes,
                overflow: resOverflow,
                contentType: resContentType,
                contentEncoding: resContentEncoding,
                binaryByCt: resBinaryByCt,
                sniffBinary: resSniffBinary,
                syntheticAllowed,
                maxPreviewBytes,
                alreadyDecoded: false,
                incomplete: aborted,
              });

          const outcome = aborted
            ? "client_aborted"
            : handlerError !== null
              ? "handler_error"
              : "completed";

          // Never invent 200 or 499 when a request aborts or errors before headers are sent.
          const statusCode =
            aborted || handlerError !== null
              ? res?.headersSent
                ? clampStatusCode(res.statusCode, null)
                : null
              : clampStatusCode(res?.statusCode, 200);

          const completeness =
            aborted || handlerError !== null
              ? "partial"
              : sseResult?.stream_truncated
                ? "truncated"
                : "complete";

          const bodyOmitted = reqCap.omitted && resCap.omitted;
          const payload = {
            direction: "inbound",
            method,
            route: rawRoute,
            status_code: statusCode,
            outcome,
            body_omitted: bodyOmitted,
            target_host: rawHost,
            request_headers: reqHeaderSan.entries,
            response_headers: resHeaderSan.entries,
            redacted_header_names: redactedHeaderNames,
            request_body_omitted: reqCap.omitted,
            response_body_omitted: resCap.omitted,
            request_body_truncated: reqCap.truncated,
            response_body_truncated: resCap.truncated,
            request_body_bytes: reqCap.bytes,
            response_body_bytes: resCap.bytes,
            request_is_binary: reqCap.isBinary,
            response_is_binary: resCap.isBinary,
            time_unix_ns: startUnixNs,
            end_unix_ns: endUnixNs,
            duration_ns: durationNs,
            mono_ns: startMonoNs,
            completeness,
            evidence_source: options.evidenceSource ?? "instrumented_span",
          };

          if (reqCap.contentType !== null) {
            payload.request_content_type = reqCap.contentType;
          }
          if (resCap.contentType !== null) {
            payload.response_content_type = resCap.contentType;
          }
          if (reqCap.contentEncoding !== null) {
            payload.request_content_encoding = reqCap.contentEncoding;
          }
          if (resCap.contentEncoding !== null) {
            payload.response_content_encoding = resCap.contentEncoding;
          }
          if (!reqCap.omitted && reqCap.preview !== undefined) {
            payload.request_body_preview = reqCap.preview;
          }
          if (!resCap.omitted && resCap.preview !== undefined) {
            payload.response_body_preview = resCap.preview;
          }

          if (sseResult !== null) {
            payload.streaming = true;
            payload.stream_protocol = sseResult.stream_protocol;
            payload.stream_event_count = sseResult.stream_event_count;
            payload.stream_bytes_captured = sseResult.stream_bytes_captured;
            payload.stream_truncated = sseResult.stream_truncated;
            if (sseResult.stream_events.length > 0) {
              payload.stream_events = sseResult.stream_events;
            }
          }

          if (firstByteMonoNs !== null) {
            const firstNs = firstByteMonoNs >= startMonoNs ? firstByteMonoNs - startMonoNs : 0n;
            payload.first_byte_ns = firstNs;
            const lastRef = lastByteMonoNs !== null ? lastByteMonoNs : endMonoNs;
            const lastNs = lastRef >= startMonoNs ? lastRef - startMonoNs : firstNs;
            payload.last_byte_ns = lastNs >= firstNs ? lastNs : firstNs;
          }

          const handlerDurNs =
            handlerEndMonoNs !== null && handlerEndMonoNs >= startMonoNs
              ? handlerEndMonoNs - startMonoNs
              : durationNs;
          payload.handler_duration_ns = handlerDurNs;

          if (aborted) {
            payload.error_code = "CLIENT_ABORTED";
            payload.error_message_redacted = "client closed connection before response completed";
          } else if (handlerError !== null) {
            const errInfo = formatScrubbedError(handlerError, "HANDLER_ERROR", "HTTP handler failed");
            payload.error_code = errInfo.errorCode;
            payload.error_message_redacted = errInfo.errorMessage;
          }

          runWithExactSnapshot(client, requestCtx, () => {
            client.recordHttpRequest(payload);
          });
        } catch {
          // Fail-open: never surface telemetry errors to HTTP request lifecycle.
        }
      };

      if (res && typeof res.once === "function") {
        res.once("finish", () => {
          finished = true;
          recordOnce({ aborted: false });
        });
        res.once("close", () => {
          if (!finished) {
            recordOnce({ aborted: true });
          }
        });
      }
      if (req && typeof req.once === "function") {
        req.once("aborted", () => {
          if (!finished) {
            recordOnce({ aborted: true });
          }
        });
      }
    } catch {
      // Fail-open: preserve receiver and execute user handler cleanly.
      return handler.call(receiver, req, res);
    }

    let result;
    try {
      result = runWithExactSnapshot(client, requestCtx, () => handler.call(receiver, req, res));
    } catch (syncErr) {
      handlerEndMonoNs = nowMonoNs();
      if (!finished && !recorded && recordOnce) {
        recordOnce({ aborted: false, handlerError: syncErr });
      }
      throw syncErr;
    }

    if (result && typeof result.then === "function") {
      return result.then(
        (val) => {
          handlerEndMonoNs = nowMonoNs();
          return val;
        },
        (asyncErr) => {
          handlerEndMonoNs = nowMonoNs();
          if (!finished && !recorded && recordOnce) {
            recordOnce({ aborted: false, handlerError: asyncErr });
          }
          throw asyncErr;
        },
      );
    }

    handlerEndMonoNs = nowMonoNs();
    return result;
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
  if (init && init.signal !== undefined) {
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

/**
 * Explicitly establishes whether a native Request carries a replayable body source
 * (e.g., string, Uint8Array, Blob, URLSearchParams, FormData) rather than a custom
 * non-replayable ReadableStream. Fails closed (`false`) unless replayability is proven.
 */
function isReplayableRequestBody(req) {
  if (!req || req.body === null || req.bodyUsed) {
    return false;
  }
  try {
    const stateSym = Object.getOwnPropertySymbols(req).find(
      (sym) => sym.description === "state",
    );
    if (!stateSym) {
      return false;
    }
    const bodyState = req[stateSym]?.body;
    return bodyState != null && bodyState.source != null;
  } catch {
    return false;
  }
}

function extractRequestDefaults(req) {
  const out = {};
  for (const key of [
    "cache",
    "credentials",
    "integrity",
    "keepalive",
    "mode",
    "referrer",
    "referrerPolicy",
  ]) {
    if (req[key] !== undefined) {
      out[key] = req[key];
    }
  }
  return out;
}

async function readBoundedBody(sourceStream, maxBytes) {
  const reader = sourceStream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors.
          }
          return null;
        }
        chunks.push(Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)));
      }
    }
    return Buffer.concat(chunks, total);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors.
    }
  }
}

function inspectSyncOutboundBody(body, headers, syntheticAllowed, maxPreviewBytes) {
  const contentType = parseContentTypeHeader(headers?.get?.("content-type"));
  const contentEncoding = parseContentEncodingHeader(headers?.get?.("content-encoding"));
  const compressed = isSupportedCompression(contentEncoding);
  const binaryByCt = isBinaryContentType(contentType);
  const headerLen = parseContentLength(headers?.get?.("content-length"));

  let buf = null;
  if (typeof body === "string") {
    buf = Buffer.from(body, "utf8");
  } else if (Buffer.isBuffer(body)) {
    buf = body;
  } else if (body instanceof Uint8Array || ArrayBuffer.isView(body)) {
    buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  } else if (body instanceof ArrayBuffer) {
    buf = Buffer.from(body);
  } else if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    buf = Buffer.from(body.toString(), "utf8");
  }

  if (buf === null) {
    const bytes = headerLen ?? 0;
    return {
      omitted: true,
      truncated: bytes > (compressed ? MAX_COMPRESSED_CAPTURE_BYTES : maxPreviewBytes),
      bytes,
      contentType,
      contentEncoding,
      isBinary: binaryByCt === true,
      preview: undefined,
    };
  }

  const totalBytes = buf.byteLength;
  const cap = compressed ? MAX_COMPRESSED_CAPTURE_BYTES : maxPreviewBytes + 1;
  const overflow = totalBytes > cap;
  const sniffBinary = binaryByCt === null && !compressed ? bufferLooksBinary(buf) : false;
  const chunks =
    syntheticAllowed && binaryByCt !== true
      ? [Buffer.from(overflow ? buf.subarray(0, cap) : buf)]
      : [];

  return finalizeBodyCapture({
    chunks,
    totalBytes,
    overflow,
    contentType,
    contentEncoding,
    binaryByCt,
    sniffBinary,
    syntheticAllowed,
    maxPreviewBytes,
    alreadyDecoded: false,
    incomplete: false,
  });
}

function normalizeSriBase64(b64) {
  const std = b64.replace(/-/g, "+").replace(/_/g, "/");
  const mod = std.length % 4;
  return mod === 0 ? std : std + "=".repeat(4 - mod);
}

function parseSriMetadata(integrityStr) {
  if (typeof integrityStr !== "string" || integrityStr.trim().length === 0) {
    return null;
  }
  let bestPriority = 0;
  let bestAlg = null;
  let digests = [];

  for (const rawToken of integrityStr.trim().split(/\s+/)) {
    const algMatch = /^(sha256|sha384|sha512)-(.*)$/i.exec(rawToken);
    if (!algMatch) {
      continue;
    }
    const alg = algMatch[1].toLowerCase();
    const rest = algMatch[2];
    const qIdx = rest.indexOf("?");
    const digestPart = qIdx === -1 ? rest : rest.slice(0, qIdx);
    const optPart = qIdx === -1 ? "" : rest.slice(qIdx + 1);

    // Fail closed on malformed recognized SRI tokens (empty digest, non-base64 chars,
    // or invalid options) so unparseable SRI never clears native checks silently.
    if (
      digestPart.length === 0 ||
      !/^[A-Za-z0-9+/=_-]+$/.test(digestPart) ||
      (qIdx !== -1 && (optPart.length === 0 || /[^\x21-\x7e]/.test(optPart)))
    ) {
      return { invalid: true };
    }
    const prio = SRI_ALG_PRIORITY[alg] ?? 0;
    if (prio > bestPriority) {
      bestPriority = prio;
      bestAlg = alg;
      digests = [digestPart];
    } else if (prio === bestPriority) {
      digests.push(digestPart);
    }
  }

  if (!bestAlg || digests.length === 0) {
    return null;
  }
  return { invalid: false, algorithm: bestAlg, digests };
}

function verifySriDigest(bodyBuf, parsedSri) {
  const actual = createHash(parsedSri.algorithm).update(bodyBuf).digest("base64");
  for (const expected of parsedSri.digests) {
    if (expected === actual || normalizeSriBase64(expected) === actual) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps a Request's ReadableStream body in a strictly byte-bounded pass-through
 * stream that preserves upload backpressure and immediately drops buffered chunks
 * once `maxBytes` is exceeded, avoiding unbounded memory retention on large uploads.
 */
function createBoundedReplayStream(sourceStream, maxBytes) {
  const chunks = [];
  let bufferedBytes = 0;
  let totalReadBytes = 0;
  let overflowed = maxBytes <= 0;
  let finished = false;
  let redirecting = false;
  let activeRead = null;
  const reader = sourceStream.getReader();

  const dropBuffer = () => {
    chunks.length = 0;
    bufferedBytes = 0;
  };

  const readFromSource = () => {
    if (activeRead) {
      return activeRead;
    }
    const p = (async () => {
      try {
        const step = await reader.read();
        if (step.done) {
          finished = true;
          return step;
        }
        const value = step.value;
        if (value && value.byteLength > 0) {
          const chunkLen = value.byteLength;
          totalReadBytes += chunkLen;
          if (!overflowed) {
            if (bufferedBytes + chunkLen <= maxBytes) {
              chunks.push(
                Buffer.from(new Uint8Array(value.buffer, value.byteOffset, chunkLen)),
              );
              bufferedBytes += chunkLen;
            } else {
              overflowed = true;
              dropBuffer();
            }
          }
        }
        return step;
      } finally {
        activeRead = null;
      }
    })();
    activeRead = p;
    return p;
  };

  const stream = new ReadableStream({
    async pull(controller) {
      if (redirecting || finished) {
        controller.close();
        return;
      }
      try {
        const { done, value } = await readFromSource();
        if (done || redirecting) {
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        overflowed = true;
        dropBuffer();
        throw err;
      }
    },
    async cancel(reason) {
      if (redirecting) {
        return;
      }
      try {
        await reader.cancel(reason);
      } catch {
        // Ignore cancel errors on already-closed streams.
      }
    },
  });

  return {
    stream,
    getTotalReadBytes() {
      return totalReadBytes;
    },
    async getReplayBuffer() {
      redirecting = true;
      if (activeRead) {
        try {
          await activeRead;
        } catch {
          overflowed = true;
          dropBuffer();
          return null;
        }
      }
      if (overflowed) {
        return null;
      }
      while (!finished) {
        try {
          await readFromSource();
        } catch {
          overflowed = true;
          dropBuffer();
          return null;
        }
        if (overflowed) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors.
          }
          return null;
        }
      }
      return Buffer.concat(chunks, bufferedBytes);
    },
    release() {
      dropBuffer();
    },
  };
}

function markResponseRedirected(response) {
  if (!response || typeof response !== "object") {
    return response;
  }
  try {
    Object.defineProperty(response, "redirected", {
      value: true,
      enumerable: true,
      configurable: true,
    });
    if (typeof response.clone === "function") {
      const origClone = response.clone.bind(response);
      Object.defineProperty(response, "clone", {
        value: function cloneRedirectedResponse() {
          return markResponseRedirected(origClone());
        },
        configurable: true,
        writable: true,
      });
    }
  } catch {
    // Ignore non-extensible custom response objects fail-open.
  }
  return response;
}

function applyResponseMetadata(target, meta) {
  if (!target || typeof target !== "object") {
    return target;
  }
  try {
    if (typeof meta.url === "string") {
      Object.defineProperty(target, "url", {
        value: meta.url,
        enumerable: true,
        configurable: true,
      });
    }
    if (typeof meta.type === "string" && meta.type.length > 0) {
      Object.defineProperty(target, "type", {
        value: meta.type,
        enumerable: true,
        configurable: true,
      });
    }
    if (typeof meta.redirected === "boolean") {
      Object.defineProperty(target, "redirected", {
        value: meta.redirected,
        enumerable: true,
        configurable: true,
      });
    }
    if (typeof target.clone === "function") {
      const origClone = target.clone.bind(target);
      Object.defineProperty(target, "clone", {
        value: function cloneObservedResponse() {
          return applyResponseMetadata(origClone(), meta);
        },
        configurable: true,
        writable: true,
      });
    }
  } catch {
    // Ignore non-extensible custom response objects fail-open.
  }
  return target;
}

function wrapObservedResponse(response, observedStream, redirected) {
  const wrapped = new Response(observedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  const meta = {
    url: typeof response.url === "string" ? response.url : "",
    type: typeof response.type === "string" && response.type.length > 0 ? response.type : "default",
    redirected: Boolean(redirected || response.redirected),
  };
  return applyResponseMetadata(wrapped, meta);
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
  if (init && init.headers !== undefined) {
    return new Headers(init.headers);
  }
  if (input && typeof input === "object" && input.headers) {
    return new Headers(input.headers);
  }
  return new Headers();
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

function parseReferrerPolicyHeader(headerValue) {
  if (typeof headerValue !== "string" || headerValue.trim().length === 0) {
    return null;
  }
  let selected = null;
  for (const token of headerValue.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (VALID_REFERRER_POLICIES.has(normalized)) {
      selected = normalized;
    }
  }
  return selected;
}

function computeEffectiveReferrer(referrer, policy, requestUrl) {
  if (referrer === undefined) {
    return undefined;
  }
  if (referrer === "" || referrer === "no-referrer") {
    return "";
  }
  if (referrer === "client" || referrer === "about:client") {
    return referrer;
  }
  const effectivePolicy =
    typeof policy === "string" && VALID_REFERRER_POLICIES.has(policy.toLowerCase())
      ? policy.toLowerCase()
      : "strict-origin-when-cross-origin";
  if (effectivePolicy === "no-referrer") {
    return "";
  }
  let refUrl;
  let reqUrl;
  try {
    refUrl = new URL(referrer);
    reqUrl = new URL(requestUrl);
  } catch {
    return "";
  }
  if (refUrl.protocol !== "http:" && refUrl.protocol !== "https:") {
    return "";
  }
  refUrl.username = "";
  refUrl.password = "";
  refUrl.hash = "";
  const fullUrl = refUrl.toString();
  const originUrl = `${refUrl.origin}/`;
  const sameOrigin = refUrl.origin === reqUrl.origin;
  const isDowngrade = refUrl.protocol === "https:" && reqUrl.protocol === "http:";

  switch (effectivePolicy) {
    case "unsafe-url":
      return fullUrl;
    case "origin":
      return originUrl;
    case "same-origin":
      return sameOrigin ? fullUrl : "";
    case "strict-origin":
      return isDowngrade ? "" : originUrl;
    case "no-referrer-when-downgrade":
      return isDowngrade ? "" : fullUrl;
    case "origin-when-cross-origin":
      return sameOrigin ? fullUrl : originUrl;
    case "strict-origin-when-cross-origin":
    default:
      if (sameOrigin) {
        return fullUrl;
      }
      return isDowngrade ? "" : originUrl;
  }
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

  const maxPreviewBytes = clampMaxPreviewBytes(options.maxBodyPreviewBytes);
  const safeInit = init && typeof init === "object" ? init : {};
  const startUnixNs = nowUnixNs();
  const startMonoNs = nowMonoNs();
  const initialUrl = resolveFetchUrl(input);
  const callerRedirectMode = resolveRedirectMode(input, safeInit);
  const maxRedirects =
    Number.isInteger(options.maxRedirects) && options.maxRedirects >= 0
      ? options.maxRedirects
      : DEFAULT_MAX_REDIRECTS;
  const parentCtx = cloneContextSnapshot(client.getContext());

  const eventProjectId = parentCtx?.project_id ?? client.config.defaultProjectId ?? null;
  const syntheticAllowed = allowsCategoryForProject(
    client.config.syntheticOptIn,
    "http_body",
    eventProjectId,
  );

  let childSpanId = generateSpanId();
  if (parentCtx?.span_id && childSpanId === parentCtx.span_id) {
    childSpanId = generateSpanId();
  }

  const parentSpanId =
    parentCtx?.span_id && isValidSpanId(parentCtx.span_id) && parentCtx.span_id !== childSpanId
      ? parentCtx.span_id
      : null;

  const requestInput = isRequestObject(input) ? input : null;
  // Per Fetch spec, both `body: undefined` and `body: null` inherit Request.body.
  const hasInitBody = safeInit.body !== undefined && safeInit.body !== null;
  const effectiveSignal = resolveFetchSignal(input, safeInit);

  // Preserve caller's base headers without SDK-injected propagation headers so every
  // redirect hop re-evaluates the forwarding allowlist from scratch.
  const baseHeaders = cloneHeaders(input, safeInit);
  const collectedReqRedacted = new Set();
  const redirectHops = [];
  let redirectHopsTruncated = false;

  let currentUrl = initialUrl;
  let currentMethod = resolveWireFetchMethod(input, safeInit);
  let currentBody = hasInitBody ? safeInit.body : undefined;
  let currentReferrer =
    safeInit.referrer !== undefined
      ? safeInit.referrer
      : requestInput && requestInput.referrer !== undefined
        ? requestInput.referrer
        : undefined;
  let currentReferrerPolicy =
    typeof safeInit.referrerPolicy === "string"
      ? safeInit.referrerPolicy
      : requestInput && typeof requestInput.referrerPolicy === "string"
        ? requestInput.referrerPolicy
        : undefined;
  const maxRedirectBodyBytes =
    Number.isInteger(options.maxRedirectBodyBytes) && options.maxRedirectBodyBytes >= 0
      ? options.maxRedirectBodyBytes
      : DEFAULT_MAX_REDIRECT_BODY_BYTES;

  const effectiveKeepalive =
    safeInit.keepalive !== undefined
      ? Boolean(safeInit.keepalive)
      : Boolean(requestInput?.keepalive);
  const effectiveMode =
    typeof safeInit.mode === "string"
      ? safeInit.mode
      : requestInput && typeof requestInput.mode === "string"
        ? requestInput.mode
        : "cors";
  const requiresNonStreamingBody =
    effectiveKeepalive || (effectiveMode !== "cors" && effectiveMode !== "same-origin");
  const rawIntegrity =
    safeInit.integrity !== undefined ? safeInit.integrity : requestInput?.integrity;
  const effectiveIntegrity = typeof rawIntegrity === "string" ? rawIntegrity.trim() : "";
  const parsedSri =
    callerRedirectMode === "follow" && effectiveIntegrity.length > 0
      ? parseSriMetadata(effectiveIntegrity)
      : null;
  // Clear native per-hop integrity ONLY when we have valid parsed metadata to verify
  // on the terminal response; invalid recognized SRI rejects fail-closed before fetch.
  const verifySriManually = parsedSri !== null && !parsedSri.invalid;

  let replayCapture = null;
  const requestDefaults = requestInput ? extractRequestDefaults(requestInput) : null;
  const needsRequestBodyRead =
    requestInput &&
    !hasInitBody &&
    requestInput.body !== null &&
    !requestInput.bodyUsed &&
    typeof requestInput.body.getReader === "function";
  const requestHasNonReplayableBody =
    needsRequestBodyRead && !isReplayableRequestBody(requestInput);
  const initHasNonReplayableBody =
    hasInitBody && typeof ReadableStream !== "undefined" && safeInit.body instanceof ReadableStream;
  let hasNonReplayableBody = requestHasNonReplayableBody || initHasNonReplayableBody;

  if (
    needsRequestBodyRead &&
    !requestHasNonReplayableBody &&
    !requiresNonStreamingBody &&
    callerRedirectMode === "follow"
  ) {
    replayCapture = createBoundedReplayStream(requestInput.body, maxRedirectBodyBytes);
  }

  let lastHopHeaders = baseHeaders;
  let lastHopReqBodyCap = inspectSyncOutboundBody(currentBody, baseHeaders, syntheticAllowed, maxPreviewBytes);
  let emitted = false;

  const emitFetchEvent = ({
    finalUrl,
    finalMethod,
    statusCode,
    outcome,
    resHeaders,
    resCap,
    sseResult = null,
    firstByteMonoNs = null,
    lastByteMonoNs = null,
    errorCode = null,
    errorMessage = null,
    completeness = "complete",
  }) => {
    if (emitted) {
      return;
    }
    emitted = true;
    try {
      const endMonoNs = nowMonoNs();
      const durationNs = endMonoNs >= startMonoNs ? endMonoNs - startMonoNs : 0n;
      const endUnixNs = startUnixNs + durationNs;

      const reqHeaderSan = sanitizeHttpHeaderEntries(lastHopHeaders);
      for (const n of reqHeaderSan.redactedHeaderNames) {
        collectedReqRedacted.add(n);
      }
      const resHeaderSan = resHeaders ? sanitizeHttpHeaderEntries(resHeaders) : { entries: [], redactedHeaderNames: [] };
      const redactedHeaderNames = mergeRedactedHeaderNames(
        Array.from(collectedReqRedacted),
        resHeaderSan.redactedHeaderNames,
      );

      const redUrl = redactUrl(finalUrl, {
        maxFieldBytes: client.config.maxFieldBytes,
        allowRouteTemplateParams: false,
      });

      const reqCap = lastHopReqBodyCap;
      const finalResCap = resCap ?? {
        omitted: true,
        truncated: false,
        bytes: 0,
        contentType: parseContentTypeHeader(resHeaders?.get?.("content-type")),
        contentEncoding: parseContentEncodingHeader(resHeaders?.get?.("content-encoding")),
        isBinary: isBinaryContentType(parseContentTypeHeader(resHeaders?.get?.("content-type"))) === true,
        preview: undefined,
      };

      const bodyOmitted = reqCap.omitted && finalResCap.omitted;
      const payload = {
        direction: "outbound",
        method: normalizeHttpMethod(finalMethod),
        route: redUrl.route,
        target_host: redUrl.targetHost,
        status_code: statusCode,
        outcome,
        body_omitted: bodyOmitted,
        request_headers: reqHeaderSan.entries,
        response_headers: resHeaderSan.entries,
        redacted_header_names: redactedHeaderNames,
        request_body_omitted: reqCap.omitted,
        response_body_omitted: finalResCap.omitted,
        request_body_truncated: reqCap.truncated,
        response_body_truncated: finalResCap.truncated,
        request_body_bytes: reqCap.bytes,
        response_body_bytes: finalResCap.bytes,
        request_is_binary: reqCap.isBinary,
        response_is_binary: finalResCap.isBinary,
        span_id: childSpanId,
        parent_span_id: parentSpanId,
        time_unix_ns: startUnixNs,
        end_unix_ns: endUnixNs,
        duration_ns: durationNs,
        mono_ns: startMonoNs,
        completeness:
          completeness === "partial"
            ? "partial"
            : redirectHopsTruncated || sseResult?.stream_truncated
              ? "truncated"
              : completeness,
        evidence_source: options.evidenceSource ?? "instrumented_span",
      };

      if (reqCap.contentType !== null) {
        payload.request_content_type = reqCap.contentType;
      }
      if (finalResCap.contentType !== null) {
        payload.response_content_type = finalResCap.contentType;
      }
      if (reqCap.contentEncoding !== null) {
        payload.request_content_encoding = reqCap.contentEncoding;
      }
      if (finalResCap.contentEncoding !== null) {
        payload.response_content_encoding = finalResCap.contentEncoding;
      }
      if (!reqCap.omitted && reqCap.preview !== undefined) {
        payload.request_body_preview = reqCap.preview;
      }
      if (!finalResCap.omitted && finalResCap.preview !== undefined) {
        payload.response_body_preview = finalResCap.preview;
      }
      if (redirectHops.length > 0) {
        payload.redirect_hops = redirectHops;
      }
      if (sseResult !== null) {
        payload.streaming = true;
        payload.stream_protocol = sseResult.stream_protocol;
        payload.stream_event_count = sseResult.stream_event_count;
        payload.stream_bytes_captured = sseResult.stream_bytes_captured;
        payload.stream_truncated = sseResult.stream_truncated;
        if (sseResult.stream_events.length > 0) {
          payload.stream_events = sseResult.stream_events;
        }
      }
      if (firstByteMonoNs !== null) {
        const firstNs = firstByteMonoNs >= startMonoNs ? firstByteMonoNs - startMonoNs : 0n;
        payload.first_byte_ns = firstNs;
        const lastRef = lastByteMonoNs !== null ? lastByteMonoNs : endMonoNs;
        const lastNs = lastRef >= startMonoNs ? lastRef - startMonoNs : firstNs;
        payload.last_byte_ns = lastNs >= firstNs ? lastNs : firstNs;
      }
      if (errorCode !== null) {
        payload.error_code = errorCode;
      }
      if (errorMessage !== null) {
        payload.error_message_redacted = errorMessage;
      }

      runWithExactSnapshot(client, parentCtx, () => {
        client.recordHttpRequest(payload);
      });
    } catch {
      // Fail-open: never disturb outbound fetch result.
    }
  };

  let followedRedirect = false;

  try {
    if (parsedSri?.invalid) {
      throw new TypeError("fetch failed", {
        cause: new Error("integrity mismatch"),
      });
    }

    if (needsRequestBodyRead && !requestHasNonReplayableBody && requiresNonStreamingBody) {
      if (effectiveKeepalive) {
        const keepaliveBuf = await readBoundedBody(requestInput.body, KEEPALIVE_MAX_BODY_BYTES);
        if (keepaliveBuf === null) {
          throw new TypeError("fetch failed", {
            cause: new Error("keepalive body exceeds 64 KiB limit"),
          });
        }
        currentBody = keepaliveBuf;
      } else if (requestInput.mode === effectiveMode) {
        currentBody = Buffer.from(await requestInput.arrayBuffer());
      } else {
        const nonStreamBuf = await readBoundedBody(requestInput.body, maxRedirectBodyBytes);
        if (nonStreamBuf === null) {
          throw new TypeError("fetch failed", {
            cause: new Error(
              'If request is made from ReadableStream, mode should be "same-origin" or "cors"',
            ),
          });
        }
        currentBody = nonStreamBuf;
      }
    }

    let response;
    let firstByteMonoNs = null;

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
      lastHopHeaders = hopHeaders;

      for (const name of redactHeaders(hopHeaders, { maxFieldBytes: client.config.maxFieldBytes })
        .redactedHeaderNames) {
        collectedReqRedacted.add(name);
      }

      const hopInit = {
        ...(requestDefaults ?? {}),
        ...safeInit,
        method: currentMethod,
        headers: hopHeaders,
        redirect: "manual",
      };
      const effectiveRef = computeEffectiveReferrer(
        currentReferrer,
        currentReferrerPolicy,
        currentUrl,
      );
      if (effectiveRef !== undefined) {
        // Carry forward the already-reduced referrer monotonically so a later permissive
        // redirect Referrer-Policy (e.g. `unsafe-url`) cannot resurrect suppressed paths.
        currentReferrer = effectiveRef;
        hopInit.referrer = effectiveRef;
      }
      if (currentReferrerPolicy !== undefined) {
        hopInit.referrerPolicy = currentReferrerPolicy;
      }
      if (verifySriManually) {
        // Apply SRI only to the terminal response, never intermediate redirect bodies.
        hopInit.integrity = "";
      }
      if (effectiveSignal !== undefined) {
        hopInit.signal = effectiveSignal;
      }

      let hopInput;
      if (hop === 0 && replayCapture) {
        hopInput = currentUrl;
        hopInit.body = replayCapture.stream;
        if (hopInit.duplex === undefined) {
          hopInit.duplex = "half";
        }
      } else if (hop === 0 && requestInput && !hasInitBody && currentBody === undefined) {
        // Let native fetch use Request's own body and duplex semantics on the initial hop.
        hopInput = input;
        delete hopInit.body;
      } else if (currentBody !== undefined && currentBody !== null) {
        hopInput = hop === 0 && !requestInput ? input : currentUrl;
        hopInit.body = currentBody;
        if (
          hopInit.duplex === undefined &&
          typeof ReadableStream !== "undefined" &&
          currentBody instanceof ReadableStream
        ) {
          hopInit.duplex = "half";
        }
      } else {
        hopInput = hop === 0 && !requestInput ? input : currentUrl;
        delete hopInit.body;
      }

      lastHopReqBodyCap = inspectSyncOutboundBody(
        currentBody,
        hopHeaders,
        syntheticAllowed,
        maxPreviewBytes,
      );

      const hopStartMonoNs = nowMonoNs();
      response = await fetchImpl(hopInput, hopInit);
      const hopEndMonoNs = nowMonoNs();
      const hopDurationNs = hopEndMonoNs >= hopStartMonoNs ? hopEndMonoNs - hopStartMonoNs : 0n;

      if (replayCapture && lastHopReqBodyCap.bytes === 0) {
        const readBytes = replayCapture.getTotalReadBytes();
        if (readBytes > 0) {
          lastHopReqBodyCap = {
            ...lastHopReqBodyCap,
            bytes: readBytes,
            truncated: readBytes > maxPreviewBytes,
          };
        }
      }

      const status = response?.status ?? 200;
      const location =
        response?.headers && typeof response.headers.get === "function"
          ? response.headers.get("location")
          : null;

      if (!REDIRECT_STATUSES.has(status) || !location) {
        firstByteMonoNs = hopEndMonoNs;
        break;
      }

      if (callerRedirectMode === "manual") {
        firstByteMonoNs = hopEndMonoNs;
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

      if (redirectHops.length < MAX_REDIRECT_HOPS_RECORDED) {
        const hopUrlRed = redactUrl(currentUrl, { maxFieldBytes: 512 });
        const hopEntry = {
          hop_index: redirectHops.length,
          method: normalizeHttpMethod(currentMethod),
          url_redacted: hopUrlRed.url,
          status_code: clampStatusCode(status, null),
          duration_ns: hopDurationNs.toString(),
          provenance: "fetch_wrapper",
        };
        if (hopUrlRed.targetHost !== null) {
          hopEntry.target_host = hopUrlRed.targetHost;
        }
        redirectHops.push(hopEntry);
      } else {
        redirectHopsTruncated = true;
      }

      // Apply Fetch spec redirect Referrer-Policy update (W3C Referrer Policy §8.1).
      const rawRedirectRp =
        response?.headers && typeof response.headers.get === "function"
          ? response.headers.get("referrer-policy")
          : null;
      const parsedRedirectRp = parseReferrerPolicyHeader(rawRedirectRp);
      if (parsedRedirectRp !== null) {
        currentReferrerPolicy = parsedRedirectRp;
        if (parsedRedirectRp === "no-referrer") {
          currentReferrer = "";
          baseHeaders.delete("referer");
        } else if (parsedRedirectRp !== "unsafe-url") {
          baseHeaders.delete("referer");
        }
      }

      // Apply Fetch spec cross-origin mode enforcement and sensitive header stripping.
      const prevOrigin = safeOrigin(currentUrl);
      if (prevOrigin && nextUrlObj.origin !== prevOrigin) {
        if (effectiveMode === "same-origin") {
          response?.body?.cancel?.().catch(() => {});
          throw new TypeError("fetch failed", {
            cause: new Error('request mode cannot be "same-origin"'),
          });
        }
        if (currentReferrerPolicy === "same-origin") {
          baseHeaders.delete("referer");
        }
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
        hasNonReplayableBody = false;
        replayCapture?.release();
        replayCapture = null;
        for (const h of BODY_HEADER_NAMES) {
          baseHeaders.delete(h);
        }
      } else if (hasNonReplayableBody) {
        response?.body?.cancel?.().catch(() => {});
        throw new TypeError("fetch failed", {
          cause: new Error("Request body is not replayable on redirect"),
        });
      } else if (replayCapture) {
        // Materialize the bounded replay buffer once for body-preserving redirects (307/308).
        const replayBuf = await replayCapture.getReplayBuffer();
        replayCapture.release();
        replayCapture = null;
        if (replayBuf === null) {
          response?.body?.cancel?.().catch(() => {});
          throw new TypeError(
            "fetch failed: streaming Request body exceeded replay buffer limit on redirect",
          );
        }
        currentBody = replayBuf;
      }

      followedRedirect = true;
      response?.body?.cancel?.().catch(() => {});
      currentUrl = nextUrlObj.toString();
    }

    if (verifySriManually && parsedSri !== null && response && typeof response.clone === "function") {
      const bodyBuf = Buffer.from(await response.clone().arrayBuffer());
      if (!verifySriDigest(bodyBuf, parsedSri)) {
        response.body?.cancel?.().catch(() => {});
        throw new TypeError("fetch failed", {
          cause: new Error("integrity mismatch"),
        });
      }
    }

    const resHeaders = response?.headers ?? null;
    const resContentType = parseContentTypeHeader(resHeaders?.get?.("content-type"));
    const resContentEncoding = parseContentEncodingHeader(resHeaders?.get?.("content-encoding"));
    const resCompressed = isSupportedCompression(resContentEncoding);
    const resBinaryByCt = isBinaryContentType(resContentType);
    const resIsSse = isSseContentType(resContentType);
    const resStatus = clampStatusCode(response?.status, 200);
    const successOutcome = followedRedirect ? "redirected" : "completed";

    // Passive ReadableStream wrapper for SSE streams or explicit response observation.
    if (
      (resIsSse || options.observeResponseBody === true) &&
      response?.body &&
      typeof response.body.getReader === "function"
    ) {
      const reader = response.body.getReader();
      const sseParser = resIsSse ? createSseParser(syntheticAllowed) : null;
      const bodyChunks = [];
      let capturedBytes = 0;
      let totalResBytes = 0;
      let resOverflow = false;
      let resSniffBinary = false;
      let resSniffedBytes = 0;
      let lastByteMonoNs = firstByteMonoNs;

      const finishObservedStream = ({ aborted = false, streamErr = null } = {}) => {
        const sseResult = sseParser ? sseParser.finish(Boolean(aborted || streamErr !== null)) : null;
        const resCap = resIsSse
          ? {
              omitted: !syntheticAllowed,
              truncated: Boolean(sseResult?.stream_truncated || aborted || streamErr !== null),
              bytes: totalResBytes,
              contentType: resContentType,
              contentEncoding: resContentEncoding,
              isBinary: false,
              preview: undefined,
            }
          : finalizeBodyCapture({
              chunks: bodyChunks,
              totalBytes: totalResBytes,
              overflow: resOverflow,
              contentType: resContentType,
              contentEncoding: resContentEncoding,
              binaryByCt: resBinaryByCt,
              sniffBinary: resSniffBinary,
              syntheticAllowed,
              maxPreviewBytes,
              alreadyDecoded: true,
              incomplete: Boolean(aborted || streamErr !== null),
            });

        if (streamErr !== null) {
          const classified = classifyFetchError(streamErr, effectiveSignal);
          emitFetchEvent({
            finalUrl: currentUrl,
            finalMethod: currentMethod,
            statusCode: resStatus,
            outcome: classified.outcome,
            resHeaders,
            resCap,
            sseResult,
            firstByteMonoNs,
            lastByteMonoNs,
            errorCode: classified.errorCode,
            errorMessage: classified.errorMessage,
            completeness: "partial",
          });
        } else if (aborted) {
          emitFetchEvent({
            finalUrl: currentUrl,
            finalMethod: currentMethod,
            statusCode: resStatus,
            outcome: "client_aborted",
            resHeaders,
            resCap,
            sseResult,
            firstByteMonoNs,
            lastByteMonoNs,
            errorCode: "ABORT_ERR",
            errorMessage: "response stream cancelled before completion",
            completeness: "partial",
          });
        } else {
          emitFetchEvent({
            finalUrl: currentUrl,
            finalMethod: currentMethod,
            statusCode: resStatus,
            outcome: successOutcome,
            resHeaders,
            resCap,
            sseResult,
            firstByteMonoNs,
            lastByteMonoNs,
            completeness: sseResult?.stream_truncated ? "truncated" : "complete",
          });
        }
      };

      const passThrough = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              finishObservedStream({ aborted: false });
              controller.close();
              return;
            }
            if (value && value.byteLength > 0) {
              lastByteMonoNs = nowMonoNs();
              const buf = Buffer.from(
                new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
              );
              totalResBytes += buf.byteLength;
              if (sseParser) {
                sseParser.pushBuffer(buf);
              } else {
                if (
                  resBinaryByCt === null &&
                  !resCompressed &&
                  !resSniffBinary &&
                  resSniffedBytes < MAX_BINARY_SNIFF_BYTES
                ) {
                  const remain = MAX_BINARY_SNIFF_BYTES - resSniffedBytes;
                  const slice = buf.byteLength > remain ? buf.subarray(0, remain) : buf;
                  if (bufferLooksBinary(slice)) {
                    resSniffBinary = true;
                  }
                  resSniffedBytes += slice.byteLength;
                }
                const cap =
                  syntheticAllowed && resBinaryByCt !== true
                    ? resCompressed
                      ? MAX_COMPRESSED_CAPTURE_BYTES
                      : maxPreviewBytes + 1
                    : 0;
                if (cap > 0) {
                  if (capturedBytes < cap) {
                    const room = cap - capturedBytes;
                    const take = buf.byteLength > room ? buf.subarray(0, room) : buf;
                    bodyChunks.push(Buffer.from(take));
                    capturedBytes += take.byteLength;
                    if (buf.byteLength > room) {
                      resOverflow = true;
                    }
                  } else {
                    resOverflow = true;
                  }
                }
              }
            }
            controller.enqueue(value);
          } catch (streamErr) {
            finishObservedStream({ aborted: false, streamErr });
            controller.error(streamErr);
          }
        },
        async cancel(reason) {
          finishObservedStream({ aborted: true });
          try {
            await reader.cancel(reason);
          } catch {
            // Ignore cancel errors.
          }
        },
      });

      return wrapObservedResponse(response, passThrough, followedRedirect);
    }

    // Under project-scoped synthetic opt-in, capture a strictly bounded non-SSE
    // preview asynchronously via `body.tee()` so `instrumentedFetch` resolves
    // immediately upon response headers even for open chunked streaming responses.
    const headerContentLen = parseContentLength(resHeaders?.get?.("content-length"));
    if (
      syntheticAllowed &&
      resBinaryByCt !== true &&
      response?.body &&
      typeof response.body.tee === "function"
    ) {
      const [callerBranch, previewBranch] = response.body.tee();
      const callerReader = callerBranch.getReader();
      const previewReader = previewBranch.getReader();
      const cap = resCompressed ? MAX_COMPRESSED_CAPTURE_BYTES : maxPreviewBytes + 1;
      let callerCancelled = false;
      let lastByteMonoNs = firstByteMonoNs;

      const previewDone = (async () => {
        const chunks = [];
        let totalBytes = 0;
        let overflow = false;
        let streamErr = null;
        try {
          while (true) {
            const { done, value } = await previewReader.read();
            if (done) {
              break;
            }
            if (value && value.byteLength > 0) {
              lastByteMonoNs = nowMonoNs();
              const buf = Buffer.from(
                new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
              );
              totalBytes += buf.byteLength;
              if (totalBytes <= cap) {
                chunks.push(buf);
              } else {
                const room = Math.max(0, cap - (totalBytes - buf.byteLength));
                if (room > 0) {
                  chunks.push(Buffer.from(buf.subarray(0, room)));
                }
                overflow = true;
                // Do not await `previewReader.cancel()` on a tee branch; WHATWG
                // Streams waits for the sibling branch to cancel/close before
                // settling, which would block while the caller still reads.
                try {
                  previewReader.cancel().catch(() => {});
                } catch {
                  // Ignore cancel errors.
                }
                break;
              }
            }
          }
        } catch (err) {
          streamErr = err;
        } finally {
          try {
            previewReader.releaseLock();
          } catch {
            // Ignore release errors.
          }
        }

        const effectiveBytes =
          headerContentLen !== null && headerContentLen > totalBytes
            ? headerContentLen
            : totalBytes;
        const sniffBinary =
          resBinaryByCt === null && !resCompressed && chunks.length > 0
            ? bufferLooksBinary(chunks[0])
            : false;
        const resCap = finalizeBodyCapture({
          chunks,
          totalBytes: effectiveBytes,
          overflow,
          contentType: resContentType,
          contentEncoding: resContentEncoding,
          binaryByCt: resBinaryByCt,
          sniffBinary,
          syntheticAllowed,
          maxPreviewBytes,
          alreadyDecoded: true,
          incomplete: Boolean(callerCancelled || streamErr !== null),
        });

        if (streamErr !== null) {
          const classified = classifyFetchError(streamErr, effectiveSignal);
          emitFetchEvent({
            finalUrl: currentUrl,
            finalMethod: currentMethod,
            statusCode: resStatus,
            outcome: classified.outcome,
            resHeaders,
            resCap,
            firstByteMonoNs,
            lastByteMonoNs,
            errorCode: classified.errorCode,
            errorMessage: classified.errorMessage,
            completeness: "partial",
          });
        } else if (callerCancelled) {
          emitFetchEvent({
            finalUrl: currentUrl,
            finalMethod: currentMethod,
            statusCode: resStatus,
            outcome: "client_aborted",
            resHeaders,
            resCap,
            firstByteMonoNs,
            lastByteMonoNs,
            errorCode: "ABORT_ERR",
            errorMessage: "response stream cancelled before completion",
            completeness: "partial",
          });
        } else {
          emitFetchEvent({
            finalUrl: currentUrl,
            finalMethod: currentMethod,
            statusCode: resStatus,
            outcome: successOutcome,
            resHeaders,
            resCap,
            firstByteMonoNs,
            lastByteMonoNs,
            completeness: "complete",
          });
        }
      })();

      const callerStream = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await callerReader.read();
            if (done) {
              await previewDone;
              controller.close();
              return;
            }
            controller.enqueue(value);
          } catch (streamErr) {
            await previewDone.catch(() => {});
            controller.error(streamErr);
          }
        },
        async cancel(reason) {
          callerCancelled = true;
          try {
            previewReader.cancel(reason).catch(() => {});
          } catch {
            // Ignore cancel errors.
          }
          try {
            await callerReader.cancel(reason);
          } catch {
            // Ignore cancel errors.
          }
          await previewDone.catch(() => {});
        },
      });

      return wrapObservedResponse(response, callerStream, followedRedirect);
    }

    if (followedRedirect) {
      markResponseRedirected(response);
    }

    const bytes = headerContentLen ?? 0;
    const cap = resCompressed ? MAX_COMPRESSED_CAPTURE_BYTES : maxPreviewBytes;
    const resCap = {
      omitted: true,
      truncated: bytes > cap,
      bytes,
      contentType: resContentType,
      contentEncoding: resContentEncoding,
      isBinary: resBinaryByCt === true,
      preview: undefined,
    };

    emitFetchEvent({
      finalUrl: currentUrl,
      finalMethod: currentMethod,
      statusCode: resStatus,
      outcome: successOutcome,
      resHeaders,
      resCap,
      firstByteMonoNs,
      lastByteMonoNs: nowMonoNs(),
      completeness: "complete",
    });
    return response;
  } catch (err) {
    const classified = classifyFetchError(err, effectiveSignal);
    // Never invent 200 or 599 on cancelled, timed-out, or failed outbound requests.
    emitFetchEvent({
      finalUrl: currentUrl,
      finalMethod: currentMethod,
      statusCode: null,
      outcome: classified.outcome,
      resHeaders: null,
      resCap: null,
      errorCode: classified.errorCode,
      errorMessage: classified.errorMessage,
      completeness: "partial",
    });
    throw err;
  } finally {
    replayCapture?.release();
    replayCapture = null;
  }
}
