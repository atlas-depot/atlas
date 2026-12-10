import { and, desc, eq, lte, max } from "drizzle-orm";
import { canonicalJson, type NoteContent } from "../../shared/document.ts";
import {
  ENHANCEMENT_VERSION_LIMIT,
  noteEnhancementSchema,
  noteEnhancementsSchema,
  type NoteEnhancement,
  type NoteEnhancements,
} from "../../shared/enhancements.ts";
import { noteIdSchema } from "../../shared/notes.ts";
import { generatedDraftSchema } from "../../shared/organize.ts";
import type { openDatabase } from "./connection.ts";
import { retireHandedOffRun } from "./note-drafts.ts";
import { noteEnhancements, notes, organizeRuns } from "./schema.ts";

type Database = ReturnType<typeof openDatabase>["db"];
type Queries = Pick<Database, "select" | "insert" | "update" | "delete">;
type Row = typeof noteEnhancements.$inferSelect;

export const enhancementTag = (row: Pick<Row, "noteId" | "version" | "revision">) =>
  JSON.stringify(`enhancement:${row.noteId}:${row.version}:${row.revision}`);

const words = (text: string) => text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The organizer proposes a title and often repeats it as the first heading. The note already
 * shows its title, so a leading heading with the same words is dropped.
 */
export function withoutRepeatedTitle(markdown: string, title: string): string {
  const match = /^\s*#{1,2}[ \t]+([^\n]*)\n?/.exec(markdown);
  if (!match || words(match[1]!) !== words(title)) return markdown;
  const rest = markdown.slice(match[0].length).replace(/^\s*\n/, "");
  return rest.trim() ? rest : markdown;
}

function present(row: Row, noteRevision: number, includeOriginal = false): NoteEnhancement {
  return noteEnhancementSchema.parse({
    noteId: row.noteId,
    version: row.version,
    etag: enhancementTag(row),
    content: row.content,
    basedOnRevision: row.basedOnRevision,
    stale: noteRevision !== row.basedOnRevision,
    sources: row.sources,
    ...(row.generation ? { generation: row.generation } : {}),
    ...(includeOriginal && row.original ? { original: row.original } : {}),
    editedAt: row.editedAt === null ? null : new Date(row.editedAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
  });
}

async function ownedNote(tx: Queries, owner: string, noteId: string) {
  const [note] = await tx
    .select({ id: notes.id, title: notes.title, revision: notes.revision })
    .from(notes)
    .where(and(eq(notes.ownerId, owner), eq(notes.id, noteIdSchema.parse(noteId))));
  return note;
}

async function current(tx: Queries, noteId: string) {
  const [row] = await tx
    .select()
    .from(noteEnhancements)
    .where(eq(noteEnhancements.noteId, noteId))
    .orderBy(desc(noteEnhancements.version))
    .limit(1);
  return row;
}

/** Only trusted backend identity reaches this store. */
export function createNoteEnhancementStore(db: Database) {
  return {
    /**
     * Publishes a finished organize run of a saved note as the note's next Enhanced version.
     * Repeating it returns the same version; it never writes the note itself.
     */
    async publish(
      owner: string,
      runId: string,
      now: number,
    ): Promise<
      { status: "ready"; enhancement: NoteEnhancement } | { status: "not_found" | "not_ready" }
    > {
      const id = noteIdSchema.parse(runId);
      return db.transaction(async (tx) => {
        const [run] = await tx
          .select()
          .from(organizeRuns)
          .where(and(eq(organizeRuns.ownerId, owner), eq(organizeRuns.id, id)))
          .for("update");
        if (!run) return { status: "not_found" };
        const [published] = await tx
          .select()
          .from(noteEnhancements)
          .where(eq(noteEnhancements.runId, id));
        if (published) {
          const note = await ownedNote(tx, owner, published.noteId);
          return note
            ? { status: "ready", enhancement: present(published, note.revision) }
            : { status: "not_found" };
        }
        // Request runs have no note to enhance; they stay standalone drafts.
        if (run.noteId === null || run.sourceRevision === null) return { status: "not_ready" };
        if (!run.active || run.cleanupTarget || run.state.status !== "draft")
          return { status: "not_ready" };
        if (run.expiresAt && Date.parse(run.expiresAt) <= now) return { status: "not_found" };
        // Serializes version numbers per note without blocking plain reads.
        const [note] = await tx
          .select({ id: notes.id, title: notes.title, revision: notes.revision })
          .from(notes)
          .where(and(eq(notes.ownerId, owner), eq(notes.id, run.noteId)))
          .for("no key update");
        if (!note) return { status: "not_found" };
        const result = generatedDraftSchema.parse(run.state.draft);
        const [latest] = await tx
          .select({ version: max(noteEnhancements.version) })
          .from(noteEnhancements)
          .where(eq(noteEnhancements.noteId, note.id));
        const version = (latest?.version ?? 0) + 1;
        const at = new Date(now).toISOString();
        const [row] = await tx
          .insert(noteEnhancements)
          .values({
            noteId: note.id,
            version,
            runId: id,
            content: withoutRepeatedTitle(result.markdown, result.title ?? note.title),
            basedOnRevision: run.sourceRevision,
            sources: result.sources,
            generation: result.generation,
            original: run.original,
            createdAt: at,
          })
          .returning();
        await tx
          .delete(noteEnhancements)
          .where(
            and(
              eq(noteEnhancements.noteId, note.id),
              lte(noteEnhancements.version, version - ENHANCEMENT_VERSION_LIMIT),
            ),
          );
        await retireHandedOffRun(tx, owner, id, at);
        return { status: "ready", enhancement: present(row!, note.revision) };
      });
    },

    /** The current version and retained history, or undefined for a note the owner lacks. */
    async read(owner: string, noteId: string): Promise<NoteEnhancements | undefined> {
      const note = await ownedNote(db, owner, noteId);
      if (!note) return undefined;
      const rows = await db
        .select()
        .from(noteEnhancements)
        .where(eq(noteEnhancements.noteId, note.id))
        .orderBy(desc(noteEnhancements.version));
      return noteEnhancementsSchema.parse({
        current: rows[0] ? present(rows[0], note.revision) : null,
        versions: rows.map((row) => ({
          version: row.version,
          editedAt: row.editedAt === null ? null : new Date(row.editedAt).toISOString(),
          createdAt: new Date(row.createdAt).toISOString(),
        })),
      });
    },

    async version(
      owner: string,
      noteId: string,
      version: number,
      includeOriginal = false,
    ): Promise<NoteEnhancement | undefined> {
      const note = await ownedNote(db, owner, noteId);
      if (!note) return undefined;
      const [row] = await db
        .select()
        .from(noteEnhancements)
        .where(and(eq(noteEnhancements.noteId, note.id), eq(noteEnhancements.version, version)));
      return row ? present(row, note.revision, includeOriginal) : undefined;
    },

    /** Hand edits apply only to the current version and mark it edited. */
    async update(
      owner: string,
      noteId: string,
      expected: string,
      content: NoteContent,
    ): Promise<
      { status: "saved"; enhancement: NoteEnhancement } | { status: "not_found" | "stale" }
    > {
      return db.transaction(async (tx) => {
        const note = await ownedNote(tx, owner, noteId);
        if (!note) return { status: "not_found" };
        const row = await current(tx, note.id);
        if (!row) return { status: "not_found" };
        if (enhancementTag(row) !== expected) return { status: "stale" };
        if (canonicalJson(row.content) === canonicalJson(content))
          return { status: "saved", enhancement: present(row, note.revision) };
        const [updated] = await tx
          .update(noteEnhancements)
          .set({
            content,
            editedAt: new Date().toISOString(),
            revision: row.revision + 1,
          })
          .where(
            and(
              eq(noteEnhancements.noteId, row.noteId),
              eq(noteEnhancements.version, row.version),
              eq(noteEnhancements.revision, row.revision),
            ),
          )
          .returning();
        return updated
          ? { status: "saved", enhancement: present(updated, note.revision) }
          : { status: "stale" };
      });
    },
  };
}
