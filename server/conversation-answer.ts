import { createHash } from "node:crypto";
import { z } from "zod";
import {
  conversationTextSchema,
  conversationTitleSchema,
  type ClaimCitations,
} from "../shared/conversations.ts";
import { chatNoteDraftInputSchema, type ChatNoteDraftInput } from "../shared/chat-drafts.ts";
import { noteTextSchema } from "../shared/document.ts";
import {
  answerEvidenceSourceSchema,
  researchToolResultSchema,
  type AnswerEvidenceSource,
} from "../shared/evidence.ts";
import {
  NOTE_EDIT_LIMITS,
  noteEditOperationsSchema,
  noteEditSummarySchema,
  type NoteEditOperation,
} from "../shared/note-edits.ts";
import { noteIdSchema } from "../shared/notes.ts";
import { notePassageSourceSchema, notePassageVersionSchema } from "../shared/passages.ts";

/** Evidence the server itself returned to the model during one attempt. */
export type AnswerEvidence = { id: string; text: string; source: AnswerEvidenceSource };

/** The open note as the model last read it in one attempt: the only blocks an edit may name. */
export type OpenNoteRead = { noteId: string; version: string; blockIds: string[] };

/**
 * The note a turn may propose changes to, from Atlas storage: the note open when the newest
 * input was sent, and the blocks the user selected there, if any. Never model-supplied.
 */
export type NoteEditFocus = { noteId: string; blockIds: readonly string[] | null };

/** What one bounded read of the runtime shows. `result` is still unvalidated model output. */
export type AnswerObservation =
  | { status: "running"; text: string }
  | {
      status: "result";
      result: unknown;
      generation?: import("../shared/organize.ts").DraftGeneration;
      evidence: AnswerEvidence[];
      researchUnavailable?: true;
      openNote?: OpenNoteRead;
    }
  | { status: "cancelled"; text: string }
  /**
   * `noReply` marks a turn whose model wrote text and stopped without its structured reply.
   * The inputs were fine, so the same attempt is worth repeating once.
   */
  | { status: "failed"; text: string; noReply?: true }
  | { status: "expired"; text: string };
export type AnswerDelivery =
  | { status: "delivered"; sessionId: string; deliveryId: string }
  | { status: "expired" }
  /** The runtime refused the input, for example as too large. It must not be resent. */
  | { status: "rejected" };
/** The private runtime as the API sees it. Every call is short and safe to repeat. */
export type AnswerRuntime = {
  allocate(operationId: string): Promise<string>;
  submit(
    sessionId: string,
    operationId: string,
    message: string,
    separateDraft?: boolean,
  ): Promise<AnswerDelivery>;
  steer(sessionId: string, operationId: string, message: string): Promise<AnswerDelivery>;
  inspect(
    sessionId: string,
    deliveries: { deliveryId: string; steerDeliveryIds: readonly string[] },
  ): Promise<AnswerObservation>;
  retire(sessionId: string): Promise<{ status: "ended" | "expired" }>;
  /**
   * Live text of a running answer, relayed without being stored, until the runtime settles the
   * deliveries, its read lease ends or the signal aborts. Runtimes without live reads omit it.
   */
  follow?(
    sessionId: string,
    deliveries: { deliveryId: string; steerDeliveryIds: readonly string[] },
    signal: AbortSignal,
  ): AsyncIterable<AnswerPreview>;
};

/** Model text a later checkpoint would hold, plus the part still being written. */
export type AnswerPreview = { text: string; settled: boolean };

const passageIdSchema = z.string().regex(/^p_[0-9a-f]{16}$/);
const citationSchema = z.strictObject({
  passageId: passageIdSchema,
  excerpt: noteTextSchema.refine((text) => text.trim().length > 0 && text.length <= 1_000),
});

// Existing model replies omit basis for retrieved evidence.
const answerClaimSchema = z
  .strictObject({
    text: conversationTextSchema.refine((text) => text.trim().length > 0),
    basis: z.enum(["evidence", "general-knowledge"]).optional(),
    citations: z.array(citationSchema).max(100),
  })
  .refine(({ basis, citations }) =>
    basis === "general-knowledge" ? citations.length === 0 : citations.length > 0,
  );

export const answerResultSchema = z
  .strictObject({
    status: z.enum(["completed", "no-support"]),
    claims: z.array(answerClaimSchema).max(100),
    missingEvidence: conversationTextSchema,
    // Checked apart from the answer: a bad title is dropped, never a reason to reject the answer.
    title: z.unknown().optional(),
    // Checked against the turn's focus note in resolveAnswer. A bad proposal rejects the answer.
    noteEdit: z.unknown().optional(),
    noteDraft: chatNoteDraftInputSchema.optional(),
  })
  .refine(({ noteEdit, noteDraft }) => noteEdit === undefined || noteDraft === undefined)
  .refine(({ status, claims, missingEvidence, noteEdit, noteDraft }) =>
    status === "completed"
      ? claims.length > 0 || noteEdit !== undefined || noteDraft !== undefined
      : claims.length === 0 &&
        missingEvidence.trim().length > 0 &&
        noteEdit === undefined &&
        noteDraft === undefined,
  )
  .refine(
    ({ claims }) => claims.reduce((count, claim) => count + claim.citations.length, 0) <= 100,
  );
export type AnswerResult = z.infer<typeof answerResultSchema>;

export function isGeneralKnowledgeOnly(result: unknown): boolean {
  const parsed = answerResultSchema.safeParse(result);
  return (
    parsed.success &&
    parsed.data.status === "completed" &&
    parsed.data.noteEdit === undefined &&
    parsed.data.noteDraft === undefined &&
    !parsed.data.missingEvidence.trim() &&
    parsed.data.claims.every((claim) => claim.basis === "general-knowledge")
  );
}

/** Drafting directly from the current request makes no factual answer claims. */
export function isStandaloneDraft(result: unknown): boolean {
  const parsed = answerResultSchema.safeParse(result);
  return (
    parsed.success &&
    parsed.data.noteDraft !== undefined &&
    parsed.data.claims.length === 0 &&
    !parsed.data.missingEvidence.trim()
  );
}

/**
 * JSON Schema sent with the input so the runtime constrains the reply to this shape. It
 * mirrors the field limits. The rule tying citations to status stays in `answerResultSchema`:
 * conditional keywords are not portable across model providers' tool schemas.
 */
export const answerOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["missingEvidence", "claims", "status"],
  properties: {
    missingEvidence: {
      type: "string",
      maxLength: 100_000,
      description:
        "Describe gaps using the question alone: name the missing details in the user's terms. Never qualify an unknown with a place, person, date or other detail introduced by a passage. Include any required search limitation.",
    },
    claims: {
      type: "array",
      maxItems: 100,
      description:
        "Answer the requested details. Stable public facts can use general-knowledge. For personal or source-specific questions, if every requested detail is missing, emit []. Never cite background in place of an answer. Cite documented deferrals in summaries and questions about what remains open. When asked which option was chosen, an unresolved decision supplies no choice. Report the gap in missingEvidence instead.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "citations"],
        properties: {
          basis: {
            type: "string",
            enum: ["evidence", "general-knowledge"],
            description:
              "Use general-knowledge only for a stable public fact supplied from model knowledge, with no citations. For claims from notes or web research, use evidence with exact citations.",
          },
          text: { type: "string", minLength: 1, maxLength: 100_000 },
          citations: {
            type: "array",
            minItems: 0,
            maxItems: 100,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["passageId", "excerpt"],
              properties: {
                passageId: {
                  type: "string",
                  pattern: "^p_[0-9a-f]{16}$",
                  description: "An evidence id returned by search_notes or research.",
                },
                excerpt: {
                  type: "string",
                  minLength: 1,
                  maxLength: 1000,
                  description: "Text copied exactly from that passage and supporting this claim.",
                },
              },
            },
          },
        },
      },
    },
    status: {
      type: "string",
      enum: ["no-support", "completed"],
      description:
        "Use completed for a noteDraft, a noteEdit or one or more claims. Otherwise use no-support.",
    },
    noteDraft: {
      type: "object",
      additionalProperties: false,
      required: ["title", "markdown"],
      description:
        "For a new note or whole-note organization into a structured draft. Omit for questions, targeted edits and explicit in-place changes. Atlas offers the draft for review in chat and saves it only on user confirmation.",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 256 },
        markdown: { type: "string", minLength: 1, maxLength: 100_000 },
      },
    },
    noteEdit: {
      type: "object",
      additionalProperties: false,
      required: ["summary", "operations"],
      description:
        "Only for a targeted edit or explicit in-place change requested by the user after read_open_note returned the blocks. Use noteDraft for whole-note organization by default. Omit it otherwise. Atlas shows the operations in the note for the user to accept or reject one by one; nothing is saved by this reply.",
      properties: {
        summary: {
          type: "string",
          minLength: 1,
          maxLength: NOTE_EDIT_LIMITS.summary,
          description: "One or two plain sentences telling the user what the changes do.",
        },
        operations: {
          type: "array",
          minItems: 1,
          maxItems: NOTE_EDIT_LIMITS.operations,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["op"],
            properties: {
              op: {
                type: "string",
                enum: ["replace", "insertAfter", "insertAtStart", "append", "delete"],
                description:
                  "replace and delete act on blockId. insertAfter adds new blocks after blockId. insertAtStart and append add new blocks at the start or end of the note, take no blockId, and can each appear once.",
              },
              blockId: {
                type: "string",
                maxLength: 128,
                description:
                  "A source.blockId returned by read_open_note in this turn. Never a passage id.",
              },
              markdown: {
                type: "string",
                maxLength: NOTE_EDIT_LIMITS.markdown,
                description:
                  "The new text as Markdown (GFM tables, lists and headings are supported). Omit it for delete.",
              },
            },
          },
        },
      },
    },
    title: {
      type: "string",
      maxLength: 200,
      description:
        "Only when the message has no conversation context section: a plain 2 to 6 word title naming the topic of the question, in its language, without quotes or final punctuation. Omit it otherwise.",
    },
  },
} as const;

/** Keeps a usable title from model output, or nothing. Whitespace collapses to single spaces. */
export function normalizeConversationTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const collapsed = value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim()
    .replace(/^["'\u201c\u2018]+|["'\u201d\u2019.!?:;,]+$/gu, "")
    .trim();
  // Cut between characters, not inside an emoji or accent, and stay within the column limit.
  let title = "";
  for (const { segment } of new Intl.Segmenter().segment(collapsed)) {
    if (title.length + segment.length > 80) break;
    title += segment;
  }
  title = title.trim();
  return conversationTitleSchema.safeParse(title).success ? title : undefined;
}

/** Stable for one source location and revision, so repeated searches name a passage once. */
export function evidenceId(source: AnswerEvidenceSource): string {
  const canonical = answerEvidenceSourceSchema.parse(source);
  const key = JSON.stringify(
    Object.keys(canonical)
      .sort()
      .map((name) => [name, canonical[name as keyof AnswerEvidenceSource]]),
  );
  return `p_${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

const searchOutputSchema = z.object({
  passages: z
    .array(z.object({ id: z.string(), text: z.string().min(1), source: notePassageSourceSchema }))
    .max(10),
});

/** Reads one recorded search result. The passage ID is recomputed, never taken on trust. */
export function readSearchEvidence(output: unknown): AnswerEvidence[] | undefined {
  const parsed = searchOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;
  return parsed.data.passages.map(({ text, source }) => ({
    id: evidenceId(source),
    text,
    source,
  }));
}

/** Recomputes web source IDs and accepts only successful, provider-backed research output. */
export function readResearchEvidence(
  output: unknown,
):
  | { status: "completed"; evidence: AnswerEvidence[] }
  | { status: "not_performed"; reason: "denied" | "expired" | "cancelled" | "stale" }
  | undefined {
  const parsed = researchToolResultSchema.safeParse(output);
  if (!parsed.success) return undefined;
  if (parsed.data.status === "not_performed") return parsed.data;
  const evidence: AnswerEvidence[] = [];
  for (const source of parsed.data.sources) {
    const id = evidenceId(source.source);
    if (source.id !== id) return undefined;
    // Each excerpt must come from this URL's provider-attributed snippet, not the summary.
    evidence.push({ id, text: source.snippet, source: source.source });
  }
  return { status: "completed", evidence };
}

const openNoteOutputSchema = z.object({
  note: z.object({ noteId: noteIdSchema, version: notePassageVersionSchema }),
  passages: z
    .array(z.object({ id: z.string(), text: z.string().min(1), source: notePassageSourceSchema }))
    .max(1_000),
});

/**
 * Reads one recorded read_open_note result. Every passage must belong to the note and version
 * the result names, so a block ID is never accepted for a note or revision it was not read from.
 */
export function readOpenNoteEvidence(
  output: unknown,
): { read: OpenNoteRead; evidence: AnswerEvidence[] } | undefined {
  const parsed = openNoteOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;
  const { note, passages } = parsed.data;
  const noteId = note.noteId.toLowerCase();
  const blockIds = new Set<string>();
  const evidence: AnswerEvidence[] = [];
  for (const { text, source } of passages) {
    if (source.noteId.toLowerCase() !== noteId || source.version !== note.version) return undefined;
    if (source.kind === "block") blockIds.add(source.blockId);
    evidence.push({ id: evidenceId(source), text, source });
  }
  return { read: { noteId, version: note.version, blockIds: [...blockIds] }, evidence };
}

// The model's vocabulary is flat because conditional JSON Schema is not portable across
// providers. It is narrowed to the stored operation type here.
const draftOperationSchema = z.strictObject({
  op: z.enum(["replace", "insertAfter", "insertAtStart", "append", "delete"]),
  blockId: z.string().nullish(),
  markdown: z.string().nullish(),
});
const noteEditDraftInputSchema = z.strictObject({
  summary: noteEditSummarySchema,
  operations: z.array(draftOperationSchema).min(1).max(NOTE_EDIT_LIMITS.operations),
});

/** Edit distance between two block IDs, stopping early once it exceeds the limit. */
function editDistance(left: string, right: string, limit: number): number {
  if (Math.abs(left.length - right.length) > limit) return limit + 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    for (let column = 1; column <= right.length; column++)
      current[column] = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! + Number(left[row - 1] !== right[column - 1]),
      );
    if (Math.min(...current) > limit) return limit + 1;
    previous = current;
  }
  return previous[right.length]!;
}

/** Shorter IDs are too close to each other for a near match to identify one block. */
const MISTYPED_ID_MIN_LENGTH = 16;
const MISTYPED_ID_EDITS = 2;

/**
 * Models copy long generated block IDs imperfectly: a live run dropped one character of a UUID
 * and the whole answer failed. A target that is not a read block but is within two edits of
 * exactly one read block is that block. Anything further, shorter or ambiguous is not repaired,
 * and the result still has to be a block this turn read and the selection allows.
 */
function readBlockId(blockId: string, read: readonly string[]): string {
  if (read.includes(blockId)) return blockId;
  const near = read.filter(
    (id) =>
      id.length >= MISTYPED_ID_MIN_LENGTH &&
      editDistance(id, blockId, MISTYPED_ID_EDITS) <= MISTYPED_ID_EDITS,
  );
  return near.length === 1 ? near[0]! : blockId;
}

export type ResolvedNoteEdit = {
  noteId: string;
  baseVersion: string;
  operations: NoteEditOperation[];
};

/**
 * Checks a proposed edit against what Atlas itself knows: the turn's focus note, the blocks the
 * model was actually given for it, and the user's selection. The note and its version come
 * from those records, never from the reply. It does not judge whether the edit is a good one.
 */
export function resolveNoteEdit(
  value: unknown,
  openNote: OpenNoteRead | undefined,
  focus: NoteEditFocus | null,
): { summary: string; edit: ResolvedNoteEdit } | undefined {
  const draft = noteEditDraftInputSchema.safeParse(value);
  if (!draft.success || !focus || !openNote) return undefined;
  if (openNote.noteId !== focus.noteId.toLowerCase()) return undefined;
  const narrowed: unknown[] = [];
  for (const { op, blockId: named, markdown } of draft.data.operations) {
    const blockId = typeof named === "string" ? readBlockId(named, openNote.blockIds) : named;
    // A field the operation does not use is a contradiction, not something to guess around.
    const positioned = op === "replace" || op === "insertAfter" || op === "delete";
    if (positioned !== (typeof blockId === "string")) return undefined;
    if ((op === "delete") !== (markdown == null || markdown === "")) return undefined;
    if (op === "delete") narrowed.push({ op, blockId });
    else if (op === "append") narrowed.push({ op, markdown });
    else if (op === "insertAtStart") narrowed.push({ op: "insertAfter", blockId: null, markdown });
    else narrowed.push({ op, blockId, markdown });
  }
  const operations = noteEditOperationsSchema.safeParse(narrowed);
  if (!operations.success) return undefined;
  const read = new Set(openNote.blockIds);
  const selected = focus.blockIds === null ? null : new Set(focus.blockIds);
  for (const operation of operations.data) {
    const target = operation.op === "append" ? null : operation.blockId;
    // With a selection, the change stays inside it: no text at the start or end of the note.
    if (target === null ? selected !== null : !read.has(target) || selected?.has(target) === false)
      return undefined;
  }
  return {
    summary: draft.data.summary,
    edit: { noteId: openNote.noteId, baseVersion: openNote.version, operations: operations.data },
  };
}

export type ResolvedAnswer =
  | {
      status: "completed";
      text: string;
      citations: { source: AnswerEvidenceSource; excerpt: string; deleted: false }[];
      /** Absent for an edit or new draft without factual answer claims. */
      claimCitations?: ClaimCitations;
      noteEdit?: ResolvedNoteEdit;
      noteDraft?: ChatNoteDraftInput;
      title?: string;
    }
  | { status: "no-support"; text: string; citations: []; title?: string };

/** Never reuse model text, titles or links when a citation fails verification. */
export function unverifiedAnswer(expectedVersion: number) {
  return {
    status: "no-support" as const,
    text: "There is not enough verified evidence to answer this question.",
    citations: [],
    expectedVersion,
  };
}

export type AnswerRejection =
  | "malformed_result"
  | "unknown_source"
  | "excerpt_mismatch"
  | "invalid_note_edit";

/**
 * Checks identity and provenance only: every citation must name a passage this attempt
 * actually retrieved and quote it exactly. It does not judge whether the claim is supported.
 */
export function resolveAnswer(
  result: unknown,
  evidence: readonly AnswerEvidence[],
  researchUnavailable = false,
  noteEdit: { openNote?: OpenNoteRead; focus: NoteEditFocus | null } = { focus: null },
): { ok: true; answer: ResolvedAnswer } | { ok: false; reason: AnswerRejection } {
  const parsed = answerResultSchema.safeParse(result);
  if (!parsed.success) return { ok: false, reason: "malformed_result" };
  const { status, claims, missingEvidence, noteDraft } = parsed.data;
  const known = new Map(evidence.map((passage) => [passage.id, passage]));
  const citations: { source: AnswerEvidenceSource; excerpt: string; deleted: false }[] = [];
  const citationIndexes = new Map<string, number>();
  const claimCitations: ClaimCitations = [];
  let text = "";
  for (const claim of claims) {
    const indexes = new Set<number>();
    for (const { passageId, excerpt } of claim.citations) {
      const passage = known.get(passageId);
      if (!passage) return { ok: false, reason: "unknown_source" };
      if (!passage.text.includes(excerpt)) return { ok: false, reason: "excerpt_mismatch" };
      const key = `${passageId}\n${excerpt}`;
      let index = citationIndexes.get(key);
      if (index === undefined) {
        index = citations.length;
        citationIndexes.set(key, index);
        citations.push({ source: passage.source, excerpt, deleted: false });
      }
      indexes.add(index);
    }
    if (text) text += "\n\n";
    const start = text.length;
    text += claim.text;
    claimCitations.push({
      start,
      end: text.length,
      citationIndexes: [...indexes],
      ...(claim.basis === "general-knowledge" && { basis: claim.basis }),
    });
  }
  if (noteDraft && !text) text = "Draft ready for review.";
  if (missingEvidence.trim()) text = text ? `${text}\n\n${missingEvidence}` : missingEvidence;
  if (researchUnavailable) text += "\n\nA web research request did not return usable evidence.";
  let edit: ResolvedNoteEdit | undefined;
  if (parsed.data.noteEdit !== undefined) {
    // A proposal for another note, an unread block or outside the selection fails the attempt.
    const resolved = resolveNoteEdit(parsed.data.noteEdit, noteEdit.openNote, noteEdit.focus);
    if (!resolved) return { ok: false, reason: "invalid_note_edit" };
    edit = resolved.edit;
    text = text ? `${text}\n\n${resolved.summary}` : resolved.summary;
  }
  if (!conversationTextSchema.safeParse(text).success)
    return { ok: false, reason: "malformed_result" };
  const title = normalizeConversationTitle(parsed.data.title);
  const named = title === undefined ? {} : { title };
  return status === "no-support"
    ? { ok: true, answer: { status, text, citations: [], ...named } }
    : {
        ok: true,
        answer: {
          status,
          text,
          citations,
          ...(claimCitations.length > 0 && { claimCitations }),
          ...(edit && { noteEdit: edit }),
          ...(noteDraft && { noteDraft }),
          ...named,
        },
      };
}

/**
 * The operation key of the one automatic retry of an attempt. It is derived from the attempt,
 * so every process and every repeated pass asks for the same retry and only one is created.
 */
export function automaticRetryOperation(turnId: string): string {
  const hex = createHash("sha256").update(`automatic-retry:${turnId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
