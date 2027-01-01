import { z } from "zod";
import { draftGenerationSchema, draftProposalSchema } from "./organize.ts";
import { noteContentSchema, noteIdSchema } from "./notes.ts";

/** The model may suggest content but never choose the note id or commit the note. */
export const chatNoteDraftInputSchema = draftProposalSchema;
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
  .refine((value) => !(value.discard && value.save));
export type ChatNoteDraftUpdate = z.infer<typeof chatNoteDraftUpdateSchema>;
