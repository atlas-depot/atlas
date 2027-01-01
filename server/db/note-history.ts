import { randomUUID } from "node:crypto";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import { ENHANCEMENT_VERSION_LIMIT } from "../../shared/enhancements.ts";
import {
  historyListSchema,
  historySnapshotSchema,
  type HistoryLayer,
} from "../../shared/history.ts";
import type { openDatabase } from "./connection.ts";
import { enhancementTag, presentEnhancement } from "./note-enhancements.ts";
import { requestNoteIndex } from "./note-index-intents.ts";
import { saveEnhancedVersion, saveNoteVersion } from "./note-versions.ts";
import { noteTag, storedNote } from "./notes.ts";
import { noteEnhancements, noteHistory, notes } from "./schema.ts";

type Database = ReturnType<typeof openDatabase>["db"];
const metadata = {
  id: noteHistory.id,
  kind: noteHistory.kind,
  createdAt: noteHistory.createdAt,
  title: noteHistory.title,
};
const scope = (noteId: string, layer: HistoryLayer) =>
  and(eq(noteHistory.noteId, noteId), eq(noteHistory.layer, layer));
const missing = { status: "not_found" } as const;
const stale = { status: "stale" } as const;

export function createHistoryStore(db: Database) {
  return {
    async list(owner: string, id: string, layer: HistoryLayer) {
      const rows = await db
        .select({ version: metadata })
        .from(notes)
        .leftJoin(noteHistory, and(eq(noteHistory.noteId, notes.id), eq(noteHistory.layer, layer)))
        .where(and(eq(notes.ownerId, owner), eq(notes.id, id)))
        .orderBy(desc(noteHistory.sequence))
        .limit(50);
      if (!rows.length) return;
      return historyListSchema.parse({
        versions: rows.flatMap(({ version }) =>
          version ? [{ ...version, createdAt: new Date(version.createdAt).toISOString() }] : [],
        ),
      });
    },
    async read(owner: string, id: string, layer: HistoryLayer, versionId: string) {
      const [row] = await db
        .select({ ...metadata, content: noteHistory.content })
        .from(noteHistory)
        .innerJoin(notes, eq(notes.id, noteHistory.noteId))
        .where(and(eq(notes.ownerId, owner), scope(id, layer), eq(noteHistory.id, versionId)));
      return (
        row &&
        historySnapshotSchema.parse({ ...row, createdAt: new Date(row.createdAt).toISOString() })
      );
    },
    /** Lock the same parent as publication and normal edits, then recheck the live tag.
     * A restore is a new save. No old revision counter or pending index is revived.
     */
    async restore(
      owner: string,
      id: string,
      layer: HistoryLayer,
      versionId: string,
      expected: string,
    ) {
      return db.transaction(async (tx) => {
        const [parent] = await tx
          .select({ title: notes.title, revision: notes.revision, id: notes.id })
          .from(notes)
          .where(and(eq(notes.ownerId, owner), eq(notes.id, id)))
          .for("update");
        if (!parent) return missing;
        const [snapshot] = await tx
          .select()
          .from(noteHistory)
          .where(and(scope(id, layer), eq(noteHistory.id, versionId)));
        if (!snapshot) return missing;
        if (layer === "plain") {
          if (noteTag(parent.id, parent.revision) !== expected) return stale;
          const [row] = await tx
            .update(notes)
            .set({
              title: snapshot.title,
              content: snapshot.content,
              revision: parent.revision + 1,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(eq(notes.id, id))
            .returning();
          await saveNoteVersion(tx, row, "restore");
          await requestNoteIndex(tx, row);
          return { status: "plain", value: storedNote(row) } as const;
        }
        const [current] = await tx
          .select({
            noteId: noteEnhancements.noteId,
            version: noteEnhancements.version,
            revision: noteEnhancements.revision,
          })
          .from(noteEnhancements)
          .where(eq(noteEnhancements.noteId, id))
          .orderBy(desc(noteEnhancements.version))
          .limit(1);
        if (!current || snapshot.basedOnRevision === null || !snapshot.sources) return missing;
        if (enhancementTag(current) !== expected) return stale;
        // Restore into a new, hand-edited version. Preserve its evidence and source
        // revision so that restoring a stale version never presents it as fresh.
        const version = current.version + 1;
        const [row] = await tx
          .insert(noteEnhancements)
          .values({
            noteId: id,
            version,
            runId: randomUUID(),
            content: snapshot.content,
            sources: snapshot.sources,
            generation: snapshot.generation,
            basedOnRevision: snapshot.basedOnRevision,
            createdAt: sql`clock_timestamp()`,
            editedAt: sql`clock_timestamp()`,
          })
          .returning();
        await saveEnhancedVersion(tx, parent.title, row, "restore");
        await tx
          .delete(noteEnhancements)
          .where(
            and(
              eq(noteEnhancements.noteId, id),
              lte(noteEnhancements.version, version - ENHANCEMENT_VERSION_LIMIT),
            ),
          );
        return { status: "enhanced", value: presentEnhancement(row, parent.revision) } as const;
      });
    },
  };
}
