import { and, eq, sql } from "drizzle-orm";
import { noteEmbeddings, notePassages } from "./schema.ts";

// Callers start from current passages, never from retained vectors. A composite
// foreign key prevents a matching hash from another note supplying a vector.
export const passageVectorJoin = and(
  eq(noteEmbeddings.noteId, notePassages.noteId),
  eq(noteEmbeddings.inputHash, notePassages.inputHash),
);
export const passageVector =
  sql`coalesce(${notePassages.embedding}, ${noteEmbeddings.embedding})`.mapWith(
    noteEmbeddings.embedding,
  );
