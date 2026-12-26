#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  EXPECTED_SCHEMA_VERSION,
  EXPECTED_SERVICE,
  assertSeparateDirectories,
  checkTokenFiles,
  httpRequest,
  isPidAlive,
  looksLikeCollectorCommand,
  parseCliFlags,
  readPidCommand,
  readState,
  requireStringFlag,
  runCliJson,
  writeJsonArtifact,
} from "./lib.mjs";

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(
      "Usage: doctor.mjs --state <scratch-dir>/instance.json [--evidence-dir <dir>]",
    );
    return;
  }

  const statePath = path.resolve(requireStringFlag(flags, "state"));
  const state = readState(statePath);

  let evidenceDir = null;
  if (typeof flags["evidence-dir"] === "string" && flags["evidence-dir"].trim().length > 0) {
    evidenceDir = path.resolve(flags["evidence-dir"].trim());
    assertSeparateDirectories(state.scratch_dir, evidenceDir);
  }

  const alive = isPidAlive(state.pid);
  assert.equal(alive, true, `Recorded collector PID ${state.pid} is not running`);

  const pidCmd = await readPidCommand(state.pid);
  assert.ok(
    looksLikeCollectorCommand(pidCmd, state.binary, state.data_dir),
    `PID ${state.pid} command (${pidCmd ?? "unavailable"}) does not match recorded collector serve instance`,
  );

  const tokens = checkTokenFiles(state.data_dir);

  const healthzResp = await httpRequest(`${state.url}/healthz`);
  assert.equal(healthzResp.status, 200, `GET /healthz returned HTTP ${healthzResp.status}`);
  const healthzJson = JSON.parse(healthzResp.body);
  assert.deepEqual(healthzJson, {
    ok: true,
    service: EXPECTED_SERVICE,
    schema_version: EXPECTED_SCHEMA_VERSION,
  });

  const doctorRes = await runCliJson(state.binary, [
    "doctor",
    "--url",
    state.url,
    "--token-file",
    state.admin_token_file,
    "--json",
  ]);
  const doctorJson = doctorRes.json;
  assert.equal(doctorJson.ok, true);
  assert.equal(doctorJson.healthz_ok, true);
  assert.equal(doctorJson.admin_auth_ok, true);
  assert.equal(doctorJson.store_ready, true);
  assert.equal(doctorJson.service, EXPECTED_SERVICE);
  assert.equal(doctorJson.schema_version, EXPECTED_SCHEMA_VERSION);
  assert.equal(doctorJson.version, state.version);
  assert.equal(doctorJson.redaction_mode, "default_deny");

  const stdoutText = fs.existsSync(state.stdout_log) ? fs.readFileSync(state.stdout_log, "utf8") : "";
  const stderrText = fs.existsSync(state.stderr_log) ? fs.readFileSync(state.stderr_log, "utf8") : "";
  assert.ok(!stdoutText.includes(tokens.producerToken), "Collector stdout leaked producer token");
  assert.ok(!stdoutText.includes(tokens.adminToken), "Collector stdout leaked admin token");
  assert.ok(!stderrText.includes(tokens.producerToken), "Collector stderr leaked producer token");
  assert.ok(!stderrText.includes(tokens.adminToken), "Collector stderr leaked admin token");

  const report = {
    ok: true,
    step: "doctor",
    recorded_at: new Date().toISOString(),
    pid: state.pid,
    pid_alive: true,
    pid_matches_collector: true,
    url: state.url,
    healthz: healthzJson,
    doctor: doctorJson,
    token_check: tokens.summary,
    zero_token_leaks: true,
  };

  let evidenceFile = null;
  if (evidenceDir) {
    evidenceFile = path.join(evidenceDir, "doctor.json");
    writeJsonArtifact(evidenceFile, report);
  }

  console.log(
    JSON.stringify({
      ok: true,
      pid: state.pid,
      url: state.url,
      version: doctorJson.version,
      schema_version: doctorJson.schema_version,
      db_generation: doctorJson.db_generation,
      retained_records: doctorJson.retained_records,
      redaction_mode: doctorJson.redaction_mode,
      evidence_file: evidenceFile,
    }),
  );
}

main().catch((err) => {
  console.error(`verify-blood-devtools doctor failed: ${err.message}`);
  process.exit(1);
});
