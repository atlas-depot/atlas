import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { openDatabase } from "./connection.ts";

const config = { migrationsFolder: fileURLToPath(new URL("../../drizzle/", import.meta.url)) };
export class MigrationHistoryError extends Error {}

type Entry = { hash: string; folderMillis: number };

// FIP Next f9278fd diverged after 0019. Its edit, history, draft and lookup
// migrations have different timestamps/order. Never rewrite the applied ledger.
const nextTail: Entry[] = [
  {
    folderMillis: 1797096998119,
    hash: "3474df7cfafc1046cc28b45dc4634bf8d9989276cb7805713648771ace39aa81",
  },
  {
    folderMillis: 1797171823041,
    hash: "9d19e3a126dc3611181752dc1192783903840f5087dc05d9e0fc055cc2ab5404",
  },
  {
    folderMillis: 1797171925437,
    hash: "8bb36750af830dfb83fb97caa843682a160797882979857cff46a5fede5d64c8",
  },
  {
    folderMillis: 1797795355585,
    hash: "df0550bb670314b0d82c037ba17527e062dd5d81036807da283fbc47144be24c",
  },
];

async function checkHistory(db: NodePgDatabase, fromNext: boolean) {
  const files = readMigrationFiles(config);
  if (files.some((file, i) => i > 0 && file.folderMillis <= files[i - 1].folderMillis)) {
    throw new MigrationHistoryError("Migration timestamps must increase.");
  }
  const {
    rows: [table],
  } = await db.execute<{ present: boolean }>(
    sql`select to_regclass('drizzle.__drizzle_migrations') is not null as present`,
  );
  const rows = table.present
    ? (
        await db.execute<{ hash: string; created_at: string }>(
          sql`select hash, created_at from drizzle.__drizzle_migrations order by id`,
        )
      ).rows
    : [];

  const next = Number(rows[20]?.created_at) === nextTail[0].folderMillis;
  const reuse = files[21];
  // Drizzle starts after the highest timestamp. Recording this missing step at
  // the 0024 boundary lets both histories continue from 0025 on the same journal.
  const bridge = { hash: reuse.hash, folderMillis: files[24].folderMillis };
  const expected = next ? [...files.slice(0, 20), ...nextTail, bridge, ...files.slice(25)] : files;
  if (
    (fromNext && !next) ||
    (next && rows.length < 24) ||
    rows.some(
      (row, i) =>
        row.hash !== expected[i]?.hash || Number(row.created_at) !== expected[i].folderMillis,
    )
  ) {
    throw new MigrationHistoryError(
      "Migration history mismatch. Check the target database and branch.",
    );
  }
  if (!next || rows.length !== 24) return;
  if (!fromNext) {
    throw new MigrationHistoryError(
      "FIP Next detected. Review the upgrade plan before using --from-fip-next.",
    );
  }
  await db.transaction(async (tx) => {
    for (const statement of reuse.sql) await tx.execute(sql.raw(statement));
    await tx.execute(sql`insert into drizzle.__drizzle_migrations (hash, created_at)
      values (${bridge.hash}, ${bridge.folderMillis})`);
  });
}

export async function applyMigrations(
  db: ReturnType<typeof openDatabase>["db"],
  { fromNext = false } = {},
) {
  // Keep validation, the optional bridge and Drizzle's own transaction on the
  // same direct connection. Closing it releases the session lock even on error.
  const client = await db.$client.connect();
  try {
    const session = drizzle(client);
    await session.execute(sql`select pg_advisory_lock(hashtext('atlas:migrations'))`);
    await checkHistory(session, fromNext);
    await migrate(session, config);
  } finally {
    client.release(true);
  }
}
