import { createHash } from "node:crypto";
import { z } from "zod";
import {
  conversationTextSchema,
  conversationTitleSchema,
  type ClaimCitations,
} from "../shared/conversations.ts";
import { noteTextSchema } from "../shared/document.ts";
import {
  answerEvidenceSourceSchema,
  researchToolResultSchema,
  type AnswerEvidenceSource,
} from "../shared/evidence.ts";
import { notePassageSourceSchema } from "../shared/passages.ts";

/** Evidence the server itself returned to the model during one attempt. */
export type AnswerEvidence = { id: string; text: string; source: AnswerEvidenceSource };

/** What one bounded read of the runtime shows. `result` is still unvalidated model output. */
export type AnswerObservation =
  | { status: "running"; text: string }
  | { status: "result"; result: unknown; evidence: AnswerEvidence[]; researchUnavailable?: true }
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
  submit(sessionId: string, operationId: string, message: string): Promise<AnswerDelivery>;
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
  })
  .refine(({ status, claims, missingEvidence }) =>
    status === "completed"
      ? claims.length > 0
      : claims.length === 0 && missingEvidence.trim().length > 0,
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
    !parsed.data.missingEvidence.trim() &&
    parsed.data.claims.every((claim) => claim.basis === "general-knowledge")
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
        "Answer the requested details. Stable public facts can use general-knowledge. For personal or source-specific questions, if every requested detail is missing, emit []. Never cite background in place of an answer. In a decision summary, each agreed or deferred item is a requested detail; cite each one.",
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
      description: "After writing the claims array, use no-support if empty, otherwise completed.",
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

export type ResolvedAnswer =
  | {
      status: "completed";
      text: string;
      citations: { source: AnswerEvidenceSource; excerpt: string; deleted: false }[];
      claimCitations: ClaimCitations;
      title?: string;
    }
  | { status: "no-support"; text: string; citations: []; title?: string };
export type AnswerRejection = "malformed_result" | "unknown_source" | "excerpt_mismatch";

/**
 * Checks identity and provenance only: every citation must name a passage this attempt
 * actually retrieved and quote it exactly. It does not judge whether the claim is supported.
 */
export function resolveAnswer(
  result: unknown,
  evidence: readonly AnswerEvidence[],
  researchUnavailable = false,
): { ok: true; answer: ResolvedAnswer } | { ok: false; reason: AnswerRejection } {
  const parsed = answerResultSchema.safeParse(result);
  if (!parsed.success) return { ok: false, reason: "malformed_result" };
  const { status, claims, missingEvidence } = parsed.data;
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
  if (missingEvidence.trim()) text = text ? `${text}\n\n${missingEvidence}` : missingEvidence;
  if (researchUnavailable) text += "\n\nA web research request did not return usable evidence.";
  if (!conversationTextSchema.safeParse(text).success)
    return { ok: false, reason: "malformed_result" };
  const title = normalizeConversationTitle(parsed.data.title);
  const named = title === undefined ? {} : { title };
  return status === "no-support"
    ? { ok: true, answer: { status, text, citations: [], ...named } }
    : { ok: true, answer: { status, text, citations, claimCitations, ...named } };
}

/**
 * The operation key of the one automatic retry of an attempt. It is derived from the attempt,
 * so every process and every repeated pass asks for the same retry and only one is created.
 */
export function automaticRetryOperation(turnId: string): string {
  const hex = createHash("sha256").update(`automatic-retry:${turnId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
