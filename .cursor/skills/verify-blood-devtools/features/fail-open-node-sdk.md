# Fail-open Node SDK

Fail-open Node SDK lets a user control telemetry capture with `BDEV_MODE=off`, `BDEV_MODE=null_sink`, or `BDEV_MODE=full` without ever breaking or stalling the instrumented application when telemetry is disabled, misconfigured, or unable to reach the collector.

## Sub-features

- `sdk-mode-off` keeps `wrapHttpHandler` untouched (returning the exact original handler function), allocates zero extra active handles, and sends zero records to the collector.
- `sdk-mode-invalid-fallback` falls back to `off` with warning `invalid_bdev_mode_fallback_off` without throwing when `BDEV_MODE` is unrecognized.
- `sdk-mode-null-sink` runs context extraction, redaction, sequencing, JSON serialization, and gzip compression while discarding batches locally with zero network requests.
- `sdk-mode-full-collector-down` delivers events normally while `bdev-devtools serve` is running, then keeps the instrumented HTTP app returning `200 OK` within `1500ms` when the collector shuts down.

## How to get to it (user POV)

- Configure `BDEV_MODE=off`, `BDEV_MODE=null_sink`, or `BDEV_MODE=full` (along with `BDEV_COLLECTOR_URL` and `BDEV_PRODUCER_TOKEN`) in the Node process environment.
- Import `createDevToolsClient`, `wrapHttpHandler`, and `resolveConfig` from `sdk/node/src/index.mjs`.
- Inspect `client.stats()`, send HTTP requests to the wrapped server, and check collector `bdev-devtools status --json` and `bdev-devtools run <run_id> --json`.

## Driving it with verify-blood-devtools

Preconditions:

- Collector is healthy and verified with `.cursor/skills/verify-blood-devtools/scripts/doctor.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR"`.
- Node `22` is available on `PATH`.

- **Run mapped feature recipe.** Drive `BDEV_MODE=off`, invalid mode fallback, `BDEV_MODE=null_sink`, and `BDEV_MODE=full` across collector up and collector down states. Run `.cursor/skills/verify-blood-devtools/scripts/drive.mjs --state "$SCRATCH_DIR/instance.json" --evidence-dir "$EVIDENCE_DIR" --feature fail-open-node-sdk`. Exit code `0` and stdout JSON report `"ok": true`.
- **Verify `BDEV_MODE=off` and invalid mode fallback.** Spawn Node subprocesses with `BDEV_MODE=off` and `BDEV_MODE=invalid_mode_test` pointing at the live collector URL and `producer.token`. Both resolve to `mode: "off"`, return the original handler function reference from `wrapHttpHandler`, leave active handle count unchanged (`handles_delta: 0`), record `batchesSent: 0`, and never expose `producer.token` in `client.stats()`. The invalid mode also reports `warnings` containing `"invalid_bdev_mode_fallback_off"`.
- **Verify `BDEV_MODE=null_sink`.** Spawn a Node subprocess with `BDEV_MODE=null_sink`, record an HTTP request and DB query with secret values, and flush. `client.stats()` reports `offered: 2`, `batchesDiscardedNullSink: 1`, `eventsDiscardedNullSink: 2`, `batchesSent: 0`, `serializedBytes > 0`, and `compressedBytes > 0`. Query `bdev-devtools status --json` on the collector and confirm `retained_records` did not increase across `off`, invalid, and `null_sink` runs.
- **Verify `BDEV_MODE=full` before and after collector shutdown.** Start a local instrumented HTTP server with `BDEV_MODE=full`, send `GET /api/items` with `x-bdev-run-id: run_verify_failopen_up`, flush, and confirm `bdev-devtools run run_verify_failopen_up --json` reports at least 4 attributed events. Stop the collector via `bdev-devtools shutdown`, confirm its PID exited, and send `GET /api/items` with `x-bdev-run-id: run_verify_failopen_down` while the collector is down. The instrumented app returns HTTP `200` with `{"ok":true,...}` in under `1500ms`.
- **Verify recovery after fail-open probe.** `drive.mjs` restarts `bdev-devtools serve` on the same `--data-dir`, updates `$SCRATCH_DIR/instance.json` with the new PID and port, and passes `bdev-devtools doctor --json` so subsequent commands or `cleanup.mjs` operate on a tracked healthy instance.
- **Inspect proof artifact.** Open `$EVIDENCE_DIR/fail-open-node-sdk/sdk-modes-and-fail-open.json`. It records mode stats, unchanged `retained_records` for non-network modes, the `200 OK` collector-down response and elapsed milliseconds, and the restarted collector readiness state.

## Gotchas

- `BDEV_MODE` defaults to `off` when unset. Always pass `BDEV_MODE=full` explicitly when expecting network delivery.
- `collectorUrl` defaults to loopback-only validation; non-loopback collector URLs throw during client construction unless `allowRemoteCollector: true` is set.
- Stopping the collector during the fail-open check changes the collector PID and ephemeral port once restarted. Always read the current URL and PID from `$SCRATCH_DIR/instance.json` after running this feature.
- Do not skip verifying that the `BDEV_MODE=full` request actually landed in the collector before shutting it down; otherwise a misconfigured URL could falsely look like fail-open behavior.
