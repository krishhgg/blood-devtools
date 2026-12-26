import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SKILL_DIR = path.resolve(__dirname, "..");
export const REPO_ROOT = path.resolve(SKILL_DIR, "..", "..", "..");
export const OTLP_FIXTURES_DIR = path.join(REPO_ROOT, "pkg", "otlp", "fixtures");
export const EXPECTED_SERVICE = "bdev-devtools";
export const EXPECTED_SCHEMA_VERSION = "1.0.0-rc1";

export function parseCliFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith("--")) {
      positional.push(raw);
      continue;
    }
    const eq = raw.indexOf("=");
    if (eq !== -1) {
      flags[raw.slice(2, eq)] = raw.slice(eq + 1);
      continue;
    }
    const key = raw.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { flags, positional };
}

export function requireStringFlag(flags, name) {
  const val = flags[name];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Missing required flag --${name} <value>`);
  }
  return val.trim();
}

export function resolveBloodBinary() {
  if (process.env.BLOOD_BIN && fs.existsSync(process.env.BLOOD_BIN)) {
    return process.env.BLOOD_BIN;
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, "blood");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const homeBlood = path.join(os.homedir(), ".blood", "bin", "blood");
  if (fs.existsSync(homeBlood)) {
    return homeBlood;
  }
  return "blood";
}

function canonicalizePathForCompare(rawPath) {
  const abs = path.resolve(rawPath);
  let cursor = abs;
  const suffix = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = fs.realpathSync(cursor);
  return suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
}

function isInsideOrEqual(parentDir, childDir) {
  const rel = path.relative(parentDir, childDir);
  if (rel === "") {
    return true;
  }
  if (path.isAbsolute(rel)) {
    return false;
  }
  const firstSeg = rel.split(path.sep)[0];
  return firstSeg !== "..";
}

export function assertSeparateDirectories(scratchDir, evidenceDir) {
  const scratchNorm = canonicalizePathForCompare(scratchDir);
  const evidenceNorm = canonicalizePathForCompare(evidenceDir);

  if (scratchNorm === evidenceNorm) {
    throw new Error(
      `--evidence-dir (${evidenceNorm}) must be separate from --scratch-dir (${scratchNorm}) so cleanup never removes proof artifacts`,
    );
  }
  if (isInsideOrEqual(scratchNorm, evidenceNorm)) {
    throw new Error(
      `--evidence-dir (${evidenceNorm}) must not live inside --scratch-dir (${scratchNorm}) so cleanup never removes proof artifacts`,
    );
  }
  if (isInsideOrEqual(evidenceNorm, scratchNorm)) {
    throw new Error(
      `--scratch-dir (${scratchNorm}) must not live inside --evidence-dir (${evidenceNorm})`,
    );
  }
  return { scratchNorm, evidenceNorm };
}

export function writeJsonArtifact(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export function writeStateAtomic(statePath, stateObj) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(stateObj, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, statePath);
}

export function readState(statePath) {
  if (!fs.existsSync(statePath)) {
    throw new Error(`State file not found: ${statePath}`);
  }
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}

export async function runCli(
  binPath,
  args,
  { expectExitCode = 0, env = process.env, cwd = REPO_ROOT, timeoutMs = 30_000 } = {},
) {
  let result;
  try {
    const { stdout, stderr } = await execFileAsync(binPath, args, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    result = { code: 0, stdout, stderr };
  } catch (err) {
    const code = typeof err.code === "number" ? err.code : 1;
    result = { code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
  if (expectExitCode !== null) {
    assert.equal(
      result.code,
      expectExitCode,
      `CLI failed for [${args.join(" ")}] (expected exit ${expectExitCode}, got ${result.code})\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    );
  }
  return result;
}

export async function runCliJson(binPath, args, opts = {}) {
  const res = await runCli(binPath, args, { ...opts, expectExitCode: 0 });
  try {
    return {
      code: res.code,
      stdout: res.stdout,
      stderr: res.stderr,
      json: JSON.parse(res.stdout.trim()),
    };
  } catch (err) {
    throw new Error(
      `Failed to parse JSON from [${args.join(" ")}]: ${err.message}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
    );
  }
}

export function httpRequest(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 10_000 } = {}) {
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
      req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms: ${method} ${urlStr}`));
    });
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

export function rawTcpHttpRequest(port, rawHttp, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawHttp);
    });
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
    socket.setTimeout(timeoutMs, () => {
      socket.destroy(new Error(`Raw TCP request timed out on 127.0.0.1:${port}`));
    });
  });
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

export async function readPidCommand(pid) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-ww", "-p", String(pid), "-o", "args="], {
      timeout: 5_000,
    });
    const line = stdout.trim();
    return line.length > 0 ? line : null;
  } catch {
    return null;
  }
}

export function looksLikeCollectorCommand(cmdLine, expectedBinary = null, expectedDataDir = null) {
  if (typeof cmdLine !== "string" || cmdLine.length === 0) {
    return false;
  }
  if (!/\bserve\b/.test(cmdLine)) {
    return false;
  }
  if (expectedDataDir) {
    const dataNorm = canonicalizePathForCompare(expectedDataDir);
    if (!cmdLine.includes(expectedDataDir) && !cmdLine.includes(dataNorm)) {
      return false;
    }
  }
  if (expectedBinary) {
    const binAbs = path.resolve(expectedBinary);
    const binReal = canonicalizePathForCompare(expectedBinary);
    return (
      cmdLine.includes(expectedBinary) ||
      cmdLine.includes(binAbs) ||
      cmdLine.includes(binReal)
    );
  }
  return cmdLine.includes("bdev-devtools");
}

function redactCollectorLogText(text, dataDir) {
  let out = String(text ?? "");
  for (const name of ["producer.token", "admin.token"]) {
    const tokPath = path.join(dataDir, name);
    try {
      if (fs.existsSync(tokPath)) {
        const tok = fs.readFileSync(tokPath, "utf8").trim();
        if (tok.length > 0) {
          out = out.split(tok).join("[REDACTED_TOKEN]");
        }
      }
    } catch {
      // Ignore token read failures during error redaction.
    }
  }
  out = out.replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED_TOKEN]");
  return out;
}

export async function waitForPidExit(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

export async function waitForReadyFile(filePath, pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8").trim();
      if (content.length > 0) {
        return content;
      }
    }
    if (!isPidAlive(pid)) {
      throw new Error(`Collector PID ${pid} exited before writing readiness file ${filePath}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for readiness file ${filePath}`);
}

export function checkTokenFiles(dataDir) {
  const producerTokenFile = path.join(dataDir, "producer.token");
  const adminTokenFile = path.join(dataDir, "admin.token");

  assert.ok(fs.existsSync(producerTokenFile), "producer.token must exist");
  assert.ok(fs.existsSync(adminTokenFile), "admin.token must exist");

  let producerMode = null;
  let adminMode = null;
  if (process.platform !== "win32") {
    producerMode = (fs.statSync(producerTokenFile).mode & 0o777).toString(8).padStart(4, "0");
    adminMode = (fs.statSync(adminTokenFile).mode & 0o777).toString(8).padStart(4, "0");
    assert.equal(producerMode, "0600", `producer.token mode must be 0600 (got ${producerMode})`);
    assert.equal(adminMode, "0600", `admin.token mode must be 0600 (got ${adminMode})`);
  }

  const producerToken = fs.readFileSync(producerTokenFile, "utf8").trim();
  const adminToken = fs.readFileSync(adminTokenFile, "utf8").trim();
  assert.match(producerToken, /^[0-9a-f]{64}$/, "producer.token must contain 64 lowercase hex characters");
  assert.match(adminToken, /^[0-9a-f]{64}$/, "admin.token must contain 64 lowercase hex characters");
  assert.notEqual(producerToken, adminToken, "producer and admin tokens must differ");

  return {
    producerTokenFile,
    adminTokenFile,
    producerToken,
    adminToken,
    summary: {
      producer_token_mode: producerMode,
      admin_token_mode: adminMode,
      producer_token_length: producerToken.length,
      admin_token_length: adminToken.length,
      tokens_distinct: producerToken !== adminToken,
    },
  };
}

export async function startCollectorDetached({
  binPath,
  dataDir,
  readyFile,
  stdoutLogPath,
  stderrLogPath,
  extraArgs = [],
  onSpawned = null,
}) {
  fs.mkdirSync(path.dirname(readyFile), { recursive: true });
  fs.mkdirSync(path.dirname(stdoutLogPath), { recursive: true });
  fs.mkdirSync(path.dirname(stderrLogPath), { recursive: true });

  const outFd = fs.openSync(stdoutLogPath, "w", 0o600);
  const errFd = fs.openSync(stderrLogPath, "w", 0o600);

  const args = [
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
    ...extraArgs,
  ];

  let child;
  try {
    child = spawn(binPath, args, {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ["ignore", outFd, errFd],
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }

  const pid = child.pid;
  assert.ok(Number.isInteger(pid) && pid > 1, "Failed to spawn bdev-devtools serve process");
  child.unref();

  if (typeof onSpawned === "function") {
    onSpawned(pid);
  }

  let readyText;
  try {
    readyText = await waitForReadyFile(readyFile, pid, 15_000);

    const ready = JSON.parse(readyText);
    assert.equal(ready.ready, true, "Readiness payload must set ready=true");
    assert.match(ready.listen_addr, /^127\.0\.0\.1:\d+$/, "listen_addr must be loopback IPv4 with port");
    const port = Number(ready.listen_addr.split(":")[1]);
    assert.ok(port > 0 && port <= 65535, "Bound ephemeral port must be valid");

    // Wait briefly for the single stdout readiness JSON line to flush.
    const deadline = Date.now() + 3_000;
    let stdoutText = "";
    while (Date.now() < deadline) {
      stdoutText = fs.readFileSync(stdoutLogPath, "utf8");
      if (stdoutText.includes("\n")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    const stdoutLines = stdoutText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    assert.equal(
      stdoutLines.length,
      1,
      `Expected exactly one stdout readiness JSON line, got ${stdoutLines.length}`,
    );
    assert.deepEqual(JSON.parse(stdoutLines[0]), ready, "stdout readiness JSON must match --ready-file");

    const tokens = checkTokenFiles(dataDir);
    const stderrText = fs.existsSync(stderrLogPath) ? fs.readFileSync(stderrLogPath, "utf8") : "";
    assert.ok(!stdoutText.includes(tokens.producerToken), "Collector stdout leaked producer token");
    assert.ok(!stdoutText.includes(tokens.adminToken), "Collector stdout leaked admin token");
    assert.ok(!stderrText.includes(tokens.producerToken), "Collector stderr leaked producer token");
    assert.ok(!stderrText.includes(tokens.adminToken), "Collector stderr leaked admin token");
    assert.ok(!readyText.includes(tokens.producerToken), "Ready file leaked producer token");
    assert.ok(!readyText.includes(tokens.adminToken), "Ready file leaked admin token");

    const baseUrl = `http://127.0.0.1:${port}`;
    const doctorRes = await runCliJson(binPath, [
      "doctor",
      "--url",
      baseUrl,
      "--token-file",
      tokens.adminTokenFile,
      "--json",
    ]);
    const doctorJson = doctorRes.json;
    assert.equal(doctorJson.ok, true, "doctor --json must return ok=true");
    assert.equal(doctorJson.healthz_ok, true, "doctor --json must return healthz_ok=true");
    assert.equal(doctorJson.admin_auth_ok, true, "doctor --json must return admin_auth_ok=true");
    assert.equal(doctorJson.store_ready, true, "doctor --json must return store_ready=true");
    assert.equal(doctorJson.service, EXPECTED_SERVICE);
    assert.equal(doctorJson.schema_version, EXPECTED_SCHEMA_VERSION);
    assert.equal(doctorJson.version, ready.version);

    return {
      pid,
      port,
      baseUrl,
      ready,
      doctor: doctorJson,
      tokenCheck: tokens.summary,
      producerTokenFile: tokens.producerTokenFile,
      adminTokenFile: tokens.adminTokenFile,
      zeroTokenLeaks: true,
    };
  } catch (err) {
    const outText = fs.existsSync(stdoutLogPath)
      ? redactCollectorLogText(fs.readFileSync(stdoutLogPath, "utf8"), dataDir)
      : "";
    const errText = fs.existsSync(stderrLogPath)
      ? redactCollectorLogText(fs.readFileSync(stderrLogPath, "utf8"), dataDir)
      : "";
    await forceStopPidIfCollector(pid, binPath, dataDir).catch(() => {});
    throw new Error(`${err.message}\nstdout: ${outText}\nstderr: ${errText}`);
  }
}

export async function forceStopPidIfCollector(pid, expectedBinary = null, expectedDataDir = null) {
  if (!isPidAlive(pid)) {
    return { stopped: true, method: "already_exited" };
  }
  const cmd = await readPidCommand(pid);
  if (!looksLikeCollectorCommand(cmd, expectedBinary, expectedDataDir)) {
    throw new Error(
      `Refusing to signal PID ${pid}: command line (${cmd ?? "unavailable"}) does not match collector serve instance`,
    );
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    if (err && err.code === "ESRCH") {
      return { stopped: true, method: "already_exited" };
    }
    throw err;
  }
  if (await waitForPidExit(pid, 3_000)) {
    return { stopped: true, method: "sigterm" };
  }
  const cmdBeforeKill = await readPidCommand(pid);
  if (!looksLikeCollectorCommand(cmdBeforeKill, expectedBinary, expectedDataDir)) {
    return { stopped: true, method: "already_exited" };
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (err) {
    if (err && err.code === "ESRCH") {
      return { stopped: true, method: "sigterm" };
    }
    throw err;
  }
  const exited = await waitForPidExit(pid, 2_000);
  assert.equal(exited, true, `Collector PID ${pid} survived SIGKILL`);
  return { stopped: true, method: "sigkill" };
}

export async function stopCollectorGracefully({ binPath, dataDir = null, url, adminTokenFile, pid }) {
  if (!isPidAlive(pid)) {
    return { stopped: true, method: "already_exited", shutdown_json: null };
  }

  let shutdownJson = null;
  if (binPath && fs.existsSync(binPath) && url && adminTokenFile && fs.existsSync(adminTokenFile)) {
    const res = await runCli(
      binPath,
      ["shutdown", "--url", url, "--token-file", adminTokenFile, "--json"],
      { expectExitCode: null, timeoutMs: 10_000 },
    );
    if (res.code === 0) {
      try {
        shutdownJson = JSON.parse(res.stdout.trim());
      } catch {
        shutdownJson = null;
      }
      if (await waitForPidExit(pid, 5_000)) {
        return { stopped: true, method: "graceful_shutdown", shutdown_json: shutdownJson };
      }
    }
  }

  const fallback = await forceStopPidIfCollector(pid, binPath, dataDir);
  return { ...fallback, shutdown_json: shutdownJson };
}

export function collectFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  out.sort();
  return out;
}

export function scanDataDirForBytes(dataDir, needleStr) {
  const needle = Buffer.from(needleStr, "utf8");
  const matches = [];
  for (const file of collectFilesRecursive(dataDir)) {
    const base = path.basename(file);
    if (base === "producer.token" || base === "admin.token") {
      continue;
    }
    const raw = fs.readFileSync(file);
    if (raw.includes(needle)) {
      matches.push(path.relative(dataDir, file));
    }
  }
  return matches;
}

export function sanitizeReadyForArtifact(ready) {
  return {
    ready: ready.ready,
    listen_addr: ready.listen_addr,
    db_file: path.basename(ready.db_path),
    db_generation: ready.db_generation,
    version: ready.version,
  };
}
