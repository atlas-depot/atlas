import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { HistoryVersion } from "../../shared/history.ts";
import type { openDatabase } from "./connection.ts";
import { noteHistory, type noteEnhancements, type notes } from "./schema.ts";

type Transaction = Parameters<
  Parameters<ReturnType<typeof openDatabase>["db"]["transaction"]>[0]
>[0];
type Snapshot = typeof noteHistory.$inferInsert;

/** The caller owns the note lock. The newest edit stays provisional until a five-second
 * pause. Never replace an initial, accepted AI or restored state. Changing the UUID on
 * coalescence ensures an old preview can never restore different content.
 */
async function checkpoint(tx: Transaction, snapshot: Snapshot) {
  const scope = and(eq(noteHistory.noteId, snapshot.noteId), eq(noteHistory.layer, snapshot.layer));
  const newest = tx
    .select({ id: noteHistory.id })
    .from(noteHistory)
    .where(scope)
    .orderBy(desc(noteHistory.sequence));
  if (snapshot.kind === "edit") {
    const replaced = await tx
      .update(noteHistory)
      .set({ ...snapshot, id: sql`gen_random_uuid()`, createdAt: sql`clock_timestamp()` })
      .where(
        and(
          inArray(noteHistory.id, newest.limit(1)),
          eq(noteHistory.kind, "edit"),
          sql`${noteHistory.createdAt} > clock_timestamp() - interval '5 seconds'`,
        ),
      )
      .returning({ id: noteHistory.id });
    if (replaced.length) return;
  }
  await tx.insert(noteHistory).values(snapshot);
  if (snapshot.kind !== "initial") {
    const expired = tx
      .select({ id: noteHistory.id })
      .from(noteHistory)
      .where(scope)
      .orderBy(desc(noteHistory.sequence))
      .offset(50);
    await tx.delete(noteHistory).where(inArray(noteHistory.id, expired));
  }
}

export function saveNoteVersion(
  tx: Transaction,
  row: typeof notes.$inferSelect,
  kind: HistoryVersion["kind"],
) {
  return checkpoint(tx, {
    noteId: row.id,
    layer: "plain",
    title: row.title,
    content: row.content,
    kind,
  });
}

export function saveEnhancedVersion(
  tx: Transaction,
  title: string,
  row: typeof noteEnhancements.$inferSelect,
  kind: "ai" | "edit" | "restore",
) {
  const { noteId, content, basedOnRevision, sources, generation } = row;
  return checkpoint(tx, {
    noteId,
    layer: "enhanced",
    title,
    content,
    basedOnRevision,
    sources,
    generation,
    kind,
  });
}
