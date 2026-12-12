import { apiErrorSchema } from "../../shared/http";
import {
  conversationHistorySchema,
  conversationIdSchema,
  conversationListSchema,
  conversationMessageSchema,
  conversationOperationKeySchema,
  conversationPageSchema,
  conversationReadSchema,
  conversationSchema,
  conversationSendSchema,
  conversationStreamEndSchema,
  conversationStreamPreviewSchema,
  createConversationSchema,
  sendConversationMessageSchema,
  type Conversation,
  type ConversationHistory,
  type ConversationList,
  type ConversationMessage,
  type ConversationRead,
  type ConversationSend,
  type ConversationStreamEndReason,
} from "../../shared/conversations";
import {
  researchDisclosureDecisionInputSchema,
  researchDisclosureDecisionSchema,
  researchDisclosureRequestsSchema,
  type ResearchDisclosureRequest,
} from "../../shared/research";
import {
  noteEditReviewSchema,
  type NoteEditReview,
  type NoteSelection,
} from "../../shared/note-edits";
import { boundedFetch } from "../lib/http";
import { NotesRequestError } from "./notes-store";

export type AssistantConversationMessage = Extract<ConversationMessage, { role: "assistant" }>;
export type UserConversationMessage = Extract<ConversationMessage, { role: "user" }>;

export interface ConversationClient {
  list(page?: { limit?: number; cursor?: string }): Promise<ConversationList>;
  create(key: string): Promise<Conversation>;
  read(id: string): Promise<ConversationRead>;
  messages(id: string, page?: { limit?: number; cursor?: string }): Promise<ConversationHistory>;
  researchRequests(id: string): Promise<ResearchDisclosureRequest[]>;
  decideResearch(
    id: string,
    request: Pick<ResearchDisclosureRequest, "id" | "queryHash">,
    decision: "approve" | "deny",
  ): Promise<void>;
  delete(id: string): Promise<void>;
  send(
    id: string,
    input: {
      text: string;
      policy?: "queue" | "steer";
      focusNoteId?: string;
      /** Blocks of the focus note the user selected as the scope of a requested change. */
      selection?: NoteSelection;
    },
    key: string,
  ): Promise<ConversationSend>;
  /**
   * Records how the user's review of a proposal ended, for the chat record only. It never
   * writes the note: accepted text is saved through the note API.
   */
  reviewNoteEdit?(
    id: string,
    messageId: string,
    review: NoteEditReview,
  ): Promise<AssistantConversationMessage>;
  regenerate(id: string, turnId: string, key: string): Promise<ConversationRead>;
  stop(id: string): Promise<ConversationRead>;
  resume(id: string): Promise<ConversationRead>;
  /**
   * Follows the running answer's live text until the server ends the stream. Resolves with the
   * end reason, or "closed" when the stream stops early or goes out of sync. Rejects when the
   * stream cannot open. Polling stays the source of truth either way.
   */
  stream?(
    id: string,
    options: { signal: AbortSignal; onPreview: (preview: ConversationPreview) => void },
  ): Promise<ConversationStreamEndReason>;
}

/** Live model text of a running turn, as relayed by the stream. */
export type ConversationPreview = { turnId: string; text: string };

/** The server writes a comment at least every 15 seconds. */
const STREAM_IDLE_MS = 45_000;
const MAX_PREVIEW = 100_000;

function buildPageQuery(page?: { limit?: number; cursor?: string }): string {
  if (!page) return "";
  const validated = conversationPageSchema.parse(page);
  const params = new URLSearchParams();
  params.set("limit", String(validated.limit));
  if (validated.cursor !== undefined) {
    params.set("cursor", validated.cursor);
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** Same-origin private API; credentials stay in the browser's HttpOnly cookie. */
export function createConversationClient(
  request: typeof fetch = globalThis.fetch,
  timeoutMs = 30_000,
): Required<ConversationClient> {
  async function sendRequest(path: string, init: RequestInit = {}): Promise<Response> {
    const result = await boundedFetch(
      `/api/conversations${path}`,
      {
        ...init,
        credentials: "same-origin",
      },
      timeoutMs,
      request,
    );
    if (!result.ok) {
      const error = apiErrorSchema.safeParse(await result.json().catch(() => null));
      throw new NotesRequestError(
        result.status,
        error.success ? error.data.error.code : "INVALID_RESPONSE",
      );
    }
    return result;
  }

  return {
    async list(page) {
      const query = buildPageQuery(page);
      const response = await sendRequest(query);
      return conversationListSchema.parse(await response.json());
    },

    async create(key) {
      const normalizedKey = conversationOperationKeySchema.parse(key);
      const body = createConversationSchema.parse({});
      const response = await sendRequest("", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": normalizedKey,
        },
        body: JSON.stringify(body),
      });
      return conversationSchema.parse(await response.json());
    },

    async read(id) {
      const normalizedId = conversationIdSchema.parse(id);
      const response = await sendRequest(`/${normalizedId}`);
      return conversationReadSchema.parse(await response.json());
    },

    async messages(id, page) {
      const normalizedId = conversationIdSchema.parse(id);
      const query = buildPageQuery(page);
      const response = await sendRequest(`/${normalizedId}/messages${query}`);
      return conversationHistorySchema.parse(await response.json());
    },

    async researchRequests(id) {
      const path = `/${conversationIdSchema.parse(id)}/research-requests`;
      const response = await sendRequest(path, { cache: "no-store" });
      const { requests } = researchDisclosureRequestsSchema.parse(await response.json());
      for (const { proposedQuery, queryHash } of requests) {
        const bytes = new TextEncoder().encode(proposedQuery);
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        const visibleQueryHash = Array.from(digest, (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        if (visibleQueryHash !== queryHash)
          throw new Error("Research request text does not match its hash.");
      }
      return requests;
    },

    async decideResearch(id, request, decision) {
      const path = `/${conversationIdSchema.parse(id)}/research-requests/${conversationIdSchema.parse(request.id)}`;
      const response = await sendRequest(`${path}/${decision}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          researchDisclosureDecisionInputSchema.parse({ queryHash: request.queryHash }),
        ),
      });
      const result = researchDisclosureDecisionSchema.parse(await response.json());
      if (result.status !== (decision === "approve" ? "approved" : "denied"))
        throw new Error("Unexpected research decision response.");
    },

    async delete(id) {
      const normalizedId = conversationIdSchema.parse(id);
      await sendRequest(`/${normalizedId}`, {
        method: "DELETE",
      });
    },

    async send(id, input, key) {
      const normalizedId = conversationIdSchema.parse(id);
      const normalizedKey = conversationOperationKeySchema.parse(key);
      const payload = sendConversationMessageSchema.parse(input);
      const response = await sendRequest(`/${normalizedId}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": normalizedKey,
        },
        body: JSON.stringify(payload),
      });
      return conversationSendSchema.parse(await response.json());
    },

    async reviewNoteEdit(id, messageId, review) {
      const conversation = conversationIdSchema.parse(id);
      const message = conversationIdSchema.parse(messageId);
      const response = await sendRequest(`/${conversation}/messages/${message}/note-edit`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(noteEditReviewSchema.parse(review)),
      });
      const parsed = conversationMessageSchema.parse(await response.json());
      if (parsed.role !== "assistant") throw new Error("Unexpected review response.");
      return parsed;
    },

    async regenerate(id, turnId, key) {
      const conversation = conversationIdSchema.parse(id);
      const turn = conversationIdSchema.parse(turnId);
      const response = await sendRequest(`/${conversation}/turns/${turn}/regenerate`, {
        method: "POST",
        headers: { "Idempotency-Key": conversationOperationKeySchema.parse(key) },
      });
      return conversationReadSchema.parse(await response.json());
    },

    async stop(id) {
      const normalizedId = conversationIdSchema.parse(id);
      const response = await sendRequest(`/${normalizedId}/stop`, {
        method: "POST",
      });
      return conversationReadSchema.parse(await response.json());
    },

    async resume(id) {
      const normalizedId = conversationIdSchema.parse(id);
      const response = await sendRequest(`/${normalizedId}/resume`, {
        method: "POST",
      });
      return conversationReadSchema.parse(await response.json());
    },

    async stream(id, { signal, onPreview }) {
      const normalizedId = conversationIdSchema.parse(id);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      let idle: ReturnType<typeof setTimeout> | undefined;
      const watch = () => {
        clearTimeout(idle);
        idle = setTimeout(abort, STREAM_IDLE_MS);
      };
      watch();
      try {
        const response = await request(`/api/conversations/${normalizedId}/stream`, {
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "text/event-stream" },
          signal: controller.signal,
        });
        const type = response.headers.get("Content-Type") ?? "";
        if (!response.ok || !response.body || !type.startsWith("text/event-stream")) {
          await response.body?.cancel().catch(() => undefined);
          throw new NotesRequestError(response.status, "STREAM_UNAVAILABLE");
        }
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let preview: ConversationPreview = { turnId: "", text: "" };
        let buffer = "";
        let event = "";
        let data: string[] = [];
        // Applies one event. Returns the end reason, or undefined to keep reading.
        const apply = (): ConversationStreamEndReason | undefined => {
          const payload = data.join("\n");
          const name = event;
          event = "";
          data = [];
          if (name !== "end" && name !== "preview") return undefined;
          let value: unknown;
          try {
            value = JSON.parse(payload);
          } catch {
            return "closed";
          }
          if (name === "end") {
            const end = conversationStreamEndSchema.safeParse(value);
            return end.success ? end.data.reason : "closed";
          }
          const next = conversationStreamPreviewSchema.safeParse(value);
          if (!next.success) return "closed";
          const { turnId, offset, text } = next.data;
          if (offset === 0) preview = { turnId, text };
          else if (turnId === preview.turnId && offset === preview.text.length)
            preview = { turnId, text: preview.text + text };
          // A gap means an event was lost: reconnecting restarts from a full preview.
          else return "closed";
          return preview.text.length > MAX_PREVIEW ? "closed" : undefined;
        };
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) return "closed";
            watch();
            buffer += chunk.value;
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            const before = preview;
            let reason: ConversationStreamEndReason | undefined;
            for (const raw of lines) {
              const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
              if (line === "") {
                if (data.length > 0) reason = apply();
                else event = "";
              } else if (!line.startsWith(":")) {
                const colon = line.indexOf(":");
                const field = colon < 0 ? line : line.slice(0, colon);
                const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
                if (field === "event") event = value;
                else if (field === "data") data.push(value);
              }
              if (reason) break;
            }
            // One update per network chunk keeps rendering proportional to arrivals.
            if (preview !== before && preview.turnId) onPreview(preview);
            if (reason) return reason;
          }
        } finally {
          void reader.cancel().catch(() => undefined);
        }
      } catch (error) {
        if (controller.signal.aborted) return "closed";
        throw error;
      } finally {
        clearTimeout(idle);
        signal.removeEventListener("abort", abort);
        controller.abort();
      }
    },
  };
}

export function formatConversationLabel(conversation: Conversation): string {
  if (conversation.title) return conversation.title;
  // Include seconds so conversations created in the same minute have distinct names,
  // delete confirmations and accessible labels.
  const timestamp = conversation.createdAt.slice(0, 19).replace("T", " ");
  return `${timestamp} UTC`;
}

export type AssistantAnswerPresentation = {
  badge: string;
  warning: string | null;
  emptyFallback: string | null;
  isComplete: boolean;
};

export function describeAssistantMessageState(
  message: AssistantConversationMessage,
): AssistantAnswerPresentation {
  if (message.status === "completed") {
    return {
      // A reply that only proposes changes to a note makes no claim to support.
      badge:
        message.noteEdit && !message.claimCitations?.length
          ? "Suggested changes"
          : message.claimCitations?.some((claim) => claim.basis === "general-knowledge")
            ? "Answer"
            : "Supported answer",
      warning: null,
      emptyFallback: null,
      isComplete: true,
    };
  }
  if (message.status === "no-support") {
    return {
      badge: "No note support",
      warning: "No supporting passage was found in your indexed notes for this turn.",
      emptyFallback:
        message.text.trim().length === 0 ? "No supporting passage was found in your notes." : null,
      isComplete: false,
    };
  }
  const cancelled = message.reason === "cancelled";
  return {
    badge: cancelled ? "Incomplete (cancelled)" : "Incomplete (failed)",
    warning: cancelled
      ? "This answer was cancelled before completion and is not treated as completed evidence."
      : "This answer ended with a failure before completion and is not treated as completed evidence.",
    emptyFallback:
      message.text.trim().length === 0
        ? cancelled
          ? "Answer generation was cancelled before any output was published."
          : "No answer text was published before this attempt failed."
        : null,
    isComplete: false,
  };
}

export function describeConversationRecovery(
  recovery: ConversationRead["recovery"],
): string | null {
  if (!recovery) return null;
  switch (recovery.reason) {
    case "source_changed":
      return "A cited or context source note changed or was deleted. The queue is paused until you resume.";
    case "context_budget":
      return "This conversation reached the context size limit for the last attempt. The queue is paused until you resume.";
    case "summary_failed":
      return "Earlier conversation context could not be compacted. The queue is paused until you resume.";
    case "history_unavailable":
      return "Earlier conversation history could not be verified for context. The queue is paused until you resume.";
    case "runtime_expired":
      return "The previous answer runtime session expired. The queue is paused until you resume.";
  }
}
