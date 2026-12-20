import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { z } from "zod";
import * as schema from "./schema.ts";

const databaseUrlSchema = z.url({ protocol: /^postgres(?:ql)?$/ }).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  // pg query parameters can override the authority/path used to select a target.
  return (
    url.hostname.length > 0 &&
    url.pathname.length > 1 &&
    !["host", "hostaddr", "port", "database", "dbname"].some((key) => url.searchParams.has(key))
  );
});

export function readDatabaseUrl(environment: Record<string, string | undefined>) {
  const parsed = databaseUrlSchema.safeParse(environment.DATABASE_URL);
  if (!parsed.success) {
    throw new Error("Set DATABASE_URL to a valid PostgreSQL connection URL.");
  }
  return parsed.data;
}

/** Synthetic setup requires a deliberate development-only invocation. */
export function readDevelopmentDatabaseUrl(environment: Record<string, string | undefined>) {
  if (environment.NODE_ENV !== "development") {
    throw new Error("Development database setup requires NODE_ENV=development.");
  }
  return readDatabaseUrl(environment);
}

/** Only isolated loopback servers may be used by tests that create/drop databases. */
export function readTestDatabaseUrl(environment: Record<string, string | undefined>) {
  const parsed = databaseUrlSchema.safeParse(environment.TEST_DATABASE_URL);
  if (!parsed.success) {
    throw new Error("Set TEST_DATABASE_URL to a valid PostgreSQL connection URL.");
  }
  const value = parsed.data;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname)) {
    throw new Error("Database integration tests require an isolated local PostgreSQL server.");
  }
  return value;
}

/** The caller owns this pool and must close it when its work finishes. */
export function openDatabase(
  connectionString: string,
  options: { max?: number; lockTimeoutMs?: number } = {},
) {
  const max = z
    .number()
    .int()
    .min(1)
    .max(5)
    .parse(options.max ?? 5);
  const lockTimeoutMs =
    options.lockTimeoutMs === undefined
      ? undefined
      : z.number().int().min(1).max(60_000).parse(options.lockTimeoutMs);
  const pool = new Pool({
    connectionString,
    max,
    // Neon took 12s to wake in staging. Allow a single acquisition without replaying SQL.
    connectionTimeoutMillis: 15_000,
    idleTimeoutMillis: 10_000,
    ...(lockTimeoutMs === undefined ? {} : { lock_timeout: lockTimeoutMs }),
  });
  // Idle connections can fail outside a pending query. Do not log driver details.
  pool.on("error", () => console.error("An idle database connection failed."));
  return { db: drizzle({ client: pool, schema }), close: () => pool.end() };
}
