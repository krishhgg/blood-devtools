import {
  SQLITE_CHANGESET_FORMAT,
  computePrimaryKeyDigest,
  computeRowContentDigest,
  decodeSqliteChangeset,
  sqliteValueFromJs,
  sqliteValueFromTriggerTuple,
} from "./sqlite_changeset.mjs";
import { generateOpaqueId, isValidOpaqueId } from "./context.mjs";
import {
  REDACTED_MARKER,
  allowsCategoryForProject,
  isStrictSensitiveKey,
  redactErrorText,
  sanitizeDbColumnValues,
  sanitizeStructuredPreview,
  truncateUtf8Bytes,
} from "./redact.mjs";
import { nowMonoNs, nowUnixNs } from "./transport.mjs";

export const SQLITE_INSPECTOR_MODES = Object.freeze([
  "sqlite_changeset",
  "temp_trigger",
  "dual",
  "snapshot_diff",
]);

const VALID_MODES = new Set(SQLITE_INSPECTOR_MODES);
const VALID_BEGIN_MODES = new Set(["DEFERRED", "IMMEDIATE", "EXCLUSIVE"]);
const MAX_DB_TABLE_COVERAGE = 64;
const MAX_DB_SAVEPOINTS = 64;
const MAX_DISAGREEMENT_SUMMARY_BYTES = 512;
const DEFAULT_MAX_SNAPSHOT_ROWS = 100_000;
const SNAPSHOT_DIGEST = /^sha256:[0-9a-f]{64}$/;

const TEMP_JOURNAL_TABLE = "_bdev_sqlite_tx_journal";
const TEMP_TRIGGER_PREFIX = "_bdev_sqtr_";
const TEMP_UDF_PK_DIGEST = "_bdev_sqlite_pk_digest";
const TEMP_UDF_SANITIZE_VAL = "_bdev_sanitize_journal_val";
const HIDDEN_ROWID_ALIASES = Object.freeze(["rowid", "_rowid_", "oid"]);

export const SQLITE_SNAPSHOT_TABLE_STATES = Object.freeze([
  "observed",
  "verified_absent",
  "unsupported",
  "incomplete",
  "omitted",
]);

const CONNECTION_PRAGMA_HOOKS = new WeakMap();

function sqlTouchesRecursiveTriggersPragma(sql) {
  if (typeof sql !== "string" || sql.length === 0) {
    return false;
  }
  const noComments = stripSqlCommentsOnly(sql);
  // Match any PRAGMA write form targeting recursive_triggers (including schema-qualified
  // or quoted identifiers and multi-statement SQL strings).
  return /\bPRAGMA\b[^;]*?["`[\s.]*recursive_triggers["`\]\s]*(?:=|\()/i.test(noComments);
}

function readPragmaScalarRaw(rawPrepare, pragmaSql, fallback = 0) {
  const row = rawPrepare(pragmaSql).get();
  if (!row || typeof row !== "object") {
    return fallback;
  }
  const vals = Object.values(row);
  return vals.length > 0 ? vals[0] : fallback;
}

function ensureConnectionPragmaHook(db) {
  const existing = CONNECTION_PRAGMA_HOOKS.get(db);
  if (existing) {
    return existing;
  }
  const rawExec = db.exec.bind(db);
  const rawPrepare = db.prepare.bind(db);
  const observers = new Set();

  const notifyBefore = (sql) => {
    if (observers.size === 0 || !sqlTouchesRecursiveTriggersPragma(sql)) {
      return false;
    }
    for (const obs of observers) {
      obs.onRecursiveTriggersMutated();
    }
    return true;
  };

  const notifyAfter = (touched) => {
    if (!touched || observers.size === 0) {
      return;
    }
    const nowOn = Number(readPragmaScalarRaw(rawPrepare, "PRAGMA recursive_triggers", 0)) !== 0;
    if (!nowOn) {
      for (const obs of observers) {
        obs.onRecursiveTriggersObservedOff();
      }
    }
  };

  db.exec = function wrappedSqliteExec(sql) {
    const touched = notifyBefore(sql);
    try {
      return rawExec(sql);
    } finally {
      notifyAfter(touched);
    }
  };

  db.prepare = function wrappedSqlitePrepare(sql) {
    const stmt = rawPrepare(sql);
    if (!sqlTouchesRecursiveTriggersPragma(sql)) {
      return stmt;
    }
    for (const methodName of ["run", "get", "all", "iterate"]) {
      if (typeof stmt[methodName] !== "function") {
        continue;
      }
      const origMethod = stmt[methodName].bind(stmt);
      stmt[methodName] = function wrappedPragmaStmtMethod(...args) {
        const touched = notifyBefore(sql);
        try {
          return origMethod(...args);
        } finally {
          notifyAfter(touched);
        }
      };
    }
    return stmt;
  };

  const hook = { rawExec, rawPrepare, observers };
  CONNECTION_PRAGMA_HOOKS.set(db, hook);
  return hook;
}

function quoteSqlIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

function sanitizeTriggerIdentSuffix(tableName, index) {
  const safe = String(tableName)
    .replace(/[^A-Za-z0-9_]/g, "_")
    .slice(0, 48);
  return `${TEMP_TRIGGER_PREFIX}${index}_${safe}`;
}

function stripSqlCommentsAndStrings(sql) {
  const text = String(sql ?? "");
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < text.length && text[i] !== "\n") {
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === quote) {
          if (text[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "[") {
      i += 1;
      while (i < text.length && text[i] !== "]") {
        i += 1;
      }
      i += 1;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function isCredentialColumnName(col) {
  const lower = String(col ?? "").toLowerCase();
  if (
    lower === "primary_key_digest" ||
    lower === "old_primary_key_digest" ||
    lower === "target_primary_key_digest" ||
    lower === "key_pattern" ||
    lower === "target_key" ||
    lower === "input_tokens" ||
    lower === "output_tokens" ||
    lower === "cached_tokens" ||
    lower === "total_tokens"
  ) {
    return false;
  }
  return isStrictSensitiveKey(col);
}

function createConnectionMutex() {
  let tail = Promise.resolve();
  return function runExclusive(fn) {
    const prev = tail;
    let release;
    tail = new Promise((resolve) => {
      release = resolve;
    });
    return prev.then(
      async () => {
        try {
          return await fn();
        } finally {
          release();
        }
      },
      async () => {
        try {
          return await fn();
        } finally {
          release();
        }
      },
    );
  };
}

function readPragmaScalar(db, pragmaSql, fallback = 0) {
  const row = db.prepare(pragmaSql).get();
  if (!row || typeof row !== "object") {
    return fallback;
  }
  const vals = Object.values(row);
  return vals.length > 0 ? vals[0] : fallback;
}

function classifySingleTableCoverage(tbl, mode, recursiveTriggersEnabled) {
  if (tbl.isVirtual) {
    return {
      table: tbl.table,
      capture_mode: "unsupported",
      completeness: "unsupported",
      reason: "virtual table is not supported by sqlite3session or TEMP triggers",
    };
  }
  if (mode === "sqlite_changeset") {
    if (!tbl.hasExplicitPk) {
      return {
        table: tbl.table,
        capture_mode: "unsupported",
        completeness: "unsupported",
        reason: "rowid-only table lacks explicit PRIMARY KEY; sqlite3session silently skips it",
      };
    }
    if (tbl.hasNullablePk && !tbl.withoutRowid) {
      return {
        table: tbl.table,
        capture_mode: "sqlite_changeset",
        completeness: "partial",
        reason: `nullable PRIMARY KEY column(s) (${tbl.nullablePkColumns.join(", ")}); sqlite3session skips rows where any PK column is NULL`,
      };
    }
    return {
      table: tbl.table,
      capture_mode: "sqlite_changeset",
      completeness: "complete",
    };
  }
  if (mode === "temp_trigger") {
    if (!tbl.hasExplicitPk && tbl.hiddenRowidAlias === null) {
      return {
        table: tbl.table,
        capture_mode: "unsupported",
        completeness: "unsupported",
        reason:
          "rowid-only table lacks explicit PRIMARY KEY and shadows all hidden rowid aliases (rowid, _rowid_, oid)",
      };
    }
    if (!recursiveTriggersEnabled) {
      return {
        table: tbl.table,
        capture_mode: "temp_trigger",
        completeness: "partial",
        reason:
          "PRAGMA recursive_triggers=0: TEMP triggers miss INSERT OR REPLACE deletes and recursive trigger cascades",
      };
    }
    return {
      table: tbl.table,
      capture_mode: "temp_trigger",
      completeness: "complete",
    };
  }
  if (mode === "dual") {
    if (!tbl.hasExplicitPk) {
      if (tbl.hiddenRowidAlias === null) {
        return {
          table: tbl.table,
          capture_mode: "unsupported",
          completeness: "unsupported",
          reason:
            "rowid-only table lacks explicit PRIMARY KEY and shadows all hidden rowid aliases (rowid, _rowid_, oid)",
        };
      }
      return {
        table: tbl.table,
        capture_mode: "temp_trigger",
        completeness: "partial",
        reason: recursiveTriggersEnabled
          ? "rowid-only table lacks explicit PRIMARY KEY (skipped by sqlite3session); observed only via TEMP triggers"
          : "rowid-only table lacks explicit PRIMARY KEY (skipped by sqlite3session); TEMP triggers are partial under recursive_triggers=0",
      };
    }
    if (tbl.hasNullablePk && !tbl.withoutRowid) {
      return {
        table: tbl.table,
        capture_mode: "sqlite_changeset",
        completeness: "partial",
        reason: recursiveTriggersEnabled
          ? "nullable PRIMARY KEY column(s): sqlite3session skips NULL-PK rows; dual TEMP trigger cross-check active"
          : "nullable PRIMARY KEY column(s) and recursive_triggers=0: session skips NULL-PK rows and TEMP triggers miss INSERT OR REPLACE deletes",
      };
    }
    if (!recursiveTriggersEnabled) {
      return {
        table: tbl.table,
        capture_mode: "sqlite_changeset",
        completeness: "partial",
        reason:
          "dual-source active with PRAGMA recursive_triggers=0: TEMP trigger journal is partial and may disagree with sqlite_changeset",
      };
    }
    return {
      table: tbl.table,
      capture_mode: "sqlite_changeset",
      completeness: "complete",
    };
  }
  // snapshot_diff
  if (!tbl.hasExplicitPk && tbl.hiddenRowidAlias === null) {
    return {
      table: tbl.table,
      capture_mode: "unsupported",
      completeness: "unsupported",
      reason:
        "rowid-only table lacks explicit PRIMARY KEY and shadows all hidden rowid aliases (rowid, _rowid_, oid)",
    };
  }
  return {
    table: tbl.table,
    capture_mode: "snapshot_diff",
    completeness: "partial",
    reason: !tbl.hasExplicitPk
      ? "noncausal snapshot_diff fallback on rowid-only table lacking explicit PRIMARY KEY"
      : "noncausal snapshot_diff fallback: cannot assert causal writer identity under concurrent writers",
  };
}

/**
 * Inspects `main` schema metadata (`PRAGMA main.schema_version`,
 * `PRAGMA recursive_triggers`, `sqlite_master`, `PRAGMA table_xinfo`) and
 * builds a bounded per-table coverage map explicitly identifying rowid-only
 * tables lacking an explicit `PRIMARY KEY`, nullable PKs, and `WITHOUT ROWID` tables.
 */
export function inspectSqliteSchema(db, options = {}) {
  const mode = VALID_MODES.has(options.mode) ? options.mode : "sqlite_changeset";
  const schemaVersion = Number(readPragmaScalar(db, "PRAGMA main.schema_version", 0));
  const recursiveTriggersEnabled =
    Number(readPragmaScalar(db, "PRAGMA recursive_triggers", 0)) !== 0;

  // Match only the literal reserved `sqlite_` prefix (case-insensitive), NOT
  // SQL LIKE's `_` single-character wildcard (which would exclude e.g. `sqliteData`).
  const masterRows = db
    .prepare(
      "SELECT name, sql FROM main.sqlite_master WHERE type = 'table' AND substr(lower(name), 1, 7) != 'sqlite_' ORDER BY name ASC",
    )
    .all();

  const tables = new Map();
  const tableList = [];
  const tableCoverage = [];
  const sessionSkippedNoPkTables = [];
  const nullablePkTables = [];
  const virtualTables = [];
  let truncatedTableCoverage = false;
  let hasUnsupportedTablesOverall = false;
  let hasPartialTablesOverall = false;
  let uncoveredTableCount = 0;

  for (const row of masterRows) {
    const tableName = String(row.name);
    const rawSql = typeof row.sql === "string" ? row.sql : "";
    const cleanSql = stripSqlCommentsAndStrings(rawSql);
    const isVirtual = /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(cleanSql);
    const withoutRowid = !isVirtual && /\bWITHOUT\s+ROWID\b/i.test(cleanSql);

    const xinfo = isVirtual
      ? []
      : db.prepare(`PRAGMA main.table_xinfo(${quoteSqlIdent(tableName)})`).all();

    const allColumnNamesLower = new Set(xinfo.map((col) => String(col.name ?? "").toLowerCase()));
    const hiddenRowidAlias =
      !isVirtual && !withoutRowid
        ? (HIDDEN_ROWID_ALIASES.find((alias) => !allColumnNamesLower.has(alias)) ?? null)
        : null;

    // sqlite3session indexes only non-hidden stored columns (hidden === 0).
    const storedCols = xinfo
      .filter((col) => Number(col.hidden ?? 0) === 0)
      .map((col) => ({
        cid: Number(col.cid),
        name: String(col.name),
        type: String(col.type ?? ""),
        notnull: Number(col.notnull ?? 0) !== 0,
        pk: Number(col.pk ?? 0),
      }));

    const pkColObjs = storedCols
      .filter((col) => col.pk > 0)
      .sort((a, b) => a.pk - b.pk || a.cid - b.cid);
    const hasExplicitPk = pkColObjs.length > 0;
    const isIntegerPkRowidAlias =
      !withoutRowid &&
      pkColObjs.length === 1 &&
      pkColObjs[0].type.trim().toUpperCase() === "INTEGER" &&
      !/\bPRIMARY\s+KEY\s+DESC\b/i.test(cleanSql);

    const nullablePkColumns =
      hasExplicitPk && !withoutRowid && !isIntegerPkRowidAlias
        ? pkColObjs.filter((c) => !c.notnull).map((c) => c.name)
        : [];
    const hasNullablePk = nullablePkColumns.length > 0;

    const meta = {
      table: tableName,
      columns: storedCols.map((c) => c.name),
      columnDefs: storedCols,
      pkColumns: pkColObjs.map((c) => c.name),
      hasExplicitPk,
      hasNullablePk,
      nullablePkColumns,
      hiddenRowidAlias,
      withoutRowid,
      isVirtual,
    };
    tables.set(tableName, meta);
    tableList.push(meta);

    if (isVirtual) {
      virtualTables.push(tableName);
    } else if (!hasExplicitPk) {
      sessionSkippedNoPkTables.push(tableName);
    } else if (hasNullablePk) {
      nullablePkTables.push(tableName);
    }

    // Always evaluate coverage severity across ALL tables BEFORE enforcing the
    // 64-entry presentation cap so coverage gaps past index 64 are never lost.
    const covEntry = classifySingleTableCoverage(meta, mode, recursiveTriggersEnabled);
    if (covEntry.completeness === "unsupported") {
      hasUnsupportedTablesOverall = true;
      uncoveredTableCount += 1;
    } else if (covEntry.completeness === "partial") {
      hasPartialTablesOverall = true;
      uncoveredTableCount += 1;
    }

    if (tableCoverage.length >= MAX_DB_TABLE_COVERAGE) {
      truncatedTableCoverage = true;
    } else {
      tableCoverage.push(covEntry);
    }
  }

  return {
    schemaVersion,
    recursiveTriggersEnabled,
    tables,
    tableList,
    tableCoverage,
    truncatedTableCoverage,
    hasUnsupportedTablesOverall,
    hasPartialTablesOverall,
    uncoveredTableCount,
    totalTableCount: tableList.length,
    sessionSkippedNoPkTables,
    nullablePkTables,
    virtualTables,
  };
}

function inferSqlOperation(sql) {
  const cleaned = stripSqlCommentsAndStrings(sql).trim().toUpperCase();
  if (/^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/.test(cleaned)) {
    return "tx_control";
  }
  if (/^(SELECT|WITH|EXPLAIN|PRAGMA)\b/.test(cleaned)) {
    return "select";
  }
  if (/^(INSERT|REPLACE)\b/.test(cleaned)) {
    return "insert";
  }
  if (/^UPDATE\b/.test(cleaned)) {
    return "update";
  }
  if (/^DELETE\b/.test(cleaned)) {
    return "delete";
  }
  if (/^(CREATE|ALTER|DROP|VACUUM|REINDEX|ATTACH|DETACH)\b/.test(cleaned)) {
    return "ddl";
  }
  return "other";
}

function stripSqlCommentsOnly(sql) {
  const text = String(sql ?? "");
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < text.length && text[i] !== "\n") {
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function unquoteSqlIdent(raw) {
  const s = String(raw ?? "").trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1).replace(/""/g, '"');
  }
  if (s.startsWith("`") && s.endsWith("`") && s.length >= 2) {
    return s.slice(1, -1).replace(/``/g, "`");
  }
  if (s.startsWith("[") && s.endsWith("]") && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

function parseSavepointDirective(sql) {
  const cleaned = stripSqlCommentsOnly(sql).trim();
  const identPat = `("(?:[^"]|"")+"|\`(?:[^\`]|\`\`)+\`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_]*)`;
  let match = new RegExp(`^SAVEPOINT\\s+${identPat}\\s*;?$`, "i").exec(cleaned);
  if (match) {
    return { action: "savepoint", name: unquoteSqlIdent(match[1]) };
  }
  match = new RegExp(`^RELEASE\\s+SAVEPOINT\\s+${identPat}\\s*;?$`, "i").exec(cleaned);
  if (match) {
    return { action: "release", name: unquoteSqlIdent(match[1]) };
  }
  match = new RegExp(`^RELEASE\\s+${identPat}\\s*;?$`, "i").exec(cleaned);
  if (match) {
    return { action: "release", name: unquoteSqlIdent(match[1]) };
  }
  match = new RegExp(
    `^ROLLBACK\\s+(?:TRANSACTION\\s+)?TO\\s+SAVEPOINT\\s+${identPat}\\s*;?$`,
    "i",
  ).exec(cleaned);
  if (match) {
    return { action: "rollback_to", name: unquoteSqlIdent(match[1]) };
  }
  match = new RegExp(`^ROLLBACK\\s+(?:TRANSACTION\\s+)?TO\\s+${identPat}\\s*;?$`, "i").exec(cleaned);
  if (match) {
    return { action: "rollback_to", name: unquoteSqlIdent(match[1]) };
  }
  return null;
}

function isKnownRollbackOrConstraintError(err) {
  if (!err || typeof err !== "object") {
    return false;
  }
  if (err.ambiguousCommit === true) {
    return false;
  }
  const primary = typeof err.errcode === "number" ? err.errcode & 0xff : null;
  if (primary === 19 || primary === 4 || primary === 8 || primary === 13 || primary === 20) {
    return true;
  }
  const msg = String(err.message ?? "");
  return /constraint failed|foreign key|unique constraint|check constraint|not null constraint/i.test(
    msg,
  );
}

function isDeferredConstraintError(err) {
  if (!err || typeof err !== "object") {
    return false;
  }
  const primary = typeof err.errcode === "number" ? err.errcode & 0xff : null;
  if (primary === 19) {
    return true;
  }
  return /constraint failed|foreign key/i.test(String(err.message ?? ""));
}

function resolveApprovedColumnsForTable(approvedOption, tableName) {
  if (!approvedOption) {
    return [];
  }
  let rawList = [];
  if (Array.isArray(approvedOption)) {
    rawList = approvedOption;
  } else if (approvedOption instanceof Map) {
    rawList = approvedOption.get(tableName) ?? [];
  } else if (typeof approvedOption === "object") {
    rawList = approvedOption[tableName] ?? approvedOption["*"] ?? [];
  }
  if (!Array.isArray(rawList)) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const col of rawList) {
    if (typeof col !== "string") {
      continue;
    }
    const trimmed = col.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function toDbColumnValueEntry(columnName, decodedVal) {
  if (!decodedVal || decodedVal.type === "undefined") {
    return null;
  }
  if (isCredentialColumnName(columnName)) {
    const vt =
      decodedVal.type === "null"
        ? "null"
        : decodedVal.type === "integer"
          ? "int"
          : decodedVal.type === "float"
            ? "float"
            : decodedVal.type === "blob"
              ? "blob_digest"
              : "text";
    return {
      column: columnName,
      value_preview: null,
      value_type: vt,
      redacted: true,
    };
  }
  switch (decodedVal.type) {
    case "null":
      return {
        column: columnName,
        value_preview: null,
        value_type: "null",
        redacted: false,
      };
    case "integer":
      return {
        column: columnName,
        value_preview: decodedVal.text,
        value_type: "int",
        redacted: false,
      };
    case "float":
      return {
        column: columnName,
        value_preview: String(decodedVal.value),
        value_type: "float",
        redacted: false,
      };
    case "blob":
      return {
        column: columnName,
        value_preview: decodedVal.digest,
        value_type: "blob_digest",
        redacted: false,
      };
    case "redacted":
      return {
        column: columnName,
        value_preview: null,
        value_type: "text",
        redacted: true,
      };
    case "text":
      return {
        column: columnName,
        value_preview: decodedVal.value,
        value_type: "text",
        redacted: Boolean(decodedVal.redacted),
      };
    default:
      return null;
  }
}

function buildSanitizedRowValues({
  columnNames,
  rawValues,
  approvedColumns,
  allowRowValues,
}) {
  if (!allowRowValues || !Array.isArray(rawValues) || approvedColumns.length === 0) {
    return [];
  }
  const approvedSet = new Set(approvedColumns);
  const candidates = [];
  for (let i = 0; i < rawValues.length; i += 1) {
    const colName = columnNames?.[i] ?? `col_${i}`;
    if (!approvedSet.has(colName)) {
      continue;
    }
    const entry = toDbColumnValueEntry(colName, rawValues[i]);
    if (entry !== null) {
      candidates.push(entry);
    }
  }
  if (candidates.length === 0) {
    return [];
  }
  return sanitizeDbColumnValues(candidates, approvedColumns, { allowValues: true }).values;
}

function registerTempTriggerUdfs(db) {
  // Deterministic in-memory PK digester: hashes PK values BEFORE anything is
  // written into temp._bdev_sqlite_tx_journal so plaintext credential PKs
  // (e.g. sessions(api_key TEXT PRIMARY KEY)) and raw BLOBs NEVER enter the
  // TEMP journal, and IEEE-754 REAL / BigInt64 values match binary changesets
  // bit-for-bit.
  db.function(
    TEMP_UDF_PK_DIGEST,
    { deterministic: true, useBigIntArguments: true, varargs: true },
    (tableName, ...rawPkValues) => {
      const typed = rawPkValues.map(sqliteValueFromJs);
      return computePrimaryKeyDigest(String(tableName), typed);
    },
  );

  // Pre-journal sanitizer UDF used ONLY for explicitly approved non-credential
  // columns under project-scoped synthetic opt-in. Scrubs structured JSON
  // credentials (failing closed to "[REDACTED]" on malformed, deeply nested,
  // or truncated JSON), scrubs inline secrets/URLs/credentials on scalar text,
  // encodes IEEE-754 REAL bits losslessly (`real_bits`), and hashes BLOBs
  // in-memory (`blob_digest`) BEFORE anything is written into TEMP storage.
  db.function(
    TEMP_UDF_SANITIZE_VAL,
    { deterministic: true, useBigIntArguments: true },
    (rawVal) => {
      const typed = sqliteValueFromJs(rawVal);
      if (typed.type === "null") {
        return JSON.stringify(["null", null]);
      }
      if (typed.type === "integer") {
        return JSON.stringify(["integer", typed.text]);
      }
      if (typed.type === "float") {
        return JSON.stringify(["real_bits", typed.bitsHex, String(typed.value)]);
      }
      if (typed.type === "blob") {
        return JSON.stringify(["blob_digest", typed.digest, typed.byteLength]);
      }
      const rawText = String(typed.value ?? "");
      const trimmed = rawText.trimStart();
      const looksLikeJson = trimmed.startsWith("{") || trimmed.startsWith("[");
      const clean = sanitizeStructuredPreview(rawText, { maxBytes: 512 });
      if (clean.omitted || clean.text === null || (looksLikeJson && clean.truncated)) {
        return JSON.stringify(["redacted", REDACTED_MARKER]);
      }
      return JSON.stringify(["text", clean.text, Boolean(clean.redacted)]);
    },
  );
}

function ensureTempTriggerJournal(db) {
  registerTempTriggerUdfs(db);
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS ${TEMP_JOURNAL_TABLE} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      tbl TEXT NOT NULL,
      op TEXT NOT NULL,
      old_pk_digest TEXT,
      new_pk_digest TEXT,
      changed_cols_json TEXT,
      old_approved_json TEXT,
      new_approved_json TEXT
    )
  `);
}

function dropManagedTempTriggers(db) {
  const existing = db
    .prepare(
      `SELECT name FROM sqlite_temp_master WHERE type = 'trigger' AND substr(name, 1, ${TEMP_TRIGGER_PREFIX.length}) = '${TEMP_TRIGGER_PREFIX}'`,
    )
    .all();
  for (const row of existing) {
    db.exec(`DROP TRIGGER IF EXISTS temp.${quoteSqlIdent(row.name)}`);
  }
}

function installManagedTempTriggers(db, schema, { allowRowValues, approvedColumnsOption }) {
  ensureTempTriggerJournal(db);
  dropManagedTempTriggers(db);

  let idx = 0;
  for (const tbl of schema.tableList) {
    if (tbl.isVirtual) {
      continue;
    }
    if (!tbl.hasExplicitPk && tbl.hiddenRowidAlias === null) {
      // Cannot access any unshadowed hidden rowid alias; leave unsupported.
      continue;
    }
    idx += 1;
    const prefix = sanitizeTriggerIdentSuffix(tbl.table, idx);
    const tblQuoted = `main.${quoteSqlIdent(tbl.table)}`;
    const tblSqlLit = `'${tbl.table.replace(/'/g, "''")}'`;

    const pkColRefs = tbl.hasExplicitPk
      ? tbl.pkColumns.map((c) => quoteSqlIdent(c))
      : [tbl.hiddenRowidAlias];

    const oldPkDigestExpr = `${TEMP_UDF_PK_DIGEST}(${tblSqlLit}, ${pkColRefs.map((c) => `OLD.${c}`).join(", ")})`;
    const newPkDigestExpr = `${TEMP_UDF_PK_DIGEST}(${tblSqlLit}, ${pkColRefs.map((c) => `NEW.${c}`).join(", ")})`;

    // Never store unapproved or credential column values in the TEMP journal table.
    const approvedCols = allowRowValues
      ? resolveApprovedColumnsForTable(approvedColumnsOption, tbl.table).filter(
          (c) => tbl.columns.includes(c) && !isCredentialColumnName(c),
        )
      : [];

    const makeApprovedRowExpr = (rowRef) => {
      if (approvedCols.length === 0) {
        return "NULL";
      }
      const pairs = approvedCols.map(
        (c) =>
          `json_array('${c.replace(/'/g, "''")}', json(${TEMP_UDF_SANITIZE_VAL}(${rowRef}.${quoteSqlIdent(c)})))`,
      );
      return `json_array(${pairs.join(", ")})`;
    };

    const oldApprovedExpr = makeApprovedRowExpr("OLD");
    const newApprovedExpr = makeApprovedRowExpr("NEW");

    const allColsJsonLiteral = `'${JSON.stringify(tbl.columns).replace(/'/g, "''")}'`;
    const changedColsUpdateExpr =
      tbl.columns.length === 0
        ? "'[]'"
        : `json_array(${tbl.columns
            .map((c) => {
              const qi = quoteSqlIdent(c);
              const lit = `'${c.replace(/'/g, "''")}'`;
              return `CASE WHEN OLD.${qi} IS NOT NEW.${qi} THEN ${lit} ELSE NULL END`;
            })
            .join(", ")})`;

    db.exec(`
      CREATE TEMP TRIGGER ${quoteSqlIdent(`${prefix}_ins`)}
      AFTER INSERT ON ${tblQuoted}
      BEGIN
        INSERT INTO ${TEMP_JOURNAL_TABLE}
          (tbl, op, old_pk_digest, new_pk_digest, changed_cols_json, old_approved_json, new_approved_json)
        VALUES
          (${tblSqlLit}, 'insert', NULL, ${newPkDigestExpr}, ${allColsJsonLiteral}, NULL, ${newApprovedExpr});
      END;
    `);

    db.exec(`
      CREATE TEMP TRIGGER ${quoteSqlIdent(`${prefix}_upd`)}
      AFTER UPDATE ON ${tblQuoted}
      BEGIN
        INSERT INTO ${TEMP_JOURNAL_TABLE}
          (tbl, op, old_pk_digest, new_pk_digest, changed_cols_json, old_approved_json, new_approved_json)
        VALUES
          (${tblSqlLit}, 'update', ${oldPkDigestExpr}, ${newPkDigestExpr}, ${changedColsUpdateExpr}, ${oldApprovedExpr}, ${newApprovedExpr});
      END;
    `);

    db.exec(`
      CREATE TEMP TRIGGER ${quoteSqlIdent(`${prefix}_del`)}
      AFTER DELETE ON ${tblQuoted}
      BEGIN
        INSERT INTO ${TEMP_JOURNAL_TABLE}
          (tbl, op, old_pk_digest, new_pk_digest, changed_cols_json, old_approved_json, new_approved_json)
        VALUES
          (${tblSqlLit}, 'delete', ${oldPkDigestExpr}, NULL, ${allColsJsonLiteral}, ${oldApprovedExpr}, NULL);
      END;
    `);
  }
}

function decodeTempTriggerRows(
  rawRows,
  schema,
  { txId, connectionId, recursiveTriggersEnabled, allowRowValues, approvedColumnsOption },
) {
  const out = [];
  const completeness = recursiveTriggersEnabled ? "complete" : "partial";

  for (const row of rawRows) {
    const tableName = String(row.tbl);
    const op = String(row.op);
    const meta = schema.tables.get(tableName) ?? null;
    const pkColumns = meta?.hasExplicitPk
      ? [...meta.pkColumns]
      : [meta?.hiddenRowidAlias ?? "rowid"];

    const oldPkDigest =
      typeof row.old_pk_digest === "string" && row.old_pk_digest.length > 0
        ? row.old_pk_digest
        : null;
    const newPkDigest =
      typeof row.new_pk_digest === "string" && row.new_pk_digest.length > 0
        ? row.new_pk_digest
        : null;

    let primaryKeyDigest;
    let primaryKeyChanged = false;
    let oldPrimaryKeyDigest = null;

    if (op === "insert") {
      primaryKeyDigest = newPkDigest;
    } else if (op === "delete") {
      primaryKeyDigest = oldPkDigest;
    } else {
      primaryKeyDigest = newPkDigest ?? oldPkDigest;
      if (oldPkDigest && newPkDigest && oldPkDigest !== newPkDigest) {
        primaryKeyChanged = true;
        oldPrimaryKeyDigest = oldPkDigest;
      }
    }

    const rawChanged = row.changed_cols_json ? JSON.parse(row.changed_cols_json) : [];
    const changedColumns = Array.isArray(rawChanged)
      ? rawChanged.filter((c) => typeof c === "string" && c.length > 0)
      : [];

    const approvedColumns = allowRowValues
      ? resolveApprovedColumnsForTable(approvedColumnsOption, tableName)
      : [];
    const valuesOmitted = !(allowRowValues && approvedColumns.length > 0);

    const decodeApprovedPairs = (jsonStr) => {
      if (valuesOmitted || !jsonStr) {
        return [];
      }
      const pairs = JSON.parse(jsonStr);
      const candidates = [];
      for (const pair of pairs) {
        if (!Array.isArray(pair) || pair.length < 2) {
          continue;
        }
        const [colName, tuple] = pair;
        const entry = toDbColumnValueEntry(colName, sqliteValueFromTriggerTuple(tuple));
        if (entry !== null) {
          candidates.push(entry);
        }
      }
      return sanitizeDbColumnValues(candidates, approvedColumns, { allowValues: true }).values;
    };

    const beforeValues = decodeApprovedPairs(row.old_approved_json);
    const afterValues = decodeApprovedPairs(row.new_approved_json);

    const record = {
      engine: "sqlite",
      table: tableName,
      operation: op,
      evidence_source: "tx_journal",
      capture_mode: "temp_trigger",
      is_net_change: false,
      durability: "committed",
      completeness,
      tx_id: txId,
      connection_id: connectionId,
      primary_key_digest: primaryKeyDigest,
      primary_key_columns: pkColumns,
      primary_key_changed: primaryKeyChanged,
      changed_columns: changedColumns,
      values_omitted: valuesOmitted,
      row_count: 1,
    };
    if (oldPrimaryKeyDigest) {
      record.old_primary_key_digest = oldPrimaryKeyDigest;
    }
    if (!valuesOmitted && approvedColumns.length > 0) {
      record.approved_columns = approvedColumns;
      if (beforeValues.length > 0) {
        record.before_values = beforeValues;
      }
      if (afterValues.length > 0) {
        record.after_values = afterValues;
      }
    }
    out.push(record);
  }
  return out;
}

function normalizeEffectsForComparison(records) {
  // Mirrors pkg/dbdiff_sqlite/sqlite_diff.blood without mutating or merging sources.
  const map = new Map();

  const apply = (table, pk, op, changedCols, fromPkMove) => {
    const key = `${table}\0${pk}`;
    const normCols = Array.from(new Set(changedCols ?? [])).sort();
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { table, pk, op, changedColumns: normCols, fromPkMove });
      return;
    }
    if (prev.op === "insert" && op === "delete") {
      map.delete(key);
      return;
    }
    if (prev.op === "insert" && op === "update") {
      prev.changedColumns = Array.from(new Set([...prev.changedColumns, ...normCols])).sort();
      prev.fromPkMove = prev.fromPkMove || fromPkMove;
      return;
    }
    if (prev.op === "delete" && op === "insert") {
      prev.op = "update";
      prev.changedColumns = Array.from(new Set([...prev.changedColumns, ...normCols])).sort();
      prev.fromPkMove = prev.fromPkMove || fromPkMove;
      return;
    }
    if (prev.op === "update" && op === "delete") {
      prev.op = "delete";
      prev.changedColumns = [];
      prev.fromPkMove = prev.fromPkMove || fromPkMove;
      return;
    }
    prev.op = op;
    prev.changedColumns = Array.from(new Set([...prev.changedColumns, ...normCols])).sort();
    prev.fromPkMove = prev.fromPkMove || fromPkMove;
  };

  for (const rec of records) {
    if (
      rec.primary_key_changed &&
      rec.old_primary_key_digest &&
      rec.old_primary_key_digest !== rec.primary_key_digest
    ) {
      apply(rec.table, rec.old_primary_key_digest, "delete", [], true);
      apply(rec.table, rec.primary_key_digest, "insert", rec.changed_columns, true);
    } else {
      apply(rec.table, rec.primary_key_digest, rec.operation, rec.changed_columns, false);
    }
  }

  return Array.from(map.values()).sort(
    (a, b) => a.table.localeCompare(b.table) || a.pk.localeCompare(b.pk),
  );
}

/**
 * Compares native `sqlite_changeset` records against opt-in `TEMP` trigger
 * (`tx_journal`) records for the same transaction WITHOUT silently merging them.
 */
export function detectSessionVsTriggerDisagreements(sessionRecords, triggerRecords) {
  const sEff = normalizeEffectsForComparison(sessionRecords);
  const tEff = normalizeEffectsForComparison(triggerRecords);
  const disagreements = [];

  let si = 0;
  let ti = 0;
  while (si < sEff.length && ti < tEff.length) {
    const se = sEff[si];
    const te = tEff[ti];
    const cmp = se.table.localeCompare(te.table) || se.pk.localeCompare(te.pk);
    if (cmp < 0) {
      disagreements.push({
        kind: se.fromPkMove ? "primary_key_change_mismatch" : "missing_in_trigger",
        table: se.table,
        primary_key_digest: se.pk,
        session_operation: se.op,
        trigger_operation: null,
        detail: `sqlite_changeset recorded ${se.op} on ${se.table} (${se.pk}) missing from TEMP trigger journal`,
      });
      si += 1;
    } else if (cmp > 0) {
      disagreements.push({
        kind: te.fromPkMove ? "primary_key_change_mismatch" : "missing_in_session",
        table: te.table,
        primary_key_digest: te.pk,
        session_operation: null,
        trigger_operation: te.op,
        detail: `TEMP trigger journal recorded ${te.op} on ${te.table} (${te.pk}) missing from sqlite_changeset`,
      });
      ti += 1;
    } else {
      if (se.op !== te.op) {
        disagreements.push({
          kind: "operation_mismatch",
          table: se.table,
          primary_key_digest: se.pk,
          session_operation: se.op,
          trigger_operation: te.op,
          detail: `operation mismatch on ${se.table} (${se.pk}): sqlite_changeset=${se.op}, tx_journal=${te.op}`,
        });
      } else if (
        se.op === "update" &&
        se.changedColumns.length > 0 &&
        te.changedColumns.length > 0 &&
        se.changedColumns.join(",") !== te.changedColumns.join(",")
      ) {
        disagreements.push({
          kind: "changed_columns_mismatch",
          table: se.table,
          primary_key_digest: se.pk,
          session_operation: se.op,
          trigger_operation: te.op,
          detail: `changed_columns mismatch on ${se.table} (${se.pk}) between sqlite_changeset and tx_journal`,
        });
      }
      si += 1;
      ti += 1;
    }
  }

  while (si < sEff.length) {
    const se = sEff[si];
    disagreements.push({
      kind: se.fromPkMove ? "primary_key_change_mismatch" : "missing_in_trigger",
      table: se.table,
      primary_key_digest: se.pk,
      session_operation: se.op,
      trigger_operation: null,
      detail: `sqlite_changeset recorded ${se.op} on ${se.table} (${se.pk}) missing from TEMP trigger journal`,
    });
    si += 1;
  }

  while (ti < tEff.length) {
    const te = tEff[ti];
    disagreements.push({
      kind: te.fromPkMove ? "primary_key_change_mismatch" : "missing_in_session",
      table: te.table,
      primary_key_digest: te.pk,
      session_operation: null,
      trigger_operation: te.op,
      detail: `TEMP trigger journal recorded ${te.op} on ${te.table} (${te.pk}) missing from sqlite_changeset`,
    });
    ti += 1;
  }

  let summary = null;
  if (disagreements.length > 0) {
    const raw =
      disagreements.length === 1
        ? disagreements[0].detail
        : `${disagreements.length} sqlite_changeset vs tx_journal disagreements (first: ${disagreements[0].detail})`;
    const clean = redactErrorText(raw, { maxBytes: MAX_DISAGREEMENT_SUMMARY_BYTES });
    summary = truncateUtf8Bytes(clean.text, MAX_DISAGREEMENT_SUMMARY_BYTES).text;
  }

  return { disagreements, summary };
}

/**
 * Captures a digest-only point-in-time snapshot of one or more SQLite tables
 * without retaining raw column values. Uses `setReadBigInts(true)` so 64-bit
 * integer primary keys and values preserve exact precision beyond `2^53`.
 */
export function captureSqliteSnapshot(db, options = {}) {
  const refId = isValidOpaqueId(options.refId) ? options.refId : generateOpaqueId("cp", 8);
  const maxRowsPerTable = options.maxRowsPerTable ?? DEFAULT_MAX_SNAPSHOT_ROWS;
  const schema = inspectSqliteSchema(db, { mode: "snapshot_diff" });

  const hasExplicitFilter = Array.isArray(options.tables);
  const tableFilterMode = hasExplicitFilter ? "explicit" : "all";
  const requestedTables = hasExplicitFilter
    ? Array.from(
        new Set(
          options.tables
            .filter((t) => typeof t === "string" && t.trim().length > 0)
            .map((t) => t.trim()),
        ),
      )
    : schema.tableList.map((t) => t.table);

  const tables = new Map();
  for (const tableName of requestedTables) {
    const meta = schema.tables.get(tableName);
    if (!meta) {
      tables.set(tableName, {
        table: tableName,
        refId,
        state: "verified_absent",
        hasExplicitPk: false,
        pkColumns: [],
        rows: new Map(),
        rowCount: 0,
        complete: true,
        unsupported: false,
        coverageNotes: ["table verified absent from main.sqlite_master at snapshot checkpoint"],
      });
      continue;
    }
    if (meta.isVirtual) {
      tables.set(tableName, {
        table: tableName,
        refId,
        state: "unsupported",
        hasExplicitPk: false,
        pkColumns: [],
        rows: new Map(),
        rowCount: 0,
        complete: false,
        unsupported: true,
        coverageNotes: ["virtual table unsupported by snapshot_diff"],
      });
      continue;
    }

    const useRowidFallback = !meta.hasExplicitPk;
    const hiddenAlias = meta.hiddenRowidAlias;

    if (useRowidFallback && hiddenAlias === null) {
      tables.set(tableName, {
        table: tableName,
        refId,
        state: "unsupported",
        hasExplicitPk: false,
        pkColumns: [],
        rows: new Map(),
        rowCount: 0,
        complete: false,
        unsupported: true,
        coverageNotes: [
          "rowid-only table lacks explicit PRIMARY KEY and shadows all hidden rowid aliases (rowid, _rowid_, oid); snapshot identity unsupported",
        ],
      });
      continue;
    }

    const includeDisambigRowid = meta.hasNullablePk && !meta.withoutRowid && hiddenAlias !== null;
    const includeHiddenAlias = useRowidFallback || includeDisambigRowid;
    const selectExprs = includeHiddenAlias
      ? [hiddenAlias, ...meta.columns.map(quoteSqlIdent)]
      : meta.columns.map(quoteSqlIdent);
    const colOffset = includeHiddenAlias ? 1 : 0;
    const pkIndices = useRowidFallback
      ? [0]
      : meta.pkColumns.map((pkName) => meta.columns.indexOf(pkName) + colOffset);

    const sql = `SELECT ${selectExprs.join(", ")} FROM main.${quoteSqlIdent(tableName)}`;
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    stmt.setReturnArrays(true);

    const rows = new Map();
    let complete = true;
    let sawNullPkRow = false;
    let sawUndisambiguatedNullPk = false;
    let count = 0;
    for (const rawRow of stmt.iterate()) {
      if (count >= maxRowsPerTable) {
        complete = false;
        break;
      }
      const typedValues = rawRow.map(sqliteValueFromJs);
      const pkVals = pkIndices.map((idx) => typedValues[idx]);
      let pkDigest;
      if (!useRowidFallback && pkVals.some((v) => v.type === "null")) {
        sawNullPkRow = true;
        if (includeDisambigRowid) {
          pkDigest = computePrimaryKeyDigest(tableName, [...pkVals, typedValues[0]]);
        } else {
          sawUndisambiguatedNullPk = true;
          complete = false;
          pkDigest = computePrimaryKeyDigest(tableName, pkVals);
        }
      } else {
        pkDigest = computePrimaryKeyDigest(tableName, pkVals);
      }
      const colNamesForHash = meta.columns;
      const colValsForHash = colOffset > 0 ? typedValues.slice(colOffset) : typedValues;
      const rowDigest = computeRowContentDigest(tableName, colNamesForHash, colValsForHash);
      rows.set(pkDigest, rowDigest);
      count += 1;
    }

    const coverageNotes = [];
    if (useRowidFallback) {
      coverageNotes.push(
        `rowid-only table lacking explicit PRIMARY KEY; keyed by hidden SQLite ${hiddenAlias}`,
      );
    }
    if (sawNullPkRow && includeDisambigRowid) {
      coverageNotes.push(
        `nullable PRIMARY KEY row(s) containing NULL disambiguated by hidden SQLite ${hiddenAlias}`,
      );
    }
    if (sawUndisambiguatedNullPk) {
      coverageNotes.push(
        "nullable PRIMARY KEY row(s) containing NULL cannot be disambiguated because all hidden rowid aliases are shadowed",
      );
    }
    if (!complete && count >= maxRowsPerTable) {
      coverageNotes.push(`snapshot truncated at maxRowsPerTable=${maxRowsPerTable}`);
    }

    tables.set(tableName, {
      table: tableName,
      refId,
      state: complete ? "observed" : "incomplete",
      hasExplicitPk: meta.hasExplicitPk,
      pkColumns: useRowidFallback ? [hiddenAlias] : [...meta.pkColumns],
      rows,
      rowCount: rows.size,
      complete,
      unsupported: false,
      coverageNotes,
    });
  }

  return {
    refId,
    engine: "sqlite",
    capturedUnixNs: nowUnixNs().toString(),
    schemaVersion: schema.schemaVersion,
    tableFilterMode,
    requestedTables: hasExplicitFilter ? [...requestedTables] : null,
    // A missing entry only proves absence if the schema scan also excluded it.
    scannedTables: new Set(requestedTables.filter((name) => schema.tables.has(name))),
    tables,
  };
}

function resolveSnapshotTableEntry(snap, tableName) {
  const gap = (state, reason) => ({ state, coverageNotes: [reason] });
  const inconsistent = () => gap("incomplete", "inconsistent snapshot identity or coverage");
  if (
    snap?.engine !== "sqlite" ||
    !(snap.tables instanceof Map) ||
    !(snap.scannedTables instanceof Set) ||
    typeof tableName !== "string" || !tableName.length
  ) {
    return inconsistent();
  }

  const present = snap.tables.has(tableName);
  if (snap.tableFilterMode === "all") {
    if (present !== snap.scannedTables.has(tableName)) return inconsistent();
    if (!present) {
      return {
        state: "verified_absent",
        rows: new Map(),
        coverageNotes: ["table verified absent from full-database snapshot scan"],
      };
    }
  } else if (snap.tableFilterMode === "explicit" && Array.isArray(snap.requestedTables)) {
    if (!snap.requestedTables.includes(tableName)) {
      return gap("omitted", "table omitted from snapshot table filter; unobserved at checkpoint");
    }
  } else {
    return inconsistent();
  }

  const entry = snap.tables.get(tableName);
  if (
    entry?.table !== tableName ||
    entry.refId !== snap.refId ||
    (entry.engine !== undefined && entry.engine !== "sqlite")
  ) {
    return inconsistent();
  }
  if (!SQLITE_SNAPSHOT_TABLE_STATES.includes(entry.state)) return inconsistent();
  const coverageNotes = Array.isArray(entry.coverageNotes) ? entry.coverageNotes : [];
  if (!isComparableSnapshotState(entry.state)) return { state: entry.state, coverageNotes };
  if (
    entry.complete !== true ||
    entry.unsupported !== false ||
    !(entry.rows instanceof Map) ||
    entry.rowCount !== entry.rows.size ||
    (entry.state === "observed") !== snap.scannedTables.has(tableName) ||
    (entry.state === "verified_absent" && entry.rows.size !== 0)
  ) {
    return inconsistent();
  }
  for (const [key, digest] of entry.rows) {
    if (typeof key !== "string" || !SNAPSHOT_DIGEST.test(key) ||
        typeof digest !== "string" || !SNAPSHOT_DIGEST.test(digest)) {
      return inconsistent();
    }
  }
  return { state: entry.state, rows: entry.rows, coverageNotes };
}

function isComparableSnapshotState(state) {
  return state === "observed" || state === "verified_absent";
}

function snapshotPair(before, after, table) {
  const bTable = resolveSnapshotTableEntry(before, table);
  const aTable = resolveSnapshotTableEntry(after, table);
  const comparable = isComparableSnapshotState(bTable.state) && isComparableSnapshotState(aTable.state);
  return { bTable, aTable, comparable };
}

/**
 * Computes noncausal added/updated/deleted/unchanged deltas between two
 * digest-only SQLite snapshots. NEVER fabricates additions/deletions when a
 * table was omitted, unsupported, or incomplete in either snapshot, and NEVER
 * asserts causal writer identity when concurrent writers are possible.
 */
export function diffSqliteSnapshots(beforeSnap, afterSnap, options = {}) {
  const concurrentWritersPossible = options.concurrentWritersPossible !== false;
  const soloIsolationProven = options.soloIsolationProven === true;
  const activeWriterConnections = Number(options.activeWriterConnections ?? 0);
  const isolationProven =
    !concurrentWritersPossible && soloIsolationProven && activeWriterConnections <= 1;

  const filterTables = Array.isArray(options.tables)
    ? new Set(options.tables.filter((t) => typeof t === "string" && t.length > 0))
    : null;
  const tableNames = Array.from(
    new Set([
      ...(beforeSnap.tables instanceof Map ? beforeSnap.tables.keys() : []),
      ...(afterSnap.tables instanceof Map ? afterSnap.tables.keys() : []),
      ...(beforeSnap.scannedTables instanceof Set ? beforeSnap.scannedTables : []),
      ...(afterSnap.scannedTables instanceof Set ? afterSnap.scannedTables : []),
      ...(filterTables ? filterTables : []),
    ]),
  ).sort();

  const diffs = [];
  for (const tableName of tableNames) {
    if (filterTables && !filterTables.has(tableName)) {
      continue;
    }
    const { bTable, aTable, comparable } = snapshotPair(beforeSnap, afterSnap, tableName);
    const causalAttributionAllowed = comparable && isolationProven;
    const bState = bTable.state;
    const aState = aTable.state;
    const isOmitted = bState === "omitted" || aState === "omitted";
    const isUnsupported = bState === "unsupported" || aState === "unsupported";

    let rowsAdded = 0;
    let rowsUpdated = 0;
    let rowsDeleted = 0;
    let rowsUnchanged = 0;
    const deltas = [];

    if (comparable) {
      const allPks = Array.from(new Set([...bTable.rows.keys(), ...aTable.rows.keys()])).sort();
      for (const pk of allPks) {
        const hasB = bTable.rows.has(pk);
        const hasA = aTable.rows.has(pk);
        const bd = hasB ? bTable.rows.get(pk) : null;
        const ad = hasA ? aTable.rows.get(pk) : null;
        if (!hasB && hasA) {
          rowsAdded += 1;
          deltas.push({ table: tableName, primary_key_digest: pk, kind: "added", before_digest: null, after_digest: ad });
        } else if (hasB && !hasA) {
          rowsDeleted += 1;
          deltas.push({ table: tableName, primary_key_digest: pk, kind: "deleted", before_digest: bd, after_digest: null });
        } else if (bd !== ad) {
          rowsUpdated += 1;
          deltas.push({ table: tableName, primary_key_digest: pk, kind: "updated", before_digest: bd, after_digest: ad });
        } else {
          rowsUnchanged += 1;
          deltas.push({ table: tableName, primary_key_digest: pk, kind: "unchanged", before_digest: bd, after_digest: ad });
        }
      }
    }

    const zeroDiffs = rowsAdded === 0 && rowsUpdated === 0 && rowsDeleted === 0;
    const targetPk =
      typeof options.targetPrimaryKeyDigest === "string" && options.targetPrimaryKeyDigest.length > 0
        ? options.targetPrimaryKeyDigest
        : null;

    let unchangedVerified = comparable && zeroDiffs;
    if (comparable && targetPk) {
      const bHas = bTable.rows.has(targetPk);
      const aHas = aTable.rows.has(targetPk);
      unchangedVerified = bHas && aHas && bTable.rows.get(targetPk) === aTable.rows.get(targetPk);
    }

    const extraNotes = [];
    if (bState === "omitted") {
      extraNotes.push("table omitted from before snapshot; diff suppressed to avoid fabricated additions");
    }
    if (aState === "omitted") {
      extraNotes.push("table omitted from after snapshot; diff suppressed to avoid fabricated deletions");
    }
    if (bState === "verified_absent" && aState === "observed") {
      extraNotes.push("table verified absent in before snapshot (created between checkpoints)");
    }
    if (bState === "observed" && aState === "verified_absent") {
      extraNotes.push("table verified absent in after snapshot (dropped between checkpoints)");
    }
    if (!isolationProven) {
      extraNotes.push(
        "noncausal snapshot_diff: concurrent writers possible; writer identity not attributed",
      );
    }
    if (!comparable) {
      extraNotes.push("incomplete or omitted snapshot coverage: unchanged_verified withheld");
    }

    const coverageNotes = Array.from(
      new Set([...bTable.coverageNotes, ...aTable.coverageNotes, ...extraNotes]),
    ).slice(0, 32);

    let tableCoverage;
    if (isUnsupported) {
      tableCoverage = {
        table: tableName,
        capture_mode: "unsupported",
        completeness: "unsupported",
        reason: "snapshot identity unsupported on before or after checkpoint",
      };
    } else if (isOmitted) {
      tableCoverage = {
        table: tableName,
        capture_mode: "snapshot_diff",
        completeness: "partial",
        reason:
          bState === "omitted" && aState === "omitted"
            ? "table omitted from both before and after snapshots"
            : bState === "omitted"
              ? "table omitted from before snapshot; diff suppressed"
              : "table omitted from after snapshot; diff suppressed",
      };
    } else if (!comparable) {
      tableCoverage = {
        table: tableName,
        capture_mode: "snapshot_diff",
        completeness: "partial",
        reason: "incomplete snapshot capture on before or after checkpoint; diff suppressed",
      };
    } else {
      tableCoverage = {
        table: tableName,
        capture_mode: "snapshot_diff",
        completeness: causalAttributionAllowed ? "complete" : "partial",
        reason: causalAttributionAllowed ? null : "noncausal snapshot_diff fallback",
      };
    }

    const payload = {
      engine: "sqlite",
      before_ref: beforeSnap.refId,
      after_ref: afterSnap.refId,
      table: tableName,
      rows_added: rowsAdded,
      rows_updated: rowsUpdated,
      rows_deleted: rowsDeleted,
      values_omitted: true,
      causal_attribution_allowed: causalAttributionAllowed,
      coverage_notes: coverageNotes,
      table_coverage: tableCoverage,
      unchanged_verified: unchangedVerified,
      ...(targetPk ? { target_primary_key_digest: targetPk } : {}),
    };

    diffs.push({
      table: tableName,
      before_state: bState,
      after_state: aState,
      omitted: isOmitted,
      comparable,
      payload,
      deltas,
      rows_added: rowsAdded,
      rows_updated: rowsUpdated,
      rows_deleted: rowsDeleted,
      rows_unchanged: rowsUnchanged,
      causal_attribution_allowed: causalAttributionAllowed,
      causal_writer_claimed: false,
      completeness: comparable ? "complete" : "partial",
    });
  }

  return diffs;
}

/**
 * Evaluates a before/after `row_unchanged` or `row_changed` invariant against
 * two digest-only snapshots. Never fabricates deletions/insertions or certifies
 * unchanged when either snapshot omitted, dropped coverage of, or truncated the table.
 */
export function evaluateSqliteRowInvariant(
  beforeSnap,
  afterSnap,
  { table, primaryKeyDigest, checkKind = "row_unchanged", checkName = "sqlite_row_invariant" },
) {
  const { bTable, aTable, comparable } = snapshotPair(beforeSnap, afterSnap, table);
  const beforeObserved = comparable && bTable.rows.has(primaryKeyDigest);
  const afterObserved = comparable && aTable.rows.has(primaryKeyDigest);
  const beforeDigest = beforeObserved ? bTable.rows.get(primaryKeyDigest) : null;
  const afterDigest = afterObserved ? aTable.rows.get(primaryKeyDigest) : null;

  let outcome = "inconclusive";
  let reason = "insufficient snapshot observation";

  if (!comparable) {
    reason = bTable.state === "omitted" || aTable.state === "omitted"
      ? "table omitted from before or after snapshot"
      : "snapshot identity or coverage does not permit comparison";
  } else if (checkKind === "row_unchanged") {
    if (beforeObserved && afterObserved) {
      if (beforeDigest === afterDigest) {
        outcome = "passed";
        reason = "target row observed in both snapshots with identical content digest";
      } else {
        outcome = "failed";
        reason = "target row content digest changed between snapshots";
      }
    } else if (beforeObserved !== afterObserved) {
      outcome = "failed";
      reason = beforeObserved
        ? "target row was deleted between snapshots"
        : "target row was inserted between snapshots";
    } else {
      outcome = "inconclusive";
      reason = "target row absent in both snapshots";
    }
  } else if (checkKind === "row_changed") {
    if (beforeObserved && afterObserved) {
      if (beforeDigest !== afterDigest) {
        outcome = "passed";
        reason = "target row content digest changed between snapshots (noncausal)";
      } else {
        outcome = "failed";
        reason = "target row remained unchanged between snapshots";
      }
    } else if (beforeObserved !== afterObserved) {
      outcome = "passed";
      reason = beforeObserved
        ? "target row deleted between snapshots (noncausal)"
        : "target row inserted between snapshots (noncausal)";
    }
  }

  return {
    check_name: checkName,
    check_kind: checkKind,
    target_key: `${table}:${primaryKeyDigest}`,
    outcome,
    before_observed: beforeObserved,
    after_observed: afterObserved,
    ...(beforeDigest ? { before_digest: beforeDigest } : {}),
    ...(afterDigest ? { after_digest: afterDigest } : {}),
    reason,
    causal_writer_claimed: false,
  };
}

/**
 * Wraps a Node 22 `node:sqlite` `DatabaseSync` connection with:
 * - Per-connection FIFO mutex (1 session per transaction, zero session sharing)
 * - Binding D4 pre-commit changeset extraction + post-commit publish discipline
 * - `PRAGMA schema_version` drift detection & automatic coverage/trigger refresh
 * - Explicit reporting of rowid-only no-PK tables and nullable-PK tables
 * - Opt-in `TEMP` trigger journal (`recursive_triggers=0 => completeness: "partial"`)
 *   with dual-source disagreement preservation (NEVER silently merged)
 * - Noncausal `snapshot_diff` fallback + before/after row invariant checks
 * - Strict default-deny privacy (zero unapproved raw values; credentials always excluded)
 */
export function createSqliteInspector(db, options = {}) {
  if (!db || typeof db.exec !== "function" || typeof db.prepare !== "function") {
    throw new TypeError("createSqliteInspector requires a node:sqlite DatabaseSync instance");
  }

  const client = options.client ?? null;
  const mode = VALID_MODES.has(options.mode) ? options.mode : "sqlite_changeset";
  const useSession = mode === "sqlite_changeset" || mode === "dual";
  const useTempTriggers = mode === "temp_trigger" || mode === "dual";
  const connectionId = isValidOpaqueId(options.connectionId)
    ? options.connectionId
    : generateOpaqueId("conn", 8);
  const defaultBeginMode = VALID_BEGIN_MODES.has(String(options.beginMode ?? "").toUpperCase())
    ? String(options.beginMode).toUpperCase()
    : "DEFERRED";
  const defaultApprovedColumns = options.approvedColumns ?? null;
  const defaultDecoderOptions =
    options.decoderOptions && typeof options.decoderOptions === "object"
      ? { ...options.decoderOptions }
      : null;
  const explicitSyntheticOptIn = options.syntheticOptIn ?? null;
  const defaultProjectId = isValidOpaqueId(options.projectId) ? options.projectId : null;

  const runExclusive = createConnectionMutex();
  const pragmaHook = ensureConnectionPragmaHook(db);
  let lastSchema = null;
  let lastKnownSchemaVersion = null;
  let triggersInstalledForVersion = null;
  let triggersInstalledAllowValues = null;
  let triggersInstalledApprovedKey = null;
  let txCount = 0;
  let lastRunId = null;

  function serializeApprovedColumnsKey(approvedColumnsOption) {
    if (!approvedColumnsOption) {
      return "";
    }
    if (approvedColumnsOption instanceof Map) {
      return JSON.stringify(
        Array.from(approvedColumnsOption.entries()).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    return JSON.stringify(approvedColumnsOption);
  }

  function resolveEffectiveProjectId(txOptions) {
    const ctx = client?.getContext?.() ?? null;
    if (isValidOpaqueId(txOptions?.projectId)) {
      return txOptions.projectId;
    }
    if (isValidOpaqueId(ctx?.project_id)) {
      return ctx.project_id;
    }
    if (defaultProjectId) {
      return defaultProjectId;
    }
    return client?.config?.defaultProjectId ?? null;
  }

  function resolveAllowRowValues(txOptions) {
    const projectId = resolveEffectiveProjectId(txOptions);
    const optIn = client?.config?.syntheticOptIn ?? explicitSyntheticOptIn;
    return allowsCategoryForProject(optIn, "row_values", projectId);
  }

  function refreshSchemaAndCoverage(allowRowValues, approvedColumnsOption) {
    const schema = inspectSqliteSchema(db, { mode });
    lastSchema = schema;
    if (useTempTriggers) {
      const approvedKey = serializeApprovedColumnsKey(approvedColumnsOption);
      const needsInstall =
        triggersInstalledForVersion !== schema.schemaVersion ||
        triggersInstalledAllowValues !== allowRowValues ||
        triggersInstalledApprovedKey !== approvedKey;
      if (needsInstall) {
        installManagedTempTriggers(db, schema, { allowRowValues, approvedColumnsOption });
        triggersInstalledForVersion = schema.schemaVersion;
        triggersInstalledAllowValues = allowRowValues;
        triggersInstalledApprovedKey = approvedKey;
      }
    }
    return schema;
  }

  function getSchemaAndCoverage() {
    const allowRowValues = resolveAllowRowValues({});
    return refreshSchemaAndCoverage(allowRowValues, defaultApprovedColumns);
  }

  function buildSessionChangeRecords(
    decoded,
    schema,
    { txId, allowRowValues, approvedColumnsOption },
  ) {
    const records = [];
    for (const ch of decoded.changes) {
      const meta = schema.tables.get(ch.table) ?? null;
      const columnNames = meta?.columns ?? null;
      const approvedColumns = allowRowValues
        ? resolveApprovedColumnsForTable(approvedColumnsOption, ch.table)
        : [];
      const valuesOmitted = !(allowRowValues && approvedColumns.length > 0);

      const beforeValues = buildSanitizedRowValues({
        columnNames,
        rawValues: ch.oldValues,
        approvedColumns,
        allowRowValues: !valuesOmitted,
      });
      const afterValues = buildSanitizedRowValues({
        columnNames,
        rawValues: ch.newValues,
        approvedColumns,
        allowRowValues: !valuesOmitted,
      });

      const rec = {
        engine: "sqlite",
        table: ch.table,
        operation: ch.operation,
        evidence_source: "sqlite_changeset",
        capture_mode: "sqlite_changeset",
        is_net_change: true,
        durability: "committed",
        completeness: ch.hasNullPrimaryKey ? "partial" : "complete",
        tx_id: txId,
        connection_id: connectionId,
        primary_key_digest: ch.primaryKeyDigest,
        primary_key_columns: ch.primaryKeyColumns,
        primary_key_changed: ch.primaryKeyChanged,
        via_cascade_or_trigger: ch.indirect,
        changed_columns: ch.changedColumns,
        values_omitted: valuesOmitted,
        row_count: 1,
      };
      if (ch.oldPrimaryKeyDigest) {
        rec.old_primary_key_digest = ch.oldPrimaryKeyDigest;
      }
      if (!valuesOmitted && approvedColumns.length > 0) {
        rec.approved_columns = approvedColumns;
        if (beforeValues.length > 0) {
          rec.before_values = beforeValues;
        }
        if (afterValues.length > 0) {
          rec.after_values = afterValues;
        }
      }
      records.push(rec);
    }
    return records;
  }

  function emitBufferedQueries(bufferedQueries, durability, txId) {
    if (!client) {
      return;
    }
    for (const q of bufferedQueries) {
      client.recordDbQuery({
        engine: "sqlite",
        evidence_source: "instrumented_span",
        durability,
        sql: q.sql,
        operation: q.operation,
        params_omitted: true,
        tx_id: txId,
        connection_id: connectionId,
        savepoint_name: q.savepointName,
        duration_ns: q.durationNs,
        autocommit: false,
        row_count: q.rowCount,
        error_code: q.errorCode,
        error_message_redacted: q.errorMessage,
      });
    }
  }

  async function transaction(fn, txOptions = {}) {
    if (typeof fn !== "function") {
      throw new TypeError("transaction requires a callback function");
    }

    return runExclusive(async () => {
      const beginMode = VALID_BEGIN_MODES.has(String(txOptions.beginMode ?? "").toUpperCase())
        ? String(txOptions.beginMode).toUpperCase()
        : defaultBeginMode;
      const txId = isValidOpaqueId(txOptions.txId) ? txOptions.txId : generateOpaqueId("tx", 8);
      const approvedColumnsOption = txOptions.approvedColumns ?? defaultApprovedColumns;
      const allowRowValues = resolveAllowRowValues(txOptions);

      const currentRunId = client?.getContext?.()?.run_id ?? null;
      const poolReusedConnection =
        txCount > 0 || (lastRunId !== null && currentRunId !== null && lastRunId !== currentRunId);

      // Step 1: Check PRAGMA schema_version at transaction start and refresh
      // coverage map + opt-in TEMP triggers whenever schema_version drifted.
      const preSchemaVersion = Number(readPragmaScalar(db, "PRAGMA main.schema_version", 0));
      const crossTxSchemaDrift =
        lastKnownSchemaVersion !== null && preSchemaVersion !== lastKnownSchemaVersion;
      let schema;
      if (!lastSchema || crossTxSchemaDrift || useTempTriggers) {
        schema = refreshSchemaAndCoverage(allowRowValues, approvedColumnsOption);
      } else {
        // Re-check recursive_triggers in case caller toggled it mid-run.
        const recTrigNow = Number(readPragmaScalar(db, "PRAGMA recursive_triggers", 0)) !== 0;
        if (recTrigNow !== lastSchema.recursiveTriggersEnabled) {
          schema = refreshSchemaAndCoverage(allowRowValues, approvedColumnsOption);
        } else {
          schema = lastSchema;
        }
      }
      const preTxSchema = schema;
      const schemaVersionBefore = preTxSchema.schemaVersion;
      const recursiveTriggersBefore = preTxSchema.recursiveTriggersEnabled;
      let recursiveTriggersEverOffInTx = !recursiveTriggersBefore;
      let recursiveTriggersMutatedInTx = false;
      const txPragmaObserver = {
        onRecursiveTriggersMutated() {
          recursiveTriggersMutatedInTx = true;
        },
        onRecursiveTriggersObservedOff() {
          recursiveTriggersEverOffInTx = true;
        },
      };

      const savepoints = [];
      const savepointStack = [];
      const bufferedQueries = [];
      let statementCount = 0;

      const recordSavepointOp = (action, name) => {
        if (savepoints.length >= MAX_DB_SAVEPOINTS) {
          return;
        }
        if (action === "savepoint") {
          savepointStack.push(name);
          savepoints.push({
            name,
            ordinal: savepoints.length,
            action: "savepoint",
            depth: savepointStack.length,
          });
        } else if (action === "rollback_to") {
          const idx = savepointStack.lastIndexOf(name);
          if (idx !== -1) {
            savepointStack.length = idx + 1;
          }
          savepoints.push({
            name,
            ordinal: savepoints.length,
            action: "rollback_to",
            depth: savepointStack.length,
          });
        } else if (action === "release") {
          const idx = savepointStack.lastIndexOf(name);
          if (idx !== -1) {
            savepointStack.length = idx;
          }
          savepoints.push({
            name,
            ordinal: savepoints.length,
            action: "release",
            depth: savepointStack.length,
          });
        }
      };

      const currentSavepointName = () =>
        savepointStack.length > 0 ? savepointStack[savepointStack.length - 1] : null;

      const txHandle = {
        txId,
        connectionId,
        db,
        exec(sql) {
          const qStart = nowMonoNs();
          const sp = parseSavepointDirective(sql);
          statementCount += 1;
          try {
            db.exec(sql);
            if (sp) {
              recordSavepointOp(sp.action, sp.name);
            }
            bufferedQueries.push({
              sql,
              operation: inferSqlOperation(sql),
              savepointName: currentSavepointName(),
              durationNs: nowMonoNs() - qStart,
              rowCount: null,
              errorCode: null,
              errorMessage: null,
            });
          } catch (err) {
            bufferedQueries.push({
              sql,
              operation: inferSqlOperation(sql),
              savepointName: currentSavepointName(),
              durationNs: nowMonoNs() - qStart,
              rowCount: null,
              errorCode: err?.errcode !== undefined ? String(err.errcode) : err?.code ?? null,
              errorMessage: err?.message ?? null,
            });
            throw err;
          }
        },
        prepare(sql) {
          const stmt = db.prepare(sql);
          const op = inferSqlOperation(sql);
          return {
            raw: stmt,
            setReadBigInts(enabled) {
              stmt.setReadBigInts(enabled);
              return this;
            },
            setReturnArrays(enabled) {
              stmt.setReturnArrays(enabled);
              return this;
            },
            run(...params) {
              const qStart = nowMonoNs();
              statementCount += 1;
              try {
                const res = stmt.run(...params);
                const changes =
                  typeof res?.changes === "bigint"
                    ? Number(res.changes)
                    : Number.isInteger(res?.changes)
                      ? res.changes
                      : null;
                bufferedQueries.push({
                  sql,
                  operation: op,
                  savepointName: currentSavepointName(),
                  durationNs: nowMonoNs() - qStart,
                  rowCount: changes,
                  errorCode: null,
                  errorMessage: null,
                });
                return res;
              } catch (err) {
                bufferedQueries.push({
                  sql,
                  operation: op,
                  savepointName: currentSavepointName(),
                  durationNs: nowMonoNs() - qStart,
                  rowCount: null,
                  errorCode: err?.errcode !== undefined ? String(err.errcode) : err?.code ?? null,
                  errorMessage: err?.message ?? null,
                });
                throw err;
              }
            },
            get(...params) {
              const qStart = nowMonoNs();
              statementCount += 1;
              try {
                const res = stmt.get(...params);
                bufferedQueries.push({
                  sql,
                  operation: op,
                  savepointName: currentSavepointName(),
                  durationNs: nowMonoNs() - qStart,
                  rowCount: res === undefined ? 0 : 1,
                  errorCode: null,
                  errorMessage: null,
                });
                return res;
              } catch (err) {
                bufferedQueries.push({
                  sql,
                  operation: op,
                  savepointName: currentSavepointName(),
                  durationNs: nowMonoNs() - qStart,
                  rowCount: null,
                  errorCode: err?.errcode !== undefined ? String(err.errcode) : err?.code ?? null,
                  errorMessage: err?.message ?? null,
                });
                throw err;
              }
            },
            all(...params) {
              const qStart = nowMonoNs();
              statementCount += 1;
              try {
                const res = stmt.all(...params);
                bufferedQueries.push({
                  sql,
                  operation: op,
                  savepointName: currentSavepointName(),
                  durationNs: nowMonoNs() - qStart,
                  rowCount: Array.isArray(res) ? res.length : null,
                  errorCode: null,
                  errorMessage: null,
                });
                return res;
              } catch (err) {
                bufferedQueries.push({
                  sql,
                  operation: op,
                  savepointName: currentSavepointName(),
                  durationNs: nowMonoNs() - qStart,
                  rowCount: null,
                  errorCode: err?.errcode !== undefined ? String(err.errcode) : err?.code ?? null,
                  errorMessage: err?.message ?? null,
                });
                throw err;
              }
            },
          };
        },
        savepoint(name) {
          txHandle.exec(`SAVEPOINT ${quoteSqlIdent(name)}`);
        },
        release(name) {
          txHandle.exec(`RELEASE SAVEPOINT ${quoteSqlIdent(name)}`);
        },
        rollbackTo(name) {
          txHandle.exec(`ROLLBACK TO SAVEPOINT ${quoteSqlIdent(name)}`);
        },
        async withSavepoint(name, spFn) {
          txHandle.savepoint(name);
          try {
            const val = await spFn(txHandle);
            txHandle.release(name);
            return val;
          } catch (spErr) {
            txHandle.rollbackTo(name);
            txHandle.release(name);
            throw spErr;
          }
        },
      };

      const startUnixNs = nowUnixNs();
      const startMonoNs = nowMonoNs();
      let session = null;
      let txActive = false;
      pragmaHook.observers.add(txPragmaObserver);

      try {
        pragmaHook.rawExec(`BEGIN ${beginMode}`);
        txActive = true;

        if (useTempTriggers) {
          pragmaHook.rawExec(`DELETE FROM ${TEMP_JOURNAL_TABLE}`);
        }
        if (useSession) {
          // ONE fresh session per transaction.
          session = db.createSession({ db: "main" });
        }

        const runBody = () => fn(txHandle);
        const userResult = client
          ? await client.withContext({ tx_id: txId, connection_id: connectionId }, runBody)
          : await runBody();

        // =====================================================================
        // BINDING D4 PRE-COMMIT EXTRACTION RULE:
        // Materialize the binary SQLite session changeset AND temp-trigger
        // journal INSIDE the transaction IMMEDIATELY BEFORE COMMIT, and close
        // the session BEFORE COMMIT so post-commit writes from other connections
        // can NEVER bleed into this transaction's evidence!
        // =====================================================================
        let rawChangeset = null;
        if (session) {
          rawChangeset = session.changeset();
          session.close();
          session = null;
        }

        let rawTriggerRows = [];
        if (useTempTriggers) {
          rawTriggerRows = pragmaHook
            .rawPrepare(
              `SELECT seq, tbl, op, old_pk_digest, new_pk_digest, changed_cols_json, old_approved_json, new_approved_json FROM ${TEMP_JOURNAL_TABLE} ORDER BY seq ASC`,
            )
            .all();
          pragmaHook.rawExec(`DELETE FROM ${TEMP_JOURNAL_TABLE}`);
        }

        // Re-check PRAGMA recursive_triggers pre-commit (in addition to live
        // pragma mutation observation during the transaction).
        const recursiveTriggersAfter =
          Number(readPragmaScalarRaw(pragmaHook.rawPrepare, "PRAGMA recursive_triggers", 0)) !== 0;
        if (!recursiveTriggersAfter) {
          recursiveTriggersEverOffInTx = true;
        }
        const recursiveTriggersReliable =
          recursiveTriggersBefore &&
          recursiveTriggersAfter &&
          !recursiveTriggersEverOffInTx &&
          !recursiveTriggersMutatedInTx;

        // Capture schema_version INSIDE the transaction before COMMIT so
        // post-commit DDL from another connection never bleeds into this tx.
        const schemaVersionAfter = Number(
          readPragmaScalarRaw(pragmaHook.rawPrepare, "PRAGMA main.schema_version", 0),
        );
        const intraTxSchemaDrift = schemaVersionAfter !== schemaVersionBefore;
        const postTxSchema = intraTxSchemaDrift ? inspectSqliteSchema(db, { mode }) : preTxSchema;
        schema = postTxSchema;

        // Preserve capture-time trigger coverage truth: tables created or altered
        // AFTER TEMP triggers were installed were NOT observed by TEMP triggers
        // during this transaction and MUST be flagged as incomplete coverage gaps.
        // Likewise, if PRAGMA recursive_triggers was off or mutated mid-tx,
        // downgrade TEMP trigger table coverage to partial.
        let txTableCoverage = postTxSchema.tableCoverage;
        let intraTxTriggerCoverageGap = false;
        if (intraTxSchemaDrift && useTempTriggers) {
          txTableCoverage = postTxSchema.tableCoverage.map((cov) => {
            const preMeta = preTxSchema.tables.get(cov.table);
            const postMeta = postTxSchema.tables.get(cov.table);
            if (!preMeta) {
              intraTxTriggerCoverageGap = true;
              if (mode === "temp_trigger") {
                return {
                  table: cov.table,
                  capture_mode: "unsupported",
                  completeness: "unsupported",
                  reason:
                    "table created during transaction after TEMP triggers were installed; writes in this transaction were not captured by TEMP triggers",
                };
              }
              return {
                ...cov,
                completeness: cov.completeness === "unsupported" ? "unsupported" : "partial",
                reason:
                  "table created during transaction after TEMP triggers were installed; TEMP triggers did not observe writes in this transaction",
              };
            }
            const colsChanged =
              postMeta &&
              (preMeta.columns.join("\0") !== postMeta.columns.join("\0") ||
                preMeta.pkColumns.join("\0") !== postMeta.pkColumns.join("\0") ||
                preMeta.hiddenRowidAlias !== postMeta.hiddenRowidAlias);
            if (colsChanged) {
              intraTxTriggerCoverageGap = true;
              return {
                ...cov,
                completeness: cov.completeness === "unsupported" ? "unsupported" : "partial",
                reason:
                  "table schema altered during transaction after TEMP triggers were installed; trigger coverage for this transaction is partial",
              };
            }
            return cov;
          });
          // Any in-tx schema drift under TEMP triggers (even beyond the 64-table
          // coverage cap or create+drop) means capture-time trigger coverage was incomplete.
          intraTxTriggerCoverageGap = true;
        }
        if (useTempTriggers && !recursiveTriggersReliable) {
          txTableCoverage = txTableCoverage.map((cov) => {
            if (cov.completeness === "complete") {
              return {
                ...cov,
                completeness: "partial",
                reason:
                  "PRAGMA recursive_triggers was disabled or modified during transaction; TEMP trigger capture is partial",
              };
            }
            return cov;
          });
        }

        if (typeof txOptions.beforeCommit === "function") {
          await txOptions.beforeCommit({
            txId,
            connectionId,
            rawChangeset,
            rawTriggerRows,
            schemaVersionBefore,
            schemaVersionAfter,
          });
        }

        // Execute COMMIT. Evidence is published ONLY AFTER confirmed COMMIT!
        try {
          if (typeof txOptions.commitExecutor === "function") {
            await txOptions.commitExecutor(db, "COMMIT");
          } else {
            pragmaHook.rawExec("COMMIT");
          }
          txActive = false;
        } catch (commitErr) {
          const durationNs = nowMonoNs() - startMonoNs;
          const endUnixNs = nowUnixNs();
          const isRollbackErr = isKnownRollbackOrConstraintError(commitErr);
          const deferredFailed = isDeferredConstraintError(commitErr);

          // Discard uncommitted changeset & trigger journal (D4).
          rawChangeset = null;
          rawTriggerRows = [];

          // Cleanly roll back any open transaction so the connection can be reused.
          if (txActive) {
            try {
              pragmaHook.rawExec("ROLLBACK");
            } catch {
              // Ignore if SQLite already terminated the transaction.
            }
            txActive = false;
          }

          const outcome = isRollbackErr ? "rolled_back" : "ambiguous_commit";
          const durability = isRollbackErr ? "rolled_back" : "unknown";
          const completeness = isRollbackErr ? "complete" : "unknown";
          const evidenceSource =
            mode === "temp_trigger"
              ? "tx_journal"
              : mode === "snapshot_diff"
                ? "snapshot_diff"
                : "sqlite_changeset";

          txCount += 1;
          lastRunId = currentRunId;
          lastKnownSchemaVersion = Number(
            readPragmaScalarRaw(pragmaHook.rawPrepare, "PRAGMA main.schema_version", 0),
          );

          if (client) {
            const emitFailure = () => {
              emitBufferedQueries(bufferedQueries, durability, txId);
              client.recordDbTx({
                engine: "sqlite",
                tx_id: txId,
                connection_id: connectionId,
                evidence_source: evidenceSource,
                durability,
                completeness,
                outcome,
                autocommit: false,
                deferred_constraint_failed: deferredFailed,
                pool_reused_connection: poolReusedConnection,
                schema_version_before: schemaVersionBefore,
                schema_version_after: lastKnownSchemaVersion,
                savepoints,
                table_coverage: txTableCoverage,
                truncated_table_coverage: postTxSchema.truncatedTableCoverage,
                statement_count: statementCount,
                affected_row_count: 0,
                duration_ns: durationNs,
                time_unix_ns: startUnixNs,
                end_unix_ns: endUnixNs >= startUnixNs ? endUnixNs : startUnixNs,
              });
            };
            client.withContext({ tx_id: txId, connection_id: connectionId }, emitFailure);
          }

          throw commitErr;
        }

        // =====================================================================
        // COMMIT CONFIRMED: From this point forward, capture/decoding/telemetry
        // MUST fail open and NEVER throw back to the caller as if COMMIT failed.
        // =====================================================================
        const durationNs = nowMonoNs() - startMonoNs;
        const endUnixNs = nowUnixNs();
        txCount += 1;
        lastRunId = currentRunId;
        lastKnownSchemaVersion = schemaVersionAfter;
        lastSchema = postTxSchema;
        if (intraTxSchemaDrift && useTempTriggers) {
          // Force trigger reinstall on next transaction for new/altered tables.
          triggersInstalledForVersion = null;
        }

        const effectiveDecoderOptions = {
          ...(defaultDecoderOptions ?? {}),
          ...(txOptions.decoderOptions && typeof txOptions.decoderOptions === "object"
            ? txOptions.decoderOptions
            : {}),
          tableSchemas: postTxSchema.tables,
        };

        let decodedChangeset = {
          format: SQLITE_CHANGESET_FORMAT,
          byteLength: rawChangeset ? rawChangeset.byteLength : 0,
          tables: [],
          changes: [],
        };
        let sessionChanges = [];
        let captureError = null;

        if (useSession && rawChangeset) {
          try {
            decodedChangeset = decodeSqliteChangeset(rawChangeset, effectiveDecoderOptions);
            sessionChanges = buildSessionChangeRecords(decodedChangeset, postTxSchema, {
              txId,
              allowRowValues,
              approvedColumnsOption,
            });
          } catch (decodeErr) {
            const safeMsg = redactErrorText(String(decodeErr?.message ?? "changeset decode failed"), {
              maxBytes: 256,
            }).text;
            captureError = {
              code:
                typeof decodeErr?.code === "string" && decodeErr.code.length > 0
                  ? decodeErr.code
                  : "CHANGESET_DECODE_ERROR",
              message: safeMsg,
            };
            sessionChanges = [];
          }
        }

        let triggerChanges = [];
        if (useTempTriggers) {
          try {
            triggerChanges = decodeTempTriggerRows(rawTriggerRows, postTxSchema, {
              txId,
              connectionId,
              recursiveTriggersEnabled: recursiveTriggersReliable,
              allowRowValues,
              approvedColumnsOption,
            });
          } catch (trigDecodeErr) {
            const safeMsg = redactErrorText(
              String(trigDecodeErr?.message ?? "trigger journal decode failed"),
              { maxBytes: 256 },
            ).text;
            if (!captureError) {
              captureError = {
                code: "TEMP_TRIGGER_DECODE_ERROR",
                message: safeMsg,
              };
            }
            triggerChanges = [];
          }
        }

        let disagreements = [];
        let disagreementSummary = null;
        if (mode === "dual") {
          if (captureError) {
            disagreementSummary = truncateUtf8Bytes(
              `capture degraded after commit (${captureError.code}): ${captureError.message}`,
              MAX_DISAGREEMENT_SUMMARY_BYTES,
            ).text;
          } else {
            const cmp = detectSessionVsTriggerDisagreements(sessionChanges, triggerChanges);
            disagreements = cmp.disagreements;
            disagreementSummary = cmp.summary;
          }
        } else if (captureError) {
          disagreementSummary = truncateUtf8Bytes(
            `sqlite_changeset capture degraded after commit (${captureError.code}): ${captureError.message}`,
            MAX_DISAGREEMENT_SUMMARY_BYTES,
          ).text;
        }
        const journalVsSessionDisagreement =
          disagreements.length > 0 || (mode === "dual" && captureError !== null);

        const txOutcome = captureError ? "committed_journal_missing" : "committed";
        const hasCoverageGap =
          txTableCoverage.some((c) => c.completeness !== "complete") ||
          postTxSchema.hasUnsupportedTablesOverall ||
          postTxSchema.hasPartialTablesOverall ||
          postTxSchema.truncatedTableCoverage;
        let txCompleteness = "complete";
        if (
          captureError ||
          intraTxTriggerCoverageGap ||
          hasCoverageGap ||
          journalVsSessionDisagreement ||
          (useTempTriggers && !recursiveTriggersReliable) ||
          sessionChanges.some((c) => c.completeness !== "complete") ||
          triggerChanges.some((c) => c.completeness !== "complete")
        ) {
          txCompleteness = "partial";
        }

        const txEvidenceSource =
          mode === "temp_trigger"
            ? "tx_journal"
            : mode === "snapshot_diff"
              ? "snapshot_diff"
              : "sqlite_changeset";
        const affectedRowCount = captureError
          ? null
          : useSession
            ? sessionChanges.length
            : triggerChanges.length;

        if (client) {
          try {
            const emitCommitted = () => {
              emitBufferedQueries(bufferedQueries, "committed", txId);

              // Publish session changes and trigger changes separately — NEVER merge!
              for (const sc of sessionChanges) {
                client.recordDbChange(sc);
              }
              for (const tc of triggerChanges) {
                client.recordDbChange(tc);
              }

              client.recordDbTx({
                engine: "sqlite",
                tx_id: txId,
                connection_id: connectionId,
                evidence_source: txEvidenceSource,
                durability: "committed",
                completeness: txCompleteness,
                outcome: txOutcome,
                autocommit: false,
                deferred_constraint_failed: false,
                pool_reused_connection: poolReusedConnection,
                schema_version_before: schemaVersionBefore,
                schema_version_after: schemaVersionAfter,
                savepoints,
                table_coverage: txTableCoverage,
                truncated_table_coverage: postTxSchema.truncatedTableCoverage,
                statement_count: statementCount,
                ...(affectedRowCount !== null ? { affected_row_count: affectedRowCount } : {}),
                duration_ns: durationNs,
                time_unix_ns: startUnixNs,
                end_unix_ns: endUnixNs >= startUnixNs ? endUnixNs : startUnixNs,
                journal_vs_session_disagreement: journalVsSessionDisagreement,
                ...(disagreementSummary ? { disagreement_summary: disagreementSummary } : {}),
              });
            };
            client.withContext({ tx_id: txId, connection_id: connectionId }, emitCommitted);
          } catch {
            // Fail-open after confirmed COMMIT: never throw telemetry errors to app code.
          }
        }

        return {
          result: userResult,
          txId,
          connectionId,
          outcome: txOutcome,
          durability: "committed",
          completeness: txCompleteness,
          captureError,
          schemaVersionBefore,
          schemaVersionAfter,
          schemaDrift: intraTxSchemaDrift,
          crossTxSchemaDrift,
          recursiveTriggersEnabled: recursiveTriggersReliable,
          recursiveTriggersBefore,
          recursiveTriggersAfter,
          recursiveTriggersMutatedInTx,
          poolReusedConnection,
          savepoints,
          tableCoverage: txTableCoverage,
          truncatedTableCoverage: postTxSchema.truncatedTableCoverage,
          hasUnsupportedTablesOverall: postTxSchema.hasUnsupportedTablesOverall,
          hasPartialTablesOverall: postTxSchema.hasPartialTablesOverall,
          sessionSkippedNoPkTables: postTxSchema.sessionSkippedNoPkTables,
          nullablePkTables: postTxSchema.nullablePkTables,
          decodedChangeset,
          sessionChanges,
          triggerChanges,
          disagreements,
          journalVsSessionDisagreement,
          disagreementSummary,
        };
      } catch (err) {
        // User callback failure path (before COMMIT was attempted).
        if (session) {
          try {
            session.close();
          } catch {
            // Ignore close failure during rollback cleanup.
          }
          session = null;
        }
        if (txActive) {
          let rolledBackCleanly = true;
          try {
            pragmaHook.rawExec("ROLLBACK");
          } catch {
            rolledBackCleanly = false;
          }
          txActive = false;

          const durationNs = nowMonoNs() - startMonoNs;
          const endUnixNs = nowUnixNs();
          const schemaVersionAfter = Number(
            readPragmaScalarRaw(pragmaHook.rawPrepare, "PRAGMA main.schema_version", 0),
          );
          txCount += 1;
          lastRunId = currentRunId;
          lastKnownSchemaVersion = schemaVersionAfter;

          const outcome = rolledBackCleanly ? "rolled_back" : "aborted";
          const evidenceSource =
            mode === "temp_trigger"
              ? "tx_journal"
              : mode === "snapshot_diff"
                ? "snapshot_diff"
                : "sqlite_changeset";

          if (client) {
            const emitRollback = () => {
              emitBufferedQueries(bufferedQueries, "rolled_back", txId);
              client.recordDbTx({
                engine: "sqlite",
                tx_id: txId,
                connection_id: connectionId,
                evidence_source: evidenceSource,
                durability: "rolled_back",
                completeness: "complete",
                outcome,
                autocommit: false,
                deferred_constraint_failed: isDeferredConstraintError(err),
                pool_reused_connection: poolReusedConnection,
                schema_version_before: schemaVersionBefore,
                schema_version_after: schemaVersionAfter,
                savepoints,
                table_coverage: schema.tableCoverage,
                truncated_table_coverage: schema.truncatedTableCoverage,
                statement_count: statementCount,
                affected_row_count: 0,
                duration_ns: durationNs,
                time_unix_ns: startUnixNs,
                end_unix_ns: endUnixNs >= startUnixNs ? endUnixNs : startUnixNs,
              });
            };
            client.withContext({ tx_id: txId, connection_id: connectionId }, emitRollback);
          }
        }
        throw err;
      } finally {
        pragmaHook.observers.delete(txPragmaObserver);
      }
    });
  }

  function captureSnapshot(snapOptions = {}) {
    return captureSqliteSnapshot(db, snapOptions);
  }

  function diffSnapshots(beforeSnap, afterSnap, diffOptions = {}) {
    const diffs = diffSqliteSnapshots(beforeSnap, afterSnap, diffOptions);
    if (client) {
      for (const d of diffs) {
        client.recordDbSnapshotDiff({
          ...d.payload,
          evidence_source: "snapshot_diff",
          durability: diffOptions.durability ?? "committed",
          completeness: d.completeness,
        });
      }
    }
    return diffs;
  }

  function verifyRowInvariant(beforeSnap, afterSnap, invOptions) {
    const res = evaluateSqliteRowInvariant(beforeSnap, afterSnap, invOptions);
    if (client) {
      client.recordCheckInvariant({
        check_name: res.check_name,
        check_kind: res.check_kind,
        target_key: res.target_key,
        outcome: res.outcome,
        before_observed: res.before_observed,
        after_observed: res.after_observed,
        before_digest: res.before_digest,
        after_digest: res.after_digest,
        reason: res.reason,
      });
    }
    return res;
  }

  function cleanupTempArtifacts() {
    if (!useTempTriggers) {
      return;
    }
    try {
      dropManagedTempTriggers(db);
      db.exec(`DROP TABLE IF EXISTS temp.${TEMP_JOURNAL_TABLE}`);
      triggersInstalledForVersion = null;
      triggersInstalledAllowValues = null;
      triggersInstalledApprovedKey = null;
    } catch {
      // Ignore cleanup errors on already-closed connections.
    }
  }

  return {
    connectionId,
    mode,
    transaction,
    inspectSchema: getSchemaAndCoverage,
    captureSnapshot,
    diffSnapshots,
    verifyRowInvariant,
    cleanupTempArtifacts,
    stats() {
      return {
        connectionId,
        mode,
        txCount,
        lastKnownSchemaVersion,
        lastRunId,
      };
    },
  };
}
