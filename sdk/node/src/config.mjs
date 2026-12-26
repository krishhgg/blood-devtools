export const CONTRACT_ID = "bdev.run-trace-linkage/1.0.0-rc1";
export const SCHEMA_VERSION = "1.0.0-rc1";

export const VALID_MODES = Object.freeze(["off", "null_sink", "full"]);
export const VALID_DROP_POLICIES = Object.freeze(["drop_newest", "drop_oldest"]);

export const DEFAULT_COLLECTOR_URL = "http://127.0.0.1:4318";
export const DEFAULT_INGEST_PATH = "/v1/bdev/events";

export const DEFAULT_ALLOWED_FORWARD_HOSTS = Object.freeze([
  "127.0.0.1",
  "localhost",
  "[::1]",
  "*.bdev.localhost",
]);

export const MAX_CONTRACT_BATCH_EVENTS = 1000;
export const MAX_CONTRACT_BATCH_BYTES = 4 * 1024 * 1024;
export const MAX_SAFE_UINT = 9007199254740991;
export const MAX_U64 = 18446744073709551615n;

export const OPAQUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function canonicalizeHostPattern(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed === "::1") {
    return "[::1]";
  }
  return trimmed;
}

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== "string") {
    return false;
  }
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

export function validateCollectorUrl(rawUrl, options = {}) {
  const allowRemoteCollector = Boolean(options.allowRemoteCollector);
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("collectorUrl must be a non-empty HTTP(S) URL");
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("collectorUrl is not a valid URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("collectorUrl must use http: or https: protocol");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("collectorUrl must not embed userinfo credentials");
  }

  if (!allowRemoteCollector && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      "collectorUrl must target a loopback host (127.0.0.1, localhost, or [::1]) unless allowRemoteCollector is true",
    );
  }

  const normalized = new URL(parsed.origin);
  const pathPart = parsed.pathname === "" || parsed.pathname === "/" ? DEFAULT_INGEST_PATH : parsed.pathname;
  normalized.pathname = pathPart;

  const urlHostname = normalized.hostname;
  const transportHostname =
    urlHostname.startsWith("[") && urlHostname.endsWith("]")
      ? urlHostname.slice(1, -1)
      : urlHostname;

  return Object.freeze({
    origin: parsed.origin,
    ingestUrl: normalized.toString(),
    protocol: normalized.protocol,
    hostname: transportHostname,
    urlHostname,
    port: normalized.port ? Number(normalized.port) : normalized.protocol === "https:" ? 443 : 80,
    path: normalized.pathname,
  });
}

export function normalizeAllowedForwardHosts(hosts) {
  const source = Array.isArray(hosts) ? hosts : DEFAULT_ALLOWED_FORWARD_HOSTS;
  const out = [];
  const seen = new Set();

  for (const entry of source) {
    const canon = canonicalizeHostPattern(entry);
    if (!canon) {
      continue;
    }
    if (canon === "*" || canon === "*." || canon.includes("://") || canon.includes("/")) {
      throw new Error(`Disallowed allowedForwardHosts pattern: ${canon}`);
    }
    if (canon.startsWith("*.")) {
      const suffix = canon.slice(2);
      if (suffix.length === 0 || suffix.includes("*")) {
        throw new Error(`Invalid wildcard host pattern: ${canon}`);
      }
    } else if (canon.includes("*")) {
      throw new Error(`Invalid wildcard host pattern: ${canon}`);
    }
    if (!seen.has(canon)) {
      seen.add(canon);
      out.push(canon);
    }
  }

  return Object.freeze(out);
}

export function resolveSyntheticOptIn(raw) {
  if (!raw || typeof raw !== "object") {
    return Object.freeze({
      projectId: null,
      syntheticOptIn: false,
      localTestTarget: false,
      allowHttpBodies: false,
      allowSqlParams: false,
      allowRowValues: false,
      allowRedisValues: false,
      allowAiContent: false,
    });
  }

  const rawProjectId =
    typeof raw.projectId === "string"
      ? raw.projectId
      : typeof raw.project_id === "string"
        ? raw.project_id
        : null;
  const validProjectId = rawProjectId && OPAQUE_ID_RE.test(rawProjectId) ? rawProjectId : null;

  return Object.freeze({
    projectId: validProjectId,
    syntheticOptIn: Boolean(raw.syntheticOptIn ?? raw.synthetic_opt_in),
    localTestTarget: Boolean(raw.localTestTarget ?? raw.local_test_target),
    allowHttpBodies: Boolean(raw.allowHttpBodies ?? raw.allow_http_bodies),
    allowSqlParams: Boolean(raw.allowSqlParams ?? raw.allow_sql_params),
    allowRowValues: Boolean(raw.allowRowValues ?? raw.allow_row_values),
    allowRedisValues: Boolean(raw.allowRedisValues ?? raw.allow_redis_values),
    allowAiContent: Boolean(raw.allowAiContent ?? raw.allow_ai_content),
  });
}

function resolveInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  const floored = Math.floor(num);
  if (floored < min) {
    return min;
  }
  if (floored > max) {
    return max;
  }
  return floored;
}

function resolveMode(explicitMode, envMode, warnings) {
  const raw = explicitMode !== undefined && explicitMode !== null ? explicitMode : envMode;
  if (raw === undefined || raw === null || raw === "") {
    return "off";
  }
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (VALID_MODES.includes(lower)) {
      return lower;
    }
  }
  warnings.push("invalid_bdev_mode_fallback_off");
  return "off";
}

function resolveGzipSetting(raw) {
  if (raw === false || raw === "false" || raw === "0") {
    return false;
  }
  if (raw === "always") {
    return "always";
  }
  return true;
}

export function resolveConfig(opts = {}, env = process.env) {
  const safeOpts = opts && typeof opts === "object" ? opts : {};
  const safeEnv = env && typeof env === "object" ? env : {};
  const warnings = [];

  const mode = resolveMode(safeOpts.mode, safeEnv.BDEV_MODE, warnings);

  const allowRemoteCollector = Boolean(safeOpts.allowRemoteCollector);
  const rawCollectorUrl = safeOpts.collectorUrl ?? safeEnv.BDEV_COLLECTOR_URL ?? DEFAULT_COLLECTOR_URL;

  let collector = null;
  if (mode !== "off") {
    collector = validateCollectorUrl(rawCollectorUrl, { allowRemoteCollector });
  }

  const rawToken = safeOpts.producerToken ?? safeEnv.BDEV_PRODUCER_TOKEN ?? null;
  const producerToken = typeof rawToken === "string" && rawToken.length > 0 ? rawToken : null;

  const maxQueueEvents = resolveInt(
    safeOpts.maxQueueEvents ?? safeEnv.BDEV_MAX_QUEUE_EVENTS,
    2048,
    1,
    1_000_000,
  );
  const maxQueueBytes = resolveInt(
    safeOpts.maxQueueBytes ?? safeEnv.BDEV_MAX_QUEUE_BYTES,
    8 * 1024 * 1024,
    256,
    256 * 1024 * 1024,
  );
  const maxBatchEvents = resolveInt(
    safeOpts.maxBatchEvents ?? safeEnv.BDEV_MAX_BATCH_EVENTS,
    Math.min(100, maxQueueEvents),
    1,
    MAX_CONTRACT_BATCH_EVENTS,
  );
  const maxBatchBytes = resolveInt(
    safeOpts.maxBatchBytes ?? safeEnv.BDEV_MAX_BATCH_BYTES,
    1024 * 1024,
    256,
    MAX_CONTRACT_BATCH_BYTES,
  );

  const rawDropPolicy = safeOpts.dropPolicy ?? safeEnv.BDEV_DROP_POLICY ?? "drop_newest";
  const dropPolicy = VALID_DROP_POLICIES.includes(rawDropPolicy) ? rawDropPolicy : "drop_newest";

  const flushIntervalMs = resolveInt(
    safeOpts.flushIntervalMs ?? safeEnv.BDEV_FLUSH_INTERVAL_MS,
    250,
    0,
    60_000,
  );
  const requestTimeoutMs = resolveInt(
    safeOpts.requestTimeoutMs ?? safeEnv.BDEV_REQUEST_TIMEOUT_MS,
    2000,
    10,
    60_000,
  );
  const shutdownTimeoutMs = resolveInt(
    safeOpts.shutdownTimeoutMs ?? safeEnv.BDEV_SHUTDOWN_TIMEOUT_MS,
    3000,
    10,
    60_000,
  );
  const maxRetries = resolveInt(safeOpts.maxRetries ?? safeEnv.BDEV_MAX_RETRIES, 3, 0, 10);
  const retryBaseDelayMs = resolveInt(
    safeOpts.retryBaseDelayMs ?? safeEnv.BDEV_RETRY_BASE_DELAY_MS,
    50,
    0,
    10_000,
  );
  const maxRetryDelayMs = resolveInt(
    safeOpts.maxRetryDelayMs ?? safeEnv.BDEV_MAX_RETRY_DELAY_MS,
    2000,
    0,
    30_000,
  );

  const gzip = resolveGzipSetting(safeOpts.gzip ?? safeEnv.BDEV_GZIP);
  const gzipThresholdBytes = resolveInt(
    safeOpts.gzipThresholdBytes ?? safeEnv.BDEV_GZIP_THRESHOLD_BYTES,
    256,
    0,
    MAX_CONTRACT_BATCH_BYTES,
  );

  let allowedHostsInput = safeOpts.allowedForwardHosts ?? DEFAULT_ALLOWED_FORWARD_HOSTS;
  if (Array.isArray(safeOpts.extraAllowedForwardHosts)) {
    allowedHostsInput = [...allowedHostsInput, ...safeOpts.extraAllowedForwardHosts];
  }
  const allowedForwardHosts = normalizeAllowedForwardHosts(allowedHostsInput);

  const syntheticOptIn = resolveSyntheticOptIn(safeOpts.syntheticOptIn);

  let processRunId;
  if (safeOpts.processRunId === null) {
    processRunId = null;
  } else {
    const candidateProcessRunId = safeOpts.processRunId ?? safeEnv.BDEV_PROCESS_RUN_ID;
    if (typeof candidateProcessRunId === "string" && OPAQUE_ID_RE.test(candidateProcessRunId)) {
      processRunId = candidateProcessRunId;
    } else {
      processRunId = undefined;
    }
  }

  let producerId;
  if (typeof safeOpts.producerId === "string" && OPAQUE_ID_RE.test(safeOpts.producerId)) {
    producerId = safeOpts.producerId;
  }

  const defaultProjectId =
    typeof safeOpts.projectId === "string" && OPAQUE_ID_RE.test(safeOpts.projectId)
      ? safeOpts.projectId
      : typeof safeEnv.BDEV_PROJECT_ID === "string" && OPAQUE_ID_RE.test(safeEnv.BDEV_PROJECT_ID)
        ? safeEnv.BDEV_PROJECT_ID
        : null;

  const defaultServiceId =
    typeof safeOpts.serviceId === "string" && OPAQUE_ID_RE.test(safeOpts.serviceId)
      ? safeOpts.serviceId
      : typeof safeEnv.BDEV_SERVICE_ID === "string" && OPAQUE_ID_RE.test(safeEnv.BDEV_SERVICE_ID)
        ? safeEnv.BDEV_SERVICE_ID
        : null;

  const maxFieldBytes = resolveInt(safeOpts.maxFieldBytes, 65536, 64, 65536);

  return Object.freeze({
    mode,
    collector,
    allowRemoteCollector,
    hasProducerToken: producerToken !== null,
    getProducerToken: () => producerToken,
    maxQueueEvents,
    maxQueueBytes,
    maxBatchEvents,
    maxBatchBytes,
    dropPolicy,
    flushIntervalMs,
    requestTimeoutMs,
    shutdownTimeoutMs,
    maxRetries,
    retryBaseDelayMs,
    maxRetryDelayMs,
    gzip,
    gzipThresholdBytes,
    allowedForwardHosts,
    syntheticOptIn,
    processRunId,
    producerId,
    defaultProjectId,
    defaultServiceId,
    maxFieldBytes,
    warnings: Object.freeze(warnings),
  });
}
