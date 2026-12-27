import { randomBytes } from "node:crypto";
import pg from "pg";

const EPHEMERAL_DB_PREFIX = "bdev_pg_test_";

/**
 * Resolves PostgreSQL connection options strictly from standard libpq/pg
 * environment variables without hardcoding any private paths or usernames.
 */
export function resolveBasePgConfig(env = process.env) {
  if (typeof env.DATABASE_URL === "string" && env.DATABASE_URL.trim().length > 0) {
    const parsed = new URL(env.DATABASE_URL.trim());
    return {
      host: parsed.hostname || "127.0.0.1",
      port: parsed.port ? Number(parsed.port) : 5432,
      user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      database: parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.slice(1) : "postgres",
    };
  }

  return {
    host: env.PGHOST || "127.0.0.1",
    port: env.PGPORT ? Number(env.PGPORT) : 5432,
    user: env.PGUSER || undefined,
    password: env.PGPASSWORD || undefined,
    database: env.PGDATABASE || "postgres",
  };
}

/**
 * Creates a strictly isolated ephemeral PostgreSQL 16 database for a test suite
 * and provides a safe teardown handle that drops only that ephemeral database.
 */
export async function createEphemeralTestDatabase(env = process.env) {
  const base = resolveBasePgConfig(env);
  const dbName = `${EPHEMERAL_DB_PREFIX}${randomBytes(6).toString("hex")}`;
  const adminClient = new pg.Client({
    ...base,
    database: "postgres",
  });

  await adminClient.connect();
  try {
    const verRes = await adminClient.query("SHOW server_version_num");
    const verNum = Number(verRes.rows[0]?.server_version_num ?? 0);
    if (verNum < 160000) {
      throw new Error(`Expected PostgreSQL 16+, got server_version_num=${verNum}`);
    }
    await adminClient.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await adminClient.end();
  }

  const dbConfig = {
    ...base,
    database: dbName,
  };

  let dropped = false;
  async function drop() {
    if (dropped) {
      return;
    }
    dropped = true;
    if (!dbName.startsWith(EPHEMERAL_DB_PREFIX)) {
      throw new Error(`Refusing to drop non-ephemeral database: ${dbName}`);
    }
    const dropClient = new pg.Client({
      ...base,
      database: "postgres",
    });
    await dropClient.connect();
    try {
      await dropClient.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } finally {
      await dropClient.end();
    }
  }

  return { dbName, dbConfig, drop };
}
