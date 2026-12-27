import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { createDevToolsClient } from "../../node/src/index.mjs";
import {
  computePgPkDigest,
  createPostgresInspector,
  verifyPgRowInvariant,
} from "../src/index.mjs";
import { createEphemeralTestDatabase } from "./pg-helpers.mjs";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../..");

function resolveBloodBinary() {
  if (process.env.BLOOD_BIN && fs.existsSync(process.env.BLOOD_BIN)) {
    return process.env.BLOOD_BIN;
  }
  const homeBlood = path.join(os.homedir(), ".blood", "bin", "blood");
  if (fs.existsSync(homeBlood)) {
    return homeBlood;
  }
  return "blood";
}

async function buildOrFindCollectorBinary(tmpRoot) {
  if (process.env.BDEV_BINARY && fs.existsSync(process.env.BDEV_BINARY)) {
    return process.env.BDEV_BINARY;
  }
  const bloodBin = resolveBloodBinary();
  const outBin = path.join(tmpRoot, "bdev-devtools");
  const buildDb = path.join(tmpRoot, "blood-pg-e2e.db");
  await execFileAsync(bloodBin, ["build", "bdev.app.main", "--db", buildDb, "-o", outBin], {
    cwd: REPO_ROOT,
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return outBin;
}

async function waitForFile(filePath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8").trim();
      if (content.length > 0) {
        return content;
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for readiness file: ${filePath}`);
}

function httpGetJson(urlStr, adminToken) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: {
          authorization: `Bearer ${adminToken}`,
        },
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            body: text,
            json: JSON.parse(text),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function scanDataDirForCanary(dataDir, canary) {
  const needle = Buffer.from(canary, "utf8");
  const hits = [];
  for (const entry of fs.readdirSync(dataDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name === "producer.token" || entry.name === "admin.token") continue;
    const full = path.join(dataDir, entry.name);
    if (fs.readFileSync(full).includes(needle)) {
      hits.push(entry.name);
    }
  }
  return hits;
}

test("Case 8: real PostgreSQL 16 -> sdk/node-pg -> bdev-devtools collector binary E2E ingest, observed_during_run, row_unchanged proof, and zero disk/WAL canaries", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bdev-pg-e2e-"));
  const dataDir = path.join(tmpRoot, "data");
  const readyFile = path.join(tmpRoot, "ready.json");
  const ephemeral = await createEphemeralTestDatabase();
  const pool = new pg.Pool({ ...ephemeral.dbConfig, max: 2 });
  const externalClient = new pg.Client(ephemeral.dbConfig);

  let child = null;
  let exitPromise = null;

  try {
    await externalClient.connect();
    await pool.query(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        api_key TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE
      )
    `);
    await pool.query(
      `INSERT INTO accounts (id, status, password_hash, api_key, email)
       VALUES (1, 'locked', 'CANARY_PG_E2E_SEED_PW', 'sk-CANARY_PG_E2E_SEED_KEY_1234', 'CANARY_PG_E2E_SEED@example.com')`,
    );

    const binPath = await buildOrFindCollectorBinary(tmpRoot);
    child = spawn(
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
    exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    const ready = JSON.parse(await waitForFile(readyFile));
    assert.equal(ready.ready, true);
    const baseUrl = `http://${ready.listen_addr}`;
    const producerToken = fs.readFileSync(path.join(dataDir, "producer.token"), "utf8").trim();
    const adminToken = fs.readFileSync(path.join(dataDir, "admin.token"), "utf8").trim();

    const sdkClient = createDevToolsClient({
      mode: "full",
      collectorUrl: baseUrl,
      producerToken,
      projectId: "proj_pg_e2e",
      flushIntervalMs: 0,
      maxBatchEvents: 50,
      gzip: true,
    });
    const inspector = createPostgresInspector({ client: sdkClient, pool });
    await inspector.install();
    await inspector.trackTable({ table: "accounts" });
    const startWatermark = await inspector.captureJournalWatermark();

    const runId = "run_pg_e2e_01";
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const rootSpanId = "00f067aa0ba902b7";

    await sdkClient.withContext(
      { run_id: runId, request_id: "req_pg_e2e_01", trace_id: traceId, span_id: rootSpanId },
      async () => {
        await verifyPgRowInvariant(
          pool,
          sdkClient,
          {
            checkName: "account_1_untouched_e2e",
            checkKind: "row_unchanged",
            table: "accounts",
            pkColumns: ["id"],
            pkValues: [1],
          },
          async () => {
            // Committed transaction with secret columns that must NEVER reach disk or WAL!
            await inspector.withTransaction(async (conn) => {
              await conn.query(
                `INSERT INTO accounts (id, status, password_hash, api_key, email)
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                  2,
                  "active",
                  "CANARY_PG_E2E_PASSWORD_111",
                  "sk-CANARY_PG_E2E_APIKEY_22222222",
                  "CANARY_PG_E2E_USER2@example.com",
                ],
              );

              // Concurrent uninstrumented external writer during the active run window!
              await externalClient.query(
                `INSERT INTO accounts (id, status, password_hash, api_key, email)
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                  99,
                  "concurrent_external",
                  "CANARY_PG_E2E_EXT_PW_333",
                  "sk-CANARY_PG_E2E_EXT_KEY_44444444",
                  "CANARY_PG_E2E_EXT@example.com",
                ],
              );
            });

            // Trigger a unique constraint violation whose Postgres DETAIL contains a canary.
            await assert.rejects(
              () =>
                inspector.query(
                  `INSERT INTO accounts (id, status, password_hash, api_key, email)
                   VALUES ($1, $2, $3, $4, $5)`,
                  [
                    3,
                    "dup",
                    "CANARY_PG_E2E_DUP_PW_555",
                    "sk-CANARY_PG_E2E_DUP_KEY_66666666",
                    "CANARY_PG_E2E_SEED@example.com",
                  ],
                ),
              (err) => err.code === "23505",
            );
          },
        );
      },
    );

    const extRes = await inspector.flushObservedExternalWrites(pool, { afterSeq: startWatermark });
    assert.equal(extRes.count, 1);

    const flushRes = await sdkClient.flush();
    assert.equal(flushRes.ok, true, "collector POST /v1/bdev/events must accept all PG events");
    await sdkClient.shutdown();

    // Query real collector endpoints: GET /v1/admin/runs/<run_id> and GET /v1/admin/events.
    const runResp = await httpGetJson(`${baseUrl}/v1/admin/runs/${runId}`, adminToken);
    assert.equal(runResp.status, 200, `GET /v1/admin/runs/${runId} failed: ${runResp.body}`);
    const runView = runResp.json;

    const attrKinds = new Set(runView.attributed_events.map((e) => e.kind));
    assert.ok(attrKinds.has("db.tx"), "run view must contain attributed db.tx");
    assert.ok(attrKinds.has("db.query"), "run view must contain attributed db.query");
    assert.ok(attrKinds.has("db.change"), "run view must contain attributed db.change");
    assert.ok(attrKinds.has("check.invariant"), "run view must contain attributed check.invariant");

    // Concurrent external writer MUST land in observed_during_run, NEVER attributed_events!
    assert.ok(
      runView.observed_during_run.some(
        (e) => e.kind === "db.change" && e.attribution === "observed_during_run",
      ),
      `expected external PG writer in observed_during_run, got: ${JSON.stringify(runView.observed_during_run)}`,
    );

    const eventsResp = await httpGetJson(
      `${baseUrl}/v1/admin/events?run_id=${encodeURIComponent(runId)}&limit=100`,
      adminToken,
    );
    assert.equal(eventsResp.status, 200);
    const storedEvents = eventsResp.json.events.map((row) => row.record);

    const storedChg = storedEvents.find((e) => e.kind === "db.change");
    assert.ok(storedChg);
    assert.equal(
      storedChg.payload.primary_key_digest,
      computePgPkDigest("accounts", ["id"], ["2"]),
    );
    assert.equal(storedChg.payload.values_omitted, true);

    const storedChk = storedEvents.find((e) => e.kind === "check.invariant");
    assert.ok(storedChk);
    assert.equal(storedChk.payload.check_kind, "row_unchanged");
    assert.equal(storedChk.payload.outcome, "passed");

    // Verify ZERO credential or PG DETAIL canaries in HTTP API responses OR raw SQLite/WAL on disk!
    assert.ok(!runResp.body.includes("CANARY_PG_E2E_"), "run API response must not leak canaries");
    assert.ok(!eventsResp.body.includes("CANARY_PG_E2E_"), "events API response must not leak canaries");

    const statusResp = await httpGetJson(`${baseUrl}/v1/admin/status`, adminToken);
    assert.equal(statusResp.status, 200);
    assert.equal(
      String(statusResp.json.loss_ledger.rejected_events),
      "0",
      "collector must reject 0 valid PG events",
    );

    // Stop collector cleanly before raw disk scan to guarantee WAL/SQLite flush is inspected too.
    child.kill("SIGTERM");
    await exitPromise;
    child = null;

    const diskHits = scanDataDirForCanary(dataDir, "CANARY_PG_E2E_");
    assert.deepEqual(
      diskHits,
      [],
      `Credential or PG DETAIL canary found on disk/WAL: ${diskHits.join(", ")}`,
    );
  } finally {
    if (child) {
      child.kill("SIGKILL");
      await exitPromise;
    }
    await externalClient.end();
    await pool.end();
    await ephemeral.drop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
