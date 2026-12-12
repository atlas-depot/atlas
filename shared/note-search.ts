import { z } from "zod";
import { noteTextSchema } from "./document.ts";
import { notePassageSourceSchema } from "./passages.ts";

export const searchQuerySchema = noteTextSchema.trim().min(1).max(500);

export const noteSearchRequestSchema = z.strictObject({
  query: searchQuerySchema,
  limit: z.number().int().min(1).max(10).optional(),
  /** "instant" is the lexical ranking alone, cheap enough to run while the user types. */
  mode: z.enum(["instant", "full"]).optional(),
});

export const noteSearchResponseSchema = z.strictObject({
  candidates: z
    .array(
      z.strictObject({
        text: z.string().min(1).max(100_000),
        source: notePassageSourceSchema,
        /** Cosine similarity when semantically ranked, not confidence the question is answered. */
        score: z.number().finite().nullable(),
        /** Lexical matches contain a query term; semantic-only matches may not. */
        match: z.enum(["lexical", "semantic", "both"]),
      }),
    )
    .max(10),
  /** Whether meaning-based ranking contributed, so the UI can say when it did not. */
  semantic: z.enum(["included", "skipped", "unavailable"]),
  coverage: z.strictObject({
    ready: z.number().int().min(0),
    pending: z.number().int().min(0),
    failed: z.number().int().min(0),
  }),
});

export type NoteSearchResponse = z.infer<typeof noteSearchResponseSchema>;
