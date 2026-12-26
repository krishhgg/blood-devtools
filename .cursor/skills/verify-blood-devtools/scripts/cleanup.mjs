#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  assertSeparateDirectories,
  collectFilesRecursive,
  forceStopPidIfCollector,
  isPidAlive,
  parseCliFlags,
  readState,
  requireStringFlag,
  stopCollectorGracefully,
} from "./lib.mjs";

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(
      "Usage: cleanup.mjs --state <scratch-dir>/instance.json [--evidence-dir <dir>]",
    );
    return;
  }

  const statePath = path.resolve(requireStringFlag(flags, "state"));
  const state = readState(statePath);
  const scratchDir = path.resolve(state.scratch_dir);

  let evidenceDir = null;
  if (typeof flags["evidence-dir"] === "string" && flags["evidence-dir"].trim().length > 0) {
    evidenceDir = path.resolve(flags["evidence-dir"].trim());
    assertSeparateDirectories(scratchDir, evidenceDir);
  }

  const primaryStop = await stopCollectorGracefully({
    binPath: state.binary,
    dataDir: state.data_dir,
    url: state.url,
    adminTokenFile: state.admin_token_file,
    pid: state.pid,
  });

  const pidHistory = Array.isArray(state.pid_history) ? state.pid_history : [state.pid];
  const historyChecks = [];
  for (const pid of pidHistory) {
    if (isPidAlive(pid)) {
      const extraStop = await forceStopPidIfCollector(pid, state.binary, state.data_dir);
      historyChecks.push({ pid, alive_after: isPidAlive(pid), action: extraStop.method });
    } else {
      historyChecks.push({ pid, alive_after: false, action: "already_exited" });
    }
    assert.equal(isPidAlive(pid), false, `Recorded PID ${pid} is still running after cleanup`);
  }

  if (fs.existsSync(scratchDir)) {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(scratchDir), false, `Scratch directory still exists: ${scratchDir}`);

  let survivingEvidence = null;
  if (evidenceDir) {
    assert.equal(
      fs.existsSync(evidenceDir),
      true,
      `Evidence directory was removed during cleanup: ${evidenceDir}`,
    );
    survivingEvidence = collectFilesRecursive(evidenceDir).map((fullPath) => ({
      file: path.relative(evidenceDir, fullPath),
      bytes: fs.statSync(fullPath).size,
    }));
  }

  console.log(
    JSON.stringify({
      ok: true,
      primary_pid: state.pid,
      primary_stop_method: primaryStop.method,
      pid_checks: historyChecks,
      scratch_removed: true,
      evidence_preserved: evidenceDir !== null ? true : null,
      surviving_evidence_count: survivingEvidence ? survivingEvidence.length : null,
      surviving_evidence: survivingEvidence,
    }),
  );
}

main().catch((err) => {
  console.error(`verify-blood-devtools cleanup failed: ${err.message}`);
  process.exit(1);
});
