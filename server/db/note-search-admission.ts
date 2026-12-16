import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { SearchAdmission } from "../note-search-routes.ts";
import type { openDatabase } from "./connection.ts";
import {
  noteInstantSearchAdmissions,
  noteSearchAdmissions,
  type SearchAdmissionTable,
} from "./schema.ts";

type Database = ReturnType<typeof openDatabase>["db"];
const ownerSchema = z.string().min(1);

/** A rolling per-owner window; the limit must not exceed the table's cardinality check. */
export type SearchBudget = { table: SearchAdmissionTable; windowMs: number; limit: number };

/** Searches that call the paid embedding provider. */
export const fullSearchBudget: SearchBudget = {
  table: noteSearchAdmissions,
  windowMs: 60_000,
  limit: 20,
};

/**
 * Word-only searches sent while typing. The client waits for a 150 ms pause between keystrokes,
 * so normal typing stays well inside this; a burst beyond it keeps the last results on screen.
 */
export const instantSearchBudget: SearchBudget = {
  table: noteInstantSearchAdmissions,
  windowMs: 10_000,
  limit: 30,
};

/** One committed admission is consumed even if the subsequent provider call fails. */
export function createSearchAdmission(
  db: Database,
  { table, windowMs, limit }: SearchBudget = fullSearchBudget,
): SearchAdmission {
  return async (ownerId) => {
    const owner = ownerSchema.parse(ownerId);
    // Commit cleanup before locking the requested owner so concurrent owners cannot deadlock.
    // Bounded opportunistic cleanup does not wait on owners currently admitting a request.
    await db.execute(sql`
        WITH expired AS (
          SELECT owner_id FROM ${table}
          WHERE expires_at <= clock_timestamp()
          ORDER BY expires_at, owner_id LIMIT 100 FOR UPDATE SKIP LOCKED
        )
        DELETE FROM ${table} AS admissions
        USING expired WHERE admissions.owner_id = expired.owner_id
    `);
    return db.transaction(async (tx) => {
      // Upsert acquires the same row lock for first and concurrent subsequent requests.
      const [row] = await tx
        .insert(table)
        .values({ ownerId: owner })
        .onConflictDoUpdate({ target: table.ownerId, set: { ownerId: owner } })
        .returning();
      // Read the database clock after obtaining the lock, not when the transaction began.
      const clock = await tx.execute<{ now: string }>(
        sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::text AS now`,
      );
      const now = z.number().int().safe().parse(Number(clock.rows[0]?.now));
      const recent = row.admittedAt
        .map((value) => z.number().finite().parse(Date.parse(value)))
        .filter((value) => value > now - windowMs);
      if (recent.length >= limit) {
        return {
          allowed: false as const,
          retryAfterSeconds: Math.max(1, Math.ceil((Math.min(...recent) + windowMs - now) / 1000)),
        };
      }
      const admitted = [...recent, now];
      await tx
        .update(table)
        .set({
          admittedAt: admitted.map((value) => new Date(value).toISOString()),
          expiresAt: new Date(Math.max(...admitted) + windowMs).toISOString(),
        })
        .where(eq(table.ownerId, owner));
      return { allowed: true as const };
    });
  };
}
