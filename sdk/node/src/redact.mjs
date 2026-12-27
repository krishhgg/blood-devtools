export const REDACTED_MARKER = "[REDACTED]";
export const REDACTED_MALFORMED_URL = "[REDACTED_MALFORMED_URL]";
export const REDACTED_PRIVATE_KEY = "[REDACTED_PRIVATE_KEY]";
export const LOCAL_PATH_PLACEHOLDER = "<local-path>";

export const DEFAULT_MAX_FIELD_BYTES = 65536;

const SAFE_CONTRACT_META_KEYS = new Set([
  "primary_key_digest",
  "primary_key_columns",
  "primary_key_changed",
  "old_primary_key_digest",
  "target_primary_key_digest",
  "journal_vs_session_disagreement",
  "key_pattern",
  "target_key",
  "input_tokens",
  "output_tokens",
  "cached_tokens",
  "total_tokens",
  "prompt_tokens",
  "completion_tokens",
  "auth_token_class",
  "synthetic_session_used",
  "redacted_header_names",
  "redacted_fields",
  "truncated_fields",
  "omitted_fields",
  "omitted_by_policy",
]);

const EXACT_SENSITIVE_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-session-token",
  "www-authenticate",
  "proxy-authenticate",
]);

const SENSITIVE_KEY_SUBSTRINGS = [
  "secret",
  "token",
  "key",
  "password",
  "passwd",
  "pwd",
  "credential",
  "bearer",
  "jwt",
  "session",
  "private",
  "auth",
  "signature",
  "cvv",
  "cvc",
  "ssn",
  "cookie",
  "passphrase",
];

const BDEV_CORRELATION_HEADERS = new Set([
  "x-bdev-project-id",
  "x-bdev-worktree-id",
  "x-bdev-preview-id",
  "x-bdev-group-id",
  "x-bdev-service-id",
  "x-bdev-scenario-id",
  "x-bdev-checkpoint-id",
  "x-bdev-fork-id",
  "x-bdev-verification-id",
  "x-bdev-run-id",
  "x-bdev-process-run-id",
  "x-bdev-action-id",
  "x-bdev-request-id",
  "x-bdev-replay-id",
  "x-bdev-attempt-id",
]);

const SAFE_HTTP_HEADERS = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "content-language",
  "x-request-id",
  "x-correlation-id",
  "traceparent",
  "tracestate",
  "cache-control",
  "accept",
  "accept-charset",
  "accept-encoding",
  "accept-language",
  "user-agent",
  "host",
  "origin",
  "date",
  "etag",
  "expires",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-unmodified-since",
  "last-modified",
  "pragma",
  "range",
  "retry-after",
  "server",
  "transfer-encoding",
  "vary",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

const SENSITIVE_REDIS_NAMESPACES = new Set([
  "sess",
  "csrf",
  "otp",
  "totp",
  "oauth",
  "refresh",
  "reset",
  "magic",
]);

const PREFIXED_SECRET_RULES = [
  { prefix: "github_pat_", minTail: 8 },
  { prefix: "sk_live_", minTail: 8 },
  { prefix: "sk_test_", minTail: 8 },
  { prefix: "rk_live_", minTail: 8 },
  { prefix: "rk_test_", minTail: 8 },
  { prefix: "pk_live_", minTail: 8 },
  { prefix: "sq0csp-", minTail: 8 },
  { prefix: "sq0atp-", minTail: 8 },
  { prefix: "glpat-", minTail: 8 },
  { prefix: "xoxb-", minTail: 8 },
  { prefix: "xoxp-", minTail: 8 },
  { prefix: "xoxa-", minTail: 8 },
  { prefix: "xoxr-", minTail: 8 },
  { prefix: "xoxs-", minTail: 8 },
  { prefix: "pypi-", minTail: 8 },
  { prefix: "ghp_", minTail: 8 },
  { prefix: "gho_", minTail: 8 },
  { prefix: "ghu_", minTail: 8 },
  { prefix: "ghs_", minTail: 8 },
  { prefix: "ghr_", minTail: 8 },
  { prefix: "npm_", minTail: 8 },
  { prefix: "AIza", minTail: 16 },
  { prefix: "AKIA", minTail: 16 },
  { prefix: "ASIA", minTail: 16 },
  { prefix: "sk-", minTail: 8 },
  { prefix: "hf_", minTail: 8 },
  { prefix: "SG.", minTail: 8 },
];

const AUTH_SCHEMES = ["bearer", "basic", "digest", "apikey", "api-key"];

export function isSafeContractMetaKey(key) {
  if (typeof key !== "string") {
    return false;
  }
  return SAFE_CONTRACT_META_KEYS.has(key.toLowerCase());
}

export function isStrictSensitiveKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    return true;
  }
  const lower = key.toLowerCase();
  if (EXACT_SENSITIVE_KEYS.has(lower)) {
    return true;
  }
  for (const sub of SENSITIVE_KEY_SUBSTRINGS) {
    if (lower.includes(sub)) {
      return true;
    }
  }
  return false;
}

export function isSensitiveKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    return true;
  }
  const lower = key.toLowerCase();
  if (SAFE_CONTRACT_META_KEYS.has(lower)) {
    return false;
  }
  return isStrictSensitiveKey(key);
}

export function isSensitiveHeader(name) {
  if (typeof name !== "string") {
    return true;
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return isSensitiveKey(trimmed);
}

export function isBdevCorrelationHeader(name) {
  if (typeof name !== "string") {
    return false;
  }
  return BDEV_CORRELATION_HEADERS.has(name.trim().toLowerCase());
}

export function isSafeHeader(name) {
  if (typeof name !== "string") {
    return false;
  }
  const lower = name.trim().toLowerCase();
  if (lower.length === 0 || isSensitiveHeader(lower)) {
    return false;
  }
  if (BDEV_CORRELATION_HEADERS.has(lower)) {
    return true;
  }
  return SAFE_HTTP_HEADERS.has(lower);
}

/**
 * Checks whether a payload category is permitted for a specific event project_id.
 * Credentials and Postgres DETAIL are ALWAYS denied regardless of opt-in.
 */
export function allowsCategoryForProject(policy, category, eventProjectId) {
  if (category === "credential" || category === "pg_detail") {
    return false;
  }
  if (!policy || !policy.syntheticOptIn || !policy.localTestTarget) {
    return false;
  }
  if (typeof policy.projectId !== "string" || policy.projectId.length === 0) {
    return false;
  }
  if (typeof eventProjectId !== "string" || eventProjectId !== policy.projectId) {
    return false;
  }
  switch (category) {
    case "http_body":
      return Boolean(policy.allowHttpBodies);
    case "sql_params":
      return Boolean(policy.allowSqlParams);
    case "row_values":
      return Boolean(policy.allowRowValues);
    case "redis_value":
      return Boolean(policy.allowRedisValues);
    case "ai_content":
      return Boolean(policy.allowAiContent);
    default:
      return false;
  }
}

/**
 * Truncates `str` to at most `maxBytes` UTF-8 bytes without splitting a Unicode scalar.
 */
export function truncateUtf8Bytes(input, maxBytes) {
  const str = typeof input === "string" ? input : String(input ?? "");
  const origBytes = Buffer.byteLength(str, "utf8");
  if (origBytes <= maxBytes) {
    return { text: str, truncated: false, originalByteLen: origBytes };
  }
  if (maxBytes <= 0) {
    return { text: "", truncated: true, originalByteLen: origBytes };
  }
  let used = 0;
  let cutIndex = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) {
      break;
    }
    used += chBytes;
    cutIndex += ch.length;
  }
  return {
    text: str.slice(0, cutIndex),
    truncated: true,
    originalByteLen: origBytes,
  };
}

function isAsciiAlpha(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code) {
  return code >= 48 && code <= 57;
}

function isAsciiAlnum(code) {
  return isAsciiAlpha(code) || isAsciiDigit(code);
}

function isAsciiWs(code) {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isHorizWs(code) {
  return code === 32 || code === 9;
}

function isKeyChar(code) {
  return isAsciiAlnum(code) || code === 95 || code === 45;
}

function isTokenChar(code) {
  return (
    isAsciiAlnum(code) ||
    code === 45 ||
    code === 95 ||
    code === 46 ||
    code === 126 ||
    code === 43 ||
    code === 47 ||
    code === 61
  );
}

function isBase64UrlChar(code) {
  return isAsciiAlnum(code) || code === 45 || code === 95 || code === 61;
}

function isAuthValueStop(code) {
  return (
    isAsciiWs(code) ||
    code === 34 ||
    code === 39 ||
    code === 44 ||
    code === 59 ||
    code === 41 ||
    code === 93 ||
    code === 125 ||
    code === 60 ||
    code === 62
  );
}

function isKvValueStop(code) {
  return isAuthValueStop(code) || code === 38;
}

function isUrlAuthorityStop(code) {
  return (
    isAsciiWs(code) ||
    code === 47 ||
    code === 63 ||
    code === 35 ||
    code === 34 ||
    code === 39 ||
    code === 92 ||
    code === 44 ||
    code === 59 ||
    code === 41 ||
    code === 93 ||
    code === 125 ||
    code === 60 ||
    code === 62
  );
}

function isPathStop(code) {
  return (
    isAsciiWs(code) ||
    code === 34 ||
    code === 39 ||
    code === 44 ||
    code === 59 ||
    code === 41 ||
    code === 93 ||
    code === 125 ||
    code === 60 ||
    code === 62
  );
}

function isUsernameStop(code) {
  return isPathStop(code) || code === 47 || code === 92 || code === 58;
}

function matchesIcaseAt(str, at, needle) {
  const len = needle.length;
  if (at + len > str.length) {
    return false;
  }
  for (let j = 0; j < len; j += 1) {
    let c = str.charCodeAt(at + j);
    if (c >= 65 && c <= 90) {
      c += 32;
    }
    if (c !== needle.charCodeAt(j)) {
      return false;
    }
  }
  return true;
}

function matchPemPrivateKeyEnd(s, at, pemState) {
  if (!matchesIcaseAt(s, at, "-----begin ")) {
    return -1;
  }
  if (pemState && at < pemState.noHeaderBefore) {
    return -1;
  }
  const n = s.length;
  let headerEnd = at + 11;
  let foundPk = false;
  while (headerEnd < n) {
    if (matchesIcaseAt(s, headerEnd, "private key-----")) {
      foundPk = true;
      headerEnd += 16;
      break;
    }
    const ch = s.charCodeAt(headerEnd);
    if (ch === 10 || ch === 13) {
      break;
    }
    headerEnd += 1;
  }
  if (!foundPk) {
    if (pemState && headerEnd > pemState.noHeaderBefore) {
      pemState.noHeaderBefore = headerEnd;
    }
    return -1;
  }
  let pos = headerEnd;
  while (pos < n) {
    if (s.charCodeAt(pos) === 45 && matchesIcaseAt(s, pos, "-----end ")) {
      let scan = pos + 9;
      while (scan < n) {
        if (matchesIcaseAt(s, scan, "private key-----")) {
          return scan + 16;
        }
        const ch = s.charCodeAt(scan);
        if (ch === 10 || ch === 13) {
          break;
        }
        if (ch === 45 && matchesIcaseAt(s, scan, "-----end ")) {
          break;
        }
        scan += 1;
      }
      pos = scan;
      continue;
    }
    pos += 1;
  }
  return n;
}

function matchJwtEnd(s, at) {
  if (!s.startsWith("eyJ", at)) {
    return -1;
  }
  const n = s.length;
  let p = at + 3;
  let seg1 = 3;
  while (p < n && isBase64UrlChar(s.charCodeAt(p))) {
    p += 1;
    seg1 += 1;
  }
  if (seg1 < 6 || p >= n || s.charCodeAt(p) !== 46) {
    return -1;
  }
  p += 1;
  let seg2 = 0;
  while (p < n && isBase64UrlChar(s.charCodeAt(p))) {
    p += 1;
    seg2 += 1;
  }
  if (seg2 < 6 || p >= n || s.charCodeAt(p) !== 46) {
    return -1;
  }
  p += 1;
  let seg3 = 0;
  while (p < n && isBase64UrlChar(s.charCodeAt(p))) {
    p += 1;
    seg3 += 1;
  }
  if (seg3 < 4) {
    return -1;
  }
  return p;
}

function matchPrefixedSecretEnd(s, at) {
  for (const rule of PREFIXED_SECRET_RULES) {
    if (s.startsWith(rule.prefix, at)) {
      let p = at + rule.prefix.length;
      let tail = 0;
      while (p < s.length && isTokenChar(s.charCodeAt(p))) {
        p += 1;
        tail += 1;
      }
      if (tail >= rule.minTail) {
        return p;
      }
    }
  }
  return -1;
}

function matchAuthSchemeLen(s, at) {
  for (const scheme of AUTH_SCHEMES) {
    if (matchesIcaseAt(s, at, scheme)) {
      return scheme.length;
    }
  }
  return 0;
}

function scanDigestParamsEnd(s, start) {
  const n = s.length;
  let pos = start;
  let matchedAny = false;

  while (pos < n) {
    let keyEnd = pos;
    while (keyEnd < n && isKeyChar(s.charCodeAt(keyEnd))) {
      keyEnd += 1;
    }
    if (keyEnd === pos || keyEnd >= n || s.charCodeAt(keyEnd) !== 61) {
      break;
    }
    matchedAny = true;
    let valPos = keyEnd + 1;
    if (valPos < n && (s.charCodeAt(valPos) === 34 || s.charCodeAt(valPos) === 39)) {
      const q = s.charCodeAt(valPos);
      valPos += 1;
      while (valPos < n && s.charCodeAt(valPos) !== q && s.charCodeAt(valPos) !== 10 && s.charCodeAt(valPos) !== 13) {
        if (s.charCodeAt(valPos) === 92 && valPos + 1 < n) {
          valPos += 2;
        } else {
          valPos += 1;
        }
      }
      if (valPos < n && s.charCodeAt(valPos) === q) {
        valPos += 1;
      }
    } else {
      while (valPos < n) {
        const b = s.charCodeAt(valPos);
        if (
          isAsciiWs(b) ||
          b === 44 ||
          b === 59 ||
          b === 125 ||
          b === 93 ||
          b === 34 ||
          b === 39
        ) {
          break;
        }
        valPos += 1;
      }
    }
    pos = valPos;

    let nextPos = pos;
    while (nextPos < n && isHorizWs(s.charCodeAt(nextPos))) {
      nextPos += 1;
    }
    if (nextPos < n && s.charCodeAt(nextPos) === 44) {
      nextPos += 1;
      while (nextPos < n && isHorizWs(s.charCodeAt(nextPos))) {
        nextPos += 1;
      }
      pos = nextPos;
      continue;
    }
    break;
  }

  return matchedAny ? pos : -1;
}

function scanAuthorizationHeaderValueEnd(s, valStart, outerQuote) {
  const n = s.length;
  let valEnd = valStart;
  let inQuote = 0;

  while (valEnd < n) {
    const cb = s.charCodeAt(valEnd);
    if (cb === 10 || cb === 13) {
      break;
    }
    if (inQuote !== 0) {
      if (cb === 92 && valEnd + 1 < n) {
        const nextB = s.charCodeAt(valEnd + 1);
        if (nextB !== 10 && nextB !== 13) {
          valEnd += 2;
          continue;
        }
      }
      if (cb === inQuote) {
        inQuote = 0;
      }
      valEnd += 1;
      continue;
    }
    if (outerQuote !== 0 && cb === outerQuote) {
      break;
    }
    if (cb === 125 || cb === 93) {
      break;
    }
    if (cb === 34 || cb === 39) {
      inQuote = cb;
    }
    valEnd += 1;
  }

  return valEnd;
}

export function scrubInlineSecrets(input) {
  const s = typeof input === "string" ? input : String(input ?? "");
  const n = s.length;
  const pemState = { noHeaderBefore: -1 };
  let out = "";
  let redacted = false;
  let i = 0;

  while (i < n) {
    const code = s.charCodeAt(i);

    // 1. PEM private keys (single-pass O(n) with cached non-match line boundary).
    if (code === 45) {
      const pemEnd = matchPemPrivateKeyEnd(s, i, pemState);
      if (pemEnd !== -1) {
        out += REDACTED_PRIVATE_KEY;
        redacted = true;
        i = pemEnd;
        continue;
      }
    }

    // 2. Connection-string / URL userinfo (`://user:pass@`).
    if (code === 58 && s.startsWith("://", i)) {
      const authStart = i + 3;
      let scan = authStart;
      let lastAt = -1;
      while (scan < n && !isUrlAuthorityStop(s.charCodeAt(scan))) {
        if (s.charCodeAt(scan) === 64) {
          lastAt = scan;
        }
        scan += 1;
      }
      if (lastAt > authStart) {
        const already = s.slice(authStart, lastAt) === REDACTED_MARKER;
        out += `://${REDACTED_MARKER}@`;
        if (!already) {
          redacted = true;
        }
        i = lastAt + 1;
        continue;
      }
    }

    const atWordBoundary = i === 0 || !isKeyChar(s.charCodeAt(i - 1));
    if (atWordBoundary) {
      // 3. JWT compact tokens.
      if (code === 101) {
        const jwtEnd = matchJwtEnd(s, i);
        if (jwtEnd !== -1) {
          out += REDACTED_MARKER;
          redacted = true;
          i = jwtEnd;
          continue;
        }
      }

      // 4. Known prefixed API keys/tokens.
      const tokEnd = matchPrefixedSecretEnd(s, i);
      if (tokEnd !== -1) {
        out += REDACTED_MARKER;
        redacted = true;
        i = tokEnd;
        continue;
      }

      // 5. Authorization schemes (`Bearer <tok>`, `Basic <tok>`, etc.).
      const schemeLen = matchAuthSchemeLen(s, i);
      if (schemeLen > 0) {
        const afterScheme = i + schemeLen;
        if (afterScheme < n && isHorizWs(s.charCodeAt(afterScheme))) {
          let wsEnd = afterScheme;
          while (wsEnd < n && isHorizWs(s.charCodeAt(wsEnd))) {
            wsEnd += 1;
          }
          if (wsEnd < n && !isAuthValueStop(s.charCodeAt(wsEnd))) {
            if (s.startsWith(REDACTED_MARKER, wsEnd)) {
              const endMark = wsEnd + REDACTED_MARKER.length;
              out += s.slice(i, endMark);
              i = endMark;
              continue;
            }
            const schemeText = s.slice(i, i + schemeLen);
            let valEnd = -1;
            if (schemeText.toLowerCase() === "digest") {
              valEnd = scanDigestParamsEnd(s, wsEnd);
            }
            if (valEnd === -1) {
              valEnd = wsEnd;
              while (valEnd < n && !isAuthValueStop(s.charCodeAt(valEnd))) {
                valEnd += 1;
              }
            }
            out += `${schemeText} ${REDACTED_MARKER}`;
            redacted = true;
            i = valEnd;
            continue;
          }
        }
      }

      // 6. Inline sensitive key=value or key: value assignments.
      if (isAsciiAlpha(code)) {
        let keyEnd = i;
        while (keyEnd < n && isKeyChar(s.charCodeAt(keyEnd)) && keyEnd - i < 64) {
          keyEnd += 1;
        }
        const keyLen = keyEnd - i;
        if (keyLen >= 3 && keyEnd < n) {
          const keyStr = s.slice(i, keyEnd);
          if (isSensitiveKey(keyStr)) {
            // Case A: Postgres `Key (password)=(secret)` syntax.
            if (i > 0 && s.charCodeAt(i - 1) === 40 && s.startsWith(")=(", keyEnd)) {
              const valStart = keyEnd + 3;
              let valEnd = valStart;
              while (
                valEnd < n &&
                s.charCodeAt(valEnd) !== 41 &&
                s.charCodeAt(valEnd) !== 10 &&
                s.charCodeAt(valEnd) !== 13
              ) {
                valEnd += 1;
              }
              const already = s.slice(valStart, valEnd) === REDACTED_MARKER;
              out += s.slice(i, valStart) + REDACTED_MARKER;
              if (!already) {
                redacted = true;
              }
              i = valEnd;
              continue;
            }

            // Case B: `key=value`, `key: value`, `"key": "value"`.
            let sepPos = keyEnd;
            if (i > 0) {
              const prevQ = s.charCodeAt(i - 1);
              if ((prevQ === 34 || prevQ === 39) && sepPos < n && s.charCodeAt(sepPos) === prevQ) {
                sepPos += 1;
              }
            }
            while (sepPos < n && isHorizWs(s.charCodeAt(sepPos))) {
              sepPos += 1;
            }
            if (sepPos < n) {
              const sepCode = s.charCodeAt(sepPos);
              const isValidSep =
                sepCode === 61 ||
                (sepCode === 58 && !s.startsWith("://", sepPos) && !s.startsWith("::", sepPos));
              if (isValidSep) {
                let valStart = sepPos + 1;
                while (valStart < n && isHorizWs(s.charCodeAt(valStart))) {
                  valStart += 1;
                }
                if (valStart < n && s.charCodeAt(valStart) !== 10 && s.charCodeAt(valStart) !== 13) {
                  const firstV = s.charCodeAt(valStart);
                  if (firstV === 34 || firstV === 39) {
                    let scan = valStart + 1;
                    while (
                      scan < n &&
                      s.charCodeAt(scan) !== firstV &&
                      s.charCodeAt(scan) !== 10 &&
                      s.charCodeAt(scan) !== 13
                    ) {
                      if (s.charCodeAt(scan) === 92 && scan + 1 < n) {
                        scan += 2;
                      } else {
                        scan += 1;
                      }
                    }
                    const closeEnd = scan < n && s.charCodeAt(scan) === firstV ? scan + 1 : scan;
                    const already = s.slice(valStart + 1, scan) === REDACTED_MARKER;
                    out += s.slice(i, valStart) + String.fromCharCode(firstV) + REDACTED_MARKER;
                    if (scan < n && s.charCodeAt(scan) === firstV) {
                      out += String.fromCharCode(firstV);
                    }
                    if (!already) {
                      redacted = true;
                    }
                    i = closeEnd;
                    continue;
                  }

                  if (s.startsWith(REDACTED_MARKER, valStart)) {
                    const endMark = valStart + REDACTED_MARKER.length;
                    out += s.slice(i, endMark);
                    i = endMark;
                    continue;
                  }

                  if (firstV === 45) {
                    const pemEnd = matchPemPrivateKeyEnd(s, valStart, pemState);
                    if (pemEnd !== -1) {
                      out += s.slice(i, valStart) + REDACTED_PRIVATE_KEY;
                      redacted = true;
                      i = pemEnd;
                      continue;
                    }
                  }

                  const lowerKey = keyStr.toLowerCase();
                  if (
                    lowerKey === "authorization" ||
                    lowerKey === "proxy-authorization" ||
                    ((lowerKey === "cookie" || lowerKey === "set-cookie") && sepCode === 58)
                  ) {
                    const prevCh = i > 0 ? s.charCodeAt(i - 1) : 0;
                    const outerQuote = prevCh === 34 || prevCh === 39 ? prevCh : 0;
                    const valEnd = scanAuthorizationHeaderValueEnd(s, valStart, outerQuote);
                    const rawVal = s.slice(valStart, valEnd).trim();
                    const already = rawVal === REDACTED_MARKER;
                    out += s.slice(i, valStart) + REDACTED_MARKER;
                    if (!already) {
                      redacted = true;
                    }
                    i = valEnd;
                    continue;
                  }

                  if (firstV === 91 || firstV === 123) {
                    let depth = 0;
                    let inQuote = 0;
                    let scan = valStart;
                    while (scan < n) {
                      const cb = s.charCodeAt(scan);
                      if (inQuote !== 0) {
                        if (cb === 92 && scan + 1 < n) {
                          scan += 2;
                          continue;
                        }
                        if (cb === inQuote) {
                          inQuote = 0;
                        }
                        scan += 1;
                        continue;
                      }
                      if (cb === 34 || cb === 39) {
                        inQuote = cb;
                        scan += 1;
                        continue;
                      }
                      if (cb === 91 || cb === 123) {
                        depth += 1;
                      } else if (cb === 93 || cb === 125) {
                        if (depth > 0) {
                          depth -= 1;
                        }
                        if (depth === 0) {
                          scan += 1;
                          break;
                        }
                      }
                      scan += 1;
                    }
                    out += s.slice(i, valStart) + REDACTED_MARKER;
                    redacted = true;
                    i = scan;
                    continue;
                  }

                  if (!isKvValueStop(firstV)) {
                    let valEnd = valStart;
                    while (valEnd < n && !isKvValueStop(s.charCodeAt(valEnd))) {
                      valEnd += 1;
                    }
                    out += s.slice(i, valStart) + REDACTED_MARKER;
                    redacted = true;
                    i = valEnd;
                    continue;
                  }
                }
              }
            }
          }
        }
      }
    }

    out += s[i];
    i += 1;
  }

  return { text: out, redacted };
}

export function scrubLocalPaths(input) {
  const s = typeof input === "string" ? input : String(input ?? "");
  const n = s.length;
  let out = "";
  let redacted = false;
  let i = 0;

  while (i < n) {
    const code = s.charCodeAt(i);
    const boundaryOk = i === 0 || !isAsciiAlnum(s.charCodeAt(i - 1));

    if (boundaryOk && code === 47) {
      let prefixLen = 0;
      if (s.startsWith("/private/Users/", i)) {
        prefixLen = 15;
      } else if (s.startsWith("/Users/", i)) {
        prefixLen = 7;
      } else if (s.startsWith("/home/", i)) {
        prefixLen = 6;
      }

      if (prefixLen > 0) {
        const userStart = i + prefixLen;
        let userEnd = userStart;
        while (userEnd < n && !isUsernameStop(s.charCodeAt(userEnd))) {
          userEnd += 1;
        }
        if (userEnd > userStart) {
          out += LOCAL_PATH_PLACEHOLDER;
          redacted = true;
          i = userEnd;
          continue;
        }
      }
    }

    if (boundaryOk && isAsciiAlpha(code) && i + 10 <= n && s.charCodeAt(i + 1) === 58) {
      const sep1 = s.charCodeAt(i + 2);
      if (sep1 === 92 || sep1 === 47) {
        let afterSep1 = i + 3;
        if (sep1 === 92 && afterSep1 < n && s.charCodeAt(afterSep1) === 92) {
          afterSep1 += 1;
        }
        if (matchesIcaseAt(s, afterSep1, "users")) {
          const sep2Pos = afterSep1 + 5;
          if (sep2Pos < n && (s.charCodeAt(sep2Pos) === 92 || s.charCodeAt(sep2Pos) === 47)) {
            const sep2 = s.charCodeAt(sep2Pos);
            let userStart = sep2Pos + 1;
            if (sep2 === 92 && userStart < n && s.charCodeAt(userStart) === 92) {
              userStart += 1;
            }
            let userEnd = userStart;
            while (userEnd < n && !isUsernameStop(s.charCodeAt(userEnd))) {
              userEnd += 1;
            }
            if (userEnd > userStart) {
              out += LOCAL_PATH_PLACEHOLDER;
              redacted = true;
              let p = userEnd;
              while (p < n && !isPathStop(s.charCodeAt(p))) {
                if (s.charCodeAt(p) === 92) {
                  out += "/";
                  p += p + 1 < n && s.charCodeAt(p + 1) === 92 ? 2 : 1;
                } else {
                  out += s[p];
                  p += 1;
                }
              }
              i = p;
              continue;
            }
          }
        }
      }
    }

    out += s[i];
    i += 1;
  }

  return { text: out, redacted };
}

export function normalizeContractHeaderName(name) {
  const lower = String(name ?? "").trim().toLowerCase();
  if (lower.length === 0) {
    return "invalid-header";
  }
  const cap = Math.min(lower.length, 128);
  let out = "";
  for (let i = 0; i < cap; i += 1) {
    const c = lower.charCodeAt(i);
    if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45) {
      out += lower[i];
    } else {
      out += "-";
    }
  }
  return out.length > 0 ? out : "invalid-header";
}

function iterateHeaderEntries(rawHeaders) {
  const entries = [];
  if (!rawHeaders) {
    return entries;
  }
  if (typeof Headers !== "undefined" && rawHeaders instanceof Headers) {
    for (const [k, v] of rawHeaders.entries()) {
      entries.push([k, v]);
    }
    return entries;
  }
  if (rawHeaders instanceof Map) {
    for (const [k, v] of rawHeaders.entries()) {
      entries.push([String(k), v]);
    }
    return entries;
  }
  if (Array.isArray(rawHeaders)) {
    for (const item of rawHeaders) {
      if (Array.isArray(item) && item.length >= 2) {
        entries.push([String(item[0]), item[1]]);
      }
    }
    return entries;
  }
  if (typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v === undefined) {
        continue;
      }
      if (Array.isArray(v)) {
        for (const sub of v) {
          entries.push([k, String(sub)]);
        }
      } else {
        entries.push([k, String(v)]);
      }
    }
  }
  return entries;
}

export function redactHeaders(rawHeaders, options = {}) {
  const maxFieldBytes = options.maxFieldBytes ?? DEFAULT_MAX_FIELD_BYTES;
  const entries = iterateHeaderEntries(rawHeaders);
  const kept = Object.create(null);
  const redactedSet = new Set();
  let truncated = false;

  for (const [rawName, rawValue] of entries) {
    const lowerName = String(rawName ?? "").trim().toLowerCase();
    const contractName = normalizeContractHeaderName(lowerName);

    if (!isSafeHeader(lowerName)) {
      redactedSet.add(contractName);
      continue;
    }

    const valStr = Array.isArray(rawValue) ? rawValue.join(", ") : String(rawValue ?? "");
    const scrubbed = scrubInlineSecrets(valStr);
    const pathScrubbed = scrubLocalPaths(scrubbed.text);
    if (scrubbed.redacted || pathScrubbed.redacted) {
      redactedSet.add(contractName);
    }

    const capped = truncateUtf8Bytes(pathScrubbed.text, maxFieldBytes);
    if (capped.truncated) {
      truncated = true;
    }
    kept[lowerName] = capped.text;
  }

  const redactedHeaderNames = Array.from(redactedSet).sort().slice(0, 64);

  return {
    headers: kept,
    redactedHeaderNames,
    truncated,
  };
}

function hasDisallowedUrlBytes(s) {
  for (let i = 0; i < s.length; i += 1) {
    const b = s.charCodeAt(i);
    if (b <= 0x20 || b === 0x7f || b === 92 || b === 34 || b === 60 || b === 62) {
      return true;
    }
  }
  return false;
}

function isValidHostPort(hostPort) {
  if (!hostPort || hostPort.length === 0) {
    return false;
  }
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close <= 1) {
      return false;
    }
    const ipv6 = hostPort.slice(1, close);
    if (!/^[0-9a-fA-F:.]+$/.test(ipv6)) {
      return false;
    }
    const rest = hostPort.slice(close + 1);
    if (rest.length === 0) {
      return true;
    }
    return /^:[0-9]+$/.test(rest);
  }
  const colon = hostPort.indexOf(":");
  const host = colon === -1 ? hostPort : hostPort.slice(0, colon);
  if (host.length === 0 || !/^[A-Za-z0-9._-]+$/.test(host)) {
    return false;
  }
  if (colon !== -1) {
    const port = hostPort.slice(colon + 1);
    return /^[0-9]+$/.test(port);
  }
  return true;
}

function parseAuthorityAndPath(raw, start, end) {
  if (start >= end) {
    return { valid: false };
  }
  const slashIdx = raw.indexOf("/", start);
  const authEnd = slashIdx !== -1 && slashIdx < end ? slashIdx : end;

  let lastAt = -1;
  for (let i = start; i < authEnd; i += 1) {
    if (raw.charCodeAt(i) === 64) {
      lastAt = i;
    }
  }
  const hadUserinfo = lastAt !== -1;
  const hostStart = hadUserinfo ? lastAt + 1 : start;
  const hostPort = raw.slice(hostStart, authEnd);
  if (!isValidHostPort(hostPort)) {
    return { valid: false };
  }
  const pathPart = raw.slice(authEnd, end);
  return { valid: true, hadUserinfo, hostPort, path: pathPart };
}

export function sanitizeHost(rawHost) {
  if (typeof rawHost !== "string") {
    return null;
  }
  const trimmed = rawHost.trim();
  if (trimmed.length === 0) {
    return null;
  }
  // Strip any bare userinfo prefix (`user:pass@host:port`).
  let lastAt = -1;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 47 || ch === 63 || ch === 35 || isAsciiWs(ch)) {
      break;
    }
    if (ch === 64) {
      lastAt = i;
    }
  }
  const stripped = lastAt !== -1 ? trimmed.slice(lastAt + 1) : trimmed;
  if (stripped.length === 0) {
    return null;
  }
  const scrubbed = scrubLocalPaths(scrubInlineSecrets(stripped).text).text;
  const capped = truncateUtf8Bytes(scrubbed, 255).text;
  return capped.length > 0 ? capped : null;
}

const SENSITIVE_PATH_KEYWORDS = new Set([
  "reset",
  "resetpassword",
  "passwordreset",
  "verify",
  "verification",
  "verifyemail",
  "emailverify",
  "token",
  "tokens",
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "magic",
  "magiclink",
  "invite",
  "invites",
  "invitation",
  "confirm",
  "confirmation",
  "activate",
  "activation",
  "session",
  "sessions",
  "sessionid",
  "sess",
  "auth",
  "oauth",
  "oauth2",
  "sso",
  "saml",
  "oidc",
  "callback",
  "login",
  "signin",
  "secret",
  "secrets",
  "clientsecret",
  "key",
  "keys",
  "apikey",
  "password",
  "passwd",
  "pwd",
  "passcode",
  "passphrase",
  "otp",
  "totp",
  "mfa",
  "2fa",
  "signed",
  "presigned",
  "signedurl",
  "presignedurl",
  "signature",
  "sig",
  "hmac",
  "share",
  "shared",
  "sharing",
  "webhook",
  "webhooks",
  "unsubscribe",
  "recover",
  "recovery",
  "redeem",
  "claim",
  "credential",
  "credentials",
  "bearer",
  "jwt",
  "cookie",
  "csrf",
  "xsrf",
  "nonce",
  "ticket",
  "grant",
]);

const PREFIXED_PATH_TOKEN_RE =
  /^(?:tok|tkn|sec|key|sig|sess|auth|whsec|pwd|otp|rst|ver|inv|mag)_[A-Za-z0-9._-]{4,}$/i;

const ROUTE_TEMPLATE_PARAM_RE =
  /^(?::[A-Za-z_][A-Za-z0-9_]{0,31}|\{[A-Za-z_][A-Za-z0-9_]{0,31}\}|\[(?:\.\.\.)?[A-Za-z_][A-Za-z0-9_]{0,31}\]|\*)$/;

const UUID_PATH_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const ULID_PATH_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

function splitPathKeywordTokens(seg) {
  const words = [];
  let cur = "";
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg.charCodeAt(i);
    if (ch === 45 || ch === 95 || ch === 46) {
      if (cur.length > 0) {
        words.push(cur);
        cur = "";
      }
      continue;
    }
    const isUpper = ch >= 65 && ch <= 90;
    if (isUpper && cur.length > 0) {
      const prev = seg.charCodeAt(i - 1);
      const prevIsLowerOrDigit =
        (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
      const next = i + 1 < seg.length ? seg.charCodeAt(i + 1) : 0;
      const nextIsLower = next >= 97 && next <= 122;
      if (prevIsLowerOrDigit || (prev >= 65 && prev <= 90 && nextIsLower)) {
        words.push(cur);
        cur = "";
      }
    }
    cur += isUpper ? String.fromCharCode(ch + 32) : seg[i];
  }
  if (cur.length > 0) {
    words.push(cur);
  }
  return words;
}

function isSensitivePathKeywordSegment(decodedSeg) {
  if (!decodedSeg || decodedSeg.length > 128) {
    return false;
  }
  const words = splitPathKeywordTokens(decodedSeg);
  for (const w of words) {
    if (SENSITIVE_PATH_KEYWORDS.has(w)) {
      return true;
    }
  }
  return false;
}

function hasSensitivePathKeywordInDecoded(decoded) {
  if (!decoded || decoded.length > 128) {
    return false;
  }
  for (const part of decoded.split(/[\\/]/)) {
    if (part.length > 0 && isSensitivePathKeywordSegment(part)) {
      return true;
    }
  }
  return false;
}

const TOP_ENGLISH_BIGRAMS = new Set([
  "th", "he", "in", "er", "an", "re", "on", "at", "en", "nd", "ti", "es", "or", "te", "of", "ed",
  "is", "it", "al", "ar", "st", "to", "nt", "ng", "se", "ha", "as", "ou", "io", "le", "ve", "co",
  "me", "de", "hi", "ri", "ro", "ic", "ne", "ea", "ra", "ce", "li", "ch", "ll", "be", "ma", "si",
  "om", "ur", "ca", "el", "ta", "la", "ns", "di", "fo", "ho", "pe", "ec", "pr", "no", "ct", "us",
  "ac", "ot", "il", "tr", "ly", "nc", "et", "ut", "ss", "so", "rs", "un", "lo", "wa", "ge", "ie",
  "wh", "ee", "wi", "em", "ad", "ol", "rt", "po", "we", "na", "ul", "ni", "ts", "mo", "ow", "pa",
  "im", "mi", "ai", "sh", "ir", "su", "id", "os", "iv", "ia", "am", "fi", "ci", "vi", "pl", "ig",
  "tu", "ev", "ld", "ry", "mp", "fe", "bl", "ab", "gh", "ty", "op", "wo", "sa", "ay", "ex", "ke",
  "fr", "oo", "av", "ag", "if", "ap", "gr", "od", "bo", "sp", "rd", "do", "uc", "bu", "ei", "ov",
  "by", "rm", "ep", "tt", "oc", "fa", "ef", "cu", "rn", "sc", "gi", "da", "cr", "cl", "du", "ga",
  "qu", "ue", "ck", "sk", "rk", "nk", "lk", "ok", "up", "ip", "bi", "ob", "ba", "go", "gu", "nu",
  "mu", "lu", "ru", "pu", "my", "cy", "ny", "py", "sy", "br", "dr", "fl", "gl", "sl", "sn", "sm",
  "mm", "nn", "pp", "dd", "ff", "gg", "cc", "bs", "ds", "gs", "ks", "ls", "ms", "ps", "mb", "rb",
  "lb", "pt", "ft", "lt", "wn", "aw", "ew", "sw", "tw", "iz", "ze", "ax", "ox", "ix", "ph", "ql",
  "wl", "kn", "gn", "wr", "xp", "xt", "xy", "yt", "ys", "yn", "yc", "ym", "yp", "yr",
]);

function isHighEntropyAlphaToken(s) {
  const len = s.length;
  if (len < 10) {
    return false;
  }
  const lower = s.toLowerCase();
  if (!/^[a-z]+$/.test(lower)) {
    return false;
  }

  const freq = new Uint8Array(26);
  let vowels = 0;
  let curCons = 0;
  let maxCons = 0;
  for (let i = 0; i < len; i += 1) {
    const idx = lower.charCodeAt(i) - 97;
    freq[idx] += 1;
    if (idx === 0 || idx === 4 || idx === 8 || idx === 14 || idx === 20 || idx === 24) {
      vowels += 1;
      curCons = 0;
    } else {
      curCons += 1;
      if (curCons > maxCons) {
        maxCons = curCons;
      }
    }
  }

  let h = 0;
  for (let i = 0; i < 26; i += 1) {
    if (freq[i] > 0) {
      const p = freq[i] / len;
      h -= p * Math.log2(p);
    }
  }
  const totalBits = h * len;

  let bigramHits = 0;
  for (let i = 0; i < len - 1; i += 1) {
    if (TOP_ENGLISH_BIGRAMS.has(lower.slice(i, i + 2))) {
      bigramHits += 1;
    }
  }
  const bigramRate = bigramHits / (len - 1);

  if (maxCons >= 6 || vowels / len < 0.12) {
    return true;
  }
  if (bigramRate < 0.65) {
    return true;
  }
  if (len >= 12 && h >= 3.45) {
    return true;
  }
  if (len >= 14 && totalBits >= 50) {
    return true;
  }
  if (len >= 22) {
    return true;
  }
  return false;
}

function isOpaqueAlnumEntropyToken(s) {
  const len = s.length;
  if (len < 12) {
    return false;
  }
  const lower = s.toLowerCase();
  const counts = new Map();
  let lettersOnly = "";
  for (let i = 0; i < len; i += 1) {
    const ch = lower[i];
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
    const code = lower.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      lettersOnly += ch;
    }
  }
  let h = 0;
  for (const c of counts.values()) {
    const p = c / len;
    h -= p * Math.log2(p);
  }
  if (h >= 3.45 || h * len >= 48) {
    return true;
  }
  if (lettersOnly.length >= 10 && isHighEntropyAlphaToken(lettersOnly)) {
    return true;
  }
  return false;
}

function isOpaqueTokenString(s) {
  const len = s.length;
  if (len === 0) {
    return false;
  }

  // Pure numeric segments: keep small numeric IDs (up to 10 digits) and redact longer tokens.
  if (/^[0-9]+$/.test(s)) {
    return len >= 11;
  }

  if (UUID_PATH_RE.test(s) || ULID_PATH_RE.test(s) || PREFIXED_PATH_TOKEN_RE.test(s)) {
    return true;
  }

  if (scrubInlineSecrets(s).redacted) {
    return true;
  }

  // Hex token detection (16+ hex chars, or 12+ mixed hex digits+letters).
  const compact = s.replace(/[-_]/g, "");
  if (/^[0-9a-fA-F]+$/.test(compact)) {
    if (compact.length >= 16) {
      return true;
    }
    if (compact.length >= 12 && /[0-9]/.test(compact) && /[a-fA-F]/.test(compact)) {
      return true;
    }
  }

  const hasSep = s.includes("-") || s.includes("_");
  if (!hasSep && len >= 24) {
    return true;
  }
  if (hasSep && len >= 24) {
    return true;
  }

  let lower = 0;
  let upper = 0;
  let digits = 0;
  let caseTransitions = 0;
  let digitTransitions = 0;
  let prevClass = 0; // 0=other, 1=lower, 2=upper, 3=digit

  for (let i = 0; i < len; i += 1) {
    const c = s.charCodeAt(i);
    let curClass = 0;
    if (c >= 97 && c <= 122) {
      lower += 1;
      curClass = 1;
    } else if (c >= 65 && c <= 90) {
      upper += 1;
      curClass = 2;
    } else if (c >= 48 && c <= 57) {
      digits += 1;
      curClass = 3;
    }

    if (prevClass !== 0 && curClass !== 0) {
      if ((prevClass === 1 && curClass === 2) || (prevClass === 2 && curClass === 1)) {
        caseTransitions += 1;
      }
      if (
        (prevClass === 3 && (curClass === 1 || curClass === 2)) ||
        ((prevClass === 1 || prevClass === 2) && curClass === 3)
      ) {
        digitTransitions += 1;
      }
    }
    prevClass = curClass;
  }

  const letters = lower + upper;
  if (upper > 0 && lower > 0 && digits > 0) {
    if (len >= 12 || (digits >= 2 && len >= 8)) {
      return true;
    }
  }
  if (letters > 0 && digits > 0) {
    if (len >= 16 && digits >= 2) {
      return true;
    }
    if (len >= 12 && digits >= 3 && digitTransitions >= 2) {
      return true;
    }
    if (len >= 8 && digits >= 3 && digitTransitions >= 4) {
      return true;
    }
    if (!hasSep && isOpaqueAlnumEntropyToken(s)) {
      return true;
    }
  }
  if (upper > 0 && lower > 0) {
    if (len >= 16 && upper >= 4 && lower >= 4 && caseTransitions >= 5) {
      return true;
    }
    if (!hasSep) {
      const camelWords = splitPathKeywordTokens(s);
      if (camelWords.length >= 4) {
        return true;
      }
      if (
        camelWords.length >= 3 &&
        (len >= 18 || camelWords.filter((w) => w.length >= 4).length >= 3)
      ) {
        return true;
      }
      for (const word of camelWords) {
        if (word.length >= 10 && isHighEntropyAlphaToken(word)) {
          return true;
        }
      }
    }
  }
  if (upper >= 16 && lower === 0) {
    return true;
  }
  if (!hasSep && digits === 0 && (lower === len || upper === len) && isHighEntropyAlphaToken(s)) {
    return true;
  }

  return false;
}

function isOpaquePathSegment(rawSeg, options = {}) {
  const allowRouteTemplateParams = options.allowRouteTemplateParams !== false;
  if (rawSeg.length === 0) {
    return { opaque: false, decoded: "" };
  }
  if (
    rawSeg === REDACTED_MARKER ||
    rawSeg === "<redacted>" ||
    rawSeg === "<id>" ||
    rawSeg === "<uuid>" ||
    rawSeg === "<ip>"
  ) {
    return { opaque: false, decoded: rawSeg };
  }
  if (allowRouteTemplateParams && ROUTE_TEMPLATE_PARAM_RE.test(rawSeg)) {
    return { opaque: false, decoded: rawSeg };
  }
  // Fail closed in O(1) on abnormally long path segments.
  if (rawSeg.length > 128) {
    return { opaque: true, decoded: rawSeg };
  }

  let decoded = rawSeg;
  if (rawSeg.includes("%")) {
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { opaque: true, decoded: rawSeg };
    }
    for (let i = 0; i < decoded.length; i += 1) {
      const b = decoded.charCodeAt(i);
      if (b <= 0x20 || b === 0x7f || b === 47 || b === 92 || b === 63 || b === 35) {
        return { opaque: true, decoded, hadEncodedSep: true };
      }
    }
  }

  // Matrix params (`;`, `=`), emails (`@`), base64 padding/chars (`+`, `=`),
  // untrusted `:param` (when not allowed above), and other non-route symbols fail closed.
  if (/[^A-Za-z0-9._-]/.test(decoded)) {
    return { opaque: true, decoded };
  }

  if (isOpaqueTokenString(decoded)) {
    return { opaque: true, decoded };
  }
  if (decoded !== rawSeg && isOpaqueTokenString(rawSeg)) {
    return { opaque: true, decoded };
  }

  if (decoded.includes(".")) {
    const dotParts = decoded.split(".").filter((part) => part.length > 0);
    if (dotParts.length >= 4) {
      return { opaque: true, decoded };
    }
    for (const dotPart of dotParts) {
      if (isOpaqueTokenString(dotPart)) {
        return { opaque: true, decoded };
      }
    }
  }

  if (decoded.includes("-") || decoded.includes("_")) {
    const subs = decoded.split(/[-_]/).filter((sub) => sub.length > 0);
    // Multi-word passphrase / diceware capabilities (e.g. `mint-wolf-echo-frog-jade`
    // or `mint-wolf-echo`) fail closed rather than relying on per-word checks.
    if (subs.length >= 4) {
      return { opaque: true, decoded };
    }
    let longWordParts = 0;
    let vowelFreeLongParts = 0;
    for (const sub of subs) {
      if (isOpaqueTokenString(sub)) {
        return { opaque: true, decoded };
      }
      if (sub.length >= 4 && /^[a-zA-Z]+$/.test(sub)) {
        longWordParts += 1;
        if (!/[aeiouyAEIOUY]/.test(sub)) {
          vowelFreeLongParts += 1;
        }
      }
    }
    if (subs.length >= 3 && (decoded.length >= 18 || longWordParts >= 3)) {
      return { opaque: true, decoded };
    }
    if (vowelFreeLongParts >= 2) {
      return { opaque: true, decoded };
    }
  }

  return { opaque: false, decoded };
}

function isShortCapabilityPrefix(seg) {
  return seg.length === 1 && isAsciiAlpha(seg.charCodeAt(0));
}

function redactUrlPath(rawPath, options = {}) {
  const allowRouteTemplateParams = options.allowRouteTemplateParams !== false;
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { path: rawPath ?? "", redacted: false };
  }

  const segments = rawPath.split("/");
  const out = new Array(segments.length);
  let redactFollowing = false;
  let afterShortPrefix = false;
  let redacted = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.length === 0) {
      out[i] = "";
      continue;
    }

    if (
      seg === REDACTED_MARKER ||
      seg === "<redacted>" ||
      seg === "<id>" ||
      seg === "<uuid>" ||
      seg === "<ip>"
    ) {
      out[i] = seg;
      afterShortPrefix = false;
      continue;
    }

    if (allowRouteTemplateParams && ROUTE_TEMPLATE_PARAM_RE.test(seg)) {
      out[i] = seg;
      afterShortPrefix = false;
      continue;
    }

    if (redactFollowing) {
      out[i] = REDACTED_MARKER;
      redacted = true;
      continue;
    }

    if (afterShortPrefix) {
      afterShortPrefix = false;
      // Fail closed on all segments (including numeric OTP/reset codes like `/r/739104`)
      // following single-letter short-link/capability prefixes unless matched as a
      // trusted route template parameter above.
      out[i] = REDACTED_MARKER;
      redacted = true;
      continue;
    }

    const check = isOpaquePathSegment(seg, { allowRouteTemplateParams });
    if (check.opaque) {
      out[i] = REDACTED_MARKER;
      redacted = true;
      if (check.hadEncodedSep && hasSensitivePathKeywordInDecoded(check.decoded)) {
        redactFollowing = true;
      }
      continue;
    }

    out[i] = seg;
    if (isSensitivePathKeywordSegment(check.decoded)) {
      redactFollowing = true;
    } else if (isShortCapabilityPrefix(check.decoded)) {
      afterShortPrefix = true;
    }
  }

  return { path: out.join("/"), redacted };
}

export function redactUrl(rawUrl, options = {}) {
  const maxFieldBytes = options.maxFieldBytes ?? DEFAULT_MAX_FIELD_BYTES;
  const allowRouteTemplateParams = options.allowRouteTemplateParams !== false;
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || hasDisallowedUrlBytes(rawUrl)) {
    return {
      url: REDACTED_MALFORMED_URL,
      route: "/[REDACTED]",
      targetHost: null,
      hadUserinfo: false,
      hadQuery: false,
      hadFragment: false,
      hadPathRedaction: true,
      malformed: true,
      truncated: false,
    };
  }

  const hashIdx = rawUrl.indexOf("#");
  const hadFragment = hashIdx !== -1;
  const beforeFrag = hadFragment ? hashIdx : rawUrl.length;

  const queryIdx = rawUrl.indexOf("?");
  const hadQuery = queryIdx !== -1 && queryIdx < beforeFrag;
  const beforeQuery = hadQuery ? queryIdx : beforeFrag;

  let hadUserinfo = false;
  let hadPathRedaction = false;
  let outUrl = "";
  let routeRaw = "/";
  let targetHost = null;

  if (rawUrl.charCodeAt(0) === 47) {
    if (beforeQuery >= 2 && rawUrl.charCodeAt(1) === 47) {
      const auth = parseAuthorityAndPath(rawUrl, 2, beforeQuery);
      if (!auth.valid) {
        return {
          url: REDACTED_MALFORMED_URL,
          route: "/[REDACTED]",
          targetHost: null,
          hadUserinfo: false,
          hadQuery,
          hadFragment,
          hadPathRedaction: true,
          malformed: true,
          truncated: false,
        };
      }
      hadUserinfo = auth.hadUserinfo;
      targetHost = sanitizeHost(auth.hostPort);
      const pathRes = redactUrlPath(auth.path, { allowRouteTemplateParams });
      hadPathRedaction = pathRes.redacted;
      outUrl = `//${auth.hostPort}${pathRes.path}`;
      routeRaw = pathRes.path.length > 0 ? pathRes.path : "/";
    } else {
      const p = rawUrl.slice(0, beforeQuery);
      const pathRes = redactUrlPath(p, { allowRouteTemplateParams });
      hadPathRedaction = pathRes.redacted;
      outUrl = pathRes.path;
      routeRaw = pathRes.path.length > 0 ? pathRes.path : "/";
    }
  } else {
    const schemeSep = rawUrl.indexOf("://");
    if (schemeSep <= 0 || schemeSep >= beforeQuery || schemeSep > 32) {
      return {
        url: REDACTED_MALFORMED_URL,
        route: "/[REDACTED]",
        targetHost: null,
        hadUserinfo: false,
        hadQuery,
        hadFragment,
        hadPathRedaction: true,
        malformed: true,
        truncated: false,
      };
    }
    const scheme = rawUrl.slice(0, schemeSep);
    if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) {
      return {
        url: REDACTED_MALFORMED_URL,
        route: "/[REDACTED]",
        targetHost: null,
        hadUserinfo: false,
        hadQuery,
        hadFragment,
        hadPathRedaction: true,
        malformed: true,
        truncated: false,
      };
    }
    const auth = parseAuthorityAndPath(rawUrl, schemeSep + 3, beforeQuery);
    if (!auth.valid) {
      return {
        url: REDACTED_MALFORMED_URL,
        route: "/[REDACTED]",
        targetHost: null,
        hadUserinfo: false,
        hadQuery,
        hadFragment,
        hadPathRedaction: true,
        malformed: true,
        truncated: false,
      };
    }
    hadUserinfo = auth.hadUserinfo;
    targetHost = sanitizeHost(auth.hostPort);
    const pathRes = redactUrlPath(auth.path, { allowRouteTemplateParams });
    hadPathRedaction = pathRes.redacted;
    outUrl = `${scheme.toLowerCase()}://${auth.hostPort}${pathRes.path}`;
    routeRaw = pathRes.path.length > 0 ? pathRes.path : "/";
  }

  const scrubbedUrl = scrubLocalPaths(scrubInlineSecrets(outUrl).text).text;
  const scrubbedRoute = scrubLocalPaths(scrubInlineSecrets(routeRaw).text).text;

  const cappedUrl = truncateUtf8Bytes(scrubbedUrl, maxFieldBytes);
  const routeLimit = Math.min(maxFieldBytes, 512);
  const cappedRoute = truncateUtf8Bytes(scrubbedRoute.length > 0 ? scrubbedRoute : "/", routeLimit);

  return {
    url: cappedUrl.text,
    route: cappedRoute.text.length > 0 ? cappedRoute.text : "/",
    targetHost,
    hadUserinfo,
    hadQuery,
    hadFragment,
    hadPathRedaction,
    malformed: false,
    truncated: cappedUrl.truncated || cappedRoute.truncated,
  };
}

function isSqlIdentChar(code) {
  return isAsciiAlnum(code) || code === 95 || code === 36;
}

function isSqlStrPrefix(code) {
  return (
    code === 69 ||
    code === 101 ||
    code === 78 ||
    code === 110 ||
    code === 88 ||
    code === 120 ||
    code === 66 ||
    code === 98
  );
}

function findClosedSingleQuote(sql, quotePos, allowBackslash) {
  const n = sql.length;
  let i = quotePos + 1;
  while (i < n) {
    const ch = sql.charCodeAt(i);
    if (allowBackslash && ch === 92 && i + 1 < n) {
      i += 2;
      continue;
    }
    if (ch === 39) {
      if (i + 1 < n && sql.charCodeAt(i + 1) === 39) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

function isDollarTagStartChar(code) {
  return isAsciiAlpha(code) || code === 95 || code >= 0x80;
}

function isDollarTagContChar(code) {
  return isAsciiAlnum(code) || code === 95 || code >= 0x80;
}

function scanDollarQuotedSqlLiteral(sql, start) {
  const n = sql.length;
  let p = start + 1;
  if (p >= n) {
    return -1;
  }
  if (sql.charCodeAt(p) !== 36) {
    if (!isDollarTagStartChar(sql.charCodeAt(p))) {
      return -1;
    }
    p += 1;
    while (p < n && sql.charCodeAt(p) !== 36) {
      if (!isDollarTagContChar(sql.charCodeAt(p))) {
        return -1;
      }
      p += 1;
    }
  }
  if (p >= n || sql.charCodeAt(p) !== 36) {
    return -1;
  }
  const tag = sql.slice(start, p + 1);
  const closeIdx = sql.indexOf(tag, p + 1);
  return closeIdx === -1 ? n : closeIdx + tag.length;
}

function isValidPostSqlLiteralChar(code) {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 44 ||
    code === 41 ||
    code === 59 ||
    code === 124 ||
    code === 43 ||
    code === 45 ||
    code === 42 ||
    code === 47 ||
    code === 61 ||
    code === 60 ||
    code === 62 ||
    code === 33 ||
    code === 58 ||
    code === 93
  );
}

function scanSqlBlockCommentEnd(sql, start, nested) {
  const n = sql.length;
  if (!nested) {
    const close = sql.indexOf("*/", start + 2);
    return close === -1 ? -1 : close + 2;
  }
  let depth = 1;
  let i = start + 2;
  while (i < n && depth > 0) {
    const b = sql.charCodeAt(i);
    if (b === 47 && i + 1 < n && sql.charCodeAt(i + 1) === 42) {
      depth += 1;
      i += 2;
      continue;
    }
    if (b === 42 && i + 1 < n && sql.charCodeAt(i + 1) === 47) {
      depth -= 1;
      i += 2;
      continue;
    }
    i += 1;
  }
  return depth === 0 ? i : -1;
}

function ansiSqlQuotesBalancedFrom(sql, start, nestedComments = true, bracketIdentifiers = false) {
  const n = sql.length;
  let i = start;
  while (i < n) {
    const b = sql.charCodeAt(i);
    if (b === 45 && i + 1 < n && sql.charCodeAt(i + 1) === 45) {
      i += 2;
      while (i < n && sql.charCodeAt(i) !== 10 && sql.charCodeAt(i) !== 13) {
        i += 1;
      }
      continue;
    }
    if (b === 47 && i + 1 < n && sql.charCodeAt(i + 1) === 42) {
      const end = scanSqlBlockCommentEnd(sql, i, nestedComments);
      if (end === -1) {
        return false;
      }
      i = end;
      continue;
    }
    if (bracketIdentifiers && b === 91) {
      const closeBracket = sql.indexOf("]", i + 1);
      if (closeBracket === -1) {
        return false;
      }
      i = closeBracket + 1;
      continue;
    }
    if (b === 34 || b === 96) {
      const q = b;
      i += 1;
      let closed = false;
      while (i < n) {
        const cb = sql.charCodeAt(i);
        i += 1;
        if (cb === q) {
          if (i < n && sql.charCodeAt(i) === q) {
            i += 1;
          } else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) {
        return false;
      }
      continue;
    }
    if ((b === 69 || b === 101) && i + 1 < n && sql.charCodeAt(i + 1) === 39) {
      const prevOk = i === 0 || !isSqlIdentChar(sql.charCodeAt(i - 1));
      if (prevOk) {
        const closedAt = findClosedSingleQuote(sql, i + 1, true);
        if (closedAt === -1) {
          return false;
        }
        i = closedAt;
        continue;
      }
    }
    if (b === 39) {
      const closedAt = findClosedSingleQuote(sql, i, false);
      if (closedAt === -1) {
        return false;
      }
      i = closedAt;
      continue;
    }
    if (b === 36) {
      const dqEnd = scanDollarQuotedSqlLiteral(sql, i);
      if (dqEnd !== -1) {
        i = dqEnd;
        continue;
      }
    }
    i += 1;
  }
  return true;
}

function scanStandardSqlLiteralFailClosed(
  sql,
  quotePos,
  sqlState,
  nestedComments = true,
  bracketIdentifiers = false,
) {
  const n = sql.length;
  const endAnsi = findClosedSingleQuote(sql, quotePos, false);
  if (endAnsi === -1 || endAnsi >= n) {
    return n;
  }
  let p = endAnsi - 1;
  let bsCount = 0;
  while (p > quotePos + 1 && sql.charCodeAt(p - 1) === 92) {
    bsCount += 1;
    p -= 1;
  }
  if ((bsCount & 1) === 1) {
    if (!isValidPostSqlLiteralChar(sql.charCodeAt(endAnsi))) {
      return n;
    }
    if (sqlState && endAnsi >= sqlState.verifiedBalancedFrom) {
      return endAnsi;
    }
    if (!ansiSqlQuotesBalancedFrom(sql, endAnsi, nestedComments, bracketIdentifiers)) {
      return n;
    }
    if (sqlState) {
      sqlState.verifiedBalancedFrom = endAnsi;
    }
  }
  return endAnsi;
}

function scanSqlNumber(sql, start) {
  const n = sql.length;
  let i = start;
  if (
    sql.charCodeAt(i) === 48 &&
    i + 1 < n &&
    (sql.charCodeAt(i + 1) === 120 || sql.charCodeAt(i + 1) === 88)
  ) {
    i += 2;
    while (i < n && /[0-9a-fA-F]/.test(sql[i])) {
      i += 1;
    }
    return i;
  }
  while (i < n && isAsciiDigit(sql.charCodeAt(i))) {
    i += 1;
  }
  if (i < n && sql.charCodeAt(i) === 46 && i + 1 < n && isAsciiDigit(sql.charCodeAt(i + 1))) {
    i += 1;
    while (i < n && isAsciiDigit(sql.charCodeAt(i))) {
      i += 1;
    }
  }
  if (i < n && (sql.charCodeAt(i) === 101 || sql.charCodeAt(i) === 69)) {
    let exp = i + 1;
    if (exp < n && (sql.charCodeAt(exp) === 43 || sql.charCodeAt(exp) === 45)) {
      exp += 1;
    }
    if (exp < n && isAsciiDigit(sql.charCodeAt(exp))) {
      i = exp;
      while (i < n && isAsciiDigit(sql.charCodeAt(i))) {
        i += 1;
      }
    }
  }
  return i;
}

const PLAIN_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]{0,63}$/;

export function redactSqlLiteral(sql, options = {}) {
  const s = typeof sql === "string" ? sql : String(sql ?? "");
  const engine =
    typeof options.engine === "string" && options.engine.trim().length > 0
      ? options.engine.trim().toLowerCase()
      : "postgres";
  const treatDoubleQuotesAsLiteral = engine !== "postgres";
  const allowDoubleQuoteBackslash = engine === "mysql" || engine === "mariadb";
  const nestedBlockComments = engine === "postgres";
  const bracketIdentifiers = engine === "sqlite" || engine === "sqlite3";
  const n = s.length;
  const sqlState = { verifiedBalancedFrom: Infinity };
  let out = "";
  let redacted = false;
  let i = 0;

  while (i < n) {
    const b = s.charCodeAt(i);

    if (b === 45 && i + 1 < n && s.charCodeAt(i + 1) === 45) {
      let lineEnd = i + 2;
      while (lineEnd < n && s.charCodeAt(lineEnd) !== 10 && s.charCodeAt(lineEnd) !== 13) {
        lineEnd += 1;
      }
      const cscrub = scrubInlineSecrets(s.slice(i, lineEnd));
      out += cscrub.text;
      if (cscrub.redacted) {
        redacted = true;
      }
      i = lineEnd;
      continue;
    }

    if (b === 47 && i + 1 < n && s.charCodeAt(i + 1) === 42) {
      const commentEnd = scanSqlBlockCommentEnd(s, i, nestedBlockComments);
      const endPos = commentEnd === -1 ? n : commentEnd;
      const cscrub = scrubInlineSecrets(s.slice(i, endPos));
      out += cscrub.text;
      if (cscrub.redacted) {
        redacted = true;
      }
      i = endPos;
      continue;
    }

    if (bracketIdentifiers && b === 91) {
      const closeBracket = s.indexOf("]", i + 1);
      if (closeBracket === -1) {
        out += "?";
        redacted = true;
        i = n;
        continue;
      }
      out += s.slice(i, closeBracket + 1);
      i = closeBracket + 1;
      continue;
    }

    if (b === 96) {
      out += s[i];
      i += 1;
      while (i < n) {
        const cb = s.charCodeAt(i);
        out += s[i];
        i += 1;
        if (cb === 96) {
          if (i < n && s.charCodeAt(i) === 96) {
            out += s[i];
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    if (b === 34) {
      let scan = i + 1;
      let closed = false;
      while (scan < n) {
        const cb = s.charCodeAt(scan);
        if (allowDoubleQuoteBackslash && cb === 92 && scan + 1 < n) {
          scan += 2;
          continue;
        }
        if (cb === 34) {
          if (scan + 1 < n && s.charCodeAt(scan + 1) === 34) {
            scan += 2;
            continue;
          }
          closed = true;
          scan += 1;
          break;
        }
        scan += 1;
      }
      if (!closed || treatDoubleQuotesAsLiteral) {
        out += "?";
        redacted = true;
        i = scan;
        continue;
      }
      const inner = s.slice(i + 1, scan - 1);
      if (PLAIN_SQL_IDENT_RE.test(inner)) {
        out += s.slice(i, scan);
      } else {
        out += "?";
        redacted = true;
      }
      i = scan;
      continue;
    }

    if (isSqlStrPrefix(b) && i + 1 < n && s.charCodeAt(i + 1) === 39) {
      const prevOk = i === 0 || !isSqlIdentChar(s.charCodeAt(i - 1));
      if (prevOk) {
        const closedAt = findClosedSingleQuote(s, i + 1, b === 69 || b === 101);
        out += "?";
        redacted = true;
        i = closedAt === -1 ? n : closedAt;
        continue;
      }
    }

    if (b === 39) {
      const endLit = scanStandardSqlLiteralFailClosed(
        s,
        i,
        sqlState,
        nestedBlockComments,
        bracketIdentifiers,
      );
      out += "?";
      redacted = true;
      i = endLit;
      continue;
    }

    if (b === 36) {
      const dqEnd = scanDollarQuotedSqlLiteral(s, i);
      if (dqEnd !== -1) {
        out += "?";
        redacted = true;
        i = dqEnd;
        continue;
      }
      out += "$";
      i += 1;
      while (i < n && isAsciiDigit(s.charCodeAt(i))) {
        out += s[i];
        i += 1;
      }
      continue;
    }

    if (isAsciiDigit(b)) {
      const prevOk = i === 0 || !isSqlIdentChar(s.charCodeAt(i - 1));
      if (prevOk) {
        const endNum = scanSqlNumber(s, i);
        out += "?";
        redacted = true;
        i = endNum;
        continue;
      }
    }

    out += s[i];
    i += 1;
  }

  const scrubbed = scrubInlineSecrets(out);
  return {
    text: scrubbed.text,
    redacted: redacted || scrubbed.redacted,
  };
}

function isPgClauseBoundary(code) {
  return (
    code === 10 ||
    code === 13 ||
    code === 32 ||
    code === 9 ||
    code === 59 ||
    code === 44 ||
    code === 124 ||
    code === 40
  );
}

const PG_NON_DETAIL_SECTIONS = [
  "hint:",
  "context:",
  "statement:",
  "query:",
  "where:",
  "location:",
  "sqlstate:",
];

const PG_NON_CONTEXT_SECTIONS = [
  "detail:",
  "hint:",
  "statement:",
  "query:",
  "where:",
  "location:",
  "sqlstate:",
];

const PG_NON_WHERE_SECTIONS = [
  "detail:",
  "hint:",
  "context:",
  "statement:",
  "query:",
  "location:",
  "sqlstate:",
];

const PG_ALL_SECTIONS = ["detail:", ...PG_NON_DETAIL_SECTIONS];

function matchPgLinePrefixEnd(raw, start) {
  if (!matchesIcaseAt(raw, start, "line ")) {
    return -1;
  }
  let p = start + 5;
  const n = raw.length;
  while (p < n && isHorizWs(raw.charCodeAt(p))) {
    p += 1;
  }
  const digitStart = p;
  while (p < n && isAsciiDigit(raw.charCodeAt(p))) {
    p += 1;
  }
  if (p === digitStart || p >= n || raw.charCodeAt(p) !== 58) {
    return -1;
  }
  return p + 1;
}

function startsPgSectionAtLineStart(raw, pos, prefixes) {
  for (const prefix of prefixes) {
    if (matchesIcaseAt(raw, pos, prefix)) {
      return true;
    }
  }
  return false;
}

function scanPgMultilineClauseEnd(raw, start, stopPrefixes) {
  const n = raw.length;
  let scan = start;
  while (scan < n) {
    const ch = raw.charCodeAt(scan);
    if (ch === 10 || ch === 13) {
      let nextLine = scan + 1;
      if (ch === 13 && nextLine < n && raw.charCodeAt(nextLine) === 10) {
        nextLine += 1;
      }
      if (nextLine < n && startsPgSectionAtLineStart(raw, nextLine, stopPrefixes)) {
        break;
      }
      scan = nextLine;
      continue;
    }
    scan += 1;
  }
  return scan;
}

function stripPostgresDetailAndStatement(raw) {
  const n = raw.length;
  let out = "";
  let strippedDetail = false;
  let redactedStatement = false;
  let i = 0;

  while (i < n) {
    const atBoundary = i === 0 || isPgClauseBoundary(raw.charCodeAt(i - 1));
    if (atBoundary && matchesIcaseAt(raw, i, "detail:")) {
      const clauseEnd = scanPgMultilineClauseEnd(raw, i + 7, PG_NON_DETAIL_SECTIONS);
      const already = raw.slice(i + 7, clauseEnd).trim() === REDACTED_MARKER;
      out += `DETAIL: ${REDACTED_MARKER}`;
      if (!already) {
        strippedDetail = true;
      }
      i = clauseEnd;
      continue;
    }

    if (atBoundary && matchesIcaseAt(raw, i, "context:")) {
      const clauseEnd = scanPgMultilineClauseEnd(raw, i + 8, PG_NON_CONTEXT_SECTIONS);
      const already = raw.slice(i + 8, clauseEnd).trim() === REDACTED_MARKER;
      out += `CONTEXT: ${REDACTED_MARKER}`;
      if (!already) {
        strippedDetail = true;
      }
      i = clauseEnd;
      continue;
    }

    if (atBoundary && matchesIcaseAt(raw, i, "where:")) {
      const clauseEnd = scanPgMultilineClauseEnd(raw, i + 6, PG_NON_WHERE_SECTIONS);
      const already = raw.slice(i + 6, clauseEnd).trim() === REDACTED_MARKER;
      out += `WHERE: ${REDACTED_MARKER}`;
      if (!already) {
        strippedDetail = true;
      }
      i = clauseEnd;
      continue;
    }

    if (atBoundary && matchesIcaseAt(raw, i, "statement:")) {
      out += "STATEMENT: ";
      let scan = i + 10;
      while (scan < n && isHorizWs(raw.charCodeAt(scan))) {
        scan += 1;
      }
      const clauseEnd = scanPgMultilineClauseEnd(raw, scan, PG_ALL_SECTIONS);
      const redStmt = redactSqlLiteral(raw.slice(scan, clauseEnd));
      out += redStmt.text;
      if (redStmt.redacted) {
        redactedStatement = true;
      }
      i = clauseEnd;
      continue;
    }

    if (atBoundary && matchesIcaseAt(raw, i, "query:")) {
      out += "QUERY: ";
      let scan = i + 6;
      while (scan < n && isHorizWs(raw.charCodeAt(scan))) {
        scan += 1;
      }
      const clauseEnd = scanPgMultilineClauseEnd(raw, scan, PG_ALL_SECTIONS);
      const redStmt = redactSqlLiteral(raw.slice(scan, clauseEnd));
      out += redStmt.text;
      if (redStmt.redacted) {
        redactedStatement = true;
      }
      i = clauseEnd;
      continue;
    }

    if (atBoundary) {
      const linePrefixEnd = matchPgLinePrefixEnd(raw, i);
      if (linePrefixEnd !== -1) {
        out += `${raw.slice(i, linePrefixEnd)} `;
        let scan = linePrefixEnd;
        while (scan < n && isHorizWs(raw.charCodeAt(scan))) {
          scan += 1;
        }
        const clauseEnd = scanPgMultilineClauseEnd(raw, scan, PG_ALL_SECTIONS);
        const redStmt = redactSqlLiteral(raw.slice(scan, clauseEnd));
        out += redStmt.text;
        if (redStmt.redacted) {
          redactedStatement = true;
        }
        i = clauseEnd;
        continue;
      }

      // Also redact bare PostgreSQL `SQL statement "..."` diagnostic clauses
      // (such as node-postgres `err.where` formatted without a `CONTEXT:` prefix).
      if (matchesIcaseAt(raw, i, 'sql statement "')) {
        const innerStart = i + 15;
        let scan = innerStart;
        while (scan < n) {
          const ch = raw.charCodeAt(scan);
          if (ch === 34) {
            if (scan + 1 < n && raw.charCodeAt(scan + 1) === 34) {
              scan += 2;
              continue;
            }
            break;
          }
          scan += 1;
        }
        const innerSql = raw.slice(innerStart, scan);
        const redStmt = redactSqlLiteral(innerSql);
        out += `${raw.slice(i, innerStart)}${redStmt.text}`;
        if (scan < n && raw.charCodeAt(scan) === 34) {
          out += '"';
          scan += 1;
        }
        if (redStmt.redacted) {
          redactedStatement = true;
        }
        i = scan;
        continue;
      }
    }

    out += raw[i];
    i += 1;
  }

  return { text: out, strippedDetail, redactedStatement };
}

const PG_PRIMARY_COLON_PREFIXES = [
  "invalid input syntax for ",
  "invalid input value for ",
  "invalid value for parameter ",
  "invalid input for ",
  "invalid byte sequence for encoding ",
  "invalid base64 ",
  "invalid unicode ",
  "date/time field value out of range:",
  "malformed array literal:",
  "malformed record literal:",
  "malformed range literal:",
  "malformed multirange literal:",
  "invalid hexadecimal data:",
  "invalid json ",
  "invalid xml ",
];

function scanPgPrimaryValueEnd(raw, start) {
  const n = raw.length;
  let scan = start;
  while (scan < n) {
    const ch = raw.charCodeAt(scan);
    if (ch === 10 || ch === 13) {
      let nextLine = scan + 1;
      if (ch === 13 && nextLine < n && raw.charCodeAt(nextLine) === 10) {
        nextLine += 1;
      }
      if (
        nextLine < n &&
        (startsPgSectionAtLineStart(raw, nextLine, PG_ALL_SECTIONS) ||
          matchPgLinePrefixEnd(raw, nextLine) !== -1)
      ) {
        break;
      }
      scan = nextLine;
      continue;
    }
    scan += 1;
  }
  return scan;
}

function findLastInlineDiagnosticQuoteEnd(raw, valStart, quoteChar, suffix) {
  const n = raw.length;
  const lineEnd = scanPgPrimaryValueEnd(raw, valStart);
  const qStr = String.fromCharCode(quoteChar);
  const needle = `${qStr}${suffix}`.toLowerCase();
  const sliceLower = raw.slice(valStart + 1, lineEnd).toLowerCase();
  const idx = sliceLower.lastIndexOf(needle);
  if (idx === -1) {
    return -1;
  }
  return valStart + 1 + idx + 1;
}

function redactPostgresPrimaryValueDiagnostics(raw) {
  const n = raw.length;
  let out = "";
  let redacted = false;
  let i = 0;

  while (i < n) {
    const atBoundary = i === 0 || isPgClauseBoundary(raw.charCodeAt(i - 1));
    if (atBoundary) {
      // 1. Colon-delimited primary value diagnostics (e.g., `invalid input syntax for type integer: "..."`).
      // PostgreSQL interpolates rejected values without escaping embedded quotes, so fail closed
      // across the entire value suffix up to the next top-level PG section or end of string.
      let matchedColonPrefix = null;
      for (const prefix of PG_PRIMARY_COLON_PREFIXES) {
        if (matchesIcaseAt(raw, i, prefix)) {
          matchedColonPrefix = prefix;
          break;
        }
      }
      if (matchedColonPrefix !== null) {
        let colonPos = -1;
        if (matchedColonPrefix.endsWith(":")) {
          colonPos = i + matchedColonPrefix.length - 1;
        } else {
          const limit = Math.min(n, i + matchedColonPrefix.length + 96);
          for (let p = i + matchedColonPrefix.length; p < limit; p += 1) {
            const cb = raw.charCodeAt(p);
            if (cb === 10 || cb === 13) {
              break;
            }
            if (cb === 58) {
              colonPos = p;
              break;
            }
          }
        }
        if (colonPos !== -1) {
          let valStart = colonPos + 1;
          while (valStart < n && isHorizWs(raw.charCodeAt(valStart))) {
            valStart += 1;
          }
          if (valStart < n && raw.charCodeAt(valStart) !== 10 && raw.charCodeAt(valStart) !== 13) {
            const valEnd = scanPgPrimaryValueEnd(raw, valStart);
            const ch = raw.charCodeAt(valStart);
            const quote = ch === 34 || ch === 39 ? ch : 0;
            const replacement =
              quote !== 0
                ? `${String.fromCharCode(quote)}${REDACTED_MARKER}${String.fromCharCode(quote)}`
                : REDACTED_MARKER;
            const existing = raw.slice(valStart, valEnd).trim();
            const already = existing === replacement || existing === REDACTED_MARKER;
            out += raw.slice(i, valStart) + replacement;
            if (!already) {
              redacted = true;
            }
            i = valEnd;
            continue;
          }
        }
      }

      // 2. `syntax error at or near "..."` (fail closed across embedded quotes through end of clause).
      if (matchesIcaseAt(raw, i, "syntax error at or near ")) {
        let valStart = i + 24;
        while (valStart < n && isHorizWs(raw.charCodeAt(valStart))) {
          valStart += 1;
        }
        if (valStart < n && (raw.charCodeAt(valStart) === 34 || raw.charCodeAt(valStart) === 39)) {
          const qStr = String.fromCharCode(raw.charCodeAt(valStart));
          const valEnd = scanPgPrimaryValueEnd(raw, valStart);
          const replacement = `${qStr}${REDACTED_MARKER}${qStr}`;
          const already = raw.slice(valStart, valEnd).trim() === replacement;
          out += raw.slice(i, valStart) + replacement;
          if (!already) {
            redacted = true;
          }
          i = valEnd;
          continue;
        }
      }

      // 3. `value "..." is out of range` and `time zone "..." not recognized`.
      // Match up to the LAST `<quote><suffix>` on the diagnostic clause so embedded quotes cannot escape.
      const inlineMatch = matchesIcaseAt(raw, i, "value ")
        ? { prefixLen: 6, suffix: " is out of range" }
        : matchesIcaseAt(raw, i, "time zone ")
          ? { prefixLen: 10, suffix: " not recognized" }
          : null;
      if (inlineMatch !== null) {
        let valStart = i + inlineMatch.prefixLen;
        while (valStart < n && isHorizWs(raw.charCodeAt(valStart))) {
          valStart += 1;
        }
        if (valStart < n && (raw.charCodeAt(valStart) === 34 || raw.charCodeAt(valStart) === 39)) {
          const q = raw.charCodeAt(valStart);
          const valEnd = findLastInlineDiagnosticQuoteEnd(raw, valStart, q, inlineMatch.suffix);
          if (valEnd !== -1) {
            const qStr = String.fromCharCode(q);
            const replacement = `${qStr}${REDACTED_MARKER}${qStr}`;
            const already = raw.slice(valStart, valEnd) === replacement;
            out += raw.slice(i, valStart) + replacement;
            if (!already) {
              redacted = true;
            }
            i = valEnd;
            continue;
          }
        }
      }
    }

    out += raw[i];
    i += 1;
  }

  return { text: out, redacted };
}

const EMBEDDED_HTTP_METHOD_PREFIXES = new Set([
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

function isEmbeddedUrlStopChar(code) {
  return (
    code <= 0x20 ||
    code === 0x7f ||
    code === 34 || // "
    code === 39 || // '
    code === 60 || // <
    code === 62 || // >
    code === 92 || // \
    code === 96 || // `
    code === 123 || // {
    code === 125 // }
  );
}

const SOURCE_FILE_LOCATION_RE = /^\/[^?#]+\.[A-Za-z0-9]{1,8}:[0-9]+(?::[0-9]+)?$/;

function isRelativePathStartChar(code) {
  return isAsciiAlnum(code) || code === 95 || code === 46 || code === 37 || code === 45;
}

function trimEmbeddedUrlEnd(s, start, rawEnd) {
  let end = rawEnd;
  let bracketDelta = null;

  while (end > start) {
    const c = s.charCodeAt(end - 1);
    if (c === 46 || c === 44 || c === 59 || c === 58 || c === 33 || c === 41) {
      // .,;:!)
      end -= 1;
      continue;
    }
    if (c === 93) {
      // Preserve closing `]` when part of `[REDACTED]` or balanced IPv6 host `[::1]`.
      const markerStart = end - REDACTED_MARKER.length;
      if (markerStart >= start && s.startsWith(REDACTED_MARKER, markerStart)) {
        break;
      }
      if (bracketDelta === null) {
        let openBrackets = 0;
        let closeBrackets = 0;
        for (let k = start; k < end; k += 1) {
          const ch = s.charCodeAt(k);
          if (ch === 91) openBrackets += 1;
          else if (ch === 93) closeBrackets += 1;
        }
        bracketDelta = closeBrackets - openBrackets;
      }
      if (bracketDelta > 0) {
        end -= 1;
        bracketDelta -= 1;
        continue;
      }
    }
    break;
  }
  return end;
}

function isPrecededByHttpMethod(s, pos) {
  let p = pos - 1;
  if (p < 0 || !isHorizWs(s.charCodeAt(p))) {
    return false;
  }
  while (p >= 0 && isHorizWs(s.charCodeAt(p))) {
    p -= 1;
  }
  const wordEnd = p + 1;
  while (p >= 0 && isAsciiAlpha(s.charCodeAt(p))) {
    p -= 1;
  }
  const wordStart = p + 1;
  if (wordStart > 0 && isKeyChar(s.charCodeAt(wordStart - 1))) {
    return false;
  }
  const word = s.slice(wordStart, wordEnd).toUpperCase();
  return EMBEDDED_HTTP_METHOD_PREFIXES.has(word);
}

function isLocalHomePathStart(s, pos) {
  return (
    s.startsWith("/Users/", pos) ||
    s.startsWith("/private/Users/", pos) ||
    s.startsWith("/home/", pos)
  );
}

export function scrubEmbeddedUrls(input) {
  const s = typeof input === "string" ? input : String(input ?? "");
  const n = s.length;
  let out = "";
  let redacted = false;
  let i = 0;

  while (i < n) {
    const b = s.charCodeAt(i);
    const atBoundary = i === 0 || !isKeyChar(s.charCodeAt(i - 1));

    // 1. Full network URLs (`scheme://...`, excluding `file://` which scrubLocalPaths handles).
    if (atBoundary && isAsciiAlpha(b)) {
      let sp = i + 1;
      const schemeLimit = Math.min(n, i + 16);
      while (sp < schemeLimit) {
        const sc = s.charCodeAt(sp);
        if (isAsciiAlnum(sc) || sc === 43 || sc === 45 || sc === 46) {
          sp += 1;
        } else {
          break;
        }
      }
      if (sp + 3 <= n && s.startsWith("://", sp)) {
        const scheme = s.slice(i, sp).toLowerCase();
        if (scheme !== "file") {
          let end = sp + 3;
          while (end < n && !isEmbeddedUrlStopChar(s.charCodeAt(end))) {
            end += 1;
          }
          const trimmedEnd = trimEmbeddedUrlEnd(s, i, end);
          if (trimmedEnd > sp + 3) {
            const rawToken = s.slice(i, trimmedEnd);
            const red = redactUrl(rawToken, { allowRouteTemplateParams: false });
            out += red.url;
            if (red.url !== rawToken) {
              redacted = true;
            }
            i = trimmedEnd;
            continue;
          }
        }
      }
    }

    // 2. Relative HTTP URLs (with or without query strings or preceding HTTP methods),
    //    redacting credential/capability path segments while preserving safe static routes,
    //    source-file stack locations (`/app/src/foo.mjs:42:10`), and local home paths.
    if (b === 47) {
      const prev = i === 0 ? 32 : s.charCodeAt(i - 1);
      const validLead =
        prev <= 0x20 ||
        prev === 34 ||
        prev === 39 ||
        prev === 40 ||
        prev === 91 ||
        prev === 60 ||
        prev === 61 ||
        prev === 58;
      if (validLead && i + 1 < n && !isLocalHomePathStart(s, i)) {
        const nextCh = s.charCodeAt(i + 1);
        const isSchemeRel = nextCh === 47 && i + 2 < n && isAsciiAlnum(s.charCodeAt(i + 2));
        if (isRelativePathStartChar(nextCh) || isSchemeRel) {
          let end = i + 1;
          while (end < n && !isEmbeddedUrlStopChar(s.charCodeAt(end))) {
            end += 1;
          }
          const trimmedEnd = trimEmbeddedUrlEnd(s, i, end);
          const token = s.slice(i, trimmedEnd);
          if (token.length > 1 && !SOURCE_FILE_LOCATION_RE.test(token)) {
            const red = redactUrl(token, { allowRouteTemplateParams: false });
            if (isSchemeRel) {
              if (!red.malformed && red.url !== token) {
                out += red.url;
                redacted = true;
                i = trimmedEnd;
                continue;
              }
            } else if (
              red.url !== token ||
              token.includes("?") ||
              isPrecededByHttpMethod(s, i)
            ) {
              out += red.url;
              if (red.url !== token) {
                redacted = true;
              }
              i = trimmedEnd;
              continue;
            }
          }
        }
      }
    }

    out += s[i];
    i += 1;
  }

  return { text: out, redacted };
}

export function redactErrorText(raw, options = {}) {
  const maxBytes = options.maxBytes ?? 512;
  const s = typeof raw === "string" ? raw : String(raw ?? "");
  const pg = stripPostgresDetailAndStatement(s);
  const pgPrimary = redactPostgresPrimaryValueDiagnostics(pg.text);
  const urls = scrubEmbeddedUrls(pgPrimary.text);
  const inline = scrubInlineSecrets(urls.text);
  const paths = scrubLocalPaths(inline.text);
  const capped = truncateUtf8Bytes(paths.text, maxBytes);
  return {
    text: capped.text,
    redacted:
      pg.strippedDetail ||
      pg.redactedStatement ||
      pgPrimary.redacted ||
      urls.redacted ||
      inline.redacted ||
      paths.redacted,
    truncated: capped.truncated,
  };
}

function isSensitiveRedisNamespace(seg) {
  const lower = seg.toLowerCase();
  return isSensitiveKey(lower) || SENSITIVE_REDIS_NAMESPACES.has(lower);
}

function isSafeRedisNamespaceLabel(seg) {
  if (seg.length === 0 || seg.length > 24) {
    return false;
  }
  if ((seg[0] === "v" || seg[0] === "V") && seg.length >= 2 && seg.length <= 4) {
    if (/^[0-9]+$/.test(seg.slice(1))) {
      return true;
    }
  }
  return /^[a-z][a-z_-]*$/.test(seg);
}

function isIpv4Segment(seg) {
  if (!/^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(seg)) {
    return false;
  }
  return seg.split(".").every((part) => Number(part) <= 255);
}

function normalizeRedisSegment(seg) {
  if (seg === "<id>" || seg === "<uuid>" || seg === "<ip>" || seg === "<redacted>") {
    return { text: seg, wasRedacted: false };
  }
  if (/^[0-9]+$/.test(seg)) {
    return { text: "<id>", wasRedacted: true };
  }
  if (/^[0-9a-fA-F]{32}$/.test(seg) || /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(seg)) {
    return { text: "<uuid>", wasRedacted: true };
  }
  if (isIpv4Segment(seg)) {
    return { text: "<ip>", wasRedacted: true };
  }
  if (/^[^@]+@[^@]+\.[^@]+$/.test(seg) || /^[0-9a-fA-F]{12,}$/.test(seg)) {
    return { text: "<redacted>", wasRedacted: true };
  }
  if (isSafeRedisNamespaceLabel(seg)) {
    return { text: seg.toLowerCase(), wasRedacted: false };
  }
  return { text: "<redacted>", wasRedacted: true };
}

export function normalizeRedisKeyPattern(rawKey) {
  if (typeof rawKey !== "string" || rawKey.length === 0) {
    return { text: "<redacted>", redacted: true, truncated: false };
  }
  const parts = rawKey.split(":");
  const out = [];
  let redactFollowing = false;
  let redacted = false;

  for (const seg of parts) {
    if (seg.length === 0) {
      out.push("<redacted>");
      redacted = true;
      continue;
    }
    if (redactFollowing) {
      out.push("<redacted>");
      if (seg !== "<redacted>") {
        redacted = true;
      }
      continue;
    }
    const norm = normalizeRedisSegment(seg);
    out.push(norm.text);
    if (norm.wasRedacted) {
      redacted = true;
    }
    if (isSensitiveRedisNamespace(seg)) {
      redactFollowing = true;
    }
  }

  const capped = truncateUtf8Bytes(out.join(":"), 256);
  return {
    text: capped.text,
    redacted,
    truncated: capped.truncated,
  };
}

const MAX_HTTP_HEADERS_CAP = 64;
const MAX_HTTP_STREAM_EVENTS_CAP = 32;
const MAX_HTTP_REDIRECT_HOPS_CAP = 16;
const MAX_DB_COLUMN_VALUES_CAP = 64;
const VALID_DB_VALUE_TYPES = new Set([
  "null",
  "int",
  "float",
  "text",
  "blob_digest",
  "bool",
  "json",
]);
const VALID_HTTP_METHODS_REDACT = new Set([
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
const SHA256_DIGEST_RE_REDACT = /^sha256:[0-9a-f]{64}$/;

/**
 * Sanitizes Phase 3 HTTP request/response header entries under strict default-deny
 * rules. Credential and non-allowlisted headers are unconditionally redacted even
 * when synthetic payloads are enabled.
 */
export function sanitizeHttpHeaderEntries(rawHeaders, options = {}) {
  const maxEntries = Math.min(options.maxEntries ?? MAX_HTTP_HEADERS_CAP, MAX_HTTP_HEADERS_CAP);
  const maxValueBytes = Math.min(options.maxValueBytes ?? 512, 512);
  const entries = [];
  const redactedSet = new Set();
  let truncated = false;
  let redacted = false;

  const pairs = [];
  if (Array.isArray(rawHeaders)) {
    for (const item of rawHeaders) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const rawVal =
        item.value_redacted !== undefined
          ? item.value_redacted
          : item.value !== undefined
            ? item.value
            : null;
      pairs.push({
        name: String(item.name ?? ""),
        value: rawVal,
        redacted: Boolean(item.redacted),
      });
    }
  } else if (rawHeaders && typeof rawHeaders === "object") {
    const rawEntries =
      typeof rawHeaders.entries === "function"
        ? Array.from(rawHeaders.entries())
        : Object.entries(rawHeaders);
    for (const [k, v] of rawEntries) {
      const val = Array.isArray(v) ? v.join(", ") : v;
      pairs.push({ name: String(k ?? ""), value: val ?? null, redacted: false });
    }
  }

  for (const item of pairs) {
    if (entries.length >= maxEntries) {
      truncated = true;
      break;
    }
    const name = normalizeContractHeaderName(item.name);
    if (!isSafeHeader(name)) {
      redactedSet.add(name);
      redacted = true;
      entries.push({
        name,
        value_redacted: null,
        redacted: true,
      });
      continue;
    }
    if (item.value === null || item.value === undefined) {
      entries.push({
        name,
        value_redacted: null,
        redacted: Boolean(item.redacted),
      });
      continue;
    }
    const scrubbed = redactErrorText(String(item.value), { maxBytes: maxValueBytes });
    if (scrubbed.redacted) {
      redactedSet.add(name);
      redacted = true;
    }
    if (scrubbed.truncated) {
      truncated = true;
    }
    entries.push({
      name,
      value_redacted: scrubbed.text,
      redacted: Boolean(item.redacted || scrubbed.redacted),
    });
  }

  return {
    entries,
    redactedHeaderNames: Array.from(redactedSet).sort().slice(0, MAX_HTTP_HEADERS_CAP),
    truncated,
    redacted,
  };
}

/**
 * Sanitizes Phase 3 HTTP redirect hop entries (max 16), stripping userinfo,
 * queries, fragments, and credential path segments from every hop URL.
 */
export function sanitizeHttpRedirectHops(rawHops, options = {}) {
  const maxHops = Math.min(options.maxHops ?? MAX_HTTP_REDIRECT_HOPS_CAP, MAX_HTTP_REDIRECT_HOPS_CAP);
  const hops = [];
  let truncated = false;
  let redacted = false;
  if (!Array.isArray(rawHops)) {
    return { hops, truncated, redacted };
  }

  for (let i = 0; i < rawHops.length; i += 1) {
    if (hops.length >= maxHops) {
      truncated = true;
      break;
    }
    const item = rawHops[i];
    if (!item || typeof item !== "object") {
      continue;
    }
    const hopIndex =
      Number.isInteger(item.hop_index) && item.hop_index >= 0 ? item.hop_index : hops.length;
    const rawMethod = typeof item.method === "string" ? item.method.trim().toUpperCase() : "GET";
    const method = VALID_HTTP_METHODS_REDACT.has(rawMethod) ? rawMethod : "GET";
    const rawUrl = String(item.url_redacted ?? item.url ?? "/");
    const urlRes = redactUrl(rawUrl, { maxFieldBytes: 512 });
    if (urlRes.url !== rawUrl || urlRes.hadUserinfo || urlRes.hadQuery || urlRes.hadFragment) {
      redacted = true;
    }
    const cappedUrl = truncateUtf8Bytes(urlRes.url || REDACTED_MALFORMED_URL, 512);
    if (cappedUrl.truncated || urlRes.truncated) {
      truncated = true;
    }
    const rawProv = String(item.provenance ?? "unknown")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_.-]/g, "_");
    const provenance = truncateUtf8Bytes(rawProv.length > 0 ? rawProv : "unknown", 64).text || "unknown";

    const clean = {
      hop_index: hopIndex,
      method,
      url_redacted: cappedUrl.text.length > 0 ? cappedUrl.text : REDACTED_MALFORMED_URL,
      provenance,
    };

    const rawHost = item.target_host ?? item.targetHost ?? urlRes.targetHost;
    const safeHost = sanitizeHost(rawHost);
    if (safeHost !== null) {
      clean.target_host = safeHost;
    }
    const sc = item.status_code ?? item.statusCode;
    if (Number.isInteger(sc) && sc >= 100 && sc <= 599) {
      clean.status_code = sc;
    } else if (sc === null) {
      clean.status_code = null;
    }
    const dur = item.duration_ns ?? item.durationNs;
    if (typeof dur === "bigint" && dur >= 0n) {
      clean.duration_ns = dur.toString();
    } else if (typeof dur === "number" && Number.isInteger(dur) && dur >= 0 && dur <= Number.MAX_SAFE_INTEGER) {
      clean.duration_ns = String(dur);
    } else if (typeof dur === "string" && /^(0|[1-9][0-9]{0,19})$/.test(dur)) {
      clean.duration_ns = dur;
    }

    hops.push(clean);
  }

  return { hops, truncated, redacted };
}

const MAX_PREVIEW_JSON_DEPTH = 32;

function sanitizeJsonPreviewNode(node, maxBytes, depth, state) {
  if (depth > MAX_PREVIEW_JSON_DEPTH) {
    state.failedClosed = true;
    return null;
  }
  if (node === null || typeof node === "boolean" || typeof node === "number") {
    return node;
  }
  if (typeof node === "string") {
    const trimmed = node.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const nested = sanitizeStructuredPreview(node, { maxBytes, forceJson: true });
      if (nested.omitted) {
        state.redacted = true;
        return REDACTED_MARKER;
      }
      if (nested.redacted) {
        state.redacted = true;
      }
      if (nested.truncated) {
        state.truncated = true;
      }
      return nested.text;
    }
    const clean = redactErrorText(node, { maxBytes });
    if (clean.redacted) {
      state.redacted = true;
    }
    if (clean.truncated) {
      state.truncated = true;
    }
    return clean.text;
  }
  if (Array.isArray(node)) {
    const arr = [];
    for (const elem of node) {
      arr.push(sanitizeJsonPreviewNode(elem, maxBytes, depth + 1, state));
      if (state.failedClosed) {
        return null;
      }
    }
    return arr;
  }
  if (typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (isStrictSensitiveKey(k)) {
        out[k] = REDACTED_MARKER;
        state.redacted = true;
        continue;
      }
      out[k] = sanitizeJsonPreviewNode(v, maxBytes, depth + 1, state);
      if (state.failedClosed) {
        return null;
      }
    }
    return out;
  }
  return REDACTED_MARKER;
}

/**
 * Sanitizes synthetic HTTP body, SSE data, and DB column value previews using
 * structure-aware JSON credential scrubbing. Any value under a sensitive key
 * (including arrays and nested objects) is replaced with `[REDACTED]`.
 * Malformed/truncated JSON or excessively nested JSON fails closed by omitting
 * the preview (`omitted: true, text: null`).
 */
export function sanitizeStructuredPreview(raw, options = {}) {
  const maxBytes = options.maxBytes ?? 4096;
  const forceJson = Boolean(options.forceJson);
  const contentType = typeof options.contentType === "string" ? options.contentType.toLowerCase() : "";
  const s = typeof raw === "string" ? raw : String(raw ?? "");
  const trimmed = s.trimStart();
  const ctIsJson = contentType.includes("json") || contentType.includes("+json");
  const looksLikeJson =
    forceJson || ctIsJson || trimmed.startsWith("{") || trimmed.startsWith("[");

  if (looksLikeJson) {
    let parsed;
    try {
      parsed = JSON.parse(s);
    } catch {
      return { text: null, omitted: true, redacted: true, truncated: false };
    }
    const state = { redacted: false, truncated: false, failedClosed: false };
    const cleaned = sanitizeJsonPreviewNode(parsed, maxBytes, 0, state);
    if (state.failedClosed) {
      return { text: null, omitted: true, redacted: true, truncated: false };
    }
    const serialized = JSON.stringify(cleaned);
    const capped = truncateUtf8Bytes(serialized, maxBytes);
    return {
      text: capped.text,
      omitted: false,
      redacted: state.redacted,
      truncated: state.truncated || capped.truncated,
    };
  }

  // Handle SSE-style `data: {...}` / `data: [...]` lines structurally before text scrubbing.
  if (/(?:^|\n)\s*data\s*:\s*[\[{]/i.test(s)) {
    const lines = s.split("\n");
    let anyRedacted = false;
    let anyTruncated = false;
    const outLines = [];
    for (const line of lines) {
      const m = /^(\s*data\s*:\s*)([\s\S]*)$/i.exec(line);
      if (m && (m[2].trimStart().startsWith("{") || m[2].trimStart().startsWith("["))) {
        const res = sanitizeStructuredPreview(m[2], { maxBytes, forceJson: true });
        if (res.omitted) {
          return { text: null, omitted: true, redacted: true, truncated: false };
        }
        if (res.redacted) {
          anyRedacted = true;
        }
        if (res.truncated) {
          anyTruncated = true;
        }
        outLines.push(`${m[1]}${res.text}`);
      } else {
        const cleanLine = redactErrorText(line, { maxBytes });
        if (cleanLine.redacted) {
          anyRedacted = true;
        }
        if (cleanLine.truncated) {
          anyTruncated = true;
        }
        outLines.push(cleanLine.text);
      }
    }
    const joined = truncateUtf8Bytes(outLines.join("\n"), maxBytes);
    return {
      text: joined.text,
      omitted: false,
      redacted: anyRedacted,
      truncated: anyTruncated || joined.truncated,
    };
  }

  const clean = redactErrorText(s, { maxBytes });
  return {
    text: clean.text,
    omitted: false,
    redacted: clean.redacted,
    truncated: clean.truncated,
  };
}

/**
 * Sanitizes Phase 3 HTTP SSE/streaming event entries (max 32). Previews are
 * stripped by default unless `options.allowPreview === true`, and even then
 * structured JSON credentials, inline credentials, PG DETAIL, URLs, and local
 * paths are scrubbed (failing closed by omitting malformed JSON previews).
 */
export function sanitizeHttpStreamEvents(rawEvents, options = {}) {
  const maxEvents = Math.min(options.maxEvents ?? MAX_HTTP_STREAM_EVENTS_CAP, MAX_HTTP_STREAM_EVENTS_CAP);
  const allowPreview = Boolean(options.allowPreview);
  const events = [];
  let truncated = false;
  let redacted = false;
  if (!Array.isArray(rawEvents)) {
    return { events, truncated, redacted };
  }

  for (const item of rawEvents) {
    if (events.length >= maxEvents) {
      truncated = true;
      break;
    }
    if (!item || typeof item !== "object") {
      continue;
    }
    const index =
      Number.isInteger(item.index) && item.index >= 0 ? item.index : events.length;
    const bytes =
      Number.isInteger(item.bytes) && item.bytes >= 0 && item.bytes <= Number.MAX_SAFE_INTEGER
        ? item.bytes
        : 0;
    const clean = {
      index,
      bytes,
      truncated: Boolean(item.truncated),
    };
    if (typeof item.event_type === "string" && item.event_type.trim().length > 0) {
      const et = redactErrorText(item.event_type.trim(), { maxBytes: 128 });
      if (et.text.length > 0) {
        clean.event_type = et.text;
      }
      if (et.redacted) {
        redacted = true;
      }
    }
    const rawPreview = item.data_preview ?? item.dataPreview;
    if (rawPreview !== undefined && rawPreview !== null) {
      if (allowPreview) {
        const dp = sanitizeStructuredPreview(String(rawPreview), { maxBytes: 1024 });
        if (dp.omitted) {
          redacted = true;
        } else {
          clean.data_preview = dp.text;
          if (dp.redacted) {
            redacted = true;
          }
          if (dp.truncated) {
            clean.truncated = true;
            truncated = true;
          }
        }
      } else {
        redacted = true;
      }
    }
    events.push(clean);
  }

  return { events, truncated, redacted };
}

/**
 * Sanitizes Phase 3 DB row column values (`before_values`/`after_values`).
 * Strictly omits all values unless `options.allowValues === true`, strips any
 * column absent from `approvedColumns`, unconditionally redacts credential
 * columns, and applies structure-aware JSON credential scrubbing to JSON and
 * JSON-shaped column previews.
 */
export function sanitizeDbColumnValues(rawValues, approvedColumns = [], options = {}) {
  const allowValues = Boolean(options.allowValues);
  const maxEntries = Math.min(options.maxEntries ?? MAX_DB_COLUMN_VALUES_CAP, MAX_DB_COLUMN_VALUES_CAP);
  if (!Array.isArray(rawValues) || rawValues.length === 0) {
    return { values: [], truncated: false, redacted: false, omitted: false };
  }
  if (!allowValues) {
    return { values: [], truncated: false, redacted: true, omitted: true };
  }

  const approvedSet = new Set(
    Array.isArray(approvedColumns)
      ? approvedColumns.filter((c) => typeof c === "string" && c.trim().length > 0).map((c) => c.trim())
      : [],
  );
  const values = [];
  let truncated = false;
  let redacted = false;
  let omitted = false;

  for (const item of rawValues) {
    if (values.length >= maxEntries) {
      truncated = true;
      break;
    }
    if (!item || typeof item !== "object" || typeof item.column !== "string") {
      continue;
    }
    const col = item.column.trim();
    if (col.length === 0 || !approvedSet.has(col)) {
      omitted = true;
      redacted = true;
      continue;
    }
    const valueType = VALID_DB_VALUE_TYPES.has(item.value_type) ? item.value_type : "text";
    if (isStrictSensitiveKey(col)) {
      redacted = true;
      values.push({
        column: truncateUtf8Bytes(col, 128).text,
        value_preview: null,
        value_type: valueType,
        redacted: true,
      });
      continue;
    }
    const rawPrev = item.value_preview;
    if (rawPrev === null || rawPrev === undefined) {
      values.push({
        column: truncateUtf8Bytes(col, 128).text,
        value_preview: null,
        value_type: valueType,
        redacted: Boolean(item.redacted),
      });
      continue;
    }
    const prevStr = String(rawPrev);
    if (valueType === "blob_digest" && SHA256_DIGEST_RE_REDACT.test(prevStr)) {
      values.push({
        column: truncateUtf8Bytes(col, 128).text,
        value_preview: prevStr,
        value_type: "blob_digest",
        redacted: Boolean(item.redacted),
      });
      continue;
    }
    const cleanPrev = sanitizeStructuredPreview(prevStr, {
      maxBytes: 512,
      forceJson: valueType === "json",
    });
    if (cleanPrev.omitted) {
      redacted = true;
      values.push({
        column: truncateUtf8Bytes(col, 128).text,
        value_preview: null,
        value_type: valueType,
        redacted: true,
      });
      continue;
    }
    if (cleanPrev.redacted) {
      redacted = true;
    }
    if (cleanPrev.truncated) {
      truncated = true;
    }
    values.push({
      column: truncateUtf8Bytes(col, 128).text,
      value_preview: cleanPrev.text,
      value_type: valueType,
      redacted: Boolean(item.redacted || cleanPrev.redacted),
    });
  }

  return { values, truncated, redacted, omitted };
}
