#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../..");

const validatorPkgPath = path.join(repoRoot, "contracts/validator/package.json");
const requireFromValidator = createRequire(validatorPkgPath);
const Ajv2020 = requireFromValidator("ajv/dist/2020");

const schemaPath = path.join(repoRoot, "contracts/run-trace-linkage.schema.json");
const structuralValidDir = path.join(repoRoot, "contracts/fixtures/structural/valid");
const structuralInvalidDir = path.join(repoRoot, "contracts/fixtures/structural/invalid");
const semanticInvalidDir = path.join(repoRoot, "contracts/fixtures/semantic/invalid");
const semanticManifestPath = path.join(semanticInvalidDir, "manifest.json");

function listSortedJsonFiles(dirPath) {
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function formatErrors(errors) {
  if (!errors || errors.length === 0) {
    return "no schema errors reported";
  }
  return errors
    .map((err) => `${err.instancePath || "/"} ${err.keyword}: ${err.message}`)
    .join("; ");
}

function main() {
  const schema = readJson(schemaPath);
  const ajv = new Ajv2020({
    strict: true,
    allErrors: true,
  });

  const validateEnvelope = ajv.compile(schema);
  // Also compile auxiliary $defs entries to verify full strict Draft 2020-12 schema integrity.
  ajv.compile({
    $schema: schema.$schema,
    $ref: `${schema.$id}#/$defs/IngestBatch`,
  });
  ajv.compile({
    $schema: schema.$schema,
    $ref: `${schema.$id}#/$defs/StoredEvent`,
  });

  const failures = [];

  const validFiles = listSortedJsonFiles(structuralValidDir);
  if (validFiles.length === 0) {
    failures.push("structural/valid: directory contains no JSON fixtures");
  }
  for (const name of validFiles) {
    const data = readJson(path.join(structuralValidDir, name));
    const ok = validateEnvelope(data);
    if (!ok) {
      failures.push(
        `structural/valid/${name}: expected PASS, got FAIL (${formatErrors(validateEnvelope.errors)})`,
      );
    }
  }

  const invalidFiles = listSortedJsonFiles(structuralInvalidDir);
  if (invalidFiles.length === 0) {
    failures.push("structural/invalid: directory contains no JSON fixtures");
  }
  for (const name of invalidFiles) {
    const data = readJson(path.join(structuralInvalidDir, name));
    const ok = validateEnvelope(data);
    if (ok) {
      failures.push(`structural/invalid/${name}: expected FAIL, got PASS`);
    }
  }

  const manifest = readJson(semanticManifestPath);
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    failures.push("semantic/invalid/manifest.json: missing non-empty cases array");
  }
  const semanticFiles = listSortedJsonFiles(semanticInvalidDir).filter(
    (name) => name !== "manifest.json",
  );
  const manifestFiles = (manifest.cases || []).map((c) => c.file).sort();

  const semanticSet = new Set(semanticFiles);
  const manifestSet = new Set(manifestFiles);
  for (const name of semanticFiles) {
    if (!manifestSet.has(name)) {
      failures.push(`semantic/invalid/${name}: missing from manifest.json`);
    }
  }
  for (const name of manifestFiles) {
    if (!semanticSet.has(name)) {
      failures.push(`semantic/invalid/manifest.json: listed fixture ${name} does not exist`);
    }
  }

  for (const name of semanticFiles) {
    const data = readJson(path.join(semanticInvalidDir, name));
    const ok = validateEnvelope(data);
    if (!ok) {
      failures.push(
        `semantic/invalid/${name}: expected JSON Schema PASS (semantic-only failure), got FAIL (${formatErrors(validateEnvelope.errors)})`,
      );
    }
  }

  if (failures.length > 0) {
    for (const msg of failures) {
      console.error(`contract-validator: FAIL: ${msg}`);
    }
    process.exit(1);
  }

  console.log(
    `contract-validator: ok (schema=draft-2020-12 contract_id=${schema.$defs.IngestEventEnvelope.properties.contract_id.const} structural_valid=${validFiles.length} structural_invalid=${invalidFiles.length} semantic_invalid_schema_pass=${semanticFiles.length})`,
  );
}

main();
