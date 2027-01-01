import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import type { OrganizeUsage } from "../organize-note.ts";
import type { OrganizeRunState, RunTerminalState } from "./organize-runs.ts";
import type { HistoryLayer, HistoryVersion } from "../../shared/history.ts";
import type { OrganizerOriginal } from "../../shared/notes.ts";
import type { DraftGeneration, NoteOrigin } from "../../shared/organize.ts";
import type { NoteContent } from "../../shared/document.ts";
import type { NotePassageSource } from "../../shared/passages.ts";
import type { IndexFailureCode } from "../../shared/index-jobs.ts";
import { EMBEDDING_DIMENSIONS } from "../../shared/embedding.ts";

export * from "./conversation-schema.ts";

/**
 * Note content is Markdown text or a block document. The driver already parses jsonb, and the
 * jsonb column type parses a string result once more, which turns text that is valid JSON
 * (a number, a quoted string, an object) into that value. This type reads what the driver returns.
 */
const documentJson = customType<{ data: NoteContent; driverData: unknown }>({
  dataType: () => "jsonb",
  toDriver: (value) => JSON.stringify(value),
  fromDriver: (value) => value as NoteContent,
});

export const notes = pgTable(
  "notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Verified WorkOS identity; never taken from a note payload. */
    ownerId: text("owner_id").notNull(),
    title: text("title").notNull(),
    origin: jsonb("origin").$type<NoteOrigin>(),
    generation: jsonb("generation").$type<DraftGeneration>(),
    original: jsonb("original").$type<OrganizerOriginal>(),
    content: documentJson("content").notNull(),
    /** Supplied by the client on creation and immutable in note operations. */
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    /** Initially createdAt; successful edits supply the server timestamp. */
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
    /** Internal concurrency counter, not part of the public Note JSON. */
    revision: integer("revision").notNull().default(1),
  },
  (table) => [
    index("notes_owner_id_idx").on(table.ownerId),
    check("notes_revision_positive", sql`${table.revision} > 0`),
  ],
);

/** Pending indexing work contains identity/revision only, never a content snapshot. */
export const noteIndexIntents = pgTable(
  "note_index_intents",
  {
    noteId: uuid("note_id")
      .primaryKey()
      .references(() => notes.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    fingerprint: text("fingerprint").notNull(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    claimToken: uuid("claim_token"),
    runId: text("run_id"),
    runtimeUrl: text("runtime_url"),
    claimedAt: timestamp("claimed_at", { withTimezone: true, mode: "string" }),
    retryAt: timestamp("retry_at", { withTimezone: true, mode: "string" }).defaultNow(),
    failureCode: text("failure_code").$type<IndexFailureCode>(),
    attempts: integer("attempts").notNull().default(0),
    requestedAt: timestamp("requested_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("note_index_intents_revision_positive", sql`${table.revision} > 0`),
    check("note_index_intents_attempts_nonnegative", sql`${table.attempts} >= 0`),
    check(
      "note_index_intents_claim_complete",
      sql`(${table.claimToken} IS NULL AND ${table.runId} IS NULL AND ${table.runtimeUrl} IS NULL AND ${table.claimedAt} IS NULL) OR (${table.claimToken} IS NOT NULL AND ${table.runtimeUrl} IS NOT NULL AND ${table.claimedAt} IS NOT NULL)`,
    ),
    index("note_index_intents_checked_idx").on(table.lastCheckedAt, table.noteId),
  ],
);

/** Only the current publication is retained; an empty publication has no passage rows. */
export const noteIndexes = pgTable(
  "note_indexes",
  {
    noteId: uuid("note_id")
      .primaryKey()
      .references(() => notes.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    fingerprint: text("fingerprint").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (table) => [check("note_indexes_revision_positive", sql`${table.revision} > 0`)],
);

/** Last successful vector set, scoped to one note. Never stores text or historical anchors. */
export const noteEmbeddings = pgTable(
  "note_embeddings",
  {
    noteId: uuid("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    inputHash: text("input_hash").notNull(),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.noteId, table.inputHash] })],
);

export const notePassages = pgTable(
  "note_passages",
  {
    noteId: uuid("note_id")
      .notNull()
      .references(() => noteIndexes.noteId, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    text: text("text").notNull(),
    source: jsonb("source").$type<NotePassageSource>().notNull(),
    // Pre-migration rows keep their original vector until the next publication.
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }),
    inputHash: text("input_hash"),
  },
  (table) => [
    primaryKey({ columns: [table.noteId, table.ordinal] }),
    foreignKey({
      name: "note_passages_embedding_fk",
      columns: [table.noteId, table.inputHash],
      foreignColumns: [noteEmbeddings.noteId, noteEmbeddings.inputHash],
    }),
    check(
      "note_passages_one_embedding",
      sql`(${table.embedding} IS NULL) <> (${table.inputHash} IS NULL)`,
    ),
    check("note_passages_ordinal_nonnegative", sql`${table.ordinal} >= 0`),
  ],
);

/** Content-free creation receipts survive note deletion to prevent duplicate retries. */
export const noteCreateRequests = pgTable(
  "note_create_requests",
  {
    ownerId: text("owner_id").notNull(),
    key: uuid("key").notNull(),
    payloadHash: text("payload_hash").notNull(),
    // No cascading relation: deletion must not make a creation key reusable.
    noteId: uuid("note_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.ownerId, table.key] })],
);

/** Content-free rolling admission history, shared by all API processes; one table per budget. */
function searchAdmissionTable(name: string, limit: number) {
  return pgTable(
    name,
    {
      ownerId: text("owner_id").primaryKey(),
      admittedAt: timestamp("admitted_at", { withTimezone: true, mode: "string" })
        .array()
        .notNull()
        .default(sql`ARRAY[]::timestamptz[]`),
      expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      index(`${name}_expiry_idx`).on(table.expiresAt),
      check(`${name}_bounded`, sql`cardinality(${table.admittedAt}) <= ${sql.raw(String(limit))}`),
    ],
  );
}

export type SearchAdmissionTable = ReturnType<typeof searchAdmissionTable>;
/** Searches that call the embedding provider. */
export const noteSearchAdmissions = searchAdmissionTable("note_search_admissions", 20);
/** Word-only searches sent while the user types. */
export const noteInstantSearchAdmissions = searchAdmissionTable(
  "note_instant_search_admissions",
  30,
);

export const organizeRuns = pgTable(
  "organize_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    // Keep the cleanup address after source deletion; cascading would orphan eve history.
    noteId: uuid("note_id"),
    sourceRevision: integer("source_revision"),
    runtimeUrl: text("runtime_url").notNull(),
    input: jsonb("input").$type<
      { title: string; content: string; instruction?: string } | { request: string }
    >(),
    original: jsonb("original").$type<OrganizerOriginal>(),
    runtime: jsonb("runtime").$type<{ sessionId: string; deliveryId: string | null }>(),
    state: jsonb("state").$type<OrganizeRunState>().notNull(),
    usage: jsonb("usage").$type<OrganizeUsage>(),
    active: boolean("active").notNull(),
    cleanupTarget: jsonb("cleanup_target").$type<RunTerminalState>(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("organize_runs_active_note_idx")
      .on(table.ownerId, table.noteId)
      .where(sql`${table.active}`),
    index("organize_runs_expiry_idx").on(table.expiresAt),
    index("organize_runs_pending_idx")
      .on(table.updatedAt)
      .where(sql`${table.active}`),
    check(
      "organize_runs_original_active",
      sql`${table.original} IS NULL OR (${table.active} AND ${table.cleanupTarget} IS NULL)`,
    ),
    check(
      "organize_runs_source_pair",
      sql`(${table.noteId} IS NULL) = (${table.sourceRevision} IS NULL)`,
    ),
    check("organize_runs_revision_positive", sql`${table.sourceRevision} > 0`),
    check(
      "organize_runs_cleanup_target",
      sql`${table.cleanupTarget} IS NULL OR ${table.cleanupTarget}->>'status' IN ('expired', 'cancelled', 'not_found', 'failed')`,
    ),
    check(
      "organize_runs_terminal_content",
      sql`${table.active} OR (${table.input} IS NULL AND ${table.runtime} IS NULL AND ${table.cleanupTarget} IS NULL AND ${table.state}->>'status' NOT IN ('running', 'draft', 'cleaning'))`,
    ),
  ],
);

/** Content-free receipts survive cleanup, so a lost response cannot start a second paid run. */
export const organizeStartRequests = pgTable(
  "organize_start_requests",
  {
    ownerId: text("owner_id").notNull(),
    key: uuid("key").notNull(),
    payloadHash: text("payload_hash").notNull(),
    runId: uuid("run_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.ownerId, table.key] })],
);

/** Separate from idempotency receipts so rejected input can be erased without permitting a replay. */
export const failedOrganizeRequests = pgTable(
  "failed_organize_requests",
  {
    runId: uuid("run_id")
      .primaryKey()
      .references(() => organizeRuns.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    text: text("text").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (table) => [
    index("failed_organize_requests_owner_expiry_idx").on(table.ownerId, table.expiresAt),
    index("failed_organize_requests_expiry_idx").on(table.expiresAt),
  ],
);

/** Temporary user edits. The source relationship intentionally survives source deletion. */
export const noteDrafts = pgTable(
  "note_drafts",
  {
    id: uuid("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    sourceNoteId: uuid("source_note_id"),
    sourceRevision: integer("source_revision"),
    title: text("title").notNull(),
    content: documentJson("content").notNull(),
    sources: jsonb("sources").$type<NoteOrigin["sources"]>().notNull(),
    generation: jsonb("generation").$type<DraftGeneration>(),
    original: jsonb("original").$type<OrganizerOriginal>(),
    revision: integer("revision").notNull().default(1),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (table) => [
    uniqueIndex("note_drafts_source_idx").on(table.ownerId, table.sourceNoteId),
    check(
      "note_drafts_source_pair",
      sql`(${table.sourceNoteId} IS NULL) = (${table.sourceRevision} IS NULL)`,
    ),
    check(
      "note_drafts_request_original",
      sql`${table.sourceNoteId} IS NOT NULL OR (${table.original} IS NOT NULL AND ${table.original}->>'kind' IS NOT DISTINCT FROM 'request')`,
    ),
    index("note_drafts_expiry_idx").on(table.expiresAt),
    check(
      "note_drafts_revision_positive",
      sql`${table.revision} > 0 AND ${table.sourceRevision} > 0`,
    ),
  ],
);

/**
 * The AI layer of a note, one row per generated version. Generation never writes
 * notes.content; deleting the note deletes its versions.
 */
export const noteEnhancements = pgTable(
  "note_enhancements",
  {
    noteId: uuid("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    /** The organize run that produced this version; a retried publish converges on it. */
    runId: uuid("run_id").notNull(),
    content: documentJson("content").notNull(),
    basedOnRevision: integer("based_on_revision").notNull(),
    sources: jsonb("sources").$type<NoteOrigin["sources"]>().notNull(),
    generation: jsonb("generation").$type<DraftGeneration>(),
    original: jsonb("original").$type<OrganizerOriginal>(),
    /** Concurrency counter for hand edits, not the generated version number. */
    revision: integer("revision").notNull().default(1),
    editedAt: timestamp("edited_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.noteId, table.version] }),
    uniqueIndex("note_enhancements_run_idx").on(table.runId),
    check(
      "note_enhancements_positive",
      sql`${table.version} > 0 AND ${table.basedOnRevision} > 0 AND ${table.revision} > 0`,
    ),
  ],
);

/** A content-free receipt makes every Save of one draft converge on one permanent note. */
export const draftSaveRequests = pgTable(
  "draft_save_requests",
  {
    ownerId: text("owner_id").notNull(),
    draftId: uuid("draft_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    noteId: uuid("note_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.ownerId, table.draftId] })],
);

/** Snapshots are scoped through their parent note, including deletion and owner checks. */
export const noteHistory = pgTable(
  "note_history",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    noteId: uuid("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    layer: text("layer").$type<HistoryLayer>().notNull(),
    sequence: bigserial("sequence", { mode: "bigint" }).notNull(),
    kind: text("kind").$type<HistoryVersion["kind"]>().notNull(),
    title: text("title").notNull(),
    content: documentJson("content").notNull(),
    basedOnRevision: integer("based_on_revision"),
    sources: jsonb("sources").$type<NoteOrigin["sources"]>(),
    generation: jsonb("generation").$type<DraftGeneration>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    index("note_history_order_idx").on(table.noteId, table.layer, table.sequence),
    check(
      "note_history_layer",
      sql`(${table.layer} = 'plain' AND ${table.basedOnRevision} IS NULL) OR (${table.layer} = 'enhanced' AND ${table.basedOnRevision} IS NOT NULL AND ${table.sources} IS NOT NULL)`,
    ),
    check("note_history_kind", sql`${table.kind} IN ('initial','edit','ai','restore')`),
  ],
);
