#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../..");

const validatorPkgPath = path.join(repoRoot, "contracts/validator/package.json");
const requireFromValidator = createRequire(validatorPkgPath);
const Ajv2020 = requireFromValidator("ajv/dist/2020");

const schemaPath = path.join(repoRoot, "contracts/run-trace-linkage.schema.json");
const fixturesRoot = path.join(repoRoot, "contracts/fixtures");
const MAX_SAFE_INT_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const OVER_SAFE_INT_SENTINEL = Number.MAX_SAFE_INTEGER + 1;

function listSortedJsonFiles(dirPath) {
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();
}

export function normalizeExactJsonNumber(source) {
  const m = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(source);
  if (!m) {
    return Number.NaN;
  }
  const negative = Boolean(m[1]);
  const intPart = m[2];
  const fracPart = m[3] || "";
  const expPart = m[4] || "0";

  const digits = intPart + fracPart;
  const firstNz = digits.search(/[1-9]/);
  if (firstNz === -1) {
    return 0;
  }

  let lastNz = digits.length - 1;
  while (lastNz > firstNz && digits[lastNz] === "0") {
    lastNz -= 1;
  }

  const sigDigits = digits.slice(firstNz, lastNz + 1);
  const scale = BigInt(intPart.length - 1 - lastNz) + BigInt(expPart);
  if (scale < 0n) {
    // Preserve fractional status even when IEEE-754 rounds to an integer or underflows to 0.
    return 0.5;
  }

  const totalIntegerDigits = BigInt(sigDigits.length) + scale;
  if (totalIntegerDigits > 16n) {
    return negative ? -OVER_SAFE_INT_SENTINEL : OVER_SAFE_INT_SENTINEL;
  }

  const exactBig = BigInt(sigDigits + "0".repeat(Number(scale)));
  if (exactBig > MAX_SAFE_INT_BIGINT) {
    return negative ? -OVER_SAFE_INT_SENTINEL : OVER_SAFE_INT_SENTINEL;
  }

  const exactNum = Number(exactBig);
  return negative ? -exactNum : exactNum;
}

export function parseExactJson(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === "number") {
      if (!context || typeof context.source !== "string") {
        throw new Error("Node.js JSON.parse source context is required for exact numeric validation");
      }
      return normalizeExactJsonNumber(context.source);
    }
    return value;
  });
}

function readJson(filePath) {
  return parseExactJson(fs.readFileSync(filePath, "utf8"));
}

function formatErrors(errors) {
  if (!errors || errors.length === 0) {
    return "no schema errors reported";
  }
  return errors
    .map((err) => `${err.instancePath || "/"} ${err.keyword}: ${err.message}`)
    .join("; ");
}

function checkExpectPass(validator, relDir, failures) {
  const dirPath = path.join(fixturesRoot, relDir);
  const files = listSortedJsonFiles(dirPath);
  if (files.length === 0) {
    failures.push(`${relDir}: directory contains no JSON fixtures`);
    return 0;
  }
  for (const name of files) {
    const data = readJson(path.join(dirPath, name));
    const ok = validator(data);
    if (!ok) {
      failures.push(
        `${relDir}/${name}: expected PASS, got FAIL (${formatErrors(validator.errors)})`,
      );
    }
  }
  return files.length;
}

function checkExpectFail(validator, relDir, failures) {
  const dirPath = path.join(fixturesRoot, relDir);
  const files = listSortedJsonFiles(dirPath);
  if (files.length === 0) {
    failures.push(`${relDir}: directory contains no JSON fixtures`);
    return 0;
  }
  for (const name of files) {
    const data = readJson(path.join(dirPath, name));
    const ok = validator(data);
    if (ok) {
      failures.push(`${relDir}/${name}: expected FAIL, got PASS`);
    }
  }
  return files.length;
}

function checkSemanticInvalidManifest(validator, relDir, failures) {
  const dirPath = path.join(fixturesRoot, relDir);
  const manifestPath = path.join(dirPath, "manifest.json");
  const manifest = readJson(manifestPath);
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    failures.push(`${relDir}/manifest.json: missing non-empty cases array`);
  }
  const files = listSortedJsonFiles(dirPath).filter((name) => name !== "manifest.json");
  const manifestFiles = (manifest.cases || []).map((c) => c.file).sort();

  const fileSet = new Set(files);
  const manifestSet = new Set(manifestFiles);
  for (const name of files) {
    if (!manifestSet.has(name)) {
      failures.push(`${relDir}/${name}: missing from manifest.json`);
    }
  }
  for (const name of manifestFiles) {
    if (!fileSet.has(name)) {
      failures.push(`${relDir}/manifest.json: listed fixture ${name} does not exist`);
    }
  }

  for (const name of files) {
    const data = readJson(path.join(dirPath, name));
    const ok = validator(data);
    if (!ok) {
      failures.push(
        `${relDir}/${name}: expected JSON Schema PASS (semantic-only failure), got FAIL (${formatErrors(validator.errors)})`,
      );
    }
  }
  return files.length;
}

function main() {
  const schema = readJson(schemaPath);
  const ajv = new Ajv2020({
    strict: true,
    allErrors: true,
  });

  const validateEnvelope = ajv.compile(schema);
  const validateBatch = ajv.compile({
    $schema: schema.$schema,
    $ref: `${schema.$id}#/$defs/IngestBatch`,
  });
  const validateStored = ajv.compile({
    $schema: schema.$schema,
    $ref: `${schema.$id}#/$defs/StoredEvent`,
  });

  const failures = [];

  const envValid = checkExpectPass(validateEnvelope, "structural/valid", failures);
  const envInvalid = checkExpectFail(validateEnvelope, "structural/invalid", failures);
  const envSemInvalid = checkSemanticInvalidManifest(validateEnvelope, "semantic/invalid", failures);

  const batchValid = checkExpectPass(validateBatch, "batch/valid", failures);
  const batchInvalid = checkExpectFail(validateBatch, "batch/invalid", failures);
  const batchSemInvalid = checkSemanticInvalidManifest(validateBatch, "batch/semantic_invalid", failures);

  const storedValid = checkExpectPass(validateStored, "stored/valid", failures);
  const storedInvalid = checkExpectFail(validateStored, "stored/invalid", failures);

  if (failures.length > 0) {
    for (const msg of failures) {
      console.error(`contract-validator: FAIL: ${msg}`);
    }
    process.exit(1);
  }

  console.log(
    `contract-validator: ok (schema=draft-2020-12 contract_id=${schema.$defs.IngestEventEnvelope.properties.contract_id.const} envelope_valid=${envValid} envelope_invalid=${envInvalid} envelope_semantic_schema_pass=${envSemInvalid} batch_valid=${batchValid} batch_invalid=${batchInvalid} batch_semantic_schema_pass=${batchSemInvalid} stored_valid=${storedValid} stored_invalid=${storedInvalid})`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
