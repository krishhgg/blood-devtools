import http from "node:http";
import https from "node:https";
import { gzip as gzipCallback } from "node:zlib";
import { promisify } from "node:util";
import { CONTRACT_ID, MAX_CONTRACT_BATCH_EVENTS, SCHEMA_VERSION } from "./config.mjs";
import { generateOpaqueId } from "./context.mjs";

const gzipAsync = promisify(gzipCallback);

const WALL_BASE_NS = BigInt(Date.now()) * 1_000_000n;
const MONO_BASE_NS = process.hrtime.bigint();
const MAX_U64_DECIMAL_STR = "18446744073709551615";
const SAMPLE_BATCH_ID = "batch_000000000000000000000000";

const DEFINITE_NON_DELIVERY_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

export function nowUnixNs() {
  const delta = process.hrtime.bigint() - MONO_BASE_NS;
  return WALL_BASE_NS + (delta >= 0n ? delta : 0n);
}

export function nowMonoNs() {
  return process.hrtime.bigint();
}

export function measureBatchWrapperBytes(
  producerId,
  {
    batchId = SAMPLE_BATCH_ID,
    sentUnixNs = MAX_U64_DECIMAL_STR,
    droppedBeforeBatch = MAX_U64_DECIMAL_STR,
  } = {},
) {
  const skeleton = {
    contract_id: CONTRACT_ID,
    schema_version: SCHEMA_VERSION,
    batch_id: batchId,
    producer_id: producerId,
    sent_unix_ns: sentUnixNs,
    dropped_before_batch: droppedBeforeBatch,
    events: [],
  };
  return Buffer.byteLength(JSON.stringify(skeleton), "utf8");
}

export function parseRetryAfterMs(headerValue, maxRetryDelayMs) {
  if (headerValue === undefined || headerValue === null) {
    return null;
  }
  const raw = Array.isArray(headerValue) ? headerValue[0] : String(headerValue);
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^[0-9]+(?:\.[0-9]+)?$/.test(trimmed)) {
    const ms = Math.ceil(Number(trimmed) * 1000);
    if (!Number.isFinite(ms) || ms < 0) {
      return 0;
    }
    return Math.min(ms, maxRetryDelayMs);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.max(0, dateMs - Date.now());
    return Math.min(delta, maxRetryDelayMs);
  }
  return null;
}

function sleepAbortable(ms, signal, handleControl) {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      handleControl?.unregisterTimer(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      handleControl?.unregisterTimer(timer);
      resolve();
    }, ms);
    handleControl?.registerTimer(timer);
    if (!handleControl?.shouldRef()) {
      timer.unref();
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

const MAX_COLLECTOR_RESPONSE_BYTES = 64 * 1024;

function toNonNegativeReceiptInt(raw) {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === "string" && /^[0-9]+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n >= 0) {
      return n;
    }
  }
  if (Array.isArray(raw)) {
    return raw.length;
  }
  return null;
}

function parseCollectorBatchReceipt(responseBody, batchEventCount) {
  if (!responseBody || typeof responseBody !== "object" || Array.isArray(responseBody)) {
    return {
      accepted: batchEventCount,
      duplicates: 0,
      rejected: 0,
      structured: false,
    };
  }

  const rawAccepted =
    responseBody.accepted ?? responseBody.accepted_count ?? responseBody.acceptedEvents;
  const rawDuplicates =
    responseBody.duplicates ??
    responseBody.duplicate ??
    responseBody.duplicate_count ??
    responseBody.duplicateEvents;
  const rawRejected =
    responseBody.rejected ?? responseBody.rejected_count ?? responseBody.rejectedEvents;

  const parsedAccepted = toNonNegativeReceiptInt(rawAccepted);
  const parsedDuplicates = toNonNegativeReceiptInt(rawDuplicates);
  const parsedRejected = toNonNegativeReceiptInt(rawRejected);

  if (parsedAccepted === null && parsedDuplicates === null && parsedRejected === null) {
    return {
      accepted: batchEventCount,
      duplicates: 0,
      rejected: 0,
      structured: false,
    };
  }

  const rejected = Math.min(batchEventCount, parsedRejected ?? 0);
  const remainingAfterRejected = Math.max(0, batchEventCount - rejected);
  const duplicates = Math.min(remainingAfterRejected, parsedDuplicates ?? 0);
  const accepted =
    parsedAccepted !== null
      ? Math.min(remainingAfterRejected - duplicates, parsedAccepted)
      : Math.max(0, remainingAfterRejected - duplicates);

  return {
    accepted,
    duplicates,
    rejected,
    structured: true,
  };
}

function httpPostBatch(collector, encoded, producerToken, timeoutMs, signal, handleControl) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        ok: false,
        retryable: false,
        definiteNonDelivery: false,
        aborted: true,
        errorCode: "ABORTED",
      });
      return;
    }

    const transportLib = collector.protocol === "https:" ? https : http;
    const headers = {
      "content-type": "application/json",
      "content-length": String(encoded.body.byteLength),
      connection: "close",
    };
    if (encoded.gzipped) {
      headers["content-encoding"] = "gzip";
    }
    if (producerToken) {
      headers.authorization = `Bearer ${producerToken}`;
    }

    let settled = false;
    let req;
    let reqTimer = null;
    let attachedSocket = null;

    const cleanupHandles = () => {
      if (reqTimer !== null) {
        clearTimeout(reqTimer);
        handleControl?.unregisterTimer(reqTimer);
        reqTimer = null;
      }
      if (attachedSocket !== null) {
        handleControl?.unregisterSocket(attachedSocket);
        attachedSocket = null;
      }
    };

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      cleanupHandles();
      resolve(result);
    };

    const onAbort = () => {
      if (req && !req.destroyed) {
        req.destroy();
      }
      finish({
        ok: false,
        retryable: false,
        definiteNonDelivery: false,
        aborted: true,
        errorCode: "ABORTED",
      });
    };

    try {
      req = transportLib.request(
        {
          protocol: collector.protocol,
          hostname: collector.hostname,
          port: collector.port,
          path: collector.path,
          method: "POST",
          headers,
          agent: false,
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const retryAfterHeader = res.headers["retry-after"];
          const is2xx = statusCode >= 200 && statusCode < 300;
          const responseChunks = [];
          let responseBytes = 0;
          let responseOverflowed = false;

          if (is2xx) {
            res.on("data", (chunk) => {
              if (responseOverflowed) {
                return;
              }
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              if (responseBytes + buf.byteLength > MAX_COLLECTOR_RESPONSE_BYTES) {
                responseOverflowed = true;
                responseChunks.length = 0;
                return;
              }
              responseChunks.push(buf);
              responseBytes += buf.byteLength;
            });
          } else {
            res.resume();
          }

          res.once("end", () => {
            if (is2xx) {
              let responseBody = null;
              if (!responseOverflowed && responseChunks.length > 0) {
                try {
                  const text = Buffer.concat(responseChunks, responseBytes).toString("utf8").trim();
                  if (text.length > 0) {
                    responseBody = JSON.parse(text);
                  }
                } catch {
                  responseBody = null;
                }
              }
              finish({ ok: true, statusCode, responseBody });
              return;
            }
            if (statusCode === 503 || statusCode === 429) {
              finish({
                ok: false,
                retryable: true,
                definiteNonDelivery: true,
                statusCode,
                retryAfterHeader,
              });
              return;
            }
            if (
              statusCode === 408 ||
              statusCode === 500 ||
              statusCode === 502 ||
              statusCode === 504
            ) {
              finish({
                ok: false,
                retryable: true,
                definiteNonDelivery: false,
                statusCode,
              });
              return;
            }
            finish({
              ok: false,
              retryable: false,
              rejected: statusCode >= 400 && statusCode < 500,
              definiteNonDelivery: false,
              statusCode,
            });
          });
          res.once("error", (err) => {
            finish({
              ok: false,
              retryable: true,
              definiteNonDelivery: false,
              errorCode: err?.code || "RES_ERROR",
            });
          });
        },
      );

      // Unreference background transport sockets so short-lived processes never hang
      // waiting on a slow collector, while still ref'ing them during explicit flush/shutdown.
      req.on("socket", (socket) => {
        attachedSocket = socket;
        handleControl?.registerSocket(socket);
        if (!handleControl?.shouldRef() && typeof socket.unref === "function") {
          socket.unref();
        }
        socket.once("connect", () => {
          if (!handleControl?.shouldRef() && typeof socket.unref === "function") {
            socket.unref();
          }
        });
        socket.once("close", () => {
          if (attachedSocket === socket) {
            attachedSocket = null;
          }
          handleControl?.unregisterSocket(socket);
        });
      });

      reqTimer = setTimeout(() => {
        if (req && !req.destroyed) {
          req.destroy();
        }
        finish({
          ok: false,
          retryable: true,
          definiteNonDelivery: false,
          errorCode: "ETIMEDOUT",
        });
      }, Math.max(1, Math.floor(timeoutMs)));
      handleControl?.registerTimer(reqTimer);
      if (!handleControl?.shouldRef()) {
        reqTimer.unref();
      }

      req.once("error", (err) => {
        const code = err?.code || "NET_ERROR";
        finish({
          ok: false,
          retryable: true,
          definiteNonDelivery: DEFINITE_NON_DELIVERY_CODES.has(code),
          errorCode: code,
        });
      });

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      req.end(encoded.body);
    } catch (err) {
      finish({
        ok: false,
        retryable: false,
        definiteNonDelivery: true,
        errorCode: err?.code || "REQ_INIT_ERROR",
      });
    }
  });
}

function createHeadQueue() {
  let items = [];
  let head = 0;

  function compact() {
    if (head === 0) {
      return;
    }
    if (head >= items.length) {
      items = [];
      head = 0;
      return;
    }
    if (head >= 1024 && head * 2 >= items.length) {
      items = items.slice(head);
      head = 0;
    }
  }

  return {
    get length() {
      return items.length - head;
    },
    peek() {
      return head < items.length ? items[head] : undefined;
    },
    push(value) {
      items.push(value);
    },
    shift() {
      if (head >= items.length) {
        return undefined;
      }
      const value = items[head];
      items[head] = undefined;
      head += 1;
      compact();
      return value;
    },
    clear() {
      items = [];
      head = 0;
    },
    forEach(fn) {
      for (let i = head; i < items.length; i += 1) {
        fn(items[i]);
      }
    },
  };
}

export function createTransport({ config, producerId }) {
  const mode = config.mode;

  // Off mode: zero-allocation fast path, zero timers, zero sockets, zero active handles.
  if (mode === "off") {
    return {
      mode,
      producerId,
      offer() {
        return { accepted: false, mode: "off" };
      },
      async flush() {
        return { ok: true, timedOut: false, remainingQueueLength: 0 };
      },
      async shutdown() {
        return { ok: true, timedOut: false, droppedShutdown: 0 };
      },
      stats() {
        return {
          mode,
          producerId,
          nextProducerSeq: "1",
          offered: 0,
          enqueued: 0,
          eventsSent: 0,
          acceptedEvents: 0,
          duplicateEvents: 0,
          rejectedEvents: 0,
          eventsDiscardedNullSink: 0,
          batchesBuilt: 0,
          batchesSent: 0,
          batchesPartiallyRejected: 0,
          batchesDiscardedNullSink: 0,
          batchesRetried: 0,
          batchesRejected: 0,
          batchesFailed: 0,
          droppedQueueFull: 0,
          droppedQueueBytes: 0,
          droppedOversized: 0,
          droppedTransport: 0,
          droppedShutdown: 0,
          pendingDrops: "0",
          queueLength: 0,
          queueBytes: 0,
          transportErrors: 0,
          serializedBytes: 0,
          compressedBytes: 0,
        };
      },
    };
  }

  const maxBatchWrapperBytes = measureBatchWrapperBytes(producerId);

  let nextProducerSeq = 1n;
  let pendingDrops = 0n;
  const queue = createHeadQueue();
  let queueBytes = 0;

  let flushTimer = null;
  let drainPromise = null;
  let drainMicrotaskScheduled = false;
  let activeDeadlineMs = null;
  let shutdownDeadlineExceeded = false;
  let closed = false;
  let shutdownPromise = null;
  const abortController = new AbortController();

  // Reference-counting for explicit flush()/shutdown() callers so background sockets
  // and retry/request timers stay unref'd unless explicitly awaited.
  let explicitWaiters = 0;
  const activeSockets = new Set();
  const activeTimers = new Set();

  const handleControl = {
    shouldRef() {
      return explicitWaiters > 0;
    },
    registerSocket(socket) {
      activeSockets.add(socket);
    },
    unregisterSocket(socket) {
      activeSockets.delete(socket);
    },
    registerTimer(timer) {
      activeTimers.add(timer);
    },
    unregisterTimer(timer) {
      activeTimers.delete(timer);
    },
  };

  function acquireExplicitWait() {
    explicitWaiters += 1;
    if (explicitWaiters === 1) {
      for (const socket of activeSockets) {
        if (typeof socket.ref === "function") {
          socket.ref();
        }
      }
      for (const timer of activeTimers) {
        if (typeof timer.ref === "function") {
          timer.ref();
        }
      }
    }
  }

  function releaseExplicitWait() {
    explicitWaiters = Math.max(0, explicitWaiters - 1);
    if (explicitWaiters === 0) {
      for (const socket of activeSockets) {
        if (typeof socket.unref === "function") {
          socket.unref();
        }
      }
      for (const timer of activeTimers) {
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }
    }
  }

  const counters = {
    offered: 0,
    enqueued: 0,
    eventsSent: 0,
    acceptedEvents: 0,
    duplicateEvents: 0,
    rejectedEvents: 0,
    eventsDiscardedNullSink: 0,
    batchesBuilt: 0,
    batchesSent: 0,
    batchesPartiallyRejected: 0,
    batchesDiscardedNullSink: 0,
    batchesRetried: 0,
    batchesRejected: 0,
    batchesFailed: 0,
    droppedQueueFull: 0,
    droppedQueueBytes: 0,
    droppedOversized: 0,
    droppedTransport: 0,
    droppedShutdown: 0,
    transportErrors: 0,
    serializedBytes: 0,
    compressedBytes: 0,
  };

  function clearFlushTimer() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function scheduleBackgroundDrain() {
    if (closed || drainMicrotaskScheduled || drainPromise !== null || queue.length === 0) {
      return;
    }
    drainMicrotaskScheduled = true;
    queueMicrotask(() => {
      drainMicrotaskScheduled = false;
      if (!closed && queue.length > 0) {
        void kickDrain(null);
      }
    });
  }

  function scheduleFlushTimer() {
    if (closed || flushTimer !== null || config.flushIntervalMs <= 0 || queue.length === 0) {
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (queue.length > 0) {
        void kickDrain(null);
      }
    }, config.flushIntervalMs);
    flushTimer.unref();
  }

  function offer(envelope) {
    if (closed) {
      counters.droppedShutdown += 1;
      return { accepted: false, droppedReason: "shutdown" };
    }

    // Assign monotonic producer_seq STRICTLY BEFORE queue admission / drop checks.
    const assignedSeq = nextProducerSeq;
    nextProducerSeq += 1n;
    envelope.producer_id = producerId;
    envelope.producer_seq = assignedSeq.toString();
    counters.offered += 1;

    let byteLength;
    try {
      byteLength = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    } catch {
      pendingDrops += 1n;
      counters.droppedOversized += 1;
      return {
        accepted: false,
        producerSeq: envelope.producer_seq,
        droppedReason: "serialization_error",
      };
    }

    // Check against the verified serialized batch wrapper upper bound for this producerId.
    if (
      byteLength + maxBatchWrapperBytes > config.maxBatchBytes ||
      byteLength > config.maxQueueBytes
    ) {
      pendingDrops += 1n;
      counters.droppedOversized += 1;
      return {
        accepted: false,
        producerSeq: envelope.producer_seq,
        droppedReason: "oversized",
      };
    }

    if (config.dropPolicy === "drop_oldest") {
      while (
        queue.length >= config.maxQueueEvents ||
        (queue.length > 0 && queueBytes + byteLength > config.maxQueueBytes)
      ) {
        const wasCountFull = queue.length >= config.maxQueueEvents;
        const evicted = queue.shift();
        queueBytes -= evicted.byteLength;
        const lost = evicted.droppedBefore + 1n;
        const nextFront = queue.peek();
        if (nextFront !== undefined) {
          nextFront.droppedBefore += lost;
        } else {
          pendingDrops += lost;
        }
        if (wasCountFull) {
          counters.droppedQueueFull += 1;
        } else {
          counters.droppedQueueBytes += 1;
        }
      }
      queue.push({ envelope, byteLength, droppedBefore: pendingDrops });
      pendingDrops = 0n;
      queueBytes += byteLength;
      counters.enqueued += 1;
    } else {
      if (queue.length >= config.maxQueueEvents) {
        pendingDrops += 1n;
        counters.droppedQueueFull += 1;
        return {
          accepted: false,
          producerSeq: envelope.producer_seq,
          droppedReason: "queue_full",
        };
      }
      if (queueBytes + byteLength > config.maxQueueBytes) {
        pendingDrops += 1n;
        counters.droppedQueueBytes += 1;
        return {
          accepted: false,
          producerSeq: envelope.producer_seq,
          droppedReason: "queue_bytes",
        };
      }
      queue.push({ envelope, byteLength, droppedBefore: pendingDrops });
      pendingDrops = 0n;
      queueBytes += byteLength;
      counters.enqueued += 1;
    }

    if (
      queue.length >= config.maxBatchEvents ||
      queueBytes + maxBatchWrapperBytes >= config.maxBatchBytes
    ) {
      clearFlushTimer();
      scheduleBackgroundDrain();
    } else {
      scheduleFlushTimer();
    }

    return { accepted: true, producerSeq: envelope.producer_seq };
  }

  function popNextBatch() {
    if (queue.length === 0) {
      return null;
    }

    const batchId = generateOpaqueId("batch", 12);
    const sentUnixNs = nowUnixNs().toString();
    const droppedBeforeBatch = queue.peek().droppedBefore;
    const droppedBeforeStr = droppedBeforeBatch.toString();

    let batchBytes = measureBatchWrapperBytes(producerId, {
      batchId,
      sentUnixNs,
      droppedBeforeBatch: droppedBeforeStr,
    });

    const items = [];
    const maxItems = Math.min(config.maxBatchEvents, MAX_CONTRACT_BATCH_EVENTS);

    while (queue.length > 0 && items.length < maxItems) {
      const next = queue.peek();
      // Keep dropped_before_batch exact for events[0] by ending the batch before any later drop gap.
      if (items.length > 0 && next.droppedBefore > 0n) {
        break;
      }
      const addedBytes = next.byteLength + (items.length > 0 ? 1 : 0);
      if (items.length > 0 && batchBytes + addedBytes > config.maxBatchBytes) {
        break;
      }
      queue.shift();
      queueBytes -= next.byteLength;
      batchBytes += addedBytes;
      items.push(next);
    }

    if (items.length === 0) {
      return null;
    }

    const batch = {
      contract_id: CONTRACT_ID,
      schema_version: SCHEMA_VERSION,
      batch_id: batchId,
      producer_id: producerId,
      sent_unix_ns: sentUnixNs,
      dropped_before_batch: droppedBeforeStr,
      events: items.map((item) => item.envelope),
    };

    return { batch, droppedBeforeBatch };
  }

  async function encodeBatch(batch) {
    const raw = Buffer.from(JSON.stringify(batch), "utf8");
    counters.serializedBytes += raw.byteLength;

    if (
      config.gzip === "always" ||
      (config.gzip === true && raw.byteLength >= config.gzipThresholdBytes)
    ) {
      try {
        const compressed = await gzipAsync(raw);
        if (config.gzip === "always" || compressed.byteLength < raw.byteLength) {
          counters.compressedBytes += compressed.byteLength;
          return { body: compressed, gzipped: true };
        }
      } catch {
        // Fail open to uncompressed JSON.
      }
    }

    return { body: raw, gzipped: false };
  }

  function restoreUndeliveredDrops(droppedBeforeBatch, eventCount) {
    const lost = droppedBeforeBatch + BigInt(eventCount);
    if (lost <= 0n) {
      return;
    }
    const nextFront = queue.peek();
    if (nextFront !== undefined) {
      nextFront.droppedBefore += lost;
    } else {
      pendingDrops += lost;
    }
  }

  async function deliverBatch(popped) {
    const { batch, droppedBeforeBatch } = popped;
    counters.batchesBuilt += 1;

    // Serialize and optionally compress ONCE so retries carry byte-for-byte identical batch identity.
    const encoded = await encodeBatch(batch);

    if (mode === "null_sink") {
      counters.batchesDiscardedNullSink += 1;
      counters.eventsDiscardedNullSink += batch.events.length;
      return;
    }

    const producerToken = config.getProducerToken();
    let hadDefiniteNonDelivery = false;
    let hadAmbiguousAttempt = false;

    for (let attempt = 0; attempt <= config.maxRetries; attempt += 1) {
      if (abortController.signal.aborted) {
        shutdownDeadlineExceeded = true;
        hadAmbiguousAttempt = true;
        break;
      }

      let timeoutMs = config.requestTimeoutMs;
      if (activeDeadlineMs !== null) {
        const remaining = activeDeadlineMs - Date.now();
        if (remaining <= 0) {
          shutdownDeadlineExceeded = true;
          hadAmbiguousAttempt = true;
          break;
        }
        timeoutMs = Math.min(timeoutMs, remaining);
      }

      const outcome = await httpPostBatch(
        config.collector,
        encoded,
        producerToken,
        timeoutMs,
        abortController.signal,
        handleControl,
      );

      if (outcome.ok) {
        const receipt = parseCollectorBatchReceipt(outcome.responseBody, batch.events.length);
        const delivered = receipt.accepted + receipt.duplicates;
        counters.acceptedEvents += receipt.accepted;
        counters.duplicateEvents += receipt.duplicates;
        counters.rejectedEvents += receipt.rejected;
        counters.eventsSent += delivered;
        if (receipt.rejected > 0) {
          counters.droppedTransport += receipt.rejected;
          if (delivered === 0) {
            counters.batchesRejected += 1;
          } else {
            counters.batchesSent += 1;
            counters.batchesPartiallyRejected += 1;
          }
        } else {
          counters.batchesSent += 1;
        }
        return;
      }

      counters.transportErrors += 1;

      if (outcome.definiteNonDelivery) {
        hadDefiniteNonDelivery = true;
      } else {
        hadAmbiguousAttempt = true;
      }

      if (outcome.aborted) {
        shutdownDeadlineExceeded = true;
      }

      if (outcome.rejected) {
        counters.batchesRejected += 1;
        counters.rejectedEvents += batch.events.length;
        counters.droppedTransport += batch.events.length;
        return;
      }

      if (!outcome.retryable || attempt >= config.maxRetries || abortController.signal.aborted) {
        if (activeDeadlineMs !== null && Date.now() >= activeDeadlineMs) {
          shutdownDeadlineExceeded = true;
        }
        break;
      }

      let delayMs;
      if (outcome.statusCode === 503 || outcome.statusCode === 429) {
        const parsedRetryAfter = parseRetryAfterMs(
          outcome.retryAfterHeader,
          config.maxRetryDelayMs,
        );
        delayMs =
          parsedRetryAfter !== null
            ? parsedRetryAfter
            : Math.min(config.retryBaseDelayMs * 2 ** attempt, config.maxRetryDelayMs);
      } else {
        delayMs = Math.min(config.retryBaseDelayMs * 2 ** attempt, config.maxRetryDelayMs);
      }

      if (activeDeadlineMs !== null) {
        const remaining = activeDeadlineMs - Date.now();
        if (remaining <= 0) {
          shutdownDeadlineExceeded = true;
          break;
        }
        delayMs = Math.min(delayMs, remaining);
      }

      counters.batchesRetried += 1;
      await sleepAbortable(delayMs, abortController.signal, handleControl);
    }

    counters.batchesFailed += 1;
    counters.droppedTransport += batch.events.length;
    // Restore dropped_before_batch ONLY when every attempt proved definite non-delivery.
    if (hadDefiniteNonDelivery && !hadAmbiguousAttempt) {
      restoreUndeliveredDrops(droppedBeforeBatch, batch.events.length);
    }
  }

  function kickDrain(deadlineMs) {
    if (deadlineMs !== null) {
      activeDeadlineMs =
        activeDeadlineMs === null ? deadlineMs : Math.min(activeDeadlineMs, deadlineMs);
    }
    if (drainPromise !== null) {
      return drainPromise;
    }

    drainPromise = (async () => {
      try {
        while (queue.length > 0) {
          if (abortController.signal.aborted) {
            shutdownDeadlineExceeded = true;
            break;
          }
          if (activeDeadlineMs !== null && Date.now() >= activeDeadlineMs) {
            shutdownDeadlineExceeded = true;
            break;
          }
          const popped = popNextBatch();
          if (!popped) {
            break;
          }
          await deliverBatch(popped);
        }
      } catch {
        counters.transportErrors += 1;
      } finally {
        drainPromise = null;
        if (!closed) {
          activeDeadlineMs = null;
          if (queue.length > 0) {
            if (
              queue.length >= config.maxBatchEvents ||
              queueBytes + maxBatchWrapperBytes >= config.maxBatchBytes
            ) {
              scheduleBackgroundDrain();
            } else {
              scheduleFlushTimer();
            }
          }
        }
      }
    })();

    return drainPromise;
  }

  async function flush(timeoutMs = config.shutdownTimeoutMs) {
    clearFlushTimer();
    const waitMs = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : config.shutdownTimeoutMs);
    if (queue.length === 0 && drainPromise === null) {
      return { ok: true, timedOut: false, remainingQueueLength: 0 };
    }

    acquireExplicitWait();
    const work = kickDrain(null);
    let timedOut = false;
    let timer = null;

    try {
      await Promise.race([
        work,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, waitMs);
        }),
      ]);
    } catch {
      // Fail-open: flush never throws.
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      releaseExplicitWait();
    }

    return {
      ok: !timedOut && queue.length === 0,
      timedOut,
      remainingQueueLength: queue.length,
    };
  }

  function shutdown(timeoutMs = config.shutdownTimeoutMs) {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }
    closed = true;
    clearFlushTimer();

    const waitMs = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : config.shutdownTimeoutMs);
    const deadlineMs = Date.now() + waitMs;

    shutdownPromise = (async () => {
      let timedOut = false;
      let timer = null;
      acquireExplicitWait();

      try {
        const work =
          queue.length > 0 || drainPromise !== null ? kickDrain(deadlineMs) : Promise.resolve();
        await Promise.race([
          work,
          new Promise((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              abortController.abort();
              resolve();
            }, waitMs);
          }),
        ]);
      } catch {
        // Fail-open: shutdown never throws.
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
        releaseExplicitWait();
      }

      if (queue.length > 0) {
        counters.droppedShutdown += queue.length;
        queue.forEach((item) => {
          pendingDrops += item.droppedBefore + 1n;
        });
        queue.clear();
        queueBytes = 0;
      }

      const finalTimedOut = timedOut || shutdownDeadlineExceeded;
      return {
        ok: !finalTimedOut,
        timedOut: finalTimedOut,
        droppedShutdown: counters.droppedShutdown,
      };
    })();

    return shutdownPromise;
  }

  function stats() {
    return {
      mode,
      producerId,
      nextProducerSeq: nextProducerSeq.toString(),
      ...counters,
      pendingDrops: pendingDrops.toString(),
      queueLength: queue.length,
      queueBytes,
    };
  }

  return {
    mode,
    producerId,
    offer,
    flush,
    shutdown,
    stats,
  };
}
