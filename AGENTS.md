# Agent and contributor guide

## Build and checks

This repository is a Blood `0.0.23` workspace.

- Inner loop: `blood test`
- Finish gate before opening or updating a PR: `blood check && blood test && blood lint`

## Workflow and PR rules

- Keep `main` clean; land all feature, CI, and verification changes in small, independently reviewed pull requests.
- Never commit secrets, credentials, `.env` files, private paths, or local database dumps.
- Exclude cookies, auth headers, request/response bodies, raw SQL parameters, and Redis values by default unless synthetic test data opt-in is explicitly configured.
- Never infer trace, request, or fork attribution from timestamps or port numbers; mark unattributed concurrent activity explicitly as observed during the run.

## Verification skills

Once the project-local end-to-end (`verify-blood-devtools`) and formal verification skills exist under `.cursor/skills/`:

- Run the project's `verify-blood-devtools` skill on every PR that changes user-visible behavior, and update its feature map in the same PR when adding, changing, or removing a feature.
- Run the project's formal verification skill on every PR that touches formally verified modules, and advance its sync commit only after re-verifying against the new code.
- Never weaken a test, invariant, or feature check to make a check pass.
