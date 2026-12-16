import { z } from "zod";
import { blockIdSchema, noteTextSchema } from "./document.ts";
import { noteIdSchema } from "./notes.ts";
import { notePassageVersionSchema } from "./passages.ts";

/** Bounds of one proposal. All text limits use UTF-16 code units. */
export const NOTE_EDIT_LIMITS = {
  operations: 20,
  markdown: 8_000,
  totalMarkdown: 24_000,
  summary: 1_000,
  selectionBlocks: 50,
} as const;

const markdownSchema = noteTextSchema.refine(
  (value) => value.trim().length > 0 && value.length <= NOTE_EDIT_LIMITS.markdown,
);

/**
 * One proposed change to a top-level block. Text is Markdown: the editor parses it into its own
 * block schema when the change is reviewed, and the saved note still passes note validation.
 */
export const noteEditOperationSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("replace"), blockId: blockIdSchema, markdown: markdownSchema }),
  z.strictObject({
    op: z.literal("insertAfter"),
    /** Null places the text at the start of the note. */
    blockId: blockIdSchema.nullable(),
    markdown: markdownSchema,
  }),
  /** Places the text at the end of the note, for notes whose last block the model did not read. */
  z.strictObject({ op: z.literal("append"), markdown: markdownSchema }),
  z.strictObject({ op: z.literal("delete"), blockId: blockIdSchema }),
]);
export type NoteEditOperation = z.infer<typeof noteEditOperationSchema>;

/** The block an operation names, or null for the start and the end of the note. */
export function noteEditTarget(operation: NoteEditOperation): string | null {
  return operation.op === "append" ? null : operation.blockId;
}

/**
 * Stable identity of one change within a proposal, also its review key in the editor. The start
 * of the note has a key without a colon, so no block ID, not even "start", can collide with it.
 */
export function noteEditChangeId(operation: NoteEditOperation): string {
  if (operation.op === "append") return "append:end";
  return operation.blockId === null ? "start" : `${operation.op}:${operation.blockId}`;
}

export const noteEditOperationsSchema = z
  .array(noteEditOperationSchema)
  .min(1)
  .max(NOTE_EDIT_LIMITS.operations)
  .superRefine((operations, ctx) => {
    const seen = new Set<string>();
    const rewritten = new Set<string>();
    let length = 0;
    for (const operation of operations) {
      const id = noteEditChangeId(operation);
      // One block is replaced or deleted once: two rewrites of it cannot both apply.
      const rewrite =
        operation.op === "replace" || operation.op === "delete" ? operation.blockId : null;
      if (seen.has(id) || (rewrite !== null && rewritten.has(rewrite))) {
        ctx.addIssue({ code: "custom", message: "A block can be changed once per proposal." });
        return;
      }
      seen.add(id);
      if (rewrite !== null) rewritten.add(rewrite);
      if (operation.op !== "delete") length += operation.markdown.length;
    }
    if (length > NOTE_EDIT_LIMITS.totalMarkdown)
      ctx.addIssue({ code: "custom", message: "The proposal text is too long." });
  });

/** The model's short description of a proposal, shown as the chat answer. */
export const noteEditSummarySchema = noteTextSchema.refine(
  (value) => value.trim().length > 0 && value.length <= NOTE_EDIT_LIMITS.summary,
);

const reviewCount = z.number().int().min(0).max(NOTE_EDIT_LIMITS.operations);

/**
 * A proposal as stored with its assistant message. `pending` can still be reviewed in the note,
 * `stale` means the note is no longer at `baseVersion`, and the counts are the client's record of
 * a finished review. None of this writes the note: accepted text is saved by the owner through
 * the note API with If-Match.
 */
export const noteEditProposalSchema = z.strictObject({
  noteId: noteIdSchema,
  /** The note's strong ETag when the model read it. */
  baseVersion: notePassageVersionSchema,
  operations: noteEditOperationsSchema,
  state: z.enum(["pending", "applied", "dismissed", "stale"]),
  accepted: reviewCount,
  rejected: reviewCount,
});
export type NoteEditProposal = z.infer<typeof noteEditProposalSchema>;

/**
 * The outcome of a review, for the chat record only. It grants and proves nothing. `applied`
 * means at least one change was accepted, `dismissed` that every change was rejected, and
 * `pending` reopens a review whose accepted changes were all undone.
 */
export const noteEditReviewSchema = z
  .strictObject({
    status: z.enum(["pending", "applied", "dismissed"]),
    accepted: reviewCount,
    rejected: reviewCount,
  })
  .refine(
    ({ status, accepted, rejected }) =>
      accepted + rejected <= NOTE_EDIT_LIMITS.operations &&
      (status === "applied") === accepted > 0 &&
      (status !== "pending" || rejected === 0),
  );
export type NoteEditReview = z.infer<typeof noteEditReviewSchema>;

/** Top-level blocks the user selected in the open note, as the scope of a requested change. */
export const noteSelectionSchema = z.strictObject({
  blockIds: z
    .array(blockIdSchema)
    .min(1)
    .max(NOTE_EDIT_LIMITS.selectionBlocks)
    .refine((ids) => new Set(ids).size === ids.length),
});
export type NoteSelection = z.infer<typeof noteSelectionSchema>;
