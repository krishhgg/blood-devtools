# Blood DevTools

Standalone backend inspector written in [Blood](https://github.com/anomalyco/blood).

> **Status:** Early workspace baseline. Currently only the `bdev.contract` schema-version stub is implemented and checked in on `main`. The run/trace linkage contract, storage engine, collectors, inspectors, replay engine, CLI, local web UI, MCP server, and benchmarks are being delivered in incremental pull requests.

## Planned scope

Blood DevTools is designed to capture what a backend did during a request and show what changed after a fix:

- HTTP inspection and safe request replay
- PostgreSQL and SQLite transactional row-change diffs
- Redis command, cache, and pipeline inspection
- Cross-process background job lineage and retries
- AI model call latency, token usage, and cost accounting
- Exception grouping, correlated logs, and non-overlapping span profiling
- Side-by-side run comparison and compact failure reports for coding agents

All planned interfaces (CLI with `--json` output, local web UI, and MCP server) will share one Blood core enforcing identical filtering, redaction, retention, and replay safety boundaries. Blood DevTools runs standalone against instrumented apps and exposes a run/trace linkage contract so sibling tools can attach evidence by explicit IDs rather than timestamps or port numbers.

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
