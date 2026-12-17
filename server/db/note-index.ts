import { and, eq, inArray, isNull, not, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { EMBEDDING_FINGERPRINT, embeddingVectorSchema } from "../../shared/embedding.ts";
import { notePassageProjectionSchema } from "../../shared/passages.ts";
import { noteIdSchema } from "../../shared/notes.ts";
import { indexClaimSchema, type IndexClaim } from "../../shared/index-jobs.ts";
import type { openDatabase } from "./connection.ts";
import { hashEmbeddingInput } from "../embedding-input.ts";
import { passageVector, passageVectorJoin } from "./passage-embedding.ts";
import { noteEmbeddings, noteIndexes, noteIndexIntents, notePassages, notes } from "./schema.ts";

type Database = ReturnType<typeof openDatabase>["db"];
// pgvector's negative inner product must be finite and strictly negative
// for a nonzero, usable float32 vector. Keep the 1,536 floats in PostgreSQL.
const negativeNorm = sql`(${noteEmbeddings.embedding} <#> ${noteEmbeddings.embedding})`;
const validEmbedding = sql`(${negativeNorm} > '-Infinity'::float8 AND ${negativeNorm} < 0)`;
const publicationSchema = z
  .strictObject({
    noteId: noteIdSchema,
    revision: z.number().int().positive().max(2_147_483_647),
    fingerprint: z.literal(EMBEDDING_FINGERPRINT),
    projection: notePassageProjectionSchema.refine(
      (value) => value.status === "complete" || value.status === "empty",
      "Only complete or empty projections can be published.",
    ),
    // A null entry references the existing vector for that passage's input hash.
    embeddings: z.array(embeddingVectorSchema.nullable()).max(1_000),
  })
  .superRefine((value, ctx) => {
    if (value.projection.passages.length !== value.embeddings.length) {
      ctx.addIssue({ code: "custom", message: "Each passage requires one embedding." });
    }
    const version = JSON.stringify(`${value.noteId}:${value.revision}`);
    if (
      value.projection.passages.some(
        ({ source }) => source.noteId !== value.noteId || source.version !== version,
      )
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Passages must reference the indexed note revision.",
      });
    }
  });

/** Service-only publication boundary. ownerId must come from a verified job/source identity. */
export function createNoteIndexStore(db: Database) {
  return {
    // A left join distinguishes a cold cache from a superseded job. The latter
    // must stop before spending on a provider call. No locks span that call.
    async readReusable(ownerId: string, claim: IndexClaim, runId: string, hashes: string[]) {
      const owner = z.string().min(1).parse(ownerId);
      const target = indexClaimSchema.parse(claim);
      const run = z.string().min(1).max(500).parse(runId);
      const inputs = z
        .array(z.string().regex(/^[a-f0-9]{64}$/))
        .max(1_000)
        .parse(hashes);
      const rows = await db
        .select({ inputHash: noteEmbeddings.inputHash })
        .from(notes)
        .innerJoin(noteIndexIntents, eq(notes.id, noteIndexIntents.noteId))
        .leftJoin(
          noteEmbeddings,
          and(
            eq(notes.id, noteEmbeddings.noteId),
            inArray(noteEmbeddings.inputHash, inputs),
            validEmbedding,
          ),
        )
        .where(
          and(
            eq(notes.ownerId, owner),
            eq(notes.id, target.noteId),
            eq(notes.revision, target.revision),
            eq(noteIndexIntents.revision, target.revision),
            eq(noteIndexIntents.fingerprint, target.fingerprint),
            eq(noteIndexIntents.claimToken, target.token),
            eq(noteIndexIntents.runtimeUrl, target.runtimeUrl),
            eq(noteIndexIntents.runId, run),
            isNull(noteIndexIntents.failureCode),
          ),
        );
      if (!rows.length) return null;
      return new Set(rows.flatMap(({ inputHash }) => (inputHash ? [inputHash] : [])));
    },
    async publish(
      ownerId: string,
      input: unknown,
      job: { claim: IndexClaim; runId: string },
    ): Promise<"published" | "already_ready" | "stale" | "unavailable"> {
      const owner = z.string().min(1).parse(ownerId);
      const data = publicationSchema.parse(input);
      const claim = indexClaimSchema.parse(job.claim);
      const runId = z.string().min(1).max(500).parse(job.runId);
      if (
        data.noteId !== claim.noteId ||
        data.revision !== claim.revision ||
        data.fingerprint !== claim.fingerprint
      )
        return "stale";
      const hashes = data.projection.passages.map(({ text }) => hashEmbeddingInput(text));
      const unique = new Map(hashes.map((hash, i) => [hash, data.embeddings[i]]));
      const retained: string[] = [];
      const fresh: (typeof noteEmbeddings.$inferInsert)[] = [];
      for (const [inputHash, embedding] of unique) {
        if (embedding === null) retained.push(inputHash);
        else fresh.push({ noteId: data.noteId, inputHash, embedding });
      }
      return db.transaction(async (tx) => {
        // Source writers take this same lock before invalidating or removing derived content.
        const [note] = await tx
          .select({ id: notes.id, revision: notes.revision })
          .from(notes)
          .where(and(eq(notes.id, data.noteId), eq(notes.ownerId, owner)))
          .for("update");
        if (!note) return "unavailable";
        if (note.revision !== data.revision) return "stale";
        const [existing] = await tx
          .select()
          .from(noteIndexes)
          .where(eq(noteIndexes.noteId, note.id));
        if (existing?.revision === data.revision && existing.fingerprint === data.fingerprint) {
          return "already_ready";
        }
        const [intent] = await tx
          .select()
          .from(noteIndexIntents)
          .where(eq(noteIndexIntents.noteId, note.id));
        if (
          intent?.revision !== data.revision ||
          intent.fingerprint !== claim.fingerprint ||
          intent.claimToken !== claim.token ||
          intent.runId !== runId ||
          intent.runtimeUrl !== claim.runtimeUrl ||
          intent.failureCode !== null
        )
          return "stale";
        if (existing) await tx.delete(noteIndexes).where(eq(noteIndexes.noteId, note.id));
        // Keep only validated hits from this publication. An empty projection clears
        // everything. Any missing hit fails the passage FK and rolls back all writes.
        await tx
          .delete(noteEmbeddings)
          .where(
            and(
              eq(noteEmbeddings.noteId, note.id),
              or(notInArray(noteEmbeddings.inputHash, retained), not(validEmbedding)),
            ),
          );
        for (let start = 0; start < fresh.length; start += 50) {
          await tx.insert(noteEmbeddings).values(fresh.slice(start, start + 50));
        }
        await tx
          .insert(noteIndexes)
          .values({ noteId: note.id, revision: data.revision, fingerprint: data.fingerprint });
        // Bound statement size even when a projection contains the maximum 1,000 passages.
        for (let start = 0; start < data.projection.passages.length; start += 50) {
          await tx.insert(notePassages).values(
            data.projection.passages.slice(start, start + 50).map((passage, offset) => ({
              noteId: note.id,
              ordinal: start + offset,
              text: passage.text,
              source: passage.source,
              inputHash: hashes[start + offset],
            })),
          );
        }
        await tx
          .delete(noteIndexIntents)
          .where(
            and(eq(noteIndexIntents.noteId, note.id), eq(noteIndexIntents.revision, data.revision)),
          );
        return "published";
      });
    },

    async readCurrent(ownerId: string, noteId: string) {
      const owner = z.string().min(1).parse(ownerId);
      const id = noteIdSchema.parse(noteId);
      return db.transaction(async (tx) => {
        // Keep the source stable across metadata and passage reads, including an empty index.
        const [note] = await tx
          .select({ revision: notes.revision })
          .from(notes)
          .where(and(eq(notes.id, id), eq(notes.ownerId, owner)))
          .for("share");
        if (!note) return undefined;
        const [index] = await tx
          .select()
          .from(noteIndexes)
          .where(
            and(
              eq(noteIndexes.noteId, id),
              eq(noteIndexes.revision, note.revision),
              eq(noteIndexes.fingerprint, EMBEDDING_FINGERPRINT),
            ),
          );
        if (!index) return undefined;
        const passages = await tx
          .select({
            text: notePassages.text,
            source: notePassages.source,
            embedding: passageVector,
          })
          .from(notePassages)
          .leftJoin(noteEmbeddings, passageVectorJoin)
          .where(eq(notePassages.noteId, id))
          .orderBy(notePassages.ordinal);
        return { revision: index.revision, fingerprint: index.fingerprint, passages };
      });
    },
  };
}
