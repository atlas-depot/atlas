import { noteTextSchema } from "./document.ts";
import { z } from "zod";
import { draftGenerationSchema, draftProposalSchema } from "./organize.ts";
import { noteCreationIssue, noteContentSchema, noteIdSchema } from "./notes.ts";

/** The model may suggest content but never choose the note id or commit the note. */
export const chatNoteDraftInputSchema = draftProposalSchema;

// Server-authored clarification is the only completed plain reply without evidence.
export const noteClarification = "What title and content should the note have?";
// A user-supplied draft may be partial. Model output still requires both fields.
export const editableChatDraftSchema = z
  .strictObject({
    title: noteContentSchema.shape.title,
    markdown: noteTextSchema.max(100_000),
  })
  .refine(({ title, markdown }) => !!title.trim() || !!markdown.trim());
export type ChatNoteDraftInput = z.infer<typeof chatNoteDraftInputSchema>;

const fields = noteContentSchema.extend({ revision: z.number().int().positive() });
export const chatNoteDraftSchema = z.discriminatedUnion("status", [
  fields.extend({
    status: z.literal("draft"),
    generation: draftGenerationSchema.optional(),
    sourceNoteId: noteIdSchema.optional(),
  }),
  z.strictObject({ status: z.literal("saved"), noteId: noteIdSchema }),
]);
export type ChatNoteDraft = z.infer<typeof chatNoteDraftSchema>;

export const chatNoteDraftUpdateSchema = fields
  .extend({ save: z.boolean(), discard: z.literal(true).optional() })
  .refine((value) => !value.save || (!value.discard && !noteCreationIssue(value)));
export type ChatNoteDraftUpdate = z.infer<typeof chatNoteDraftUpdateSchema>;
