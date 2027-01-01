import { describe, expect, it, vi } from "vite-plus/test";
import {
  createConversationClient,
  describeAssistantMessageState,
  describeConversationRecovery,
  formatConversationLabel,
} from "./conversation-store";
import { NotesRequestError } from "./notes-store";

const conversationId = "130c3220-dc86-4fb0-828d-0338cae029d3";
const operationKey = "f943da92-132d-4a7d-bbe8-bd3c402cf745";
const turnId = "6f1c2a8e-3b4d-4c5e-8f90-1a2b3c4d5e6f";
const messageId = "9d0f6a55-6f0e-4d0c-9a53-6f6b3a4c2b11";
const noteId = "f0a10b01-4b98-4d4a-aabb-000000000001";

const sampleConversation = {
  id: conversationId,
  title: null,
  queuePaused: false,
  createdAt: "2026-11-10T12:00:00.000Z",
  updatedAt: "2026-11-10T12:05:00.000Z",
};

describe("conversation client and presentation helpers", () => {
  it("lists, creates, reads, fetches messages, sends, stops, resumes, and deletes conversations", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, init });
      if (url.startsWith("/api/conversations?") || url === "/api/conversations") {
        if (init?.method === "POST") {
          return new Response(JSON.stringify(sampleConversation), { status: 201 });
        }
        return new Response(
          JSON.stringify({ conversations: [sampleConversation], nextCursor: "cursor-1" }),
          { status: 200 },
        );
      }
      if (url === `/api/conversations/${conversationId}` && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url === `/api/conversations/${conversationId}`) {
        return new Response(
          JSON.stringify({
            conversation: sampleConversation,
            activeTurn: null,
            recovery: null,
          }),
          { status: 200 },
        );
      }
      if (url.startsWith(`/api/conversations/${conversationId}/messages`)) {
        if (init?.method === "POST") {
          return new Response(
            JSON.stringify({
              message: {
                id: messageId,
                sequence: 1,
                text: "What is the incident status?",
                createdAt: "2026-11-10T12:01:00.000Z",
                role: "user",
                deliveryPolicy: "queue",
              },
              conversation: sampleConversation,
              activeTurn: null,
              recovery: null,
            }),
            { status: 202 },
          );
        }
        return new Response(
          JSON.stringify({
            messages: [
              {
                id: messageId,
                sequence: 1,
                text: "What is the incident status?",
                createdAt: "2026-11-10T12:01:00.000Z",
                role: "user",
                deliveryPolicy: "queue",
              },
            ],
            nextCursor: null,
          }),
          { status: 200 },
        );
      }
      if (
        (url === `/api/conversations/${conversationId}/stop` ||
          url === `/api/conversations/${conversationId}/resume`) &&
        init?.method === "POST"
      ) {
        return new Response(
          JSON.stringify({
            conversation: {
              ...sampleConversation,
              queuePaused: url.endsWith("/stop"),
            },
            activeTurn: null,
            recovery: null,
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    });

    const client = createConversationClient(fakeFetch);

    const listed = await client.list({ limit: 25, cursor: "prev-cursor" });
    expect(listed.conversations).toEqual([sampleConversation]);
    expect(listed.nextCursor).toBe("cursor-1");
    expect(calls[0]?.url).toBe("/api/conversations?limit=25&cursor=prev-cursor");

    const created = await client.create(operationKey.toUpperCase());
    expect(created).toEqual(sampleConversation);
    expect(calls[1]?.init?.headers).toEqual({
      "Content-Type": "application/json",
      "Idempotency-Key": operationKey,
    });

    const read = await client.read(conversationId);
    expect(read.conversation.id).toBe(conversationId);

    const history = await client.messages(conversationId, { limit: 50 });
    expect(history.messages).toHaveLength(1);

    const sent = await client.send(
      conversationId,
      { text: "What is the incident status?" },
      operationKey,
    );
    expect(sent.message.text).toBe("What is the incident status?");

    const stopped = await client.stop(conversationId);
    expect(stopped.conversation.queuePaused).toBe(true);

    const resumed = await client.resume(conversationId);
    expect(resumed.conversation.queuePaused).toBe(false);

    await client.delete(conversationId);
    expect(calls.at(-1)).toMatchObject({
      url: `/api/conversations/${conversationId}`,
      init: { method: "DELETE", credentials: "same-origin" },
    });
  });

  it("maps API error responses to NotesRequestError", async () => {
    const fakeFetch: typeof fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          error: { code: "SERVICE_UNAVAILABLE", message: "Storage offline" },
        }),
        { status: 503 },
      );
    });

    const client = createConversationClient(fakeFetch);
    await expect(client.list()).rejects.toEqual(new NotesRequestError(503, "SERVICE_UNAVAILABLE"));
  });

  it("reassembles streamed previews from events split across network chunks", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      `: open\n\nevent: preview\ndata: {"turnId":"${turnId}","off`,
      `set":0,"text":"Meeting at"}\n\nevent: pre`,
      `view\ndata: {"turnId":"${turnId}","offset":10,"text":" the caf`,
      `é"}\n`,
      `\n: keepalive\n\nevent: end\ndata: {"reason":"finished"}\n\n`,
    ].map((chunk) => encoder.encode(chunk));
    // The network can also cut between the two bytes of "é".
    chunks.splice(3, 1, chunks[3]!.slice(0, 1), chunks[3]!.slice(1));
    const fakeFetch: typeof fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              const chunk = chunks.shift();
              if (chunk) controller.enqueue(chunk);
              else controller.close();
            },
          }),
          { headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
        ),
    );
    const previews: string[] = [];
    const reason = await createConversationClient(fakeFetch).stream(conversationId, {
      signal: new AbortController().signal,
      onPreview: (preview) => previews.push(`${preview.turnId}:${preview.text}`),
    });
    expect(reason).toBe("finished");
    expect(previews).toEqual([`${turnId}:Meeting at`, `${turnId}:Meeting at the café`]);
  });

  it("ends a stream whose preview does not continue the received text", async () => {
    const frames = [
      `event: preview\ndata: {"turnId":"${turnId}","offset":0,"text":"Meeting"}\n\n`,
      `event: preview\ndata: {"turnId":"${turnId}","offset":3,"text":"ting at"}\n\n`,
      'event: end\ndata: {"reason":"finished"}\n\n',
    ];
    const fakeFetch: typeof fetch = vi.fn(
      async () =>
        new Response(frames.join(""), {
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        }),
    );
    const previews: string[] = [];
    const reason = await createConversationClient(fakeFetch).stream(conversationId, {
      signal: new AbortController().signal,
      onPreview: (preview) => previews.push(preview.text),
    });
    expect(reason).toBe("closed");
    expect(previews).toEqual(["Meeting"]);
  });

  // One network chunk per frame. The body ignores the request signal, like a read that has
  // already resolved when the caller stops.
  const streamOf = (frames: string[]) =>
    vi.fn<typeof fetch>(async () => {
      const chunks = frames.map((frame) => new TextEncoder().encode(frame));
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            const chunk = chunks.shift();
            if (chunk) controller.enqueue(chunk);
            else controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
      );
    });
  const preview = (offset: number, text: string) =>
    `event: preview\ndata: ${JSON.stringify({ turnId, offset, text })}\n\n`;

  it("hands no preview to a caller that stopped following", async () => {
    const frames = [preview(0, "Meeting"), preview(7, " at noon")];
    const stopped = streamOf(frames);
    const previews: string[] = [];
    expect(
      await createConversationClient(stopped).stream(conversationId, {
        signal: AbortSignal.abort(),
        onPreview: (value) => previews.push(value.text),
      }),
    ).toBe("closed");
    expect(stopped).not.toHaveBeenCalled();

    const following = new AbortController();
    expect(
      await createConversationClient(streamOf(frames)).stream(conversationId, {
        signal: following.signal,
        onPreview: (value) => {
          previews.push(value.text);
          following.abort();
        },
      }),
    ).toBe("closed");
    expect(previews).toEqual(["Meeting"]);
  });

  it("never shows a preview past its length cap", async () => {
    const previews: number[] = [];
    const reason = await createConversationClient(
      streamOf([preview(0, "Meeting"), preview(7, "x".repeat(100_000))]),
    ).stream(conversationId, {
      signal: new AbortController().signal,
      onPreview: (value) => previews.push(value.text.length),
    });
    expect(reason).toBe("closed");
    expect(previews).toEqual([7]);
  });

  it("formats conversation labels and distinguishes completed, no-support, and incomplete answers", () => {
    expect(formatConversationLabel(sampleConversation)).toBe("2026-11-10 12:00:00 UTC");
    expect(formatConversationLabel({ ...sampleConversation, title: "Library meeting" })).toBe(
      "Library meeting",
    );
    expect(
      formatConversationLabel({ ...sampleConversation, createdAt: "2026-11-10T12:00:42.000Z" }),
    ).toBe("2026-11-10 12:00:42 UTC");

    const completed = describeAssistantMessageState({
      id: messageId,
      sequence: 2,
      text: "The runbook specifies pgvector.",
      createdAt: "2026-11-10T12:02:00.000Z",
      role: "assistant",
      turnId,
      status: "completed",
      reason: null,
      inputIds: [operationKey],
      citations: [
        {
          source: {
            kind: "block",
            noteId,
            version: `"${noteId}:1"`,
            blockId: "block-1",
            headingPath: [],
          },
          excerpt: "pgvector indexes passages.",
          deleted: false,
          stale: false,
        },
      ],
    });
    expect(completed.isComplete).toBe(true);
    expect(completed.badge).toBe("Supported answer");
    expect(completed.warning).toBeNull();

    const general = describeAssistantMessageState({
      id: messageId,
      sequence: 2,
      text: "Canberra.",
      createdAt: "2026-11-10T12:02:00.000Z",
      role: "assistant",
      turnId,
      status: "completed",
      reason: null,
      inputIds: [operationKey],
      citations: [],
      claimCitations: [{ start: 0, end: 9, citationIndexes: [], basis: "general-knowledge" }],
    });
    expect(general).toMatchObject({ badge: "Answer", isComplete: true, warning: null });

    // A reply that only proposes note changes claims nothing, so it is not a supported answer.
    const noteEdit = {
      noteId,
      baseVersion: `"${noteId}:1"`,
      operations: [{ op: "append" as const, markdown: "Done." }],
      state: "pending" as const,
      accepted: 0,
      rejected: 0,
    };
    expect(
      describeAssistantMessageState({
        id: messageId,
        sequence: 2,
        text: "I suggest a closing line.",
        createdAt: "2026-11-10T12:02:00.000Z",
        role: "assistant",
        turnId,
        status: "completed",
        reason: null,
        inputIds: [operationKey],
        citations: [],
        noteEdit,
      }).badge,
    ).toBe("Suggested changes");
    expect(
      describeAssistantMessageState({
        id: messageId,
        sequence: 2,
        text: "Canberra. I suggest a closing line.",
        createdAt: "2026-11-10T12:02:00.000Z",
        role: "assistant",
        turnId,
        status: "completed",
        reason: null,
        inputIds: [operationKey],
        citations: [],
        claimCitations: [{ start: 0, end: 9, citationIndexes: [], basis: "general-knowledge" }],
        noteEdit,
      }).badge,
    ).toBe("Answer");

    const noSupport = describeAssistantMessageState({
      id: messageId,
      sequence: 3,
      text: "",
      createdAt: "2026-11-10T12:03:00.000Z",
      role: "assistant",
      turnId,
      status: "no-support",
      reason: null,
      inputIds: [operationKey],
      citations: [],
    });
    expect(noSupport.isComplete).toBe(false);
    expect(noSupport.badge).toBe("Insufficient evidence");
    expect(noSupport.warning).toBeNull();
    expect(noSupport.emptyFallback).toContain("enough information");

    const cancelled = describeAssistantMessageState({
      id: messageId,
      sequence: 4,
      text: "Partial output",
      createdAt: "2026-11-10T12:04:00.000Z",
      role: "assistant",
      turnId,
      status: "incomplete",
      reason: "cancelled",
      inputIds: [operationKey],
      citations: [],
    });
    expect(cancelled.isComplete).toBe(false);
    expect(cancelled.badge).toBe("Incomplete (cancelled)");
    expect(cancelled.warning).toContain("cancelled before completion");

    const failedEmpty = describeAssistantMessageState({
      id: messageId,
      sequence: 5,
      text: "",
      createdAt: "2026-11-10T12:05:00.000Z",
      role: "assistant",
      turnId,
      status: "incomplete",
      reason: "failed",
      inputIds: [operationKey],
      citations: [],
    });
    expect(failedEmpty.badge).toBe("Incomplete (failed)");
    expect(failedEmpty.emptyFallback).toContain("No answer text was published");

    expect(describeConversationRecovery({ turnId, reason: "source_changed" })).toContain(
      "queue is paused until you resume",
    );
    expect(describeConversationRecovery(null)).toBeNull();
  });
});
