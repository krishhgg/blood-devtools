import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { createDevToolsClient } from "../../node/src/index.mjs";
import {
  assertValidBatch,
  assertValidEnvelope,
  startMockCollector,
} from "../../node/test/helpers.mjs";
import {
  capturePgRowSnapshot,
  classifySqlStatement,
  computePgPkDigest,
  createPostgresInspector,
  recordPgRowInvariant,
  verifyPgRowInvariant,
} from "../src/index.mjs";
import { createEphemeralTestDatabase } from "./pg-helpers.mjs";

const TRACE_A = "4bf92f3577b34da6a3ce929d0e0e4736";
const TRACE_B = "5bf92f3577b34da6a3ce929d0e0e4737";
const TRACE_C = "6bf92f3577b34da6a3ce929d0e0e4738";
const TRACE_D = "7bf92f3577b34da6a3ce929d0e0e4739";
const SPAN_A = "00f067aa0ba902b7";
const SPAN_B = "00f067aa0ba902b8";
const SPAN_C = "00f067aa0ba902b9";
const SPAN_D = "00f067aa0ba902ba";

function validateAllCollectorEvents(collector) {
  assert.ok(collector.batches.length > 0, "expected at least one ingested batch");
  for (const batch of collector.batches) {
    assertValidBatch(batch);
  }
  const events = collector.allEvents();
  for (const ev of events) {
    assertValidEnvelope(ev);
  }
  return events;
}

test("PostgreSQL 16 cross-layer PK digest matches Blood bdev.dbdiff_pg and PL/pgSQL trigger", async () => {
  const expected = "sha256:a85780a40dd264f7f74dde49caa41fe0745074f36e27bca3c369a912372dccd5";
  assert.equal(computePgPkDigest("orders", ["id"], ["10"]), expected);

  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const collector = await startMockCollector();
  try {
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_digest_test",
      flushIntervalMs: 0,
      gzip: "never",
    });
    const inspector = createPostgresInspector({ client, pool });
    await inspector.install();

    const res = await pool.query(
      "SELECT _bdev_audit.compute_pk_digest('orders', ARRAY['id'], jsonb_build_object('id', 10)) AS d",
    );
    assert.equal(res.rows[0].d, expected);
    await client.shutdown();
  } finally {
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Case 1: 1-connection pool reuse, failed cleanup, and discarded broken connections leak zero tx/run state", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 1 });
  pool.on("error", () => {});
  const adminPool = new pg.Pool({ ...ephemeral.dbConfig, max: 1 });
  const collector = await startMockCollector();

  try {
    await adminPool.query(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY,
        owner_tag TEXT NOT NULL,
        balance INTEGER NOT NULL
      )
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_pool_reuse",
      projectId: "proj_pg_pool",
      flushIntervalMs: 0,
      maxBatchEvents: 50,
      gzip: "never",
    });
    const inspector = createPostgresInspector({ client, pool });
    await inspector.install(adminPool);
    await inspector.trackTable({ table: "accounts" }, adminPool);
    await inspector.refreshTrackedTables(adminPool);

    let pidA = null;
    let pidB = null;
    let pidD = null;

    // Request A on fresh 1-connection pool (pool_reused_connection: false).
    await client.withContext(
      { run_id: "run_pool_a", request_id: "req_pool_a", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        const conn = await inspector.connect();
        try {
          pidA = (await conn.rawClient.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          await conn.query("BEGIN");
          await conn.query("INSERT INTO accounts (id, owner_tag, balance) VALUES ($1, $2, $3)", [
            1,
            "run_a",
            100,
          ]);
          await conn.query("COMMIT");
        } finally {
          await conn.release();
        }
      },
    );

    // Request B reuses the EXACT same physical connection (pool_reused_connection: true)
    // and proves transaction-local bdev.* GUCs vanished cleanly after Request A's COMMIT!
    await client.withContext(
      { run_id: "run_pool_b", request_id: "req_pool_b", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        const conn = await inspector.connect();
        try {
          const check = await conn.rawClient.query(
            `SELECT
              pg_backend_pid() AS pid,
              NULLIF(current_setting('bdev.tx_id', true), '') AS leaked_tx,
              NULLIF(current_setting('bdev.run_id', true), '') AS leaked_run`,
          );
          pidB = check.rows[0].pid;
          assert.equal(pidB, pidA, "max:1 pool must reuse the same physical Postgres backend");
          assert.equal(check.rows[0].leaked_tx, null, "bdev.tx_id must not leak across pool reuse");
          assert.equal(check.rows[0].leaked_run, null, "bdev.run_id must not leak across pool reuse");

          await conn.query("BEGIN");
          await conn.query("INSERT INTO accounts (id, owner_tag, balance) VALUES ($1, $2, $3)", [
            2,
            "run_b",
            200,
          ]);
          await conn.query("COMMIT");
        } finally {
          await conn.release();
        }
      },
    );

    // Request C enters an open transaction, then the backend is forcefully terminated
    // so cleanup ROLLBACK fails and the broken connection MUST be discarded from the pool!
    await client.withContext(
      { run_id: "run_pool_c", request_id: "req_pool_c", trace_id: TRACE_C, span_id: SPAN_C },
      async () => {
        const conn = await inspector.connect();
        // Attach persistent error listener on rawClient so both FATAL 57P01 and the
        // subsequent TCP EOF error from pg_terminate_backend stay handled cleanly.
        conn.rawClient.on("error", () => {});
        try {
          await conn.query("BEGIN");
          await conn.query("INSERT INTO accounts (id, owner_tag, balance) VALUES ($1, $2, $3)", [
            3,
            "run_c_uncommitted",
            300,
          ]);
          // Terminate Request C's backend from admin connection -> forces cleanup ROLLBACK failure!
          await adminPool.query("SELECT pg_terminate_backend($1)", [pidA]);
          // Give pg socket a moment to observe EOF before release tries ROLLBACK.
          await new Promise((r) => setTimeout(r, 40));
        } finally {
          await conn.release();
        }
        assert.equal(conn.isBroken(), true, "failed cleanup must mark connection broken and discard it");
      },
    );

    // Request D checks out a brand-new healthy connection after Request C's broken socket was discarded.
    await client.withContext(
      { run_id: "run_pool_d", request_id: "req_pool_d", trace_id: TRACE_D, span_id: SPAN_D },
      async () => {
        const conn = await inspector.connect();
        try {
          const check = await conn.rawClient.query(
            `SELECT
              pg_backend_pid() AS pid,
              NULLIF(current_setting('bdev.tx_id', true), '') AS leaked_tx,
              NULLIF(current_setting('bdev.run_id', true), '') AS leaked_run`,
          );
          pidD = check.rows[0].pid;
          assert.notEqual(pidD, pidA, "broken connection must be discarded and replaced by a new PG backend");
          assert.equal(check.rows[0].leaked_tx, null);
          assert.equal(check.rows[0].leaked_run, null);

          await conn.query("BEGIN");
          await conn.query("INSERT INTO accounts (id, owner_tag, balance) VALUES ($1, $2, $3)", [
            4,
            "run_d",
            400,
          ]);
          await conn.query("COMMIT");
        } finally {
          await conn.release();
        }
      },
    );

    await client.flush();
    await client.shutdown();

    const events = validateAllCollectorEvents(collector);
    const txEvents = events.filter((e) => e.kind === "db.tx");
    const chgEvents = events.filter((e) => e.kind === "db.change");

    assert.equal(txEvents.length, 4, "expected 4 db.tx events (A, B, C aborted, D)");
    const txA = txEvents.find((e) => e.run_id === "run_pool_a");
    const txB = txEvents.find((e) => e.run_id === "run_pool_b");
    const txC = txEvents.find((e) => e.run_id === "run_pool_c");
    const txD = txEvents.find((e) => e.run_id === "run_pool_d");

    assert.equal(txA.payload.pool_reused_connection, false);
    assert.equal(txB.payload.pool_reused_connection, true);
    assert.equal(txA.connection_id, txB.connection_id, "A and B reused same logical connection_id");
    assert.notEqual(txA.tx_id, txB.tx_id, "distinct requests must get distinct tx_ids");
    assert.equal(txC.payload.outcome, "aborted");
    assert.equal(txC.durability, "rolled_back");
    assert.equal(txD.payload.pool_reused_connection, false, "new connection after discard is fresh");
    assert.notEqual(txD.connection_id, txA.connection_id);
    assert.equal(txD.durability, "committed");

    // Only A, B, and D committed; C emitted ZERO committed changes and ZERO rows in Postgres!
    assert.equal(chgEvents.length, 3);
    assert.deepEqual(
      chgEvents.map((e) => e.run_id).sort(),
      ["run_pool_a", "run_pool_b", "run_pool_d"],
    );
    const dbRows = await adminPool.query("SELECT id FROM accounts ORDER BY id");
    assert.deepEqual(
      dbRows.rows.map((r) => r.id),
      [1, 2, 4],
    );
  } finally {
    await pool.end();
    await adminPool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Case 2: nested and repeated same-name savepoints with RELEASE and ROLLBACK TO SAVEPOINT", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const collector = await startMockCollector();

  try {
    await pool.query("CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_savepoints",
      flushIntervalMs: 0,
      maxBatchEvents: 50,
      gzip: "never",
    });
    const inspector = createPostgresInspector({ client, pool });
    await inspector.install();
    await inspector.trackTable({ table: "ledger" });

    // Subcase A: nested & repeated same-name savepoint s1 -> s1 -> s2 -> ROLLBACK TO s1 -> RELEASE s1 -> RELEASE s1
    await client.withContext(
      { run_id: "run_sp_01", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query("INSERT INTO ledger (id, label) VALUES ($1, $2)", [1, "outer"]);
          await conn.query("SAVEPOINT s1");
          await conn.query("INSERT INTO ledger (id, label) VALUES ($1, $2)", [2, "outer_s1"]);
          await conn.query("SAVEPOINT s1");
          await conn.query("INSERT INTO ledger (id, label) VALUES ($1, $2)", [3, "inner_s1_dropped"]);
          await conn.query("SAVEPOINT s2");
          await conn.query("INSERT INTO ledger (id, label) VALUES ($1, $2)", [4, "s2_dropped"]);
          await conn.query("ROLLBACK TO SAVEPOINT s1");
          await conn.query("INSERT INTO ledger (id, label) VALUES ($1, $2)", [5, "inner_s1_kept"]);
          await conn.query("RELEASE SAVEPOINT s1");
          await conn.query("RELEASE SAVEPOINT s1");
        });
      },
    );

    // Subcase B: release inner s1 into outer s1, then roll back outer s1 (discards both!)
    // Also proves transactional TRUNCATE inside a rolled-back savepoint does NOT flag has_truncate!
    await client.withContext(
      { run_id: "run_sp_02", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query("INSERT INTO ledger (id, label) VALUES ($1, $2)", [10, "depth0_kept"]);
          await conn.query("SAVEPOINT s1");
          await conn.query("INSERT INTO ledger (id, label) VALUES ($1, $2)", [11, "outer_s1_dropped"]);
          await conn.query("SAVEPOINT s1");
          await conn.query("TRUNCATE TABLE ledger");
          await conn.query("INSERT INTO ledger (id, label) VALUES ($1, $2)", [12, "inner_merged_then_dropped"]);
          await conn.query("RELEASE SAVEPOINT s1");
          await conn.query("ROLLBACK TO SAVEPOINT s1");
          await conn.query("RELEASE SAVEPOINT s1");
        });
      },
    );

    await client.flush();
    await client.shutdown();

    const dbRows = await pool.query("SELECT id FROM ledger ORDER BY id");
    assert.deepEqual(
      dbRows.rows.map((r) => r.id),
      [1, 2, 5, 10],
    );

    const events = validateAllCollectorEvents(collector);
    const tx1 = events.find((e) => e.kind === "db.tx" && e.run_id === "run_sp_01");
    const chg1 = events.filter((e) => e.kind === "db.change" && e.run_id === "run_sp_01");
    const chg2 = events.filter((e) => e.kind === "db.change" && e.run_id === "run_sp_02");

    assert.equal(tx1.durability, "committed");
    assert.equal(tx1.payload.savepoints.length, 6);
    assert.deepEqual(
      tx1.payload.savepoints.map((s) => `${s.name}:${s.action}:${s.depth}`),
      [
        "s1:savepoint:1",
        "s1:savepoint:2",
        "s2:savepoint:3",
        "s1:rollback_to:2",
        "s1:release:1",
        "s1:release:0",
      ],
    );

    assert.equal(chg1.length, 3, "only surviving rows 1, 2, 5 emit db.change");
    assert.deepEqual(
      chg1.map((c) => c.payload.primary_key_digest),
      [
        computePgPkDigest("ledger", ["id"], ["1"]),
        computePgPkDigest("ledger", ["id"], ["2"]),
        computePgPkDigest("ledger", ["id"], ["5"]),
      ],
    );
    assert.equal(chg2.length, 1, "subcase B keeps only depth-0 row 10");
    assert.equal(chg2[0].payload.primary_key_digest, computePgPkDigest("ledger", ["id"], ["10"]));
    const tx2 = events.find((e) => e.kind === "db.tx" && e.run_id === "run_sp_02");
    assert.equal(tx2.payload.has_truncate, false, "rolled-back TRUNCATE inside savepoint must not set has_truncate");
    assert.equal(tx2.completeness, "complete");
  } finally {
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Case 3: DEFERRABLE INITIALLY DEFERRED failure at COMMIT and COMMIT returning ROLLBACK tag emit zero committed changes and drop DETAIL", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const collector = await startMockCollector();

  try {
    await pool.query(`
      CREATE TABLE coupons (
        id INTEGER PRIMARY KEY,
        code TEXT NOT NULL,
        CONSTRAINT coupons_code_uniq UNIQUE (code) DEFERRABLE INITIALLY DEFERRED
      )
    `);
    await pool.query("INSERT INTO coupons (id, code) VALUES (1, 'CANARY_DEFERRED_SECRET_CODE')");

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_deferred",
      flushIntervalMs: 0,
      maxBatchEvents: 50,
      gzip: "never",
    });
    const inspector = createPostgresInspector({ client, pool });
    await inspector.install();
    await inspector.trackTable({ table: "coupons" });

    // Subcase 3A: Deferred unique constraint violation throws AT COMMIT!
    await client.withContext(
      { run_id: "run_deferred_01", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        const conn = await inspector.connect();
        try {
          await conn.query("BEGIN");
          await conn.query("INSERT INTO coupons (id, code) VALUES ($1, $2)", [2, "valid_until_commit"]);
          // Succeeds during INSERT because constraint is DEFERRABLE INITIALLY DEFERRED!
          await conn.query("INSERT INTO coupons (id, code) VALUES ($1, $2)", [
            3,
            "CANARY_DEFERRED_SECRET_CODE",
          ]);
          await assert.rejects(
            () => conn.query("COMMIT"),
            (err) => err.code === "23505" && String(err.detail ?? "").includes("CANARY_DEFERRED_SECRET_CODE"),
          );
        } finally {
          await conn.release();
        }
      },
    );

    // Subcase 3B: Earlier statement fails inside tx -> Postgres enters aborted state ->
    // app sends COMMIT -> Postgres resolves with command tag `ROLLBACK` and NO error!
    await client.withContext(
      { run_id: "run_commit_tag_rb", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        const conn = await inspector.connect();
        try {
          await conn.query("BEGIN");
          await conn.query("INSERT INTO coupons (id, code) VALUES ($1, $2)", [4, "aborted_valid_row"]);
          await assert.rejects(
            () => conn.query("INSERT INTO coupons (id, code) VALUES ($1, $2)", [1, "dup_pk_now"]),
            (err) => err.code === "23505",
          );
          const commitRes = await conn.query("COMMIT");
          assert.equal(commitRes.command, "ROLLBACK", "Postgres returns command tag ROLLBACK on aborted tx COMMIT");
        } finally {
          await conn.release();
        }
      },
    );

    await client.flush();
    await client.shutdown();

    const events = validateAllCollectorEvents(collector);
    const wire = JSON.stringify(events);
    assert.ok(
      !wire.includes("CANARY_DEFERRED_SECRET_CODE"),
      `Postgres error DETAIL leaked into telemetry: ${wire}`,
    );

    const txDef = events.find((e) => e.kind === "db.tx" && e.run_id === "run_deferred_01");
    assert.equal(txDef.payload.outcome, "rolled_back");
    assert.equal(txDef.durability, "rolled_back");
    assert.equal(txDef.payload.deferred_constraint_failed, true);

    const txTagRb = events.find((e) => e.kind === "db.tx" && e.run_id === "run_commit_tag_rb");
    assert.equal(txTagRb.payload.outcome, "rolled_back");
    assert.equal(txTagRb.durability, "rolled_back");

    const chgEvents = events.filter((e) => e.kind === "db.change");
    assert.equal(chgEvents.length, 0, "rolled-back transactions must emit ZERO committed db.change events");

    const remaining = await pool.query("SELECT id FROM coupons ORDER BY id");
    assert.deepEqual(
      remaining.rows.map((r) => r.id),
      [1],
    );
  } finally {
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Case 4 & Case 5: ambiguous commit -> durability unknown; confirmed commit + journal read failure -> durability committed + completeness partial", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  pool.on("error", () => {});
  const adminPool = new pg.Pool({ ...ephemeral.dbConfig, max: 1 });
  const collector = await startMockCollector();

  try {
    await adminPool.query("CREATE TABLE payments (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL)");
    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_ambig_jmiss",
      flushIntervalMs: 0,
      maxBatchEvents: 50,
      gzip: "never",
    });

    // Case 4: Ambiguous commit via real backend disconnect mid-COMMIT.
    const ambigInspector = createPostgresInspector({
      client,
      pool,
      hooks: {
        async onBeforeCommit({ pgClient }) {
          pgClient.on("error", () => {});
          const err = new Error("Connection terminated unexpectedly during COMMIT");
          err.code = "ECONNRESET";
          err.bdevAmbiguousCommit = true;
          pgClient.connection?.stream?.destroy(err);
          throw err;
        },
      },
    });
    await ambigInspector.install(adminPool);
    await ambigInspector.trackTable({ table: "payments" }, adminPool);
    await ambigInspector.refreshTrackedTables(adminPool);

    await client.withContext(
      { run_id: "run_ambiguous_01", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        const conn = await ambigInspector.connect();
        try {
          await conn.query("BEGIN");
          await conn.query("INSERT INTO payments (id, amount) VALUES ($1, $2)", [1, 500]);
          await assert.rejects(() => conn.query("COMMIT"), /Connection terminated/);
        } finally {
          await conn.release();
        }
        assert.equal(conn.isBroken(), true);
      },
    );

    // Case 5: Real PostgreSQL COMMIT succeeds, then journal read fails!
    const jmissInspector = createPostgresInspector({
      client,
      pool,
      hooks: {
        async onReadJournal() {
          const err = new Error("permission denied for table tx_journal");
          err.code = "42501";
          err.detail = "Key (secret)=(CANARY_JOURNAL_READ_DETAIL) denied";
          throw err;
        },
      },
    });
    await jmissInspector.refreshTrackedTables(adminPool);

    await client.withContext(
      { run_id: "run_jmiss_01", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        await jmissInspector.withTransaction(async (conn) => {
          await conn.query("INSERT INTO payments (id, amount) VALUES ($1, $2)", [2, 999]);
        });
      },
    );

    await client.flush();
    await client.shutdown();

    // Confirm payment id=2 ACTUALLY committed in Postgres 16 despite journal read failure!
    const rows = await adminPool.query("SELECT id, amount FROM payments ORDER BY id");
    assert.deepEqual(rows.rows, [{ id: 2, amount: 999 }]);

    const events = validateAllCollectorEvents(collector);
    const wire = JSON.stringify(events);
    assert.ok(!wire.includes("CANARY_JOURNAL_READ_DETAIL"), "journal error DETAIL must be stripped");

    const txAmbig = events.find((e) => e.kind === "db.tx" && e.run_id === "run_ambiguous_01");
    assert.equal(txAmbig.payload.outcome, "ambiguous_commit");
    assert.equal(txAmbig.durability, "unknown");
    assert.equal(txAmbig.completeness, "partial");
    assert.equal(
      events.filter((e) => e.kind === "db.change" && e.run_id === "run_ambiguous_01").length,
      0,
    );

    const txJmiss = events.find((e) => e.kind === "db.tx" && e.run_id === "run_jmiss_01");
    assert.equal(txJmiss.payload.outcome, "committed_journal_missing");
    assert.equal(txJmiss.durability, "committed");
    assert.equal(txJmiss.completeness, "partial");
    assert.equal(txJmiss.payload.journal_vs_session_disagreement, true);
    assert.ok(
      txJmiss.payload.table_coverage.some(
        (tc) => tc.table === "payments" && tc.completeness === "partial",
      ),
      "expected explicit partial coverage gap for payments",
    );
    assert.equal(
      events.filter((e) => e.kind === "db.change" && e.run_id === "run_jmiss_01").length,
      0,
    );
  } finally {
    await pool.end();
    await adminPool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Case 6: autocommit DML, FK ON DELETE CASCADE, PK UPDATE, untracked/unsupported tables, and TRUNCATE gap", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const collector = await startMockCollector();

  try {
    await pool.query(`
      CREATE TABLE parents (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL
      );
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE ON UPDATE CASCADE,
        note TEXT NOT NULL
      );
      CREATE TABLE untracked_audit (
        id INTEGER PRIMARY KEY,
        msg TEXT NOT NULL
      );
      CREATE TABLE no_pk_table (
        note TEXT NOT NULL
      );
      CREATE TABLE tenant_items (
        tenant_id TEXT NOT NULL,
        sku TEXT NOT NULL,
        qty INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, sku)
      );
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_case6",
      flushIntervalMs: 0,
      maxBatchEvents: 100,
      gzip: "never",
    });
    const inspector = createPostgresInspector({ client, pool });
    await inspector.install();
    await inspector.trackTable({ table: "parents" });
    await inspector.trackTable({ table: "children" });
    await inspector.trackTable({ table: "tenant_items" });

    // Unsupported table (no PK) is explicitly reported as unsupported.
    const noPkTrack = await inspector.trackTable({ table: "no_pk_table" });
    assert.equal(noPkTrack.tracked, false);

    // 6a: Autocommit DML (no BEGIN/COMMIT).
    await client.withContext(
      { run_id: "run_case6_auto", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        await inspector.query("INSERT INTO parents (id, title) VALUES ($1, $2)", [1, "p1"]);
        await inspector.query("INSERT INTO children (id, parent_id, note) VALUES ($1, $2, $3)", [
          101,
          1,
          "c1",
        ]);
        await inspector.query("INSERT INTO parents (id, title) VALUES ($1, $2)", [2, "p2"]);
        await inspector.query("INSERT INTO children (id, parent_id, note) VALUES ($1, $2, $3)", [
          201,
          2,
          "c2",
        ]);
      },
    );

    // 6b & 6c: Primary-key UPDATE (single + composite PK) + FK ON DELETE CASCADE.
    await client.withContext(
      { run_id: "run_case6_pk_cascade", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query("UPDATE parents SET id = $1, title = $2 WHERE id = $3", [10, "p1_renamed", 1]);
          await conn.query("DELETE FROM parents WHERE id = $1", [2]);
          await conn.query("INSERT INTO tenant_items (tenant_id, sku, qty) VALUES ($1, $2, $3)", [
            "t1",
            "sku_old",
            5,
          ]);
          await conn.query(
            "UPDATE tenant_items SET sku = $1, qty = $2 WHERE tenant_id = $3 AND sku = $4",
            ["sku_new", 6, "t1", "sku_old"],
          );
        });
      },
    );

    // 6d & 6e: Untracked table write + unsupported table write + TRUNCATE CASCADE.
    await client.withContext(
      { run_id: "run_case6_gaps", trace_id: TRACE_C, span_id: SPAN_C },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query("INSERT INTO untracked_audit (id, msg) VALUES ($1, $2)", [1, "u1"]);
          await conn.query("INSERT INTO no_pk_table (note) VALUES ($1)", ["nopk"]);
          await conn.query("TRUNCATE TABLE parents CASCADE");
        });
      },
    );

    await client.flush();
    await client.shutdown();

    const events = validateAllCollectorEvents(collector);

    // Verify 6a autocommit.
    const autoTxs = events.filter((e) => e.kind === "db.tx" && e.run_id === "run_case6_auto");
    assert.equal(autoTxs.length, 4);
    assert.ok(autoTxs.every((tx) => tx.payload.autocommit === true && tx.durability === "committed"));
    const autoChgs = events.filter((e) => e.kind === "db.change" && e.run_id === "run_case6_auto");
    assert.equal(autoChgs.length, 4);

    // Verify 6b & 6c: PK UPDATE + ON DELETE CASCADE.
    const pkCascadeChgs = events.filter(
      (e) => e.kind === "db.change" && e.run_id === "run_case6_pk_cascade",
    );
    const pkUpd = pkCascadeChgs.find(
      (c) => c.payload.table === "parents" && c.payload.operation === "update",
    );
    assert.ok(pkUpd, "expected PK update on parents");
    assert.equal(pkUpd.payload.primary_key_changed, true);
    assert.equal(pkUpd.payload.old_primary_key_digest, computePgPkDigest("parents", ["id"], ["1"]));
    assert.equal(pkUpd.payload.primary_key_digest, computePgPkDigest("parents", ["id"], ["10"]));

    const cascadeDel = pkCascadeChgs.find(
      (c) => c.payload.table === "children" && c.payload.operation === "delete",
    );
    assert.ok(cascadeDel, "expected cascaded child delete");
    assert.equal(cascadeDel.payload.via_cascade_or_trigger, true);
    assert.equal(cascadeDel.payload.primary_key_digest, computePgPkDigest("children", ["id"], ["201"]));

    const compPkUpd = pkCascadeChgs.find(
      (c) => c.payload.table === "tenant_items" && c.payload.operation === "update",
    );
    assert.ok(compPkUpd, "expected composite PK update on tenant_items");
    assert.deepEqual(compPkUpd.payload.primary_key_columns, ["tenant_id", "sku"]);
    assert.equal(compPkUpd.payload.primary_key_changed, true);
    assert.equal(
      compPkUpd.payload.old_primary_key_digest,
      computePgPkDigest("tenant_items", ["tenant_id", "sku"], ["t1", "sku_old"]),
    );
    assert.equal(
      compPkUpd.payload.primary_key_digest,
      computePgPkDigest("tenant_items", ["tenant_id", "sku"], ["t1", "sku_new"]),
    );

    // Verify 6d & 6e: untracked, unsupported, and TRUNCATE CASCADE coverage gaps.
    const gapTx = events.find((e) => e.kind === "db.tx" && e.run_id === "run_case6_gaps");
    assert.equal(gapTx.durability, "committed");
    assert.equal(gapTx.completeness, "partial");
    assert.equal(gapTx.payload.has_truncate, true);
    const covByTable = new Map(gapTx.payload.table_coverage.map((tc) => [tc.table, tc]));
    assert.equal(covByTable.get("untracked_audit")?.completeness, "unsupported");
    assert.equal(covByTable.get("no_pk_table")?.completeness, "unsupported");
    assert.equal(covByTable.get("parents")?.completeness, "partial");
    assert.equal(covByTable.get("children")?.completeness, "partial");

    const truncQuery = events.find(
      (e) => e.kind === "db.query" && e.run_id === "run_case6_gaps" && e.payload.is_truncate === true,
    );
    assert.ok(truncQuery, "expected db.query marked is_truncate=true");
    assert.equal(truncQuery.payload.statement_only, true);
  } finally {
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Case 7 & Pre-journal default-deny & Row Invariants: concurrent writer isolation, pre-journal credential exclusion, and row_unchanged/row_changed checks", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const externalClient = new pg.Client(ephemeral.dbConfig);
  const collector = await startMockCollector();

  try {
    await externalClient.connect();
    await pool.query(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        email TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        api_key TEXT NOT NULL,
        profile JSONB NOT NULL DEFAULT '{}'::jsonb
      )
    `);

    // 1. Default-deny client: ZERO row values stored in PostgreSQL _bdev_audit.tx_journal!
    const defaultClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_case7_def",
      projectId: "proj_pg_sec",
      flushIntervalMs: 0,
      maxBatchEvents: 50,
      gzip: "never",
    });
    const defInspector = createPostgresInspector({ client: defaultClient, pool });
    await defInspector.install();
    const trackRes = await defInspector.trackTable({
      table: "users",
      approvedColumns: ["status", "profile", "password_hash", "api_key"],
    });
    assert.equal(trackRes.tracked, true);
    assert.deepEqual(trackRes.approvedColumns, ["status", "profile"]);
    assert.deepEqual(trackRes.excludedCredentialColumns.sort(), ["api_key", "password_hash"]);

    await defaultClient.withContext(
      { run_id: "run_default_deny_01", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        await defInspector.withTransaction(async (conn) => {
          await conn.query(
            `INSERT INTO users (id, status, email, password_hash, api_key, profile)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              1,
              "active",
              "CANARY_DEFAULT_EMAIL@example.com",
              "CANARY_DEFAULT_PW_HASH",
              "sk-CANARY_DEFAULT_APIKEY_9999",
              JSON.stringify({ theme: "dark", password: "CANARY_DEFAULT_JSON_PW" }),
            ],
          );
        });
      },
    );

    // Inspect raw PostgreSQL _bdev_audit.tx_journal directly: ZERO values captured under default-deny!
    const rawJournalDefault = await pool.query("SELECT * FROM _bdev_audit.tx_journal");
    assert.equal(rawJournalDefault.rows.length, 1);
    assert.equal(rawJournalDefault.rows[0].values_omitted, true);
    assert.equal(rawJournalDefault.rows[0].before_values, null);
    assert.equal(rawJournalDefault.rows[0].after_values, null);
    assert.ok(!JSON.stringify(rawJournalDefault.rows).includes("CANARY_DEFAULT_"));

    // 2. Scoped synthetic opt-in client: even if someone manually forces credential columns
    // into _bdev_audit.tracked_tables, the PL/pgSQL trigger STILL blocks them pre-journal!
    await pool.query(
      `UPDATE _bdev_audit.tracked_tables
          SET approved_columns = ARRAY['status', 'profile', 'password_hash', 'api_key']
        WHERE table_name = 'users'`,
    );

    const synthClient = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_case7_synth",
      projectId: "proj_pg_sec",
      flushIntervalMs: 0,
      maxBatchEvents: 50,
      gzip: "never",
      syntheticOptIn: {
        syntheticOptIn: true,
        localTestTarget: true,
        projectId: "proj_pg_sec",
        allowRowValues: true,
      },
    });
    const synthInspector = createPostgresInspector({ client: synthClient, pool });
    await synthInspector.refreshTrackedTables();

    const watermarkBefore = await synthInspector.captureJournalWatermark();

    // Active run with concurrent external writer + before/after row invariant checks!
    let extFlush = null;
    await synthClient.withContext(
      { run_id: "run_concurrent_synth", fork_id: "fork_active_01", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        const unchangedProof = await verifyPgRowInvariant(
          pool,
          synthClient,
          {
            checkName: "user_1_remains_unchanged",
            checkKind: "row_unchanged",
            table: "users",
            pkColumns: ["id"],
            pkValues: [1],
          },
          async () => {
            await synthInspector.withTransaction(async (conn) => {
              await conn.query(
                `INSERT INTO users (id, status, email, password_hash, api_key, profile)
                 VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
                [
                  2,
                  "trial_ok",
                  "CANARY_UNAPPROVED_EMAIL@example.com",
                  "CANARY_SYNTH_PW_HASH",
                  "sk-CANARY_SYNTH_APIKEY_8888",
                  JSON.stringify({
                    plan: "synthetic_pro",
                    password: "CANARY_SYNTH_JSON_PW",
                    note: "Bearer CANARY_SYNTH_INLINE_BEARER",
                  }),
                ],
              );

              // Concurrent external writer on an uninstrumented raw pg.Client!
              await externalClient.query(
                `INSERT INTO users (id, status, email, password_hash, api_key, profile)
                 VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
                [
                  99,
                  "external_bg",
                  "CANARY_EXT_EMAIL@example.com",
                  "CANARY_EXT_PW",
                  "sk-CANARY_EXT_KEY_7777",
                  "{}",
                ],
              );
            });
          },
        );
        assert.equal(unchangedProof.before.digest, unchangedProof.after.digest);

        // Also test explicit `row_changed` check when user 2 is updated.
        const before2 = await capturePgRowSnapshot(pool, {
          table: "users",
          pkColumns: ["id"],
          pkValues: [2],
        });
        await synthInspector.query("UPDATE users SET status = $1 WHERE id = $2", ["paid", 2]);
        const after2 = await capturePgRowSnapshot(pool, {
          table: "users",
          pkColumns: ["id"],
          pkValues: [2],
        });
        assert.notEqual(before2.digest, after2.digest);
        recordPgRowInvariant(synthClient, {
          checkName: "user_2_status_changed",
          checkKind: "row_changed",
          before: before2,
          after: after2,
        });

        // Even when called INSIDE an active withContext(run_id, fork_id, trace_id),
        // flushObservedExternalWrites must emit ZERO run_id, fork_id, or trace_id!
        extFlush = await synthInspector.flushObservedExternalWrites(pool, {
          afterSeq: watermarkBefore,
        });
      },
    );

    assert.equal(extFlush.count, 1, "external concurrent writer must be observed once");

    // Verify raw PostgreSQL _bdev_audit.tx_journal itself contains ZERO unapproved or credential canaries!
    const rawJournalAll = await pool.query("SELECT * FROM _bdev_audit.tx_journal ORDER BY seq");
    const rawJournalText = JSON.stringify(rawJournalAll.rows);
    assert.ok(!rawJournalText.includes("CANARY_"), `Pre-journal leak into Postgres tx_journal: ${rawJournalText}`);
    const user2Row = rawJournalAll.rows.find(
      (r) => r.op === "insert" && r.pk_digest === computePgPkDigest("users", ["id"], ["2"]),
    );
    assert.ok(user2Row, "expected user 2 insert journal row");
    assert.equal(user2Row.values_omitted, false);
    assert.deepEqual(user2Row.approved_columns, ["status", "profile"]);
    assert.equal(
      user2Row.after_values.find((v) => v.column === "status")?.value_preview,
      "trial_ok",
    );

    await defaultClient.flush();
    await defaultClient.shutdown();
    await synthClient.flush();
    await synthClient.shutdown();

    const events = validateAllCollectorEvents(collector);
    const wire = JSON.stringify(events);
    assert.ok(!wire.includes("CANARY_"), `Canary leaked into emitted events: ${wire}`);

    // Verify concurrent external writer event has ZERO run_id / trace_id attribution!
    const extChg = events.find(
      (e) =>
        e.kind === "db.change" &&
        e.payload.primary_key_digest === computePgPkDigest("users", ["id"], ["99"]),
    );
    assert.ok(extChg, "expected external concurrent writer db.change event");
    assert.equal(extChg.run_id, undefined, "external writer must NEVER be attributed to active run");
    assert.equal(extChg.fork_id, undefined, "external writer must NEVER inherit active fork_id");
    assert.equal(extChg.trace_id, undefined, "external writer must NEVER borrow active trace_id");
    assert.ok(extChg.tx_id.startsWith("pgxid_"));
    assert.ok(extChg.connection_id.startsWith("pgpid_"));
    assert.equal(extChg.payload.values_omitted, true);

    // Verify row_unchanged and row_changed check.invariant events.
    const chkUnchanged = events.find(
      (e) => e.kind === "check.invariant" && e.payload.check_name === "user_1_remains_unchanged",
    );
    assert.equal(chkUnchanged.payload.check_kind, "row_unchanged");
    assert.equal(chkUnchanged.payload.outcome, "passed");
    assert.equal(chkUnchanged.payload.before_observed, true);
    assert.equal(chkUnchanged.payload.after_observed, true);
    assert.equal(chkUnchanged.payload.before_digest, chkUnchanged.payload.after_digest);

    const chkChanged = events.find(
      (e) => e.kind === "check.invariant" && e.payload.check_name === "user_2_status_changed",
    );
    assert.equal(chkChanged.payload.check_kind, "row_changed");
    assert.equal(chkChanged.payload.outcome, "passed");
    assert.notEqual(chkChanged.payload.before_digest, chkChanged.payload.after_digest);
  } finally {
    await externalClient.end();
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Review regressions: serialized concurrent autocommit, autocommit hook rollback, commit-safe external polling, modifying CTE gaps, quoted savepoints, microsecond timestamps, and PK INCLUDE", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 1 });
  pool.on("error", () => {});
  const extA = new pg.Client(ephemeral.dbConfig);
  const extB = new pg.Client(ephemeral.dbConfig);
  const admin = new pg.Client(ephemeral.dbConfig);
  const collector = await startMockCollector();

  try {
    await extA.connect();
    await extB.connect();
    await admin.connect();

    await admin.query(`
      CREATE TABLE tracked_orders (
        id INTEGER NOT NULL,
        status TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT '2026-12-27T12:00:00.123001Z',
        PRIMARY KEY (id) INCLUDE (status)
      );
      CREATE TABLE untracked_sink (
        id INTEGER PRIMARY KEY
      );
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_regressions",
      flushIntervalMs: 0,
      maxBatchEvents: 200,
      gzip: "never",
    });

    let failNextBeforeCommit = false;
    const inspector = createPostgresInspector({
      client,
      pool,
      hooks: {
        async onBeforeCommit() {
          if (failNextBeforeCommit) {
            failNextBeforeCommit = false;
            throw new Error("simulated pre-commit hook failure");
          }
        },
      },
    });
    await inspector.install(admin);

    // 1. PRIMARY KEY (id) INCLUDE (status) MUST discover ONLY ["id"]!
    const trackRes = await inspector.trackTable({ table: "tracked_orders" }, admin);
    assert.equal(trackRes.tracked, true);
    assert.deepEqual(trackRes.pkColumns, ["id"]);

    // 2. Concurrent Promise.all autocommit mutations on one wrapped client MUST
    //    serialize into independent transactions (failing first must NOT roll back second!).
    await client.withContext(
      { run_id: "run_reg_serial", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        const conn = await inspector.connect();
        try {
          const [res1, res2, res3] = await Promise.allSettled([
            conn.query("INSERT INTO tracked_orders (id, status) VALUES ($1, $2)", [1, "ok_1"]),
            conn.query("INSERT INTO tracked_orders (id, status) VALUES ($1, $2)", [1, "dup_fail"]),
            conn.query("INSERT INTO tracked_orders (id, status) VALUES ($1, $2)", [2, "ok_2"]),
          ]);
          assert.equal(res1.status, "fulfilled");
          assert.equal(res2.status, "rejected");
          assert.equal(res3.status, "fulfilled");

          // Ordinary non-key UPDATE on INCLUDE column `status` MUST have primary_key_changed: false!
          await conn.query("UPDATE tracked_orders SET status = $1 WHERE id = $2", ["shipped", 1]);
        } finally {
          await conn.release();
        }
      },
    );

    // 3. Throwing onBeforeCommit during autocommit MUST roll back before clearing tx
    //    so max:1 pool checkout stays clean with zero pending uncommitted transaction!
    failNextBeforeCommit = true;
    await client.withContext(
      { run_id: "run_reg_autocommit_rb", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        await assert.rejects(
          () => inspector.query("INSERT INTO tracked_orders (id, status) VALUES ($1, $2)", [3, "must_rb"]),
          /simulated pre-commit hook failure/,
        );
      },
    );
    const check3 = await admin.query("SELECT id FROM tracked_orders WHERE id = 3");
    assert.equal(check3.rows.length, 0, "aborted autocommit must roll back row 3");

    // 4. Modifying CTE touching tracked + untracked table MUST downgrade completeness to partial!
    await client.withContext(
      { run_id: "run_reg_cte", trace_id: TRACE_C, span_id: SPAN_C },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query(
            `WITH ins AS (
               INSERT INTO tracked_orders (id, status) VALUES (4, 'cte_ok') RETURNING id
             )
             INSERT INTO untracked_sink (id) SELECT id FROM ins`,
          );
        });
      },
    );

    // 5. Quoted case-sensitive savepoints ("A" vs "a") in real PostgreSQL 16!
    await client.withContext(
      { run_id: "run_reg_quoted_sp", trace_id: TRACE_D, span_id: SPAN_D },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query("INSERT INTO tracked_orders (id, status) VALUES ($1, $2)", [5, "kept_depth0"]);
          await conn.query('SAVEPOINT "A"');
          await conn.query("INSERT INTO tracked_orders (id, status) VALUES ($1, $2)", [6, "dropped_A"]);
          await conn.query('SAVEPOINT "a"');
          await conn.query("INSERT INTO tracked_orders (id, status) VALUES ($1, $2)", [7, "dropped_a"]);
          await conn.query('ROLLBACK TO SAVEPOINT "A"');
          await conn.query('RELEASE SAVEPOINT "A"');
        });
      },
    );
    const spRows = await admin.query("SELECT id FROM tracked_orders WHERE id IN (5, 6, 7) ORDER BY id");
    assert.deepEqual(
      spRows.rows.map((r) => r.id),
      [5],
    );

    // 6. Microsecond timestamp precision preserved in capturePgRowSnapshot!
    const tsBefore = await capturePgRowSnapshot(admin, {
      table: "tracked_orders",
      pkColumns: ["id"],
      pkValues: [1],
    });
    await admin.query(
      "UPDATE tracked_orders SET updated_at = '2026-12-27T12:00:00.123999Z' WHERE id = 1",
    );
    const tsAfter = await capturePgRowSnapshot(admin, {
      table: "tracked_orders",
      pkColumns: ["id"],
      pkValues: [1],
    });
    assert.notEqual(
      tsBefore.digest,
      tsAfter.digest,
      "sub-millisecond timestamp update (.123001Z -> .123999Z) must change row digest",
    );
    await client.withContext(
      { run_id: "run_reg_ts", trace_id: TRACE_A, span_id: SPAN_A },
      () => {
        recordPgRowInvariant(client, {
          checkName: "microsecond_ts_changed",
          checkKind: "row_changed",
          before: tsBefore,
          after: tsAfter,
        });
        recordPgRowInvariant(client, {
          checkName: "microsecond_ts_not_unchanged",
          checkKind: "row_unchanged",
          before: tsBefore,
          after: tsAfter,
        });
      },
    );

    // 7. Commit-safe external journal polling across overlapping external transactions:
    //    extA allocates LOWER seq and stays open; extB allocates HIGHER seq and commits;
    //    Poll 1 sees extB; then extA commits; Poll 2 MUST see extA without re-emitting extB!
    const startCursor = await inspector.captureJournalWatermark(admin);
    await extA.query("BEGIN");
    await extA.query("INSERT INTO tracked_orders (id, status) VALUES (901, 'ext_a_slow')");
    await extB.query("BEGIN");
    await extB.query("INSERT INTO tracked_orders (id, status) VALUES (902, 'ext_b_fast')");
    await extB.query("COMMIT");

    const poll1 = await inspector.flushObservedExternalWrites(admin, { cursor: startCursor });
    assert.equal(poll1.count, 1, "Poll 1 observes committed extB (higher seq)");

    await extA.query("COMMIT");
    const poll2 = await inspector.flushObservedExternalWrites(admin, { cursor: poll1.cursor });
    assert.equal(poll2.count, 1, "Poll 2 observes late-committing extA (lower seq)");

    const poll3 = await inspector.flushObservedExternalWrites(admin, { cursor: poll2.cursor });
    assert.equal(poll3.count, 0, "Poll 3 emits zero duplicates after cursor advances safely");

    await client.flush();
    await client.shutdown();

    const events = validateAllCollectorEvents(collector);

    // Assert #1 + #2: serialized autocommit + INCLUDE PK not changed on status update.
    const serialTxs = events.filter((e) => e.kind === "db.tx" && e.run_id === "run_reg_serial");
    assert.equal(serialTxs.length, 4, "3 inserts + 1 update serialized into 4 distinct autocommit txs");
    assert.equal(new Set(serialTxs.map((t) => t.tx_id)).size, 4);
    const statusUpd = events.find(
      (e) =>
        e.kind === "db.change" &&
        e.run_id === "run_reg_serial" &&
        e.payload.operation === "update",
    );
    assert.ok(statusUpd);
    assert.equal(statusUpd.payload.primary_key_changed, false);
    assert.deepEqual(statusUpd.payload.primary_key_columns, ["id"]);
    assert.equal(
      statusUpd.payload.primary_key_digest,
      computePgPkDigest("tracked_orders", ["id"], ["1"]),
    );

    // Assert #4: modifying CTE downgraded completeness to partial & recorded untracked_sink.
    const cteTx = events.find((e) => e.kind === "db.tx" && e.run_id === "run_reg_cte");
    assert.equal(cteTx.completeness, "partial");
    assert.ok(
      cteTx.payload.table_coverage.some(
        (tc) => tc.table === "untracked_sink" && tc.completeness === "unsupported",
      ),
    );

    // Assert #5: quoted savepoints kept exact case ("A" vs "a") and only row 5 emitted.
    const spTx = events.find((e) => e.kind === "db.tx" && e.run_id === "run_reg_quoted_sp");
    assert.deepEqual(
      spTx.payload.savepoints.map((s) => `${s.name}:${s.action}`),
      ["A:savepoint", "a:savepoint", "A:rollback_to", "A:release"],
    );
    const spChgs = events.filter((e) => e.kind === "db.change" && e.run_id === "run_reg_quoted_sp");
    assert.equal(spChgs.length, 1);
    assert.equal(
      spChgs[0].payload.primary_key_digest,
      computePgPkDigest("tracked_orders", ["id"], ["5"]),
    );

    // Assert #6: microsecond timestamp invariant checks.
    const tsChanged = events.find(
      (e) => e.kind === "check.invariant" && e.payload.check_name === "microsecond_ts_changed",
    );
    const tsNotUnchanged = events.find(
      (e) => e.kind === "check.invariant" && e.payload.check_name === "microsecond_ts_not_unchanged",
    );
    assert.equal(tsChanged.payload.outcome, "passed");
    assert.equal(tsNotUnchanged.payload.outcome, "failed");

    // Assert #7: BOTH extB (902) AND late-committing extA (901) observed exactly once!
    const extEvents = events.filter(
      (e) =>
        e.kind === "db.change" &&
        e.run_id === undefined &&
        (e.payload.primary_key_digest === computePgPkDigest("tracked_orders", ["id"], ["901"]) ||
          e.payload.primary_key_digest === computePgPkDigest("tracked_orders", ["id"], ["902"])),
    );
    assert.equal(extEvents.length, 2, "both overlapping external transactions observed exactly once");
  } finally {
    await extA.end();
    await extB.end();
    await admin.end();
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Boundary fix 1 (P0): COMMIT AND CHAIN and ROLLBACK AND CHAIN preserve native pg durability and 1-connection pool isolation", async () => {
  // 1. SQL classifier assertions across variants, inline comments, AND NO CHAIN, and ROLLBACK TO SAVEPOINT.
  assert.deepEqual(
    {
      a: classifySqlStatement("COMMIT AND CHAIN"),
      b: classifySqlStatement("/* lead */ commit /* mid */ work /* mid */ and /* mid */ chain -- tail"),
      c: classifySqlStatement("END TRANSACTION AND CHAIN;"),
      d: classifySqlStatement("COMMIT AND NO CHAIN"),
      e: classifySqlStatement("END WORK AND NO CHAIN"),
      f: classifySqlStatement("ROLLBACK AND CHAIN"),
      g: classifySqlStatement("/* lead */ abort /* mid */ transaction and /* mid */ chain;"),
      h: classifySqlStatement("ROLLBACK AND NO CHAIN"),
      i: classifySqlStatement("ROLLBACK TO SAVEPOINT chain"),
      j: classifySqlStatement("ROLLBACK WORK TO chain"),
    },
    {
      a: { ...classifySqlStatement("COMMIT AND CHAIN"), txAction: "commit", txChain: true },
      b: {
        ...classifySqlStatement("/* lead */ commit /* mid */ work /* mid */ and /* mid */ chain -- tail"),
        txAction: "commit",
        txChain: true,
      },
      c: { ...classifySqlStatement("END TRANSACTION AND CHAIN;"), txAction: "commit", txChain: true },
      d: { ...classifySqlStatement("COMMIT AND NO CHAIN"), txAction: "commit", txChain: false },
      e: { ...classifySqlStatement("END WORK AND NO CHAIN"), txAction: "commit", txChain: false },
      f: { ...classifySqlStatement("ROLLBACK AND CHAIN"), txAction: "rollback", txChain: true },
      g: {
        ...classifySqlStatement("/* lead */ abort /* mid */ transaction and /* mid */ chain;"),
        txAction: "rollback",
        txChain: true,
      },
      h: { ...classifySqlStatement("ROLLBACK AND NO CHAIN"), txAction: "rollback", txChain: false },
      i: {
        ...classifySqlStatement("ROLLBACK TO SAVEPOINT chain"),
        txAction: "rollback_to",
        txChain: false,
      },
      j: { ...classifySqlStatement("ROLLBACK WORK TO chain"), txAction: "rollback_to", txChain: false },
    },
  );

  const ephemeral = await createEphemeralTestDatabase();
  const nativeClient = new pg.Client(ephemeral.dbConfig);
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 1 });
  pool.on("error", () => {});
  const admin = new pg.Client(ephemeral.dbConfig);
  const collector = await startMockCollector();

  try {
    await nativeClient.connect();
    await admin.connect();
    await admin.query(`
      CREATE TABLE native_orders (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
      CREATE TABLE tracked_orders (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_chain",
      flushIntervalMs: 0,
      maxBatchEvents: 200,
      gzip: "never",
    });
    const inspector = createPostgresInspector({ client, pool });
    await inspector.install(admin);
    await inspector.trackTable({ table: "tracked_orders" }, admin);

    // 2. Native-vs-instrumented parity for COMMIT AND CHAIN (exact repro: 0 rows remaining!).
    await nativeClient.query("BEGIN");
    await nativeClient.query("COMMIT AND CHAIN");
    await nativeClient.query("INSERT INTO native_orders (id, label) VALUES (1, 'must_rb')");
    await nativeClient.query("ROLLBACK");
    const nativeRepro1 = (await admin.query("SELECT id FROM native_orders ORDER BY id")).rows.map(
      (r) => r.id,
    );
    assert.deepEqual(nativeRepro1, []);

    await client.withContext(
      { run_id: "run_chain_commit_rb", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        const conn = await inspector.connect();
        try {
          await conn.query("BEGIN");
          await conn.query("COMMIT AND CHAIN");
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (1, 'must_rb')");
          await conn.query("ROLLBACK");
        } finally {
          await conn.release();
        }
      },
    );
    const wrappedRepro1 = (await admin.query("SELECT id FROM tracked_orders ORDER BY id")).rows.map(
      (r) => r.id,
    );
    assert.deepEqual(wrappedRepro1, nativeRepro1, "COMMIT AND CHAIN + INSERT + ROLLBACK must match native pg (0 rows)");

    // 3. Native-vs-instrumented parity for ROLLBACK AND CHAIN (exact repro: 0 rows remaining!).
    await nativeClient.query("BEGIN");
    await nativeClient.query("INSERT INTO native_orders (id, label) VALUES (2, 'rb_1')");
    await nativeClient.query("ROLLBACK AND CHAIN");
    await nativeClient.query("INSERT INTO native_orders (id, label) VALUES (3, 'rb_2')");
    await nativeClient.query("ROLLBACK");
    const nativeRepro2 = (await admin.query("SELECT id FROM native_orders ORDER BY id")).rows.map(
      (r) => r.id,
    );
    assert.deepEqual(nativeRepro2, []);

    await client.withContext(
      { run_id: "run_chain_rb_rb", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        const conn = await inspector.connect();
        try {
          await conn.query("BEGIN");
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (2, 'rb_1')");
          await conn.query("ROLLBACK AND CHAIN");
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (3, 'rb_2')");
          await conn.query("ROLLBACK");
        } finally {
          await conn.release();
        }
      },
    );
    const wrappedRepro2 = (await admin.query("SELECT id FROM tracked_orders ORDER BY id")).rows.map(
      (r) => r.id,
    );
    assert.deepEqual(wrappedRepro2, nativeRepro2, "ROLLBACK AND CHAIN + INSERT + ROLLBACK must match native pg (0 rows)");

    // 4. Chained write commits cleanly in tx1 & tx2 (END WORK AND CHAIN + ABORT AND CHAIN + COMMIT)
    //    plus COMMIT AND NO CHAIN control (where subsequent INSERT is autocommit)!
    await nativeClient.query("BEGIN");
    await nativeClient.query("INSERT INTO native_orders (id, label) VALUES (10, 'tx1_kept')");
    await nativeClient.query("/* c */ END WORK AND CHAIN -- keep open");
    await nativeClient.query("INSERT INTO native_orders (id, label) VALUES (11, 'tx2_aborted')");
    await nativeClient.query("ABORT TRANSACTION AND CHAIN");
    await nativeClient.query("INSERT INTO native_orders (id, label) VALUES (12, 'tx3_kept')");
    await nativeClient.query("COMMIT AND NO CHAIN");
    await nativeClient.query("INSERT INTO native_orders (id, label) VALUES (13, 'autocommit_kept')");
    const nativeControl = (await admin.query("SELECT id FROM native_orders ORDER BY id")).rows.map(
      (r) => r.id,
    );
    assert.deepEqual(nativeControl, [10, 12, 13]);

    await client.withContext(
      { run_id: "run_chain_variants", trace_id: TRACE_C, span_id: SPAN_C },
      async () => {
        const conn = await inspector.connect();
        try {
          await conn.query("BEGIN");
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (10, 'tx1_kept')");
          await conn.query("/* c */ END WORK AND CHAIN -- keep open");
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (11, 'tx2_aborted')");
          await conn.query("ABORT TRANSACTION AND CHAIN");
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (12, 'tx3_kept')");
          await conn.query("COMMIT AND NO CHAIN");
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (13, 'autocommit_kept')");
        } finally {
          await conn.release();
        }
      },
    );
    const wrappedControl = (await admin.query("SELECT id FROM tracked_orders ORDER BY id")).rows.map(
      (r) => r.id,
    );
    assert.deepEqual(wrappedControl, nativeControl, "END/ABORT AND CHAIN + COMMIT AND NO CHAIN must match native pg");

    // 5. Aborted tx + COMMIT AND CHAIN still opens a new chained tx in PG 16!
    await client.withContext(
      { run_id: "run_chain_after_abort", trace_id: TRACE_D, span_id: SPAN_D },
      async () => {
        const conn = await inspector.connect();
        try {
          await conn.query("BEGIN");
          await assert.rejects(() => conn.query("SELECT 1/0"));
          const res = await conn.query("COMMIT AND CHAIN");
          assert.equal(res.command, "ROLLBACK");
          assert.ok(conn.currentTxId() !== null, "aborted COMMIT AND CHAIN still opens a chained tx");
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (40, 'rolled_back_after_abort_chain')");
          await conn.query("ROLLBACK");
        } finally {
          await conn.release();
        }
      },
    );
    const row40 = await admin.query("SELECT id FROM tracked_orders WHERE id = 40");
    assert.equal(row40.rows.length, 0);

    // 6. 1-connection pool reuse after releasing immediately after COMMIT AND CHAIN and ROLLBACK AND CHAIN:
    //    Next borrower MUST NEVER observe the previous PostgreSQL transaction ID or leaked GUCs!
    let xidAfterCommitChain = null;
    await client.withContext(
      { run_id: "run_chain_pool_1", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        const conn = await inspector.connect();
        try {
          await conn.query("BEGIN");
          await conn.query("COMMIT AND CHAIN");
          // Force a real PG xid assignment inside the newly chained open tx before releasing!
          xidAfterCommitChain = (await conn.query("SELECT pg_current_xact_id()::text AS xid")).rows[0].xid;
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (50, 'must_abort_on_release')");
        } finally {
          await conn.release();
        }
      },
    );

    let xidAfterRollbackChain = null;
    await client.withContext(
      { run_id: "run_chain_pool_2", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        const conn = await inspector.connect();
        try {
          const check = await conn.rawClient.query(
            `SELECT
              pg_current_xact_id_if_assigned()::text AS open_xid,
              NULLIF(current_setting('bdev.tx_id', true), '') AS leaked_tx,
              NULLIF(current_setting('bdev.run_id', true), '') AS leaked_run,
              pg_current_xact_id()::text AS fresh_xid`,
          );
          assert.equal(check.rows[0].open_xid, null, "1-conn pool after COMMIT AND CHAIN release must be idle");
          assert.equal(check.rows[0].leaked_tx, null);
          assert.equal(check.rows[0].leaked_run, null);
          assert.notEqual(check.rows[0].fresh_xid, xidAfterCommitChain);

          await conn.query("BEGIN");
          await conn.query("ROLLBACK AND CHAIN");
          xidAfterRollbackChain = (await conn.query("SELECT pg_current_xact_id()::text AS xid")).rows[0].xid;
          await conn.query("INSERT INTO tracked_orders (id, label) VALUES (51, 'must_abort_on_release_2')");
        } finally {
          await conn.release();
        }
      },
    );

    await client.withContext(
      { run_id: "run_chain_pool_3", trace_id: TRACE_C, span_id: SPAN_C },
      async () => {
        const conn = await inspector.connect();
        try {
          const check = await conn.rawClient.query(
            `SELECT
              pg_current_xact_id_if_assigned()::text AS open_xid,
              NULLIF(current_setting('bdev.tx_id', true), '') AS leaked_tx,
              NULLIF(current_setting('bdev.run_id', true), '') AS leaked_run,
              pg_current_xact_id()::text AS fresh_xid`,
          );
          assert.equal(check.rows[0].open_xid, null, "1-conn pool after ROLLBACK AND CHAIN release must be idle");
          assert.equal(check.rows[0].leaked_tx, null);
          assert.equal(check.rows[0].leaked_run, null);
          assert.notEqual(check.rows[0].fresh_xid, xidAfterRollbackChain);
        } finally {
          await conn.release();
        }
      },
    );

    const leakedRows = await admin.query("SELECT id FROM tracked_orders WHERE id IN (50, 51)");
    assert.equal(leakedRows.rows.length, 0, "uncommitted chained inserts must roll back on pool release");

    await client.flush();
    await client.shutdown();

    const events = validateAllCollectorEvents(collector);
    const varTxs = events.filter((e) => e.kind === "db.tx" && e.run_id === "run_chain_variants");
    assert.equal(varTxs.length, 4, "3 chained explicit txs + 1 autocommit after COMMIT AND NO CHAIN");
    assert.equal(new Set(varTxs.map((t) => t.tx_id)).size, 4, "every chained tx gets a unique tx_id");
    assert.deepEqual(
      varTxs.map((t) => `${t.payload.outcome}:${t.payload.autocommit}`),
      ["committed:false", "rolled_back:false", "committed:false", "committed:true"],
    );
    const varChgs = events.filter((e) => e.kind === "db.change" && e.run_id === "run_chain_variants");
    assert.deepEqual(
      varChgs.map((c) => c.payload.primary_key_digest),
      [
        computePgPkDigest("tracked_orders", ["id"], ["10"]),
        computePgPkDigest("tracked_orders", ["id"], ["12"]),
        computePgPkDigest("tracked_orders", ["id"], ["13"]),
      ],
    );
  } finally {
    await nativeClient.end();
    await admin.end();
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Boundary fix 2 (P0): pre-journal scrubbing blocks JSON-in-TEXT, malformed/deep JSON, and inline secrets from _bdev_audit.tx_journal", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const collector = await startMockCollector();

  try {
    await pool.query(`
      CREATE TABLE user_prefs (
        id INTEGER PRIMARY KEY,
        prefs_json TEXT NOT NULL,
        notes VARCHAR(512) NOT NULL
      )
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_text_json_scrub",
      projectId: "proj_pg_text_scrub",
      flushIntervalMs: 0,
      maxBatchEvents: 100,
      gzip: "never",
      syntheticOptIn: {
        syntheticOptIn: true,
        localTestTarget: true,
        projectId: "proj_pg_text_scrub",
        allowRowValues: true,
      },
    });
    const inspector = createPostgresInspector({ client, pool });
    await inspector.install();
    await inspector.trackTable({
      table: "user_prefs",
      approvedColumns: ["prefs_json", "notes"],
    });

    // Build a 20-level deeply nested JSON payload (> 16 depth cap) carrying a password canary at the leaf.
    let deepJson = '{"password":"CANARY_PG_DEEP_TEXT_JSON_999"}';
    for (let i = 0; i < 20; i += 1) {
      deepJson = `{"lvl_${i}":${deepJson}}`;
    }

    const testRows = [
      // 1. Valid JSON object in TEXT with password canary + safe key
      [1, '{"password":"CANARY_PG_TEXT_JSON_123","theme":"dark"}', "Bearer CANARY_INLINE_BEARER_1"],
      // 2. Nested JSON object & array JSON in TEXT
      [
        2,
        '{"user":{"prefs":{"api_key":"CANARY_PG_NESTED_KEY_2","items":[{"secret":"CANARY_PG_ARR_SEC_2"}]}},"plan":"pro"}',
        '[{"token":"CANARY_PG_TOP_ARR_TOK_2"}]',
      ],
      // 3. Leading newline + whitespace JSON in TEXT & double-encoded JSON string
      [
        3,
        '\n  \t{"password":"CANARY_PG_NEWLINE_JSON_3"}',
        JSON.stringify(JSON.stringify({ password: "CANARY_PG_DOUBLE_JSON_3" })),
      ],
      // 4. Malformed JSON starting with '{' and '[' -> must fail closed to '[REDACTED]'!
      [4, '{"password":"CANARY_PG_MALFORMED_OBJ_4"', '[{"token":"CANARY_PG_MALFORMED_ARR_4"'],
      // 5. Deeply nested JSON (>16 depth) -> must fail closed to '[REDACTED]'!
      [5, deepJson, 'prefix {"password":"CANARY_PG_EMBEDDED_BAD_5"} trailing'],
      // 6. Inline scalar credential patterns (Authorization, Cookie, key=val, URL user:pass)
      [
        6,
        "Authorization: Basic CANARY_PG_AUTH_HDR_6",
        "Cookie: sid=CANARY_PG_COOKIE_6; password=CANARY_PG_KV_PW_6 api_key=CANARY_PG_KV_KEY_6 token=CANARY_PG_KV_TOK_6 secret=CANARY_PG_KV_SEC_6 postgres://admin:CANARY_PG_URL_PW_6@db.example/app",
      ],
      // 7. Embedded valid JSON suffix + completely safe non-secret text & JSON
      [7, 'meta={"theme":"light","password":"CANARY_PG_EMBEDDED_OK_7"}', "order:12345"],
      [8, '{"theme":"dark","plan":"pro"}', "plain_safe_note"],
    ];

    await client.withContext(
      { run_id: "run_text_json_scrub", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        await inspector.withTransaction(async (conn) => {
          for (const row of testRows) {
            await conn.query("INSERT INTO user_prefs (id, prefs_json, notes) VALUES ($1, $2, $3)", row);
          }
        });
      },
    );

    // Inspect raw PostgreSQL _bdev_audit.tx_journal directly BEFORE cleanup!
    const rawJournal = await pool.query("SELECT * FROM _bdev_audit.tx_journal ORDER BY seq");
    assert.equal(rawJournal.rows.length, testRows.length);
    const rawJournalDump = JSON.stringify(rawJournal.rows);
    assert.ok(
      !rawJournalDump.includes("CANARY_"),
      `Credential canary reached PostgreSQL _bdev_audit.tx_journal: ${rawJournalDump}`,
    );

    const previewOf = (id, col) => {
      const pk = computePgPkDigest("user_prefs", ["id"], [String(id)]);
      const jrow = rawJournal.rows.find((r) => r.pk_digest === pk);
      assert.ok(jrow, `missing journal row for id=${id}`);
      return jrow.after_values.find((v) => v.column === col);
    };

    // Row 1: valid JSON-in-TEXT keeps safe key and scrubs password + Bearer inline scrubbed.
    const r1Prefs = previewOf(1, "prefs_json");
    assert.equal(r1Prefs.redacted, true);
    assert.deepEqual(JSON.parse(r1Prefs.value_preview), {
      password: "[REDACTED]",
      theme: "dark",
    });
    assert.equal(previewOf(1, "notes").value_preview, "Bearer [REDACTED]");

    // Row 4: malformed JSON starting with '{' and '[' fail closed to '[REDACTED]'.
    assert.equal(previewOf(4, "prefs_json").value_preview, "[REDACTED]");
    assert.equal(previewOf(4, "prefs_json").redacted, true);
    assert.equal(previewOf(4, "notes").value_preview, "[REDACTED]");
    assert.equal(previewOf(4, "notes").redacted, true);

    // Row 5: deeply nested JSON (>16 depth) and ambiguous embedded JSON fail closed to '[REDACTED]'.
    assert.equal(previewOf(5, "prefs_json").value_preview, "[REDACTED]");
    assert.equal(previewOf(5, "prefs_json").redacted, true);
    assert.equal(previewOf(5, "notes").value_preview, "[REDACTED]");

    // Row 8: safe JSON-in-TEXT and plain text preserved cleanly.
    assert.deepEqual(JSON.parse(previewOf(8, "prefs_json").value_preview), {
      theme: "dark",
      plan: "pro",
    });
    assert.equal(previewOf(8, "notes").value_preview, "plain_safe_note");
    assert.equal(previewOf(8, "notes").redacted, false);

    await client.flush();
    await client.shutdown();

    const events = validateAllCollectorEvents(collector);
    const wire = JSON.stringify(events);
    assert.ok(!wire.includes("CANARY_"), `Canary leaked into telemetry: ${wire}`);
  } finally {
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Boundary fix 3 (P1): per-table savepoint DML reconciliation catches mixed-table trigger loss and avoids false partial on rolled-back savepoints", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const admin = new pg.Client(ephemeral.dbConfig);
  const collector = await startMockCollector();

  try {
    await admin.connect();
    await admin.query(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, v INTEGER NOT NULL);
      CREATE TABLE ghost_tbl (id INTEGER PRIMARY KEY, v INTEGER NOT NULL);
      INSERT INTO orders (id, v) VALUES (1, 1);
      INSERT INTO ghost_tbl (id, v) VALUES (1, 10), (2, 20);
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_reconcile",
      flushIntervalMs: 0,
      maxBatchEvents: 100,
      gzip: "never",
    });
    const inspector = createPostgresInspector({ client, pool });
    await inspector.install(admin);
    await inspector.trackTable({ table: "orders" }, admin);
    await inspector.trackTable({ table: "ghost_tbl" }, admin);
    await inspector.refreshTrackedTables(admin);

    // Reproduction B: BEGIN; SAVEPOINT sp; UPDATE orders SET v = 3; ROLLBACK TO sp; COMMIT;
    // Zero surviving writes -> MUST report complete and journal_vs_session_disagreement: false!
    await client.withContext(
      { run_id: "run_repro_b_sp_rb", trace_id: TRACE_A, span_id: SPAN_A },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query("SAVEPOINT sp");
          await conn.query("UPDATE orders SET v = 3 WHERE id = 1");
          await conn.query("ROLLBACK TO sp");
        });
      },
    );

    // Disable ghost_tbl's audit trigger silently in PostgreSQL!
    await admin.query("ALTER TABLE ghost_tbl DISABLE TRIGGER _bdev_row_audit__bdev_audit");

    // Reproduction A: 1 orders update (captured) + 2 ghost_tbl updates (silently lost!)
    // MUST report completeness: "partial", journal_vs_session_disagreement: true,
    // and ghost_tbl in table_coverage as partial / missing_journal!
    await client.withContext(
      { run_id: "run_repro_a_mixed_loss", trace_id: TRACE_B, span_id: SPAN_B },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query("UPDATE orders SET v = 2 WHERE id = 1");
          await conn.query("UPDATE ghost_tbl SET v = v + 1");
        });
      },
    );

    // Subcase C: ghost_tbl write inside a RELEASED savepoint still gets flagged at COMMIT!
    await client.withContext(
      { run_id: "run_repro_c_released_loss", trace_id: TRACE_C, span_id: SPAN_C },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query("SAVEPOINT sp");
          await conn.query("UPDATE ghost_tbl SET v = v + 5 WHERE id = 1");
          await conn.query("RELEASE SAVEPOINT sp");
        });
      },
    );

    // Subcase D: ghost_tbl write inside a ROLLED-BACK savepoint alongside a clean orders update
    // leaves zero surviving ghost_tbl DML -> complete, journal_vs_session_disagreement: false!
    await client.withContext(
      { run_id: "run_repro_d_rb_ghost_ok", trace_id: TRACE_D, span_id: SPAN_D },
      async () => {
        await inspector.withTransaction(async (conn) => {
          await conn.query("UPDATE orders SET v = 5 WHERE id = 1");
          await conn.query("SAVEPOINT sp");
          await conn.query("UPDATE ghost_tbl SET v = 999");
          await conn.query("ROLLBACK TO SAVEPOINT sp");
        });
      },
    );

    await client.flush();
    await client.shutdown();

    const events = validateAllCollectorEvents(collector);

    // Assert Reproduction B
    const txB = events.find((e) => e.kind === "db.tx" && e.run_id === "run_repro_b_sp_rb");
    assert.equal(txB.payload.outcome, "committed");
    assert.equal(txB.completeness, "complete");
    assert.equal(txB.payload.journal_vs_session_disagreement, false);
    assert.equal(txB.payload.affected_row_count, 0);
    assert.equal(
      events.filter((e) => e.kind === "db.change" && e.run_id === "run_repro_b_sp_rb").length,
      0,
    );

    // Assert Reproduction A
    const txA = events.find((e) => e.kind === "db.tx" && e.run_id === "run_repro_a_mixed_loss");
    assert.equal(txA.payload.outcome, "committed");
    assert.equal(txA.durability, "committed");
    assert.equal(txA.completeness, "partial");
    assert.equal(txA.payload.journal_vs_session_disagreement, true);
    assert.ok(String(txA.payload.disagreement_summary ?? "").includes("ghost_tbl"));
    const covA = new Map(txA.payload.table_coverage.map((c) => [c.table, c]));
    assert.equal(covA.get("orders")?.completeness, "complete");
    assert.equal(covA.get("ghost_tbl")?.completeness, "partial");
    assert.ok(String(covA.get("ghost_tbl")?.reason ?? "").includes("missing_journal"));

    // Assert Subcase C
    const txC = events.find((e) => e.kind === "db.tx" && e.run_id === "run_repro_c_released_loss");
    assert.equal(txC.completeness, "partial");
    assert.equal(txC.payload.journal_vs_session_disagreement, true);
    assert.ok(
      txC.payload.table_coverage.some(
        (c) =>
          c.table === "ghost_tbl" &&
          c.completeness === "partial" &&
          String(c.reason ?? "").includes("missing_journal"),
      ),
    );

    // Assert Subcase D
    const txD = events.find((e) => e.kind === "db.tx" && e.run_id === "run_repro_d_rb_ghost_ok");
    assert.equal(txD.completeness, "complete");
    assert.equal(txD.payload.journal_vs_session_disagreement, false);
  } finally {
    await admin.end();
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});

test("Boundary fix 4 (P1): row invariant proofs reject mismatched row IDs, tables, schemas, engines, and column projections", async () => {
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const collector = await startMockCollector();

  try {
    await pool.query(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT NOT NULL, amount INTEGER NOT NULL);
      CREATE TABLE other_orders (id INTEGER PRIMARY KEY, status TEXT NOT NULL, amount INTEGER NOT NULL);
      INSERT INTO orders (id, status, amount) VALUES (1, 'open', 100), (2, 'closed', 200);
      INSERT INTO other_orders (id, status, amount) VALUES (1, 'open', 100);
    `);

    const client = createDevToolsClient({
      mode: "full",
      collectorUrl: collector.url,
      producerToken: "tok_pg_inv_identity",
      flushIntervalMs: 0,
      maxBatchEvents: 100,
      gzip: "never",
    });

    const row1 = await capturePgRowSnapshot(pool, {
      table: "orders",
      pkColumns: ["id"],
      pkValues: [1],
    });
    const row2 = await capturePgRowSnapshot(pool, {
      table: "orders",
      pkColumns: ["id"],
      pkValues: [2],
    });
    const otherTableRow1 = await capturePgRowSnapshot(pool, {
      table: "other_orders",
      pkColumns: ["id"],
      pkValues: [1],
    });
    const projA = await capturePgRowSnapshot(pool, {
      table: "orders",
      pkColumns: ["id"],
      pkValues: [1],
      columns: ["id", "status"],
    });
    const projAReordered = await capturePgRowSnapshot(pool, {
      table: "orders",
      pkColumns: ["id"],
      pkValues: [1],
      columns: ["status", "id"],
    });
    const projB = await capturePgRowSnapshot(pool, {
      table: "orders",
      pkColumns: ["id"],
      pkValues: [1],
      columns: ["id", "amount"],
    });

    await client.withContext(
      { run_id: "run_inv_identity", trace_id: TRACE_A, span_id: SPAN_A },
      () => {
        // 1. Exact Astra repro: row 1 as before, row 2 as after with row_changed -> inconclusive!
        recordPgRowInvariant(client, {
          checkName: "mismatched_pk_row_changed",
          checkKind: "row_changed",
          before: row1,
          after: row2,
        });
        recordPgRowInvariant(client, {
          checkName: "mismatched_pk_row_unchanged",
          checkKind: "row_unchanged",
          before: row1,
          after: row2,
        });

        // 2. Mismatched tables (orders vs other_orders) -> inconclusive!
        recordPgRowInvariant(client, {
          checkName: "mismatched_table",
          checkKind: "row_unchanged",
          before: row1,
          after: otherTableRow1,
        });

        // 3. Mismatched column projections (id,status vs id,amount AND SELECT * vs id,status) -> inconclusive!
        recordPgRowInvariant(client, {
          checkName: "mismatched_projection_cols",
          checkKind: "row_changed",
          before: projA,
          after: projB,
        });
        recordPgRowInvariant(client, {
          checkName: "mismatched_projection_subset",
          checkKind: "row_changed",
          before: row1,
          after: projA,
        });

        // 4. Tampered engine/schema metadata -> inconclusive!
        recordPgRowInvariant(client, {
          checkName: "mismatched_engine_schema",
          checkKind: "row_unchanged",
          before: row1,
          after: { ...row1, engine: "sqlite", schema: "other_schema" },
        });

        // 5. Reordered identical column projection -> passed!
        recordPgRowInvariant(client, {
          checkName: "reordered_projection_ok",
          checkKind: "row_unchanged",
          before: projA,
          after: projAReordered,
        });
      },
    );

    await client.flush();
    await client.shutdown();

    const events = validateAllCollectorEvents(collector);
    const byName = new Map(
      events.filter((e) => e.kind === "check.invariant").map((e) => [e.payload.check_name, e.payload]),
    );

    for (const name of [
      "mismatched_pk_row_changed",
      "mismatched_pk_row_unchanged",
      "mismatched_table",
      "mismatched_projection_cols",
      "mismatched_projection_subset",
      "mismatched_engine_schema",
    ]) {
      const payload = byName.get(name);
      assert.ok(payload, `missing check.invariant for ${name}`);
      assert.equal(payload.outcome, "inconclusive", `${name} must return inconclusive, never passed`);
      assert.ok(
        String(payload.reason ?? "").includes("target identity mismatch"),
        `${name} reason must explain mismatch: ${payload.reason}`,
      );
    }

    assert.ok(byName.get("mismatched_pk_row_changed").reason.includes("primaryKeyDigest mismatch"));
    assert.ok(byName.get("mismatched_table").reason.includes("table mismatch"));
    assert.ok(byName.get("mismatched_projection_cols").reason.includes("column projection mismatch"));
    assert.ok(byName.get("mismatched_engine_schema").reason.includes("engine mismatch"));
    assert.ok(byName.get("mismatched_engine_schema").reason.includes("schema mismatch"));

    assert.equal(byName.get("reordered_projection_ok").outcome, "passed");
  } finally {
    await pool.end();
    await collector.close();
    await ephemeral.drop();
  }
});
