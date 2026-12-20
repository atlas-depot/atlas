import { sql } from "drizzle-orm";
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
    const interval = sql`(${windowMs} * interval '1 millisecond')`;
    // ON CONFLICT locks the latest owner row before testing capacity. Sample the clock
    // again after any lock wait so the new slot gets a full window.
    const result = await db.execute(sql`
      WITH admitted AS (
        INSERT INTO ${table} AS bucket (owner_id, admitted_at, expires_at)
        SELECT ${owner}, ARRAY[t], t + ${interval} FROM (SELECT clock_timestamp() AS t) AS first_slot
        ON CONFLICT (owner_id) DO UPDATE SET (admitted_at, expires_at) = (
          SELECT ARRAY(SELECT stamp FROM unnest(bucket.admitted_at) AS stamp
                       WHERE stamp > t - ${interval}) || ARRAY[t],
                 greatest(t, (SELECT max(stamp) FROM unnest(bucket.admitted_at) AS stamp)) + ${interval}
          FROM (SELECT clock_timestamp() AS t) AS next_slot
        )
        WHERE cardinality(bucket.admitted_at) < ${limit}
           OR clock_timestamp() - ${interval} >= ANY(bucket.admitted_at)
        RETURNING owner_id, expires_at
      ), expired AS (
        -- Lock this owner first. Never delete the row we just updated or wait for another owner.
        SELECT old.owner_id FROM admitted
        CROSS JOIN LATERAL (
          SELECT owner_id FROM ${table}
          WHERE owner_id <> admitted.owner_id AND expires_at <= statement_timestamp()
          ORDER BY expires_at, owner_id LIMIT 100 FOR UPDATE SKIP LOCKED
        ) AS old
      ), cleaned AS (
        DELETE FROM ${table} AS bucket USING expired WHERE bucket.owner_id = expired.owner_id
      )
      -- An insert can wait behind a concurrent delete and never enter ON CONFLICT.
      SELECT owner_id FROM admitted WHERE expires_at > clock_timestamp()
    `);
    if (result.rows.length) return { allowed: true as const };

    // A blocked upsert returns no row. Read the winning transaction's committed
    // timestamps in a fresh snapshot only when we need a Retry-After header.
    const retry = await db.execute<{ seconds: number }>(sql`
      SELECT greatest(1, ceil(extract(epoch FROM
        (min(stamp) + ${interval} - clock_timestamp()))))::int AS seconds
      FROM ${table}, unnest(admitted_at) AS stamp WHERE owner_id = ${owner}
    `);
    return { allowed: false as const, retryAfterSeconds: retry.rows[0].seconds };
  };
}
