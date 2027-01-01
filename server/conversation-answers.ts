import { incompleteNoteRequest } from "../shared/incomplete-note.ts";
import { noteClarification } from "../shared/chat-drafts.ts";
import type { z } from "zod";
import type {
  ConversationStreamEndReason,
  sendConversationMessageSchema,
} from "../shared/conversations.ts";
import {
  resolveAnswer,
  unverifiedAnswer,
  type AnswerObservation,
  type AnswerRuntime,
  automaticRetryOperation,
  type NoteEditFocus,
} from "./conversation-answer.ts";
import type { createConversationCleanupStore } from "./db/conversation-cleanup.ts";
import type { createConversationTurns } from "./db/conversation-turns.ts";
import { requestedDraft, wantsSeparateDraft } from "./requested-draft.ts";
import { noteEditFocus } from "./note-edit-focus.ts";
import { retryDelayMs } from "../shared/recovery.ts";
import type { createConversationContextStore } from "./db/conversation-contexts.ts";
import {
  byteSize,
  composeContext,
  CONTEXT_LIMITS,
  mergeDependencies,
  type ContextCompactor,
} from "./conversation-context.ts";

/** Live answer text for one owner's running turn, then why the relay ended. */
export type AnswerStreamEvent =
  | { type: "preview"; turnId: string; text: string }
  | { type: "end"; reason: ConversationStreamEndReason };

/** Source access is rechecked at least this often while previews are relayed. */
const PREVIEW_AUTHORIZATION_MS = 1_000;

type Turns = ReturnType<typeof createConversationTurns>;
type Cleanup = ReturnType<typeof createConversationCleanupStore>;
type Turn = NonNullable<Awaited<ReturnType<Turns["dispatchState"]>>>["turn"];

/**
 * Atlas-authored line naming the note open beside chat. It carries only the note ID and, for a
 * change request, the JSON-quoted IDs of the selected blocks, never note text, so nothing a note
 * says can reach the prompt outside retrieved evidence.
 */
export function composeFocus(
  focusNoteId: string | null | undefined,
  question: string,
  selectionBlockIds?: readonly string[] | null,
): string {
  if (!focusNoteId) return question;
  // Block IDs are opaque note identities, JSON-quoted so they cannot read as prose.
  const selection = selectionBlockIds?.length
    ? ` Selected blocks: the user selected blocks ${JSON.stringify(selectionBlockIds)} of that note and asks for a change to them only.`
    : "";
  return `Open note: the user is viewing note ${focusNoteId} while asking. Except for a new draft based solely on user input, search it first with search_notes noteId "${focusNoteId}", then search all notes.${selection}\n\n${question}`;
}

/** Several accepted inputs become one question so one answer can address them together. */
export function composeQuestion(texts: readonly string[]): string {
  return texts.length === 1
    ? texts[0]!
    : texts.map((text, index) => `Question ${index + 1}:\n${text}`).join("\n\n");
}

function finalization(
  observation: Exclude<AnswerObservation, { status: "running" }>,
  turn: Turn,
  focus: NoteEditFocus | null,
  applyRequest: ReturnType<typeof requestedDraft>,
) {
  const incomplete = (reason: "failed" | "cancelled", text: string) => ({
    status: "incomplete" as const,
    reason,
    text,
    citations: [],
    expectedVersion: turn.checkpointVersion,
  });
  if (observation.status === "cancelled") return incomplete("cancelled", observation.text);
  if (observation.status === "failed" || observation.status === "expired")
    return incomplete("failed", observation.text);
  const resolved = resolveAnswer(
    observation.result,
    observation.evidence,
    observation.researchUnavailable,
    { openNote: observation.openNote, focus },
  );
  if (!resolved.ok) {
    // Log only the check that refused, never any of the reply.
    console.error("Conversation answer rejected.", { turnId: turn.id, reason: resolved.reason });
    return resolved.reason === "unknown_source" || resolved.reason === "excerpt_mismatch"
      ? unverifiedAnswer(turn.checkpointVersion)
      : incomplete("failed", "");
  }
  return {
    ...resolved.answer,
    ...(resolved.answer.status === "completed" && resolved.answer.noteDraft && applyRequest
      ? { noteDraft: applyRequest(resolved.answer.noteDraft) }
      : {}),
    ...(resolved.answer.status === "completed" &&
    resolved.answer.noteDraft &&
    observation.generation
      ? { generation: observation.generation }
      : {}),
    expectedVersion: turn.checkpointVersion,
    provenanceComplete: true,
    sourceDependencies: mergeDependencies(
      turn.sourceDependencies,
      observation.evidence.flatMap(({ source }) =>
        source.kind === "web" ? [] : [{ noteId: source.noteId, version: source.version }],
      ),
    ),
  };
}

/**
 * Drives answer attempts through short, repeatable steps. Postgres holds every decision and
 * no lock spans a runtime call, so any API process or the maintenance sweep can continue
 * where another stopped.
 */
export function createConversationAnswers({
  turns,
  cleanup,
  runtimeUrl,
  runtimeFor,
  contexts,
  compactorFor,
  onRecoveryNeeded,
}: {
  turns: Turns;
  cleanup: Cleanup;
  /** Immutable deployment URL, stored with the attempt before any runtime call. */
  runtimeUrl: string;
  runtimeFor: (baseUrl: string) => AnswerRuntime;
  contexts: ReturnType<typeof createConversationContextStore>;
  compactorFor: (baseUrl: string) => ContextCompactor;
  onRecoveryNeeded?: (kind: "chat") => void;
}) {
  const fail = (owner: string, conversationId: string, turn: Turn) =>
    turns.finalize(owner, conversationId, turn.id, {
      status: "incomplete",
      reason: "failed",
      text: "",
      citations: [],
      expectedVersion: turn.checkpointVersion,
    });

  /** Binds the running attempt to one session and delivers each input exactly once by key. */
  async function dispatch(owner: string, conversationId: string) {
    const state = await turns.dispatchState(owner, conversationId);
    if (!state) return undefined;
    const { turn, inputs } = state;
    // Explicit partial requests do not need model inference. Never infer missing
    // fields from a note, a selected passage, history or a batched instruction.
    const input = inputs[0];
    const partial =
      input &&
      inputs.length === 1 &&
      !input.steer &&
      !input.selectionBlockIds?.length &&
      !turn.allocationOperationId
        ? incompleteNoteRequest(input.text)
        : null;
    if (partial) {
      const { title, content } = partial;
      await turns.finalize(owner, conversationId, turn.id, {
        status: "completed",
        expectedVersion: turn.checkpointVersion,
        text: title
          ? "Add the note content before saving."
          : content
            ? "Add a title before saving."
            : noteClarification,
        citations: [],
        provenanceComplete: true,
        ...(title || content ? { noteDraft: { title, markdown: content } } : {}),
      });
      return { clarified: true } as const;
    }
    let context;
    try {
      context = await contexts.prepare(owner, conversationId, turn.id, runtimeUrl);
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "ZodError") throw error;
      await contexts.recover(owner, conversationId, turn.id, "history_unavailable");
    }
    if (!context) {
      const updated = await turns.dispatchState(owner, conversationId);
      if (updated?.turn.contextRecovery) await fail(owner, conversationId, updated.turn);
      return undefined;
    }
    if (context.state === "recovery") {
      await contexts.recover(
        owner,
        conversationId,
        turn.id,
        turn.contextRecovery ?? "source_changed",
      );
      await fail(owner, conversationId, turn);
      return undefined;
    }
    if (context.state === "summarizing") {
      if (!(await contexts.summaryWindowOpen(context.operationId))) {
        if (!(await contexts.recoverSummarizing(owner, conversationId, turn.id, "summary_failed")))
          return { summaryPublished: true } as const;
        await fail(owner, conversationId, turn);
        return undefined;
      }
      const compactor = compactorFor(context.runtimeUrl);
      const sessionId = context.sessionId ?? (await compactor.allocate(context.operationId));
      if (!(await contexts.bindSummary(owner, context, sessionId))) return undefined;
      let deliveryId = context.deliveryId;
      if (!deliveryId) {
        // The snapshot predates allocation. A deletion or edit since then must not place
        // historical text in the new session.
        if (!(await contexts.summaryAuthorized(sessionId))) {
          if (
            !(await contexts.recoverSummarizing(owner, conversationId, turn.id, "source_changed"))
          )
            return { summaryPublished: true } as const;
          await fail(owner, conversationId, turn);
          return undefined;
        }
        const receipt = await compactor.submit(
          sessionId,
          context.operationId,
          context.summaryInput!,
        );
        if (receipt.status !== "delivered") {
          if (
            !(await contexts.recoverSummarizing(
              owner,
              conversationId,
              turn.id,
              receipt.status === "expired" ? "runtime_expired" : "context_budget",
            ))
          )
            return { summaryPublished: true } as const;
          await fail(owner, conversationId, turn);
          return undefined;
        }
        deliveryId = receipt.deliveryId;
        if (!(await contexts.bindSummary(owner, context, sessionId, deliveryId))) return undefined;
      }
      const observation = await compactor.inspect(sessionId, deliveryId);
      if (observation.status === "running") {
        await turns.touch(turn.id);
        return undefined;
      }
      if (observation.status === "failed" || observation.status === "expired") {
        if (
          !(await contexts.recoverSummarizing(
            owner,
            conversationId,
            turn.id,
            observation.status === "expired" ? "runtime_expired" : "summary_failed",
          ))
        )
          return { summaryPublished: true } as const;
        await fail(owner, conversationId, turn);
        return undefined;
      }
      if (!(await contexts.publishSummary(owner, context, observation.result))) {
        // A concurrent reader may have published this summary first. Continue only when the
        // durable context is ready; otherwise surface the concrete recovery state.
        const latest = await contexts.prepare(owner, conversationId, turn.id, context.runtimeUrl);
        if (latest?.state === "ready") return { summaryPublished: true } as const;
        if (latest?.state === "recovery") {
          await contexts.recover(owner, conversationId, turn.id, "source_changed");
          await fail(owner, conversationId, turn);
          return undefined;
        }
        const updated = await turns.dispatchState(owner, conversationId);
        if (updated?.turn.contextRecovery) await fail(owner, conversationId, updated.turn);
        return undefined;
      }
      // Continue the same attempt on the next bounded pass; never send an uncommitted summary.
      return { summaryPublished: true } as const;
    }
    const openingInputs = inputs.filter((input) => !input.steer);
    const opening = openingInputs.map((input) => input.text);
    // The newest message decides which note was open when the user asked.
    const question = composeFocus(
      openingInputs.at(-1)?.focusNoteId,
      composeContext(context.summary, context.recent, composeQuestion(opening)),
      openingInputs.at(-1)?.selectionBlockIds,
    );
    // A steer can arrive after a note switch. Budget the exact text we deliver.
    const steers = inputs
      .filter((input) => input.steer)
      .map((input) => ({
        ...input,
        text: composeFocus(input.focusNoteId, input.text, input.selectionBlockIds),
      }));
    const promptBytes = steers.reduce(
      (size, input) => size + byteSize(input.text),
      byteSize(question),
    );
    if (promptBytes > CONTEXT_LIMITS.promptBytes) {
      await contexts.recover(owner, conversationId, turn.id, "context_budget");
      await fail(owner, conversationId, turn);
      return undefined;
    }
    const runtime = runtimeFor(turn.runtimeUrl ?? runtimeUrl);
    // The attempt ID is the allocation and delivery key, so a crash at any step converges.
    if (!turn.allocationOperationId) {
      const prepared = await cleanup.prepareRuntime(owner, conversationId, turn.id, {
        allocationOperationId: turn.id,
        runtimeUrl,
      });
      if (prepared.status !== "prepared") return undefined;
    }
    let sessionId = turn.sessionId;
    if (!sessionId) {
      sessionId = await runtime.allocate(turn.id);
      const bound = await cleanup.bindRuntime(owner, conversationId, turn.id, turn.id, sessionId);
      if (bound.status !== "bound") return undefined;
    }
    let deliveryId = turn.deliveryId;
    if (!deliveryId) {
      // The snapshot predates allocation. A source deleted since then, even before the
      // cleanup intent existed, must not have its derived context placed in the new session.
      if (!(await turns.contextAuthorized(sessionId))) {
        await contexts.recover(owner, conversationId, turn.id, "source_changed");
        return void (await fail(owner, conversationId, turn));
      }
      const receipt = await runtime.submit(
        sessionId,
        turn.id,
        question,
        wantsSeparateDraft(openingInputs),
      );
      if (receipt.status !== "delivered") {
        await contexts.recover(
          owner,
          conversationId,
          turn.id,
          receipt.status === "expired" ? "runtime_expired" : "context_budget",
        );
        return void (await fail(owner, conversationId, turn));
      }
      deliveryId = receipt.deliveryId;
      await turns.recordDelivery(owner, conversationId, turn.id, deliveryId);
    }
    const steerDeliveryIds: string[] = [];
    for (const input of steers) {
      if (input.deliveryId) {
        steerDeliveryIds.push(input.deliveryId);
        continue;
      }
      const receipt = await runtime.steer(sessionId, input.id, input.text);
      if (receipt.status !== "delivered") {
        await contexts.recover(
          owner,
          conversationId,
          turn.id,
          receipt.status === "expired" ? "runtime_expired" : "context_budget",
        );
        return void (await fail(owner, conversationId, turn));
      }
      await turns.recordDelivery(owner, conversationId, turn.id, receipt.deliveryId, input.id);
      steerDeliveryIds.push(receipt.deliveryId);
    }
    return {
      turn: {
        ...turn,
        sourceDependencies: mergeDependencies(turn.sourceDependencies, context.sources),
      },
      // The newest accepted input decides which note this attempt may propose changes to.
      focus: noteEditFocus(inputs),
      applyRequest: requestedDraft(inputs),
      runtime,
      sessionId,
      deliveryId,
      steerDeliveryIds,
    };
  }

  /** One pass: start or continue the attempt, publish it if it ended, then take the queue. */
  async function advance(owner: string, conversationId: string) {
    for (let pass = 0; pass < 2; pass++) {
      const next = await turns.startNext(owner, conversationId);
      if (next.status !== "busy" && next.status !== "started") return;
      const bound = await dispatch(owner, conversationId);
      if (!bound) return;
      if ("summaryPublished" in bound || "clarified" in bound) continue;
      const { turn, focus, runtime, sessionId, deliveryId, steerDeliveryIds } = bound;
      const observation = await runtime.inspect(sessionId, { deliveryId, steerDeliveryIds });
      if (observation.status === "running") {
        if (observation.text !== (turn.runningText ?? ""))
          await turns.checkpoint(
            owner,
            conversationId,
            turn.id,
            turn.checkpointVersion,
            observation.text,
          );
        else await turns.touch(turn.id);
        return;
      }
      if (observation.status === "expired")
        await contexts.recover(owner, conversationId, turn.id, "runtime_expired");
      await turns.finalize(
        owner,
        conversationId,
        turn.id,
        finalization(observation, turn, focus, bound.applyRequest),
      );
      // The model sometimes writes its preview text and stops without the reply. Nothing was
      // wrong with the inputs, so they are repeated once in a fresh session through the same
      // path as a user's Retry. A retry is never retried, and one that cannot start (paused
      // queue, owner at capacity, send budget spent, another turn or the user's own retry
      // started first) leaves the failed answer as it is.
      if (observation.status === "failed" && observation.noReply && !turn.retryOfId) {
        const inputIds = await turns.attemptInputs(owner, conversationId, turn.id);
        if (inputIds?.length)
          await turns.startAttempt(owner, conversationId, automaticRetryOperation(turn.id), {
            inputIds,
            retryOfId: turn.id,
          });
      }
    }
  }

  /** Runtime trouble never undoes accepted input. The next read or the sweep continues. */
  async function advanceQuietly(owner: string, conversationId: string) {
    try {
      await advance(owner, conversationId);
    } catch {
      // Accepted state is already durable. No content or provider detail is logged.
    }
  }

  // Arm recovery after commit, before the first runtime call can lose its response.
  function advanceAccepted(owner: string, conversationId: string) {
    onRecoveryNeeded?.("chat");
    return advanceQuietly(owner, conversationId);
  }

  async function retire(
    intent: Pick<
      Awaited<ReturnType<Cleanup["pending"]>>[number],
      | "ownerId"
      | "conversationId"
      | "allocationOperationId"
      | "runtimeUrl"
      | "sessionId"
      | "attempts"
      | "purpose"
    >,
  ) {
    const runtime =
      intent.purpose === "summary"
        ? compactorFor(intent.runtimeUrl)
        : runtimeFor(intent.runtimeUrl);
    try {
      let sessionId = intent.sessionId;
      if (!sessionId) {
        // Repeating the stable allocation returns the same session without starting a model.
        sessionId = await runtime.allocate(intent.allocationOperationId);
        if (!(await cleanup.bindIntent(intent.allocationOperationId, sessionId))) return false;
      }
      await runtime.retire(sessionId);
      return await cleanup.confirmRetired(intent.allocationOperationId, sessionId);
    } catch {
      await cleanup.recordFailure(
        intent.allocationOperationId,
        intent.sessionId ? "cleanup_failed" : "allocation_unknown",
        new Date(Date.now() + 1_000 + retryDelayMs(intent.attempts + 1)).toISOString(),
      );
      return false;
    }
  }

  /** Ends sessions of finished, stopped or deleted work. Unknown outcomes stay pending. */
  async function sweepCleanup(limit: number) {
    let pending = 0;
    for (const intent of await cleanup.pending(limit)) if (!(await retire(intent))) pending++;
    return pending;
  }

  /** Repeat the original inputs and steers in a fresh session while preserving both messages. */
  async function repeat(
    owner: string,
    conversationId: string,
    operationId: string,
    target: { retryOfId: string } | { regenerateOfId: string },
  ) {
    const turnId = "retryOfId" in target ? target.retryOfId : target.regenerateOfId;
    const inputIds = await turns.attemptInputs(owner, conversationId, turnId);
    if (!inputIds?.length) return { status: "not_found" as const };
    const started = await turns.startAttempt(owner, conversationId, operationId, {
      inputIds,
      ...target,
    });
    if (started.status === "saved") await advanceAccepted(owner, conversationId);
    return started;
  }

  return {
    /** Accepts one input and starts or steers work. A replay never spends admission twice. */
    async send(
      owner: string,
      conversationId: string,
      operationId: string,
      input: z.input<typeof sendConversationMessageSchema>,
    ) {
      const accepted = await turns.acceptInput(owner, conversationId, operationId, input);
      if (accepted.status === "saved") await advanceAccepted(owner, conversationId);
      return accepted;
    },

    researchRequests: (owner: string, conversationId: string) =>
      turns.research.list(owner, conversationId),

    decideResearchRequest: (
      owner: string,
      conversationId: string,
      requestId: string,
      expectedHash: string,
      decision: "approve" | "deny",
    ) => turns.research.decide(owner, conversationId, requestId, expectedHash, decision),

    /** Called by reads so a reconnect continues existing work instead of starting more. */
    refresh: advanceQuietly,

    /**
     * Relays the running turn's live text. Read-only: polling still checkpoints, publishes and
     * finalizes. A preview is sent only while the turn's sources still authorize its context;
     * when they stop, an empty preview withdraws the text before the relay ends.
     */
    async *follow(
      owner: string,
      conversationId: string,
      signal: AbortSignal,
    ): AsyncGenerator<AnswerStreamEvent> {
      const state = await turns.dispatchState(owner, conversationId);
      if (!state) {
        yield { type: "end", reason: "idle" };
        return;
      }
      const { turn, inputs } = state;
      const runtime = runtimeFor(turn.runtimeUrl ?? runtimeUrl);
      const { sessionId, deliveryId } = turn;
      if (!sessionId || !deliveryId || !runtime.follow) {
        yield { type: "end", reason: "closed" };
        return;
      }
      let checkedAt = -Infinity;
      const authorized = async () => {
        if (Date.now() - checkedAt < PREVIEW_AUTHORIZATION_MS) return true;
        if (!(await turns.contextAuthorized(sessionId))) return false;
        checkedAt = Date.now();
        return true;
      };
      if (!(await authorized())) {
        yield { type: "end", reason: "closed" };
        return;
      }
      const steerDeliveryIds = inputs.flatMap((input) =>
        input.steer && input.deliveryId ? [input.deliveryId] : [],
      );
      try {
        for await (const preview of runtime.follow(
          sessionId,
          { deliveryId, steerDeliveryIds },
          signal,
        )) {
          if (!(await authorized())) {
            yield { type: "preview", turnId: turn.id, text: "" };
            yield { type: "end", reason: "closed" };
            return;
          }
          yield { type: "preview", turnId: turn.id, text: preview.text };
          if (preview.settled) {
            yield { type: "end", reason: "finished" };
            return;
          }
        }
      } catch {
        // The poll still owns the answer. No content or provider detail is logged.
      }
      yield { type: "end", reason: "closed" };
    },

    /** Cancels the active attempt and pauses the queue. Accepted inputs stay queued. */
    async stop(owner: string, conversationId: string) {
      const stopped = await turns.stop(owner, conversationId);
      if (stopped.status === "paused") {
        const operations = [stopped.allocationOperationId, stopped.summaryOperationId].filter(
          (id): id is string => id !== null,
        );
        if (operations.length) onRecoveryNeeded?.("chat");
        for (const intent of await cleanup.retireExact(owner, conversationId, operations))
          await retire(intent);
      }
      return stopped;
    },

    async resume(owner: string, conversationId: string) {
      const resumed = await turns.resume(owner, conversationId);
      if (resumed.status === "resumed") await advanceAccepted(owner, conversationId);
      return resumed;
    },

    retry: (owner: string, conversationId: string, turnId: string, operationId: string) =>
      repeat(owner, conversationId, operationId, { retryOfId: turnId }),
    regenerate: (owner: string, conversationId: string, turnId: string, operationId: string) =>
      repeat(owner, conversationId, operationId, { regenerateOfId: turnId }),

    /** Maintenance: continue attempts no reader is watching, then retire finished sessions. */
    async sweep(limit: number) {
      await turns.research.expire();
      for (const { ownerId, conversationId, turnId } of await turns.unobserved(limit, 30_000)) {
        // Rotate first, so an attempt whose runtime keeps failing cannot starve the others.
        await turns.touch(turnId);
        await advanceQuietly(ownerId, conversationId);
      }
      for (const { ownerId, conversationId } of await turns.runnableQueues(limit))
        await advanceQuietly(ownerId, conversationId);
      return { cleanupPending: await sweepCleanup(limit) };
    },
  };
}
export type ConversationAnswerService = ReturnType<typeof createConversationAnswers>;
