import {
  assertSafePgIdentifier,
  computePgPkDigest,
  computePgRowDigest,
  qualifyTableName,
  quoteIdent,
} from "./sql.mjs";

function inferDbValueType(val) {
  if (val === null || val === undefined) {
    return "null";
  }
  if (typeof val === "boolean") {
    return "bool";
  }
  if (typeof val === "number") {
    return Number.isInteger(val) ? "int" : "float";
  }
  if (typeof val === "bigint") {
    return "int";
  }
  if (Buffer.isBuffer(val)) {
    return "blob_digest";
  }
  if (typeof val === "object") {
    return "json";
  }
  return "text";
}

function serializeValueForDigest(val) {
  if (val === null || val === undefined) {
    return null;
  }
  if (Buffer.isBuffer(val)) {
    return val.toString("hex");
  }
  if (val instanceof Date) {
    return val.toISOString();
  }
  if (typeof val === "object") {
    return JSON.stringify(val);
  }
  return String(val);
}

/**
 * Captures an explicit row-level SHA-256 snapshot digest from real PostgreSQL 16
 * without exposing raw column values in telemetry.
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
  const pkDigest = computePgPkDigest(
    qualifiedTable,
    pkColumns,
    pkValues.map((v) => (v === null || v === undefined ? null : String(v))),
  );

  const selectCols =
    Array.isArray(columns) && columns.length > 0
      ? columns.map((c) => quoteIdent(assertSafePgIdentifier(c, "column"))).join(", ")
      : "*";

  const whereParts = pkColumns.map((c, idx) => {
    const qc = quoteIdent(assertSafePgIdentifier(c, "pkColumn"));
    return `${qc} = $${idx + 1}`;
  });

  const res = await queryable.query(
    `SELECT ${selectCols} FROM ${qSchema}.${qTable} WHERE ${whereParts.join(" AND ")}`,
    pkValues,
  );

  if (res.rows.length === 0) {
    return {
      observed: true,
      exists: false,
      table: qualifiedTable,
      primaryKeyDigest: pkDigest,
      targetKey: `${qualifiedTable}:${pkDigest}`,
      digest: null,
    };
  }

  const row = res.rows[0];
  const colSnapshots = Object.entries(row).map(([col, val]) => ({
    column: col,
    value_type: inferDbValueType(val),
    value: serializeValueForDigest(val),
  }));

  const digest = computePgRowDigest(qualifiedTable, pkDigest, colSnapshots);
  return {
    observed: true,
    exists: true,
    table: qualifiedTable,
    primaryKeyDigest: pkDigest,
    targetKey: `${qualifiedTable}:${pkDigest}`,
    digest,
  };
}

/**
 * Evaluates a before/after row invariant (`row_unchanged` or `row_changed`) and
 * emits a schema-valid `check.invariant` event through `sdk/node`.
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
  if (!beforeObserved || !afterObserved) {
    outcome = "inconclusive";
    defaultReason = "both before and after row observations are required";
  } else if (checkKind === "row_unchanged") {
    const unchanged = Boolean(before.exists) === Boolean(after.exists) && beforeDigest === afterDigest;
    outcome = unchanged ? "passed" : "failed";
    defaultReason = unchanged
      ? "before and after PostgreSQL row digests match"
      : "PostgreSQL row changed between before and after observations";
  } else if (checkKind === "row_changed") {
    const changed = Boolean(before.exists) !== Boolean(after.exists) || beforeDigest !== afterDigest;
    outcome = changed ? "passed" : "failed";
    defaultReason = changed
      ? "before and after PostgreSQL row digests differ"
      : "PostgreSQL row did not change between before and after observations";
  } else {
    outcome = "inconclusive";
    defaultReason = "generic check without explicit row comparison";
  }

  return client.recordCheckInvariant({
    check_name: checkName,
    check_kind: checkKind,
    target_key: targetKey,
    outcome,
    before_observed: beforeObserved,
    after_observed: afterObserved,
    before_digest: beforeDigest,
    after_digest: afterDigest,
    reason: reason ?? defaultReason,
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
