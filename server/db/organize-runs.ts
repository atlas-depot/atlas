import { createHash } from "node:crypto";
import { and, count, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { noteIdSchema, type OrganizerOriginal } from "../../shared/notes.ts";
import { canonicalJson, organizerContent } from "../../shared/document.ts";
import { organizeInputSchema, type OrganizeInput } from "../../shared/organize-input.ts";
import {
  clarificationSchema,
  editableDraftSchema,
  type OrganizeRunState as PublicOrganizeRunState,
} from "../../shared/organize.ts";
import { organizeUsageSchema, type OrganizeUsage } from "../organize-note.ts";
import type { openDatabase } from "./connection.ts";
import { noteTag, storedNote, type StoredNote } from "./notes.ts";
import { createNoteDraftStore } from "./note-drafts.ts";
import { createNoteEnhancementStore } from "./note-enhancements.ts";
import {
  failedOrganizeRequests,
  noteDrafts,
  notes,
  organizeRuns,
  organizeStartRequests,
} from "./schema.ts";

type Database = ReturnType<typeof openDatabase>["db"];
type Row = typeof organizeRuns.$inferSelect;

const ownerSchema = z.string().min(1);
const runtimeUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return (
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  );
});
const terminalSchema = z.union([
  z.strictObject({ status: z.literal("failed"), reason: z.literal("missing_input") }),
  z.strictObject({ status: z.enum(["not_found", "cancelled", "expired"]) }),
  z.strictObject({
    status: z.literal("failed"),
    reason: z.enum(["read_failed", "generation_failed", "invalid_draft"]),
  }),
]);
export type RunTerminalState = z.infer<typeof terminalSchema>;
const stateSchema = z.union([
  clarificationSchema,
  z.strictObject({
    status: z.literal("draft"),
    draft: editableDraftSchema,
    source: z
      .strictObject({
        noteId: noteIdSchema,
        revision: z.number().int().positive(),
        stale: z.boolean(),
      })
      .nullable(),
  }),
  z.strictObject({
    status: z.literal("running"),
    phase: z.enum(["starting", "researching", "writing"]),
    phaseStartedAt: z.number().int().nonnegative().safe().optional(),
    lastProgressAt: z.number().int().nonnegative().safe().optional(),
    stalled: z.boolean().optional(),
  }),
  z.strictObject({ status: z.literal("not_found") }),
  z.strictObject({ status: z.enum(["cancelled", "cleaning", "expired"]) }),
  z.strictObject({
    status: z.literal("failed"),
    reason: z.enum(["cleanup_failed", "read_failed", "generation_failed", "invalid_draft"]),
  }),
]);
/** The one definition of a run's state. Services and the table column use this type. */
export type OrganizeRunState = z.infer<typeof stateSchema>;

type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
/**
 * Compile-time drift check against the public projection in shared/organize.ts.
 * Only not_found is private: routes answer it with 404 instead of a run body.
 */
export type OrganizeRunStateContract = Expect<
  MutuallyAssignable<Exclude<OrganizeRunState, { status: "not_found" }>, PublicOrganizeRunState>
>;
const inputSchema = z
  .union([
    z.strictObject({ title: z.string(), content: z.string(), instruction: z.string().optional() }),
    z.strictObject({ request: z.string() }),
  ])
  .nullable();
const runtimeSchema = z
  .strictObject({ sessionId: z.string().min(1), deliveryId: z.string().min(1).nullable() })
  .nullable();

export type OrganizeRunRecord = {
  runId: string;
  ownerId: string;
  noteId: string | null;
  sourceRevision: number | null;
  runtimeUrl: string;
  input: z.infer<typeof inputSchema>;
  runtime: z.infer<typeof runtimeSchema>;
  state: OrganizeRunState;
  usage: OrganizeUsage | null;
  active: boolean;
  cleanupTarget: RunTerminalState | null;
  expiresAt: number | null;
  updatedAt: number;
};

function fromRow(row: Row): OrganizeRunRecord {
  return {
    runId: row.id,
    ownerId: row.ownerId,
    noteId: row.noteId,
    sourceRevision: row.sourceRevision,
    runtimeUrl: runtimeUrlSchema.parse(row.runtimeUrl),
    input: inputSchema.parse(row.input),
    runtime: runtimeSchema.parse(row.runtime),
    state: stateSchema.parse(row.state),
    usage: organizeUsageSchema.nullable().parse(row.usage),
    active: row.active,
    cleanupTarget: terminalSchema.nullable().parse(row.cleanupTarget),
    expiresAt: row.expiresAt === null ? null : Date.parse(row.expiresAt),
    updatedAt: Date.parse(row.updatedAt),
  };
}

/** Paid organize runs one account may hold at once, across all of its notes. */
export const MAX_ACTIVE_RUNS_PER_OWNER = 3;

export type OrganizeClaimFailure = "stale" | "unresolved" | "limit" | "key_conflict";

export class OrganizeClaimError extends Error {
  readonly reason: OrganizeClaimFailure;
  constructor(reason: OrganizeClaimFailure) {
    super("Organizer precondition failed.");
    this.reason = reason;
  }
}

/** Only trusted backend identity reaches this store. Runtime IDs never leave the backend. */
export function createOrganizeRunStore(db: Database) {
  return {
    drafts: createNoteDraftStore(db),
    enhancements: createNoteEnhancementStore(db),
    async listActive(ownerId: string) {
      return db
        .select({ runId: organizeRuns.id, noteId: organizeRuns.noteId })
        .from(organizeRuns)
        .where(
          and(eq(organizeRuns.ownerId, ownerSchema.parse(ownerId)), eq(organizeRuns.active, true)),
        );
    },
    async listRecoverable(this: void, owner: string) {
      const rows = await db
        .select({
          runId: failedOrganizeRequests.runId,
          expiresAt: failedOrganizeRequests.expiresAt,
        })
        .from(failedOrganizeRequests)
        .where(
          and(
            eq(failedOrganizeRequests.ownerId, owner),
            gt(failedOrganizeRequests.expiresAt, sql`clock_timestamp()`),
          ),
        )
        .orderBy(failedOrganizeRequests.expiresAt, failedOrganizeRequests.runId);
      return rows.map((row) => ({ ...row, expiresAt: new Date(row.expiresAt).toISOString() }));
    },
    async recover(this: void, owner: string, runId: string) {
      const [result] = await db
        .select({
          runId: failedOrganizeRequests.runId,
          text: failedOrganizeRequests.text,
          expiresAt: failedOrganizeRequests.expiresAt,
        })
        .from(failedOrganizeRequests)
        .where(
          and(
            eq(failedOrganizeRequests.ownerId, owner),
            eq(failedOrganizeRequests.runId, runId),
            gt(failedOrganizeRequests.expiresAt, sql`clock_timestamp()`),
          ),
        );
      return result && { ...result, expiresAt: new Date(result.expiresAt).toISOString() };
    },
    async claim(
      ownerId: string,
      request: string | { key: string; input: OrganizeInput },
      runtimeUrl: string,
      expectedTag?: string,
    ): Promise<OrganizeRunRecord | undefined> {
      const owner = ownerSchema.parse(ownerId);
      const keyed = typeof request !== "string";
      const input: OrganizeInput = organizeInputSchema.parse(
        keyed ? request.input : { kind: "note", noteId: request },
      );
      const key = keyed ? noteIdSchema.parse(request.key) : null;
      const payloadHash = createHash("sha256")
        .update(canonicalJson({ input, expectedTag: expectedTag ?? null }))
        .digest("hex");
      const target = runtimeUrlSchema.parse(runtimeUrl);
      return db.transaction(
        async (tx) => {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`organize:${owner}`}, 0))`,
          );
          if (key) {
            const [receipt] = await tx
              .select()
              .from(organizeStartRequests)
              .where(
                and(eq(organizeStartRequests.ownerId, owner), eq(organizeStartRequests.key, key)),
              );
            if (receipt) {
              if (receipt.payloadHash !== payloadHash) throw new OrganizeClaimError("key_conflict");
              const [run] = await tx
                .select()
                .from(organizeRuns)
                .where(and(eq(organizeRuns.ownerId, owner), eq(organizeRuns.id, receipt.runId)));
              if (!run) throw new OrganizeClaimError("key_conflict");
              return fromRow(run);
            }
          }
          let snapshot: OrganizerOriginal;
          if (input.kind === "note") {
            // Hold the note lock while capturing both the runtime prompt and the exact source.
            const [note] = await tx
              .select()
              .from(notes)
              .where(and(eq(notes.ownerId, owner), eq(notes.id, input.noteId)))
              .for("update");
            if (!note) return undefined;
            if (expectedTag !== undefined && expectedTag !== noteTag(note.id, note.revision))
              throw new OrganizeClaimError("stale");
            const [draft] = await tx
              .select({ id: noteDrafts.id })
              .from(noteDrafts)
              .where(
                and(
                  eq(noteDrafts.ownerId, owner),
                  eq(noteDrafts.sourceNoteId, note.id),
                  gt(noteDrafts.expiresAt, sql`clock_timestamp()`),
                ),
              );
            if (draft) throw new OrganizeClaimError("unresolved");
            const [existing] = await tx
              .select()
              .from(organizeRuns)
              .where(
                and(
                  eq(organizeRuns.ownerId, owner),
                  eq(organizeRuns.noteId, note.id),
                  eq(organizeRuns.active, true),
                ),
              );
            if (existing) {
              if (key || (expectedTag !== undefined && existing.sourceRevision !== note.revision))
                throw new OrganizeClaimError("unresolved");
              return fromRow(existing);
            }
            const { title, content } = storedNote(note).note;
            snapshot = { ...input, noteId: note.id, title, content, revision: note.revision };
          } else {
            snapshot = input;
          }
          const [active] = await tx
            .select({ total: count() })
            .from(organizeRuns)
            .where(and(eq(organizeRuns.ownerId, owner), eq(organizeRuns.active, true)));
          if (!active || active.total >= MAX_ACTIVE_RUNS_PER_OWNER)
            throw new OrganizeClaimError("limit");
          const [created] = await tx
            .insert(organizeRuns)
            .values({
              ownerId: owner,
              noteId: snapshot.kind === "note" ? snapshot.noteId : null,
              sourceRevision: snapshot.kind === "note" ? snapshot.revision : null,
              runtimeUrl: target,
              input:
                snapshot.kind === "request"
                  ? { request: snapshot.text }
                  : {
                      title: snapshot.title,
                      content: organizerContent(snapshot.content),
                      ...(snapshot.instruction === undefined
                        ? {}
                        : { instruction: snapshot.instruction }),
                    },
              original: snapshot,
              state: { status: "running", phase: "starting" },
              active: true,
            })
            .returning();
          if (key) {
            await tx
              .insert(organizeStartRequests)
              .values({ ownerId: owner, key, payloadHash, runId: created.id });
          }
          return fromRow(created);
        },
        // Each statement must see claims committed before this one took the owner lock.
        { isolationLevel: "read committed" },
      );
    },

    async read(ownerId: string, runId: string): Promise<OrganizeRunRecord | undefined> {
      const [row] = await db
        .select()
        .from(organizeRuns)
        .where(
          and(
            eq(organizeRuns.ownerId, ownerSchema.parse(ownerId)),
            eq(organizeRuns.id, noteIdSchema.parse(runId)),
          ),
        );
      return row ? fromRow(row) : undefined;
    },

    /**
     * Serialize short, bounded runtime metadata operations across API instances.
     * Never await generation here. Persist cleanup intent in a preceding transaction
     * before ending a remote session, so a failed commit leaves cleanup retryable.
     */
    async withRun<T>(
      ownerId: string,
      runId: string,
      operate: (
        record: OrganizeRunRecord,
        save: (next: OrganizeRunRecord) => Promise<void>,
        readSource: () => Promise<StoredNote | undefined>,
      ) => Promise<T>,
    ): Promise<T | undefined> {
      const owner = ownerSchema.parse(ownerId);
      const id = noteIdSchema.parse(runId);
      return db.transaction(async (tx) => {
        const scope = and(eq(organizeRuns.ownerId, owner), eq(organizeRuns.id, id));
        const [row] = await tx.select().from(organizeRuns).where(scope).for("update");
        if (!row) return undefined;
        let original = fromRow(row);
        return operate(
          structuredClone(original),
          async (next) => {
            if (
              next.runId !== original.runId ||
              next.ownerId !== original.ownerId ||
              next.noteId !== original.noteId ||
              next.sourceRevision !== original.sourceRevision ||
              next.runtimeUrl !== original.runtimeUrl
            ) {
              throw new Error("Organize run identity and source revision are immutable.");
            }
            if (!original.active && next.active)
              throw new Error("A retired organize run cannot restart.");
            const state = stateSchema.parse(next.state);
            const input = inputSchema.parse(next.input);
            const runtime = runtimeSchema.parse(next.runtime);
            if (input !== null && JSON.stringify(input) !== JSON.stringify(original.input))
              throw new Error("Organize run input is immutable until erased.");
            if (
              runtime !== null &&
              original.runtime !== null &&
              (runtime.sessionId !== original.runtime.sessionId ||
                (original.runtime.deliveryId !== null &&
                  runtime.deliveryId !== original.runtime.deliveryId))
            )
              throw new Error("Organize runtime identity is immutable until erased.");
            if (
              !next.active &&
              (input !== null ||
                runtime !== null ||
                next.cleanupTarget !== null ||
                ["running", "draft", "cleaning"].includes(state.status) ||
                (state.status === "failed" && state.reason === "cleanup_failed"))
            )
              throw new Error("Retired organize runs must contain only terminal metadata.");
            const expiresAt =
              next.expiresAt === null
                ? null
                : new Date(z.number().int().safe().parse(next.expiresAt)).toISOString();
            if (
              !original.cleanupTarget &&
              next.cleanupTarget?.status === "failed" &&
              row.original?.kind === "request"
            ) {
              await tx
                .insert(failedOrganizeRequests)
                .values({
                  runId: id,
                  ownerId: owner,
                  text: row.original.text,
                  expiresAt: sql`clock_timestamp() + interval '24 hours'`,
                })
                .onConflictDoNothing();
            }
            await tx
              .update(organizeRuns)
              .set({
                input,
                runtime,
                state,
                usage: organizeUsageSchema.nullable().parse(next.usage),
                active: next.active,
                ...(!next.active || next.cleanupTarget ? { original: null } : {}),
                cleanupTarget: terminalSchema.nullable().parse(next.cleanupTarget),
                expiresAt,
                updatedAt: sql`clock_timestamp()`,
              })
              .where(scope);
            original = structuredClone(next);
          },
          async () => {
            if (original.noteId === null) return undefined;
            const [source] = await tx
              .select()
              .from(notes)
              .where(and(eq(notes.ownerId, owner), eq(notes.id, original.noteId)));
            return source ? storedNote(source) : undefined;
          },
        );
      });
    },

    // The rotating batch skips locked rows, which can still need another wake. A run whose
    // cleanup already failed has no backoff state, so it waits for the hourly repair instead
    // of holding a recovery window open.
    async hasActiveRuns() {
      const [row] = await db
        .select({ id: organizeRuns.id })
        .from(organizeRuns)
        .where(
          and(
            eq(organizeRuns.active, true),
            sql`${organizeRuns.state} @> '{"status":"failed","reason":"cleanup_failed"}'::jsonb IS NOT TRUE`,
          ),
        )
        .limit(1);
      return Boolean(row);
    },
    async pending(limit = 100): Promise<OrganizeRunRecord[]> {
      const count = z.number().int().min(1).max(1000).parse(limit);
      return db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(organizeRuns)
          .where(eq(organizeRuns.active, true))
          .orderBy(organizeRuns.updatedAt, organizeRuns.id)
          .limit(count)
          .for("update", { skipLocked: true });
        if (rows.length === 0) return [];
        // Record the attempt before network work so failures cannot starve later records.
        const touched = await tx
          .update(organizeRuns)
          .set({ updatedAt: sql`clock_timestamp()` })
          .where(
            inArray(
              organizeRuns.id,
              rows.map((row) => row.id),
            ),
          )
          .returning();
        return touched
          .sort(
            (left, right) =>
              left.updatedAt.localeCompare(right.updatedAt) || left.id.localeCompare(right.id),
          )
          .map(fromRow);
      });
    },

    async purgeExpired(): Promise<void> {
      await db
        .delete(failedOrganizeRequests)
        .where(lte(failedOrganizeRequests.expiresAt, sql`clock_timestamp()`));
      await db
        .delete(organizeRuns)
        .where(
          and(eq(organizeRuns.active, false), lte(organizeRuns.expiresAt, sql`clock_timestamp()`)),
        );
    },
  };
}
