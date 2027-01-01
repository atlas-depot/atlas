import { openDatabase, readDatabaseUrl } from "./connection.ts";
import { applyMigrations, MigrationHistoryError } from "./migrations.ts";

async function main() {
  const connection = openDatabase(readDatabaseUrl(process.env));
  try {
    await applyMigrations(connection.db, { fromNext: process.argv.includes("--from-fip-next") });
    console.log("Database migrations completed.");
  } finally {
    await connection.close();
  }
}

try {
  await main();
} catch (error) {
  // Driver errors may contain connection details or submitted values.
  console.error(
    error instanceof MigrationHistoryError
      ? error.message
      : "Database migration failed. Check configuration and database availability.",
  );
  process.exitCode = 1;
}
