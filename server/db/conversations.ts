import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, lt, or } from "drizzle-orm";
import { z } from "zod";
import {
  conversationIdSchema,
  conversationOperationKeySchema,
  conversationPageSchema,
  conversationReadSchema,
  conversationSchema,
  createConversationSchema,
  type ConversationPage,
} from "../../shared/conversations.ts";
import { canonicalJson } from "../../shared/document.ts";
import {
  chatNoteDraftUpdateSchema,
  type ChatNoteDraft,
  type ChatNoteDraftUpdate,
} from "../../shared/chat-drafts.ts";
import { notes } from "./schema.ts";
import { draftSource } from "./chat-draft-source.ts";
import { saveNoteVersion } from "./note-versions.ts";
import { requestNoteIndex } from "./note-index-intents.ts";
import { noteEditReviewSchema, type NoteEditReview } from "../../shared/note-edits.ts";
import { automaticRetryOperation } from "../conversation-answer.ts";
import type { openDatabase } from "./connection.ts";
import {
  conversationCreateRequests,
  conversationMessages,
  conversationNoteEdits,
  conversations,
  conversationTurnInputs,
  conversationTurns,
} from "./conversation-schema.ts";
import { enqueueConversationCleanup } from "./conversation-cleanup.ts";
import {
  encodeConversationCursor,
  parseConversationCursor,
  parseMessageCursor,
} from "./conversation-cursors.ts";
import {
  conversationTimestamp,
  readConversationMessage,
  serializeConversationMessages,
} from "./conversation-messages.ts";
export { readConversationMessage } from "./conversation-messages.ts";

type Database = ReturnType<typeof openDatabase>["db"];
const ownerSchema = z.string().min(1);
const publicConversation = (row: typeof conversations.$inferSelect) =>
  conversationSchema.parse({
    id: row.id,
    title: row.title,
    queuePaused: row.queuePaused,
    createdAt: conversationTimestamp(row.createdAt),
    updatedAt: conversationTimestamp(row.updatedAt),
  });
const owned = (owner: string, id: string) =>
  and(
    eq(conversations.ownerId, ownerSchema.parse(owner)),
    eq(conversations.id, conversationIdSchema.parse(id)),
  );

export function createConversationStore(db: Database) {
  return {
    async createIdempotent(owner: string, key: string, input: Record<string, never>) {
      ownerSchema.parse(owner);
      const normalizedKey = conversationOperationKeySchema.parse(key);
      const payloadHash = createHash("sha256")
        .update(JSON.stringify(createConversationSchema.parse(input)))
        .digest("hex");
      return db.transaction(async (tx) => {
        const id = randomUUID();
        const inserted = await tx
          .insert(conversationCreateRequests)
          .values({ ownerId: owner, key: normalizedKey, payloadHash, conversationId: id })
          .onConflictDoNothing()
          .returning();
        if (inserted.length) {
          const [row] = await tx.insert(conversations).values({ id, ownerId: owner }).returning();
          return { status: "saved" as const, value: publicConversation(row!) };
        }
        const [receipt] = await tx
          .select()
          .from(conversationCreateRequests)
          .where(
            and(
              eq(conversationCreateRequests.ownerId, owner),
              eq(conversationCreateRequests.key, normalizedKey),
            ),
          );
        if (!receipt || receipt.payloadHash !== payloadHash) return { status: "conflict" as const };
        const [row] = await tx
          .select()
          .from(conversations)
          .where(owned(owner, receipt.conversationId))
          .for("share");
        return row
          ? { status: "saved" as const, value: publicConversation(row) }
          : { status: "conflict" as const };
      });
    },
    async list(owner: string, input: ConversationPage) {
      ownerSchema.parse(owner);
      const page = conversationPageSchema.parse(input);
      const cursor = parseConversationCursor(page.cursor);
      const boundary =
        cursor &&
        or(
          lt(conversations.createdAt, cursor.createdAt),
          and(eq(conversations.createdAt, cursor.createdAt), lt(conversations.id, cursor.id)),
        );
      const rows = await db
        .select()
        .from(conversations)
        .where(and(eq(conversations.ownerId, owner), boundary))
        .orderBy(desc(conversations.createdAt), desc(conversations.id))
        .limit(page.limit + 1);
      const selected = rows.slice(0, page.limit);
      const last = selected.at(-1);
      return {
        conversations: selected.map(publicConversation),
        nextCursor:
          rows.length > page.limit && last
            ? encodeConversationCursor({
                id: last.id,
                createdAt: conversationTimestamp(last.createdAt),
              })
            : null,
      };
    },
    async read(owner: string, id: string) {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(conversations).where(owned(owner, id)).for("share");
        if (!row) return undefined;
        const [turn] = await tx
          .select()
          .from(conversationTurns)
          .where(
            and(eq(conversationTurns.conversationId, id), eq(conversationTurns.status, "running")),
          );
        const inputs = turn
          ? await tx
              .select()
              .from(conversationTurnInputs)
              .where(eq(conversationTurnInputs.turnId, turn.id))
              .orderBy(asc(conversationTurnInputs.ordinal))
          : [];
        const [latest] = await tx
          .select({ id: conversationTurns.id, recovery: conversationTurns.contextRecovery })
          .from(conversationTurns)
          .where(eq(conversationTurns.conversationId, id))
          .orderBy(desc(conversationTurns.createdAt), desc(conversationTurns.id))
          .limit(1);
        return conversationReadSchema.parse({
          conversation: publicConversation(row),
          recovery:
            row.queuePaused && latest?.recovery
              ? { turnId: latest.id, reason: latest.recovery }
              : null,
          activeTurn: turn
            ? {
                id: turn.id,
                status: "running",
                text: turn.runningText ?? "",
                checkpointVersion: turn.checkpointVersion,
                inputIds: inputs.map((input) => input.messageId),
              }
            : null,
        });
      });
    },
    async messages(owner: string, id: string, input: ConversationPage) {
      const page = conversationPageSchema.parse(input);
      const after = parseMessageCursor(page.cursor);
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(owned(owner, id))
          .for("share");
        if (!row) return undefined;
        const rows = await tx
          .select()
          .from(conversationMessages)
          .where(
            and(
              eq(conversationMessages.conversationId, id),
              gt(conversationMessages.sequence, after),
            ),
          )
          .orderBy(asc(conversationMessages.sequence))
          .limit(page.limit + 1);
        const selected = rows.slice(0, page.limit);
        // A failed answer that the server retried by itself is superseded by that retry, so
        // only the retry is listed. An answer the user retried stays, as before.
        const retried = selected.flatMap((message) => (message.turnId ? [message.turnId] : []));
        const superseded = new Set(
          retried.length
            ? (
                await tx
                  .select({ id: conversationTurns.retryOfId, key: conversationTurns.operationId })
                  .from(conversationTurns)
                  .where(
                    and(
                      eq(conversationTurns.conversationId, id),
                      inArray(conversationTurns.retryOfId, retried),
                    ),
                  )
              ).flatMap((turn) =>
                turn.id && turn.key === automaticRetryOperation(turn.id) ? [turn.id] : [],
              )
            : [],
        );
        const listed = selected.filter(
          (message) => !message.turnId || !superseded.has(message.turnId),
        );
        return {
          messages: await serializeConversationMessages(tx, owner, listed),
          nextCursor: rows.length > page.limit ? String(selected.at(-1)!.sequence) : null,
        };
      });
    },
    /** Lock the parent before editing or saving, as conversation deletion does. */
    async updateNoteDraft(
      owner: string,
      id: string,
      messageId: string,
      update: ChatNoteDraftUpdate,
    ) {
      const input = chatNoteDraftUpdateSchema.parse(update);
      const target = and(
        eq(conversationMessages.conversationId, conversationIdSchema.parse(id)),
        eq(conversationMessages.id, conversationIdSchema.parse(messageId)),
        eq(conversationMessages.role, "assistant"),
      );
      return db.transaction(async (tx) => {
        const [parent] = await tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(owned(owner, id))
          .for("update");
        if (!parent) return { status: "not_found" as const };
        const [row] = await tx
          .select({
            draft: conversationMessages.noteDraft,
            hash: conversationMessages.draftSaveHash,
            turnId: conversationMessages.turnId,
          })
          .from(conversationMessages)
          .where(target);
        if (input.discard && row) {
          if (!row.draft) return { status: "ok" as const, value: null, created: false };
          if (row.draft.status !== "draft" || row.draft.revision !== input.revision)
            return { status: "conflict" as const };
          await tx.update(conversationMessages).set({ noteDraft: null }).where(target);
          return { status: "ok" as const, value: null, created: false };
        }
        if (!row?.draft) return { status: "not_found" as const };

        // A saved proposal retains only a receipt. Retrying a lost Save never recreates a deleted note.
        const hash = input.save
          ? createHash("sha256").update(canonicalJson(input)).digest("hex")
          : null;
        if (row.draft.status === "saved") {
          if (!hash || row.hash !== hash) return { status: "conflict" as const };
          const [note] = await tx
            .select({ revision: notes.revision })
            .from(notes)
            .where(and(eq(notes.ownerId, owner), eq(notes.id, row.draft.noteId)));
          return note?.revision === 1
            ? { status: "ok" as const, value: row.draft }
            : { status: "conflict" as const };
        }

        const { title, content, revision } = input;
        if (row.draft.revision !== revision) {
          // Same autosave retried after a lost response.
          if (
            !input.save &&
            row.draft.revision === revision + 1 &&
            title === row.draft.title &&
            canonicalJson(content) === canonicalJson(row.draft.content)
          )
            return { status: "ok" as const, value: row.draft };
          return { status: "conflict" as const };
        }
        let value: ChatNoteDraft;
        if (input.save) {
          const at = new Date().toISOString();
          const [note] = await tx
            .insert(notes)
            .values({
              ownerId: owner,
              title,
              content,
              createdAt: at,
              updatedAt: at,
              generation: row.draft.generation,
              origin: { ...(await draftSource(tx, row.turnId)), sources: [] },
            })
            .returning();
          await saveNoteVersion(tx, note, "initial");
          await requestNoteIndex(tx, note);
          value = { status: "saved", noteId: note.id };
        } else {
          value = { ...row.draft, revision: revision + 1, title, content };
        }
        await tx
          .update(conversationMessages)
          .set({ noteDraft: value, draftSaveHash: hash })
          .where(target);
        return { status: "ok" as const, value, created: input.save };
      });
    },

    /**
     * Records how the owner's review of a proposal ended, for the chat record. It never writes
     * the note and is not evidence that anything was saved: accepted text reaches the note
     * only through the note API. A later review of the same proposal replaces the outcome.
     * Counts that do not fit the proposal's operations are refused as invalid.
     */
    async reviewNoteEdit(owner: string, id: string, messageId: string, review: NoteEditReview) {
      const input = noteEditReviewSchema.parse(review);
      const message = conversationIdSchema.parse(messageId);
      return db.transaction(async (tx) => {
        const [parent] = await tx.select().from(conversations).where(owned(owner, id));
        if (!parent) return { status: "not_found" as const };
        const proposal = and(
          eq(conversationNoteEdits.conversationId, parent.id),
          eq(conversationNoteEdits.messageId, message),
        );
        const [edit] = await tx
          .select({ operations: conversationNoteEdits.operations })
          .from(conversationNoteEdits)
          .where(proposal)
          .for("update");
        if (!edit) return { status: "not_found" as const };
        // The counts are of this proposal's own changes, and a dismissal rejected all of them.
        const total = edit.operations.length;
        if (
          input.accepted + input.rejected > total ||
          (input.status === "dismissed" && input.rejected !== total)
        )
          return { status: "invalid" as const };
        await tx
          .update(conversationNoteEdits)
          .set({ ...input, updatedAt: new Date().toISOString() })
          .where(proposal);
        const value = await readConversationMessage(tx, parent.ownerId, parent.id, message);
        return value ? { status: "saved" as const, value } : { status: "not_found" as const };
      });
    },

    async delete(owner: string, id: string) {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(conversations).where(owned(owner, id)).for("update");
        if (!row) return { status: "not_found" as const };
        await enqueueConversationCleanup(tx, owner, id);
        await tx.delete(conversations).where(owned(owner, id));
        return { status: "deleted" as const };
      });
    },
  };
}
