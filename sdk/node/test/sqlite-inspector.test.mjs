import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { createDevToolsClient } from "../src/client.mjs";
import {
  SQLITE_CHANGESET_FORMAT,
  SQLITE_HEADER_CHANGESET,
  SQLITE_OP_INSERT,
  SQLITE_OP_UPDATE,
  SQLITE_PATCHSET_FORMAT,
  SQLITE_VAL_INTEGER,
  SQLITE_VAL_NULL,
  SQLITE_VAL_TEXT,
  SQLITE_VAL_UNDEFINED,
  SqliteChangesetDecodeError,
  computePrimaryKeyDigest,
  decodeSqliteChangeset,
  digestSqliteBlob,
  encodeSqliteVarint,
  readSqliteVarint,
  sqliteValueFromJs,
} from "../src/sqlite_changeset.mjs";
import {
  captureSqliteSnapshot,
  createSqliteInspector,
  diffSqliteSnapshots,
  evaluateSqliteRowInvariant,
  inspectSqliteSchema,
} from "../src/sqlite.mjs";
import { REPO_ROOT, assertValidBatch, assertValidEnvelope, startMockCollector } from "./helpers.mjs";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function jsonWithBigInt(obj) {
  return JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.byteLength;
  }
  return out;
}

function encodeInt64Val(bi) {
  const buf = new Uint8Array(9);
  buf[0] = SQLITE_VAL_INTEGER;
  new DataView(buf.buffer).setBigInt64(1, bi, false);
  return buf;
}

function encodeTextVal(str) {
  const utf8 = new TextEncoder().encode(str);
  return concatBytes(Uint8Array.of(SQLITE_VAL_TEXT), encodeSqliteVarint(utf8.byteLength), utf8);
}

test("binary changeset decoder: varint boundaries, BigInt64, FLOAT, UTF-8 TEXT, BLOB digest-only, composite PK, WITHOUT ROWID, patchset, and indirect flags", () => {
  // 1. Varint round-trip across 1..9 byte boundaries.
  const varintCases = [
    0n,
    1n,
    127n,
    128n,
    16383n,
    16384n,
    2097151n,
    9007199254740992n,
    9007199254740993n,
    0x00ffffffffffffffn,
    0x0100000000000000n,
    0xffffffffffffffffn,
  ];
  for (const v of varintCases) {
    const encoded = encodeSqliteVarint(v);
    const decoded = readSqliteVarint(encoded, 0);
    assert.equal(decoded.value, v, `varint round-trip failed for ${v}`);
    assert.equal(decoded.nextOffset, encoded.byteLength);
  }

  // 2. Empty changeset.
  const emptyRes = decodeSqliteChangeset(new Uint8Array(0));
  assert.equal(emptyRes.format, "empty");
  assert.deepEqual(emptyRes.tables, []);
  assert.deepEqual(emptyRes.changes, []);

  // 3. Real node:sqlite changeset covering BigInt64 extremes, beyond-2^53 precision,
  //    FLOAT, multi-byte UTF-8 TEXT (>128 bytes varint), BLOB digest without raw bytes,
  //    NULL, composite PK declared out of table order, WITHOUT ROWID, and indirect trigger.
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE big_types (
      id INTEGER PRIMARY KEY,
      label TEXT,
      ratio REAL,
      secret_blob BLOB,
      opt TEXT
    );
    CREATE TABLE comp_pk (
      a INTEGER NOT NULL,
      b TEXT NOT NULL,
      val TEXT,
      PRIMARY KEY (b, a)
    );
    CREATE TABLE wr_kv (
      k TEXT PRIMARY KEY,
      v INTEGER
    ) WITHOUT ROWID;
    CREATE TABLE trig_src (id INTEGER PRIMARY KEY, v TEXT);
    CREATE TABLE trig_dst (id INTEGER PRIMARY KEY, v TEXT);
    CREATE TRIGGER tr_copy AFTER INSERT ON trig_src BEGIN
      INSERT INTO trig_dst VALUES (NEW.id, NEW.v);
    END;
  `);

  const blobCanary = Buffer.from("CANARY_RAW_SQLITE_BLOB_BYTES_9999", "utf8");
  const expectedBlobDigest = digestSqliteBlob(blobCanary);
  const longUtf8 = "é🚀".repeat(50); // > 200 UTF-8 bytes (2-byte SQLite varint)

  const sess1 = db.createSession();
  const insBig = db.prepare("INSERT INTO big_types VALUES (?, ?, ?, ?, ?)");
  insBig.run(9223372036854775807n, longUtf8, 3.141592653589793, blobCanary, null);
  insBig.run(-9223372036854775808n, "min64", -0.5, Buffer.alloc(0), "ok");
  insBig.run(9007199254740992n, "two_pow_53", 0.0, Buffer.from([1, 2, 3]), null);
  insBig.run(9007199254740993n, "two_pow_53_plus_1", -0.0, Buffer.from([4, 5]), null);
  db.prepare("INSERT INTO comp_pk VALUES (?, ?, ?)").run(10n, "beta", "v0");
  db.prepare("INSERT INTO wr_kv VALUES (?, ?)").run("wr_key", -9223372036854775808n);
  db.prepare("INSERT INTO trig_src VALUES (?, ?)").run(7n, "from_src");

  const cs1 = sess1.changeset();
  const ps1 = sess1.patchset();
  sess1.close();

  const schema = inspectSqliteSchema(db);
  const dec1 = decodeSqliteChangeset(cs1, { tableSchemas: schema.tables });
  assert.equal(dec1.format, SQLITE_CHANGESET_FORMAT);
  assert.equal(dec1.changes.length, 8);

  // Verify zero raw BLOB canary bytes appear anywhere in decoded structure.
  const serializedDec = jsonWithBigInt(dec1);
  assert.ok(!serializedDec.includes("CANARY_RAW_SQLITE_BLOB_BYTES_9999"));
  assert.ok(serializedDec.includes(expectedBlobDigest));

  const bigChanges = dec1.changes.filter((c) => c.table === "big_types");
  assert.equal(bigChanges.length, 4);
  const max64 = bigChanges.find((c) => c.newValues[0].value === 9223372036854775807n);
  const min64 = bigChanges.find((c) => c.newValues[0].value === -9223372036854775808n);
  const p53a = bigChanges.find((c) => c.newValues[0].value === 9007199254740992n);
  const p53b = bigChanges.find((c) => c.newValues[0].value === 9007199254740993n);
  assert.ok(max64 && min64 && p53a && p53b, "all four BigInt64 boundary rows must decode losslessly");
  assert.equal(max64.newValues[0].text, "9223372036854775807");
  assert.equal(min64.newValues[0].text, "-9223372036854775808");
  assert.equal(max64.newValues[1].value, longUtf8);
  assert.equal(max64.newValues[2].value, 3.141592653589793);
  assert.deepEqual(max64.newValues[3], {
    type: "blob",
    digest: expectedBlobDigest,
    byteLength: blobCanary.byteLength,
  });
  assert.equal(max64.newValues[4].type, "null");
  assert.notEqual(
    p53a.primaryKeyDigest,
    p53b.primaryKeyDigest,
    "2^53 and 2^53+1 must produce distinct primaryKeyDigest values without float rounding",
  );

  // Composite PK declared as PRIMARY KEY (b, a) must order PK columns as ["b", "a"].
  const compIns = dec1.changes.find((c) => c.table === "comp_pk");
  assert.deepEqual(compIns.primaryKeyColumns, ["b", "a"]);
  assert.equal(compIns.primaryKeyValues[0].value, "beta");
  assert.equal(compIns.primaryKeyValues[1].value, 10n);
  assert.equal(
    compIns.primaryKeyDigest,
    computePrimaryKeyDigest("comp_pk", [sqliteValueFromJs("beta"), sqliteValueFromJs(10n)]),
  );

  // WITHOUT ROWID table decoded cleanly.
  const wrIns = dec1.changes.find((c) => c.table === "wr_kv");
  assert.equal(wrIns.operation, "insert");
  assert.equal(wrIns.primaryKeyValues[0].value, "wr_key");
  assert.equal(wrIns.newValues[1].value, -9223372036854775808n);

  // Direct vs indirect trigger changeset flag.
  const srcIns = dec1.changes.find((c) => c.table === "trig_src");
  const dstIns = dec1.changes.find((c) => c.table === "trig_dst");
  assert.equal(srcIns.indirect, false);
  assert.equal(dstIns.indirect, true);

  // Patchset INSERT decode parity.
  const decPs1 = decodeSqliteChangeset(ps1, { tableSchemas: schema.tables });
  assert.equal(decPs1.format, SQLITE_PATCHSET_FORMAT);
  assert.equal(decPs1.changes.length, 8);

  // 4. UPDATE, PK UPDATE (DELETE+INSERT), and composite-PK patchset DELETE!
  const sess2 = db.createSession();
  db.prepare("UPDATE comp_pk SET val = ? WHERE a = ? AND b = ?").run("v1", 10n, "beta");
  db.prepare("UPDATE wr_kv SET k = ? WHERE k = ?").run("wr_key_renamed", "wr_key");
  const csUpd = sess2.changeset();
  const psUpd = sess2.patchset();
  sess2.close();

  const decUpd = decodeSqliteChangeset(csUpd, { tableSchemas: schema.tables });
  const compUpd = decUpd.changes.find((c) => c.table === "comp_pk");
  assert.equal(compUpd.operation, "update");
  assert.deepEqual(compUpd.changedColumns, ["val"]);
  assert.equal(compUpd.oldValues[2].value, "v0");
  assert.equal(compUpd.newValues[2].value, "v1");
  assert.equal(compUpd.primaryKeyDigest, compIns.primaryKeyDigest);

  // PK update on WITHOUT ROWID emits DELETE(old_pk) + INSERT(new_pk).
  const wrOps = decUpd.changes.filter((c) => c.table === "wr_kv");
  assert.equal(wrOps.length, 2);
  assert.ok(wrOps.some((c) => c.operation === "delete" && c.primaryKeyValues[0].value === "wr_key"));
  assert.ok(
    wrOps.some((c) => c.operation === "insert" && c.primaryKeyValues[0].value === "wr_key_renamed"),
  );

  // Patchset UPDATE + DELETE on composite PK declared out-of-order (PRIMARY KEY (b, a)).
  const decPsUpd = decodeSqliteChangeset(psUpd, { tableSchemas: schema.tables });
  assert.equal(decPsUpd.format, SQLITE_PATCHSET_FORMAT);
  const compPsUpd = decPsUpd.changes.find((c) => c.table === "comp_pk");
  assert.equal(compPsUpd.operation, "update");
  assert.equal(compPsUpd.primaryKeyDigest, compIns.primaryKeyDigest);
  assert.deepEqual(compPsUpd.changedColumns, ["val"]);

  const sess3 = db.createSession();
  db.prepare("DELETE FROM comp_pk WHERE a = ? AND b = ?").run(10n, "beta");
  const psDel = sess3.patchset();
  sess3.close();
  const decPsDel = decodeSqliteChangeset(psDel, { tableSchemas: schema.tables });
  assert.equal(decPsDel.changes.length, 1);
  assert.equal(decPsDel.changes[0].operation, "delete");
  assert.equal(
    decPsDel.changes[0].primaryKeyDigest,
    compIns.primaryKeyDigest,
    "patchset DELETE with out-of-order composite PK must hash identically to changeset",
  );

  // 5. Synthetic nullable-PK INSERT and direct key-change UPDATE wire records.
  const synthStream = concatBytes(
    Uint8Array.of(SQLITE_HEADER_CHANGESET),
    encodeSqliteVarint(2),
    Uint8Array.of(1, 0),
    new TextEncoder().encode("nullpk\0"),
    // INSERT (NULL, "row_null_pk")
    Uint8Array.of(SQLITE_OP_INSERT, 0, SQLITE_VAL_NULL),
    encodeTextVal("row_null_pk"),
    // UPDATE changing PK 1 -> 2 and val "a" -> "b"
    Uint8Array.of(SQLITE_OP_UPDATE, 0),
    encodeInt64Val(1n),
    encodeTextVal("a"),
    encodeInt64Val(2n),
    encodeTextVal("b"),
  );
  const decSynth = decodeSqliteChangeset(synthStream, {
    tableSchemas: { nullpk: ["id", "val"] },
  });
  assert.equal(decSynth.changes.length, 2);
  assert.equal(decSynth.changes[0].hasNullPrimaryKey, true);
  assert.equal(decSynth.changes[0].primaryKeyValues[0].type, "null");
  assert.equal(decSynth.changes[1].primaryKeyChanged, true);
  assert.equal(
    decSynth.changes[1].oldPrimaryKeyDigest,
    computePrimaryKeyDigest("nullpk", [sqliteValueFromJs(1n)]),
  );
  assert.equal(
    decSynth.changes[1].primaryKeyDigest,
    computePrimaryKeyDigest("nullpk", [sqliteValueFromJs(2n)]),
  );

  // 6. Malformed / truncated buffers fail closed.
  assert.throws(
    () => decodeSqliteChangeset(Uint8Array.of(0x99)),
    (err) => err instanceof SqliteChangesetDecodeError && err.code === "INVALID_TABLE_HEADER",
  );
  assert.throws(
    () => decodeSqliteChangeset(Uint8Array.of(SQLITE_HEADER_CHANGESET, 0x02, 0x01)),
    (err) => err instanceof SqliteChangesetDecodeError && err.code === "TRUNCATED_PK_FLAGS",
  );
  assert.throws(
    () => decodeSqliteChangeset(Uint8Array.of(SQLITE_HEADER_CHANGESET, 0x01, 0x01, 0x74, 0x00, 0xff)),
    (err) => err instanceof SqliteChangesetDecodeError && err.code === "INVALID_OPCODE",
  );
  assert.throws(
    () =>
      decodeSqliteChangeset(
        Uint8Array.of(SQLITE_HEADER_CHANGESET, 0x01, 0x01, 0x74, 0x00, SQLITE_OP_INSERT, 0x00, SQLITE_VAL_UNDEFINED, 0x50),
      ),
    (err) => err instanceof SqliteChangesetDecodeError && err.code === "MIXED_STREAM_FORMAT",
  );

  db.close();
});

test("MANDATORY CONNECTION B OVERWRITE REGRESSION (D4): pre-commit changeset extraction isolates Conn A (v0 -> v1) with ZERO bleed from Conn B immediate overwrite (v2)", async () => {
  const tmpDir = makeTempDir("bdev-sqlite-connb-");
  const dbPath = path.join(tmpDir, "connb.sqlite");
  const collector = await startMockCollector();

  const connA = new DatabaseSync(dbPath);
  const connB = new DatabaseSync(dbPath);
  try {
    connA.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    connB.exec("PRAGMA busy_timeout = 5000;");
    connA.exec("CREATE TABLE kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL)");
    connA.exec("INSERT INTO kv VALUES ('k', 'v0')");

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_connb_test",
      projectId: "proj_connb_synth",
      flushIntervalMs: 0,
      gzip: "never",
      syntheticOptIn: {
        syntheticOptIn: true,
        localTestTarget: true,
        projectId: "proj_connb_synth",
        allowRowValues: true,
      },
    });

    const inspectorA = createSqliteInspector(connA, {
      client,
      mode: "sqlite_changeset",
      beginMode: "IMMEDIATE",
      approvedColumns: { kv: ["k", "v"] },
    });

    let extractedBeforeCommit = false;
    let rawChangesetPreviewBeforeCommit = null;

    const txRes = await client.withContext(
      {
        run_id: "run_connb_iso",
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        span_id: "00f067aa0ba902b7",
      },
      async () =>
        inspectorA.transaction(
          (tx) => {
            tx.prepare("UPDATE kv SET v = ? WHERE k = ?").run("v1", "k");
          },
          {
            beforeCommit({ rawChangeset }) {
              // Prove changeset was materialized BEFORE COMMIT while Conn B still sees v0!
              extractedBeforeCommit = rawChangeset instanceof Uint8Array && rawChangeset.byteLength > 0;
              rawChangesetPreviewBeforeCommit = decodeSqliteChangeset(rawChangeset, {
                tableSchemas: { kv: ["k", "v"] },
              });
              const seenByB = connB.prepare("SELECT v FROM kv WHERE k = 'k'").get();
              assert.equal(seenByB.v, "v0", "before COMMIT, Connection B must still see v0");
            },
            commitExecutor(db, sql) {
              // Commit Connection A, then IMMEDIATELY overwrite key 'k' -> 'v2' from Connection B
              // before inspectorA even returns from commitExecutor or decodes/publishes!
              db.exec(sql);
              connB.exec("BEGIN IMMEDIATE");
              connB.prepare("UPDATE kv SET v = ? WHERE k = ?").run("v2", "k");
              connB.exec("COMMIT");
            },
          },
        ),
    );

    assert.equal(extractedBeforeCommit, true, "changeset must be extracted before COMMIT");
    assert.equal(rawChangesetPreviewBeforeCommit.changes.length, 1);
    assert.equal(rawChangesetPreviewBeforeCommit.changes[0].oldValues[1].value, "v0");
    assert.equal(rawChangesetPreviewBeforeCommit.changes[0].newValues[1].value, "v1");

    // Verify final database state is indeed Connection B's 'v2'!
    const finalRow = connA.prepare("SELECT v FROM kv WHERE k = 'k'").get();
    assert.equal(finalRow.v, "v2", "DB must hold Connection B's overwrite 'v2'");

    // Verify Connection A's emitted evidence has ONLY v0 -> v1 and ZERO 'v2' bleed!
    assert.equal(txRes.outcome, "committed");
    assert.equal(txRes.durability, "committed");
    assert.equal(txRes.sessionChanges.length, 1);
    assert.equal(txRes.sessionChanges[0].operation, "update");
    assert.equal(
      txRes.sessionChanges[0].before_values.find((c) => c.column === "v")?.value_preview,
      "v0",
    );
    assert.equal(
      txRes.sessionChanges[0].after_values.find((c) => c.column === "v")?.value_preview,
      "v1",
    );

    await client.flush();
    await client.shutdown();

    assert.equal(collector.batches.length, 1);
    assertValidBatch(collector.batches[0]);
    const events = collector.allEvents();
    const changeEvents = events.filter((e) => e.kind === "db.change");
    const txEvents = events.filter((e) => e.kind === "db.tx");
    assert.equal(changeEvents.length, 1);
    assert.equal(txEvents.length, 1);

    const chEv = changeEvents[0];
    assertValidEnvelope(chEv);
    assert.equal(chEv.evidence_source, "sqlite_changeset");
    assert.equal(chEv.durability, "committed");
    assert.equal(chEv.payload.table, "kv");
    assert.equal(chEv.payload.operation, "update");
    assert.equal(chEv.payload.is_net_change, true);
    assert.equal(
      chEv.payload.primary_key_digest,
      computePrimaryKeyDigest("kv", [sqliteValueFromJs("k")]),
    );
    assert.equal(
      chEv.payload.before_values.find((c) => c.column === "v")?.value_preview,
      "v0",
    );
    assert.equal(
      chEv.payload.after_values.find((c) => c.column === "v")?.value_preview,
      "v1",
    );

    const wire = JSON.stringify(collector.batches[0]);
    assert.ok(!wire.includes('"v2"'), `Connection B value 'v2' bled into Connection A batch: ${wire}`);
  } finally {
    connA.close();
    connB.close();
    await collector.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("per-connection mutex serializes concurrent transactions with 1 session per tx and zero cross-tx bleed", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    db.exec("INSERT INTO items VALUES (1, 'init1'), (2, 'init2')");

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_mutex",
      flushIntervalMs: 0,
      gzip: "never",
    });
    const inspector = createSqliteInspector(db, { client, mode: "sqlite_changeset" });

    const order = [];
    const [r1, r2] = await Promise.all([
      inspector.transaction(async (tx) => {
        order.push("tx1_start");
        await new Promise((r) => setTimeout(r, 25));
        tx.prepare("UPDATE items SET val = ? WHERE id = ?").run("one", 1n);
        order.push("tx1_end");
        return "r1";
      }),
      inspector.transaction(async (tx) => {
        order.push("tx2_start");
        tx.prepare("UPDATE items SET val = ? WHERE id = ?").run("two", 2n);
        order.push("tx2_end");
        return "r2";
      }),
    ]);

    assert.deepEqual(order, ["tx1_start", "tx1_end", "tx2_start", "tx2_end"]);
    assert.equal(r1.result, "r1");
    assert.equal(r2.result, "r2");
    assert.notEqual(r1.txId, r2.txId);
    assert.equal(r1.poolReusedConnection, false);
    assert.equal(r2.poolReusedConnection, true);
    assert.equal(r1.sessionChanges.length, 1);
    assert.equal(r2.sessionChanges.length, 1);
    assert.equal(
      r1.sessionChanges[0].primary_key_digest,
      computePrimaryKeyDigest("items", [sqliteValueFromJs(1n)]),
    );
    assert.equal(
      r2.sessionChanges[0].primary_key_digest,
      computePrimaryKeyDigest("items", [sqliteValueFromJs(2n)]),
    );

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
  } finally {
    db.close();
    await collector.close();
  }
});

test("schema_version drift refreshes PK coverage map and TEMP triggers, and rowid-only no-PK tables are explicitly reported as coverage gaps", async () => {
  const tmpDir = makeTempDir("bdev-sqlite-drift-");
  const dbPath = path.join(tmpDir, "drift.sqlite");
  const collector = await startMockCollector();
  const connA = new DatabaseSync(dbPath);
  const connB = new DatabaseSync(dbPath);

  try {
    connA.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    connB.exec("PRAGMA busy_timeout = 5000;");
    connA.exec(`
      CREATE TABLE explicit_pk (id INTEGER PRIMARY KEY, val TEXT);
      CREATE TABLE rowid_only (x INTEGER, y TEXT);
      CREATE TABLE nullable_pk (code TEXT PRIMARY KEY, val TEXT);
      CREATE TABLE kv_wr (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_drift",
      flushIntervalMs: 0,
      gzip: "never",
    });

    const inspector = createSqliteInspector(connA, { client, mode: "sqlite_changeset" });

    // Tx 1: write to rowid_only table -> sqlite3session silently skips it,
    // and our coverage map explicitly flags rowid_only as unsupported!
    const tx1 = await inspector.transaction((tx) => {
      tx.prepare("INSERT INTO rowid_only VALUES (?, ?)").run(1, "skipped_by_session");
      tx.prepare("INSERT INTO explicit_pk VALUES (?, ?)").run(1n, "captured");
    });

    assert.deepEqual(tx1.sessionSkippedNoPkTables, ["rowid_only"]);
    assert.deepEqual(tx1.nullablePkTables, ["nullable_pk"]);
    assert.equal(tx1.completeness, "partial");
    assert.equal(tx1.sessionChanges.length, 1);
    assert.equal(tx1.sessionChanges[0].table, "explicit_pk");

    const covRowid = tx1.tableCoverage.find((c) => c.table === "rowid_only");
    const covNullPk = tx1.tableCoverage.find((c) => c.table === "nullable_pk");
    const covWr = tx1.tableCoverage.find((c) => c.table === "kv_wr");
    assert.equal(covRowid.capture_mode, "unsupported");
    assert.equal(covRowid.completeness, "unsupported");
    assert.match(covRowid.reason, /PRIMARY KEY/);
    assert.equal(covNullPk.completeness, "partial");
    assert.equal(covWr.completeness, "complete");

    // External DDL on Connection B bumps PRAGMA schema_version mid-run.
    connB.exec("CREATE TABLE midrun_added (id INTEGER PRIMARY KEY, note TEXT)");

    // Tx 2: detects cross-tx schema_version drift and refreshes coverage map automatically!
    const tx2 = await inspector.transaction((tx) => {
      tx.prepare("INSERT INTO midrun_added VALUES (?, ?)").run(5n, "after_drift");
    });
    assert.equal(tx2.crossTxSchemaDrift, true);
    assert.ok(tx2.schemaVersionBefore > tx1.schemaVersionAfter);
    assert.ok(tx2.tableCoverage.some((c) => c.table === "midrun_added"));
    assert.equal(tx2.sessionChanges.length, 1);
    assert.equal(tx2.sessionChanges[0].table, "midrun_added");
    assert.deepEqual(tx2.sessionChanges[0].changed_columns, ["id", "note"]);

    // Tx 3: intra-tx DDL increments schema_version_after > schema_version_before.
    const tx3 = await inspector.transaction((tx) => {
      tx.exec("CREATE TABLE in_tx_added (id INTEGER PRIMARY KEY, label TEXT)");
      tx.prepare("INSERT INTO in_tx_added VALUES (?, ?)").run(9n, "created_inside_tx");
    });
    assert.equal(tx3.schemaDrift, true);
    assert.ok(tx3.schemaVersionAfter > tx3.schemaVersionBefore);
    assert.ok(tx3.tableCoverage.some((c) => c.table === "in_tx_added"));

    // Dual-mode inspector ALSO refreshes TEMP triggers automatically after external DDL!
    const dualInsp = createSqliteInspector(connA, { client, mode: "dual" });
    await dualInsp.transaction((tx) => {
      tx.prepare("INSERT INTO explicit_pk VALUES (?, ?)").run(2n, "before_dual_drift");
    });
    connB.exec("CREATE TABLE dual_midrun (id INTEGER PRIMARY KEY, tag TEXT)");
    const dualAfterDrift = await dualInsp.transaction((tx) => {
      tx.prepare("INSERT INTO dual_midrun VALUES (?, ?)").run(11n, "captured_by_refreshed_trigger");
    });
    assert.equal(dualAfterDrift.crossTxSchemaDrift, true);
    assert.equal(dualAfterDrift.sessionChanges.length, 1);
    assert.equal(dualAfterDrift.triggerChanges.length, 1);
    assert.equal(dualAfterDrift.triggerChanges[0].table, "dual_midrun");
    dualInsp.cleanupTempArtifacts();

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const txEvents = collector.allEvents().filter((e) => e.kind === "db.tx");
    assert.equal(txEvents.length, 5);
    assert.ok(txEvents[2].payload.schema_version_after > txEvents[2].payload.schema_version_before);
  } finally {
    connA.close();
    connB.close();
    await collector.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("savepoints, deferred FK failure at COMMIT, user rollback, ambiguous commit, and clean connection reuse", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`
      CREATE TABLE parents (id INTEGER PRIMARY KEY);
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED,
        note TEXT
      );
      INSERT INTO parents VALUES (1);
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_tx_lifecycle",
      flushIntervalMs: 0,
      gzip: "never",
    });
    const inspector = createSqliteInspector(db, { client, mode: "sqlite_changeset" });

    // 1. Nested SAVEPOINT / ROLLBACK TO / RELEASE: only surviving row emits in db.change.
    const spTx = await inspector.transaction(async (tx) => {
      tx.savepoint("sp_outer");
      tx.prepare("INSERT INTO children VALUES (?, ?, ?)").run(10n, 1n, "keep");
      tx.savepoint("sp_inner");
      tx.prepare("INSERT INTO children VALUES (?, ?, ?)").run(11n, 1n, "discard");
      tx.rollbackTo("sp_inner");
      tx.release("sp_inner");
      tx.release("sp_outer");
    });
    assert.equal(spTx.outcome, "committed");
    assert.equal(spTx.savepoints.length, 5);
    assert.deepEqual(
      spTx.savepoints.map((s) => `${s.action}:${s.name}:${s.depth}`),
      [
        "savepoint:sp_outer:1",
        "savepoint:sp_inner:2",
        "rollback_to:sp_inner:2",
        "release:sp_inner:1",
        "release:sp_outer:0",
      ],
    );
    assert.equal(spTx.sessionChanges.length, 1);
    assert.equal(
      spTx.sessionChanges[0].primary_key_digest,
      computePrimaryKeyDigest("children", [sqliteValueFromJs(10n)]),
    );

    // 2. Deferred FK fails at COMMIT -> discarded, rolled_back, deferred_constraint_failed=true.
    await assert.rejects(
      () =>
        inspector.transaction((tx) => {
          tx.prepare("INSERT INTO children VALUES (?, ?, ?)").run(20n, 999n, "bad_fk");
        }),
      /FOREIGN KEY constraint failed/,
    );

    // 3. Explicit rollback (callback throws) -> discarded, rolled_back.
    await assert.rejects(
      () =>
        inspector.transaction((tx) => {
          tx.prepare("INSERT INTO children VALUES (?, ?, ?)").run(30n, 1n, "will_abort");
          throw new Error("app_abort");
        }),
      /app_abort/,
    );

    // 4. Ambiguous commit -> durability="unknown", outcome="ambiguous_commit", ZERO committed changes!
    await assert.rejects(
      () =>
        inspector.transaction(
          (tx) => {
            tx.prepare("INSERT INTO children VALUES (?, ?, ?)").run(40n, 1n, "ambiguous");
          },
          {
            commitExecutor() {
              const err = new Error("simulated I/O timeout during COMMIT");
              err.ambiguousCommit = true;
              throw err;
            },
          },
        ),
      /simulated I\/O timeout/,
    );

    // 5. Connection remains cleanly reusable after ALL three failure modes!
    const reuseTx = await inspector.transaction((tx) => {
      tx.prepare("INSERT INTO children VALUES (?, ?, ?)").run(50n, 1n, "clean_reuse");
    });
    assert.equal(reuseTx.outcome, "committed");
    assert.equal(reuseTx.poolReusedConnection, true);
    assert.equal(reuseTx.sessionChanges.length, 1);

    // Only rows 10 and 50 exist in SQLite!
    const finalIds = db
      .prepare("SELECT id FROM children ORDER BY id ASC")
      .all()
      .map((r) => r.id);
    assert.deepEqual(finalIds, [10, 50]);

    await client.flush();
    await client.shutdown();

    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    const events = collector.allEvents();
    const txEvents = events.filter((e) => e.kind === "db.tx");
    const changeEvents = events.filter((e) => e.kind === "db.change");
    assert.equal(txEvents.length, 5);
    assert.equal(changeEvents.length, 2, "only the 2 committed transactions may emit db.change");

    assert.equal(txEvents[0].payload.outcome, "committed");
    assert.equal(txEvents[1].payload.outcome, "rolled_back");
    assert.equal(txEvents[1].durability, "rolled_back");
    assert.equal(txEvents[1].payload.deferred_constraint_failed, true);
    assert.equal(txEvents[2].payload.outcome, "rolled_back");
    assert.equal(txEvents[2].durability, "rolled_back");
    assert.equal(txEvents[3].payload.outcome, "ambiguous_commit");
    assert.equal(txEvents[3].durability, "unknown");
    assert.equal(txEvents[4].payload.outcome, "committed");
    assert.equal(txEvents[4].payload.pool_reused_connection, true);
  } finally {
    db.close();
    await collector.close();
  }
});

test("default-deny privacy excludes all raw values by default and excludes credentials even under project-scoped synthetic opt-in", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        status TEXT,
        email TEXT,
        password_hash TEXT,
        api_key TEXT,
        payload_blob BLOB,
        secret_blob BLOB,
        prefs_json TEXT
      );
      INSERT INTO users VALUES
        (1, 'pending', 'CANARY_EMAIL_1@example.com', 'CANARY_PW_1', 'CANARY_API_1', X'0102', X'DEADBEEF', '{"password":["CANARY_JSON_PW_1"],"theme":"light"}'),
        (2, 'draft', 'CANARY_EMAIL_2@example.com', 'CANARY_PW_2', 'CANARY_API_2', X'0304', X'CAFEBABE', '{"password":["CANARY_JSON_PW_2"],"theme":"light"}');
    `);

    // 1. Default-deny client emits ZERO column values.
    const defaultClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_priv_default",
      projectId: "proj_priv",
      flushIntervalMs: 0,
      gzip: "never",
    });
    const defaultInsp = createSqliteInspector(db, {
      client: defaultClient,
      mode: "dual",
      approvedColumns: {
        users: ["status", "password_hash", "api_key", "payload_blob", "secret_blob", "prefs_json"],
      },
    });

    await defaultInsp.transaction((tx) => {
      tx.prepare(
        "UPDATE users SET status = ?, email = ?, password_hash = ?, api_key = ?, payload_blob = ?, secret_blob = ?, prefs_json = ? WHERE id = 1",
      ).run(
        "CANARY_DEFAULT_STATUS",
        "CANARY_DEFAULT_EMAIL@example.com",
        "CANARY_DEFAULT_PW",
        "CANARY_DEFAULT_KEY",
        Buffer.from("CANARY_DEFAULT_PAYLOAD_BLOB", "utf8"),
        Buffer.from("CANARY_DEFAULT_SECRET_BLOB", "utf8"),
        '{"password":["CANARY_DEFAULT_JSON_PW"],"theme":"dark"}',
      );
    });
    await defaultClient.flush();
    await defaultClient.shutdown();

    const defaultBatch = collector.batches[0];
    assertValidBatch(defaultBatch);
    const defaultWire = JSON.stringify(defaultBatch);
    assert.ok(!defaultWire.includes("CANARY_"), `default-deny leaked canary: ${defaultWire}`);
    for (const ev of defaultBatch.events.filter((e) => e.kind === "db.change")) {
      assert.equal(ev.payload.values_omitted, true);
      assert.equal(ev.payload.before_values, undefined);
      assert.equal(ev.payload.after_values, undefined);
    }

    // 2. Project-scoped synthetic opt-in allows approved non-credential columns ONLY,
    //    redacts credential columns (including credential-named BLOBs), hashes non-credential BLOBs,
    //    and scrubs nested JSON credentials.
    const synthClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_priv_synth",
      projectId: "proj_priv",
      flushIntervalMs: 0,
      gzip: "never",
      syntheticOptIn: {
        syntheticOptIn: true,
        localTestTarget: true,
        projectId: "proj_priv",
        allowRowValues: true,
      },
    });
    const synthInsp = createSqliteInspector(db, {
      client: synthClient,
      mode: "sqlite_changeset",
      approvedColumns: {
        users: ["status", "password_hash", "api_key", "payload_blob", "secret_blob", "prefs_json"],
      },
    });

    const payloadBlobBytes = Buffer.from("CANARY_SYNTH_BLOB_RAW", "utf8");
    const expectedPayloadDigest = digestSqliteBlob(payloadBlobBytes);
    const secretBlobBytes = Buffer.from("CANARY_SYNTH_SECRET_BLOB_RAW", "utf8");

    await synthInsp.transaction((tx) => {
      tx.prepare(
        "UPDATE users SET status = ?, email = ?, password_hash = ?, api_key = ?, payload_blob = ?, secret_blob = ?, prefs_json = ? WHERE id = 2",
      ).run(
        "active_synthetic",
        "CANARY_UNAPPROVED_EMAIL@example.com",
        "CANARY_SYNTH_PW",
        "CANARY_SYNTH_API_KEY",
        payloadBlobBytes,
        secretBlobBytes,
        '{"password":["CANARY_SYNTH_JSON_PW"],"theme":"nord"}',
      );
    });
    await synthClient.flush();
    await synthClient.shutdown();

    const synthBatch = collector.batches[1];
    assertValidBatch(synthBatch);
    const synthWire = JSON.stringify(synthBatch);
    assert.ok(!synthWire.includes("CANARY_"), `synthetic opt-in leaked canary: ${synthWire}`);

    const chEv = synthBatch.events.find((e) => e.kind === "db.change");
    assert.equal(chEv.payload.values_omitted, false);
    const afterByCol = new Map(chEv.payload.after_values.map((v) => [v.column, v]));
    assert.equal(afterByCol.get("status").value_preview, "active_synthetic");
    assert.equal(afterByCol.get("payload_blob").value_type, "blob_digest");
    assert.equal(afterByCol.get("payload_blob").value_preview, expectedPayloadDigest);
    assert.equal(afterByCol.get("secret_blob").value_preview, null);
    assert.equal(afterByCol.get("secret_blob").redacted, true);
    assert.equal(afterByCol.get("password_hash").value_preview, null);
    assert.equal(afterByCol.get("password_hash").redacted, true);
    assert.equal(afterByCol.get("api_key").value_preview, null);
    assert.equal(afterByCol.get("api_key").redacted, true);
    assert.deepEqual(JSON.parse(afterByCol.get("prefs_json").value_preview), {
      password: "[REDACTED]",
      theme: "nord",
    });
    assert.equal(afterByCol.has("email"), false, "unapproved column must be dropped");

    // 3. Wrong project_id under synthetic opt-in MUST fall back to default-deny,
    //    and inline SQL secret literals in tx.exec(...) MUST be redacted in db.query!
    const wrongProjClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_priv_wrong_proj",
      projectId: "proj_other",
      flushIntervalMs: 0,
      gzip: "never",
      syntheticOptIn: {
        syntheticOptIn: true,
        localTestTarget: true,
        projectId: "proj_priv",
        allowRowValues: true,
      },
    });
    const wrongProjInsp = createSqliteInspector(db, {
      client: wrongProjClient,
      mode: "sqlite_changeset",
      approvedColumns: { users: ["status"] },
    });
    await wrongProjInsp.transaction((tx) => {
      tx.exec(
        "UPDATE users SET status = 'CANARY_WRONG_PROJ_STATUS', password_hash = 'CANARY_INLINE_SQL_PW' WHERE id = 1",
      );
    });
    await wrongProjClient.flush();
    await wrongProjClient.shutdown();

    const wrongBatch = collector.batches[2];
    assertValidBatch(wrongBatch);
    const wrongWire = JSON.stringify(wrongBatch);
    assert.ok(!wrongWire.includes("CANARY_"), `wrong-project or inline SQL leaked canary: ${wrongWire}`);
    assert.equal(wrongBatch.events.find((e) => e.kind === "db.change").payload.values_omitted, true);
  } finally {
    db.close();
    await collector.close();
  }
});

test("opt-in TEMP triggers mark recursive_triggers=0 as partial and dual mode preserves INSERT OR REPLACE disagreements without merging", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("PRAGMA recursive_triggers = OFF");
    db.exec(`
      CREATE TABLE uniq_items (id INTEGER PRIMARY KEY, code TEXT UNIQUE, val TEXT);
      CREATE TABLE pk_items (id INTEGER PRIMARY KEY, val TEXT);
      CREATE TABLE rowid_logs (msg TEXT);
      INSERT INTO uniq_items VALUES (1, 'c1', 'old_val');
      INSERT INTO pk_items VALUES (1, 'v0');
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_dual_disagree",
      flushIntervalMs: 0,
      gzip: "never",
    });

    // 1. Pure TEMP trigger mode with recursive_triggers=0 NEVER claims complete!
    const trigOnlyInsp = createSqliteInspector(db, { client, mode: "temp_trigger" });
    const trigTx = await trigOnlyInsp.transaction((tx) => {
      tx.prepare("INSERT INTO pk_items VALUES (?, ?)").run(2n, "normal_ins");
    });
    assert.equal(trigTx.recursiveTriggersEnabled, false);
    assert.equal(trigTx.completeness, "partial");
    assert.equal(trigTx.triggerChanges.length, 1);
    assert.equal(trigTx.triggerChanges[0].completeness, "partial");
    assert.equal(trigTx.triggerChanges[0].evidence_source, "tx_journal");
    assert.equal(trigTx.triggerChanges[0].capture_mode, "temp_trigger");
    trigOnlyInsp.cleanupTempArtifacts();

    // 2. Dual mode (sqlite_changeset + TEMP trigger) with recursive_triggers=0:
    //    Case A: INSERT OR REPLACE colliding on UNIQUE(code) deletes id=1 silently
    //            from trigger perspective while sqlite_changeset captures DELETE(1) + INSERT(2)!
    const dualInsp = createSqliteInspector(db, { client, mode: "dual" });
    const uniqTx = await dualInsp.transaction((tx) => {
      tx.prepare("INSERT OR REPLACE INTO uniq_items VALUES (?, ?, ?)").run(2n, "c1", "new_val");
    });
    assert.equal(uniqTx.sessionChanges.length, 2, "session sees DELETE(1) + INSERT(2)");
    assert.equal(uniqTx.triggerChanges.length, 1, "trigger with recursive_triggers=0 sees ONLY INSERT(2)");
    assert.equal(uniqTx.triggerChanges[0].completeness, "partial");
    assert.equal(uniqTx.journalVsSessionDisagreement, true);
    assert.equal(uniqTx.disagreements.length, 1);
    assert.equal(uniqTx.disagreements[0].kind, "missing_in_trigger");
    assert.equal(uniqTx.disagreements[0].session_operation, "delete");
    assert.equal(
      uniqTx.disagreements[0].primary_key_digest,
      computePrimaryKeyDigest("uniq_items", [sqliteValueFromJs(1n)]),
    );

    //    Case B: INSERT OR REPLACE colliding on existing PK id=1:
    //            session sees UPDATE(1), trigger sees INSERT(1) -> operation_mismatch!
    const pkReplaceTx = await dualInsp.transaction((tx) => {
      tx.prepare("INSERT OR REPLACE INTO pk_items VALUES (?, ?)").run(1n, "v1_replaced");
    });
    assert.equal(pkReplaceTx.sessionChanges.length, 1);
    assert.equal(pkReplaceTx.sessionChanges[0].operation, "update");
    assert.equal(pkReplaceTx.triggerChanges.length, 1);
    assert.equal(pkReplaceTx.triggerChanges[0].operation, "insert");
    assert.equal(pkReplaceTx.journalVsSessionDisagreement, true);
    assert.equal(pkReplaceTx.disagreements[0].kind, "operation_mismatch");

    //    Case C: rowid-only table insert -> trigger sees it, session skips it -> missing_in_session!
    const noPkTx = await dualInsp.transaction((tx) => {
      tx.prepare("INSERT INTO rowid_logs VALUES (?)").run("hello_nopk");
    });
    assert.equal(noPkTx.sessionChanges.length, 0);
    assert.equal(noPkTx.triggerChanges.length, 1);
    assert.equal(noPkTx.journalVsSessionDisagreement, true);
    assert.equal(noPkTx.disagreements[0].kind, "missing_in_session");

    //    Case D: with recursive_triggers=ON, PK update (session DELETE+INSERT vs trigger
    //            primary_key_changed=true) reconciles with ZERO false disagreement while
    //            keeping both sources preserved separately!
    db.exec("PRAGMA recursive_triggers = ON");
    const pkMoveTx = await dualInsp.transaction((tx) => {
      tx.prepare("UPDATE pk_items SET id = ? WHERE id = ?").run(42n, 2n);
    });
    assert.equal(pkMoveTx.recursiveTriggersEnabled, true);
    assert.equal(pkMoveTx.sessionChanges.length, 2);
    assert.equal(pkMoveTx.triggerChanges.length, 1);
    assert.equal(pkMoveTx.triggerChanges[0].primary_key_changed, true);
    assert.equal(
      pkMoveTx.triggerChanges[0].old_primary_key_digest,
      computePrimaryKeyDigest("pk_items", [sqliteValueFromJs(2n)]),
    );
    assert.equal(
      pkMoveTx.triggerChanges[0].primary_key_digest,
      computePrimaryKeyDigest("pk_items", [sqliteValueFromJs(42n)]),
    );
    assert.equal(pkMoveTx.journalVsSessionDisagreement, false);

    await client.flush();
    await client.shutdown();

    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }

    const events = collector.allEvents();
    // Verify dual-mode transactions emitted BOTH sqlite_changeset and tx_journal db.change events separately!
    const uniqChanges = events.filter((e) => e.kind === "db.change" && e.tx_id === uniqTx.txId);
    assert.equal(uniqChanges.filter((e) => e.evidence_source === "sqlite_changeset").length, 2);
    assert.equal(uniqChanges.filter((e) => e.evidence_source === "tx_journal").length, 1);
    assert.equal(
      uniqChanges.find((e) => e.evidence_source === "tx_journal").completeness,
      "partial",
    );
    const uniqTxEv = events.find((e) => e.kind === "db.tx" && e.tx_id === uniqTx.txId);
    assert.equal(uniqTxEv.payload.journal_vs_session_disagreement, true);
    assert.ok(uniqTxEv.payload.disagreement_summary.includes("missing from TEMP trigger journal"));
  } finally {
    db.close();
    await collector.close();
  }
});

test("noncausal snapshot_diff fallback computes added/updated/deleted deltas and row_unchanged/row_changed invariants without asserting causal writer identity", async () => {
  const tmpDir = makeTempDir("bdev-sqlite-snap-");
  const dbPath = path.join(tmpDir, "snap.sqlite");
  const collector = await startMockCollector();
  const connA = new DatabaseSync(dbPath);
  const connB = new DatabaseSync(dbPath);

  try {
    connA.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    connB.exec("PRAGMA busy_timeout = 5000;");
    connA.exec(`
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER, secret_token TEXT);
      CREATE TABLE audit_nopk (note TEXT);
      INSERT INTO accounts VALUES
        (1, 100, 'CANARY_SNAP_TOK_1'),
        (2, 200, 'CANARY_SNAP_TOK_2'),
        (3, 300, 'CANARY_SNAP_TOK_3');
      INSERT INTO audit_nopk VALUES ('CANARY_SNAP_AUDIT_0');
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_snap",
      flushIntervalMs: 0,
      gzip: "never",
    });
    const inspector = createSqliteInspector(connA, { client, mode: "snapshot_diff" });

    const beforeSnap = captureSqliteSnapshot(connA, { refId: "cp_before_sq" });

    // Concurrent writers mutate different rows across Conn A and Conn B.
    connA.exec("UPDATE accounts SET balance = 250 WHERE id = 2");
    connB.exec("DELETE FROM accounts WHERE id = 3");
    connB.exec("INSERT INTO accounts VALUES (4, 400, 'CANARY_SNAP_TOK_4')");
    connB.exec("INSERT INTO audit_nopk VALUES ('CANARY_SNAP_AUDIT_1')");

    const afterSnap = inspector.captureSnapshot({ refId: "cp_after_sq" });
    const diffs = inspector.diffSnapshots(beforeSnap, afterSnap, {
      concurrentWritersPossible: true,
    });

    const accDiff = diffs.find((d) => d.table === "accounts");
    const auditDiff = diffs.find((d) => d.table === "audit_nopk");
    assert.equal(accDiff.rows_added, 1);
    assert.equal(accDiff.rows_updated, 1);
    assert.equal(accDiff.rows_deleted, 1);
    assert.equal(accDiff.rows_unchanged, 1);
    assert.equal(accDiff.payload.causal_attribution_allowed, false);
    assert.equal(accDiff.causal_writer_claimed, false);
    assert.equal(accDiff.payload.values_omitted, true);
    assert.equal(auditDiff.rows_added, 1);

    const pk1 = computePrimaryKeyDigest("accounts", [sqliteValueFromJs(1n)]);
    const pk2 = computePrimaryKeyDigest("accounts", [sqliteValueFromJs(2n)]);

    const invUnchanged = inspector.verifyRowInvariant(beforeSnap, afterSnap, {
      table: "accounts",
      primaryKeyDigest: pk1,
      checkKind: "row_unchanged",
      checkName: "account_1_untouched",
    });
    const invChanged = inspector.verifyRowInvariant(beforeSnap, afterSnap, {
      table: "accounts",
      primaryKeyDigest: pk2,
      checkKind: "row_changed",
      checkName: "account_2_debited",
    });
    assert.equal(invUnchanged.outcome, "passed");
    assert.equal(invChanged.outcome, "passed");

    // Direct standalone diffSqliteSnapshots verifies unchanged_verified=true on identical snapshots
    // and handles multiple NULL-PK rows without key collisions.
    connA.exec("CREATE TABLE multi_null_pk (code TEXT PRIMARY KEY, val TEXT)");
    connA.exec("INSERT INTO multi_null_pk VALUES (NULL, 'n1'), (NULL, 'n2')");
    const nullSnapBefore = captureSqliteSnapshot(connA, {
      refId: "cp_null_b",
      tables: ["multi_null_pk"],
    });
    assert.equal(nullSnapBefore.tables.get("multi_null_pk").rowCount, 2);
    connA.exec("INSERT INTO multi_null_pk VALUES (NULL, 'n3')");
    const nullSnapAfter = captureSqliteSnapshot(connA, {
      refId: "cp_null_a",
      tables: ["multi_null_pk"],
    });
    const nullDiffs = diffSqliteSnapshots(nullSnapBefore, nullSnapAfter, {
      tables: ["multi_null_pk"],
    });
    assert.equal(nullDiffs[0].rows_added, 1);
    assert.equal(nullDiffs[0].rows_unchanged, 2);

    const sameDiffs = diffSqliteSnapshots(beforeSnap, beforeSnap, { tables: ["accounts"] });
    assert.equal(sameDiffs[0].payload.unchanged_verified, true);
    assert.equal(sameDiffs[0].payload.causal_attribution_allowed, false);

    await client.flush();
    await client.shutdown();

    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    const wire = JSON.stringify(collector.batches);
    assert.ok(!wire.includes("CANARY_SNAP_"), `snapshot_diff leaked canary: ${wire}`);
    for (const snapEv of collector.allEvents().filter((e) => e.kind === "db.snapshot_diff")) {
      assert.equal(snapEv.payload.causal_attribution_allowed, false);
      assert.equal(snapEv.tx_id, undefined, "noncausal snapshot_diff must not assert causal tx_id");
    }
  } finally {
    connA.close();
    connB.close();
    await collector.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================
// PR #20 Code Review Regression Tests (P1 + P2)
// =============================================================================

test("PR #20 P1 regression: credential primary keys never enter temp._bdev_sqlite_tx_journal in temp_trigger or dual mode", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec(`
      CREATE TABLE sessions (
        api_key TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        password TEXT
      );
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_cred_pk_journal",
      projectId: "proj_cred_pk",
      flushIntervalMs: 0,
      gzip: "never",
      syntheticOptIn: {
        syntheticOptIn: true,
        localTestTarget: true,
        projectId: "proj_cred_pk",
        allowRowValues: true,
      },
    });

    const dualInsp = createSqliteInspector(db, {
      client,
      mode: "dual",
      approvedColumns: { sessions: ["api_key", "user_id", "password"] },
    });

    const pkCanary1 = "CANARY_API_KEY_PK_INSERT_9001";
    const pkCanary2 = "CANARY_API_KEY_PK_UPDATE_9002";
    const pwCanary = "CANARY_SESSION_PW_9003";
    let observedJournalJson = "";

    const txRes = await dualInsp.transaction((tx) => {
      tx.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(pkCanary1, "usr_1", pwCanary);
      tx.prepare("UPDATE sessions SET user_id = ? WHERE api_key = ?").run("usr_2", pkCanary1);
      tx.prepare("UPDATE sessions SET api_key = ? WHERE api_key = ?").run(pkCanary2, pkCanary1);

      // Directly inspect temp._bdev_sqlite_tx_journal mid-transaction BEFORE cleanup!
      const rows = tx.db.prepare("SELECT * FROM temp._bdev_sqlite_tx_journal").all();
      assert.ok(rows.length >= 3, `expected >= 3 journal rows mid-tx, got ${rows.length}`);
      observedJournalJson = JSON.stringify(rows);
      for (const r of rows) {
        if (r.new_pk_digest !== null) {
          assert.match(r.new_pk_digest, /^sha256:[0-9a-f]{64}$/);
        }
        if (r.old_pk_digest !== null) {
          assert.match(r.old_pk_digest, /^sha256:[0-9a-f]{64}$/);
        }
      }
    });

    assert.ok(
      !observedJournalJson.includes(pkCanary1),
      `plaintext credential PK leaked into temp journal: ${observedJournalJson}`,
    );
    assert.ok(
      !observedJournalJson.includes(pkCanary2),
      `plaintext updated credential PK leaked into temp journal: ${observedJournalJson}`,
    );
    assert.ok(
      !observedJournalJson.includes(pwCanary),
      `plaintext password column leaked into temp journal: ${observedJournalJson}`,
    );
    assert.equal(txRes.journalVsSessionDisagreement, false);
    assert.equal(
      txRes.sessionChanges[0].primary_key_digest,
      computePrimaryKeyDigest("sessions", [sqliteValueFromJs(pkCanary2)]),
    );

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    const wire = JSON.stringify(collector.batches);
    assert.ok(!wire.includes("CANARY_"), `credential PK canary leaked on wire: ${wire}`);
  } finally {
    db.close();
    await collector.close();
  }
});

test("PR #20 P1 regression: exceeding decoder limits (e.g. 1,025 tables) fails open after COMMIT without throwing and emits committed_journal_missing + partial", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    // Reproduce exact >1,024-table scenario (default decoder maxTables = 1024).
    db.exec("BEGIN");
    for (let i = 0; i < 1025; i += 1) {
      db.exec(`CREATE TABLE t_${i} (id INTEGER PRIMARY KEY, v TEXT)`);
    }
    db.exec("COMMIT");

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_failopen_decode",
      flushIntervalMs: 0,
      gzip: "never",
    });

    const insp = createSqliteInspector(db, { client, mode: "sqlite_changeset" });

    const txRes = await insp.transaction((tx) => {
      for (let i = 0; i < 1025; i += 1) {
        tx.db.exec(`INSERT INTO t_${i} VALUES (1, 'committed_ok')`);
      }
      return { insertedTables: 1025 };
    });

    // Must NOT throw after COMMIT! Must return the committed application result cleanly.
    assert.deepEqual(txRes.result, { insertedTables: 1025 });
    assert.equal(txRes.outcome, "committed_journal_missing");
    assert.equal(txRes.durability, "committed");
    assert.equal(txRes.completeness, "partial");
    assert.equal(txRes.captureError?.code, "TOO_MANY_TABLES");
    assert.equal(txRes.sessionChanges.length, 0);

    // Verify writes are genuinely durable on SQLite.
    assert.equal(db.prepare("SELECT v FROM t_0 WHERE id = 1").get().v, "committed_ok");
    assert.equal(db.prepare("SELECT v FROM t_1024 WHERE id = 1").get().v, "committed_ok");

    // Also test explicit custom decoderOptions.maxChanges limit fails open.
    const limRes = await insp.transaction(
      (tx) => {
        tx.prepare("INSERT INTO t_0 VALUES (?, ?)").run(2n, "a");
        tx.prepare("INSERT INTO t_0 VALUES (?, ?)").run(3n, "b");
        tx.prepare("INSERT INTO t_0 VALUES (?, ?)").run(4n, "c");
        return "durable_three";
      },
      { decoderOptions: { maxChanges: 2 } },
    );
    assert.equal(limRes.result, "durable_three");
    assert.equal(limRes.outcome, "committed_journal_missing");
    assert.equal(limRes.durability, "committed");
    assert.equal(limRes.completeness, "partial");
    assert.equal(limRes.captureError?.code, "TOO_MANY_CHANGES");
    assert.equal(db.prepare("SELECT count(*) AS c FROM t_0").get().c, 4);

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    const txEvents = collector.allEvents().filter((e) => e.kind === "db.tx");
    assert.equal(txEvents.length, 2);
    for (const ev of txEvents) {
      assertValidEnvelope(ev);
      assert.equal(ev.durability, "committed");
      assert.equal(ev.completeness, "partial");
      assert.equal(ev.payload.outcome, "committed_journal_missing");
    }
  } finally {
    db.close();
    await collector.close();
  }
});

test("PR #20 P2 regression: in-transaction DDL marks TEMP trigger coverage incomplete (partial/unsupported) even with recursive_triggers=1", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec("CREATE TABLE existing (id INTEGER PRIMARY KEY, a TEXT)");
    db.exec("INSERT INTO existing VALUES (1, 'a0')");

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_intx_ddl",
      flushIntervalMs: 0,
      gzip: "never",
    });

    const trigInsp = createSqliteInspector(db, { client, mode: "temp_trigger" });

    // 1. CREATE TABLE fresh + INSERT inside same transaction -> triggers were NOT installed for fresh!
    const createTx = await trigInsp.transaction((tx) => {
      tx.exec("CREATE TABLE fresh (id INTEGER PRIMARY KEY, v TEXT)");
      tx.prepare("INSERT INTO fresh VALUES (?, ?)").run(1n, "x");
    });
    assert.equal(createTx.recursiveTriggersEnabled, true);
    assert.equal(createTx.schemaDrift, true);
    assert.equal(createTx.triggerChanges.length, 0);
    assert.equal(createTx.completeness, "partial");
    const freshCov = createTx.tableCoverage.find((c) => c.table === "fresh");
    assert.equal(freshCov.capture_mode, "unsupported");
    assert.equal(freshCov.completeness, "unsupported");
    assert.match(freshCov.reason, /created during transaction/);

    // 2. Next transaction reinstalls triggers for fresh and captures writes cleanly as complete.
    const nextTx = await trigInsp.transaction((tx) => {
      tx.prepare("INSERT INTO fresh VALUES (?, ?)").run(2n, "captured_now");
    });
    assert.equal(nextTx.triggerChanges.length, 1);
    assert.equal(nextTx.triggerChanges[0].table, "fresh");
    assert.equal(nextTx.completeness, "complete");

    // 3. ALTER TABLE existing ADD COLUMN inside tx marks existing partial for that tx.
    const alterTx = await trigInsp.transaction((tx) => {
      tx.exec("ALTER TABLE existing ADD COLUMN extra TEXT");
      tx.prepare("UPDATE existing SET extra = ? WHERE id = 1").run("new_col");
    });
    assert.equal(alterTx.schemaDrift, true);
    assert.equal(alterTx.completeness, "partial");
    const existingCov = alterTx.tableCoverage.find((c) => c.table === "existing");
    assert.equal(existingCov.completeness, "partial");
    assert.match(existingCov.reason, /altered during transaction/);

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
  } finally {
    db.close();
    await collector.close();
  }
});

test("PR #20 P2 regression: TEMP trigger preserves full IEEE-754 REAL precision (1.2345678901234567) with zero false dual-mode disagreement", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec("CREATE TABLE real_metrics (k REAL PRIMARY KEY NOT NULL, val REAL)");

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_real_prec",
      projectId: "proj_real_prec",
      flushIntervalMs: 0,
      gzip: "never",
      syntheticOptIn: {
        syntheticOptIn: true,
        localTestTarget: true,
        projectId: "proj_real_prec",
        allowRowValues: true,
      },
    });

    const dualInsp = createSqliteInspector(db, {
      client,
      mode: "dual",
      approvedColumns: { real_metrics: ["k", "val"] },
    });

    const preciseKey = 1.2345678901234567;
    const preciseVal0 = 0.30000000000000004;
    const preciseVal1 = 9.876543210987654;

    const insTx = await dualInsp.transaction((tx) => {
      tx.prepare("INSERT INTO real_metrics VALUES (?, ?)").run(preciseKey, preciseVal0);
    });
    assert.equal(insTx.journalVsSessionDisagreement, false);
    assert.equal(insTx.sessionChanges.length, 1);
    assert.equal(insTx.triggerChanges.length, 1);
    assert.equal(
      insTx.sessionChanges[0].primary_key_digest,
      insTx.triggerChanges[0].primary_key_digest,
    );
    assert.equal(
      insTx.triggerChanges[0].after_values.find((c) => c.column === "val")?.value_preview,
      String(preciseVal0),
    );

    const updTx = await dualInsp.transaction((tx) => {
      tx.prepare("UPDATE real_metrics SET val = ? WHERE k = ?").run(preciseVal1, preciseKey);
    });
    assert.equal(updTx.journalVsSessionDisagreement, false, "dual REAL update must have zero false disagreements");
    assert.equal(
      updTx.sessionChanges[0].primary_key_digest,
      updTx.triggerChanges[0].primary_key_digest,
    );
    assert.equal(
      updTx.triggerChanges[0].before_values.find((c) => c.column === "val")?.value_preview,
      String(preciseVal0),
    );
    assert.equal(
      updTx.triggerChanges[0].after_values.find((c) => c.column === "val")?.value_preview,
      String(preciseVal1),
    );

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
  } finally {
    db.close();
    await collector.close();
  }
});

test("PR #20 P2 regression: unshadowed hidden rowid alias resolution handles user-defined rowid/_rowid_/oid columns cleanly", () => {
  const db = new DatabaseSync(":memory:");
  try {
    // Case A: user defines `rowid` -> must resolve hidden `_rowid_` so duplicate user rowid values don't collide!
    db.exec("CREATE TABLE t_shadow_rowid (rowid TEXT, v TEXT)");
    db.exec("INSERT INTO t_shadow_rowid (rowid, v) VALUES ('same', 'a'), ('same', 'b')");

    // Case B: user defines `rowid` and `_rowid_` -> must resolve hidden `oid`!
    db.exec("CREATE TABLE t_shadow_two (rowid TEXT, _rowid_ TEXT, v TEXT)");
    db.exec("INSERT INTO t_shadow_two (rowid, _rowid_, v) VALUES ('same', 'dup', 'x'), ('same', 'dup', 'y')");

    // Case C: user shadows ALL THREE (`rowid`, `_rowid_`, `oid`) -> must mark unsupported/incomplete!
    db.exec("CREATE TABLE t_shadow_all (rowid TEXT, _rowid_ TEXT, oid TEXT, v TEXT)");
    db.exec("INSERT INTO t_shadow_all (rowid, _rowid_, oid, v) VALUES ('s', 's', 's', '1'), ('s', 's', 's', '2')");

    const schemaSnap = inspectSqliteSchema(db, { mode: "snapshot_diff" });
    assert.equal(schemaSnap.tables.get("t_shadow_rowid").hiddenRowidAlias, "_rowid_");
    assert.equal(schemaSnap.tables.get("t_shadow_two").hiddenRowidAlias, "oid");
    assert.equal(schemaSnap.tables.get("t_shadow_all").hiddenRowidAlias, null);
    assert.equal(
      schemaSnap.tableCoverage.find((c) => c.table === "t_shadow_all").completeness,
      "unsupported",
    );

    const before = captureSqliteSnapshot(db, { refId: "cp_sh_b" });
    assert.equal(before.tables.get("t_shadow_rowid").rowCount, 2);
    assert.deepEqual(before.tables.get("t_shadow_rowid").pkColumns, ["_rowid_"]);
    assert.equal(before.tables.get("t_shadow_two").rowCount, 2);
    assert.deepEqual(before.tables.get("t_shadow_two").pkColumns, ["oid"]);
    assert.equal(before.tables.get("t_shadow_all").unsupported, true);
    assert.equal(before.tables.get("t_shadow_all").complete, false);

    // Update the first row via hidden alias; user `rowid` stays 'same' on both rows!
    db.exec("UPDATE t_shadow_rowid SET v = 'a_updated' WHERE _rowid_ = 1");
    db.exec("UPDATE t_shadow_two SET v = 'x_updated' WHERE oid = 1");

    const after = captureSqliteSnapshot(db, { refId: "cp_sh_a" });
    const diffs = diffSqliteSnapshots(before, after);

    const d1 = diffs.find((d) => d.table === "t_shadow_rowid");
    assert.equal(d1.rows_updated, 1);
    assert.equal(d1.rows_unchanged, 1);
    assert.equal(d1.payload.unchanged_verified, false);

    const d2 = diffs.find((d) => d.table === "t_shadow_two");
    assert.equal(d2.rows_updated, 1);
    assert.equal(d2.rows_unchanged, 1);
    assert.equal(d2.payload.unchanged_verified, false);

    const dAll = diffs.find((d) => d.table === "t_shadow_all");
    assert.equal(dAll.payload.unchanged_verified, false);
    assert.equal(dAll.payload.table_coverage.capture_mode, "unsupported");
    assert.equal(dAll.payload.table_coverage.completeness, "unsupported");
  } finally {
    db.close();
  }
});

test("PR #20 P2 regression: literal sqlite_ prefix filter includes legal app tables like sqliteData while excluding sqlite_sequence", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec(`
      CREATE TABLE sqliteData (id INTEGER PRIMARY KEY, v TEXT);
      CREATE TABLE auto_tbl (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);
    `);
    // Trigger creation of internal sqlite_sequence table via AUTOINCREMENT insert.
    db.exec("INSERT INTO auto_tbl (v) VALUES ('seed')");

    const schema = inspectSqliteSchema(db, { mode: "temp_trigger" });
    assert.equal(schema.tables.has("sqliteData"), true, "sqliteData must NOT be excluded");
    assert.equal(schema.tables.has("sqlite_sequence"), false, "sqlite_sequence MUST be excluded");

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_sqlite_prefix",
      flushIntervalMs: 0,
      gzip: "never",
    });

    const trigInsp = createSqliteInspector(db, { client, mode: "temp_trigger" });
    const txRes = await trigInsp.transaction((tx) => {
      tx.prepare("INSERT INTO sqliteData VALUES (?, ?)").run(1n, "legal_table_row");
    });
    assert.equal(txRes.triggerChanges.length, 1);
    assert.equal(txRes.triggerChanges[0].table, "sqliteData");
    assert.equal(txRes.completeness, "complete");

    const snap = captureSqliteSnapshot(db, { refId: "cp_prefix" });
    assert.equal(snap.tables.has("sqliteData"), true);
    assert.equal(snap.tables.get("sqliteData").rowCount, 1);
    assert.equal(snap.tables.has("sqlite_sequence"), false);

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
  } finally {
    db.close();
    await collector.close();
  }
});

// =============================================================================
// Phase 3 Boundary Regression Tests
// =============================================================================

test("boundary regression: pre-journal UDF scrubs JSON-in-TEXT, nested/malformed/deep JSON, inline secrets, and BLOBs BEFORE temp._bdev_sqlite_tx_journal write", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec(`
      CREATE TABLE user_prefs (
        id INTEGER PRIMARY KEY,
        prefs_json TEXT,
        note_text TEXT,
        payload_blob BLOB
      );
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_astra_p0_prejournal",
      projectId: "proj_astra_p0",
      flushIntervalMs: 0,
      gzip: "never",
      syntheticOptIn: {
        syntheticOptIn: true,
        localTestTarget: true,
        projectId: "proj_astra_p0",
        allowRowValues: true,
      },
    });

    for (const mode of ["temp_trigger", "dual"]) {
      const insp = createSqliteInspector(db, {
        client,
        mode,
        approvedColumns: { user_prefs: ["prefs_json", "note_text", "payload_blob"] },
      });

      const deepNestedJson =
        '{"a":'.repeat(36) + '{"password":"CANARY_SQ_DEEP_JSON_999"}' + "}".repeat(36);
      const blobCanary = Buffer.from("CANARY_SQ_RAW_BLOB_PREJOURNAL_888", "utf8");
      const expectedBlobDigest = digestSqliteBlob(blobCanary);
      let midTxJournalDump = "";

      const baseId = mode === "temp_trigger" ? 100n : 200n;
      await insp.transaction((tx) => {
        const ins = tx.prepare("INSERT INTO user_prefs VALUES (?, ?, ?, ?)");
        // 1. Valid JSON-in-TEXT with password credential
        ins.run(
          baseId + 1n,
          '{"password":"CANARY_SQ_TEXT_JSON_123","theme":"dark"}',
          "Bearer CANARY_SQ_INLINE_BEARER_111",
          blobCanary,
        );
        // 2. Nested JSON-in-TEXT with tokens array
        ins.run(
          baseId + 2n,
          '{"nested":{"tokens":["CANARY_SQ_NESTED_JSON_456"],"ok":true}}',
          "Authorization: Basic CANARY_SQ_AUTH_222; Cookie: sid=CANARY_SQ_COOKIE_333",
          null,
        );
        // 3. Malformed JSON-in-TEXT (must fail closed to [REDACTED])
        ins.run(
          baseId + 3n,
          '{"password":"CANARY_SQ_MALFORMED_JSON_789',
          "password=CANARY_SQ_KV_PW_444 api_key=CANARY_SQ_KV_API_555 token=CANARY_SQ_KV_TOK_666 secret=CANARY_SQ_KV_SEC_777",
          null,
        );
        // 4. Deeply nested JSON-in-TEXT (> max depth 32, must fail closed to [REDACTED])
        ins.run(
          baseId + 4n,
          deepNestedJson,
          "https://alice:CANARY_SQ_URL_PW_888@example.com/reset?token=CANARY_SQ_URL_Q_999",
          null,
        );

        // Inspect temp._bdev_sqlite_tx_journal BEFORE cleanup!
        const journalRows = tx.db.prepare("SELECT * FROM temp._bdev_sqlite_tx_journal").all();
        assert.equal(journalRows.length, 4, `expected 4 journal rows in ${mode} mode`);
        midTxJournalDump = JSON.stringify(journalRows);

        // Verify valid JSON-in-TEXT scrubbed in place, malformed/deep failed closed to [REDACTED],
        // and BLOB stored only as sha256 digest!
        const row0 = Object.fromEntries(JSON.parse(journalRows[0].new_approved_json));
        const row1 = Object.fromEntries(JSON.parse(journalRows[1].new_approved_json));
        const row2 = Object.fromEntries(JSON.parse(journalRows[2].new_approved_json));
        const row3 = Object.fromEntries(JSON.parse(journalRows[3].new_approved_json));

        assert.deepEqual(JSON.parse(row0.prefs_json[1]), {
          password: "[REDACTED]",
          theme: "dark",
        });
        assert.equal(row0.note_text[1], "Bearer [REDACTED]");
        assert.deepEqual(row0.payload_blob, [
          "blob_digest",
          expectedBlobDigest,
          blobCanary.byteLength,
        ]);
        assert.deepEqual(JSON.parse(row1.prefs_json[1]), {
          nested: { tokens: "[REDACTED]", ok: true },
        });
        assert.deepEqual(row2.prefs_json, ["redacted", "[REDACTED]"]);
        assert.deepEqual(row3.prefs_json, ["redacted", "[REDACTED]"]);
        assert.ok(!midTxJournalDump.includes("CANARY_SQ_"));
      });

      assert.ok(
        !midTxJournalDump.includes("CANARY_SQ_"),
        `raw credential canary reached temp._bdev_sqlite_tx_journal in ${mode} mode: ${midTxJournalDump}`,
      );
      insp.cleanupTempArtifacts();
    }

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    const wire = JSON.stringify(collector.batches);
    assert.ok(!wire.includes("CANARY_SQ_"), `credential canary leaked on wire: ${wire}`);
  } finally {
    db.close();
    await collector.close();
  }
});

test("boundary regression: >64-table coverage overflow with 65th no-PK table zzz downgrades completeness to partial", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("BEGIN");
    for (let i = 0; i < 64; i += 1) {
      const suffix = String(i).padStart(2, "0");
      db.exec(`CREATE TABLE a_pk_${suffix} (id INTEGER PRIMARY KEY, v TEXT)`);
    }
    // 65th table sorts alphabetically after all 64 PK tables and lacks an explicit PRIMARY KEY!
    db.exec("CREATE TABLE zzz (v TEXT)");
    db.exec("COMMIT");

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_astra_p1_overflow",
      flushIntervalMs: 0,
      gzip: "never",
    });

    const insp = createSqliteInspector(db, { client, mode: "sqlite_changeset" });
    const txRes = await insp.transaction((tx) => {
      tx.prepare("INSERT INTO zzz VALUES (?)").run("lost_without_pk");
    });

    assert.equal(txRes.sessionChanges.length, 0);
    assert.equal(txRes.tableCoverage.length, 64);
    assert.equal(txRes.truncatedTableCoverage, true);
    assert.equal(txRes.hasUnsupportedTablesOverall, true);
    assert.deepEqual(txRes.sessionSkippedNoPkTables, ["zzz"]);
    assert.equal(
      txRes.completeness,
      "partial",
      "65th no-PK table past coverage cap MUST downgrade completeness to partial",
    );

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    const txEv = collector.allEvents().find((e) => e.kind === "db.tx");
    assertValidEnvelope(txEv);
    assert.equal(txEv.payload.truncated_table_coverage, true);
    assert.equal(txEv.completeness, "partial");
  } finally {
    db.close();
    await collector.close();
  }
});

test("boundary regression: mid-transaction PRAGMA recursive_triggers = OFF (left off OR restored ON before COMMIT) downgrades TEMP trigger completeness to partial", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec(`
      CREATE TABLE uniq_toggle (id INTEGER PRIMARY KEY, code TEXT UNIQUE, val TEXT);
      INSERT INTO uniq_toggle VALUES (1, 'c1', 'v0'), (10, 'c2', 'v0');
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_astra_p1_rec_toggle",
      flushIntervalMs: 0,
      gzip: "never",
    });

    const trigInsp = createSqliteInspector(db, { client, mode: "temp_trigger" });

    // Case 1: Toggled OFF via tx.exec and left OFF at COMMIT.
    const txLeftOff = await trigInsp.transaction((tx) => {
      tx.exec("PRAGMA recursive_triggers = OFF");
      tx.prepare("INSERT OR REPLACE INTO uniq_toggle VALUES (?, ?, ?)").run(2n, "c1", "v1");
    });
    assert.equal(txLeftOff.recursiveTriggersBefore, true);
    assert.equal(txLeftOff.recursiveTriggersAfter, false);
    assert.equal(txLeftOff.recursiveTriggersMutatedInTx, true);
    assert.equal(txLeftOff.recursiveTriggersEnabled, false);
    assert.equal(txLeftOff.completeness, "partial");
    assert.equal(txLeftOff.triggerChanges.length, 1);
    assert.equal(txLeftOff.triggerChanges[0].completeness, "partial");
    assert.equal(
      txLeftOff.tableCoverage.find((c) => c.table === "uniq_toggle").completeness,
      "partial",
    );

    // Restore ON before Case 2.
    db.exec("PRAGMA recursive_triggers = ON");

    // Case 2: Toggled OFF via direct db.exec AND restored ON before COMMIT!
    const txRestoredOn = await trigInsp.transaction((tx) => {
      db.exec("PRAGMA recursive_triggers = 0");
      tx.prepare("INSERT OR REPLACE INTO uniq_toggle VALUES (?, ?, ?)").run(11n, "c2", "v2");
      db.exec("PRAGMA recursive_triggers = 1");
    });
    assert.equal(txRestoredOn.recursiveTriggersBefore, true);
    assert.equal(txRestoredOn.recursiveTriggersAfter, true);
    assert.equal(txRestoredOn.recursiveTriggersMutatedInTx, true);
    assert.equal(txRestoredOn.recursiveTriggersEnabled, false);
    assert.equal(
      txRestoredOn.completeness,
      "partial",
      "mid-tx PRAGMA recursive_triggers toggle-and-restore MUST still downgrade tx completeness to partial",
    );
    assert.equal(txRestoredOn.triggerChanges[0].completeness, "partial");
    assert.equal(
      txRestoredOn.tableCoverage.find((c) => c.table === "uniq_toggle").completeness,
      "partial",
    );

    // Case 3: Toggled via db.prepare("PRAGMA recursive_triggers = 0").run() and restored in single multi-stmt db.exec.
    const txPrepToggle = await trigInsp.transaction((tx) => {
      db.prepare("PRAGMA recursive_triggers = 0").run();
      tx.prepare("INSERT INTO uniq_toggle VALUES (?, ?, ?)").run(20n, "c3", "v3");
      db.exec("PRAGMA recursive_triggers = ON");
    });
    assert.equal(txPrepToggle.recursiveTriggersMutatedInTx, true);
    assert.equal(txPrepToggle.completeness, "partial");
    assert.equal(txPrepToggle.triggerChanges[0].completeness, "partial");

    // Case 4: Clean transaction with recursive_triggers=ON untouched still reports complete!
    const txClean = await trigInsp.transaction((tx) => {
      tx.prepare("INSERT INTO uniq_toggle VALUES (?, ?, ?)").run(30n, "c4", "v4");
    });
    assert.equal(txClean.recursiveTriggersEnabled, true);
    assert.equal(txClean.recursiveTriggersMutatedInTx, false);
    assert.equal(txClean.completeness, "complete");
    assert.equal(txClean.triggerChanges[0].completeness, "complete");

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
    const txEvents = collector.allEvents().filter((e) => e.kind === "db.tx");
    assert.equal(txEvents[0].completeness, "partial");
    assert.equal(txEvents[1].completeness, "partial");
    assert.equal(txEvents[2].completeness, "partial");
    assert.equal(txEvents[3].completeness, "complete");
  } finally {
    db.close();
    await collector.close();
  }
});

test("snapshot identity and coverage gaps withhold deltas and both row verdicts", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE orders(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO orders VALUES (1, 'v0')");
    const before = captureSqliteSnapshot(db);
    const original = before.tables.get("orders");
    const [primaryKeyDigest] = original.rows.keys();
    db.exec("UPDATE orders SET v = 'v1'");
    const after = captureSqliteSnapshot(db);
    const entry = after.tables.get("orders");
    const withEntry = (patch) => ({
      ...after, tables: new Map([["orders", { ...entry, ...patch }]]),
    });
    const falseAbsence = captureSqliteSnapshot(db, { tables: ["orders"] });
    Object.assign(falseAbsence.tables.get("orders"), {
      state: "verified_absent", rows: new Map(), rowCount: 0,
    });
    const cases = [
      withEntry({ table: "messages", rows: new Map(), rowCount: 0 }),
      falseAbsence,
      withEntry({ rows: new Map([[primaryKeyDigest, undefined]]) }),
      withEntry({ table: "messages" }),
      withEntry({ table: "messages", rows: original.rows }),
      withEntry({ engine: "postgres" }),
      { ...after, engine: "postgres" },
      withEntry({ refId: before.refId }),
      withEntry({ complete: false }),
      withEntry({ unsupported: true }),
      withEntry({ state: "verified_absent" }),
      withEntry({ state: "verified_absent", rows: new Map(), rowCount: 0, complete: false }),
      withEntry({ rows: undefined }),
      withEntry({ rowCount: 0 }),
      withEntry({ state: "incomplete" }),
      { ...after, tables: new Map([["orders", null]]) },
      { ...after, tables: new Map() },
      { ...after, tableFilterMode: "explicit", requestedTables: [] },
    ];
    for (const other of cases) {
      for (const [left, right] of [[before, other], [other, before]]) {
        const [diff] = diffSqliteSnapshots(left, right, {
          concurrentWritersPossible: false, soloIsolationProven: true,
        });
        assert.equal(diff.comparable, false);
        assert.equal(diff.completeness, "partial");
        assert.notEqual(diff.payload.table_coverage.completeness, "complete");
        assert.equal(diff.payload.causal_attribution_allowed, false);
        assert.equal(diff.payload.unchanged_verified, false);
        assert.deepEqual(diff.deltas, []);
        assert.equal(diff.rows_added + diff.rows_updated + diff.rows_deleted + diff.rows_unchanged, 0);
        const [targeted] = diffSqliteSnapshots(left, right, { targetPrimaryKeyDigest: primaryKeyDigest });
        assert.equal(targeted.payload.unchanged_verified, false);
        for (const checkKind of ["row_changed", "row_unchanged"]) {
          const check = evaluateSqliteRowInvariant(left, right, {
            table: "orders", primaryKeyDigest, checkKind,
          });
          assert.equal(check.outcome, "inconclusive");
        }
      }
    }

    const checkChange = (left, right) => evaluateSqliteRowInvariant(left, right, {
      table: "orders", primaryKeyDigest, checkKind: "row_changed",
    }).outcome;
    assert.equal(checkChange(before, after), "passed");
    assert.equal(checkChange(before, before), "failed");
    db.exec("DELETE FROM orders");
    const empty = captureSqliteSnapshot(db);
    const [emptyMismatch] = diffSqliteSnapshots(empty, cases[0]);
    assert.equal(emptyMismatch.payload.unchanged_verified, false);
    assert.equal(diffSqliteSnapshots(empty, empty)[0].payload.unchanged_verified, true);
    db.exec("DROP TABLE orders");
    const absent = captureSqliteSnapshot(db);
    assert.equal(checkChange(before, absent), "passed");
    assert.equal(checkChange(absent, before), "passed");
    assert.equal(diffSqliteSnapshots(absent, before)[0].rows_added, 1);
  } finally {
    db.close();
  }
});

test("boundary regression: omitted snapshot tables never fabricate deletions or additions, while DROP TABLE (verified_absent) and observed_empty work accurately", async () => {
  const db = new DatabaseSync(":memory:");
  const collector = await startMockCollector();
  try {
    db.exec(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, total INTEGER);
      CREATE TABLE empty_tbl (id INTEGER PRIMARY KEY, note TEXT);
      INSERT INTO orders VALUES (1, 500);
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_astra_p1_snap_omit",
      flushIntervalMs: 0,
      gzip: "never",
    });
    const insp = createSqliteInspector(db, { client, mode: "snapshot_diff" });
    const pk1 = computePrimaryKeyDigest("orders", [sqliteValueFromJs(1n)]);

    // 1. Exact repro: before={tables:["orders"]} vs after={tables:[]} -> ZERO fabricated deletions!
    const snapOrders = captureSqliteSnapshot(db, { refId: "cp_orders", tables: ["orders"] });
    const snapEmptyFilter = captureSqliteSnapshot(db, { refId: "cp_none", tables: [] });

    const omitAfterDiffs = insp.diffSnapshots(snapOrders, snapEmptyFilter);
    assert.equal(omitAfterDiffs.length, 1);
    const omitAfter = omitAfterDiffs[0];
    assert.equal(omitAfter.table, "orders");
    assert.equal(omitAfter.before_state, "observed");
    assert.equal(omitAfter.after_state, "omitted");
    assert.equal(omitAfter.omitted, true);
    assert.equal(omitAfter.comparable, false);
    assert.equal(omitAfter.rows_deleted, 0, "omitted after table MUST NOT fabricate deletions");
    assert.equal(omitAfter.rows_added, 0);
    assert.equal(omitAfter.rows_updated, 0);
    assert.equal(omitAfter.deltas.length, 0);
    assert.equal(omitAfter.completeness, "partial");
    assert.equal(omitAfter.payload.unchanged_verified, false);

    // Invariants on omitted snapshot MUST return inconclusive (never passed or fabricated failed).
    const invOmitUnch = insp.verifyRowInvariant(snapOrders, snapEmptyFilter, {
      table: "orders",
      primaryKeyDigest: pk1,
      checkKind: "row_unchanged",
      checkName: "orders_omitted_unchanged",
    });
    const invOmitChg = insp.verifyRowInvariant(snapOrders, snapEmptyFilter, {
      table: "orders",
      primaryKeyDigest: pk1,
      checkKind: "row_changed",
      checkName: "orders_omitted_changed",
    });
    assert.equal(invOmitUnch.outcome, "inconclusive");
    assert.equal(invOmitChg.outcome, "inconclusive");

    // 2. Symmetric case: before={tables:[]} vs after={tables:["orders"]} -> ZERO fabricated additions!
    const omitBeforeDiffs = diffSqliteSnapshots(snapEmptyFilter, snapOrders);
    assert.equal(omitBeforeDiffs.length, 1);
    assert.equal(omitBeforeDiffs[0].before_state, "omitted");
    assert.equal(omitBeforeDiffs[0].after_state, "observed");
    assert.equal(omitBeforeDiffs[0].rows_added, 0, "omitted before table MUST NOT fabricate additions");
    assert.equal(omitBeforeDiffs[0].rows_deleted, 0);
    assert.equal(omitBeforeDiffs[0].completeness, "partial");

    // 3. Genuinely empty observed table vs genuinely empty observed table -> observed + complete + unchanged_verified=true!
    const snapEmptyTbl1 = captureSqliteSnapshot(db, { refId: "cp_et1", tables: ["empty_tbl"] });
    const snapEmptyTbl2 = captureSqliteSnapshot(db, { refId: "cp_et2", tables: ["empty_tbl"] });
    const emptyTblDiff = diffSqliteSnapshots(snapEmptyTbl1, snapEmptyTbl2)[0];
    assert.equal(emptyTblDiff.before_state, "observed");
    assert.equal(emptyTblDiff.after_state, "observed");
    assert.equal(emptyTblDiff.comparable, true);
    assert.equal(emptyTblDiff.rows_added, 0);
    assert.equal(emptyTblDiff.rows_deleted, 0);
    assert.equal(emptyTblDiff.completeness, "complete");
    assert.equal(emptyTblDiff.payload.unchanged_verified, true);

    // 4. Actual DROP TABLE -> verified_absent -> genuine deletion (rows_deleted: 1, comparable: true)!
    const snapAllBeforeDrop = captureSqliteSnapshot(db, { refId: "cp_before_drop" });
    db.exec("DROP TABLE orders");
    const snapAllAfterDrop = captureSqliteSnapshot(db, { refId: "cp_after_drop" });
    const dropDiff = diffSqliteSnapshots(snapAllBeforeDrop, snapAllAfterDrop).find(
      (d) => d.table === "orders",
    );
    assert.equal(dropDiff.before_state, "observed");
    assert.equal(dropDiff.after_state, "verified_absent");
    assert.equal(dropDiff.comparable, true);
    assert.equal(dropDiff.rows_deleted, 1);
    assert.equal(dropDiff.completeness, "complete");

    // Also test explicit filter requesting a dropped table -> explicitly recorded as verified_absent!
    const snapExplicitDropped = captureSqliteSnapshot(db, {
      refId: "cp_exp_drop",
      tables: ["orders"],
    });
    assert.equal(snapExplicitDropped.tables.get("orders").state, "verified_absent");
    const expDropDiff = diffSqliteSnapshots(snapOrders, snapExplicitDropped)[0];
    assert.equal(expDropDiff.after_state, "verified_absent");
    assert.equal(expDropDiff.comparable, true);
    assert.equal(expDropDiff.rows_deleted, 1);

    await client.flush();
    await client.shutdown();
    for (const batch of collector.batches) {
      assertValidBatch(batch);
    }
  } finally {
    db.close();
    await collector.close();
  }
});

// =============================================================================
// Live compiled bdev-devtools collector round-trip + raw disk canary scan
// =============================================================================

async function waitForReadyFile(filePath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, "utf8").trim();
      if (text.length > 0) {
        return JSON.parse(text);
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for readiness file: ${filePath}`);
}

function httpGetJson(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: "GET",
        headers,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body, json: body ? JSON.parse(body) : null });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function scanDirForCanary(dir, needleStr) {
  const needle = Buffer.from(needleStr, "utf8");
  const hits = [];
  const walk = (curr) => {
    if (!fs.existsSync(curr)) {
      return;
    }
    for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (entry.name === "producer.token" || entry.name === "admin.token") {
          continue;
        }
        if (fs.readFileSync(full).includes(needle)) {
          hits.push(full);
        }
      }
    }
  };
  walk(dir);
  return hits;
}

async function resolveCollectorBinary(tmpRoot) {
  if (process.env.BDEV_BINARY && fs.existsSync(process.env.BDEV_BINARY)) {
    return process.env.BDEV_BINARY;
  }
  const candidates = [
    process.env.BLOOD_BIN,
    path.join(os.homedir(), ".blood", "bin", "blood"),
    "blood",
  ].filter(Boolean);
  for (const bloodBin of candidates) {
    try {
      await execFileAsync(bloodBin, ["--version"], { cwd: REPO_ROOT, timeout: 10_000 });
      const outBin = path.join(tmpRoot, "bdev-devtools");
      const buildDb = path.join(tmpRoot, "blood-build.db");
      await execFileAsync(bloodBin, ["build", "bdev.app.main", "--db", buildDb, "-o", outBin], {
        cwd: REPO_ROOT,
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      if (fs.existsSync(outBin)) {
        return outBin;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

test("live compiled bdev-devtools collector round-trip: real node:sqlite transactions persist valid Phase 3 views with zero credential canaries on disk", async (t) => {
  const tmpRoot = makeTempDir("bdev-sqlite-live-");
  const binPath = await resolveCollectorBinary(tmpRoot);
  if (!binPath) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (process.env.BDEV_REQUIRE_LIVE_COLLECTOR === "1") {
      assert.fail("BDEV_REQUIRE_LIVE_COLLECTOR=1 but neither BDEV_BINARY nor blood toolchain is available");
    }
    t.skip("requires BDEV_BINARY or blood toolchain (exercised in sqlite-inspector.yml)");
    return;
  }

  const dataDir = path.join(tmpRoot, "collector-data");
  const readyFile = path.join(tmpRoot, "ready.json");
  const appDbPath = path.join(tmpRoot, "app.sqlite");
  let collectorChild = null;
  let connA = null;
  let connB = null;

  try {
    collectorChild = spawn(
      binPath,
      [
        "serve",
        "--data-dir",
        dataDir,
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--ready-file",
        readyFile,
        "--max-age-seconds",
        "315360000",
      ],
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );

    const ready = await waitForReadyFile(readyFile, 15_000);
    assert.equal(ready.ready, true);
    const baseUrl = `http://${ready.listen_addr}`;
    const producerToken = fs.readFileSync(path.join(dataDir, "producer.token"), "utf8").trim();
    const adminToken = fs.readFileSync(path.join(dataDir, "admin.token"), "utf8").trim();

    connA = new DatabaseSync(appDbPath);
    connB = new DatabaseSync(appDbPath);
    connA.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA recursive_triggers = OFF;");
    connB.exec("PRAGMA busy_timeout = 5000;");
    connA.exec(`
      CREATE TABLE secrets_kv (k TEXT PRIMARY KEY NOT NULL, val TEXT, password TEXT, raw_blob BLOB);
      CREATE TABLE uniq_live (id INTEGER PRIMARY KEY, code TEXT UNIQUE, label TEXT);
      CREATE TABLE nopk_live (msg TEXT);
      INSERT INTO secrets_kv VALUES ('k_live', 'v0', 'CANARY_LIVE_PW_0', X'010203');
      INSERT INTO uniq_live VALUES (1, 'u1', 'old');
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: baseUrl,
      producerToken,
      projectId: "proj_live_sqlite",
      flushIntervalMs: 0,
      gzip: true,
    });

    const runId = "run_sqlite_live_01";
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "00f067aa0ba902b7";

    const insp = createSqliteInspector(connA, {
      client,
      mode: "dual",
      beginMode: "IMMEDIATE",
    });

    await client.withContext({ run_id: runId, trace_id: traceId, span_id: spanId }, async () => {
      // Tx 1: Connection B overwrite + credential canary + BLOB canary.
      await insp.transaction(
        (tx) => {
          tx.prepare("UPDATE secrets_kv SET val = ?, password = ?, raw_blob = ? WHERE k = ?").run(
            "v1",
            "CANARY_LIVE_PW_1",
            Buffer.from("CANARY_LIVE_BLOB_SECRET_1", "utf8"),
            "k_live",
          );
        },
        {
          commitExecutor(db, sql) {
            db.exec(sql);
            connB.exec("BEGIN IMMEDIATE");
            connB
              .prepare("UPDATE secrets_kv SET val = ?, password = ? WHERE k = ?")
              .run("v2", "CANARY_LIVE_PW_2", "k_live");
            connB.exec("COMMIT");
          },
        },
      );

      // Tx 2: INSERT OR REPLACE under recursive_triggers=0 -> dual disagreement preserved!
      await insp.transaction((tx) => {
        tx.prepare("INSERT OR REPLACE INTO uniq_live VALUES (?, ?, ?)").run(2n, "u1", "replaced");
      });

      // Noncausal snapshot diff + unchanged invariant check.
      const sBefore = insp.captureSnapshot({ refId: "cp_live_b", tables: ["uniq_live"] });
      const sAfter = insp.captureSnapshot({ refId: "cp_live_a", tables: ["uniq_live"] });
      insp.diffSnapshots(sBefore, sAfter, { concurrentWritersPossible: true });
      insp.verifyRowInvariant(sBefore, sAfter, {
        table: "uniq_live",
        primaryKeyDigest: computePrimaryKeyDigest("uniq_live", [sqliteValueFromJs(2n)]),
        checkKind: "row_unchanged",
        checkName: "live_row_2_unchanged",
      });

      // A misfiled checkpoint must stay inconclusive after collector ingestion.
      const mismatch = insp.captureSnapshot({ refId: "cp_live_bad", tables: ["uniq_live"] });
      mismatch.tables.get("uniq_live").table = "nopk_live";
      insp.diffSnapshots(sBefore, mismatch);
      insp.verifyRowInvariant(sBefore, mismatch, {
        table: "uniq_live",
        primaryKeyDigest: computePrimaryKeyDigest("uniq_live", [sqliteValueFromJs(2n)]),
        checkKind: "row_changed",
        checkName: "live_mismatched_identity",
      });
    });

    const flushRes = await client.flush();
    assert.equal(flushRes.ok, true);
    await client.shutdown();

    // Query persisted events via admin HTTP API.
    const evResp = await httpGetJson(
      `${baseUrl}/v1/admin/events?run_id=${encodeURIComponent(runId)}&limit=100`,
      { authorization: `Bearer ${adminToken}` },
    );
    assert.equal(evResp.status, 200, `admin events query failed: ${evResp.body}`);
    const records = evResp.json.events.map((row) => row.record);

    const dbTxs = records.filter((r) => r.kind === "db.tx");
    const dbChanges = records.filter((r) => r.kind === "db.change");
    const dbSnaps = records.filter((r) => r.kind === "db.snapshot_diff");
    const checks = records.filter((r) => r.kind === "check.invariant");

    assert.equal(dbTxs.length, 2, `expected 2 persisted db.tx events, got ${dbTxs.length}`);
    assert.ok(dbChanges.some((c) => c.evidence_source === "sqlite_changeset"));
    assert.ok(dbChanges.some((c) => c.evidence_source === "tx_journal" && c.completeness === "partial"));
    assert.ok(
      dbTxs.some((tx) => tx.payload.journal_vs_session_disagreement === true),
      "persisted db.tx must preserve dual-source disagreement",
    );
    assert.ok(
      dbTxs.some((tx) =>
        (tx.payload.table_coverage || []).some((cov) => cov.table === "nopk_live" && cov.completeness === "partial"),
      ),
      "persisted db.tx must preserve rowid-only no-PK table coverage gap",
    );
    assert.equal(dbSnaps.length, 2);
    const valid = dbSnaps.find((r) => r.payload.after_ref === "cp_live_a");
    assert.equal(valid.payload.causal_attribution_allowed, false);
    assert.equal(valid.payload.unchanged_verified, true);
    const gap = dbSnaps.find((r) => r.payload.after_ref === "cp_live_bad");
    assert.equal(gap.completeness, "partial");
    assert.equal(gap.payload.table_coverage.completeness, "partial");
    assert.equal(gap.payload.unchanged_verified, false);
    assert.equal(gap.payload.rows_deleted + gap.payload.rows_updated + gap.payload.rows_added, 0);
    assert.equal(checks.length, 2);
    const outcomes = new Map(checks.map((r) => [r.payload.check_name, r.payload.outcome]));
    assert.equal(outcomes.get("live_row_2_unchanged"), "passed");
    assert.equal(outcomes.get("live_mismatched_identity"), "inconclusive");

    // Verify CLI run view against live collector.
    const { stdout: cliRunStdout } = await execFileAsync(
      binPath,
      [
        "run",
        runId,
        "--url",
        baseUrl,
        "--token-file",
        path.join(dataDir, "admin.token"),
        "--json",
      ],
      { cwd: REPO_ROOT, timeout: 15_000 },
    );
    const runView = JSON.parse(cliRunStdout);
    assert.ok(runView.attributed_events.length >= 6);

    // Cleanly shut down collector so WAL flushes before raw disk byte scan.
    await execFileAsync(
      binPath,
      [
        "shutdown",
        "--url",
        baseUrl,
        "--token-file",
        path.join(dataDir, "admin.token"),
        "--json",
      ],
      { cwd: REPO_ROOT, timeout: 15_000 },
    );
    await new Promise((resolve) => collectorChild.once("exit", resolve));
    collectorChild = null;

    // Raw SQLite + WAL disk scan MUST find ZERO credential or raw BLOB canaries!
    for (const canary of [
      "CANARY_LIVE_PW_0",
      "CANARY_LIVE_PW_1",
      "CANARY_LIVE_PW_2",
      "CANARY_LIVE_BLOB_SECRET_1",
    ]) {
      const hits = scanDirForCanary(dataDir, canary);
      assert.deepEqual(hits, [], `canary ${canary} leaked to collector disk in: ${hits.join(", ")}`);
    }
  } finally {
    if (connA) connA.close();
    if (connB) connB.close();
    if (collectorChild) {
      collectorChild.kill("SIGKILL");
      await new Promise((resolve) => collectorChild.once("exit", resolve));
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
