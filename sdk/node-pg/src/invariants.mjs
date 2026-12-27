import {
  assertSafePgIdentifier,
  computePgPkDigest,
  computePgRowDigest,
  qualifyTableName,
  quoteIdent,
} from "./sql.mjs";

const RAW_TEXT_TYPE_PARSERS = Object.freeze({
  getTypeParser: () => (val) => val,
});

function inferDbValueTypeFromPgOid(oid, rawVal) {
  if (rawVal === null || rawVal === undefined) {
    return "null";
  }
  switch (oid) {
    case 16: // bool
      return "bool";
    case 20: // int8
    case 21: // int2
    case 23: // int4
      return "int";
    case 700: // float4
    case 701: // float8
    case 1700: // numeric
      return "float";
    case 17: // bytea
      return "blob_digest";
    case 114: // json
    case 3802: // jsonb
      return "json";
    default:
      return "text";
  }
}

/**
 * Captures an explicit row-level SHA-256 snapshot digest from real PostgreSQL 16
 * using lossless raw PostgreSQL wire text (preserving microsecond timestamp
 * precision and full 64-bit integer / numeric precision) without exposing raw
 * column values in telemetry.
 */
export async function capturePgRowSnapshot(
  queryable,
  { schema = "public", table, pkColumns, pkValues, columns = null },
) {
  assertSafePgIdentifier(schema, "schema");
  assertSafePgIdentifier(table, "table");
  if (!Array.isArray(pkColumns) || pkColumns.length === 0) {
    throw new TypeError("capturePgRowSnapshot requires non-empty pkColumns");
  }
  if (!Array.isArray(pkValues) || pkValues.length !== pkColumns.length) {
    throw new TypeError("capturePgRowSnapshot requires pkValues matching pkColumns length");
  }

  const qSchema = quoteIdent(schema);
  const qTable = quoteIdent(table);
  const qualifiedTable = qualifyTableName(schema, table);
  const normalizedPkColumns = pkColumns.map((c) => assertSafePgIdentifier(c, "pkColumn"));
  const normalizedPkValues = pkValues.map((v) =>
    v === null || v === undefined ? null : String(v),
  );
  const pkDigest = computePgPkDigest(qualifiedTable, normalizedPkColumns, normalizedPkValues);

  const requestedColumns =
    Array.isArray(columns) && columns.length > 0
      ? columns.map((c) => assertSafePgIdentifier(c, "column"))
      : null;

  const selectCols = requestedColumns
    ? requestedColumns.map((c) => quoteIdent(c)).join(", ")
    : "*";

  const whereParts = normalizedPkColumns.map((c, idx) => {
    const qc = quoteIdent(c);
    return `${qc} = $${idx + 1}`;
  });

  const res = await queryable.query({
    text: `SELECT ${selectCols} FROM ${qSchema}.${qTable} WHERE ${whereParts.join(" AND ")}`,
    values: pkValues,
    types: RAW_TEXT_TYPE_PARSERS,
  });

  const projectedColumns =
    Array.isArray(res.fields) && res.fields.length > 0
      ? [...new Set(res.fields.map((f) => f.name).filter((n) => typeof n === "string" && n.length > 0))].sort()
      : requestedColumns
        ? [...new Set(requestedColumns)].sort()
        : null;

  if (res.rows.length === 0) {
    return {
      engine: "postgres",
      schema,
      table: qualifiedTable,
      pkColumns: normalizedPkColumns,
      pkValues: normalizedPkValues,
      primaryKeyDigest: pkDigest,
      columns: projectedColumns,
      observed: true,
      exists: false,
      targetKey: `${qualifiedTable}:${pkDigest}`,
      digest: null,
    };
  }

  const row = res.rows[0];
  const oidByCol = new Map();
  for (const field of res.fields ?? []) {
    if (field && typeof field.name === "string") {
      oidByCol.set(field.name, field.dataTypeID);
    }
  }
  const colSnapshots = Object.entries(row).map(([col, val]) => ({
    column: col,
    value_type: inferDbValueTypeFromPgOid(oidByCol.get(col), val),
    value: val === null || val === undefined ? null : String(val),
  }));

  const resolvedColumns =
    projectedColumns ?? [...new Set(colSnapshots.map((c) => c.column))].sort();
  const digest = computePgRowDigest(qualifiedTable, pkDigest, colSnapshots);
  return {
    engine: "postgres",
    schema,
    table: qualifiedTable,
    pkColumns: normalizedPkColumns,
    pkValues: normalizedPkValues,
    primaryKeyDigest: pkDigest,
    columns: resolvedColumns,
    observed: true,
    exists: true,
    targetKey: `${qualifiedTable}:${pkDigest}`,
    digest,
  };
}

function arraysEqualExact(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function normalizeColumnProjection(cols) {
  if (!Array.isArray(cols) || cols.length === 0) {
    return null;
  }
  const cleaned = [];
  for (const c of cols) {
    if (typeof c !== "string" || c.trim().length === 0) {
      return null;
    }
    cleaned.push(c.trim());
  }
  return [...new Set(cleaned)].sort();
}

function checkSnapshotIdentityParity(before, after) {
  const mismatches = [];

  const beforeEngine = typeof before?.engine === "string" && before.engine.length > 0 ? before.engine : null;
  const afterEngine = typeof after?.engine === "string" && after.engine.length > 0 ? after.engine : null;
  if (!beforeEngine || !afterEngine || beforeEngine !== afterEngine) {
    mismatches.push(`engine mismatch (${beforeEngine ?? "missing"} vs ${afterEngine ?? "missing"})`);
  }

  const beforeSchema = typeof before?.schema === "string" && before.schema.length > 0 ? before.schema : null;
  const afterSchema = typeof after?.schema === "string" && after.schema.length > 0 ? after.schema : null;
  if (!beforeSchema || !afterSchema || beforeSchema !== afterSchema) {
    mismatches.push(`schema mismatch (${beforeSchema ?? "missing"} vs ${afterSchema ?? "missing"})`);
  }

  const beforeTable = typeof before?.table === "string" && before.table.length > 0 ? before.table : null;
  const afterTable = typeof after?.table === "string" && after.table.length > 0 ? after.table : null;
  if (!beforeTable || !afterTable || beforeTable !== afterTable) {
    mismatches.push(`table mismatch (${beforeTable ?? "missing"} vs ${afterTable ?? "missing"})`);
  }

  const beforePkDigest =
    typeof before?.primaryKeyDigest === "string" && before.primaryKeyDigest.length > 0
      ? before.primaryKeyDigest
      : null;
  const afterPkDigest =
    typeof after?.primaryKeyDigest === "string" && after.primaryKeyDigest.length > 0
      ? after.primaryKeyDigest
      : null;
  if (!beforePkDigest || !afterPkDigest || beforePkDigest !== afterPkDigest) {
    mismatches.push("primaryKeyDigest mismatch");
  }

  if (
    typeof before?.targetKey === "string" &&
    typeof after?.targetKey === "string" &&
    before.targetKey !== after.targetKey
  ) {
    mismatches.push("targetKey mismatch");
  }

  const beforePkCols = Array.isArray(before?.pkColumns) && before.pkColumns.length > 0 ? before.pkColumns : null;
  const afterPkCols = Array.isArray(after?.pkColumns) && after.pkColumns.length > 0 ? after.pkColumns : null;
  if (!beforePkCols || !afterPkCols || !arraysEqualExact(beforePkCols, afterPkCols)) {
    mismatches.push("primary-key columns mismatch");
  }

  const beforePkVals = Array.isArray(before?.pkValues) ? before.pkValues : null;
  const afterPkVals = Array.isArray(after?.pkValues) ? after.pkValues : null;
  if (
    !beforePkVals ||
    !afterPkVals ||
    (beforePkCols && beforePkVals.length !== beforePkCols.length) ||
    !arraysEqualExact(beforePkVals, afterPkVals)
  ) {
    // Never include raw pkValues in mismatch reasons to avoid leaking row identifiers.
    mismatches.push("primary-key values identity mismatch");
  }

  const beforeCols = normalizeColumnProjection(before?.columns);
  const afterCols = normalizeColumnProjection(after?.columns);
  if (!beforeCols || !afterCols || !arraysEqualExact(beforeCols, afterCols)) {
    mismatches.push(
      `column projection mismatch (${beforeCols ? beforeCols.join(",") : "missing"} vs ${afterCols ? afterCols.join(",") : "missing"})`,
    );
  }

  return mismatches;
}

/**
 * Evaluates a before/after row invariant (`row_unchanged` or `row_changed`) and
 * emits a schema-valid `check.invariant` event through `sdk/node`.
 *
 * Enforces strict target-identity and column-projection parity between `before`
 * and `after` snapshots; any mismatch returns `outcome: "inconclusive"`.
 */
export function recordPgRowInvariant(
  client,
  { checkName, checkKind = "row_unchanged", before, after, reason = null },
) {
  const beforeObserved = Boolean(before?.observed);
  const afterObserved = Boolean(after?.observed);
  const beforeDigest = before?.digest ?? null;
  const afterDigest = after?.digest ?? null;
  const targetKey = before?.targetKey ?? after?.targetKey ?? "unknown";

  let outcome;
  let defaultReason;
  let identityMismatch = false;
  if (!beforeObserved || !afterObserved) {
    outcome = "inconclusive";
    defaultReason = "both before and after row observations are required";
  } else if (checkKind === "row_unchanged" || checkKind === "row_changed") {
    const mismatches = checkSnapshotIdentityParity(before, after);
    if (mismatches.length > 0) {
      identityMismatch = true;
      outcome = "inconclusive";
      defaultReason = `target identity mismatch (${mismatches.join("; ")}); cannot certify ${checkKind}`;
    } else if (checkKind === "row_unchanged") {
      const unchanged =
        Boolean(before.exists) === Boolean(after.exists) && beforeDigest === afterDigest;
      outcome = unchanged ? "passed" : "failed";
      defaultReason = unchanged
        ? "before and after PostgreSQL row digests match"
        : "PostgreSQL row changed between before and after observations";
    } else {
      const changed =
        Boolean(before.exists) !== Boolean(after.exists) || beforeDigest !== afterDigest;
      outcome = changed ? "passed" : "failed";
      defaultReason = changed
        ? "before and after PostgreSQL row digests differ"
        : "PostgreSQL row did not change between before and after observations";
    }
  } else {
    outcome = "inconclusive";
    defaultReason = "generic check without explicit row comparison";
  }

  const finalReason = identityMismatch
    ? reason
      ? `${defaultReason}; ${reason}`
      : defaultReason
    : (reason ?? defaultReason);

  return client.recordCheckInvariant({
    check_name: checkName,
    check_kind: checkKind,
    target_key: targetKey,
    outcome,
    before_observed: beforeObserved,
    after_observed: afterObserved,
    before_digest: beforeDigest,
    after_digest: afterDigest,
    reason: finalReason,
  });
}

/**
 * Runs `fn` bracketed by real PostgreSQL 16 before/after row snapshots and
 * records an explicit `check.invariant` proof.
 */
export async function verifyPgRowInvariant(queryable, client, spec, fn) {
  const before = await capturePgRowSnapshot(queryable, spec);
  const result = await fn();
  const after = await capturePgRowSnapshot(queryable, spec);
  const checkResult = recordPgRowInvariant(client, {
    checkName: spec.checkName ?? `${spec.table}_${spec.checkKind ?? "row_unchanged"}`,
    checkKind: spec.checkKind ?? "row_unchanged",
    before,
    after,
    reason: spec.reason ?? null,
  });
  return { result, before, after, checkResult };
}
