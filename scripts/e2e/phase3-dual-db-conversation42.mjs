#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import {
  computePrimaryKeyDigest,
  createDevToolsClient,
  createSqliteInspector,
  wrapHttpHandler,
} from "../../sdk/node/src/index.mjs";
import {
  computePgPkDigest,
  createPostgresInspector,
  verifyPgRowInvariant,
} from "../../sdk/node-pg/src/index.mjs";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const requireFromNodePg = createRequire(new URL("../../sdk/node-pg/package.json", import.meta.url));
const pg = requireFromNodePg("pg");

const requireFromValidator = createRequire(
  new URL("../../contracts/validator/package.json", import.meta.url),
);
const Ajv2020 = requireFromValidator("ajv/dist/2020");

const EPHEMERAL_DB_PREFIX = "bdev_pg_test_";
const SYNTHETIC_PROJECT_ID = "proj_conv42";
const DEFAULT_DENY_PROJECT_ID = "proj_conv42_default_deny";

function parseArgs(argv) {
  const opts = {
    binary: process.env.BDEV_BINARY || null,
    outJson: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--binary") {
      opts.binary = argv[++i];
    } else if (arg.startsWith("--binary=")) {
      opts.binary = arg.slice("--binary=".length);
    } else if (arg === "--out-json") {
      opts.outJson = argv[++i];
    } else if (arg.startsWith("--out-json=")) {
      opts.outJson = arg.slice("--out-json=".length);
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/e2e/phase3-dual-db-conversation42.mjs [--binary <path>] [--out-json <path>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function createBatchSchemaValidator() {
  const schemaPath = path.join(REPO_ROOT, "contracts", "run-trace-linkage.schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  ajv.addSchema(schema);
  const validateBatch = ajv.compile({
    $schema: schema.$schema,
    $ref: `${schema.$id}#/$defs/IngestBatch`,
  });
  return (batch) => {
    const ok = validateBatch(batch);
    if (!ok) {
      const details = (validateBatch.errors || [])
        .map((e) => `${e.instancePath || "/"} ${e.keyword}: ${e.message}`)
        .join("; ");
      assert.fail(`Emitted batch failed Draft 2020-12 schema: ${details}`);
    }
  };
}

function resolveBasePgConfig(env = process.env) {
  if (typeof env.DATABASE_URL === "string" && env.DATABASE_URL.trim().length > 0) {
    const parsed = new URL(env.DATABASE_URL.trim());
    return {
      host: parsed.hostname || "127.0.0.1",
      port: parsed.port ? Number(parsed.port) : 5432,
      user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      database: parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.slice(1) : "postgres",
    };
  }
  return {
    host: env.PGHOST || "127.0.0.1",
    port: env.PGPORT ? Number(env.PGPORT) : 5432,
    user: env.PGUSER || undefined,
    password: env.PGPASSWORD || undefined,
    database: env.PGDATABASE || "postgres",
  };
}

async function createEphemeralPgDatabase(env = process.env) {
  const base = resolveBasePgConfig(env);
  const dbName = `${EPHEMERAL_DB_PREFIX}${randomBytes(6).toString("hex")}`;
  const adminClient = new pg.Client({ ...base, database: "postgres" });
  await adminClient.connect();
  let serverVersion = "";
  try {
    const verNumRes = await adminClient.query("SHOW server_version_num");
    const verNum = Number(verNumRes.rows[0]?.server_version_num ?? 0);
    if (verNum < 160000) {
      throw new Error(`Expected PostgreSQL 16+, got server_version_num=${verNum}`);
    }
    const verRes = await adminClient.query("SHOW server_version");
    serverVersion = String(verRes.rows[0]?.server_version ?? "");
    await adminClient.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await adminClient.end();
  }

  let dropped = false;
  async function drop() {
    if (dropped) {
      return;
    }
    dropped = true;
    if (!dbName.startsWith(EPHEMERAL_DB_PREFIX)) {
      throw new Error(`Refusing to drop non-ephemeral database: ${dbName}`);
    }
    const dropClient = new pg.Client({ ...base, database: "postgres" });
    await dropClient.connect();
    try {
      await dropClient.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } finally {
      await dropClient.end();
    }
  }

  return {
    dbName,
    dbConfig: { ...base, database: dbName },
    serverVersion,
    drop,
  };
}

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

async function resolveCollectorBinary(explicitBinary, tmpRoot) {
  if (explicitBinary) {
    assert.ok(fs.existsSync(explicitBinary), `Specified --binary does not exist: ${explicitBinary}`);
    return path.resolve(explicitBinary);
  }
  const outBin = path.join(tmpRoot, "bdev-devtools");
  const buildDb = path.join(tmpRoot, "blood-conv42.db");
  const bloodBin = resolveBloodBinary();
  await execFileAsync(bloodBin, ["build", "bdev.app.main", "--db", buildDb, "-o", outBin], {
    cwd: REPO_ROOT,
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(fs.existsSync(outBin), `Compiled binary missing at ${outBin}`);
  return outBin;
}

async function waitForFile(filePath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, "utf8").trim();
      if (text.length > 0) {
        return text;
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for readiness file: ${filePath}`);
}

function httpRequest(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rawBody = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: rawBody.toString("utf8"),
            rawBody,
          });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms: ${method} ${urlStr}`));
    });
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

async function runCli(binPath, args) {
  const { stdout, stderr } = await execFileAsync(binPath, args, {
    cwd: REPO_ROOT,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
}

function sqliteIntPkDigest(tableName, intVal) {
  const bi = BigInt(intVal);
  return computePrimaryKeyDigest(tableName, [{ type: "integer", value: bi, text: bi.toString() }]);
}

function scanDataDirForCanaries(dataDir, canaries) {
  const hits = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) {
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (entry.name === "producer.token" || entry.name === "admin.token") {
          continue;
        }
        const raw = fs.readFileSync(full);
        for (const canary of canaries) {
          if (raw.includes(Buffer.from(canary, "utf8"))) {
            hits.push({ file: path.relative(dataDir, full), canary });
          }
        }
      }
    }
  };
  walk(dataDir);
  return hits;
}

function collectCausalTreeEventIds(nodes, out = new Set()) {
  if (!Array.isArray(nodes)) {
    return out;
  }
  for (const node of nodes) {
    if (node && typeof node.event_id === "string") {
      out.add(node.event_id);
    }
    if (node && Array.isArray(node.children)) {
      collectCausalTreeEventIds(node.children, out);
    }
  }
  return out;
}

/**
 * Transparent loopback pass-through proxy between SDK producers and the real
 * compiled `bdev-devtools` binary. Records every emitted wire batch so we can
 * validate Draft 2020-12 JSON Schema, inspect approved synthetic columns, and
 * verify zero credential canaries on the wire without altering collector I/O.
 */
function startWireRecorderProxy(collectorBaseUrl, assertValidBatch) {
  const target = new URL(collectorBaseUrl);
  const rawPayloads = [];
  const parsedBatches = [];

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const wireBuf = Buffer.concat(chunks);
        try {
          const encoding = String(req.headers["content-encoding"] ?? "").toLowerCase();
          const decoded = encoding === "gzip" ? gunzipSync(wireBuf) : wireBuf;
          const text = decoded.toString("utf8");
          rawPayloads.push(text);
          if (req.url === "/v1/bdev/events" && text.trim().length > 0) {
            const batch = JSON.parse(text);
            assertValidBatch(batch);
            parsedBatches.push(batch);
          }
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: `wire recorder failed: ${err.message}` }));
          return;
        }

        const forwardHeaders = { ...req.headers };
        forwardHeaders.host = target.host;
        forwardHeaders["content-length"] = String(wireBuf.byteLength);

        const upstreamReq = http.request(
          {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: req.url,
            method: req.method,
            headers: forwardHeaders,
            agent: false,
          },
          (upstreamRes) => {
            const respChunks = [];
            upstreamRes.on("data", (c) => respChunks.push(c));
            upstreamRes.on("end", () => {
              const respBuf = Buffer.concat(respChunks);
              res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
              res.end(respBuf);
            });
          },
        );
        upstreamReq.on("error", (err) => {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
        upstreamReq.write(wireBuf);
        upstreamReq.end();
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        rawPayloads,
        parsedBatches,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
    server.on("error", reject);
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.trim().length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function fetchAllRunEvents(baseUrl, adminToken, runId) {
  const all = [];
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const qs = cursor
      ? `run_id=${encodeURIComponent(runId)}&limit=500&cursor=${encodeURIComponent(cursor)}`
      : `run_id=${encodeURIComponent(runId)}&limit=500`;
    const res = await httpRequest(`${baseUrl}/v1/admin/events?${qs}`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res.status, 200, `GET /v1/admin/events?${qs} failed: ${res.body}`);
    const parsed = JSON.parse(res.body);
    all.push(...parsed.events);
    if (!parsed.next_cursor) {
      break;
    }
    cursor = parsed.next_cursor;
  }
  return all;
}

async function fetchEventsByIdMap(baseUrl, adminToken) {
  const byId = new Map();
  let cursor = null;
  for (let page = 0; page < 30; page += 1) {
    const qs = cursor ? `limit=500&cursor=${encodeURIComponent(cursor)}` : "limit=500";
    const res = await httpRequest(`${baseUrl}/v1/admin/events?${qs}`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res.status, 200, `GET /v1/admin/events?${qs} failed: ${res.body}`);
    const parsed = JSON.parse(res.body);
    for (const row of parsed.events) {
      if (row.record && row.record.event_id) {
        byId.set(row.record.event_id, row.record);
      }
    }
    if (!parsed.next_cursor) {
      break;
    }
    cursor = parsed.next_cursor;
  }
  return byId;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const assertValidBatch = createBatchSchemaValidator();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bdev-conv42-e2e-"));
  const dataDir = path.join(tmpRoot, "collector-data");
  const readyFile = path.join(tmpRoot, "ready.json");
  const sqliteDbPath = path.join(tmpRoot, "conv42.sqlite");

  const ephemeralPg = await createEphemeralPgDatabase();
  const pgPool = new pg.Pool({ ...ephemeralPg.dbConfig, max: 4 });
  const pgExternalUser2 = new pg.Client(ephemeralPg.dbConfig);

  let collectorChild = null;
  let collectorExitPromise = null;
  let wireProxy = null;
  let appServerMain = null;
  let appServerConcurrent = null;
  let appServerDefaultDeny = null;
  let sdkMain = null;
  let sdkConcurrent = null;
  let sdkDefaultDeny = null;
  let sqliteConnUser1 = null;
  let sqliteConnUser2 = null;
  let releaseUser1Barrier = null;
  let user1ConcurrentReq = null;

  const CREDENTIAL_CANARIES = [
    "CANARY_CONV42_SEED_PW_1",
    "CANARY_CONV42_SEED_KEY_1",
    "CANARY_CONV42_SEED_PW_2",
    "CANARY_CONV42_SEED_KEY_2",
    "CANARY_CONV42_SEED_PW_3",
    "CANARY_CONV42_SEED_KEY_3",
    "CANARY_CONV42_SEED_JSON_PW",
    "CANARY_CONV42_AUTH_BUG_101",
    "CANARY_CONV42_COOKIE_BUG_102",
    "CANARY_CONV42_REQ_PW_BUG_103",
    "CANARY_CONV42_DB_PW_BUG_104",
    "CANARY_CONV42_DB_KEY_BUG_105",
    "CANARY_CONV42_DB_JSON_PW_BUG_106",
    "CANARY_CONV42_AUTH_FIXED_201",
    "CANARY_CONV42_COOKIE_FIXED_202",
    "CANARY_CONV42_REQ_PW_FIXED_203",
    "CANARY_CONV42_DB_PW_FIXED_204",
    "CANARY_CONV42_DB_KEY_FIXED_205",
    "CANARY_CONV42_DB_JSON_PW_FIXED_206",
    "CANARY_CONV42_AUTH_CONC_301",
    "CANARY_CONV42_COOKIE_CONC_302",
    "CANARY_CONV42_USER1_PW_303",
    "CANARY_CONV42_USER1_KEY_304",
    "CANARY_CONV42_USER2_PG_PW_305",
    "CANARY_CONV42_USER2_PG_KEY_306",
    "CANARY_CONV42_USER2_SQ_PW_307",
    "CANARY_CONV42_USER2_SQ_KEY_308",
    "CANARY_CONV42_AUTH_RB_401",
    "CANARY_CONV42_COOKIE_RB_402",
    "CANARY_CONV42_RB_PW_403",
    "CANARY_CONV42_RB_KEY_404",
    "CANARY_CONV42_DENY_PW_501",
    "CANARY_CONV42_DENY_KEY_502",
  ];

  const apiResponseLog = [];
  const cliOutputLog = [];

  try {
    // -------------------------------------------------------------------------
    // 1. Schema and seed setup on real PostgreSQL 16 and real SQLite (WAL)
    // -------------------------------------------------------------------------
    await pgExternalUser2.connect();
    await pgPool.query(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY,
        conversation_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        body_preview TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        api_key TEXT NOT NULL,
        meta_json JSONB NOT NULL
      );
      CREATE TABLE sidebar_items (
        conversation_id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        last_message_id INTEGER NOT NULL,
        body_preview TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        api_key TEXT NOT NULL
      );
    `);
    await pgPool.query(
      `INSERT INTO sidebar_items (conversation_id, user_id, last_message_id, body_preview, password_hash, api_key)
       VALUES
         (42, 1, 100, 'seed-conv-42', 'CANARY_CONV42_SEED_PW_1', 'sk-CANARY_CONV42_SEED_KEY_1'),
         (99, 2, 200, 'seed-conv-99', 'CANARY_CONV42_SEED_PW_2', 'sk-CANARY_CONV42_SEED_KEY_2')`,
    );
    await pgPool.query(
      `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
       VALUES
         (100, 42, 1, 'seed-msg-42', 'CANARY_CONV42_SEED_PW_3', 'sk-CANARY_CONV42_SEED_KEY_3',
          '{"note":"seed","password":"CANARY_CONV42_SEED_JSON_PW"}'::jsonb)`,
    );

    sqliteConnUser1 = new DatabaseSync(sqliteDbPath);
    sqliteConnUser2 = new DatabaseSync(sqliteDbPath);
    sqliteConnUser1.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    sqliteConnUser2.exec("PRAGMA busy_timeout = 5000;");
    sqliteConnUser1.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY NOT NULL,
        conversation_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        body_preview TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        api_key TEXT NOT NULL,
        meta_json TEXT NOT NULL
      );
      CREATE TABLE sidebar_items (
        conversation_id INTEGER PRIMARY KEY NOT NULL,
        user_id INTEGER NOT NULL,
        last_message_id INTEGER NOT NULL,
        body_preview TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        api_key TEXT NOT NULL
      );
      INSERT INTO sidebar_items VALUES
        (42, 1, 100, 'seed-conv-42', 'CANARY_CONV42_SEED_PW_1', 'sk-CANARY_CONV42_SEED_KEY_1'),
        (99, 2, 200, 'seed-conv-99', 'CANARY_CONV42_SEED_PW_2', 'sk-CANARY_CONV42_SEED_KEY_2');
      INSERT INTO messages VALUES
        (100, 42, 1, 'seed-msg-42', 'CANARY_CONV42_SEED_PW_3', 'sk-CANARY_CONV42_SEED_KEY_3',
         '{"note":"seed","password":"CANARY_CONV42_SEED_JSON_PW"}');
    `);

    // -------------------------------------------------------------------------
    // 2. Launch real compiled bdev-devtools collector from an empty --data-dir
    //    with project-scoped synthetic opt-in for proj_conv42 only.
    // -------------------------------------------------------------------------
    const binPath = await resolveCollectorBinary(opts.binary, tmpRoot);
    fs.mkdirSync(dataDir, { recursive: true });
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
        "--synthetic-opt-in-project",
        SYNTHETIC_PROJECT_ID,
        "--allow-row-values",
        "--allow-http-bodies",
      ],
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );

    let collectorStdout = "";
    let collectorStderr = "";
    collectorChild.stdout.on("data", (c) => {
      collectorStdout += c.toString("utf8");
    });
    collectorChild.stderr.on("data", (c) => {
      collectorStderr += c.toString("utf8");
    });
    collectorExitPromise = new Promise((resolve) => {
      collectorChild.once("exit", (code, signal) => resolve({ code, signal }));
    });

    const ready = JSON.parse(await waitForFile(readyFile, 15_000));
    assert.equal(ready.ready, true, "Collector ready payload must set ready=true");
    const collectorUrl = `http://${ready.listen_addr}`;
    const producerTokenFile = path.join(dataDir, "producer.token");
    const adminTokenFile = path.join(dataDir, "admin.token");
    const producerToken = fs.readFileSync(producerTokenFile, "utf8").trim();
    const adminToken = fs.readFileSync(adminTokenFile, "utf8").trim();

    wireProxy = await startWireRecorderProxy(collectorUrl, assertValidBatch);

    const syntheticOptInCfg = {
      projectId: SYNTHETIC_PROJECT_ID,
      syntheticOptIn: true,
      localTestTarget: true,
      allowRowValues: true,
      allowHttpBodies: true,
    };

    // Separate processRunIds keep User 2's observed_during_run writes scoped cleanly
    // to the concurrent run without polluting unrelated bug/fixed/rollback runs.
    sdkMain = createDevToolsClient({
      mode: "full",
      collectorUrl: wireProxy.url,
      producerToken,
      projectId: SYNTHETIC_PROJECT_ID,
      processRunId: "proc_conv42_main",
      flushIntervalMs: 0,
      maxBatchEvents: 100,
      gzip: true,
      syntheticOptIn: syntheticOptInCfg,
    });

    sdkConcurrent = createDevToolsClient({
      mode: "full",
      collectorUrl: wireProxy.url,
      producerToken,
      projectId: SYNTHETIC_PROJECT_ID,
      processRunId: "proc_conv42_concurrent",
      flushIntervalMs: 0,
      maxBatchEvents: 100,
      gzip: true,
      syntheticOptIn: syntheticOptInCfg,
    });

    sdkDefaultDeny = createDevToolsClient({
      mode: "full",
      collectorUrl: wireProxy.url,
      producerToken,
      projectId: DEFAULT_DENY_PROJECT_ID,
      processRunId: "proc_conv42_default_deny",
      flushIntervalMs: 0,
      maxBatchEvents: 100,
      gzip: true,
    });

    // Deliberately include credential column names in approvedColumns to verify
    // both SDK and PostgreSQL trigger defense-in-depth exclude them pre-journal.
    const approvedColsMap = {
      messages: ["body_preview", "meta_json", "password_hash", "api_key"],
      sidebar_items: ["last_message_id", "body_preview", "password_hash", "api_key"],
    };

    const pgInspectorMain = createPostgresInspector({ client: sdkMain, pool: pgPool });
    await pgInspectorMain.install();
    const trackMessagesRes = await pgInspectorMain.trackTable({
      table: "messages",
      approvedColumns: approvedColsMap.messages,
    });
    const trackSidebarRes = await pgInspectorMain.trackTable({
      table: "sidebar_items",
      approvedColumns: approvedColsMap.sidebar_items,
    });
    assert.deepEqual(trackMessagesRes.approvedColumns, ["body_preview", "meta_json"]);
    assert.deepEqual(trackMessagesRes.excludedCredentialColumns, ["password_hash", "api_key"]);
    assert.deepEqual(trackSidebarRes.approvedColumns, ["last_message_id", "body_preview"]);
    assert.deepEqual(trackSidebarRes.excludedCredentialColumns, ["password_hash", "api_key"]);

    const pgInspectorConcurrent = createPostgresInspector({ client: sdkConcurrent, pool: pgPool });
    await pgInspectorConcurrent.refreshTrackedTables();

    const pgInspectorDefaultDeny = createPostgresInspector({ client: sdkDefaultDeny, pool: pgPool });
    await pgInspectorDefaultDeny.refreshTrackedTables();

    const sqliteInspectorMain = createSqliteInspector(sqliteConnUser1, {
      client: sdkMain,
      mode: "sqlite_changeset",
      beginMode: "IMMEDIATE",
      approvedColumns: approvedColsMap,
    });

    const sqliteInspectorConcurrentUser1 = createSqliteInspector(sqliteConnUser1, {
      client: sdkConcurrent,
      mode: "sqlite_changeset",
      beginMode: "IMMEDIATE",
      approvedColumns: approvedColsMap,
    });

    const sqliteInspectorConcurrentUser2 = createSqliteInspector(sqliteConnUser2, {
      client: sdkConcurrent,
      mode: "sqlite_changeset",
      beginMode: "IMMEDIATE",
      approvedColumns: approvedColsMap,
    });

    const sqliteInspectorDefaultDeny = createSqliteInspector(sqliteConnUser1, {
      client: sdkDefaultDeny,
      mode: "sqlite_changeset",
      beginMode: "IMMEDIATE",
      approvedColumns: approvedColsMap,
    });

    const sqliteSidebar42Pk = sqliteIntPkDigest("sidebar_items", 42n);
    const pgSidebar42Pk = computePgPkDigest("sidebar_items", ["conversation_id"], ["42"]);
    const sqliteSidebar99Pk = sqliteIntPkDigest("sidebar_items", 99n);
    const pgSidebar99Pk = computePgPkDigest("sidebar_items", ["conversation_id"], ["99"]);
    const sqliteMsg201Pk = sqliteIntPkDigest("messages", 201n);
    const pgMsg201Pk = computePgPkDigest("messages", ["id"], ["201"]);

    // -------------------------------------------------------------------------
    // 3. Build instrumented Conversation 42 HTTP servers (main, concurrent, deny)
    // -------------------------------------------------------------------------
    function startServer(handler) {
      return new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => {
          Promise.resolve(handler(req, res)).catch((err) => {
            if (!res.headersSent) {
              res.writeHead(500, { "content-type": "application/json" });
            }
            res.end(JSON.stringify({ ok: false, error: err.message }));
          });
        });
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          resolve({
            server: srv,
            baseUrl: `http://127.0.0.1:${addr.port}`,
            close: () => new Promise((done) => srv.close(() => done())),
          });
        });
        srv.on("error", reject);
      });
    }

    const INTENTIONAL_ROLLBACK_MSG = "INTENTIONAL_CONV42_ROLLBACK";

    appServerMain = await startServer(
      wrapHttpHandler(sdkMain, async (req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        const mode = url.searchParams.get("mode") ?? "bug";
        const body = await readJsonBody(req);

        if (req.method === "POST" && url.pathname === "/api/conversations/42/messages") {
          const msgId = Number(body.message_id);
          const preview = String(body.body_preview);
          const pwHash = String(body.password_hash);
          const apiKey = String(body.api_key);
          const metaJsonStr = JSON.stringify(body.meta ?? {});

          if (mode === "bug") {
            // Failing control: inserts message into `messages`, forgets to update `sidebar_items[42]`.
            const sqBefore = sqliteInspectorMain.captureSnapshot({
              refId: "cp_conv42_bug_before",
              tables: ["sidebar_items"],
            });
            await verifyPgRowInvariant(
              pgPool,
              sdkMain,
              {
                checkName: "pg_sidebar_42_stale_bug",
                checkKind: "row_unchanged",
                table: "sidebar_items",
                pkColumns: ["conversation_id"],
                pkValues: [42],
              },
              async () => {
                await pgInspectorMain.withTransaction(async (conn) => {
                  await conn.query(
                    `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
                     VALUES ($1, 42, 1, $2, $3, $4, $5::jsonb)`,
                    [msgId, preview, pwHash, apiKey, metaJsonStr],
                  );
                });
                await sqliteInspectorMain.transaction((tx) => {
                  tx.prepare(
                    `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
                     VALUES (?, 42, 1, ?, ?, ?, ?)`,
                  ).run(BigInt(msgId), preview, pwHash, apiKey, metaJsonStr);
                });
              },
            );
            const sqAfter = sqliteInspectorMain.captureSnapshot({
              refId: "cp_conv42_bug_after",
              tables: ["sidebar_items"],
            });
            sqliteInspectorMain.verifyRowInvariant(sqBefore, sqAfter, {
              table: "sidebar_items",
              primaryKeyDigest: sqliteSidebar42Pk,
              checkKind: "row_unchanged",
              checkName: "sqlite_sidebar_42_stale_bug",
            });

            res.writeHead(201, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, mode: "bug", conversation_id: 42, message_id: msgId }));
            return;
          }

          if (mode === "fixed") {
            // Fixed control: inserts message into `messages` AND updates `sidebar_items[42]`.
            const sqBefore = sqliteInspectorMain.captureSnapshot({
              refId: "cp_conv42_fixed_before",
              tables: ["sidebar_items"],
            });
            await verifyPgRowInvariant(
              pgPool,
              sdkMain,
              {
                checkName: "pg_sidebar_42_updated_fixed",
                checkKind: "row_changed",
                table: "sidebar_items",
                pkColumns: ["conversation_id"],
                pkValues: [42],
              },
              async () => {
                await pgInspectorMain.withTransaction(async (conn) => {
                  await conn.query(
                    `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
                     VALUES ($1, 42, 1, $2, $3, $4, $5::jsonb)`,
                    [msgId, preview, pwHash, apiKey, metaJsonStr],
                  );
                  await conn.query(
                    `UPDATE sidebar_items
                     SET last_message_id = $1, body_preview = $2, password_hash = $3, api_key = $4
                     WHERE conversation_id = 42`,
                    [msgId, preview, pwHash, apiKey],
                  );
                });
                await sqliteInspectorMain.transaction((tx) => {
                  tx.prepare(
                    `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
                     VALUES (?, 42, 1, ?, ?, ?, ?)`,
                  ).run(BigInt(msgId), preview, pwHash, apiKey, metaJsonStr);
                  tx.prepare(
                    `UPDATE sidebar_items
                     SET last_message_id = ?, body_preview = ?, password_hash = ?, api_key = ?
                     WHERE conversation_id = 42`,
                  ).run(BigInt(msgId), preview, pwHash, apiKey);
                });
              },
            );
            const sqAfter = sqliteInspectorMain.captureSnapshot({
              refId: "cp_conv42_fixed_after",
              tables: ["sidebar_items"],
            });
            sqliteInspectorMain.verifyRowInvariant(sqBefore, sqAfter, {
              table: "sidebar_items",
              primaryKeyDigest: sqliteSidebar42Pk,
              checkKind: "row_changed",
              checkName: "sqlite_sidebar_42_updated_fixed",
            });

            res.writeHead(201, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, mode: "fixed", conversation_id: 42, message_id: msgId }));
            return;
          }

          if (mode === "rollback") {
            // Rollback-only negative control: modifies sidebar_items[42], then rolls back on both DBs.
            const sqBefore = sqliteInspectorMain.captureSnapshot({
              refId: "cp_conv42_rb_before",
              tables: ["sidebar_items"],
            });
            await verifyPgRowInvariant(
              pgPool,
              sdkMain,
              {
                checkName: "pg_sidebar_42_unchanged_after_rollback",
                checkKind: "row_unchanged",
                table: "sidebar_items",
                pkColumns: ["conversation_id"],
                pkValues: [42],
              },
              async () => {
                await assert.rejects(
                  () =>
                    pgInspectorMain.withTransaction(async (conn) => {
                      await conn.query(
                        `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
                         VALUES ($1, 42, 1, $2, $3, $4, $5::jsonb)`,
                        [msgId, preview, pwHash, apiKey, metaJsonStr],
                      );
                      await conn.query(
                        `UPDATE sidebar_items
                         SET last_message_id = $1, body_preview = $2
                         WHERE conversation_id = 42`,
                        [msgId, preview],
                      );
                      throw new Error(INTENTIONAL_ROLLBACK_MSG);
                    }),
                  (err) => err.message === INTENTIONAL_ROLLBACK_MSG,
                );

                await assert.rejects(
                  () =>
                    sqliteInspectorMain.transaction((tx) => {
                      tx.prepare(
                        `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
                         VALUES (?, 42, 1, ?, ?, ?, ?)`,
                      ).run(BigInt(msgId), preview, pwHash, apiKey, metaJsonStr);
                      tx.prepare(
                        `UPDATE sidebar_items
                         SET last_message_id = ?, body_preview = ?
                         WHERE conversation_id = 42`,
                      ).run(BigInt(msgId), preview);
                      throw new Error(INTENTIONAL_ROLLBACK_MSG);
                    }),
                  (err) => err.message === INTENTIONAL_ROLLBACK_MSG,
                );
              },
            );
            const sqAfter = sqliteInspectorMain.captureSnapshot({
              refId: "cp_conv42_rb_after",
              tables: ["sidebar_items"],
            });
            sqliteInspectorMain.verifyRowInvariant(sqBefore, sqAfter, {
              table: "sidebar_items",
              primaryKeyDigest: sqliteSidebar42Pk,
              checkKind: "row_unchanged",
              checkName: "sqlite_sidebar_42_unchanged_after_rollback",
            });

            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, mode: "rollback", rolled_back: true }));
            return;
          }
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
      }),
    );

    // Concurrent User 1 + User 2 barrier server.
    let user1Entered = false;
    let resolveUser1Entered;
    const user1EnteredPromise = new Promise((r) => {
      resolveUser1Entered = () => {
        user1Entered = true;
        r();
      };
    });
    const user1BarrierPromise = new Promise((r) => {
      releaseUser1Barrier = r;
    });

    appServerConcurrent = await startServer(
      wrapHttpHandler(sdkConcurrent, async (req, res) => {
        const body = await readJsonBody(req);
        const msgId = Number(body.message_id);
        const preview = String(body.body_preview);
        const pwHash = String(body.password_hash);
        const apiKey = String(body.api_key);

        await pgInspectorConcurrent.withTransaction(async (conn) => {
          await conn.query(
            `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
             VALUES ($1, 42, 1, $2, $3, $4, '{"note":"user1-concurrent"}'::jsonb)`,
            [msgId, preview, pwHash, apiKey],
          );
          await conn.query(
            `UPDATE sidebar_items
             SET last_message_id = $1, body_preview = $2
             WHERE conversation_id = 42`,
            [msgId, preview],
          );
          // Signal that User 1's HTTP request and PG transaction are active, and wait for
          // concurrent User 2 to commit on separate PG and SQLite connections.
          resolveUser1Entered();
          await user1BarrierPromise;
        });

        await sqliteInspectorConcurrentUser1.transaction((tx) => {
          tx.prepare(
            `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
             VALUES (?, 42, 1, ?, ?, ?, '{"note":"user1-concurrent"}')`,
          ).run(BigInt(msgId), preview, pwHash, apiKey);
          tx.prepare(
            `UPDATE sidebar_items
             SET last_message_id = ?, body_preview = ?
             WHERE conversation_id = 42`,
          ).run(BigInt(msgId), preview);
        });

        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, mode: "concurrent", conversation_id: 42, message_id: msgId }));
      }),
    );

    // Non-opted-in project default-deny control server.
    appServerDefaultDeny = await startServer(
      wrapHttpHandler(sdkDefaultDeny, async (req, res) => {
        const body = await readJsonBody(req);
        const msgId = Number(body.message_id);
        await pgInspectorDefaultDeny.withTransaction(async (conn) => {
          await conn.query(
            `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
             VALUES ($1, 42, 1, $2, $3, $4, '{"note":"default-deny"}'::jsonb)`,
            [msgId, String(body.body_preview), String(body.password_hash), String(body.api_key)],
          );
        });
        await sqliteInspectorDefaultDeny.transaction((tx) => {
          tx.prepare(
            `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
             VALUES (?, 42, 1, ?, ?, ?, '{"note":"default-deny"}')`,
          ).run(BigInt(msgId), String(body.body_preview), String(body.password_hash), String(body.api_key));
        });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, project: DEFAULT_DENY_PROJECT_ID }));
      }),
    );

    // -------------------------------------------------------------------------
    // 4. Execute scenarios
    // -------------------------------------------------------------------------
    const RUN_BUG = "run_conv42_bug";
    const RUN_FIXED = "run_conv42_fixed";
    const RUN_CONCURRENT = "run_conv42_user1_concurrent";
    const RUN_ROLLBACK = "run_conv42_rollback";
    const RUN_DEFAULT_DENY = "run_conv42_default_deny";

    // Scenario A: Failing control (stale sidebar bug)
    const bugResp = await httpRequest(`${appServerMain.baseUrl}/api/conversations/42/messages?mode=bug`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bdev-run-id": RUN_BUG,
        "x-bdev-project-id": SYNTHETIC_PROJECT_ID,
        authorization: "Bearer CANARY_CONV42_AUTH_BUG_101",
        cookie: "session=CANARY_CONV42_COOKIE_BUG_102",
      },
      body: JSON.stringify({
        message_id: 101,
        body_preview: "conv42-bug-preview",
        password: "CANARY_CONV42_REQ_PW_BUG_103",
        password_hash: "CANARY_CONV42_DB_PW_BUG_104",
        api_key: "sk-CANARY_CONV42_DB_KEY_BUG_105",
        meta: {
          note: "bug-synthetic",
          password: "CANARY_CONV42_DB_JSON_PW_BUG_106",
        },
      }),
    });
    assert.equal(bugResp.status, 201, `bug scenario returned HTTP ${bugResp.status}: ${bugResp.body}`);

    // Scenario B: Fixed control
    const fixedResp = await httpRequest(
      `${appServerMain.baseUrl}/api/conversations/42/messages?mode=fixed`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bdev-run-id": RUN_FIXED,
          "x-bdev-project-id": SYNTHETIC_PROJECT_ID,
          authorization: "Bearer CANARY_CONV42_AUTH_FIXED_201",
          cookie: "session=CANARY_CONV42_COOKIE_FIXED_202",
        },
        body: JSON.stringify({
          message_id: 102,
          body_preview: "conv42-fixed-preview",
          password: "CANARY_CONV42_REQ_PW_FIXED_203",
          password_hash: "CANARY_CONV42_DB_PW_FIXED_204",
          api_key: "sk-CANARY_CONV42_DB_KEY_FIXED_205",
          meta: {
            note: "fixed-synthetic",
            password: "CANARY_CONV42_DB_JSON_PW_FIXED_206",
          },
        }),
      },
    );
    assert.equal(fixedResp.status, 201, `fixed scenario returned HTTP ${fixedResp.status}: ${fixedResp.body}`);

    // Scenario C: Rollback-only negative control
    const rollbackResp = await httpRequest(
      `${appServerMain.baseUrl}/api/conversations/42/messages?mode=rollback`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bdev-run-id": RUN_ROLLBACK,
          "x-bdev-project-id": SYNTHETIC_PROJECT_ID,
          authorization: "Bearer CANARY_CONV42_AUTH_RB_401",
          cookie: "session=CANARY_CONV42_COOKIE_RB_402",
        },
        body: JSON.stringify({
          message_id: 104,
          body_preview: "conv42-rolled-back-preview",
          password_hash: "CANARY_CONV42_RB_PW_403",
          api_key: "sk-CANARY_CONV42_RB_KEY_404",
          meta: { note: "rollback-test" },
        }),
      },
    );
    assert.equal(rollbackResp.status, 409, `rollback scenario returned HTTP ${rollbackResp.status}: ${rollbackResp.body}`);

    await sdkMain.flush(10_000);

    // Scenario D: Concurrent User 2 isolation during User 1's active run on BOTH PG 16 and SQLite
    const pgWatermarkBeforeConcurrent = await pgInspectorConcurrent.captureJournalWatermark();
    user1ConcurrentReq = httpRequest(
      `${appServerConcurrent.baseUrl}/api/conversations/42/messages?mode=concurrent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bdev-run-id": RUN_CONCURRENT,
          "x-bdev-project-id": SYNTHETIC_PROJECT_ID,
          authorization: "Bearer CANARY_CONV42_AUTH_CONC_301",
          cookie: "session=CANARY_CONV42_COOKIE_CONC_302",
        },
        body: JSON.stringify({
          message_id: 103,
          body_preview: "conv42-user1-concurrent",
          password_hash: "CANARY_CONV42_USER1_PW_303",
          api_key: "sk-CANARY_CONV42_USER1_KEY_304",
        }),
      },
    );

    await Promise.race([
      user1EnteredPromise,
      user1ConcurrentReq.then(
        (resp) => {
          if (!user1Entered) {
            throw new Error(
              `User 1 concurrent handler finished before reaching barrier (HTTP ${resp.status}: ${resp.body})`,
            );
          }
        },
        (err) => {
          if (!user1Entered) {
            throw err;
          }
        },
      ),
    ]);
    assert.equal(
      sdkConcurrent.getContext(),
      null,
      "Concurrent User 2 writes must execute outside User 1 AsyncLocalStorage context",
    );

    // Separate uninstrumented PG 16 connection writes User 2's row during User 1's open PG transaction.
    await pgExternalUser2.query(
      `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
       VALUES (201, 99, 2, 'user2-concurrent-pg', 'CANARY_CONV42_USER2_PG_PW_305', 'sk-CANARY_CONV42_USER2_PG_KEY_306', '{"note":"user2"}'::jsonb)`,
    );
    await pgExternalUser2.query(
      `UPDATE sidebar_items
       SET last_message_id = 201, body_preview = 'user2-concurrent-pg'
       WHERE conversation_id = 99`,
    );

    // Separate SQLite connection writes User 2's row during User 1's active HTTP run.
    const sqUser2Tx = await sqliteInspectorConcurrentUser2.transaction((tx) => {
      tx.prepare(
        `INSERT INTO messages (id, conversation_id, user_id, body_preview, password_hash, api_key, meta_json)
         VALUES (201, 99, 2, 'user2-concurrent-sq', 'CANARY_CONV42_USER2_SQ_PW_307', 'sk-CANARY_CONV42_USER2_SQ_KEY_308', '{"note":"user2"}')`,
      ).run();
      tx.prepare(
        `UPDATE sidebar_items
         SET last_message_id = 201, body_preview = 'user2-concurrent-sq'
         WHERE conversation_id = 99`,
      ).run();
    });
    assert.equal(sqUser2Tx.sessionChanges.length, 2, "User 2 SQLite tx must produce 2 db.change rows");

    if (releaseUser1Barrier) {
      releaseUser1Barrier();
      releaseUser1Barrier = null;
    }
    const user1ConcurrentResp = await user1ConcurrentReq;
    user1ConcurrentReq = null;
    assert.equal(
      user1ConcurrentResp.status,
      201,
      `concurrent User 1 returned HTTP ${user1ConcurrentResp.status}: ${user1ConcurrentResp.body}`,
    );

    const extPgFlushed = await pgInspectorConcurrent.flushObservedExternalWrites(pgPool, {
      afterSeq: pgWatermarkBeforeConcurrent,
    });
    assert.equal(extPgFlushed.count, 2, `Expected 2 external PG User 2 rows, got ${extPgFlushed.count}`);
    await sdkConcurrent.flush(10_000);

    // Scenario E: Non-opted-in project stays strictly default-deny
    const denyResp = await httpRequest(`${appServerDefaultDeny.baseUrl}/api/conversations/42/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bdev-run-id": RUN_DEFAULT_DENY,
        "x-bdev-project-id": DEFAULT_DENY_PROJECT_ID,
      },
      body: JSON.stringify({
        message_id: 105,
        body_preview: "should-be-omitted-default-deny",
        password_hash: "CANARY_CONV42_DENY_PW_501",
        api_key: "sk-CANARY_CONV42_DENY_KEY_502",
      }),
    });
    assert.equal(denyResp.status, 201);
    await sdkDefaultDeny.flush(10_000);

    // -------------------------------------------------------------------------
    // 5. Verify collector health, zero drops, and all 6 acceptance proofs
    // -------------------------------------------------------------------------
    const statusRes = await httpRequest(`${collectorUrl}/v1/admin/status`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(statusRes.status, 200);
    apiResponseLog.push(statusRes.body);
    const collectorStatus = JSON.parse(statusRes.body);
    assert.equal(collectorStatus.synthetic_opt_in_project, SYNTHETIC_PROJECT_ID);
    assert.equal(String(collectorStatus.loss_ledger.rejected_events), "0");
    assert.equal(String(collectorStatus.loss_ledger.sequence_gaps), "0");
    assert.equal(String(collectorStatus.loss_ledger.sdk_reported_drops), "0");

    // Helper for fetching run views and logging API responses for canary scan.
    async function getRunView(runId) {
      const res = await httpRequest(`${collectorUrl}/v1/admin/runs/${encodeURIComponent(runId)}`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      assert.equal(res.status, 200, `GET /v1/admin/runs/${runId} failed: ${res.body}`);
      apiResponseLog.push(res.body);
      return JSON.parse(res.body);
    }

    const allEventsById = await fetchEventsByIdMap(collectorUrl, adminToken);
    for (const ev of allEventsById.values()) {
      apiResponseLog.push(JSON.stringify(ev));
    }

    // --- Proof 1: Failing control (stale sidebar bug) ---
    const bugRunView = await getRunView(RUN_BUG);
    const bugEvents = (await fetchAllRunEvents(collectorUrl, adminToken, RUN_BUG)).map((r) => r.record);
    const bugChanges = bugEvents.filter((e) => e.kind === "db.change");
    const bugPgMsgChange = bugChanges.find(
      (e) => e.payload.engine === "postgres" && e.payload.table === "messages",
    );
    const bugSqMsgChange = bugChanges.find(
      (e) => e.payload.engine === "sqlite" && e.payload.table === "messages",
    );
    assert.ok(bugPgMsgChange && bugPgMsgChange.durability === "committed", "Bug run must have committed PG messages db.change");
    assert.ok(bugSqMsgChange && bugSqMsgChange.durability === "committed", "Bug run must have committed SQLite messages db.change");
    assert.equal(
      bugChanges.filter((e) => e.payload.table === "sidebar_items").length,
      0,
      "Bug run must have zero sidebar_items db.change rows",
    );

    const bugChecks = bugEvents.filter((e) => e.kind === "check.invariant");
    const bugPgCheck = bugChecks.find((e) => e.payload.check_name === "pg_sidebar_42_stale_bug");
    const bugSqCheck = bugChecks.find((e) => e.payload.check_name === "sqlite_sidebar_42_stale_bug");
    for (const [label, chk] of [
      ["postgres", bugPgCheck],
      ["sqlite", bugSqCheck],
    ]) {
      assert.ok(chk, `Bug run missing ${label} check.invariant`);
      assert.equal(chk.payload.check_kind, "row_unchanged");
      assert.equal(chk.payload.outcome, "passed");
      assert.equal(chk.payload.before_observed, true);
      assert.equal(chk.payload.after_observed, true);
      assert.match(chk.payload.before_digest, /^sha256:[0-9a-f]{64}$/);
      assert.equal(chk.payload.before_digest, chk.payload.after_digest, `${label} stale sidebar digests must match`);
    }
    assert.equal(bugRunView.invariant_checks.length, 2);
    for (const ic of bugRunView.invariant_checks) {
      assert.equal(ic.check_kind, "row_unchanged");
      assert.equal(ic.proves_unchanged, true);
      assert.equal(ic.digests_contradict_kind, false);
    }

    // --- Proof 2: Fixed control ---
    const fixedRunView = await getRunView(RUN_FIXED);
    const fixedEvents = (await fetchAllRunEvents(collectorUrl, adminToken, RUN_FIXED)).map((r) => r.record);
    const fixedChanges = fixedEvents.filter((e) => e.kind === "db.change");
    const fixedPgMsg = fixedChanges.find(
      (e) => e.payload.engine === "postgres" && e.payload.table === "messages",
    );
    const fixedPgSidebar = fixedChanges.find(
      (e) => e.payload.engine === "postgres" && e.payload.table === "sidebar_items",
    );
    const fixedSqMsg = fixedChanges.find(
      (e) => e.payload.engine === "sqlite" && e.payload.table === "messages",
    );
    const fixedSqSidebar = fixedChanges.find(
      (e) => e.payload.engine === "sqlite" && e.payload.table === "sidebar_items",
    );
    for (const [label, chg] of [
      ["pg messages", fixedPgMsg],
      ["pg sidebar_items", fixedPgSidebar],
      ["sqlite messages", fixedSqMsg],
      ["sqlite sidebar_items", fixedSqSidebar],
    ]) {
      assert.ok(chg, `Fixed run missing committed db.change for ${label}`);
      assert.equal(chg.durability, "committed");
    }
    assert.equal(fixedPgSidebar.payload.primary_key_digest, pgSidebar42Pk);
    assert.equal(fixedSqSidebar.payload.primary_key_digest, sqliteSidebar42Pk);

    const fixedChecks = fixedEvents.filter((e) => e.kind === "check.invariant");
    const fixedPgCheck = fixedChecks.find((e) => e.payload.check_name === "pg_sidebar_42_updated_fixed");
    const fixedSqCheck = fixedChecks.find((e) => e.payload.check_name === "sqlite_sidebar_42_updated_fixed");
    for (const [label, chk] of [
      ["postgres", fixedPgCheck],
      ["sqlite", fixedSqCheck],
    ]) {
      assert.ok(chk, `Fixed run missing ${label} check.invariant`);
      assert.equal(chk.payload.check_kind, "row_changed");
      assert.equal(chk.payload.outcome, "passed");
      assert.equal(chk.payload.before_observed, true);
      assert.equal(chk.payload.after_observed, true);
      assert.match(chk.payload.before_digest, /^sha256:[0-9a-f]{64}$/);
      assert.match(chk.payload.after_digest, /^sha256:[0-9a-f]{64}$/);
      assert.notEqual(
        chk.payload.before_digest,
        chk.payload.after_digest,
        `${label} fixed sidebar digests must differ`,
      );
    }
    assert.equal(fixedRunView.invariant_checks.length, 2);
    for (const ic of fixedRunView.invariant_checks) {
      assert.equal(ic.check_kind, "row_changed");
      assert.equal(ic.outcome, "passed");
      assert.equal(ic.digests_contradict_kind, false);
    }

    // --- Proof 3: Concurrent User 2 isolation (BOTH PG 16 and SQLite) ---
    const concurrentRunView = await getRunView(RUN_CONCURRENT);
    const causalTreeIds = collectCausalTreeEventIds(concurrentRunView.causal_trees);
    const attributedIds = new Set(concurrentRunView.attributed_events.map((e) => e.event_id));
    const user2Pks = new Set([pgSidebar99Pk, pgMsg201Pk, sqliteSidebar99Pk, sqliteMsg201Pk]);

    for (const attr of concurrentRunView.attributed_events) {
      const fullEv = allEventsById.get(attr.event_id);
      if (fullEv && fullEv.kind === "db.change") {
        assert.ok(
          !user2Pks.has(fullEv.payload.primary_key_digest),
          `User 2 db.change (${fullEv.payload.engine} ${fullEv.payload.table}) falsely joined User 1 attributed_events`,
        );
      }
    }
    for (const nodeId of causalTreeIds) {
      const fullEv = allEventsById.get(nodeId);
      if (fullEv && fullEv.kind === "db.change") {
        assert.ok(
          !user2Pks.has(fullEv.payload.primary_key_digest),
          `User 2 db.change (${fullEv.payload.engine} ${fullEv.payload.table}) falsely joined User 1 causal_trees`,
        );
      }
    }

    const observedPgChanges = [];
    const observedSqChanges = [];
    for (const obs of concurrentRunView.observed_during_run) {
      assert.equal(obs.attribution, "observed_during_run");
      assert.equal(obs.writer_known, false);
      assert.ok(!attributedIds.has(obs.event_id), "observed_during_run event must not appear in attributed_events");
      assert.ok(!causalTreeIds.has(obs.event_id), "observed_during_run event must not appear in causal_trees");
      const fullEv = allEventsById.get(obs.event_id);
      if (fullEv && fullEv.kind === "db.change") {
        if (fullEv.payload.engine === "postgres" && user2Pks.has(fullEv.payload.primary_key_digest)) {
          observedPgChanges.push(fullEv);
        }
        if (fullEv.payload.engine === "sqlite" && user2Pks.has(fullEv.payload.primary_key_digest)) {
          observedSqChanges.push(fullEv);
        }
      }
    }
    assert.equal(
      observedPgChanges.length,
      2,
      `Expected 2 User 2 PG db.change events in observed_during_run, got ${observedPgChanges.length}`,
    );
    assert.equal(
      observedSqChanges.length,
      2,
      `Expected 2 User 2 SQLite db.change events in observed_during_run, got ${observedSqChanges.length}`,
    );

    // --- Proof 4: Rollback-only negative control (BOTH PG 16 and SQLite) ---
    const rollbackRunView = await getRunView(RUN_ROLLBACK);
    const rollbackEvents = (await fetchAllRunEvents(collectorUrl, adminToken, RUN_ROLLBACK)).map((r) => r.record);
    const rollbackTxs = rollbackEvents.filter((e) => e.kind === "db.tx");
    const rollbackPgTx = rollbackTxs.find((e) => e.payload.engine === "postgres");
    const rollbackSqTx = rollbackTxs.find((e) => e.payload.engine === "sqlite");
    assert.ok(rollbackPgTx, "Rollback run missing PG db.tx");
    assert.ok(rollbackSqTx, "Rollback run missing SQLite db.tx");
    assert.equal(rollbackPgTx.durability, "rolled_back");
    assert.equal(rollbackPgTx.payload.outcome, "rolled_back");
    assert.equal(rollbackSqTx.durability, "rolled_back");
    assert.equal(rollbackSqTx.payload.outcome, "rolled_back");

    const rollbackChanges = rollbackEvents.filter((e) => e.kind === "db.change");
    assert.equal(rollbackChanges.length, 0, `Rollback run must emit 0 db.change rows, got ${rollbackChanges.length}`);

    const rollbackChecks = rollbackEvents.filter((e) => e.kind === "check.invariant");
    assert.equal(rollbackChecks.length, 2, "Rollback run must record PG and SQLite row_unchanged checks");
    for (const chk of rollbackChecks) {
      assert.equal(chk.payload.check_kind, "row_unchanged");
      assert.equal(chk.payload.outcome, "passed");
      assert.equal(chk.payload.before_digest, chk.payload.after_digest);
    }
    assert.equal(rollbackRunView.invariant_checks.length, 2);
    for (const ic of rollbackRunView.invariant_checks) {
      assert.equal(ic.proves_unchanged, true);
    }

    // Confirm directly in PostgreSQL 16 and SQLite that rolled-back row 104 never persisted.
    const pgRow104 = await pgPool.query("SELECT id FROM messages WHERE id = 104");
    assert.equal(pgRow104.rows.length, 0, "Rolled-back PG message 104 must not exist");
    const sqRow104 = sqliteConnUser1.prepare("SELECT id FROM messages WHERE id = 104").get();
    assert.equal(sqRow104, undefined, "Rolled-back SQLite message 104 must not exist");

    // --- Proof 5: Synthetic opt-in (approved columns present, default-deny for other project, zero credential canaries) ---
    function findColumnValue(values, colName) {
      return (values || []).find((v) => v.column === colName);
    }

    function assertCredentialColumnExcludedOrRedacted(values, colName, label) {
      const entry = findColumnValue(values, colName);
      if (entry !== undefined) {
        assert.equal(entry.redacted, true, `${label} ${colName} entry must have redacted=true`);
        assert.equal(entry.value_preview, null, `${label} ${colName} entry must have value_preview=null`);
      }
    }

    // Verify approved synthetic columns on persisted collector db.change records (PG + SQLite).
    for (const [label, chg] of [
      ["pg bug messages", bugPgMsgChange],
      ["sqlite bug messages", bugSqMsgChange],
    ]) {
      assert.equal(chg.payload.values_omitted, false, `${label} must allow approved synthetic values`);
      const bp = findColumnValue(chg.payload.after_values, "body_preview");
      assert.equal(bp?.value_preview, "conv42-bug-preview", `${label} missing approved body_preview`);
      const mj = findColumnValue(chg.payload.after_values, "meta_json");
      assert.ok(mj && typeof mj.value_preview === "string", `${label} missing approved meta_json preview`);
      assert.ok(mj.value_preview.includes("bug-synthetic"), `${label} meta_json must retain non-credential synthetic field`);
      assert.ok(!mj.value_preview.includes("CANARY_CONV42_"), `${label} meta_json must scrub embedded JSON password`);
      assertCredentialColumnExcludedOrRedacted(chg.payload.after_values, "password_hash", label);
      assertCredentialColumnExcludedOrRedacted(chg.payload.after_values, "api_key", label);
    }

    for (const [label, chg] of [
      ["pg fixed sidebar_items", fixedPgSidebar],
      ["sqlite fixed sidebar_items", fixedSqSidebar],
    ]) {
      assert.equal(chg.payload.values_omitted, false, `${label} must allow approved synthetic values`);
      const lastMsg = findColumnValue(chg.payload.after_values, "last_message_id");
      const bp = findColumnValue(chg.payload.after_values, "body_preview");
      assert.equal(String(lastMsg?.value_preview), "102", `${label} missing approved last_message_id=102`);
      assert.equal(bp?.value_preview, "conv42-fixed-preview", `${label} missing approved body_preview`);
      assertCredentialColumnExcludedOrRedacted(chg.payload.after_values, "password_hash", label);
      assertCredentialColumnExcludedOrRedacted(chg.payload.after_values, "api_key", label);
    }

    // Verify approved synthetic columns also appeared cleanly in emitted wire batches.
    const allEmittedEvents = wireProxy.parsedBatches.flatMap((b) => b.events || []);
    const emittedFixedSidebarEvents = allEmittedEvents.filter(
      (e) =>
        e.run_id === RUN_FIXED &&
        e.kind === "db.change" &&
        e.payload.table === "sidebar_items",
    );
    assert.equal(emittedFixedSidebarEvents.length, 2, "Expected PG + SQLite fixed sidebar_items in emitted wire batches");
    for (const ev of emittedFixedSidebarEvents) {
      assert.equal(String(findColumnValue(ev.payload.after_values, "last_message_id")?.value_preview), "102");
      assert.equal(findColumnValue(ev.payload.after_values, "body_preview")?.value_preview, "conv42-fixed-preview");
    }

    // Verify non-opted-in project stays strictly default-deny.
    const denyEvents = (await fetchAllRunEvents(collectorUrl, adminToken, RUN_DEFAULT_DENY)).map((r) => r.record);
    const denyChanges = denyEvents.filter((e) => e.kind === "db.change");
    assert.equal(denyChanges.length, 2, "Default-deny run must have PG + SQLite db.change events");
    for (const chg of denyChanges) {
      assert.equal(chg.payload.values_omitted, true, "Non-opted-in project must omit row values");
      assert.equal((chg.payload.after_values || []).length, 0);
    }

    // --- Proof 6: Live API vs live CLI vs offline --data-dir byte-for-byte parity ---
    const liveHttpSnapshots = [];
    for (const targetRunId of [RUN_BUG, RUN_FIXED, RUN_ROLLBACK]) {
      const apiListRes = await httpRequest(
        `${collectorUrl}/api/v1/runs/${encodeURIComponent(targetRunId)}/http`,
        { headers: { authorization: `Bearer ${adminToken}` } },
      );
      assert.equal(apiListRes.status, 200, `GET /api/v1/runs/${targetRunId}/http failed: ${apiListRes.body}`);
      apiResponseLog.push(apiListRes.body);
      const liveApiListRaw = apiListRes.body.trim();

      const liveCliListRes = await runCli(binPath, [
        "http",
        "list",
        "--run",
        targetRunId,
        "--url",
        collectorUrl,
        "--token-file",
        adminTokenFile,
        "--json",
      ]);
      cliOutputLog.push(liveCliListRes.stdout);
      const liveCliListRaw = liveCliListRes.stdout.trim();
      assert.equal(
        liveCliListRaw,
        liveApiListRaw,
        `Live CLI http list JSON must be byte-identical to live API for ${targetRunId}`,
      );

      const listParsed = JSON.parse(liveApiListRaw);
      assert.ok(listParsed.exchanges.length >= 1, `Expected >= 1 HTTP exchange in ${targetRunId}`);
      const firstEventId = listParsed.exchanges[0].event_id;

      const apiShowRes = await httpRequest(
        `${collectorUrl}/api/v1/http/${encodeURIComponent(firstEventId)}`,
        { headers: { authorization: `Bearer ${adminToken}` } },
      );
      assert.equal(apiShowRes.status, 200, `GET /api/v1/http/${firstEventId} failed: ${apiShowRes.body}`);
      apiResponseLog.push(apiShowRes.body);
      const liveApiShowRaw = apiShowRes.body.trim();

      const liveCliShowRes = await runCli(binPath, [
        "http",
        "show",
        firstEventId,
        "--url",
        collectorUrl,
        "--token-file",
        adminTokenFile,
        "--json",
      ]);
      cliOutputLog.push(liveCliShowRes.stdout);
      const liveCliShowRaw = liveCliShowRes.stdout.trim();
      assert.equal(
        liveCliShowRaw,
        liveApiShowRaw,
        `Live CLI http show JSON must be byte-identical to live API for ${firstEventId}`,
      );

      if (targetRunId === RUN_BUG) {
        const showParsed = JSON.parse(liveApiShowRaw);
        assert.equal(showParsed.exchange.synthetic_payload_allowed, true);
        assert.equal(showParsed.exchange.request_body_omitted, false);
        assert.ok(
          typeof showParsed.exchange.request_body_preview === "string" &&
            showParsed.exchange.request_body_preview.includes("conv42-bug-preview"),
          "http show request_body_preview must retain approved synthetic body content",
        );
        assert.ok(
          !showParsed.exchange.request_body_preview.includes("CANARY_CONV42_"),
          "http show request_body_preview must scrub embedded JSON password canary",
        );
        assert.ok(
          showParsed.exchange.redacted_header_names.includes("authorization") &&
            showParsed.exchange.redacted_header_names.includes("cookie"),
          "http show must report redacted authorization and cookie headers",
        );
      }

      const liveCliRunRes = await runCli(binPath, [
        "run",
        targetRunId,
        "--url",
        collectorUrl,
        "--token-file",
        adminTokenFile,
        "--json",
      ]);
      cliOutputLog.push(liveCliRunRes.stdout);

      liveHttpSnapshots.push({
        runId: targetRunId,
        eventId: firstEventId,
        liveApiListRaw,
        liveApiShowRaw,
      });
    }

    // Scan collector disk BEFORE shutdown (while WAL is active) as well as AFTER shutdown.
    const liveDiskHits = scanDataDirForCanaries(dataDir, CREDENTIAL_CANARIES);
    assert.deepEqual(liveDiskHits, [], `Credential canary leaked to live collector disk/WAL: ${JSON.stringify(liveDiskHits)}`);

    // Shut down collector cleanly before running offline --data-dir CLI parity checks.
    const shutdownRes = await runCli(binPath, [
      "shutdown",
      "--url",
      collectorUrl,
      "--token-file",
      adminTokenFile,
      "--json",
    ]);
    cliOutputLog.push(shutdownRes.stdout);
    const exitInfo = await collectorExitPromise;
    assert.equal(exitInfo.code, 0, `Collector shutdown exited with code=${exitInfo.code} signal=${exitInfo.signal}`);
    collectorChild = null;

    const paritySummary = [];
    for (const snap of liveHttpSnapshots) {
      const offlineListRes = await runCli(binPath, [
        "http",
        "list",
        "--run",
        snap.runId,
        "--data-dir",
        dataDir,
        "--json",
      ]);
      cliOutputLog.push(offlineListRes.stdout);
      const offlineListRaw = offlineListRes.stdout.trim();
      assert.equal(
        offlineListRaw,
        snap.liveApiListRaw,
        `Offline CLI http list JSON must be byte-identical to live API/CLI for ${snap.runId}`,
      );

      const offlineShowRes = await runCli(binPath, [
        "http",
        "show",
        snap.eventId,
        "--data-dir",
        dataDir,
        "--json",
      ]);
      cliOutputLog.push(offlineShowRes.stdout);
      const offlineShowRaw = offlineShowRes.stdout.trim();
      assert.equal(
        offlineShowRaw,
        snap.liveApiShowRaw,
        `Offline CLI http show JSON must be byte-identical to live API/CLI for ${snap.eventId}`,
      );

      paritySummary.push({
        run_id: snap.runId,
        event_id: snap.eventId,
        list_bytes: Buffer.byteLength(offlineListRaw, "utf8"),
        show_bytes: Buffer.byteLength(offlineShowRaw, "utf8"),
        live_api_eq_live_cli: true,
        live_api_eq_offline_cli: true,
      });
    }

    // -------------------------------------------------------------------------
    // 6. Comprehensive 5-layer credential canary exclusion check
    // -------------------------------------------------------------------------
    const pgJournalRows = await pgPool.query("SELECT * FROM _bdev_audit.tx_journal ORDER BY seq ASC");
    const pgJournalSerialized = JSON.stringify(pgJournalRows.rows);
    const wireSerialized = wireProxy.rawPayloads.join("\n");
    const apiSerialized = apiResponseLog.join("\n");
    const cliSerialized = cliOutputLog.join("\n");

    for (const canary of CREDENTIAL_CANARIES) {
      assert.equal(wireSerialized.includes(canary), false, `Emitted wire batch leaked canary ${canary}`);
      assert.equal(pgJournalSerialized.includes(canary), false, `PostgreSQL _bdev_audit.tx_journal leaked canary ${canary}`);
      assert.equal(apiSerialized.includes(canary), false, `HTTP API response leaked canary ${canary}`);
      assert.equal(cliSerialized.includes(canary), false, `CLI --json output leaked canary ${canary}`);
      assert.equal(collectorStdout.includes(canary), false, `Collector stdout leaked canary ${canary}`);
      assert.equal(collectorStderr.includes(canary), false, `Collector stderr leaked canary ${canary}`);
    }

    const postShutdownDiskHits = scanDataDirForCanaries(dataDir, CREDENTIAL_CANARIES);
    assert.deepEqual(
      postShutdownDiskHits,
      [],
      `Credential canary leaked to collector SQLite/WAL on disk: ${JSON.stringify(postShutdownDiskHits)}`,
    );

    // -------------------------------------------------------------------------
    // 7. Build structured proof summary
    // -------------------------------------------------------------------------
    const summary = {
      ok: true,
      scenario: "phase3-dual-db-conversation42",
      recorded_at: new Date().toISOString(),
      engines: {
        postgres: {
          version: ephemeralPg.serverVersion,
          ephemeral_db_prefix: EPHEMERAL_DB_PREFIX,
          journal_rows_recorded: pgJournalRows.rows.length,
        },
        sqlite: {
          mode: "sqlite_changeset",
          journal_mode: "wal",
        },
      },
      emitted_batches_validated: wireProxy.parsedBatches.length,
      emitted_events_total: allEmittedEvents.length,
      collector_loss_ledger: collectorStatus.loss_ledger,
      proofs: {
        failing_control_stale_sidebar: {
          run_id: RUN_BUG,
          pg_messages_committed: true,
          sqlite_messages_committed: true,
          sidebar_changes: 0,
          pg_check_kind: bugPgCheck.payload.check_kind,
          pg_check_outcome: bugPgCheck.payload.outcome,
          pg_digests_match: bugPgCheck.payload.before_digest === bugPgCheck.payload.after_digest,
          sqlite_check_kind: bugSqCheck.payload.check_kind,
          sqlite_check_outcome: bugSqCheck.payload.outcome,
          sqlite_digests_match: bugSqCheck.payload.before_digest === bugSqCheck.payload.after_digest,
        },
        fixed_control: {
          run_id: RUN_FIXED,
          pg_tables_changed: ["messages", "sidebar_items"],
          sqlite_tables_changed: ["messages", "sidebar_items"],
          pg_check_kind: fixedPgCheck.payload.check_kind,
          pg_check_outcome: fixedPgCheck.payload.outcome,
          pg_digests_differ: fixedPgCheck.payload.before_digest !== fixedPgCheck.payload.after_digest,
          sqlite_check_kind: fixedSqCheck.payload.check_kind,
          sqlite_check_outcome: fixedSqCheck.payload.outcome,
          sqlite_digests_differ: fixedSqCheck.payload.before_digest !== fixedSqCheck.payload.after_digest,
        },
        concurrent_user2_isolation: {
          run_id: RUN_CONCURRENT,
          user1_attributed_count: concurrentRunView.attributed_events.length,
          user1_causal_tree_nodes: causalTreeIds.size,
          observed_during_run_pg_changes: observedPgChanges.length,
          observed_during_run_sqlite_changes: observedSqChanges.length,
          zero_false_joins_attributed: true,
          zero_false_joins_causal_trees: true,
        },
        rollback_only_negative_control: {
          run_id: RUN_ROLLBACK,
          pg_tx_durability: rollbackPgTx.durability,
          sqlite_tx_durability: rollbackSqTx.durability,
          committed_db_changes: rollbackChanges.length,
          row_unchanged_checks_passed: rollbackChecks.length,
        },
        synthetic_opt_in_and_credential_exclusion: {
          opted_in_project: SYNTHETIC_PROJECT_ID,
          default_deny_project: DEFAULT_DENY_PROJECT_ID,
          approved_columns_verified: ["body_preview", "last_message_id"],
          default_deny_values_omitted: true,
          canaries_checked: CREDENTIAL_CANARIES.length,
          wire_batch_hits: 0,
          pg_tx_journal_hits: 0,
          http_api_hits: 0,
          cli_json_hits: 0,
          disk_and_wal_hits: 0,
        },
        live_cli_offline_http_parity: paritySummary,
      },
    };

    if (opts.outJson) {
      const outPath = path.resolve(opts.outJson);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (releaseUser1Barrier) {
      releaseUser1Barrier();
      releaseUser1Barrier = null;
    }
    if (user1ConcurrentReq) {
      await Promise.race([
        user1ConcurrentReq.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 3_000).unref()),
      ]);
      user1ConcurrentReq = null;
    }
    await sdkMain?.shutdown(1000).catch(() => {});
    await sdkConcurrent?.shutdown(1000).catch(() => {});
    await sdkDefaultDeny?.shutdown(1000).catch(() => {});
    await appServerMain?.close().catch(() => {});
    await appServerConcurrent?.close().catch(() => {});
    await appServerDefaultDeny?.close().catch(() => {});
    await wireProxy?.close().catch(() => {});
    if (collectorChild && collectorChild.exitCode === null) {
      try {
        collectorChild.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
      await collectorExitPromise;
    }
    try {
      sqliteConnUser1?.close();
    } catch {
      // Ignore close error.
    }
    try {
      sqliteConnUser2?.close();
    } catch {
      // Ignore close error.
    }
    await pgExternalUser2.end().catch(() => {});
    await pgPool.end().catch(() => {});
    await ephemeralPg.drop().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`phase3-dual-db-conversation42 failed: ${err.stack ?? err.message}`);
  process.exit(1);
});
