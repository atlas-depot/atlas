import { z } from "zod";
import { documentContentSchema } from "./document.ts";
import { ifMatchSchema } from "./http.ts";
import { organizerOriginalSchema } from "./notes.ts";
import { draftGenerationSchema, generatedDraftSchema } from "./organize.ts";

/** How many generated versions one note keeps. Older versions are pruned on publish. */
export const ENHANCEMENT_VERSION_LIMIT = 10;

/** The AI layer of a note. Model output only; the user's own text stays in the note. */
export const noteEnhancementSchema = z.strictObject({
  noteId: z.uuid(),
  version: z.number().int().positive(),
  etag: ifMatchSchema,
  content: documentContentSchema,
  /** The note revision this version was generated from. */
  basedOnRevision: z.number().int().positive(),
  /** The note changed after this version was generated. */
  stale: z.boolean(),
  sources: generatedDraftSchema.shape.sources,
  generation: draftGenerationSchema.optional(),
  original: organizerOriginalSchema.optional(),
  editedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type NoteEnhancement = z.infer<typeof noteEnhancementSchema>;

export const noteEnhancementVersionSchema = z.strictObject({
  version: z.number().int().positive(),
  editedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

/** The current version and the retained history, newest first. */
export const noteEnhancementsSchema = z.strictObject({
  current: noteEnhancementSchema.nullable(),
  versions: z.array(noteEnhancementVersionSchema),
});
export type NoteEnhancements = z.infer<typeof noteEnhancementsSchema>;

export const updateNoteEnhancementSchema = z.strictObject({ content: documentContentSchema });
