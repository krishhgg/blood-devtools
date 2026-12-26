# Blood DevTools

Standalone backend inspector written in [Blood](https://github.com/anomalyco/blood).

Blood DevTools captures what a backend did during a request and shows what changed after a fix. It inspects HTTP traffic and replay, PostgreSQL and SQLite row changes, Redis operations, background jobs, AI model usage and cost, exceptions, and profiling timelines, and compares runs side by side.

## Interfaces

All interfaces share one Blood core with identical filtering, redaction, retention, and replay safety checks:

- **CLI** with human-readable and `--json` output
- **Local web UI** served directly by the Blood binary
- **MCP server** for coding agents

Blood DevTools works on its own against any instrumented app, and exposes a run and trace linkage contract so sibling tools (process runners and state checkpoints) can attach evidence by explicit IDs rather than timestamps or port numbers.

## Prerequisites

- Blood toolchain `0.0.23` (`https://github.com/anomalyco/blood`)

## Quick check

```sh
blood check
blood test
blood lint
```

## License

MIT
