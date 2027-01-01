import { and, asc, eq, inArray } from "drizzle-orm";
import { conversationMessageSchema, type ConversationMessage } from "../../shared/conversations.ts";
import { notes } from "./schema.ts";
import { noteTag } from "./notes.ts";
import type { openDatabase } from "./connection.ts";
import {
  conversationCitations,
  conversationMessages,
  conversationNoteEdits,
  conversationTurnInputs,
  conversationTurns,
} from "./conversation-schema.ts";

type Database = ReturnType<typeof openDatabase>["db"];
export type ConversationReader = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];
const storedTimestamp =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2})(?::?(\d{2}))?$/;

/**
 * PostgreSQL prints a timestamptz in the session's time zone, which is not always UTC.
 * Convert any offset to UTC and keep the stored sub-second digits, so cursors stay exact.
 */
export const conversationTimestamp = (value: string) => {
  const match = storedTimestamp.exec(value);
  if (!match) return value;
  const [, date, time, fraction = "", zone, minutes = "00"] = match;
  const offset = zone === "Z" ? "Z" : `${zone}:${minutes}`;
  return `${new Date(`${date}T${time}${offset}`).toISOString().slice(0, 19)}${fraction}Z`;
};

/** Serializes only public columns. Replays reread citations so note deletion redactions take effect. */
export async function serializeConversationMessages(
  reader: ConversationReader,
  owner: string,
  rows: (typeof conversationMessages.$inferSelect)[],
): Promise<ConversationMessage[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const turnIds = rows.flatMap((row) => (row.turnId ? [row.turnId] : []));
  const citations = await reader
    .select()
    .from(conversationCitations)
    .where(inArray(conversationCitations.messageId, ids))
    .orderBy(asc(conversationCitations.ordinal));
  const edits = await reader
    .select()
    .from(conversationNoteEdits)
    .where(inArray(conversationNoteEdits.messageId, ids));
  const noteIds = [
    ...new Set([
      ...citations.flatMap((citation) => (citation.noteId ? [citation.noteId] : [])),
      ...edits.map((edit) => edit.noteId),
    ]),
  ];
  const currentNotes = noteIds.length
    ? await reader
        .select({ id: notes.id, revision: notes.revision })
        .from(notes)
        .where(and(eq(notes.ownerId, owner), inArray(notes.id, noteIds)))
    : [];
  const versions = new Map(currentNotes.map((note) => [note.id, noteTag(note.id, note.revision)]));
  const turns = turnIds.length
    ? await reader.select().from(conversationTurns).where(inArray(conversationTurns.id, turnIds))
    : [];
  const inputs = turnIds.length
    ? await reader
        .select()
        .from(conversationTurnInputs)
        .where(inArray(conversationTurnInputs.turnId, turnIds))
        .orderBy(asc(conversationTurnInputs.ordinal))
    : [];
  return rows.map((row) => {
    const common = {
      id: row.id,
      sequence: row.sequence,
      text: row.text,
      createdAt: conversationTimestamp(row.createdAt),
    };
    if (row.role === "user")
      return conversationMessageSchema.parse({
        ...common,
        role: "user",
        deliveryPolicy: row.deliveryPolicy,
      });
    const turn = turns.find((candidate) => candidate.id === row.turnId);
    const edit = edits.find((candidate) => candidate.messageId === row.id);
    // The owner filter above also hides a proposal whose note this owner cannot read.
    const noteVersion = edit ? versions.get(edit.noteId) : undefined;
    return conversationMessageSchema.parse({
      ...common,
      role: "assistant",
      turnId: row.turnId,
      status: turn?.status,
      reason: turn?.reason,
      ...(row.noteDraft ? { noteDraft: row.noteDraft } : {}),
      ...(row.claimCitations ? { claimCitations: row.claimCitations } : {}),
      ...(edit && noteVersion !== undefined
        ? {
            noteEdit: {
              noteId: edit.noteId,
              baseVersion: edit.baseVersion,
              operations: edit.operations,
              // A reviewed proposal keeps its outcome; an unreviewed one follows the note.
              state:
                edit.status !== "pending"
                  ? edit.status
                  : noteVersion === edit.baseVersion
                    ? "pending"
                    : "stale",
              accepted: edit.accepted,
              rejected: edit.rejected,
            },
          }
        : {}),
      inputIds: inputs
        .filter((input) => input.turnId === row.turnId)
        .map((input) => input.messageId),
      citations: citations
        .filter((citation) => citation.messageId === row.id)
        .map(({ source, excerpt, deleted }) => {
          if (source.kind === "web") return { source, excerpt, deleted, stale: false };
          const missing = deleted || !versions.has(source.noteId);
          return {
            source,
            excerpt: missing ? null : excerpt,
            deleted: missing,
            stale: !missing && versions.get(source.noteId) !== source.version,
          };
        }),
    });
  });
}

/** Caller must establish ownership and hold the conversation lock for mutation/replay. */
export async function readConversationMessage(
  reader: ConversationReader,
  owner: string,
  conversationId: string,
  messageId: string,
) {
  const rows = await reader
    .select()
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.conversationId, conversationId),
        eq(conversationMessages.id, messageId),
      ),
    );
  return (await serializeConversationMessages(reader, owner, rows))[0];
}
