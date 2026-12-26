#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  REPO_ROOT,
  assertSeparateDirectories,
  execFileAsync,
  parseCliFlags,
  requireStringFlag,
  resolveBloodBinary,
  runCli,
  sanitizeReadyForArtifact,
  startCollectorDetached,
  writeJsonArtifact,
  writeStateAtomic,
} from "./lib.mjs";

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(
      "Usage: launch.mjs --scratch-dir <dir> --evidence-dir <dir> [--binary <path>]",
    );
    return;
  }

  const scratchDir = path.resolve(requireStringFlag(flags, "scratch-dir"));
  const evidenceDir = path.resolve(requireStringFlag(flags, "evidence-dir"));
  assertSeparateDirectories(scratchDir, evidenceDir);

  const dataDir = path.join(scratchDir, "data");
  if (fs.existsSync(dataDir) && fs.readdirSync(dataDir).length > 0) {
    throw new Error(
      `--scratch-dir data directory must start empty for a fresh launch: ${dataDir}`,
    );
  }
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(evidenceDir, { recursive: true });

  let binPath = typeof flags.binary === "string" ? path.resolve(flags.binary) : null;
  let builtByLaunch = false;
  if (!binPath && process.env.BDEV_BINARY && fs.existsSync(process.env.BDEV_BINARY)) {
    binPath = path.resolve(process.env.BDEV_BINARY);
  }
  if (!binPath) {
    const bloodBin = resolveBloodBinary();
    const outBin = path.join(scratchDir, "bin", "bdev-devtools");
    const buildDb = path.join(scratchDir, "blood-build.db");
    fs.mkdirSync(path.dirname(outBin), { recursive: true });
    await execFileAsync(
      bloodBin,
      ["build", "bdev.app.main", "--db", buildDb, "-o", outBin],
      {
        cwd: REPO_ROOT,
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    assert.ok(fs.existsSync(outBin), `Compiled binary missing at ${outBin}`);
    binPath = outBin;
    builtByLaunch = true;
  } else {
    assert.ok(fs.existsSync(binPath), `Provided --binary does not exist: ${binPath}`);
  }

  const versionRes = await runCli(binPath, ["--version"]);
  const versionLine = versionRes.stdout.trim();
  assert.match(versionLine, /^bdev-devtools /, `Unexpected --version output: ${versionLine}`);

  const statePath = path.join(scratchDir, "instance.json");
  const readyFile = path.join(scratchDir, "ready-1.json");
  const stdoutLogPath = path.join(scratchDir, "collector-1.stdout.log");
  const stderrLogPath = path.join(scratchDir, "collector-1.stderr.log");

  const started = await startCollectorDetached({
    binPath,
    dataDir,
    readyFile,
    stdoutLogPath,
    stderrLogPath,
    onSpawned: (pid) => {
      writeStateAtomic(statePath, {
        pid,
        pid_history: [pid],
        scratch_dir: scratchDir,
        data_dir: dataDir,
        binary: binPath,
        built_by_launch: builtByLaunch,
        status: "starting",
      });
    },
  });

  const state = {
    pid: started.pid,
    pid_history: [started.pid],
    url: started.baseUrl,
    host: "127.0.0.1",
    port: started.port,
    binary: binPath,
    built_by_launch: builtByLaunch,
    scratch_dir: scratchDir,
    data_dir: dataDir,
    ready_file: readyFile,
    stdout_log: stdoutLogPath,
    stderr_log: stderrLogPath,
    producer_token_file: started.producerTokenFile,
    admin_token_file: started.adminTokenFile,
    version: started.ready.version,
    schema_version: started.doctor.schema_version,
    db_generation: started.ready.db_generation,
    restart_count: 0,
    started_at: new Date().toISOString(),
    status: "ready",
  };
  writeStateAtomic(statePath, state);

  const launchArtifactPath = path.join(evidenceDir, "launch.json");
  writeJsonArtifact(launchArtifactPath, {
    ok: true,
    step: "launch",
    recorded_at: new Date().toISOString(),
    built_by_launch: builtByLaunch,
    cli_version_output: versionLine,
    pid: started.pid,
    url: started.baseUrl,
    ready: sanitizeReadyForArtifact(started.ready),
    token_check: started.tokenCheck,
    zero_token_leaks: started.zeroTokenLeaks,
    doctor: started.doctor,
  });

  console.log(
    JSON.stringify({
      ok: true,
      state_file: statePath,
      evidence_file: launchArtifactPath,
      pid: started.pid,
      url: started.baseUrl,
      version: started.ready.version,
      schema_version: started.doctor.schema_version,
      redaction_mode: started.doctor.redaction_mode,
    }),
  );
}

main().catch((err) => {
  console.error(`verify-blood-devtools launch failed: ${err.message}`);
  process.exit(1);
});
