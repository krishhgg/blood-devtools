# Redaction, export, and deletion

Redaction, export, and deletion lets a user verify that secrets, credentials, SQL literals, Redis values, and AI prompts are stripped before persistence and export, that telemetry cannot self-authorize synthetic opt-in, and that scoped deletion removes target runs and scrubs their bytes from SQLite and WAL files on disk.

## Sub-features

- `default-deny-redaction` strips `Authorization` and `Cookie` headers, URL query secrets, SQL parameters, PostgreSQL embedded-quote diagnostics, free-text relative URL tokens, Redis keys and values, and AI prompts and outputs before SQLite persistence and before export.
- `untrusted-project-optin-denied` ignores self-declared `project_id` and `synthetic_payload_allowed: true` in telemetry batches when the collector was not explicitly configured for that project, forcing `body_omitted: true`, `synthetic_payload_allowed: false`, `params_omitted: true`, and `value_omitted: true`.
- `sanitized-export` emits `X-Bdev-Export-Truncated`, `X-Bdev-Export-Count`, and `X-Bdev-Next-Cursor` headers on `POST /v1/admin/export` and writes complete `PreExport`-sanitized JSON bundle (`--format json`) and JSONL (`--format jsonl`) files via `bdev-devtools export`.
- `physical-deletion-disk-scrub` deletes a targeted run via `bdev-devtools delete --run-id <id>`, increments `db_generation`, preserves unrelated and same-producer sibling runs, leaves zero target canary bytes in SQLite or WAL files on disk, and refuses byte-identical batch retransmission both live and after collector restart.

## How to get to it (user POV)

- Send requests with secret canaries through `sdk/node` or `POST /v1/bdev/events` using `producer.token`.
- Run `bdev-devtools export --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --format json --out <file> --json` or `--format jsonl`.
- Run `bdev-devtools delete (--run-id ID | --project-id ID | --fork-id ID | --all) --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json`.
- Query `GET /v1/admin/events` and inspect raw files in `--data-dir` (`bdev.sqlite`, `bdev.sqlite-wal`, `bdev.sqlite-shm`).

## Driving it with verify-blood-devtools

Preconditions:

- Collector is running in default-deny mode (`redaction_mode: "default_deny"`) and verified with `.cursor/skills/verify-blood-devtools/scripts/doctor.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"`.
- `$SCRATCH_DIR/data` is readable for raw SQLite and WAL byte scans.

- **Run mapped feature recipe.** Drive SDK redaction, self-declared opt-in rejection, JSON and JSONL export, raw disk canary scans, and physical deletion. Run `.cursor/skills/verify-blood-devtools/scripts/drive.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR" --feature redaction-export-and-deletion`. Exit code `0` and stdout JSON report `"ok": true`.
- **Verify self-declared opt-in and error redaction negative controls.** Post a native batch for `run_verify_self_declared` with `project_id: "proj_self_declared_optin"`, `body_omitted: false`, `synthetic_payload_allowed: true`, `params_omitted: false`, `value_omitted: false`, query/SQL/Redis secret canaries, and an `error.exception` carrying a PostgreSQL embedded-quote diagnostic (`invalid input syntax for type integer: "a"synthetic-private-row-canary"`) and free-text relative URL (`request failed for /account/reset/qmwzptlskavhxrneubjfcio`), then query `GET /v1/admin/events?run_id=run_verify_self_declared`. Stored records enforce `body_omitted: true`, `synthetic_payload_allowed: false`, `params_omitted: true`, and `value_omitted: true`.
- **Verify sanitized exports and export response headers.** Call `POST /v1/admin/export` with `{"format":"jsonl","max_records":2}` (asserting `X-Bdev-Export-Truncated: true`, `X-Bdev-Export-Count: 2`, and `X-Bdev-Next-Cursor`), call uncapped `POST /v1/admin/export` with `{"format":"jsonl"}` (asserting `X-Bdev-Export-Truncated: false` and `X-Bdev-Export-Count >= 4`), and run `bdev-devtools export --format json --out "$EVIDENCE_DIR/redaction-export-and-deletion/export-bundle.json" --json` and `--format jsonl --out "$EVIDENCE_DIR/redaction-export-and-deletion/export.jsonl" --json`. Both CLI commands exit `0` with `"ok": true`, and the JSONL export reports `"truncated": false` with every line parsing as valid JSON matching `exported_records`.
- **Verify zero secret leaks on API, exports, and disk.** Scan `GET /v1/admin/events?limit=1000`, both export files, and every file in `$SCRATCH_DIR/data` (excluding `producer.token` and `admin.token`) for all SDK, native, PG embedded-quote, free-text relative URL, and OTLP secret canaries. Every scan reports zero matches.
- **Verify physical deletion pre-condition, disk scrub, and live plus post-restart retransmission refusal.** Ingest a 4-event batch with native producer sequences 0 through 3 for `run_verify_delete_target` (carrying route `/api/verify-delete-canary-8a4c6e2f910b`) plus a 2-event sibling batch for `run_verify_delete_sibling` from the same producer, confirm the canary bytes exist on disk before deletion, then run `bdev-devtools delete --run-id run_verify_delete_target --url "$URL" --token-file "$ADMIN_TOKEN_FILE" --json`. Delete reports `ok: true`, `deleted_records: 4`, and a strictly higher `db_generation`; `runs --json` drops `run_verify_delete_target` while keeping `run_verify_self_declared` and `run_verify_delete_sibling`; `run run_verify_delete_target --json` returns `0` attributed events; and raw disk scan finds zero surviving bytes of the deleted canary. Retransmit the byte-identical deleted batch live (`POST /v1/bdev/events`), then gracefully shut down and restart the collector on the same `--data-dir` and retransmit the byte-identical batch again. Both retransmissions return HTTP `200` with `accepted: 0` and `rejected: 4`, `GET /v1/admin/events?run_id=run_verify_delete_target` stays at `0` events, zero deleted canary bytes reappear on disk, and `run_verify_delete_sibling` retains its `2` events.
- **Check the history limit separately.** The live retry includes sequence zero and keeps sibling sequences 4 and 5. This small run does not force producer history compaction. Run the [sequence-zero checks](../../verify-formal-blood-devtools/SKILL.md#focused-sequence-zero-checks) for deletion, eviction, repeated compaction and reopen. A positive watermark alone cannot prove that zero was previously seen.
- **Inspect proof artifacts.** Open `$EVIDENCE_DIR/redaction-export-and-deletion/self-declared-optin-check.json`, `export-bundle.json`, `export.jsonl`, `disk-canary-scan.json`, and `delete-proof.json`. All five files exist and confirm zero secret leaks, zero post-deletion canary bytes, and live plus post-restart deleted-run retransmission refusal (`accepted: 0`, `rejected: 4`).

## Gotchas

- Always verify the delete canary IS present on disk before calling `bdev-devtools delete`. A post-delete scan that returns zero matches proves nothing unless the pre-delete scan found the bytes.
- The post-restart retransmission refusal check restarts the collector on the same `--data-dir`, binding a new PID and ephemeral port. `drive.mjs` updates `$SCRATCH_DIR/instance.json` immediately on spawn so subsequent commands and `cleanup.mjs` always track the live instance.
- Exclude `producer.token` and `admin.token` when scanning `--data-dir` for secret canaries, and never scan for or log the bearer tokens themselves.
- `bdev-devtools delete` requires a live collector (`--url` and `--token-file`); it does not support `--data-dir` offline mode.
- Always write `--out` export files into `--evidence-dir`, never into `--scratch-dir`, so cleanup preserves them.
