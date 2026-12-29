# Agent and contributor guide

## Build and checks

This repository is a Blood `0.0.23` workspace.

- Inner loop: `blood test`
- Finish gate before opening or updating a PR: `blood check && blood test && blood lint`

## Workflow and PR rules

- Keep `main` clean; land all feature, CI, and verification changes in small, independently reviewed pull requests.
- Never commit secrets, credentials, `.env` files, private paths, or local database dumps.
- Exclude credentials (cookies, `Authorization`/`Proxy-Authorization` headers, API keys, tokens, passwords), request/response bodies, raw SQL parameters, Redis values, AI prompts and outputs, and other private values by default.
- Synthetic test data opt-in may enable approved synthetic payloads on explicitly marked local test targets, but it never authorizes capturing real credentials; credentials must remain excluded and be replaced with synthetic test sessions for replay.
- Never infer trace, request, or fork attribution from timestamps or port numbers; mark unattributed concurrent activity explicitly as observed during the run.

## Verification skills

- Run `.cursor/skills/verify-formal-blood-devtools/SKILL.md` (`BLOOD_NO_VERDICT_CACHE=1 blood test --db "$(mktemp -d)/formal.db" pkg/formal/`) on every PR that touches formally verified modules (`pkg/linkage/`, `pkg/contract/contract.blood`, `pkg/store_api/retention.blood`, `pkg/store_api/telemetry.blood`, `pkg/store_api/types.blood`, `pkg/store/engine.blood`, `pkg/store/retention_sync.blood`, `pkg/store/delete_export.blood`, `pkg/store/query.blood`, `pkg/store/codec.blood`, `pkg/store/errors.blood`, `pkg/store/schema.blood`, or `pkg/formal/`), and advance its sync commit only after re-verifying against the new code.
- Run `.cursor/skills/verify-blood-devtools/SKILL.md` (end-to-end verification across the `bdev-devtools` CLI, loopback HTTP collector, SQLite/WAL storage, and `sdk/node` using `.cursor/skills/verify-blood-devtools/scripts/{launch,doctor,drive,cleanup}.mjs`) on every PR that changes user-visible behavior in `apps/bdev/`, `sdk/node/`, `pkg/otlp/`, `pkg/store/`, `pkg/store_api/`, `pkg/redact/`, `pkg/linkage/`, or `pkg/contract/`, and update `.cursor/skills/verify-blood-devtools/features/` in the same PR when adding, changing, or removing a feature.
- Never weaken a test, invariant, or feature check to make a check pass.
