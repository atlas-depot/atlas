import { describe, expect, it, vi } from "vite-plus/test";
import { createApp } from "./app.ts";
import type { ConversationAnswerService } from "./conversation-answers.ts";
import type { ConversationService } from "./conversation-routes.ts";

// The promised cap, stated here so a changed server limit fails the test.
const MAX_OPEN_STREAMS_PER_OWNER = 4;

const id = "130c3220-dc86-4fb0-828d-0338cae029d3";
const key = "f943da92-132d-4a7d-bbe8-bd3c402cf745";
const conversation = {
  id,
  title: null,
  queuePaused: false,
  createdAt: "2026-11-10T12:00:00.000Z",
  updatedAt: "2026-11-10T12:00:00.000Z",
};
function fixture(authenticated = true) {
  const store = {
    createIdempotent: vi
      .fn<ConversationService["createIdempotent"]>()
      .mockResolvedValue({ status: "saved", value: conversation }),
    list: vi
      .fn<ConversationService["list"]>()
      .mockResolvedValue({ conversations: [conversation], nextCursor: null }),
    read: vi
      .fn<ConversationService["read"]>()
      .mockResolvedValue({ conversation, activeTurn: null, recovery: null }),
    messages: vi
      .fn<ConversationService["messages"]>()
      .mockResolvedValue({ messages: [], nextCursor: null }),
    delete: vi.fn<ConversationService["delete"]>().mockResolvedValue({ status: "deleted" }),
    updateNoteDraft: vi
      .fn<ConversationService["updateNoteDraft"]>()
      .mockResolvedValue({ status: "not_found" }),
    reviewNoteEdit: vi
      .fn<ConversationService["reviewNoteEdit"]>()
      .mockResolvedValue({ status: "not_found" }),
  };
  const recovery = vi.fn();
  const onNoteSaved = vi.fn(async (_noteId: string) => {});
  return {
    recovery,
    onNoteSaved,
    store,
    app: createApp(async () => (authenticated ? { userId: "verified-owner" } : null), {
      conversations: store,
      onNoteSaved,
      onRecoveryNeeded: recovery,
    }),
  };
}
const create = (body: unknown = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", "Idempotency-Key": key },
  body: JSON.stringify(body),
});

describe("conversation HTTP boundary", () => {
  it("requires identity on every route and takes ownership only from auth", async () => {
    const unauthenticated = fixture(false);
    for (const path of ["", `/${id}`, `/${id}/messages`])
      expect((await unauthenticated.app.request(`/api/conversations${path}`)).status).toBe(401);
    expect((await unauthenticated.app.request("/api/conversations", create())).status).toBe(401);
    expect(
      (await unauthenticated.app.request(`/api/conversations/${id}`, { method: "DELETE" })).status,
    ).toBe(401);
    const review = await unauthenticated.app.request(
      `/api/conversations/${id}/messages/${key}/note-edit`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "applied", accepted: 1, rejected: 0 }),
      },
    );
    expect(review.status).toBe(401);
    expect(unauthenticated.store.reviewNoteEdit).not.toHaveBeenCalled();
    const draft = await unauthenticated.app.request(
      `/api/conversations/${id}/messages/${key}/note-draft`,
      { ...create({ title: "A", content: "B", save: true, revision: 1 }), method: "PUT" },
    );
    expect(draft.status).toBe(401);
    expect(unauthenticated.store.updateNoteDraft).not.toHaveBeenCalled();
    const { app, store } = fixture();
    expect((await app.request("/api/conversations", create())).status).toBe(201);
    expect(store.createIdempotent).toHaveBeenCalledExactlyOnceWith("verified-owner", key, {});
    expect((await app.request("/api/conversations?ownerId=other")).status).toBe(400);
  });
  it("accepts only an empty creation object and a UUID idempotency key", async () => {
    const { app, store } = fixture();
    for (const body of [null, [], { title: "name" }, { ownerId: "other" }])
      expect((await app.request("/api/conversations", create(body))).status).toBe(400);
    expect((await app.request("/api/conversations", { method: "POST", body: "{}" })).status).toBe(
      400,
    );
    expect(store.createIdempotent).not.toHaveBeenCalled();
    store.createIdempotent.mockResolvedValue({ status: "conflict" });
    expect((await app.request("/api/conversations", create())).status).toBe(409);
  });
  it("bounds and validates cursors before touching storage", async () => {
    const { app, store } = fixture();
    for (const query of ["limit=0", "limit=101", "limit=1.5", "cursor=bad", "cursor="])
      expect((await app.request(`/api/conversations?${query}`)).status).toBe(400);
    expect(store.list).not.toHaveBeenCalled();
    expect((await app.request("/api/conversations")).status).toBe(200);
    expect(store.list).toHaveBeenCalledExactlyOnceWith("verified-owner", { limit: 50 });
    for (const cursor of ["-1", "0", "1e2", "2147483648"])
      expect((await app.request(`/api/conversations/${id}/messages?cursor=${cursor}`)).status).toBe(
        400,
      );
    expect(
      (await app.request(`/api/conversations/${id}/messages?limit=100&cursor=12`)).status,
    ).toBe(200);
    expect(store.messages).toHaveBeenCalledExactlyOnceWith("verified-owner", id, {
      limit: 100,
      cursor: "12",
    });
  });
  it("rejects a year-zero list cursor before querying PostgreSQL", async () => {
    const { app, store } = fixture();
    const cursor = Buffer.from(JSON.stringify({ id, createdAt: "0000-01-01T00:00:00Z" })).toString(
      "base64url",
    );
    expect((await app.request(`/api/conversations?cursor=${cursor}`)).status).toBe(400);
    expect(store.list).not.toHaveBeenCalled();
  });
  it("hides foreign and missing IDs and rejects delete bodies", async () => {
    const { app, store, recovery } = fixture();
    store.read.mockResolvedValue(undefined);
    store.messages.mockResolvedValue(undefined);
    store.delete.mockResolvedValue({ status: "not_found" });
    expect((await app.request(`/api/conversations/${id}`)).status).toBe(404);
    expect((await app.request(`/api/conversations/${id}/messages`)).status).toBe(404);
    expect((await app.request(`/api/conversations/${id}`, { method: "DELETE" })).status).toBe(404);
    expect(
      (await app.request(`/api/conversations/${id}`, { method: "DELETE", body: "{}" })).status,
    ).toBe(400);
    expect((await app.request("/api/conversations/not-uuid")).status).toBe(400);
    expect(recovery).not.toHaveBeenCalled();
    store.delete.mockResolvedValue({ status: "deleted" });
    expect((await app.request(`/api/conversations/${id}`, { method: "DELETE" })).status).toBe(204);
    expect(recovery).toHaveBeenCalledExactlyOnceWith("chat");
  });
  it("validates draft edits and wakes the index once for the newly created note", async () => {
    const { app, store, onNoteSaved } = fixture();
    const put = (body: unknown) =>
      app.request(`/api/conversations/${id}/messages/${key}/note-draft`, {
        ...create(body),
        method: "PUT",
      });
    const data = { title: "A", content: "B", save: true, revision: 1 };
    for (const body of [
      { ...data, owner: "foreign" },
      { ...data, revision: 0 },
      { ...data, save: "yes" },
      { ...data, discard: true },
    ])
      expect((await put(body)).status).toBe(400);
    expect(store.updateNoteDraft).not.toHaveBeenCalled();
    expect((await put(data)).status).toBe(404);
    expect(store.updateNoteDraft).toHaveBeenCalledExactlyOnceWith("verified-owner", id, key, data);
    store.updateNoteDraft.mockResolvedValueOnce({ status: "conflict" });
    expect((await put(data)).status).toBe(409);
    store.updateNoteDraft.mockResolvedValueOnce({ status: "ok", value: null, created: false });
    expect((await put({ ...data, save: false, discard: true })).status).toBe(204);
    expect(onNoteSaved).not.toHaveBeenCalled();
    const receipt = { status: "saved" as const, noteId: "07e04d16-dabe-4552-8321-bce66d50d7da" };
    store.updateNoteDraft
      .mockResolvedValueOnce({ status: "ok", value: receipt, created: true })
      .mockResolvedValueOnce({ status: "ok", value: receipt });
    expect(await (await put(data)).json()).toEqual(receipt);
    expect(await (await put(data)).json()).toEqual(receipt);
    expect(onNoteSaved).toHaveBeenCalledExactlyOnceWith(receipt.noteId);
  });
  it("records a review outcome only for a valid body and the verified owner's proposal", async () => {
    const { app, store } = fixture();
    const messageId = "8e3a1b93-5f5c-4d0e-8f4c-6f1d2c0b7a55";
    const put = (body: unknown) =>
      app.request(`/api/conversations/${id}/messages/${messageId}/note-edit`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const body of [
      { status: "applied", accepted: 0, rejected: 1 },
      { status: "dismissed", accepted: 1, rejected: 0 },
      { status: "pending", accepted: 0, rejected: 1 },
      { status: "stale", accepted: 0, rejected: 0 },
      { status: "applied", accepted: 1, rejected: 0, noteId: "other" },
    ])
      expect((await put(body)).status).toBe(400);
    expect(store.reviewNoteEdit).not.toHaveBeenCalled();
    const review = { status: "applied", accepted: 2, rejected: 1 };
    expect((await put(review)).status).toBe(404);
    expect(store.reviewNoteEdit).toHaveBeenCalledExactlyOnceWith(
      "verified-owner",
      id,
      messageId,
      review,
    );
    // Counts that do not fit the stored proposal are refused, not recorded.
    store.reviewNoteEdit.mockResolvedValueOnce({ status: "invalid" });
    expect((await put({ status: "dismissed", accepted: 0, rejected: 5 })).status).toBe(400);
    const notUuid = await app.request(`/api/conversations/${id}/messages/not-uuid/note-edit`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(review),
    });
    expect(notUuid.status).toBe(400);
    expect(store.reviewNoteEdit).toHaveBeenCalledTimes(2);
  });
  it("sanitizes storage failures and rejects unexpected metadata in public results", async () => {
    const { app, store } = fixture();
    store.read.mockRejectedValueOnce(new Error("secret runtime URL"));
    const result = await app.request(`/api/conversations/${id}`);
    expect(result.status).toBe(503);
    expect(await result.text()).not.toContain("secret");
    store.read.mockResolvedValue({
      conversation: { ...conversation, runtimeUrl: "private" },
      activeTurn: null,
    } as never);
    expect((await app.request(`/api/conversations/${id}`)).status).toBe(503);
  });
});

describe("conversation answer HTTP boundary", () => {
  const message = {
    id: "9d0f6a55-6f0e-4d0c-9a53-6f6b3a4c2b11",
    sequence: 1,
    text: "When is the meeting?",
    createdAt: "2026-11-10T12:00:00.000Z",
    role: "user" as const,
    deliveryPolicy: "steer" as const,
  };
  function answering(authenticated = true) {
    const base = fixture(authenticated);
    const answers = {
      send: vi
        .fn<ConversationAnswerService["send"]>()
        .mockResolvedValue({ status: "saved", value: message }),
      refresh: vi.fn<ConversationAnswerService["refresh"]>().mockResolvedValue(undefined),
      researchRequests: vi
        .fn<ConversationAnswerService["researchRequests"]>()
        .mockResolvedValue({ requests: [] }),
      decideResearchRequest: vi
        .fn<ConversationAnswerService["decideResearchRequest"]>()
        .mockResolvedValue({ status: "approved" }),
      stop: vi.fn<ConversationAnswerService["stop"]>().mockResolvedValue({ status: "not_found" }),
      resume: vi.fn<ConversationAnswerService["resume"]>().mockResolvedValue({ status: "resumed" }),
      regenerate: vi
        .fn<ConversationAnswerService["regenerate"]>()
        .mockResolvedValue({ status: "conflict" }),
      retry: vi.fn<ConversationAnswerService["retry"]>().mockResolvedValue({ status: "paused" }),
      sweep: vi.fn<ConversationAnswerService["sweep"]>(),
      follow: vi.fn<ConversationAnswerService["follow"]>(),
    };
    return {
      ...base,
      answers,
      app: createApp(async () => (authenticated ? { userId: "verified-owner" } : null), {
        conversations: base.store,
        answers,
      }),
    };
  }
  const send = (body: unknown, headers: Record<string, string> = { "Idempotency-Key": key }) => ({
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  it("authorizes before any answer work and passes only the verified owner and the caller's policy", async () => {
    const denied = answering(false);
    for (const path of [
      "messages",
      "stop",
      "resume",
      "research-requests",
      `research-requests/${id}/approve`,
      `turns/${id}/retry`,
      `turns/${id}/regenerate`,
    ])
      expect(
        (await denied.app.request(`/api/conversations/${id}/${path}`, send({ text: "x" }))).status,
      ).toBe(401);
    expect(denied.answers.send).not.toHaveBeenCalled();
    expect(denied.answers.researchRequests).not.toHaveBeenCalled();
    expect(denied.answers.decideResearchRequest).not.toHaveBeenCalled();

    const { app, answers } = answering();
    const response = await app.request(
      `/api/conversations/${id}/messages`,
      send({ text: "When is the meeting?", policy: "steer" }),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      message,
      conversation,
      activeTurn: null,
      recovery: null,
    });
    expect(answers.send).toHaveBeenCalledExactlyOnceWith("verified-owner", id, key, {
      text: "When is the meeting?",
      policy: "steer",
    });
    for (const body of [
      { text: " " },
      { text: "x", policy: "interrupt" },
      { text: "x", ownerId: "o" },
    ])
      expect((await app.request(`/api/conversations/${id}/messages`, send(body))).status).toBe(400);
    expect(
      (await app.request(`/api/conversations/${id}/messages`, send({ text: "x" }, {}))).status,
    ).toBe(400);
    expect(answers.send).toHaveBeenCalledOnce();
  });

  it("opens an answer stream only for the verified owner of the conversation", async () => {
    const denied = answering(false);
    expect((await denied.app.request(`/api/conversations/${id}/stream`)).status).toBe(401);
    expect(denied.store.read).not.toHaveBeenCalled();
    expect(denied.answers.follow).not.toHaveBeenCalled();

    const { app, store, answers } = answering();
    store.read.mockResolvedValueOnce(undefined);
    expect((await app.request(`/api/conversations/${id}/stream`)).status).toBe(404);
    expect(answers.follow).not.toHaveBeenCalled();

    answers.follow.mockImplementation(async function* () {
      yield { type: "end", reason: "idle" };
    });
    const opened = await app.request(`/api/conversations/${id}/stream`);
    expect(opened.headers.get("Content-Type")).toBe("text/event-stream; charset=utf-8");
    expect(await opened.text()).toContain('event: end\ndata: {"reason":"idle"}\n\n');
    expect(store.read).toHaveBeenNthCalledWith(2, "verified-owner", id);
    expect(answers.follow).toHaveBeenCalledExactlyOnceWith(
      "verified-owner",
      id,
      expect.any(AbortSignal),
    );
  });

  it(`holds at most ${MAX_OPEN_STREAMS_PER_OWNER} open answer streams per owner until one closes`, async () => {
    const { store, answers } = answering();
    const app = createApp(
      async (request) => ({ userId: request.headers.get("X-Test-Owner") ?? "verified-owner" }),
      { conversations: store, answers },
    );
    // Each relay stays open until its client leaves, like an answer waiting on the model.
    answers.follow.mockImplementation(async function* (_owner, _id, signal) {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      yield { type: "end", reason: "closed" };
    });
    const clients: AbortController[] = [];
    const open = (owner = "verified-owner") => {
      const client = new AbortController();
      clients.push(client);
      return app.request(`/api/conversations/${id}/stream`, {
        headers: { "X-Test-Owner": owner },
        signal: client.signal,
      });
    };
    try {
      for (let index = 0; index < MAX_OPEN_STREAMS_PER_OWNER; index += 1)
        expect((await open()).status).toBe(200);
      const refused = await open();
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
      expect(answers.follow).toHaveBeenCalledTimes(MAX_OPEN_STREAMS_PER_OWNER);
      expect((await open("other-owner")).status).toBe(200);

      clients[0]!.abort();
      await expect.poll(async () => (await open()).status).toBe(200);
    } finally {
      for (const client of clients) client.abort();
    }
  });

  it("frees a stream's slot when its answer ends", async () => {
    const { app, answers } = answering();
    answers.follow.mockImplementation(async function* () {
      yield { type: "end", reason: "finished" };
    });
    for (let index = 0; index <= MAX_OPEN_STREAMS_PER_OWNER; index += 1) {
      const response = await app.request(`/api/conversations/${id}/stream`);
      expect(response.status).toBe(200);
      await response.text();
    }
  });

  it("reports a refused steer, a rate limit and missing service instead of accepting silently", async () => {
    const { app, answers } = answering();
    const post = () => app.request(`/api/conversations/${id}/messages`, send({ text: "x" }));
    answers.send.mockResolvedValueOnce({ status: "policy_unsupported" });
    expect((await post()).status).toBe(409);
    answers.send.mockResolvedValueOnce({ status: "rate_limited", retryAfterSeconds: 7 });
    const limited = await post();
    expect([limited.status, limited.headers.get("Retry-After")]).toEqual([429, "7"]);
    answers.send.mockResolvedValueOnce({ status: "not_found" });
    expect((await post()).status).toBe(404);
    expect((await app.request(`/api/conversations/${id}/stop`, { method: "POST" })).status).toBe(
      404,
    );
    expect(
      (
        await app.request(`/api/conversations/${id}/turns/${id}/retry`, {
          method: "POST",
          headers: { "Idempotency-Key": key },
        })
      ).status,
    ).toBe(409);
    expect(
      (await fixture().app.request(`/api/conversations/${id}/messages`, send({ text: "x" })))
        .status,
    ).toBe(503);
  });

  it("stops, resumes and retries for the verified owner and returns the current conversation", async () => {
    const { app, answers } = answering();
    const post = (path: string, headers: Record<string, string> = {}) =>
      app.request(`/api/conversations/${id}/${path}`, { method: "POST", headers });
    answers.stop.mockResolvedValueOnce({
      status: "paused",
      message: undefined,
      allocationOperationId: null,
      summaryOperationId: "synthetic-summary",
    });
    for (const action of ["stop", "resume"] as const) {
      const response = await post(action);
      expect([response.status, await response.json()]).toEqual([
        200,
        { conversation, activeTurn: null, recovery: null },
      ]);
      expect(answers[action]).toHaveBeenCalledExactlyOnceWith("verified-owner", id);
    }
    const turnId = "6f1c2a8e-3b4d-4c5e-8f90-1a2b3c4d5e6f";
    for (const action of ["retry", "regenerate"] as const) {
      const path = `turns/${turnId}/${action}`;
      answers[action].mockResolvedValueOnce({ status: "saved", value: {} as never });
      const response = await post(path, { "Idempotency-Key": key });
      expect([response.status, await response.json()]).toEqual([
        202,
        { conversation, activeTurn: null, recovery: null },
      ]);
      expect(answers[action]).toHaveBeenCalledExactlyOnceWith("verified-owner", id, turnId, key);
      expect((await post(path)).status).toBe(400);
      expect(
        (await app.request(`/api/conversations/${id}/${path}`, send({ inputIds: [id] }))).status,
      ).toBe(400);
    }
  });

  it("continues existing work on a read instead of starting more", async () => {
    const { app, answers } = answering();
    expect((await app.request(`/api/conversations/${id}`)).status).toBe(200);
    expect(answers.refresh).toHaveBeenCalledExactlyOnceWith("verified-owner", id);
    expect(answers.send).not.toHaveBeenCalled();
  });
  it("exposes recovery separately from history without automatically resending input", async () => {
    const { app, answers, store } = answering();
    store.read.mockResolvedValue({
      conversation,
      activeTurn: null,
      recovery: { turnId: id, reason: "summary_failed" },
    });
    const response = await app.request(`/api/conversations/${id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      conversation,
      activeTurn: null,
      recovery: { turnId: id, reason: "summary_failed" },
    });
    expect(answers.send).not.toHaveBeenCalled();
    expect(answers.retry).not.toHaveBeenCalled();
  });

  it("presents the exact pending disclosure and binds decisions to its payload hash", async () => {
    const { app, answers } = answering();
    const requestId = "f23f4482-7f6c-48e5-90c7-07a3bb7bce35";
    const queryHash = "b".repeat(64);
    const requests = {
      requests: [
        {
          id: requestId,
          proposedQuery: "What did Northstar Labs announce?",
          queryHash,
          status: "pending" as const,
          expiresAt: "2026-11-13T12:02:00.000Z",
        },
      ],
    };
    answers.researchRequests.mockResolvedValueOnce(requests);
    const listed = await app.request(`/api/conversations/${id}/research-requests`);
    expect([listed.status, await listed.json()]).toEqual([200, requests]);
    expect(answers.researchRequests).toHaveBeenCalledExactlyOnceWith("verified-owner", id);

    const path = `/api/conversations/${id}/research-requests/${requestId}`;
    const approved = await app.request(`${path}/approve`, send({ queryHash }));
    expect([approved.status, await approved.json()]).toEqual([200, { status: "approved" }]);
    expect(answers.decideResearchRequest).toHaveBeenCalledExactlyOnceWith(
      "verified-owner",
      id,
      requestId,
      queryHash,
      "approve",
    );

    answers.decideResearchRequest.mockResolvedValueOnce({ status: "stale" });
    expect((await app.request(`${path}/approve`, send({ queryHash }))).status).toBe(409);
    expect((await app.request(`${path}/deny`, send({ queryHash: "wrong" }))).status).toBe(400);
  });
});
