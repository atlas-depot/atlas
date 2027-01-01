import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { z } from "zod";
import { noteOriginSchema } from "../../shared/organize.ts";
import { canonicalJson, documentContentSchema } from "../../shared/document.ts";
import {
  createNoteKeySchema,
  noteIdSchema,
  organizerOriginalSchema,
  type CreateNote,
  type Note,
  type NoteSummary,
  type UpdateNote,
} from "../../shared/notes.ts";
import type { openDatabase } from "./connection.ts";
import { noteCreateRequests, notes } from "./schema.ts";
import { saveNoteVersion } from "./note-versions.ts";
import { createHistoryStore } from "./note-history.ts";
import { requestNoteIndex } from "./note-index-intents.ts";
import { conversationCitations, conversationNoteEdits } from "./conversation-schema.ts";
import { invalidateSourceContext } from "./conversation-contexts.ts";

type Database = ReturnType<typeof openDatabase>["db"];
type Row = typeof notes.$inferSelect;
type SummaryRow = Pick<Row, "id" | "title" | "origin" | "createdAt" | "updatedAt">;

export type StoredNote = { note: Note; revision: number };
export type NoteWriteResult =
  | { status: "saved"; value: StoredNote }
  | { status: "not_found" }
  | { status: "conflict" };

const revisionSchema = z.number().int().positive().max(2_147_483_647);
const ownerSchema = z.string().min(1);

/** Strong ETag for one note revision. Routes and tests use this, never a copied template. */
export function noteTag(id: string, revision: number): string {
  return JSON.stringify(`${id}:${revision}`);
}

/** The revision a tag names for this note, or null when the tag belongs to another note. */
export function noteTagRevision(id: string, tag: string): number | null {
  const match = /^"([^":]+):([1-9]\d*)"$/.exec(tag);
  return match && match[1]!.toLowerCase() === id.toLowerCase() ? Number(match[2]) : null;
}

function noteSummary(row: SummaryRow): NoteSummary {
  return {
    id: row.id,
    title: row.title,
    ...(row.origin ? { origin: noteOriginSchema.parse(row.origin) } : {}),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

/** Parses stored content because legacy JSONB rows predate the document schema. */
const { original, generation, ...noteColumns } = getTableColumns(notes);
type NoteRow = Omit<Row, "original" | "generation"> & Partial<Pick<Row, "original" | "generation">>;
export function storedNote(row: NoteRow, includeOriginal = false): StoredNote {
  const { id, title, ...metadata } = noteSummary(row);
  return {
    note: {
      id,
      title,
      content: documentContentSchema.parse(row.content),
      ...metadata,
      ...(includeOriginal && row.generation ? { generation: row.generation } : {}),
      ...(includeOriginal && row.original
        ? { original: organizerOriginalSchema.parse(row.original) }
        : {}),
    },
    revision: row.revision,
  };
}

/**
 * ownerId must come from verified server identity, never from request JSON.
 * Note input arrives already parsed by the routes. Writes name each column,
 * so stray keys never reach a row.
 */
export function createNoteStore(db: Database) {
  return {
    history: createHistoryStore(db),
    /** Test support only; routes use createIdempotent. */
    async create(ownerId: string, data: CreateNote): Promise<StoredNote> {
      const owner = ownerSchema.parse(ownerId);
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(notes)
          .values({
            ownerId: owner,
            title: data.title,
            content: data.content,
            createdAt: data.createdAt,
            updatedAt: data.createdAt,
          })
          .returning();
        await saveNoteVersion(tx, row, "initial");
        await requestNoteIndex(tx, row);
        return storedNote(row);
      });
    },

    async createIdempotent(
      ownerId: string,
      key: string,
      data: CreateNote,
    ): Promise<{ status: "saved"; value: StoredNote } | { status: "conflict" }> {
      const owner = ownerSchema.parse(ownerId);
      const creationKey = createNoteKeySchema.parse(key);
      const payloadHash = createHash("sha256")
        .update(canonicalJson([data.title, data.content, data.createdAt]))
        .digest("hex");
      return db.transaction(
        async (tx) => {
          const noteId = randomUUID();
          const [inserted] = await tx
            .insert(noteCreateRequests)
            .values({ ownerId: owner, key: creationKey, payloadHash, noteId })
            .onConflictDoNothing({ target: [noteCreateRequests.ownerId, noteCreateRequests.key] })
            .returning({ noteId: noteCreateRequests.noteId });
          if (inserted) {
            const [row] = await tx
              .insert(notes)
              .values({
                id: noteId,
                ownerId: owner,
                title: data.title,
                content: data.content,
                createdAt: data.createdAt,
                updatedAt: data.createdAt,
              })
              .returning();
            await saveNoteVersion(tx, row, "initial");
            await requestNoteIndex(tx, row);
            return { status: "saved", value: storedNote(row) };
          }

          // A separate Read Committed statement sees a concurrent insert's committed receipt.
          const [receipt] = await tx
            .select()
            .from(noteCreateRequests)
            .where(
              and(eq(noteCreateRequests.ownerId, owner), eq(noteCreateRequests.key, creationKey)),
            );
          if (!receipt || receipt.payloadHash !== payloadHash) return { status: "conflict" };
          const [row] = await tx
            .select()
            .from(notes)
            .where(and(eq(notes.ownerId, owner), eq(notes.id, receipt.noteId)))
            .for("share");
          // Do not retain or reconstruct an earlier content snapshot after edits or deletion.
          if (!row || row.revision !== 1) return { status: "conflict" };
          return { status: "saved", value: storedNote(row) };
        },
        { isolationLevel: "read committed" },
      );
    },

    /** Metadata only: the list never reads or parses note content. */
    async list(ownerId: string): Promise<NoteSummary[]> {
      const rows = await db
        .select({
          id: notes.id,
          title: notes.title,
          origin: notes.origin,
          createdAt: notes.createdAt,
          updatedAt: notes.updatedAt,
        })
        .from(notes)
        .where(eq(notes.ownerId, ownerSchema.parse(ownerId)))
        .orderBy(desc(notes.updatedAt), notes.id);
      return rows.map((row) => noteSummary(row));
    },

    async read(
      ownerId: string,
      id: string,
      includeOriginal = false,
    ): Promise<StoredNote | undefined> {
      const [row] = await db
        .select(includeOriginal ? { ...noteColumns, original, generation } : noteColumns)
        .from(notes)
        .where(
          and(eq(notes.ownerId, ownerSchema.parse(ownerId)), eq(notes.id, noteIdSchema.parse(id))),
        );
      return row ? storedNote(row, includeOriginal) : undefined;
    },

    async update(
      ownerId: string,
      id: string,
      expectedRevision: number,
      data: UpdateNote,
      kind: "edit" | "ai" = "edit",
    ): Promise<NoteWriteResult> {
      const owner = ownerSchema.parse(ownerId);
      const noteId = noteIdSchema.parse(id);
      const expected = revisionSchema.parse(expectedRevision);
      return db.transaction(async (tx) => {
        const scope = and(eq(notes.ownerId, owner), eq(notes.id, noteId));
        const [current] = await tx.select().from(notes).where(scope).for("update");
        if (!current) return { status: "not_found" };
        if (current.revision !== expected) return { status: "conflict" };
        const [row] = await tx
          .update(notes)
          .set({
            title: data.title,
            content: data.content,
            updatedAt: sql`clock_timestamp()`,
            revision: sql`${notes.revision} + 1`,
          })
          .where(and(scope, eq(notes.revision, expected)))
          .returning();
        await saveNoteVersion(tx, row, kind);
        await requestNoteIndex(tx, row);
        return { status: "saved", value: storedNote(row) };
      });
    },

    async delete(
      ownerId: string,
      id: string,
      expectedRevision: number,
    ): Promise<{ status: "deleted" | "not_found" | "conflict" }> {
      const owner = ownerSchema.parse(ownerId);
      // JSONB source dependencies compare UUID strings, so use the canonical lowercase form.
      const noteId = noteIdSchema.parse(id).toLowerCase();
      const expected = revisionSchema.parse(expectedRevision);
      return db.transaction(async (tx) => {
        const scope = and(eq(notes.ownerId, owner), eq(notes.id, noteId));
        const [current] = await tx.select().from(notes).where(scope).for("update");
        if (!current) return { status: "not_found" };
        if (current.revision !== expected) return { status: "conflict" };
        // Conversation locks come before citation rows, the order a conversation deletion uses.
        await invalidateSourceContext(tx, noteId);
        // Citation publication locks source notes first, so no late writer can restore this copy.
        await tx
          .update(conversationCitations)
          .set({ excerpt: null, deleted: true })
          .where(eq(conversationCitations.noteId, noteId));
        // A proposal quotes and rewrites this note's text, so it goes with the note.
        await tx.delete(conversationNoteEdits).where(eq(conversationNoteEdits.noteId, noteId));
        await tx.delete(notes).where(and(scope, eq(notes.revision, expected)));
        return { status: "deleted" };
      });
    },
  };
}
