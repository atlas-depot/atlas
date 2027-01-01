import { z } from "zod";
import { chatNoteDraftSchema } from "./chat-drafts.ts";
import { noteTextSchema } from "./document.ts";
import { answerEvidenceSourceSchema } from "./evidence.ts";
import { noteEditProposalSchema, noteSelectionSchema } from "./note-edits.ts";

export const conversationIdSchema = z.uuid().transform((value) => value.toLowerCase());
export const conversationOperationKeySchema = conversationIdSchema;
export const conversationInputIdsSchema = z
  .array(conversationIdSchema)
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length);
export const createConversationSchema = z.strictObject({});
/** All conversation text bounds use UTF-16 code units, preserving valid source text. */
export const conversationTextSchema = noteTextSchema.refine((value) => value.length <= 100_000);
const citationFieldsSchema = z.strictObject({
  source: answerEvidenceSourceSchema,
  excerpt: noteTextSchema.refine((value) => value.length > 0 && value.length <= 1_000).nullable(),
  deleted: z.boolean(),
});
type CitationFields = z.infer<typeof citationFieldsSchema>;
function validateCitation(citation: CitationFields, ctx: z.RefinementCtx) {
  if (citation.source.kind === "web") {
    if (citation.deleted || citation.excerpt === null)
      ctx.addIssue({ code: "custom", message: "Web citations must retain their excerpt." });
  } else if (citation.deleted !== (citation.excerpt === null)) {
    ctx.addIssue({ code: "custom", message: "Deleted note citations cannot retain excerpts." });
  }
}
export const conversationCitationInputSchema = citationFieldsSchema.superRefine(validateCitation);
export const conversationCitationSchema = z
  .strictObject({ ...citationFieldsSchema.shape, stale: z.boolean() })
  .superRefine((citation, ctx) => {
    validateCitation(citation, ctx);
    if (citation.source.kind === "web" && citation.stale)
      ctx.addIssue({ code: "custom", message: "Web citations do not use note staleness." });
  });
const maximumCitations = 100;
export const conversationCitationInputsSchema = z
  .array(conversationCitationInputSchema)
  .max(maximumCitations);
const conversationCitationsSchema = z.array(conversationCitationSchema).max(maximumCitations);
export const claimCitationsSchema = z
  .array(
    z
      .strictObject({
        start: z.number().int().nonnegative(),
        end: z.number().int().positive().max(100_000),
        citationIndexes: z
          .array(
            z
              .number()
              .int()
              .min(0)
              .max(maximumCitations - 1),
          )
          .max(maximumCitations),
        basis: z.literal("general-knowledge").optional(),
      })
      .refine(({ basis, citationIndexes }) =>
        basis === "general-knowledge" ? citationIndexes.length === 0 : citationIndexes.length > 0,
      ),
  )
  .min(1)
  .max(100);
export type ClaimCitations = z.infer<typeof claimCitationsSchema>;

export function validClaimCitations({
  status,
  text,
  citations,
  claimCitations,
}: {
  status: string;
  text: string;
  citations: readonly unknown[];
  claimCitations?: ClaimCitations;
}) {
  if (!claimCitations) return true; // Existing history has no inline mapping.
  if (status !== "completed") return false;
  const used = new Set<number>();
  let previousEnd = 0;
  for (const { start, end, citationIndexes } of claimCitations) {
    if (
      start !== (previousEnd === 0 ? 0 : previousEnd + 2) ||
      (previousEnd !== 0 && text.slice(previousEnd, start) !== "\n\n") ||
      end <= start ||
      end > text.length ||
      !noteTextSchema.safeParse(text.slice(start, end)).success ||
      !text.slice(start, end).trim() ||
      new Set(citationIndexes).size !== citationIndexes.length
    )
      return false;
    for (const index of citationIndexes) {
      if (index >= citations.length) return false;
      used.add(index);
    }
    previousEnd = end;
  }
  return (
    used.size === citations.length &&
    (previousEnd === text.length || text.slice(previousEnd, previousEnd + 2) === "\n\n")
  );
}
/** A short model-generated label. Single line, so it cannot smuggle layout into lists. */
export const conversationTitleSchema = z
  .string()
  .min(1)
  .max(80)
  .refine((title) => title === title.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(title));
export const conversationSchema = z.strictObject({
  id: conversationIdSchema,
  /** Null until the first answer names the conversation. Clients fall back to the date. */
  title: conversationTitleSchema.nullable().default(null),
  queuePaused: z.boolean(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
const messageFields = {
  id: conversationIdSchema,
  sequence: z.number().int().positive(),
  text: conversationTextSchema,
  createdAt: z.iso.datetime(),
};
export const conversationMessageSchema = z.discriminatedUnion("role", [
  z.strictObject({
    ...messageFields,
    role: z.literal("user"),
    deliveryPolicy: z.enum(["queue", "steer"]),
  }),
  z
    .strictObject({
      ...messageFields,
      role: z.literal("assistant"),
      turnId: conversationIdSchema,
      status: z.enum(["completed", "no-support", "incomplete"]),
      reason: z.enum(["failed", "cancelled"]).nullable(),
      inputIds: conversationInputIdsSchema,
      citations: conversationCitationsSchema,
      claimCitations: claimCitationsSchema.optional(),
      /** Changes proposed for a note, reviewed block by block in that note. Never applied here. */
      noteEdit: noteEditProposalSchema.optional(),
      noteDraft: chatNoteDraftSchema.optional(),
    })
    .refine((message) => (message.status === "incomplete") === (message.reason !== null))
    .refine((message) => message.noteEdit === undefined || message.status === "completed")
    .refine(
      (message) => !message.noteDraft || (message.status === "completed" && !message.noteEdit),
    )
    .refine(validClaimCitations),
]);
export const activeConversationTurnSchema = z.strictObject({
  id: conversationIdSchema,
  status: z.literal("running"),
  text: conversationTextSchema,
  checkpointVersion: z.number().int().nonnegative(),
  inputIds: conversationInputIdsSchema,
});
export const conversationRecoveryReasonSchema = z.enum([
  "history_unavailable",
  "context_budget",
  "summary_failed",
  "source_changed",
  "runtime_expired",
]);
export const conversationReadSchema = z.strictObject({
  conversation: conversationSchema,
  activeTurn: activeConversationTurnSchema.nullable(),
  recovery: z
    .strictObject({
      turnId: conversationIdSchema,
      reason: conversationRecoveryReasonSchema,
    })
    .nullable()
    .default(null),
});
export const conversationListSchema = z.strictObject({
  conversations: z.array(conversationSchema),
  nextCursor: z.string().nullable(),
});
export const conversationHistorySchema = z.strictObject({
  messages: z.array(conversationMessageSchema),
  nextCursor: z.string().nullable(),
});
export const conversationDeliveryPolicySchema = z.enum(["queue", "steer"]);
/** One accepted user input. `steer` redirects a running answer, `queue` waits for it. */
export const sendConversationMessageSchema = z
  .strictObject({
    text: conversationTextSchema.refine((text) => text.trim().length > 0),
    policy: conversationDeliveryPolicySchema.default("queue"),
    /** The note open beside chat when the message was sent; its evidence leads the answer. */
    focusNoteId: z.uuid().optional(),
    /** Blocks selected in that note: a requested change may touch only these. */
    selection: noteSelectionSchema.optional(),
  })
  .refine((input) => input.selection === undefined || input.focusNoteId !== undefined);
export const conversationSendSchema = z.strictObject({
  message: conversationMessageSchema,
  conversation: conversationSchema,
  activeTurn: activeConversationTurnSchema.nullable(),
  recovery: conversationReadSchema.shape.recovery,
});
/**
 * One event of `GET /api/conversations/:id/stream`. A preview is the running turn's live
 * model text, relayed without being stored; the published answer replaces it. Offset 0 replaces the preview, any other
 * offset continues it at that length.
 */
export const conversationStreamPreviewSchema = z.strictObject({
  turnId: conversationIdSchema,
  offset: z.number().int().nonnegative().max(100_000),
  text: z.string().max(100_000),
});
/** finished: read the stored answer. idle: no answer is running. closed: the relay stopped early. */
export const conversationStreamEndSchema = z.strictObject({
  reason: z.enum(["finished", "idle", "closed"]),
});
export const conversationPageSchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(512).optional(),
});
export type Conversation = z.infer<typeof conversationSchema>;
export type ConversationMessage = z.infer<typeof conversationMessageSchema>;
export type ConversationCitation = z.infer<typeof conversationCitationSchema>;
export type ConversationRead = z.infer<typeof conversationReadSchema>;
export type ConversationList = z.infer<typeof conversationListSchema>;
export type ConversationHistory = z.infer<typeof conversationHistorySchema>;
export type ConversationSend = z.infer<typeof conversationSendSchema>;
export type ConversationPage = z.infer<typeof conversationPageSchema>;
export type ConversationStreamPreview = z.infer<typeof conversationStreamPreviewSchema>;
export type ConversationStreamEndReason = z.infer<typeof conversationStreamEndSchema>["reason"];
