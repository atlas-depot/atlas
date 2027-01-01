import { and, desc, eq, getTableColumns, lte, max, sql } from "drizzle-orm";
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
import { saveEnhancedVersion } from "./note-versions.ts";
import { retireHandedOffRun } from "./note-drafts.ts";
import { noteEnhancements, notes, organizeRuns } from "./schema.ts";

type Database = ReturnType<typeof openDatabase>["db"];
type Queries = Pick<Database, "select" | "insert" | "update" | "delete">;
type Row = typeof noteEnhancements.$inferSelect;
/** A version without the organizer's original input, which only one read returns. */
type RowWithoutOriginal = Omit<Row, "original"> & { original?: Row["original"] };

const { original: _original, ...columnsWithoutOriginal } = getTableColumns(noteEnhancements);

export const enhancementTag = (row: Pick<Row, "noteId" | "version" | "revision">) =>
  JSON.stringify(`enhancement:${row.noteId}:${row.version}:${row.revision}`);

const words = (text: string) => text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The organizer proposes a title and often repeats it, or the note's title, as the first
 * heading. Enhanced is shown under the note's own title, so a leading heading with the same
 * words as either is dropped.
 */
export function withoutRepeatedTitle(
  markdown: string,
  titles: readonly (string | undefined)[],
): string {
  const match = /^\s*#{1,2}[ \t]+([^\n]*)\n?/.exec(markdown);
  if (!match) return markdown;
  const heading = words(match[1]!);
  if (!titles.some((title) => title !== undefined && words(title) === heading)) return markdown;
  const rest = markdown.slice(match[0].length).replace(/^\s*\n/, "");
  return rest.trim() ? rest : markdown;
}

export function presentEnhancement(
  row: RowWithoutOriginal,
  noteRevision: number,
  includeOriginal = false,
): NoteEnhancement {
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

async function ownedNote(tx: Queries, owner: string, noteId: string, lock?: "no key update") {
  const query = tx
    .select({ id: notes.id, title: notes.title, revision: notes.revision })
    .from(notes)
    .where(and(eq(notes.ownerId, owner), eq(notes.id, noteIdSchema.parse(noteId))));
  const [note] = await (lock ? query.for(lock) : query);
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
        // Locking the run first makes a concurrent publish of it wait, then find this version.
        const [run] = await tx
          .select()
          .from(organizeRuns)
          .where(and(eq(organizeRuns.ownerId, owner), eq(organizeRuns.id, id)))
          .for("update");
        // The version outlives the run's metadata retention, so a retry after the purge still
        // converges on it. Ownership comes from the note, not from the purged run.
        const [published] = await tx
          .select({ row: columnsWithoutOriginal, noteRevision: notes.revision })
          .from(noteEnhancements)
          .innerJoin(notes, eq(notes.id, noteEnhancements.noteId))
          .where(and(eq(noteEnhancements.runId, id), eq(notes.ownerId, owner)));
        if (published)
          return {
            status: "ready",
            enhancement: presentEnhancement(published.row, published.noteRevision),
          };
        if (!run) return { status: "not_found" };
        // Request runs have no note to enhance; they stay standalone drafts.
        if (run.noteId === null || run.sourceRevision === null) return { status: "not_ready" };
        if (!run.active || run.cleanupTarget || run.state.status !== "draft")
          return { status: "not_ready" };
        if (run.expiresAt && Date.parse(run.expiresAt) <= now) return { status: "not_found" };
        // Publication and hand edits serialize on the same parent before reading versions.
        const note = await ownedNote(tx, owner, run.noteId, "no key update");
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
            content: withoutRepeatedTitle(result.markdown, [note.title, result.title]),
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
        await saveEnhancedVersion(tx, note.title, row!, "ai");
        await retireHandedOffRun(tx, owner, id, at);
        return { status: "ready", enhancement: presentEnhancement(row!, note.revision) };
      });
    },

    /** The current version and retained history, or undefined for a note the owner lacks. */
    async read(owner: string, noteId: string): Promise<NoteEnhancements | undefined> {
      // One snapshot, so the note revision and its versions cannot disagree about staleness.
      return db.transaction(
        async (tx) => {
          const note = await ownedNote(tx, owner, noteId);
          if (!note) return undefined;
          // History needs only its dates; the full content is read for the current version alone.
          const versions = await tx
            .select({
              version: noteEnhancements.version,
              editedAt: noteEnhancements.editedAt,
              createdAt: noteEnhancements.createdAt,
            })
            .from(noteEnhancements)
            .where(eq(noteEnhancements.noteId, note.id))
            .orderBy(desc(noteEnhancements.version));
          const [latest] = await tx
            .select(columnsWithoutOriginal)
            .from(noteEnhancements)
            .where(eq(noteEnhancements.noteId, note.id))
            .orderBy(desc(noteEnhancements.version))
            .limit(1);
          return noteEnhancementsSchema.parse({
            current: latest ? presentEnhancement(latest, note.revision) : null,
            versions: versions.map((row) => ({
              version: row.version,
              editedAt: row.editedAt === null ? null : new Date(row.editedAt).toISOString(),
              createdAt: new Date(row.createdAt).toISOString(),
            })),
          });
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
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
      return row ? presentEnhancement(row, note.revision, includeOriginal) : undefined;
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
        const note = await ownedNote(tx, owner, noteId, "no key update");
        if (!note) return { status: "not_found" };
        const row = await current(tx, note.id);
        if (!row) return { status: "not_found" };
        if (enhancementTag(row) !== expected) return { status: "stale" };
        if (canonicalJson(row.content) === canonicalJson(content))
          return { status: "saved", enhancement: presentEnhancement(row, note.revision) };
        const [updated] = await tx
          .update(noteEnhancements)
          .set({
            content,
            editedAt: sql`clock_timestamp()`,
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
        if (updated) await saveEnhancedVersion(tx, note.title, updated, "edit");
        return updated
          ? { status: "saved", enhancement: presentEnhancement(updated, note.revision) }
          : { status: "stale" };
      });
    },
  };
}
