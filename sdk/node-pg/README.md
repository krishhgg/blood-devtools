# `@blood-devtools/node-pg`

Isolated optional PostgreSQL 16 inspector adapter for Blood DevTools (`bdev.run-trace-linkage/1.0.0-rc1`).

This package stays completely separate from `sdk/node/` so the base Node SDK keeps zero external dependencies.

## Features

- Transactional PL/pgSQL audit journal (`_bdev_audit.tx_journal` and `_bdev_audit.tx_truncate_events`) written inside the application's own transaction so PostgreSQL atomically discards rolled-back savepoints, aborted transactions, and deferred constraint failures.
- Transaction-local GUC correlation (`SELECT set_config('bdev.tx_id', ..., true)` and `set_config('bdev.run_id', ..., true)`) with zero session-scoped state leakage across 1-connection pool reuse.
- Pre-journal default-deny column filtering inside PostgreSQL triggers: raw unapproved columns and credential columns (`password`, `token`, `secret`, `api_key`, etc.) never enter `tx_journal`, even when project-scoped synthetic opt-in is enabled.
- Unconditional PostgreSQL `DETAIL` dropping and inline secret scrubbing on query and transaction errors.
- Explicit `COMMIT` command tag verification (treating `COMMIT` returning tag `ROLLBACK` as `durability: "rolled_back"` with zero committed changes).
- Support for nested and repeated same-name savepoints, `DEFERRABLE INITIALLY DEFERRED` failures, ambiguous commits (`durability: "unknown"`), confirmed commits with missing journals (`durability: "committed"`, `completeness: "partial"`), autocommit DML, `ON DELETE CASCADE`, primary-key updates, untracked/unsupported tables, `TRUNCATE` coverage gaps, concurrent external writers (`observed_during_run`), and before/after row invariant checks (`row_unchanged`, `row_changed`).

## Usage

```js
import pg from "pg";
import { createDevToolsClient } from "../node/src/index.mjs";
import { createPostgresInspector, verifyPgRowInvariant } from "./src/index.mjs";

const client = createDevToolsClient({ mode: "full", collectorUrl, producerToken });
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const inspector = createPostgresInspector({ client, pool });

await inspector.install();
await inspector.trackTable({ table: "orders", approvedColumns: ["status"] });

await client.withContext({ run_id: "run_01", project_id: "proj_local" }, async () => {
  await inspector.withTransaction(async (conn) => {
    await conn.query("INSERT INTO orders (id, status) VALUES ($1, $2)", [1, "open"]);
  });
});
```

## Running tests against PostgreSQL 16

```bash
npm ci --ignore-scripts
npm test
```

Tests read standard PostgreSQL connection variables (`DATABASE_URL`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`), defaulting to `127.0.0.1:5432` and database `postgres`, and create an isolated ephemeral database per run that is dropped in teardown.
