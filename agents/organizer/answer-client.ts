import { generationFromEvents } from "./generation.ts";
import type { SessionStreamEvent } from "eve/client";
import { z } from "zod";
import {
  answerOutputSchema,
  isGeneralKnowledgeOnly,
  isStandaloneDraft,
  readOpenNoteEvidence,
  readResearchEvidence,
  readSearchEvidence,
  type AnswerEvidence,
  type AnswerObservation,
  type AnswerPreview,
  type AnswerRuntime,
  type OpenNoteRead,
} from "../../server/conversation-answer.ts";
import {
  createEveTransport,
  expired,
  ExpiredSubmission,
  RejectedSubmission,
  sessionIdSchema,
  type EveTransportOptions,
} from "./eve-transport.ts";
import { CHAT_PRINCIPAL } from "./job.ts";

export type AnswerDeliveries = { deliveryId: string; steerDeliveryIds: readonly string[] };

// A successful whole-note request needs an editable draft. Missing evidence
// may still be reported, and ordinary questions keep the full reply schema.
const { claims, missingEvidence, noteDraft, status, title } = answerOutputSchema.properties;
const draftOutputSchema = {
  ...answerOutputSchema,
  properties: { claims, missingEvidence, noteDraft, status, title },
  anyOf: [{ required: ["noteDraft"] }, { properties: { status: { enum: ["no-support"] } } }],
};

const MAX_TEXT = 100_000;

/** Short server requests only. eve owns generation independently of these readers. */
export function createDurableEveAnswerer(
  options: Omit<EveTransportOptions, "username">,
): AnswerRuntime {
  const transport = createEveTransport({ ...options, username: CHAT_PRINCIPAL });
  const deliver = async (sessionId: string, body: Parameters<typeof transport.deliver>[1]) => {
    try {
      return { status: "delivered" as const, ...(await transport.deliver(sessionId, body)) };
    } catch (error) {
      if (error instanceof ExpiredSubmission) return { status: "expired" as const };
      if (error instanceof RejectedSubmission) return { status: "rejected" as const };
      throw new Error("Answer delivery is unconfirmed. Retry the same fixed session only.");
    }
  };
  return {
    async allocate(operationId: string): Promise<string> {
      try {
        return await transport.allocate(operationId);
      } catch {
        throw new Error("Answer allocation is unconfirmed. No model input was submitted.");
      }
    },

    /** Persist the session ID first. The key makes a lost receipt safe to repeat. */
    submit: (sessionId: string, operationId: string, message: string, separateDraft = false) =>
      deliver(sessionId, {
        idempotencyKey: operationId,
        message,
        outputSchema: separateDraft ? draftOutputSchema : answerOutputSchema,
      }),

    /** Joins the running turn. The runtime, not Atlas, decides where generation is cut. */
    steer: (sessionId: string, operationId: string, message: string) =>
      deliver(sessionId, {
        idempotencyKey: operationId,
        message,
        turnPolicy: "steer",
        outputSchema: answerOutputSchema,
      }),

    async inspect(sessionId: string, deliveries: AnswerDeliveries): Promise<AnswerObservation> {
      try {
        // snapshot pins the durable tail and ends. No live stream survives this request.
        const snapshot = await transport.reader.sessions
          .attach(sessionIdSchema.parse(sessionId))
          .snapshot({ signal: transport.timeout() });
        return observeAnswer(snapshot.events, deliveries);
      } catch (error) {
        if (expired(error)) return { status: "expired", text: "" };
        throw new Error("Answer state could not be read. Existing work was not cancelled.");
      }
    },

    /**
     * Relays one eve stream lease as a live preview. It reads from the first line so a late
     * reader still sees earlier deltas, never reconnects, and ends when the lease, the session
     * or the caller's signal ends. The relay itself stores nothing.
     */
    async *follow(
      sessionId: string,
      deliveries: AnswerDeliveries,
      signal: AbortSignal,
    ): AsyncIterable<AnswerPreview> {
      const preview = createAnswerPreview(deliveries);
      try {
        const events = transport.reader.sessions
          .attach(sessionIdSchema.parse(sessionId))
          .stream({ startIndex: 0, reconnect: false, signal });
        for await (const event of events) {
          if (!preview.read(event)) continue;
          yield preview.current();
          if (preview.current().settled) return;
        }
      } catch {
        if (signal.aborted) return;
        throw new Error("Answer preview could not be read. Existing work was not cancelled.");
      }
    },

    async retire(sessionId: string): Promise<{ status: "ended" | "expired" }> {
      try {
        return await transport.retire(sessionId, "Atlas retired this answer");
      } catch {
        throw new Error("Answer retirement is unconfirmed. Retry cleanup without a new run.");
      }
    },
  };
}

const deltaSchema = z.object({
  partId: z.string(),
  kind: z.string().optional(),
  delta: z.string(),
});
const completedTextSchema = z.object({
  partId: z.string(),
  kind: z.literal("text"),
  value: z.string(),
});

/**
 * Folds eve stream events into the text a later snapshot would checkpoint, plus the part
 * still being written. Only the announcing delta of a part names its turn and kind, so later
 * deltas are placed by part ID. Completed text replaces what streamed, as in observeAnswer.
 */
export function createAnswerPreview({ deliveryId, steerDeliveryIds }: AnswerDeliveries) {
  const ids = [deliveryId, ...steerDeliveryIds];
  const turnIds = new Set<string>();
  const settled = new Set<string>();
  const parts = new Map<string, { turnId: string; text: string; completed: boolean }>();
  let finished = false;
  let state: AnswerPreview = { text: "", settled: false };
  const render = (): AnswerPreview => ({
    text: [...parts.values()]
      .filter((part) => turnIds.has(part.turnId) && (part.completed || part.text))
      .map((part) => part.text)
      .join("\n")
      .slice(0, MAX_TEXT),
    settled: finished || ids.every((id) => settled.has(id)),
  });
  return {
    /** Returns whether the preview changed. */
    read(event: SessionStreamEvent): boolean {
      if (event.type === "delivery.consumed" && ids.includes(event.data.deliveryId))
        turnIds.add(event.data.turnId);
      else if (event.type === "delivery.settled" && ids.includes(event.data.deliveryId)) {
        if (event.data.outcome !== "handled") finished = true;
        settled.add(event.data.deliveryId);
      } else if (event.type === "session.ended") finished = true;
      else if (event.type === "content.delta") {
        const delta = deltaSchema.safeParse(event.data);
        if (!delta.success) return false;
        const part = parts.get(delta.data.partId);
        if (part && !part.completed) part.text += delta.data.delta;
        else if (!part && delta.data.kind === "text" && event.scope?.turnId)
          parts.set(delta.data.partId, {
            turnId: event.scope.turnId,
            text: delta.data.delta,
            completed: false,
          });
      } else if (event.type === "content.completed" && event.scope?.turnId) {
        const part = completedTextSchema.safeParse(event.data);
        if (part.success)
          parts.set(part.data.partId, {
            turnId: event.scope.turnId,
            text: part.data.value,
            completed: true,
          });
        else parts.delete(event.data.partId);
      } else return false;
      const next = render();
      if (next.text === state.text && next.settled === state.settled) return false;
      state = next;
      return true;
    },
    current: () => state,
  };
}

/** eve's error code for a turn that ended without the structured reply. */
export const NO_REPLY_CODE = "OUTPUT_SCHEMA_NOT_FULFILLED";
const resultPartSchema = z.object({ kind: z.literal("result"), value: z.unknown() });
const textPartSchema = z.object({ kind: z.literal("text"), value: z.string() });

/**
 * Reads only the turns that consumed Atlas's own deliveries. Evidence comes from recorded
 * search results, never from what the model says it read.
 */
export function observeAnswer(
  events: readonly SessionStreamEvent[],
  { deliveryId, steerDeliveryIds }: AnswerDeliveries,
): AnswerObservation {
  const ids = [deliveryId, ...steerDeliveryIds];
  const ended = events.some((event) => event.type === "session.ended");
  const turnIds: string[] = [];
  const settled = new Set<string>();
  let unhandledDelivery = false;
  for (const event of events) {
    if (event.type === "delivery.consumed" && ids.includes(event.data.deliveryId))
      turnIds.push(event.data.turnId);
    else if (event.type === "delivery.settled" && ids.includes(event.data.deliveryId)) {
      if (event.data.outcome !== "handled") unhandledDelivery = true;
      settled.add(event.data.deliveryId);
    }
  }
  const scoped = events.filter(
    (event) => event.scope?.turnId !== undefined && turnIds.includes(event.scope.turnId),
  );
  const text = scoped
    .flatMap((event) => {
      const part = event.type === "content.completed" ? textPartSchema.safeParse(event.data) : null;
      return part?.success ? [part.data.value] : [];
    })
    .join("\n")
    .slice(0, MAX_TEXT);
  if (unhandledDelivery) return { status: "failed", text };
  const pending = ids.some((id) => !settled.has(id));
  if (pending && !ended) return { status: "running", text };
  // The last turn to take one of our inputs carries the answer to all of them.
  const turnId = turnIds.at(-1);
  const turn = events.find(
    (event) => event.type === "turn.settled" && event.data.turnId === turnId,
  );
  if (turn?.type !== "turn.settled") return { status: "failed", text };
  if (turn.data.outcome === "cancelled") return { status: "cancelled", text };
  if (pending || turn.data.outcome !== "completed") {
    // eve fails a turn at once when the model stops without calling the reply tool.
    const code = (turn.data as { error?: { code?: unknown } }).error?.code;
    const noReply = !pending && turn.data.outcome === "failed" && code === NO_REPLY_CODE;
    return { status: "failed", text, ...(noReply ? { noReply: true as const } : {}) };
  }

  const searches = new Set<string>();
  const researches = new Set<string>();
  const reads = new Set<string>();
  // The last read is the revision an edit is proposed against.
  let openNote: OpenNoteRead | undefined;
  const evidence = new Map<string, AnswerEvidence>();
  let searched = false;
  // Reading the open note grounds a proposal, but only a note search can establish no support.
  let readNote = false;
  let researchMissing = false;
  let result: { value: unknown; runId: string } | undefined;
  for (const event of scoped) {
    if (
      event.type === "call.requested" &&
      event.data.capability.kind === "tool" &&
      event.data.capability.name === "search_notes"
    )
      searches.add(event.data.callId);
    else if (
      event.type === "call.requested" &&
      event.data.capability.kind === "tool" &&
      event.data.capability.name === "research"
    )
      researches.add(event.data.callId);
    else if (
      event.type === "call.requested" &&
      event.data.capability.kind === "tool" &&
      event.data.capability.name === "read_open_note"
    )
      reads.add(event.data.callId);
    else if (event.type === "call.settled" && reads.has(event.data.callId)) {
      // No open note is an answerable outcome. A proposal without a read is rejected later.
      const read =
        event.data.outcome === "completed" ? readOpenNoteEvidence(event.data.output) : undefined;
      if (read) {
        readNote = true;
        openNote = read.read;
        for (const passage of read.evidence) evidence.set(passage.id, passage);
      }
    } else if (event.type === "call.settled" && searches.has(event.data.callId)) {
      if (event.data.outcome !== "completed") return { status: "failed", text };
      const passages = readSearchEvidence(event.data.output);
      if (!passages) return { status: "failed", text };
      searched = true;
      for (const passage of passages) evidence.set(passage.id, passage);
    } else if (event.type === "call.settled" && researches.has(event.data.callId)) {
      // Research is optional evidence. A failed or denied call never invalidates note evidence;
      // an answer that cites it will still fail because no web source was recorded.
      const research =
        event.data.outcome === "completed" ? readResearchEvidence(event.data.output) : undefined;
      researchMissing = research?.status !== "completed";
      if (research?.status === "completed")
        for (const source of research.evidence) evidence.set(source.id, source);
    } else if (event.type === "content.completed" && event.scope?.turnId === turnId) {
      const part = resultPartSchema.safeParse(event.data);
      if (part.success) result = { value: part.data.value, runId: event.data.runId };
    }
  }
  if (!result) return { status: "failed", text };
  const noSupport = z.object({ status: z.literal("no-support") }).safeParse(result.value).success;
  const grounded = searched || (readNote && !noSupport);
  if (!grounded) {
    if (searches.size || researches.size) return { status: "failed", text };
    const standalone = !reads.size && isStandaloneDraft(result.value);
    if (!standalone && !isGeneralKnowledgeOnly(result.value)) return { status: "failed", text };
  }
  const completedAt = Date.parse(turn.meta.at);
  return {
    status: "result",
    ...(result.runId && Number.isFinite(completedAt)
      ? { generation: generationFromEvents(scoped, result.runId, completedAt) }
      : {}),
    result: result.value,
    evidence: [...evidence.values()],
    ...(researchMissing ? { researchUnavailable: true as const } : {}),
    ...(openNote ? { openNote } : {}),
  };
}
