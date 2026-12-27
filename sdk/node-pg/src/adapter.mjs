import { generateOpaqueId } from "../../node/src/context.mjs";
import { allowsCategoryForProject } from "../../node/src/redact.mjs";
import { nowMonoNs, nowUnixNs } from "../../node/src/transport.mjs";
import {
  DEFAULT_AUDIT_SCHEMA,
  captureJournalWatermark,
  installPostgresAuditJournal,
  loadTrackedTableSet,
  readExternalConcurrentJournal,
  readTransactionJournal,
  trackPostgresTable,
} from "./journal.mjs";
import {
  assertSafePgIdentifier,
  classifySqlStatement,
  isAmbiguousCommitError,
  isCommitTagConfirmed,
  isCredentialColumnName,
  isDeferredConstraintSqlState,
  qualifyTableName,
  sanitizePgError,
} from "./sql.mjs";

function extractQueryArgs(queryTextOrConfig, values) {
  if (typeof queryTextOrConfig === "string") {
    return {
      text: queryTextOrConfig,
      values: Array.isArray(values) ? values : undefined,
      isConfigObj: false,
    };
  }
  if (queryTextOrConfig && typeof queryTextOrConfig === "object") {
    return {
      text: String(queryTextOrConfig.text ?? ""),
      values: Array.isArray(queryTextOrConfig.values) ? queryTextOrConfig.values : values,
      isConfigObj: true,
    };
  }
  return { text: "", values: undefined, isConfigObj: false };
}

function newSavepointFrame(name) {
  return {
    name,
    touchedTables: new Set(),
    coverageNotes: [],
    hasTruncate: false,
    dmlStatements: [],
    dmlRowsByTable: new Map(),
    unresolvedTableDmlRows: 0,
  };
}

function addTableDmlRows(map, table, rows) {
  if (!table || typeof rows !== "number" || rows <= 0) {
    return;
  }
  map.set(table, (map.get(table) ?? 0) + rows);
}

function isDmlCommandResult(result) {
  const cmd = String(result?.command ?? "").trim().toUpperCase();
  return cmd === "INSERT" || cmd === "UPDATE" || cmd === "DELETE" || cmd === "MERGE" || cmd === "";
}

function findInnermostSavepointIndex(frames, name) {
  for (let i = frames.length - 1; i >= 1; i -= 1) {
    if (frames[i].name === name) {
      return i;
    }
  }
  return -1;
}

function coverageSeverity(completeness) {
  if (completeness === "unsupported") return 2;
  if (completeness === "partial") return 1;
  return 0;
}

function upsertCoverage(map, entry) {
  const existing = map.get(entry.table);
  if (!existing) {
    map.set(entry.table, { ...entry });
    return;
  }
  const newSev = coverageSeverity(entry.completeness);
  const oldSev = coverageSeverity(existing.completeness);
  if (newSev >= oldSev) {
    map.set(entry.table, {
      table: entry.table,
      capture_mode:
        newSev > oldSev || existing.capture_mode === "tx_journal"
          ? entry.capture_mode
          : existing.capture_mode,
      completeness: entry.completeness,
      reason: entry.reason ?? existing.reason,
    });
  }
}

function parseAffectedRowCount(result, classification) {
  if (!result || typeof result !== "object") {
    return null;
  }
  if (typeof result.rowCount === "number" && Number.isInteger(result.rowCount) && result.rowCount >= 0) {
    return result.rowCount;
  }
  if (classification.isDml && Array.isArray(result.rows)) {
    return result.rows.length;
  }
  return null;
}

/**
 * Creates an isolated PostgreSQL 16 inspector adapter bound to a `sdk/node`
 * client and a `pg.Pool` (or individual `pg.Client` connections).
 */
export function createPostgresInspector({
  client,
  pool = null,
  auditSchema = DEFAULT_AUDIT_SCHEMA,
  hooks = {},
} = {}) {
  if (!client || typeof client.recordDbTx !== "function") {
    throw new TypeError("createPostgresInspector requires a @blood-devtools/node-sdk client");
  }
  assertSafePgIdentifier(auditSchema, "auditSchema");

  const physicalClientMeta = new WeakMap();
  let trackedTables = new Map();
  let externalCursor = { safeMinSeq: 0n, seenSeqs: new Set() };

  function getOrCreateClientMeta(rawClient) {
    let meta = physicalClientMeta.get(rawClient);
    if (!meta) {
      meta = {
        connectionId: generateOpaqueId("pgconn", 8),
        checkoutCount: 0,
      };
      physicalClientMeta.set(rawClient, meta);
    }
    return meta;
  }

  function resolveEffectiveProjectId(ctx) {
    return ctx?.project_id ?? client.config?.defaultProjectId ?? null;
  }

  function syntheticRowValuesAllowed(ctx) {
    const projectId = resolveEffectiveProjectId(ctx);
    return allowsCategoryForProject(client.config?.syntheticOptIn, "row_values", projectId);
  }

  async function install(queryable = pool) {
    if (!queryable) {
      throw new TypeError("install requires a pg pool or client");
    }
    const res = await installPostgresAuditJournal(queryable, { auditSchema });
    trackedTables = await loadTrackedTableSet(queryable, auditSchema);
    externalCursor = await captureJournalWatermark(queryable, auditSchema);
    return res;
  }

  async function trackTable(spec, queryable = pool) {
    if (!queryable) {
      throw new TypeError("trackTable requires a pg pool or client");
    }
    const res = await trackPostgresTable(queryable, {
      ...spec,
      auditSchema,
    });
    if (res.tracked) {
      trackedTables.set(res.qualifiedTable, {
        schema: res.schema,
        table: res.table,
        pkColumns: res.pkColumns,
        approvedColumns: res.approvedColumns,
      });
    }
    return res;
  }

  async function refreshTrackedTables(queryable = pool) {
    if (!queryable) {
      throw new TypeError("refreshTrackedTables requires a pg pool or client");
    }
    trackedTables = await loadTrackedTableSet(queryable, auditSchema);
    return trackedTables;
  }

  /**
   * Injects strictly transaction-local GUCs (`is_local = true`).
   * PostgreSQL resets these automatically on COMMIT, ROLLBACK, or disconnect.
   */
  async function setTransactionLocalGucs(rawClient, { txId, connectionId, ctx }) {
    const runId = ctx?.run_id ?? "";
    const reqId = ctx?.request_id ?? "";
    const allowSynth = syntheticRowValuesAllowed(ctx) ? "on" : "off";
    await rawClient.query(
      `SELECT
        set_config('bdev.tx_id', $1, true),
        set_config('bdev.run_id', $2, true),
        set_config('bdev.request_id', $3, true),
        set_config('bdev.connection_id', $4, true),
        set_config('bdev.synthetic_row_values', $5, true),
        set_config('bdev.savepoint_name', '', true)`,
      [txId, runId, reqId, connectionId, allowSynth],
    );
  }

  function emitCommittedJournalChanges({
    journalRows,
    txId,
    connectionId,
    ctx,
    dmlTargetTables,
    activeSavepointName,
  }) {
    const allowSynth = syntheticRowValuesAllowed(ctx);
    const emitted = [];

    for (const row of journalRows) {
      const qualifiedTable = qualifyTableName(row.table_schema, row.table_name);
      const triggerDepth = Number(row.trigger_depth ?? 1);
      const viaCascade =
        triggerDepth > 1 ||
        (dmlTargetTables.size > 0 && !dmlTargetTables.has(qualifiedTable));

      const rawApproved = Array.isArray(row.approved_columns)
        ? row.approved_columns.filter((c) => !isCredentialColumnName(c))
        : [];
      const valuesOmitted = !allowSynth || Boolean(row.values_omitted);
      const beforeValues = !valuesOmitted && Array.isArray(row.before_values) ? row.before_values : [];
      const afterValues = !valuesOmitted && Array.isArray(row.after_values) ? row.after_values : [];

      const eventInput = {
        engine: "postgres",
        table: qualifiedTable,
        operation: row.op,
        evidence_source: "tx_journal",
        durability: "committed",
        completeness: "complete",
        time_unix_ns: row.recorded_unix_ns ?? nowUnixNs().toString(),
        tx_id: txId,
        connection_id: connectionId,
        capture_mode: "tx_journal",
        is_net_change: false,
        primary_key_columns: Array.isArray(row.pk_columns) ? row.pk_columns : [],
        primary_key_digest: row.pk_digest,
        primary_key_changed: Boolean(row.pk_changed),
        old_primary_key_digest: row.pk_changed ? row.old_pk_digest : null,
        via_cascade_or_trigger: viaCascade,
        changed_columns: Array.isArray(row.changed_columns) ? row.changed_columns : [],
        row_count: 1,
        values_omitted: valuesOmitted || (beforeValues.length === 0 && afterValues.length === 0),
        approved_columns: valuesOmitted ? [] : rawApproved,
        before_values: valuesOmitted ? [] : beforeValues,
        after_values: valuesOmitted ? [] : afterValues,
        savepoint_name: row.bdev_savepoint ?? activeSavepointName ?? undefined,
      };

      const res = client.recordDbChange(eventInput);
      emitted.push(res);
    }

    return emitted;
  }

  /**
   * Flushes unattributed external concurrent writer rows from `tx_journal`
   * strictly OUTSIDE any active request context so the collector marks them
   * `observed_during_run` instead of falsely attributing them to an active run.
   *
   * Uses a commit-safe MVCC snapshot cursor (`safeMinSeq` + `seenSeqs`) so
   * overlapping lower-sequence transactions that commit later are never missed.
   */
  async function flushObservedExternalWrites(
    queryable = pool,
    { afterSeq = null, cursor = null } = {},
  ) {
    if (!queryable) {
      throw new TypeError("flushObservedExternalWrites requires a pg pool or client");
    }
    const useInternalCursor = cursor === null && afterSeq === null;
    const effectiveCursor =
      cursor !== null
        ? cursor
        : afterSeq !== null
          ? typeof afterSeq === "object" && "safeMinSeq" in afterSeq
            ? afterSeq
            : { safeMinSeq: BigInt(afterSeq), seenSeqs: new Set(externalCursor.seenSeqs) }
          : externalCursor;

    const { rows, nextWatermark, nextCursor } = await readExternalConcurrentJournal(queryable, {
      cursor: effectiveCursor,
      auditSchema,
    });
    if (useInternalCursor) {
      externalCursor = nextCursor;
    } else {
      for (const s of nextCursor.seenSeqs) {
        externalCursor.seenSeqs.add(s);
      }
      if (nextCursor.safeMinSeq > externalCursor.safeMinSeq) {
        externalCursor.safeMinSeq = nextCursor.safeMinSeq;
        for (const s of Array.from(externalCursor.seenSeqs)) {
          if (s <= externalCursor.safeMinSeq) {
            externalCursor.seenSeqs.delete(s);
          }
        }
      }
    }

    const emitted = [];
    for (const row of rows) {
      const qualifiedTable = qualifyTableName(row.table_schema, row.table_name);
      const extTxId = `pgxid_${String(row.pg_xid ?? row.seq).replace(/[^A-Za-z0-9._~-]/g, "_")}`;
      const extConnId = `pgpid_${String(row.backend_pid ?? row.seq).replace(/[^A-Za-z0-9._~-]/g, "_")}`;
      // Explicitly clear ALL request/run/fork/trace context fields so the event
      // is never attributed to whatever request happens to be running in ALS!
      const res = client.emitEvent({
        kind: "db.change",
        evidence_source: "tx_journal",
        durability: "committed",
        completeness: "complete",
        time_unix_ns: row.recorded_unix_ns ?? nowUnixNs().toString(),
        trace_id: null,
        span_id: null,
        parent_span_id: null,
        trace_flags: null,
        tracestate: null,
        run_id: null,
        request_id: null,
        action_id: null,
        fork_id: null,
        scenario_id: null,
        checkpoint_id: null,
        verification_id: null,
        replay_id: null,
        attempt_id: null,
        carrier_conflicts: [],
        tx_id: extTxId,
        connection_id: extConnId,
        payload: {
          engine: "postgres",
          table: qualifiedTable,
          operation: row.op,
          primary_key_digest: row.pk_digest,
          primary_key_columns: Array.isArray(row.pk_columns) ? row.pk_columns : [],
          primary_key_changed: Boolean(row.pk_changed),
          old_primary_key_digest: row.pk_changed ? row.old_pk_digest : null,
          via_cascade_or_trigger: Number(row.trigger_depth ?? 1) > 1,
          changed_columns: Array.isArray(row.changed_columns) ? row.changed_columns : [],
          row_count: 1,
          tx_id: extTxId,
          capture_mode: "tx_journal",
          is_net_change: false,
          values_omitted: true,
        },
      });
      emitted.push(res);
    }

    return {
      count: emitted.length,
      events: emitted,
      watermark: nextWatermark,
      cursor: nextCursor,
    };
  }

  /**
   * Wraps a checked-out `pg.Client` in a per-checkout instrumented facade.
   * Each checkout gets fresh isolated transaction state so a 1-connection pool
   * can NEVER leak `tx_id`, `run_id`, or broken transaction state across requests.
   */
  function wrapClient(rawClient, { poolReused = false } = {}) {
    const meta = getOrCreateClientMeta(rawClient);
    const connectionId = meta.connectionId;

    let released = false;
    let broken = false;
    let tx = null;
    let opChain = Promise.resolve();

    function enqueueOp(fn) {
      const next = opChain.then(fn, fn);
      opChain = next.then(
        () => {},
        () => {},
      );
      return next;
    }

    function createTxState({ autocommit = false } = {}) {
      return {
        txId: generateOpaqueId("tx", 10),
        autocommit,
        startUnixNs: nowUnixNs(),
        startMonoNs: nowMonoNs(),
        statementCount: 0,
        savepoints: [],
        spOrdinal: 0,
        frames: [newSavepointFrame(null)],
        abortedInTx: false,
        ctxAtStart: client.getContext(),
      };
    }

    function currentSavepointName() {
      if (!tx || tx.frames.length <= 1) {
        return null;
      }
      return tx.frames[tx.frames.length - 1].name;
    }

    function pushSavepointRecord(name, action, depth) {
      if (!tx) return;
      if (tx.savepoints.length < 64) {
        tx.savepoints.push({
          name,
          ordinal: tx.spOrdinal,
          action,
          depth,
        });
      }
      tx.spOrdinal += 1;
    }

    function recordStatementCoverageInCurrentFrame(classification) {
      if (!tx) return;
      const frame = tx.frames[tx.frames.length - 1];
      if (classification.isTruncate) {
        frame.hasTruncate = true;
        const targets =
          classification.tables.length > 0
            ? classification.tables.map((t) => t.qualified)
            : [classification.table ?? "_unknown_truncate"];
        for (const tbl of targets) {
          frame.touchedTables.add(tbl);
          frame.coverageNotes.push({
            table: tbl,
            capture_mode: "statement_only",
            completeness: "partial",
            reason: "TRUNCATE bypasses row-level audit triggers",
          });
        }
        return;
      }
      if (classification.isDdl) {
        const tbl = classification.table ?? "_schema_ddl";
        frame.touchedTables.add(tbl);
        frame.coverageNotes.push({
          table: tbl,
          capture_mode: "statement_only",
          completeness: "partial",
          reason: "DDL statement altered table schema",
        });
        return;
      }
      if (classification.isDml) {
        const targets =
          Array.isArray(classification.tables) && classification.tables.length > 0
            ? classification.tables.map((t) => t.qualified)
            : classification.table
              ? [classification.table]
              : [];

        if (targets.length === 0 || classification.unresolvedTargets) {
          frame.coverageNotes.push({
            table: "_unresolved_dml",
            capture_mode: "statement_only",
            completeness: "partial",
            reason: "modifying CTE or DML target tables could not be fully resolved",
          });
        }

        for (const tbl of targets) {
          frame.touchedTables.add(tbl);
          frame.dmlStatements.push(tbl);
          if (!trackedTables.has(tbl)) {
            frame.coverageNotes.push({
              table: tbl,
              capture_mode: "unsupported",
              completeness: "unsupported",
              reason: "table is untracked or unsupported for row-level audit triggers",
            });
          }
        }
      }
    }

    function recordDmlExpectationInCurrentFrame(classification, result, affected) {
      if (!tx || !classification.isDml) {
        return;
      }
      if (typeof affected !== "number" || !Number.isInteger(affected) || affected <= 0) {
        return;
      }
      if (!isDmlCommandResult(result)) {
        return;
      }
      const frame = tx.frames[tx.frames.length - 1];
      const targets =
        Array.isArray(classification.tables) && classification.tables.length > 0
          ? classification.tables.map((t) => t.qualified)
          : classification.table
            ? [classification.table]
            : [];

      if (targets.length === 0 || classification.unresolvedTargets) {
        frame.unresolvedTableDmlRows += affected;
        return;
      }
      if (targets.length === 1) {
        addTableDmlRows(frame.dmlRowsByTable, targets[0], affected);
        return;
      }
      // Multi-table modifying CTE: PostgreSQL only reports the outer statement's
      // rowCount. If every target is tracked, require at least that many unmatched
      // journal rows across the transaction; untracked targets are already flagged
      // in `coverageNotes`.
      if (targets.every((tbl) => trackedTables.has(tbl))) {
        frame.unresolvedTableDmlRows += affected;
      }
    }

    function collectSurvivingTxState(state) {
      const touchedTables = new Set();
      const coverageMap = new Map();
      const dmlTargetTables = new Set();
      const dmlRowsByTable = new Map();
      let unresolvedTableDmlRows = 0;
      let totalExpectedDmlRows = 0;
      let hasTruncate = false;

      for (const frame of state.frames) {
        if (frame.hasTruncate) {
          hasTruncate = true;
        }
        for (const tbl of frame.touchedTables) {
          touchedTables.add(tbl);
        }
        for (const tbl of frame.dmlStatements) {
          dmlTargetTables.add(tbl);
        }
        for (const note of frame.coverageNotes) {
          upsertCoverage(coverageMap, note);
        }
        for (const [tbl, count] of frame.dmlRowsByTable.entries()) {
          addTableDmlRows(dmlRowsByTable, tbl, count);
          totalExpectedDmlRows += count;
        }
        unresolvedTableDmlRows += frame.unresolvedTableDmlRows;
        totalExpectedDmlRows += frame.unresolvedTableDmlRows;
      }
      return {
        touchedTables,
        coverageMap,
        dmlTargetTables,
        dmlRowsByTable,
        unresolvedTableDmlRows,
        totalExpectedDmlRows,
        hasTruncate,
      };
    }

    async function readJournalWithHook(txId, { inChainedTx = false } = {}) {
      // Always read via the already checked-out idle `rawClient` right after
      // COMMIT so a max:1 pool can never deadlock waiting for a second checkout.
      // When reading inside a newly opened chained transaction, guard with an
      // internal savepoint so a journal-read SQL error never aborts the new tx.
      const defaultRead = () =>
        readTransactionJournal(rawClient, {
          txId,
          auditSchema,
        });
      const runRead = () => {
        if (typeof hooks.onReadJournal === "function") {
          return hooks.onReadJournal({
            txId,
            connectionId,
            pgClient: rawClient,
            defaultRead,
          });
        }
        return defaultRead();
      };

      if (!inChainedTx) {
        return runRead();
      }
      await rawClient.query("SAVEPOINT _bdev_internal_jread");
      try {
        const res = await runRead();
        await rawClient.query("RELEASE SAVEPOINT _bdev_internal_jread");
        return res;
      } catch (err) {
        try {
          await rawClient.query("ROLLBACK TO SAVEPOINT _bdev_internal_jread");
          await rawClient.query("RELEASE SAVEPOINT _bdev_internal_jread");
        } catch {
          broken = true;
        }
        throw err;
      }
    }

    function finalizeTxWithoutCommit(
      state,
      { outcome, durability, deferredConstraintFailed = false, completeness = "complete", reason = null },
    ) {
      const endUnixNs = nowUnixNs();
      const durNs = nowMonoNs() - state.startMonoNs;
      const { coverageMap, hasTruncate } = collectSurvivingTxState(state);
      const tableCoverage = Array.from(coverageMap.values()).slice(0, 64);

      const txEvent = client.recordDbTx({
        engine: "postgres",
        tx_id: state.txId,
        connection_id: connectionId,
        evidence_source: "tx_journal",
        durability,
        completeness,
        time_unix_ns: state.startUnixNs,
        end_unix_ns: endUnixNs >= state.startUnixNs ? endUnixNs : state.startUnixNs,
        duration_ns: durNs >= 0n ? durNs : 0n,
        outcome,
        autocommit: state.autocommit,
        deferred_constraint_failed: deferredConstraintFailed,
        pool_reused_connection: poolReused,
        savepoints: state.savepoints,
        table_coverage: tableCoverage,
        truncated_table_coverage: coverageMap.size > 64,
        statement_count: state.statementCount,
        affected_row_count: 0,
        has_truncate: hasTruncate,
        journal_vs_session_disagreement: false,
        disagreement_summary: reason ?? undefined,
      });

      return { txEvent, changeEvents: [] };
    }

    async function finalizeConfirmedCommit(state, { inChainedTx = false } = {}) {
      const endUnixNs = nowUnixNs();
      const durNs = nowMonoNs() - state.startMonoNs;
      const {
        touchedTables,
        coverageMap,
        dmlTargetTables,
        dmlRowsByTable,
        unresolvedTableDmlRows,
        totalExpectedDmlRows,
        hasTruncate: stmtHasTruncate,
      } = collectSurvivingTxState(state);

      let journalRows = [];
      let journalTruncates = [];
      let journalReadFailed = false;
      let journalErrMsg = null;

      try {
        const fetched = await readJournalWithHook(state.txId, { inChainedTx });
        journalRows = fetched?.rows ?? [];
        journalTruncates = fetched?.truncates ?? [];
      } catch (err) {
        journalReadFailed = true;
        journalErrMsg = sanitizePgError(err).messageRedacted;
      }

      let hasTruncate = stmtHasTruncate || journalTruncates.length > 0;
      for (const tr of journalTruncates) {
        const tbl = qualifyTableName(tr.table_schema, tr.table_name);
        upsertCoverage(coverageMap, {
          table: tbl,
          capture_mode: "statement_only",
          completeness: "partial",
          reason: "TRUNCATE bypasses row-level audit triggers",
        });
      }

      if (journalReadFailed) {
        if (touchedTables.size === 0) {
          upsertCoverage(coverageMap, {
            table: "_tx_journal",
            capture_mode: "tx_journal",
            completeness: "partial",
            reason: `journal retrieval failed after confirmed commit: ${journalErrMsg}`,
          });
        } else {
          for (const tbl of touchedTables) {
            upsertCoverage(coverageMap, {
              table: tbl,
              capture_mode: "tx_journal",
              completeness: "partial",
              reason: `journal retrieval failed after confirmed commit: ${journalErrMsg}`,
            });
          }
        }

        const tableCoverage = Array.from(coverageMap.values()).slice(0, 64);
        const txEvent = client.recordDbTx({
          engine: "postgres",
          tx_id: state.txId,
          connection_id: connectionId,
          evidence_source: "tx_journal",
          durability: "committed",
          completeness: "partial",
          time_unix_ns: state.startUnixNs,
          end_unix_ns: endUnixNs >= state.startUnixNs ? endUnixNs : state.startUnixNs,
          duration_ns: durNs >= 0n ? durNs : 0n,
          outcome: "committed_journal_missing",
          autocommit: state.autocommit,
          deferred_constraint_failed: false,
          pool_reused_connection: poolReused,
          savepoints: state.savepoints,
          table_coverage: tableCoverage,
          truncated_table_coverage: coverageMap.size > 64,
          statement_count: state.statementCount,
          affected_row_count: totalExpectedDmlRows,
          has_truncate: hasTruncate,
          journal_vs_session_disagreement: true,
          disagreement_summary: `committed transaction missing journal evidence: ${journalErrMsg}`,
        });
        return { txEvent, changeEvents: [] };
      }

      const journalCountByTable = new Map();
      for (const row of journalRows) {
        const tbl = qualifyTableName(row.table_schema, row.table_name);
        journalCountByTable.set(tbl, (journalCountByTable.get(tbl) ?? 0) + 1);
        upsertCoverage(coverageMap, {
          table: tbl,
          capture_mode: "tx_journal",
          completeness: "complete",
          reason: null,
        });
      }

      let hasCoverageGaps = hasTruncate;
      for (const cov of coverageMap.values()) {
        if (cov.completeness !== "complete") {
          hasCoverageGaps = true;
        }
      }

      // Per-table surviving DML reconciliation against pre-fold journal rows:
      // detects mixed-table silent trigger loss (e.g. disabled trigger on one
      // tracked table while another tracked table recorded rows) while never
      // false-positive flagging savepoint-rolled-back DML or FK cascades.
      let journalDisagreement = false;
      const disagreementParts = [];
      let consumedJournalRows = 0;

      for (const [tbl, expectedRows] of dmlRowsByTable.entries()) {
        if (expectedRows <= 0) {
          continue;
        }
        const existingCov = coverageMap.get(tbl);
        if (existingCov && existingCov.completeness === "unsupported") {
          continue;
        }
        const actualRows = journalCountByTable.get(tbl) ?? 0;
        consumedJournalRows += Math.min(actualRows, expectedRows);
        if (actualRows === 0 || actualRows < expectedRows) {
          journalDisagreement = true;
          hasCoverageGaps = true;
          const msg = `missing_journal: session reported ${expectedRows} affected DML rows for ${tbl}, but tx_journal returned ${actualRows} entries`;
          upsertCoverage(coverageMap, {
            table: tbl,
            capture_mode: "tx_journal",
            completeness: "partial",
            reason: msg,
          });
          disagreementParts.push(msg);
        }
      }

      if (unresolvedTableDmlRows > 0) {
        const surplusJournalRows = Math.max(0, journalRows.length - consumedJournalRows);
        if (surplusJournalRows < unresolvedTableDmlRows) {
          journalDisagreement = true;
          hasCoverageGaps = true;
          const msg = `missing_journal: session reported ${unresolvedTableDmlRows} affected DML rows with unresolved target table, but tx_journal returned ${surplusJournalRows} unmatched entries`;
          upsertCoverage(coverageMap, {
            table: "_unresolved_dml",
            capture_mode: "tx_journal",
            completeness: "partial",
            reason: msg,
          });
          disagreementParts.push(msg);
        }
      }

      const disagreementSummary =
        disagreementParts.length > 0 ? disagreementParts.join("; ").slice(0, 512) : undefined;

      const tableCoverage = Array.from(coverageMap.values()).slice(0, 64);
      const completeness = hasCoverageGaps
        ? "partial"
        : coverageMap.size > 64
          ? "truncated"
          : "complete";

      const txEvent = client.recordDbTx({
        engine: "postgres",
        tx_id: state.txId,
        connection_id: connectionId,
        evidence_source: "tx_journal",
        durability: "committed",
        completeness,
        time_unix_ns: state.startUnixNs,
        end_unix_ns: endUnixNs >= state.startUnixNs ? endUnixNs : state.startUnixNs,
        duration_ns: durNs >= 0n ? durNs : 0n,
        outcome: "committed",
        autocommit: state.autocommit,
        deferred_constraint_failed: false,
        pool_reused_connection: poolReused,
        savepoints: state.savepoints,
        table_coverage: tableCoverage,
        truncated_table_coverage: coverageMap.size > 64,
        statement_count: state.statementCount,
        affected_row_count: journalRows.length,
        has_truncate: hasTruncate,
        journal_vs_session_disagreement: journalDisagreement,
        disagreement_summary: disagreementSummary,
      });

      const changeEvents = emitCommittedJournalChanges({
        journalRows,
        txId: state.txId,
        connectionId,
        ctx: client.getContext() ?? state.ctxAtStart,
        dmlTargetTables,
        activeSavepointName: null,
      });

      return { txEvent, changeEvents };
    }

    async function executeAutocommitMutation(queryTextOrConfig, values, classification) {
      const state = createTxState({ autocommit: true });
      const activeCtx = client.getContext() ?? state.ctxAtStart;
      const startUnix = nowUnixNs();
      const startMono = nowMonoNs();
      state.statementCount = 1;
      let begun = false;
      let finalized = false;
      tx = state;

      try {
        await rawClient.query("BEGIN");
        begun = true;
        await setTransactionLocalGucs(rawClient, {
          txId: state.txId,
          connectionId,
          ctx: activeCtx,
        });

        let result;
        try {
          result =
            values !== undefined
              ? await rawClient.query(queryTextOrConfig, values)
              : await rawClient.query(queryTextOrConfig);
        } catch (stmtErr) {
          const endUnix = nowUnixNs();
          const durNs = nowMonoNs() - startMono;
          const cleanErr = sanitizePgError(stmtErr);
          client.recordDbQuery({
            engine: "postgres",
            operation: classification.operation,
            statement_fingerprint: classification.fingerprint,
            params_omitted: true,
            table: classification.table,
            tx_id: state.txId,
            connection_id: connectionId,
            autocommit: true,
            statement_only: classification.isTruncate || classification.isDdl,
            is_truncate: classification.isTruncate,
            time_unix_ns: startUnix,
            end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
            duration_ns: durNs >= 0n ? durNs : 0n,
            durability: "rolled_back",
            error_code: cleanErr.code,
            error_message_redacted: cleanErr.messageRedacted,
          });
          try {
            await rawClient.query("ROLLBACK");
          } catch {
            broken = true;
          }
          finalizeTxWithoutCommit(state, {
            outcome: "aborted",
            durability: "rolled_back",
          });
          finalized = true;
          throw stmtErr;
        }

        const affected = parseAffectedRowCount(result, classification) ?? 0;
        recordStatementCoverageInCurrentFrame(classification);
        recordDmlExpectationInCurrentFrame(classification, result, affected);

        if (typeof hooks.onBeforeCommit === "function") {
          await hooks.onBeforeCommit({
            txId: state.txId,
            connectionId,
            pgClient: rawClient,
          });
        }

        let commitRes;
        try {
          commitRes = await rawClient.query("COMMIT");
        } catch (commitErr) {
          const endUnix = nowUnixNs();
          const durNs = nowMonoNs() - startMono;
          const cleanErr = sanitizePgError(commitErr);
          const ambiguous = isAmbiguousCommitError(commitErr);
          const deferred = isDeferredConstraintSqlState(commitErr?.code);
          if (ambiguous) {
            broken = true;
          }
          client.recordDbQuery({
            engine: "postgres",
            operation: classification.operation,
            statement_fingerprint: classification.fingerprint,
            params_omitted: true,
            table: classification.table,
            row_count: affected,
            tx_id: state.txId,
            connection_id: connectionId,
            autocommit: true,
            statement_only: classification.isTruncate || classification.isDdl,
            is_truncate: classification.isTruncate,
            time_unix_ns: startUnix,
            end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
            duration_ns: durNs >= 0n ? durNs : 0n,
            durability: ambiguous ? "unknown" : "rolled_back",
            error_code: cleanErr.code,
            error_message_redacted: cleanErr.messageRedacted,
          });
          finalizeTxWithoutCommit(state, {
            outcome: ambiguous ? "ambiguous_commit" : deferred ? "rolled_back" : "aborted",
            durability: ambiguous ? "unknown" : "rolled_back",
            deferredConstraintFailed: deferred,
            completeness: ambiguous ? "partial" : "complete",
            reason: ambiguous ? cleanErr.messageRedacted : null,
          });
          finalized = true;
          throw commitErr;
        }

        const endUnix = nowUnixNs();
        const durNs = nowMonoNs() - startMono;
        const confirmed = isCommitTagConfirmed(commitRes);
        client.recordDbQuery({
          engine: "postgres",
          operation: classification.operation,
          statement_fingerprint: classification.fingerprint,
          params_omitted: true,
          table: classification.table,
          row_count: affected,
          tx_id: state.txId,
          connection_id: connectionId,
          autocommit: true,
          statement_only: classification.isTruncate || classification.isDdl,
          is_truncate: classification.isTruncate,
          time_unix_ns: startUnix,
          end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
          duration_ns: durNs >= 0n ? durNs : 0n,
          durability: confirmed ? "committed" : "rolled_back",
        });

        if (!confirmed) {
          finalizeTxWithoutCommit(state, {
            outcome: "rolled_back",
            durability: "rolled_back",
          });
        } else {
          await finalizeConfirmedCommit(state);
        }
        finalized = true;

        return result;
      } catch (err) {
        if (begun && !finalized) {
          const cleanErr = sanitizePgError(err);
          const ambiguous = isAmbiguousCommitError(err);
          if (ambiguous) {
            broken = true;
          } else {
            try {
              await rawClient.query("ROLLBACK");
            } catch {
              broken = true;
            }
          }
          finalizeTxWithoutCommit(state, {
            outcome: ambiguous ? "ambiguous_commit" : "aborted",
            durability: ambiguous ? "unknown" : "rolled_back",
            completeness: ambiguous ? "partial" : "complete",
            reason: cleanErr.messageRedacted,
          });
          finalized = true;
        }
        throw err;
      } finally {
        tx = null;
      }
    }

    async function executeQuerySerialized(queryTextOrConfig, values) {
      if (released) {
        throw new Error("Cannot query an already released instrumented PostgreSQL client");
      }
      const { text } = extractQueryArgs(queryTextOrConfig, values);
      const classification = classifySqlStatement(text);

      // Case 1: BEGIN / START TRANSACTION
      if (classification.txAction === "begin") {
        const startUnix = nowUnixNs();
        const startMono = nowMonoNs();
        const res =
          values !== undefined
            ? await rawClient.query(queryTextOrConfig, values)
            : await rawClient.query(queryTextOrConfig);
        if (tx === null) {
          tx = createTxState({ autocommit: false });
          await setTransactionLocalGucs(rawClient, {
            txId: tx.txId,
            connectionId,
            ctx: client.getContext() ?? tx.ctxAtStart,
          });
        }
        tx.statementCount += 1;
        const endUnix = nowUnixNs();
        client.recordDbQuery({
          engine: "postgres",
          operation: "tx_control",
          statement_fingerprint: classification.fingerprint,
          params_omitted: true,
          tx_id: tx.txId,
          connection_id: connectionId,
          autocommit: false,
          time_unix_ns: startUnix,
          end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
          duration_ns: nowMonoNs() - startMono,
          durability: "unknown",
        });
        return res;
      }

      // Case 2: COMMIT / END (including COMMIT AND CHAIN / END AND CHAIN) inside active tx
      if (classification.txAction === "commit" && tx !== null) {
        const state = tx;
        const chained = Boolean(classification.txChain);
        state.statementCount += 1;
        const startUnix = nowUnixNs();
        const startMono = nowMonoNs();
        let commitQuerySent = false;

        try {
          if (typeof hooks.onBeforeCommit === "function") {
            await hooks.onBeforeCommit({
              txId: state.txId,
              connectionId,
              pgClient: rawClient,
            });
          }
          commitQuerySent = true;
          const res =
            values !== undefined
              ? await rawClient.query(queryTextOrConfig, values)
              : await rawClient.query(queryTextOrConfig);
          const endUnix = nowUnixNs();
          const durNs = nowMonoNs() - startMono;
          const confirmed = isCommitTagConfirmed(res);

          client.recordDbQuery({
            engine: "postgres",
            operation: "tx_control",
            statement_fingerprint: classification.fingerprint,
            params_omitted: true,
            tx_id: state.txId,
            connection_id: connectionId,
            autocommit: false,
            time_unix_ns: startUnix,
            end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
            duration_ns: durNs >= 0n ? durNs : 0n,
            durability: confirmed ? "committed" : "rolled_back",
          });

          // In PostgreSQL 16, when COMMIT/END AND CHAIN resolves without error
          // (whether tag COMMIT or tag ROLLBACK on an aborted tx), PostgreSQL has
          // ALREADY started a fresh chained transaction on `rawClient`.
          const nextTx = chained ? createTxState({ autocommit: false }) : null;
          tx = nextTx;
          if (!confirmed) {
            // PostgreSQL returned command tag ROLLBACK on COMMIT (e.g. aborted tx)!
            finalizeTxWithoutCommit(state, {
              outcome: "rolled_back",
              durability: "rolled_back",
            });
          } else {
            await finalizeConfirmedCommit(state, { inChainedTx: chained });
          }

          if (chained && nextTx !== null) {
            try {
              await setTransactionLocalGucs(rawClient, {
                txId: nextTx.txId,
                connectionId,
                ctx: client.getContext() ?? nextTx.ctxAtStart,
              });
            } catch (gucErr) {
              broken = true;
              throw gucErr;
            }
          }
          return res;
        } catch (err) {
          // If the chained GUC initialization failed AFTER COMMIT AND CHAIN already
          // succeeded and finalized `state`, preserve `tx` so release() rolls back
          // or discards the newly opened chained transaction cleanly.
          if (tx !== null && tx !== state) {
            throw err;
          }
          const endUnix = nowUnixNs();
          const durNs = nowMonoNs() - startMono;
          const cleanErr = sanitizePgError(err);
          const ambiguous = isAmbiguousCommitError(err);
          const deferred = isDeferredConstraintSqlState(err?.code);
          if (ambiguous) {
            broken = true;
          } else if (!commitQuerySent) {
            try {
              await rawClient.query("ROLLBACK");
            } catch {
              broken = true;
            }
          }

          client.recordDbQuery({
            engine: "postgres",
            operation: "tx_control",
            statement_fingerprint: classification.fingerprint,
            params_omitted: true,
            tx_id: state.txId,
            connection_id: connectionId,
            autocommit: false,
            time_unix_ns: startUnix,
            end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
            duration_ns: durNs >= 0n ? durNs : 0n,
            durability: ambiguous ? "unknown" : "rolled_back",
            error_code: cleanErr.code,
            error_message_redacted: cleanErr.messageRedacted,
          });

          // When COMMIT/END AND CHAIN throws (e.g. deferred constraint failure),
          // PostgreSQL rolls back and does NOT open a chained transaction.
          tx = null;
          finalizeTxWithoutCommit(state, {
            outcome: ambiguous ? "ambiguous_commit" : deferred ? "rolled_back" : "aborted",
            durability: ambiguous ? "unknown" : "rolled_back",
            deferredConstraintFailed: deferred,
            completeness: ambiguous ? "partial" : "complete",
            reason: ambiguous ? cleanErr.messageRedacted : null,
          });
          throw err;
        }
      }

      // Case 3: ROLLBACK / ABORT (including ROLLBACK AND CHAIN / ABORT AND CHAIN)
      if (classification.txAction === "rollback" && tx !== null) {
        const state = tx;
        const chained = Boolean(classification.txChain);
        state.statementCount += 1;
        const startUnix = nowUnixNs();
        const startMono = nowMonoNs();
        try {
          const res =
            values !== undefined
              ? await rawClient.query(queryTextOrConfig, values)
              : await rawClient.query(queryTextOrConfig);
          const endUnix = nowUnixNs();
          client.recordDbQuery({
            engine: "postgres",
            operation: "tx_control",
            statement_fingerprint: classification.fingerprint,
            params_omitted: true,
            tx_id: state.txId,
            connection_id: connectionId,
            autocommit: false,
            time_unix_ns: startUnix,
            end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
            duration_ns: nowMonoNs() - startMono,
            durability: "rolled_back",
          });

          // When ROLLBACK/ABORT AND CHAIN succeeds, PostgreSQL has ALREADY opened a
          // fresh chained transaction on `rawClient` without a second BEGIN.
          const nextTx = chained ? createTxState({ autocommit: false }) : null;
          tx = nextTx;
          finalizeTxWithoutCommit(state, {
            outcome: "rolled_back",
            durability: "rolled_back",
          });

          if (chained && nextTx !== null) {
            try {
              await setTransactionLocalGucs(rawClient, {
                txId: nextTx.txId,
                connectionId,
                ctx: client.getContext() ?? nextTx.ctxAtStart,
              });
            } catch (gucErr) {
              broken = true;
              throw gucErr;
            }
          }
          return res;
        } catch (err) {
          if (tx !== null && tx !== state) {
            throw err;
          }
          broken = true;
          tx = null;
          finalizeTxWithoutCommit(state, {
            outcome: "aborted",
            durability: "rolled_back",
          });
          throw err;
        }
      }

      // Case 4: SAVEPOINT / ROLLBACK TO SAVEPOINT / RELEASE SAVEPOINT inside tx
      if (
        tx !== null &&
        (classification.txAction === "savepoint" ||
          classification.txAction === "rollback_to" ||
          classification.txAction === "release")
      ) {
        const startUnix = nowUnixNs();
        const startMono = nowMonoNs();
        tx.statementCount += 1;
        const spName = classification.savepointName;
        let res;
        try {
          res =
            values !== undefined
              ? await rawClient.query(queryTextOrConfig, values)
              : await rawClient.query(queryTextOrConfig);
        } catch (spErr) {
          const endUnix = nowUnixNs();
          const cleanErr = sanitizePgError(spErr);
          tx.abortedInTx = true;
          client.recordDbQuery({
            engine: "postgres",
            operation: "tx_control",
            statement_fingerprint: classification.fingerprint,
            params_omitted: true,
            tx_id: tx.txId,
            connection_id: connectionId,
            savepoint_name: spName,
            autocommit: false,
            time_unix_ns: startUnix,
            end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
            duration_ns: nowMonoNs() - startMono,
            durability: "rolled_back",
            error_code: cleanErr.code,
            error_message_redacted: cleanErr.messageRedacted,
          });
          throw spErr;
        }
        if (classification.txAction === "savepoint") {
          tx.frames.push(newSavepointFrame(spName));
          pushSavepointRecord(spName, "savepoint", tx.frames.length - 1);
          await rawClient.query("SELECT set_config('bdev.savepoint_name', $1, true)", [spName]);
        } else if (classification.txAction === "rollback_to") {
          const idx = findInnermostSavepointIndex(tx.frames, spName);
          if (idx >= 1) {
            tx.frames.splice(idx + 1);
            tx.frames[idx] = newSavepointFrame(tx.frames[idx].name);
            pushSavepointRecord(spName, "rollback_to", idx);
            tx.abortedInTx = false;
            await rawClient.query("SELECT set_config('bdev.savepoint_name', $1, true)", [
              tx.frames[idx].name ?? "",
            ]);
          }
        } else if (classification.txAction === "release") {
          const idx = findInnermostSavepointIndex(tx.frames, spName);
          if (idx >= 1) {
            const parent = tx.frames[idx - 1];
            for (let i = idx; i < tx.frames.length; i += 1) {
              const f = tx.frames[i];
              if (f.hasTruncate) parent.hasTruncate = true;
              for (const t of f.touchedTables) parent.touchedTables.add(t);
              for (const d of f.dmlStatements) parent.dmlStatements.push(d);
              for (const n of f.coverageNotes) parent.coverageNotes.push(n);
              for (const [tbl, rows] of f.dmlRowsByTable.entries()) {
                addTableDmlRows(parent.dmlRowsByTable, tbl, rows);
              }
              parent.unresolvedTableDmlRows += f.unresolvedTableDmlRows;
            }
            tx.frames.splice(idx);
            pushSavepointRecord(spName, "release", tx.frames.length - 1);
            await rawClient.query("SELECT set_config('bdev.savepoint_name', $1, true)", [
              currentSavepointName() ?? "",
            ]);
          }
        }

        const endUnix = nowUnixNs();
        client.recordDbQuery({
          engine: "postgres",
          operation: "tx_control",
          statement_fingerprint: classification.fingerprint,
          params_omitted: true,
          tx_id: tx.txId,
          connection_id: connectionId,
          savepoint_name: spName,
          autocommit: false,
          time_unix_ns: startUnix,
          end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
          duration_ns: nowMonoNs() - startMono,
          durability: "unknown",
        });
        return res;
      }

      // Case 5: Statement inside active explicit transaction
      if (tx !== null) {
        tx.statementCount += 1;
        const startUnix = nowUnixNs();
        const startMono = nowMonoNs();
        const spName = currentSavepointName();
        try {
          const res =
            values !== undefined
              ? await rawClient.query(queryTextOrConfig, values)
              : await rawClient.query(queryTextOrConfig);
          const endUnix = nowUnixNs();
          const affected = parseAffectedRowCount(res, classification);
          recordStatementCoverageInCurrentFrame(classification);
          recordDmlExpectationInCurrentFrame(classification, res, affected);
          client.recordDbQuery({
            engine: "postgres",
            operation: classification.operation,
            statement_fingerprint: classification.fingerprint,
            params_omitted: true,
            table: classification.table,
            row_count: affected,
            tx_id: tx.txId,
            connection_id: connectionId,
            savepoint_name: spName,
            autocommit: false,
            statement_only: classification.isTruncate || classification.isDdl,
            is_truncate: classification.isTruncate,
            time_unix_ns: startUnix,
            end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
            duration_ns: nowMonoNs() - startMono,
            durability: "unknown",
          });
          return res;
        } catch (err) {
          const endUnix = nowUnixNs();
          const cleanErr = sanitizePgError(err);
          tx.abortedInTx = true;
          client.recordDbQuery({
            engine: "postgres",
            operation: classification.operation,
            statement_fingerprint: classification.fingerprint,
            params_omitted: true,
            table: classification.table,
            tx_id: tx.txId,
            connection_id: connectionId,
            savepoint_name: spName,
            autocommit: false,
            statement_only: classification.isTruncate || classification.isDdl,
            is_truncate: classification.isTruncate,
            time_unix_ns: startUnix,
            end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
            duration_ns: nowMonoNs() - startMono,
            durability: "rolled_back",
            error_code: cleanErr.code,
            error_message_redacted: cleanErr.messageRedacted,
          });
          throw err;
        }
      }

      // Case 6: Autocommit DML / TRUNCATE / transactional DDL outside BEGIN
      if (
        (classification.isDml || classification.isTruncate) &&
        !classification.nonTransactional
      ) {
        return executeAutocommitMutation(queryTextOrConfig, values, classification);
      }

      // Case 7: Autocommit SELECT / DDL / other statement
      const startUnix = nowUnixNs();
      const startMono = nowMonoNs();
      try {
        const res =
          values !== undefined
            ? await rawClient.query(queryTextOrConfig, values)
            : await rawClient.query(queryTextOrConfig);
        const endUnix = nowUnixNs();
        const rowCount = parseAffectedRowCount(res, classification);
        client.recordDbQuery({
          engine: "postgres",
          operation: classification.operation,
          statement_fingerprint: classification.fingerprint,
          params_omitted: true,
          table: classification.table,
          row_count: rowCount,
          connection_id: connectionId,
          autocommit: true,
          statement_only: classification.isDdl || classification.isTruncate,
          is_truncate: classification.isTruncate,
          time_unix_ns: startUnix,
          end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
          duration_ns: nowMonoNs() - startMono,
          durability: classification.isDdl ? "committed" : "unknown",
        });
        return res;
      } catch (err) {
        const endUnix = nowUnixNs();
        const cleanErr = sanitizePgError(err);
        client.recordDbQuery({
          engine: "postgres",
          operation: classification.operation,
          statement_fingerprint: classification.fingerprint,
          params_omitted: true,
          table: classification.table,
          connection_id: connectionId,
          autocommit: true,
          statement_only: classification.isDdl || classification.isTruncate,
          is_truncate: classification.isTruncate,
          time_unix_ns: startUnix,
          end_unix_ns: endUnix >= startUnix ? endUnix : startUnix,
          duration_ns: nowMonoNs() - startMono,
          durability: "rolled_back",
          error_code: cleanErr.code,
          error_message_redacted: cleanErr.messageRedacted,
        });
        throw err;
      }
    }

    function query(queryTextOrConfig, values) {
      return enqueueOp(() => executeQuerySerialized(queryTextOrConfig, values));
    }

    async function releaseSerialized(releaseErr) {
      if (released) {
        return;
      }
      released = true;
      let discardErr = releaseErr ?? null;

      if (tx !== null) {
        const dangling = tx;
        tx = null;
        try {
          await rawClient.query("ROLLBACK");
        } catch (rbErr) {
          broken = true;
          discardErr = discardErr ?? rbErr;
        }
        finalizeTxWithoutCommit(dangling, {
          outcome: "aborted",
          durability: "rolled_back",
          reason: "connection released before transaction completed",
        });
      }

      if (broken && !discardErr) {
        discardErr = new Error("bdev: discarding broken PostgreSQL connection from pool");
      }

      if (typeof rawClient.release === "function") {
        // Passing an Error / truthy value to pg.PoolClient.release(err) destroys
        // the physical connection so a broken/dirty socket is NEVER reused!
        rawClient.release(discardErr ? discardErr : undefined);
      }
    }

    function release(releaseErr) {
      return enqueueOp(() => releaseSerialized(releaseErr));
    }

    return {
      connectionId,
      poolReused,
      rawClient,
      query,
      release,
      markBroken() {
        broken = true;
      },
      isBroken() {
        return broken;
      },
      currentTxId() {
        return tx?.txId ?? null;
      },
    };
  }

  async function connect(targetPool = pool) {
    if (!targetPool || typeof targetPool.connect !== "function") {
      throw new TypeError("connect requires a pg.Pool");
    }
    const rawClient = await targetPool.connect();
    const meta = getOrCreateClientMeta(rawClient);
    meta.checkoutCount += 1;
    return wrapClient(rawClient, { poolReused: meta.checkoutCount > 1 });
  }

  async function query(queryTextOrConfig, values, targetPool = pool) {
    const conn = await connect(targetPool);
    let errToDiscard = null;
    try {
      return await conn.query(queryTextOrConfig, values);
    } catch (err) {
      if (conn.isBroken()) {
        errToDiscard = err;
      }
      throw err;
    } finally {
      await conn.release(errToDiscard);
    }
  }

  async function withTransaction(fn, targetPool = pool) {
    const conn = await connect(targetPool);
    let errToDiscard = null;
    try {
      await conn.query("BEGIN");
      const out = await fn(conn);
      if (conn.currentTxId() !== null) {
        await conn.query("COMMIT");
      }
      return out;
    } catch (err) {
      if (conn.currentTxId() !== null) {
        try {
          await conn.query("ROLLBACK");
        } catch (rbErr) {
          conn.markBroken();
          errToDiscard = rbErr;
        }
      }
      if (conn.isBroken()) {
        errToDiscard = errToDiscard ?? err;
      }
      throw err;
    } finally {
      await conn.release(errToDiscard);
    }
  }

  return {
    auditSchema,
    install,
    trackTable,
    refreshTrackedTables,
    wrapClient,
    connect,
    query,
    withTransaction,
    captureJournalWatermark: (q = pool) => captureJournalWatermark(q, auditSchema),
    flushObservedExternalWrites,
    getTrackedTables: () => new Map(trackedTables),
  };
}
