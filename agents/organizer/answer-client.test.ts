import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEvent, SessionStreamEvent } from "eve/client";
import { evidenceId, resolveAnswer } from "../../server/conversation-answer.ts";
import type { NotePassageSource } from "../../shared/passages.ts";
import { createDurableEveAnswerer, observeAnswer } from "./answer-client.ts";
import { isChatSession, isOrganizeSession } from "./job.ts";
import { createQueryEmbeddingCache } from "../../server/query-embedding-cache.ts";
import { searchOwnedNotes } from "./note-search-tool.ts";

const serviceToken = "synthetic-only-organizer-service-token";
const source: NotePassageSource = {
  kind: "block",
  noteId: "389e1044-164c-4931-b054-0384d66b9523",
  version: '"389e1044-164c-4931-b054-0384d66b9523:1"',
  blockId: "meeting-block",
  headingPath: [],
};
const passage = { id: evidenceId(source), text: "Meeting at the library at 14:00.", source };
const webSource = {
  kind: "web" as const,
  url: "https://example.test/meeting",
  title: "Official meeting notice",
  retrievedAt: "2026-11-11T00:00:00.000Z",
};
const webEvidence = {
  id: evidenceId(webSource),
  text: "The public meeting is on Friday.",
  source: webSource,
};
const researchOutput = {
  status: "completed",
  question: "When is the public meeting?",
  text: webEvidence.text,
  sources: [{ id: webEvidence.id, source: webSource, snippet: webEvidence.text }],
};
const answer = {
  status: "completed",
  claims: [
    { text: "At 14:00.", citations: [{ passageId: passage.id, excerpt: "library at 14:00" }] },
  ],
  missingEvidence: "",
};
// The stream types predate structured results, so synthetic events are widened here only.
const event = (input: object) =>
  ({
    ...(input as SessionEvent),
    meta: { at: "2026-11-11T00:00:00.000Z", position: { line: 0, index: 0 } },
  }) as SessionStreamEvent;
const consumed = (deliveryId: string, turnId: string) =>
  event({ type: "delivery.consumed", data: { deliveryId, turnId, parts: [] } });
const settled = (deliveryId: string, turnId: string) =>
  event({ type: "delivery.settled", data: { deliveryId, turnId, outcome: "handled" } });
const turnSettled = (turnId: string, outcome = "completed") =>
  event({ type: "turn.settled", scope: { turnId }, data: { turnId, outcome } });
const search = (turnId: string, callId: string, name: string, output: unknown) => [
  event({
    type: "call.requested",
    scope: { turnId },
    data: { callId, owner: { runId: "model-1" }, capability: { kind: "tool", name } },
  }),
  event({
    type: "call.settled",
    scope: { turnId },
    data: { callId, outcome: "completed", output },
  }),
];
const reply = (turnId: string, value: unknown) =>
  event({
    type: "content.completed",
    scope: { turnId },
    data: { partId: `reply-${turnId}`, kind: "result", value },
  });
const deliveries = { deliveryId: "delivery-1", steerDeliveryIds: [] as string[] };

await test("evidence is the recorded search output of Atlas's own turn, not what the model or another turn claims", () => {
  const other = { ...source, blockId: "other-turn-block" };
  const observation = observeAnswer(
    [
      ...search("turn-0", "search-0", "search_notes", {
        passages: [{ id: evidenceId(other), text: "Earlier turn", source: other }],
      }),
      consumed("delivery-1", "turn-1"),
      ...search("turn-1", "search-1", "search_notes", { passages: [passage] }),
      ...search("turn-1", "other-1", "unavailable_tool", {
        passages: [{ id: evidenceId(other), text: "Not a note search", source: other }],
      }),
      reply("turn-1", answer),
      turnSettled("turn-1"),
      settled("delivery-1", "turn-1"),
    ],
    deliveries,
  );
  assert.deepEqual(observation, { status: "result", result: answer, evidence: [passage] });
});

await test("the last completed read of the open note is the revision an edit may be proposed against", () => {
  const moved = { ...source, version: '"389e1044-164c-4931-b054-0384d66b9523:2"' };
  const read = (from: NotePassageSource) => ({
    status: "read",
    note: { noteId: from.noteId, version: from.version },
    passages: [{ id: evidenceId(from), text: passage.text, source: from }],
    truncated: false,
  });
  const edit = {
    status: "completed",
    claims: [],
    missingEvidence: "",
    noteEdit: { summary: "A table.", operations: [{ op: "append", markdown: "| a |\n| - |" }] },
  };
  const events = (...calls: SessionStreamEvent[]) => [
    consumed("delivery-1", "turn-1"),
    ...calls,
    reply("turn-1", edit),
    turnSettled("turn-1"),
    settled("delivery-1", "turn-1"),
  ];
  const observation = observeAnswer(
    events(
      ...search("turn-1", "read-1", "read_open_note", read(source)),
      ...search("turn-1", "read-2", "read_open_note", read(moved)),
    ),
    deliveries,
  );
  assert.equal(observation.status, "result");
  if (observation.status !== "result") return;
  assert.deepEqual(observation.openNote, {
    noteId: source.noteId,
    version: moved.version,
    blockIds: ["meeting-block"],
  });
  // A proposal with no usable read is still a result here; resolveAnswer then refuses it.
  const unread = observeAnswer(
    events(
      ...search("turn-1", "search-1", "search_notes", { passages: [passage] }),
      ...search("turn-1", "read-1", "read_open_note", {
        status: "unavailable",
        reason: "no_open_note",
      }),
    ),
    deliveries,
  );
  assert.equal(unread.status, "result");
  if (unread.status !== "result") return;
  assert.equal(unread.openNote, undefined);
  assert.deepEqual(
    resolveAnswer(unread.result, unread.evidence, false, {
      openNote: unread.openNote,
      focus: { noteId: source.noteId, blockIds: null },
    }),
    { ok: false, reason: "invalid_note_edit" },
  );
  // An edit reply with no retrieval at all is not general knowledge, so the attempt fails.
  assert.equal(observeAnswer(events(), deliveries).status, "failed");
  // A read of the open note grounds a proposal but not a claim that the notes hold nothing.
  const noSupport = { status: "no-support", claims: [], missingEvidence: "Not recorded." };
  const answered = (...calls: SessionStreamEvent[]) =>
    observeAnswer(
      [
        consumed("delivery-1", "turn-1"),
        ...calls,
        reply("turn-1", noSupport),
        turnSettled("turn-1"),
        settled("delivery-1", "turn-1"),
      ],
      deliveries,
    ).status;
  const opened = search("turn-1", "read-1", "read_open_note", read(source));
  assert.equal(answered(...opened), "failed");
  assert.equal(
    answered(...opened, ...search("turn-1", "search-1", "search_notes", { passages: [] })),
    "result",
  );
});

await test("a successful research tool contributes distinct, server-verified web evidence", () => {
  const mixedAnswer = {
    status: "completed",
    claims: [
      {
        text: "The note gives 14:00.",
        citations: [{ passageId: passage.id, excerpt: "library at 14:00" }],
      },
      {
        text: "The public meeting is on Friday.",
        citations: [{ passageId: webEvidence.id, excerpt: "public meeting is on Friday" }],
      },
    ],
    missingEvidence: "",
  };
  const observation = observeAnswer(
    [
      consumed("delivery-1", "turn-1"),
      ...search("turn-1", "notes-1", "search_notes", { passages: [passage] }),
      ...search("turn-1", "research-1", "research", researchOutput),
      reply("turn-1", mixedAnswer),
      turnSettled("turn-1"),
      settled("delivery-1", "turn-1"),
    ],
    deliveries,
  );
  assert.deepEqual(observation, {
    status: "result",
    result: mixedAnswer,
    evidence: [passage, webEvidence],
  });
});

for (const reason of ["denied", "expired", "cancelled", "stale"] as const) {
  await test(`a ${reason} research request permits a no-support reply and requires a notice`, () => {
    const noSupport = {
      status: "no-support",
      claims: [],
      missingEvidence: "No source supports this yet.",
    };
    const observation = observeAnswer(
      [
        consumed("delivery-1", "turn-1"),
        ...search("turn-1", "notes-1", "search_notes", { passages: [] }),
        ...search("turn-1", "research-1", "research", {
          status: "not_performed",
          reason,
        }),
        reply("turn-1", noSupport),
        turnSettled("turn-1"),
        settled("delivery-1", "turn-1"),
      ],
      deliveries,
    );
    assert.deepEqual(observation, {
      status: "result",
      result: noSupport,
      evidence: [],
      researchUnavailable: true,
    });
  });
}

await test("a research-only answer cannot bypass the required note search", () => {
  const observation = observeAnswer(
    [
      consumed("delivery-1", "turn-1"),
      ...search("turn-1", "research-1", "research", researchOutput),
      reply("turn-1", {
        status: "completed",
        claims: [
          {
            text: "The public meeting is on Friday.",
            citations: [{ passageId: webEvidence.id, excerpt: "public meeting is on Friday" }],
          },
        ],
        missingEvidence: "",
      }),
      turnSettled("turn-1"),
      settled("delivery-1", "turn-1"),
    ],
    deliveries,
  );
  assert.deepEqual(observation, { status: "failed", text: "" });
});

await test("a failed web search is disclosed alongside a note-supported answer", () => {
  const observation = observeAnswer(
    [
      consumed("delivery-1", "turn-1"),
      ...search("turn-1", "notes-1", "search_notes", { passages: [passage] }),
      event({
        type: "call.requested",
        scope: { turnId: "turn-1" },
        data: {
          callId: "research-1",
          owner: { runId: "model-1" },
          capability: { kind: "tool", name: "research" },
        },
      }),
      event({
        type: "call.settled",
        scope: { turnId: "turn-1" },
        data: { callId: "research-1", outcome: "failed", output: undefined },
      }),
      reply("turn-1", answer),
      turnSettled("turn-1"),
      settled("delivery-1", "turn-1"),
    ],
    deliveries,
  );
  assert.deepEqual(observation, {
    status: "result",
    result: answer,
    evidence: [passage],
    researchUnavailable: true,
  });
});

await test("research output with an invented source ID cannot become answer evidence", () => {
  const observation = observeAnswer(
    [
      consumed("delivery-1", "turn-1"),
      ...search("turn-1", "notes-1", "search_notes", { passages: [passage] }),
      ...search("turn-1", "research-1", "research", {
        ...researchOutput,
        sources: [
          {
            id: "p_0000000000000000",
            source: webSource,
            snippet: webEvidence.text,
          },
        ],
      }),
      reply("turn-1", answer),
      turnSettled("turn-1"),
      settled("delivery-1", "turn-1"),
    ],
    deliveries,
  );
  assert.deepEqual(observation, {
    status: "result",
    result: answer,
    evidence: [passage],
    researchUnavailable: true,
  });
});

await test("a later successful research attempt clears the failed search notice", () => {
  const observation = observeAnswer(
    [
      consumed("delivery-1", "turn-1"),
      ...search("turn-1", "notes-1", "search_notes", { passages: [passage] }),
      ...search("turn-1", "missing", "research", { status: "completed", sources: [] }),
      ...search("turn-1", "retry", "research", researchOutput),
      reply("turn-1", answer),
      turnSettled("turn-1"),
      settled("delivery-1", "turn-1"),
    ],
    deliveries,
  );
  assert.deepEqual(observation, {
    status: "result",
    result: answer,
    evidence: [passage, webEvidence],
  });
});

await test("a denied follow-up discloses the missed request and preserves the cited web result", () => {
  const citation = { passageId: webEvidence.id, excerpt: webEvidence.text };
  const observation = observeAnswer(
    [
      consumed("delivery-1", "turn-1"),
      ...search("turn-1", "notes-1", "search_notes", { passages: [] }),
      ...search("turn-1", "first", "research", researchOutput),
      ...search("turn-1", "follow-up", "research", { status: "not_performed", reason: "denied" }),
      reply("turn-1", { ...answer, claims: [{ text: webEvidence.text, citations: [citation] }] }),
      turnSettled("turn-1"),
      settled("delivery-1", "turn-1"),
    ],
    deliveries,
  );
  assert.equal(observation.status, "result");
  const resolved = resolveAnswer(
    observation.result,
    observation.evidence,
    observation.researchUnavailable,
  );
  assert.equal(resolved.ok, true);
  assert.equal(
    resolved.answer.text,
    webEvidence.text + "\n\nA web research request did not return usable evidence.",
  );
  assert.deepEqual(resolved.answer.citations, [
    { source: webSource, excerpt: webEvidence.text, deleted: false },
  ]);
});

await test("an answer is not read until every steering input has settled, then comes from the last turn", () => {
  const steered = { deliveryId: "delivery-1", steerDeliveryIds: ["delivery-2"] };
  const first = [
    consumed("delivery-1", "turn-1"),
    reply("turn-1", { ...answer, text: "Before steering" }),
    turnSettled("turn-1"),
    settled("delivery-1", "turn-1"),
  ];
  assert.deepEqual(observeAnswer(first, steered), { status: "running", text: "" });
  const late = [
    ...first,
    consumed("delivery-2", "turn-2"),
    ...search("turn-2", "search-2", "search_notes", { passages: [passage] }),
    reply("turn-2", answer),
    turnSettled("turn-2"),
    settled("delivery-2", "turn-2"),
  ];
  assert.deepEqual(observeAnswer(late, steered), {
    status: "result",
    result: answer,
    evidence: [passage],
  });
});

await test("an unhandled steering delivery cannot be credited with the opening turn's answer", () => {
  const events = [
    consumed("delivery-1", "turn-1"),
    ...search("turn-1", "search-1", "search_notes", { passages: [passage] }),
    reply("turn-1", answer),
    turnSettled("turn-1"),
    settled("delivery-1", "turn-1"),
    event({ type: "delivery.settled", data: { deliveryId: "delivery-2", outcome: "rejected" } }),
  ];
  assert.deepEqual(
    observeAnswer(events, { deliveryId: "delivery-1", steerDeliveryIds: ["delivery-2"] }),
    {
      status: "failed",
      text: "",
    },
  );
  assert.equal(observeAnswer(events, deliveries).status, "result");
});

await test("only a fully general-knowledge reply or a standalone creative draft can skip retrieval", () => {
  const publicFact = {
    basis: "general-knowledge",
    text: "A triangle has three sides.",
    citations: [],
  };
  const general = { status: "completed", claims: [publicFact], missingEvidence: "" };
  const read = (result: unknown, tools: SessionStreamEvent[] = []) =>
    observeAnswer(
      [
        consumed("delivery-1", "turn-1"),
        ...tools,
        reply("turn-1", result),
        turnSettled("turn-1"),
        settled("delivery-1", "turn-1"),
      ],
      deliveries,
    );
  assert.deepEqual(read(general), { status: "result", result: general, evidence: [] });
  const mixed = { ...general, claims: [publicFact, ...answer.claims] };
  assert.deepEqual(read(mixed), { status: "failed", text: "" });
  const notes = search("turn-1", "notes-1", "search_notes", { passages: [passage] });
  assert.deepEqual(read(mixed, notes), { status: "result", result: mixed, evidence: [passage] });
  assert.deepEqual(read({ ...general, missingEvidence: "Your appointment time is unknown." }), {
    status: "failed",
    text: "",
  });
  assert.deepEqual(read(general, [notes[0]!]), { status: "failed", text: "" });
  const failedLookup = event({
    type: "call.settled",
    scope: { turnId: "turn-1" },
    data: { callId: "notes-1", outcome: "failed" },
  });
  assert.deepEqual(read(general, [notes[0]!, failedLookup]), { status: "failed", text: "" });

  const draft = {
    status: "completed",
    claims: [],
    missingEvidence: "",
    noteDraft: { title: "Review checklist", markdown: "Check the source links." },
  };
  assert.deepEqual(read(draft), { status: "result", result: draft, evidence: [] });
  assert.equal(read({ ...draft, claims: answer.claims }).status, "failed");
  assert.equal(read({ ...draft, missingEvidence: "Unknown." }).status, "failed");
  const failedRead = search("turn-1", "read-1", "read_open_note", { status: "unavailable" });
  assert.equal(read(draft, failedRead).status, "failed");
});

await test("no-support requires a completed note search, including a successful empty search", () => {
  const noSupport = {
    status: "no-support",
    claims: [],
    missingEvidence: "The notes do not cover that.",
  };
  const read = (toolEvents: SessionStreamEvent[]) =>
    observeAnswer(
      [
        consumed("delivery-1", "turn-1"),
        ...toolEvents,
        reply("turn-1", noSupport),
        turnSettled("turn-1"),
        settled("delivery-1", "turn-1"),
      ],
      deliveries,
    );
  const empty = search("turn-1", "search-1", "search_notes", { passages: [] });
  const failed = [
    search("turn-1", "search-2", "search_notes", { passages: [] })[0]!,
    event({
      type: "call.settled",
      scope: { turnId: "turn-1" },
      data: {
        callId: "search-2",
        outcome: "failed",
        error: { code: "TOOL_FAILED", message: "Search unavailable" },
      },
    }),
  ];
  assert.deepEqual(read(empty), { status: "result", result: noSupport, evidence: [] });
  for (const events of [[], failed, [...empty, ...failed]]) {
    assert.deepEqual(read(events), { status: "failed", text: "" });
  }
});

await test("only a turn that ended without its reply is marked as worth repeating", () => {
  const failedTurn = (error?: object) =>
    event({
      type: "turn.settled",
      scope: { turnId: "turn-1" },
      data: { turnId: "turn-1", outcome: "failed", ...(error ? { error } : {}) },
    });
  const preview = event({
    type: "content.completed",
    scope: { turnId: "turn-1" },
    data: { partId: "draft", kind: "text", value: "I will answer." },
  });
  const read = (turn: SessionStreamEvent) =>
    observeAnswer(
      [consumed("delivery-1", "turn-1"), preview, turn, settled("delivery-1", "turn-1")],
      deliveries,
    );
  // Shape of a live run: the model wrote its preview text and stopped before the reply tool.
  assert.deepEqual(
    read(failedTurn({ code: "OUTPUT_SCHEMA_NOT_FULFILLED", message: "No result." })),
    { status: "failed", text: "I will answer.", noReply: true },
  );
  for (const turn of [failedTurn(), failedTurn({ code: "MODEL_FAILED", message: "Provider." })])
    assert.deepEqual(read(turn), { status: "failed", text: "I will answer." });
});

await test("cancelled, unfinished and unreadable work never becomes a result", () => {
  const base = [consumed("delivery-1", "turn-1")];
  assert.deepEqual(
    observeAnswer(
      [...base, turnSettled("turn-1", "cancelled"), settled("delivery-1", "turn-1")],
      deliveries,
    ),
    { status: "cancelled", text: "" },
  );
  assert.deepEqual(
    observeAnswer([...base, turnSettled("turn-1"), settled("delivery-1", "turn-1")], deliveries),
    { status: "failed", text: "" },
  );
  assert.deepEqual(
    observeAnswer(
      [
        ...base,
        ...search("turn-1", "search-1", "search_notes", { passages: [{ text: "No source" }] }),
        reply("turn-1", answer),
        turnSettled("turn-1"),
        settled("delivery-1", "turn-1"),
      ],
      deliveries,
    ),
    { status: "failed", text: "" },
  );
  assert.deepEqual(observeAnswer([event({ type: "session.ended", data: {} })], deliveries), {
    status: "failed",
    text: "",
  });
});

await test("inputs go to the fixed session as the chat principal with a retry key and the reply schema", async () => {
  const requests: { url: string; authorization: string | null; body: Record<string, unknown> }[] =
    [];
  const adapter = createDurableEveAnswerer({
    baseUrl: "https://organizer.example.com",
    serviceToken,
    fetchImpl: async (url, init) => {
      requests.push({
        url: url instanceof Request ? url.url : url.toString(),
        authorization: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
          string,
          unknown
        >,
      });
      return Response.json({ sessionId: "session-1", deliveryId: "delivery-1" }, { status: 202 });
    },
  });
  assert.deepEqual(await adapter.submit("session-1", "turn-key", "Question"), {
    status: "delivered",
    sessionId: "session-1",
    deliveryId: "delivery-1",
  });
  await adapter.steer("session-1", "message-key", "Only Monday");
  const [submit, steer] = requests;
  assert.equal(submit?.url, "https://organizer.example.com/eve/v1/session/session-1");
  assert.equal(
    submit?.authorization,
    `Basic ${Buffer.from(`chat:${serviceToken}`).toString("base64")}`,
  );
  assert.equal(submit?.body.idempotencyKey, "turn-key");
  assert.equal(submit?.body.turnPolicy, undefined);
  assert.equal(typeof submit?.body.outputSchema, "object");
  await adapter.submit("session-1", "draft-key", "Organize this note into sections", true);
  const schema = requests[2]?.body.outputSchema as {
    properties: Record<string, unknown>;
    anyOf: unknown[];
  };
  assert.ok(schema.properties.noteDraft);
  assert.ok(!("noteEdit" in schema.properties));
  assert.deepEqual(schema.anyOf, [
    { required: ["noteDraft"] },
    { properties: { status: { enum: ["no-support"] } } },
  ]);
  assert.deepEqual(steer?.body.outputSchema, submit?.body.outputSchema);
  assert.notDeepEqual(schema, submit?.body.outputSchema);
  assert.deepEqual(
    { key: steer?.body.idempotencyKey, policy: steer?.body.turnPolicy, text: steer?.body.message },
    { key: "message-key", policy: "steer", text: "Only Monday" },
  );
});

await test("an expired fixed session is reported and never replaced", async () => {
  const adapter = createDurableEveAnswerer({
    baseUrl: "https://organizer.example.com",
    serviceToken,
    fetchImpl: async () => Response.json({ code: "session_expired" }, { status: 410 }),
  });
  assert.deepEqual(await adapter.submit("session-1", "turn-key", "Question"), {
    status: "expired",
  });
});

await test("an input the runtime refuses for its size is reported as rejected, not retried blindly", async () => {
  const adapter = createDurableEveAnswerer({
    baseUrl: "https://organizer.example.com",
    serviceToken,
    fetchImpl: async () => new Response("Request Entity Too Large", { status: 413 }),
  });
  assert.deepEqual(await adapter.submit("session-1", "turn-key", "Question"), {
    status: "rejected",
  });
});

await test("note search takes its owner from the bound session and refuses an unbound one", async () => {
  const searched: string[] = [];
  const dependencies = {
    ownerOfSession: async (sessionId: string) =>
      sessionId === "session-alex" ? "owner-alex" : undefined,
    embed: async () => [0.1],
    record: async () => true,
    candidates: async (ownerId: string) => {
      searched.push(ownerId);
      return {
        passages: [{ text: passage.text, source }],
        coverage: { ready: 1, pending: 0, failed: 0 },
      };
    },
  };
  assert.deepEqual(
    await searchOwnedNotes("session-alex", { query: "notes of owner-sam" }, dependencies),
    { passages: [passage], coverage: { ready: 1, pending: 0, failed: 0 } },
  );
  await assert.rejects(searchOwnedNotes("session-unknown", { query: "anything" }, dependencies));
  assert.deepEqual(searched, ["owner-alex"]);
});

await test("lexical fallback keeps the open note scope and respects cancellation", async () => {
  const controller = new AbortController();
  const searches: unknown[] = [];
  const dependencies = {
    ownerOfSession: async () => "owner-alex",
    signal: controller.signal,
    embed: async () => {
      throw new Error("offline");
    },
    candidates: async (...args: unknown[]) => {
      searches.push(args);
      return { passages: [], coverage: { ready: 0, pending: 1, failed: 0 } };
    },
    record: async () => true,
  };
  const input = { query: "deck", noteId: source.noteId };
  const result = await searchOwnedNotes("session-alex", input, dependencies);
  assert.equal(result.semantic, "unavailable");
  controller.abort();
  await assert.rejects(searchOwnedNotes("session-alex", input, dependencies), {
    name: "AbortError",
  });
  assert.deepEqual(searches, [["owner-alex", { query: "deck", vector: null }, 5, source.noteId]]);
});

await test("chat reuses only the query vector across scopes, checking session and lineage every time", async () => {
  const sessions: string[] = [];
  const scopes: Array<string | undefined> = [];
  let embeddings = 0;
  let records = 0;
  const deps = {
    queryCache: createQueryEmbeddingCache(),
    ownerOfSession: async (session: string) => {
      sessions.push(session);
      return session === "expired" ? undefined : "alex";
    },
    embed: async () => [++embeddings],
    candidates: async (_owner: string, _input: unknown, _limit: number, noteId?: string) => {
      scopes.push(noteId);
      return { passages: [], coverage: { ready: 1, pending: 0, failed: 0 } };
    },
    record: async () => ++records === 1,
  };
  const input = { query: "deck" };
  await searchOwnedNotes("a", { ...input, noteId: source.noteId }, deps);
  await assert.rejects(searchOwnedNotes("b", input, deps), /context is unavailable/);
  await assert.rejects(searchOwnedNotes("expired", input, deps), /not available/);
  assert.deepEqual(sessions, ["a", "b", "expired"]);
  assert.deepEqual(scopes, [source.noteId, undefined]);
  assert.equal(embeddings, 1);
  assert.equal(records, 2);
});

await test("cancelling a pending chat lookup cannot cancel a second turn", async () => {
  const first = new AbortController();
  const deps = {
    queryCache: createQueryEmbeddingCache(),
    ownerOfSession: async () => "alex",
    candidates: async () => ({ passages: [], coverage: { ready: 1, pending: 0, failed: 0 } }),
    record: async () => true,
  };
  const input = { query: "deck" };
  const pending = Promise.withResolvers<number[]>();
  const a = searchOwnedNotes("a", input, {
    ...deps,
    signal: first.signal,
    embed: () => pending.promise,
  });
  const b = searchOwnedNotes("b", input, {
    ...deps,
    signal: new AbortController().signal,
    embed: async () => [1],
  });
  await Promise.resolve();
  first.abort();
  pending.reject(first.signal.reason);
  await assert.rejects(a, { name: "AbortError" });
  assert.equal((await b).semantic, undefined);
});

await test("note search records every returned passage and withholds output it could not record", async () => {
  const recorded: unknown[] = [];
  const dependencies = (saved: boolean) => ({
    ownerOfSession: async () => "owner-alex",
    embed: async () => [0.1],
    candidates: async () => ({
      passages: [{ text: passage.text, source, score: 0.19 }],
      coverage: { ready: 1, pending: 0, failed: 0 },
    }),
    record: async (sessionId: string, sources: unknown) => {
      recorded.push([sessionId, sources]);
      return saved;
    },
  });
  assert.deepEqual(
    await searchOwnedNotes("session-alex", { query: "anything" }, dependencies(true)),
    { passages: [passage], coverage: { ready: 1, pending: 0, failed: 0 } },
  );
  assert.deepEqual(recorded, [
    ["session-alex", [{ noteId: source.noteId, version: source.version }]],
  ]);
  await assert.rejects(
    searchOwnedNotes("session-alex", { query: "anything" }, dependencies(false)),
  );
});

await test("an expired session found while reading an answer is reported, not retried", async () => {
  const adapter = createDurableEveAnswerer({
    baseUrl: "https://organizer.example.com",
    serviceToken,
  });
  // The eve reader uses the global fetch, so the expiry is scripted there for this read.
  const original = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async () => {
    reads++;
    return Response.json({ code: "session_expired" }, { status: 410 });
  };
  try {
    assert.deepEqual(
      await adapter.inspect("session-1", { deliveryId: "delivery", steerDeliveryIds: [] }),
      { status: "expired", text: "" },
    );
    assert.equal(reads, 1);
  } finally {
    globalThis.fetch = original;
  }
});

/** Serves one eve stream response whose body arrives in the given byte chunks. */
function streamFetch(body: string, cuts: (bytes: Uint8Array) => number[]) {
  const bytes = new TextEncoder().encode(body);
  const ends = [...new Set([...cuts(bytes), bytes.length])].sort((a, b) => a - b);
  let requests = 0;
  const fetch = async () => {
    requests++;
    let start = 0;
    const chunks = ends.map((end) => bytes.slice(start, (start = end)));
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks.shift();
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        },
      }),
      { headers: { "content-type": "application/x-ndjson", "x-eve-stream-version": "27" } },
    );
  };
  return { fetch, requests: () => requests };
}
const line = (value: object) => `${JSON.stringify(value)}\n`;
const commit = (...facts: object[]) => line({ at: "2026-11-11T00:00:00.000Z", facts });
const delta = (data: object, scope?: object) =>
  line({ progress: { type: "content.delta", ...(scope ? { scope } : {}), data } });

async function readPreviews(body: ReturnType<typeof streamFetch>) {
  const adapter = createDurableEveAnswerer({
    baseUrl: "https://organizer.example.com",
    serviceToken,
  });
  // The eve reader uses the global fetch, so the stream body is scripted there for this read.
  const original = globalThis.fetch;
  globalThis.fetch = body.fetch;
  try {
    const previews = [];
    const deliveries = { deliveryId: "delivery", steerDeliveryIds: [] };
    for await (const preview of adapter.follow!(
      "session-1",
      deliveries,
      AbortSignal.timeout(5_000),
    ))
      previews.push(preview);
    return previews;
  } finally {
    globalThis.fetch = original;
  }
}

await test("a live preview assembles text deltas split across lines and UTF-8 chunks", async () => {
  const scope = { turnId: "turn-1", runId: "run-1" };
  const body =
    commit({
      type: "delivery.consumed",
      data: { deliveryId: "delivery", turnId: "turn-1", parts: [] },
    }) +
    delta({ partId: "thought", kind: "reasoning", delta: "private" }, scope) +
    delta({ partId: "draft", kind: "text", delta: "Meeting at " }, scope) +
    line({ $eve: "heartbeat" }) +
    delta({ partId: "draft", delta: "the café " }) +
    delta({ partId: "thought", delta: " reasoning" }) +
    delta({ partId: "draft", delta: "at 14:00." }) +
    commit({
      type: "content.completed",
      scope,
      data: {
        partId: "draft",
        runId: "run-1",
        kind: "text",
        value: "Meeting at the café at 14:00.",
        phase: "narration",
      },
    }) +
    commit({
      type: "delivery.settled",
      data: { deliveryId: "delivery", turnId: "turn-1", outcome: "handled" },
    });
  const stream = streamFetch(body, (bytes) => {
    // Every 9 bytes cuts most lines, and one cut lands inside the two bytes of "é".
    const accent = bytes.findIndex((byte) => byte === 0xc3);
    return [...Array.from({ length: bytes.length / 9 }, (_, index) => (index + 1) * 9), accent + 1];
  });
  assert.deepEqual(await readPreviews(stream), [
    { text: "Meeting at ", settled: false },
    { text: "Meeting at the café ", settled: false },
    { text: "Meeting at the café at 14:00.", settled: false },
    { text: "Meeting at the café at 14:00.", settled: true },
  ]);
  assert.equal(stream.requests(), 1);
});

await test("a stream that ends mid-answer stops with its partial preview unsettled", async () => {
  const body =
    commit({
      type: "delivery.consumed",
      data: { deliveryId: "delivery", turnId: "turn-1", parts: [] },
    }) +
    delta({ partId: "draft", kind: "text", delta: "Partial ans" }, { turnId: "turn-1" }) +
    '{"progress":{"type":"content.delta","data":{"partId":"draft","del';
  const stream = streamFetch(body, () => []);
  assert.deepEqual(await readPreviews(stream), [{ text: "Partial ans", settled: false }]);
  assert.equal(stream.requests(), 1);
});

await test("each job sees only its own tools: research never joins a chat session", () => {
  const session = (initiator: string | null, current: string | null) => ({
    auth: {
      initiator: initiator ? { principalId: initiator } : null,
      current: current ? { principalId: current } : null,
    },
  });
  const cases = [
    [session("chat", "chat"), true, false],
    [session("api", "api"), false, true],
    [session("api", "chat"), false, false],
    [session("chat", "api"), false, false],
    [session(null, null), false, true],
  ] as const;
  for (const [value, chat, organize] of cases) {
    assert.equal(isChatSession(value), chat);
    assert.equal(isOrganizeSession(value), organize);
  }
});

await test("chat draft generation uses the final reply model and elapsed runtime including tools", () => {
  const value = {
    status: "completed",
    claims: [],
    missingEvidence: "",
    noteDraft: { title: "Plan", markdown: "Review." },
  };
  const invocation = event({
    type: "model.started",
    scope: { turnId: "turn-1" },
    data: { runId: "first", modelId: "prior" },
  });
  const observation = observeAnswer(
    [
      consumed("delivery-1", "turn-1"),
      { ...invocation, meta: { ...invocation.meta, at: "2026-11-10T23:59:58.500Z" } },
      event({
        type: "model.started",
        scope: { turnId: "turn-1" },
        data: { runId: "last", modelId: "selected" },
      }),
      event({
        type: "content.completed",
        scope: { turnId: "turn-1" },
        data: { kind: "result", partId: "draft", runId: "last", value },
      }),
      turnSettled("turn-1"),
      settled("delivery-1", "turn-1"),
    ],
    deliveries,
  );
  assert.equal(observation.status, "result");
  assert.deepEqual(observation.generation, {
    generatedAt: "2026-11-11T00:00:00.000Z",
    runtimeModelId: "selected",
    durationMs: 1500,
  });
});
