import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  claimCitationsSchema,
  conversationCitationInputsSchema,
  conversationIdSchema,
  conversationTextSchema,
  conversationTitleSchema,
  validClaimCitations,
} from "../../shared/conversations.ts";
import { draftSource } from "./chat-draft-source.ts";
import { draftGenerationSchema } from "../../shared/organize.ts";
import { editableChatDraftSchema, noteClarification } from "../../shared/chat-drafts.ts";
import { noteEditOperationsSchema } from "../../shared/note-edits.ts";
import { noteIdSchema } from "../../shared/notes.ts";
import { notePassageVersionSchema } from "../../shared/passages.ts";
import type { openDatabase } from "./connection.ts";
import { enqueueTurnCleanup } from "./conversation-cleanup.ts";
import { readConversationMessage } from "./conversation-messages.ts";
import {
  conversationCitations,
  conversationMessages,
  conversationNoteEdits,
  conversationResearchRequests,
  conversations,
  conversationTurns,
} from "./conversation-schema.ts";
import { notes } from "./schema.ts";
import { normalizeConversationTitle, unverifiedAnswer } from "../conversation-answer.ts";
import { sourceDependenciesSchema, mergeDependencies } from "../conversation-context.ts";
import { conversationContexts } from "./conversation-schema.ts";

type Database = ReturnType<typeof openDatabase>["db"];
export type ConversationTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export const conversationPayloadHash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function lockOwnedConversation(
  tx: ConversationTransaction,
  owner: string,
  id: string,
) {
  z.string().min(1).parse(owner);
  const [row] = await tx
    .select()
    .from(conversations)
    .where(
      and(eq(conversations.id, conversationIdSchema.parse(id)), eq(conversations.ownerId, owner)),
    )
    .for("update");
  return row;
}

const finalizationSchema = z
  .strictObject({
    status: z.enum(["completed", "no-support", "incomplete"]),
    reason: z.enum(["failed", "cancelled"]).optional(),
    text: conversationTextSchema,
    citations: conversationCitationInputsSchema.refine((citations) =>
      citations.every((citation) => !citation.deleted),
    ),
    claimCitations: claimCitationsSchema.optional(),
    expectedVersion: z.number().int().nonnegative(),
    sourceDependencies: sourceDependenciesSchema.default([]),
    provenanceComplete: z.boolean().default(false),
    title: conversationTitleSchema.optional(),
    noteDraft: editableChatDraftSchema.optional(),
    generation: draftGenerationSchema.optional(),
    /** Changes proposed for the turn's focus note, already checked against what the model read. */
    noteEdit: z
      .strictObject({
        noteId: noteIdSchema.transform((id) => id.toLowerCase()),
        baseVersion: notePassageVersionSchema,
        operations: noteEditOperationsSchema,
      })
      .optional(),
  })
  .refine((value) =>
    value.status === "incomplete"
      ? value.reason !== undefined && value.citations.length === 0
      : value.reason === undefined &&
        value.text.trim().length > 0 &&
        (value.status === "completed"
          ? value.text === noteClarification ||
            value.claimCitations !== undefined ||
            value.citations.length > 0 ||
            value.noteEdit !== undefined ||
            value.noteDraft !== undefined
          : value.citations.length === 0),
  )
  .refine((value) => value.noteEdit === undefined || value.status === "completed")
  .refine((value) => !value.noteDraft || (value.status === "completed" && !value.noteEdit))
  .refine(validClaimCitations);
type Finalization = z.input<typeof finalizationSchema>;

// Older completed answers can replay with their original payload and no claim mapping.
// New factual claims require a mapping. A proposal can stand alone.
const publicationSchema = finalizationSchema.refine(
  ({ status, text, claimCitations, noteEdit, noteDraft }) =>
    status !== "completed" ||
    text === noteClarification ||
    claimCitations !== undefined ||
    noteEdit !== undefined ||
    noteDraft !== undefined,
  { path: ["claimCitations"], message: "A completed answer must include claim citations." },
);

/** Caller owns the parent lock and, for citations, all referenced live note locks. */
export async function publishConversationAnswer(
  tx: ConversationTransaction,
  parent: typeof conversations.$inferSelect,
  turn: typeof conversationTurns.$inferSelect,
  input: Finalization,
) {
  // Stop publishes without the newer defaulted fields while finalization parses them first.
  // Normalize here so equivalent terminal retries share one payload hash.
  const data = publicationSchema.parse(input);
  const dependencies = mergeDependencies(turn.sourceDependencies, data.sourceDependencies);
  const source = data.noteDraft ? await draftSource(tx, turn.id, dependencies) : null;
  const [message] = await tx
    .insert(conversationMessages)
    .values({
      conversationId: parent.id,
      operationId: randomUUID(),
      payloadHash: conversationPayloadHash(data),
      sequence: parent.nextSequence,
      role: "assistant",
      turnId: turn.id,
      text: data.text,
      claimCitations: data.claimCitations,
      noteDraft: data.noteDraft
        ? {
            status: "draft",
            title: data.noteDraft.title,
            ...(source?.sourceNoteId && { sourceNoteId: source.sourceNoteId }),
            ...(data.generation && { generation: data.generation }),
            content: data.noteDraft.markdown,
            revision: 1,
          }
        : null,
    })
    .returning();
  if (data.citations.length)
    await tx.insert(conversationCitations).values(
      data.citations.map((citation, ordinal) => ({
        conversationId: parent.id,
        messageId: message!.id,
        ordinal,
        noteId: citation.source.kind === "web" ? null : citation.source.noteId,
        source: citation.source,
        excerpt: citation.excerpt,
        deleted: false,
      })),
    );
  // Stored beside the answer so history and a reload show it. Nothing here touches the note.
  if (data.noteEdit)
    await tx.insert(conversationNoteEdits).values({
      messageId: message!.id,
      conversationId: parent.id,
      noteId: data.noteEdit.noteId,
      baseVersion: data.noteEdit.baseVersion,
      operations: data.noteEdit.operations,
    });
  await tx
    .update(conversationTurns)
    .set({
      status: data.status,
      reason: data.reason ?? null,
      runningText: null,
      sourceDependencies: dependencies,
      provenanceComplete: data.provenanceComplete,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(conversationTurns.id, turn.id));
  // The model is asked to name a conversation in its first answer and may leave the name
  // out. The first question then names it. Kept out of the payload, so a retried
  // publication hashes the same with or without the fallback.
  let title = data.title;
  if (title === undefined && parent.title === null) {
    const [question] = await tx
      .select({ text: conversationMessages.text })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.conversationId, parent.id),
          eq(conversationMessages.role, "user"),
        ),
      )
      .orderBy(conversationMessages.sequence)
      .limit(1);
    title = normalizeConversationTitle(question?.text);
  }
  await tx
    .update(conversations)
    .set({
      nextSequence: parent.nextSequence + 1,
      updatedAt: new Date().toISOString(),
      // The first name wins; later turns never rename the conversation.
      ...(title !== undefined && {
        title: sql`coalesce(${conversations.title}, ${title})`,
      }),
    })
    .where(eq(conversations.id, parent.id));
  await tx
    .update(conversationResearchRequests)
    .set({
      status: "cancelled",
      proposedQuery: null,
      decidedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(conversationResearchRequests.turnId, turn.id),
        inArray(conversationResearchRequests.status, ["pending", "approved", "started"]),
      ),
    );
  // Only running attempts need a replayable prompt snapshot. Lineage stays on the turn,
  // and the replaceable summary checkpoint is independent of this transient content.
  await tx.delete(conversationContexts).where(eq(conversationContexts.turnId, turn.id));
  return (await readConversationMessage(tx, parent.ownerId, parent.id, message!.id))!;
}

export function finalizeConversationTurn(db: ReturnType<typeof openDatabase>["db"]) {
  return async (owner: string, conversationId: string, turnId: string, value: Finalization) => {
    const input = finalizationSchema.parse(value);
    const id = conversationIdSchema.parse(turnId);
    return db.transaction(async (tx) => {
      const [snapshot] = await tx
        .select({ sources: conversationTurns.sourceDependencies })
        .from(conversationTurns)
        .innerJoin(conversations, eq(conversations.id, conversationTurns.conversationId))
        .where(
          and(
            eq(conversationTurns.id, id),
            eq(conversations.id, conversationId),
            eq(conversations.ownerId, owner),
          ),
        );
      const dependencies = mergeDependencies(snapshot?.sources ?? [], input.sourceDependencies);
      // Notes precede the conversation lock, matching note deletion/redaction order.
      let sourcesAvailable = true;
      const sourceIds = [
        ...new Set([
          ...input.citations.flatMap((citation) =>
            citation.source.kind === "web" ? [] : [citation.source.noteId.toLowerCase()],
          ),
          ...dependencies.map((source) => source.noteId),
          // A proposal is published only for a note this owner still has.
          ...(input.noteEdit ? [input.noteEdit.noteId] : []),
        ]),
      ].sort();
      for (const noteId of sourceIds) {
        const [note] = await tx
          .select({ id: notes.id })
          .from(notes)
          .where(and(eq(notes.id, noteId), eq(notes.ownerId, owner)))
          .for("share");
        if (!note) sourcesAvailable = false;
      }
      const parent = await lockOwnedConversation(tx, owner, conversationId);
      if (!parent) return { status: "not_found" as const };
      const [turn] = await tx
        .select()
        .from(conversationTurns)
        .where(and(eq(conversationTurns.id, id), eq(conversationTurns.conversationId, parent.id)));
      if (!turn) return { status: "not_found" as const };
      if (turn.status !== "running") {
        const [message] = await tx
          .select()
          .from(conversationMessages)
          .where(eq(conversationMessages.turnId, turn.id));
        return message?.payloadHash === conversationPayloadHash(input)
          ? {
              status: "saved" as const,
              value: (await readConversationMessage(tx, parent.ownerId, parent.id, message.id))!,
            }
          : { status: "conflict" as const };
      }
      if (turn.checkpointVersion !== input.expectedVersion) return { status: "conflict" as const };
      if (
        turn.sourceDependencies.some(
          (source) =>
            !dependencies.some(
              (locked) => locked.noteId === source.noteId && locked.version === source.version,
            ),
        )
      )
        return { status: "conflict" as const };
      const [context] = await tx
        .select({ state: conversationContexts.state })
        .from(conversationContexts)
        .where(eq(conversationContexts.turnId, turn.id));
      if (context?.state === "recovery") sourcesAvailable = false;
      if (!sourcesAvailable) {
        await tx
          .update(conversationTurns)
          .set({
            contextRecovery: sql`coalesce(${conversationTurns.contextRecovery}, 'source_changed')`,
          })
          .where(eq(conversationTurns.id, turn.id));
        // Recovery pauses the queue like Stop, so it stays visible until the user acts.
        await tx
          .update(conversations)
          .set({ queuePaused: true })
          .where(eq(conversations.id, parent.id));
        // Losing a source invalidates the whole cited answer. Interrupted operations
        // and invalidated proposals still need the existing recovery flow.
        await publishConversationAnswer(
          tx,
          parent,
          turn,
          input.citations.length && !input.noteDraft && !input.noteEdit
            ? unverifiedAnswer(turn.checkpointVersion)
            : {
                status: "incomplete",
                reason: "failed",
                text: "",
                citations: [],
                expectedVersion: turn.checkpointVersion,
              },
        );
        await enqueueTurnCleanup(tx, owner, turn);
        return { status: "source_unavailable" as const };
      }
      const message = await publishConversationAnswer(tx, parent, turn, input);
      // Every terminal attempt leaves a runtime session that must be retired.
      await enqueueTurnCleanup(tx, owner, turn);
      return { status: "saved" as const, value: message };
    });
  };
}
