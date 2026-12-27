import { createHash } from "node:crypto";
import {
  isSensitiveKey,
  isStrictSensitiveKey,
  redactErrorText,
  redactSqlLiteral,
  truncateUtf8Bytes,
} from "../../node/src/redact.mjs";

export const PG_PK_DIGEST_PREFIX = "bdev.pg.pk.v1";
export const PG_ROW_DIGEST_PREFIX = "bdev.pg.row.v1";

const SAFE_PG_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

const SAFE_CONTRACT_DB_META = new Set([
  "primary_key_digest",
  "old_primary_key_digest",
  "target_primary_key_digest",
  "key_pattern",
  "target_key",
  "input_tokens",
  "output_tokens",
  "cached_tokens",
  "total_tokens",
]);

export function assertSafePgIdentifier(ident, label = "identifier") {
  if (typeof ident !== "string" || !SAFE_PG_IDENT_RE.test(ident)) {
    throw new TypeError(`Invalid PostgreSQL ${label}: must match ${SAFE_PG_IDENT_RE}`);
  }
  return ident;
}

export function quoteIdent(ident) {
  assertSafePgIdentifier(ident, "identifier");
  return `"${ident.replace(/"/g, '""')}"`;
}

export function qualifyTableName(schema, table) {
  const s = typeof schema === "string" && schema.trim().length > 0 ? schema.trim() : "public";
  const t = String(table ?? "").trim();
  return s === "public" ? t : `${s}.${t}`;
}

export function isCredentialColumnName(column) {
  if (typeof column !== "string" || column.trim().length === 0) {
    return true;
  }
  const lower = column.trim().toLowerCase();
  if (SAFE_CONTRACT_DB_META.has(lower)) {
    return false;
  }
  return isStrictSensitiveKey(lower) || isSensitiveKey(lower);
}

function lenPrefixed(value) {
  const str = String(value);
  return `${Buffer.byteLength(str, "utf8")}:${str}`;
}

/**
 * Canonical `sha256:<64-hex>` primary-key digest matching both
 * `pkg/dbdiff_pg/pg_tx.blood` and the PostgreSQL 16 PL/pgSQL trigger.
 */
export function computePgPkDigest(table, pkColumns, pkValues) {
  const parts = [PG_PK_DIGEST_PREFIX, lenPrefixed(table)];
  for (let i = 0; i < pkColumns.length; i += 1) {
    const col = String(pkColumns[i]);
    const val = i < pkValues.length ? pkValues[i] : null;
    if (val === null || val === undefined) {
      parts.push(`${lenPrefixed(col)}=N`);
    } else {
      parts.push(`${lenPrefixed(col)}=V${lenPrefixed(String(val))}`);
    }
  }
  const hex = createHash("sha256").update(parts.join("|"), "utf8").digest("hex");
  return `sha256:${hex}`;
}

/**
 * Canonical `sha256:<64-hex>` row snapshot digest matching `pkg/dbdiff_pg`.
 */
export function computePgRowDigest(table, pkDigest, columns) {
  const sorted = [...columns].sort((a, b) =>
    a.column < b.column ? -1 : a.column > b.column ? 1 : 0,
  );
  const parts = [PG_ROW_DIGEST_PREFIX, lenPrefixed(table), lenPrefixed(pkDigest)];
  for (const col of sorted) {
    const vtype = String(col.value_type ?? "text");
    const val = col.value;
    if (val === null || val === undefined) {
      parts.push(`${lenPrefixed(col.column)}:${lenPrefixed(vtype)}=N`);
    } else {
      parts.push(`${lenPrefixed(col.column)}:${lenPrefixed(vtype)}=V${lenPrefixed(String(val))}`);
    }
  }
  const hex = createHash("sha256").update(parts.join("|"), "utf8").digest("hex");
  return `sha256:${hex}`;
}

/**
 * Strips PostgreSQL `DETAIL`, `HINT`, and `WHERE` unconditionally and scrubs
 * any inline `DETAIL:` / `Key (col)=(val)` / credentials from `err.message`.
 */
export function sanitizePgError(err) {
  if (!err || typeof err !== "object") {
    return {
      code: null,
      messageRedacted: redactErrorText(String(err ?? "postgres error"), { maxBytes: 512 }).text,
    };
  }
  const rawCode = typeof err.code === "string" && err.code.trim().length > 0 ? err.code.trim() : null;
  const code = rawCode ? truncateUtf8Bytes(rawCode, 128).text : null;
  // NEVER include err.detail, err.where, or err.hint because PG DETAIL leaks
  // `Key (email)=(...)` and row payloads.
  const rawMessage = typeof err.message === "string" ? err.message : "postgres query failed";
  const scrubbed = redactErrorText(rawMessage, { maxBytes: 512 });
  return {
    code,
    messageRedacted: scrubbed.text,
  };
}

export function isCommitTagConfirmed(result) {
  return String(result?.command ?? "").trim().toUpperCase() === "COMMIT";
}

export function isDeferredConstraintSqlState(code) {
  return typeof code === "string" && /^23[0-9A-Z]{3}$/.test(code);
}

const AMBIGUOUS_PG_CODES = new Set([
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "08P01",
  "57P01",
  "57P02",
  "57P03",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ENETRESET",
]);

export function isAmbiguousCommitError(err) {
  if (!err || typeof err !== "object") {
    return false;
  }
  if (err.bdevAmbiguousCommit === true) {
    return true;
  }
  if (typeof err.code === "string" && AMBIGUOUS_PG_CODES.has(err.code)) {
    return true;
  }
  const msg = String(err.message ?? "").toLowerCase();
  return (
    msg.includes("connection terminated") ||
    msg.includes("connection ended") ||
    msg.includes("socket closed") ||
    msg.includes("read timeout") ||
    msg.includes("query read timeout") ||
    msg.includes("timeout expired") ||
    msg.includes("econnreset") ||
    msg.includes("broken pipe")
  );
}

export function stripLeadingSqlComments(sql) {
  let s = String(sql ?? "");
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) {
      i += 1;
    }
    if (s.startsWith("--", i)) {
      const nl = s.indexOf("\n", i + 2);
      if (nl === -1) {
        return "";
      }
      i = nl + 1;
      continue;
    }
    if (s.startsWith("/*", i)) {
      const end = s.indexOf("*/", i + 2);
      if (end === -1) {
        return "";
      }
      i = end + 2;
      continue;
    }
    break;
  }
  return s.slice(i);
}

function normalizePgSavepointIdentifier(rawToken) {
  const trimmed = String(rawToken ?? "").trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    // Quoted PostgreSQL identifiers preserve exact case (`"A"` != `"a"`).
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  // Unquoted PostgreSQL identifiers fold ASCII uppercase to lowercase.
  return trimmed.toLowerCase();
}

function stripSqlCommentsAndLiteralsForTargetScan(sql) {
  const s = String(sql ?? "");
  const n = s.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = s[i];
    if (ch === "-" && s[i + 1] === "-") {
      i += 2;
      while (i < n && s[i] !== "\n" && s[i] !== "\r") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (s[i] === "/" && s[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (s[i] === "*" && s[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " '' ";
      continue;
    }
    if (ch === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(s.slice(i));
      if (m) {
        const tag = m[0];
        const end = s.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        out += " '' ";
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractAllModifyingTargets(sql) {
  const clean = stripSqlCommentsAndLiteralsForTargetScan(sql);
  const identPat = '(?:"(?:""|[^"])+"|[A-Za-z_][A-Za-z0-9_$]*)';
  const re = new RegExp(
    `\\b(?:insert\\s+into\\s+|update\\s+(?:only\\s+)?|delete\\s+from\\s+(?:only\\s+)?)(${identPat}(?:\\.${identPat})?)`,
    "gi",
  );
  const targets = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(clean)) !== null) {
    const tok = normalizeTableToken(m[1]);
    if (tok && !seen.has(tok.qualified)) {
      seen.add(tok.qualified);
      targets.push(tok);
    }
  }
  return targets;
}

function stripSqlCommentsOnly(sql) {
  const s = String(sql ?? "");
  const n = s.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = s[i];
    if (ch === "-" && s[i + 1] === "-") {
      i += 2;
      while (i < n && s[i] !== "\n" && s[i] !== "\r") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (s[i] === "/" && s[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (s[i] === "*" && s[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      out += ch;
      i += 1;
      while (i < n) {
        out += s[i];
        if (s[i] === "'") {
          if (s[i + 1] === "'") {
            out += s[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < n) {
        out += s[i];
        if (s[i] === '"') {
          if (s[i + 1] === '"') {
            out += s[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(s.slice(i));
      if (m) {
        const tag = m[0];
        const end = s.indexOf(tag, i + tag.length);
        const stop = end === -1 ? n : end + tag.length;
        out += s.slice(i, stop);
        i = stop;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function normalizeSqlIdentSegment(seg) {
  const t = String(seg ?? "").trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/""/g, '"');
  }
  return t.toLowerCase();
}

function normalizeTableToken(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim().replace(/;$/, "").trim();
  if (!trimmed) {
    return null;
  }
  const partRe = /"(?:""|[^"])+"|[A-Za-z_][A-Za-z0-9_$]*/g;
  const rawParts = trimmed.match(partRe) ?? [];
  const parts = rawParts.map(normalizeSqlIdentSegment).filter((p) => p.length > 0);
  if (parts.length === 2 && parts[0] && parts[1]) {
    return {
      schema: parts[0],
      table: parts[1],
      qualified: qualifyTableName(parts[0], parts[1]),
    };
  }
  if (parts.length === 1 && parts[0]) {
    return {
      schema: "public",
      table: parts[0],
      qualified: parts[0],
    };
  }
  return null;
}

function parseTruncateTargets(stripped) {
  const m = /^truncate\s+(?:table\s+)?(?:only\s+)?(.+?)(?:\s+(?:restart\s+identity|continue\s+identity|cascade|restrict)\b|;|$)/i.exec(
    stripped,
  );
  if (!m) {
    return [];
  }
  const targets = [];
  for (const rawPart of m[1].split(",")) {
    const cleaned = rawPart.trim().replace(/^only\s+/i, "");
    const tok = normalizeTableToken(cleaned.split(/\s+/)[0]);
    if (tok) {
      targets.push(tok);
    }
  }
  return targets;
}

/**
 * Classifies a PostgreSQL SQL statement into transaction control, savepoint
 * operations, DML, TRUNCATE, DDL, or read queries.
 */
export function classifySqlStatement(rawSql) {
  const stripped = stripLeadingSqlComments(rawSql).trim();
  const noComments = stripSqlCommentsOnly(rawSql).trim();
  const fingerprint = redactSqlLiteral(rawSql, { engine: "postgres" }).text;
  const lower = stripped.toLowerCase();

  if (
    /^begin\b/i.test(noComments) ||
    /^start\s+transaction\b/i.test(noComments)
  ) {
    return {
      operation: "tx_control",
      txAction: "begin",
      txChain: false,
      isDml: false,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: null,
      tableRef: null,
      tables: [],
      savepointName: null,
      fingerprint,
    };
  }

  const commitMatch =
    /^(?:commit|end)(?:\s+(?:work|transaction))?(?:\s+and\s+(?:(no)\s+)?(chain))?\s*;?$/i.exec(
      noComments,
    );
  if (commitMatch) {
    const txChain = Boolean(commitMatch[2] && !commitMatch[1]);
    return {
      operation: "tx_control",
      txAction: "commit",
      txChain,
      isDml: false,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: null,
      tableRef: null,
      tables: [],
      savepointName: null,
      fingerprint,
    };
  }

  const rbToMatch =
    /^rollback(?:\s+(?:work|transaction))?\s+to(?:\s+savepoint)?\s+("(?:""|[^"])+"|[A-Za-z_][A-Za-z0-9_$]*)\s*;?$/i.exec(
      noComments,
    );
  if (rbToMatch) {
    const spName = normalizePgSavepointIdentifier(rbToMatch[1]);
    return {
      operation: "tx_control",
      txAction: "rollback_to",
      txChain: false,
      isDml: false,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: null,
      tableRef: null,
      tables: [],
      savepointName: spName,
      fingerprint,
    };
  }

  const rollbackMatch =
    /^(?:rollback|abort)(?:\s+(?:work|transaction))?(?:\s+and\s+(?:(no)\s+)?(chain))?\s*;?$/i.exec(
      noComments,
    );
  if (rollbackMatch) {
    const txChain = Boolean(rollbackMatch[2] && !rollbackMatch[1]);
    return {
      operation: "tx_control",
      txAction: "rollback",
      txChain,
      isDml: false,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: null,
      tableRef: null,
      tables: [],
      savepointName: null,
      fingerprint,
    };
  }

  const spMatch = /^savepoint\s+("(?:""|[^"])+"|[A-Za-z_][A-Za-z0-9_$]*)\s*;?$/i.exec(noComments);
  if (spMatch) {
    const spName = normalizePgSavepointIdentifier(spMatch[1]);
    return {
      operation: "tx_control",
      txAction: "savepoint",
      txChain: false,
      isDml: false,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: null,
      tableRef: null,
      tables: [],
      savepointName: spName,
      fingerprint,
    };
  }

  const relMatch =
    /^release(?:\s+savepoint)?\s+("(?:""|[^"])+"|[A-Za-z_][A-Za-z0-9_$]*)\s*;?$/i.exec(noComments);
  if (relMatch) {
    const spName = normalizePgSavepointIdentifier(relMatch[1]);
    return {
      operation: "tx_control",
      txAction: "release",
      txChain: false,
      isDml: false,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: null,
      tableRef: null,
      tables: [],
      savepointName: spName,
      fingerprint,
    };
  }

  if (/^truncate\b/i.test(stripped)) {
    const targets = parseTruncateTargets(stripped);
    const first = targets[0] ?? null;
    return {
      operation: "ddl",
      txAction: null,
      txChain: false,
      isDml: false,
      isTruncate: true,
      isDdl: true,
      nonTransactional: false,
      table: first ? first.qualified : null,
      tableRef: first,
      tables: targets,
      savepointName: null,
      fingerprint,
    };
  }

  const insMatch = /^insert\s+into\s+((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)/i.exec(
    stripped,
  );
  if (insMatch) {
    const ref = normalizeTableToken(insMatch[1]);
    return {
      operation: "insert",
      txAction: null,
      txChain: false,
      isDml: true,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: ref ? ref.qualified : null,
      tableRef: ref,
      tables: ref ? [ref] : [],
      savepointName: null,
      fingerprint,
    };
  }

  const updMatch = /^update\s+(?:only\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)/i.exec(
    stripped,
  );
  if (updMatch) {
    const ref = normalizeTableToken(updMatch[1]);
    return {
      operation: "update",
      txAction: null,
      txChain: false,
      isDml: true,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: ref ? ref.qualified : null,
      tableRef: ref,
      tables: ref ? [ref] : [],
      savepointName: null,
      fingerprint,
    };
  }

  const delMatch = /^delete\s+from\s+(?:only\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)/i.exec(
    stripped,
  );
  if (delMatch) {
    const ref = normalizeTableToken(delMatch[1]);
    return {
      operation: "delete",
      txAction: null,
      txChain: false,
      isDml: true,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: ref ? ref.qualified : null,
      tableRef: ref,
      tables: ref ? [ref] : [],
      savepointName: null,
      fingerprint,
    };
  }

  if (
    /^vacuum\b/i.test(stripped) ||
    /^create\s+(?:unique\s+)?index\s+concurrently\b/i.test(stripped) ||
    /^drop\s+index\s+concurrently\b/i.test(stripped) ||
    /^(?:create|drop)\s+database\b/i.test(stripped)
  ) {
    return {
      operation: "ddl",
      txAction: null,
      txChain: false,
      isDml: false,
      isTruncate: false,
      isDdl: true,
      nonTransactional: true,
      table: null,
      tableRef: null,
      tables: [],
      savepointName: null,
      fingerprint,
    };
  }

  const ddlMatch =
    /^(?:alter|create(?:\s+(?:temp|temporary|unlogged))?|drop)\s+table\s+(?:if\s+(?:not\s+)?exists\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)/i.exec(
      stripped,
    );
  if (ddlMatch || /^(?:create|alter|drop)\b/i.test(stripped)) {
    const ref = ddlMatch ? normalizeTableToken(ddlMatch[1]) : null;
    return {
      operation: "ddl",
      txAction: null,
      txChain: false,
      isDml: false,
      isTruncate: false,
      isDdl: true,
      nonTransactional: false,
      table: ref ? ref.qualified : null,
      tableRef: ref,
      tables: ref ? [ref] : [],
      savepointName: null,
      fingerprint,
    };
  }

  if (lower.startsWith("with")) {
    const cleanCte = stripSqlCommentsAndLiteralsForTargetScan(stripped);
    const hasModifyingCte = /\b(?:insert\s+into|update\s+|delete\s+from|merge\s+into)\b/i.test(
      cleanCte,
    );
    const targets = hasModifyingCte ? extractAllModifyingTargets(stripped) : [];
    const first = targets[0] ?? null;
    const hasUnresolvedTarget =
      hasModifyingCte && (targets.length === 0 || /\bmerge\s+into\b/i.test(cleanCte));
    return {
      operation: hasModifyingCte ? "update" : "select",
      txAction: null,
      txChain: false,
      isDml: hasModifyingCte,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      unresolvedTargets: hasUnresolvedTarget,
      table: first ? first.qualified : null,
      tableRef: first,
      tables: targets,
      savepointName: null,
      fingerprint,
    };
  }

  if (lower.startsWith("select") || lower.startsWith("show") || lower.startsWith("explain")) {
    return {
      operation: "select",
      txAction: null,
      txChain: false,
      isDml: false,
      isTruncate: false,
      isDdl: false,
      nonTransactional: false,
      table: null,
      tableRef: null,
      tables: [],
      savepointName: null,
      fingerprint,
    };
  }

  return {
    operation: "other",
    txAction: null,
    txChain: false,
    isDml: false,
    isTruncate: false,
    isDdl: false,
    nonTransactional: false,
    table: null,
    tableRef: null,
    tables: [],
    savepointName: null,
    fingerprint,
  };
}
