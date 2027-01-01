import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it } from "vite-plus/test";
import { setupIndexTestDatabase } from "./index-test-database.ts";
import { applyMigrations, MigrationHistoryError } from "./migrations.ts";

const files = readMigrationFiles({
  migrationsFolder: fileURLToPath(new URL("../../drizzle/", import.meta.url)),
});
const ledger = sql`select id, hash, created_at from drizzle.__drizzle_migrations order by id`;

function historicalDatabase(next: boolean) {
  const id = randomUUID();
  const fixture = setupIndexTestDatabase(async ({ db }) => {
    await db.execute(sql`create schema drizzle`);
    await db.execute(sql`create table drizzle.__drizzle_migrations (
      id serial primary key, hash text not null, created_at bigint)`);
    // Replay equivalent SQL in the original deployment order. Next's history
    // migration also contained a now obsolete guard, so pin its original digest.
    const tail = next
      ? [
          { ...files[20], folderMillis: 1797096998119 },
          {
            ...files[23],
            folderMillis: 1797171823041,
            hash: "9d19e3a126dc3611181752dc1192783903840f5087dc05d9e0fc055cc2ab5404",
          },
          { ...files[24], folderMillis: 1797171925437 },
          { ...files[22], folderMillis: 1797795355585 },
        ]
      : files.slice(20, 23);
    for (const step of [...files.slice(0, 20), ...tail]) {
      for (const statement of step.sql) await db.execute(sql.raw(statement));
      await db.execute(sql`insert into drizzle.__drizzle_migrations (hash,created_at)
        values (${step.hash}, ${step.folderMillis})`);
    }
    await db.execute(sql`insert into notes (id, owner_id, title, content, created_at, updated_at)
      values (${id}, 'owner', 'Draft', '"saved"'::jsonb, now(), now())`);
  });
  return { id, fixture };
}

const main = historicalDatabase(false);
const next = historicalDatabase(true);

it("backfills main notes once and rejects a wrong upgrade target or a changed history", async () => {
  const { db } = main.fixture;
  await expect(applyMigrations(db, { fromNext: true })).rejects.toThrow(MigrationHistoryError);
  await applyMigrations(db);
  await applyMigrations(db);
  const saved = await db.execute(sql`select content from note_history where note_id = ${main.id}`);
  expect(saved.rows).toEqual([{ content: "saved" }]);
  await db.execute(sql`update drizzle.__drizzle_migrations set hash = 'unknown' where id = 21`);
  await expect(applyMigrations(db)).rejects.toThrow(MigrationHistoryError);
});

it("requires explicit FIP Next opt-in, preserves data and resumes ordinary migrations", async () => {
  const { id, fixture } = next;
  const { db, other } = fixture;
  await db.execute(sql`insert into note_history (note_id, layer, kind, title, content)
    values (${id}, 'plain', 'initial', 'Before', '"original"'::jsonb)`);
  await db.execute(sql`insert into note_indexes (note_id, revision, fingerprint)
    values (${id}, 1, 'old')`);
  await db.execute(sql`insert into note_passages (note_id, ordinal, text, source, embedding)
    values (${id}, 0, 'saved', '{}', array_fill(1::real, array[1536])::vector)`);
  const before = (await db.execute(ledger)).rows;
  await expect(applyMigrations(db)).rejects.toThrow("--from-fip-next");
  await Promise.all([db, other].map((pool) => applyMigrations(pool, { fromNext: true })));
  await applyMigrations(db);
  const after = (await db.execute(ledger)).rows;
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after).toHaveLength(files.length);
  const saved = await db.execute(sql`select h.content, vector_dims(p.embedding) as dim, p.input_hash
    from note_history h join note_passages p using (note_id) where note_id = ${id}`);
  expect(saved.rows).toEqual([{ content: "original", dim: 1536, input_hash: null }]);
  await db.execute(sql`delete from drizzle.__drizzle_migrations where id = 23`);
  await expect(applyMigrations(db, { fromNext: true })).rejects.toThrow(MigrationHistoryError);
});
