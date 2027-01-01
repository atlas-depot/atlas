import assert from "node:assert/strict";
import { test } from "node:test";
import { ClientError, type SessionEvent, type SessionStreamEvent } from "eve/client";
import { createDurableEveOrganizer } from "./durable-client.ts";

const reference = { sessionId: "session-1", deliveryId: "delivery-1" };
const serviceToken = "synthetic-only-organizer-service-token";
const completedAt = Date.parse("2026-11-01T00:00:30Z");
const generationTime = { generatedAt: "2026-11-01T00:00:30.000Z" };
function event(input: SessionEvent): SessionStreamEvent {
  return {
    ...input,
    meta: { at: new Date(completedAt).toISOString(), position: { line: 0, index: 0 } },
  };
}
const scope = { turnId: "turn-1" };
const consumed = event({
  type: "delivery.consumed",
  data: { ...reference, turnId: "turn-1", parts: [] },
});
const finished = [
  // eve writes the completed reply before the model settlement.
  event({
    type: "content.completed",
    scope,
    data: {
      partId: "reply-1",
      runId: "model-1",
      kind: "text",
      phase: "reply",
      value: "# Kept source facts",
    },
  }),
  event({
    type: "model.settled",
    scope,
    data: { runId: "model-1", outcome: "completed", finishReason: "stop" },
  }),
  event({
    type: "turn.settled",
    scope,
    data: { turnId: "turn-1", outcome: "completed", reply: ["reply-1"] },
  }),
  event({
    type: "delivery.settled",
    data: { deliveryId: "delivery-1", turnId: "turn-1", outcome: "handled" },
  }),
];
const source = {
  id: "https://example.com/doc",
  url: "https://example.com/doc",
  title: "Primary document",
  snippet: "Sourced fact",
};
const draftSource = { id: source.id, url: source.url, title: source.title };
const research = [
  event({
    type: "call.requested",
    scope,
    data: {
      callId: "research-1",
      owner: { runId: "model-0" },
      capability: { kind: "tool", name: "research" },
    },
  }),
  event({
    type: "call.settled",
    scope,
    data: {
      callId: "research-1",
      outcome: "completed",
      output: { text: "Sourced fact", sources: [source], usage: {} },
    },
  }),
];

function fixture({
  events = [consumed, ...finished],
  snapshotError,
  endError,
  initialActiveReads = 0,
  requestTimeoutMs,
  maxModelCalls,
  fetchImpl = async () => Response.json({ ok: true, ...reference }, { status: 202 }),
}: {
  events?: SessionStreamEvent[];
  snapshotError?: Error;
  endError?: Error;
  initialActiveReads?: number;
  requestTimeoutMs?: number;
  maxModelCalls?: number;
  fetchImpl?: typeof fetch;
} = {}) {
  const calls = { ends: 0, reads: 0 };
  const adapter = createDurableEveOrganizer({
    baseUrl: "https://organizer.example.com",
    serviceToken,
    requestTimeoutMs,
    maxModelCalls,
    fetchImpl,
    client: {
      sessions: {
        attach(sessionId) {
          assert.equal(sessionId, reference.sessionId);
          return {
            async snapshot() {
              calls.reads++;
              if (snapshotError) throw snapshotError;
              if (calls.reads <= initialActiveReads)
                return { events: [], session: { sessionId, streamIndex: 0 } };
              return { events, session: { sessionId, streamIndex: events.length } };
            },
            stream() {
              throw new Error("No live read expected");
            },
            async end() {
              calls.ends++;
              if (endError) throw endError;
              return {
                ...reference,
                async *stream() {},
                async result() {
                  throw new Error("No blocking receipt read expected");
                },
              };
            },
          };
        },
      },
    },
  });
  return { adapter, calls };
}

await test("submission retries carry the same operation identity, without browser credentials or redirects", async () => {
  const requests: RequestInit[] = [];
  const { adapter } = fixture({
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://organizer.example.com/eve/v1/session/session-1");
      requests.push(init ?? {});
      return Response.json({ ok: true, ...reference }, { status: 202 });
    },
  });
  const input = {
    sessionId: reference.sessionId,
    operationId: "atlas-run-1",
    note: { title: "Note", content: "Fact" },
  };
  assert.deepEqual(await adapter.submit(input), reference);
  assert.deepEqual(await adapter.submit(input), reference);
  assert.equal(requests[0]?.body, requests[1]?.body);
  const body = requests[0]?.body;
  assert.equal(typeof body, "string");
  if (typeof body !== "string") throw new Error("Expected JSON request body");
  const { outputSchema, ...delivery } = JSON.parse(body);
  assert.deepEqual(delivery, {
    idempotencyKey: "atlas-run-1",
    message: JSON.stringify(input.note),
  });
  assert.deepEqual(outputSchema.required, ["title", "markdown"]);
  assert.equal(outputSchema.additionalProperties, false);
  assert.equal(requests[0]?.credentials, "omit");
  assert.equal(requests[0]?.redirect, "error");
  assert.equal(new Headers(requests[0]?.headers).get("cookie"), null);
});

await test("explicit instructions and standalone requests retain their distinct wire shapes", async () => {
  const request = "Create a note titled Review checklist:\nCheck the source links.";
  const messages: unknown[] = [];
  const { adapter } = fixture({
    fetchImpl: async (_url, init) => {
      assert.ok(typeof init?.body === "string");
      messages.push(JSON.parse(JSON.parse(init.body).message));
      return Response.json({ ok: true, ...reference }, { status: 202 });
    },
  });
  const saved = { title: "Planning notes", content: "Test 30 notes." };
  await adapter.submit({
    sessionId: reference.sessionId,
    operationId: "saved-instruction",
    note: { ...saved, instruction: "List objectives." },
  });
  await adapter.submit({
    sessionId: reference.sessionId,
    operationId: "new-note",
    note: { request },
  });
  assert.deepEqual(messages, [{ ...saved, instruction: "List objectives." }, { request }]);
});

await test("a lost creation response stays uncertain and is not automatically replayed", async () => {
  let attempts = 0;
  const { adapter } = fixture({
    fetchImpl: async () => {
      attempts++;
      throw new Error("sensitive provider body");
    },
  });
  await assert.rejects(
    adapter.submit({
      sessionId: reference.sessionId,
      operationId: "run",
      note: { title: "", content: "" },
    }),
    /submission is unconfirmed/,
  );
  assert.equal(attempts, 1);
});

await test("allocation sends no note and waits for a canonical empty session", async () => {
  const bodies: unknown[] = [];
  const ids = ["candidate-loser", "session-1", "session-1"];
  const { adapter } = fixture({
    fetchImpl: async (_url, init) => {
      if (typeof init?.body !== "string") throw new Error("Expected JSON request body");
      bodies.push(JSON.parse(init.body));
      return Response.json({ sessionId: ids.shift() }, { status: 202 });
    },
  });
  assert.deepEqual(await adapter.allocate({ operationId: "run" }), {
    sessionId: "session-1",
    deliveryId: null,
  });
  assert.deepEqual(bodies, [
    { operationId: "run" },
    { operationId: "run" },
    { operationId: "run" },
  ]);
});

await test("allocation failure cannot disclose note content or start generation", async () => {
  const { adapter } = fixture({
    fetchImpl: async (_url, init) => {
      if (typeof init?.body !== "string") throw new Error("Expected JSON request body");
      assert.deepEqual(JSON.parse(init.body), { operationId: "run" });
      throw new Error("lost empty allocation response");
    },
  });
  await assert.rejects(adapter.allocate({ operationId: "run" }), /No model input was submitted/);
});

await test("malformed acceptance is rejected without leaking the response", async () => {
  const { adapter } = fixture({
    fetchImpl: async () => Response.json({ sessionId: "secret", deliveryId: 2 }, { status: 202 }),
  });
  await assert.rejects(
    adapter.submit({
      sessionId: reference.sessionId,
      operationId: "run",
      note: { title: "", content: "" },
    }),
    /submission is unconfirmed/,
  );
});

await test("an expired fixed session is terminal and never replaced by another allocation", async () => {
  for (const [status, code] of [
    [410, "session_expired"],
    [409, "session_not_active"],
  ] as const) {
    const { adapter } = fixture({
      fetchImpl: async (url) => {
        assert.equal(url, "https://organizer.example.com/eve/v1/session/session-1");
        return Response.json({ code }, { status });
      },
    });
    assert.deepEqual(
      await adapter.submit({
        sessionId: reference.sessionId,
        operationId: "run",
        note: { title: "", content: "" },
      }),
      { status: "expired" },
    );
  }
});

await test("finite inspection reconstructs a draft and finish time after a new client starts", async () => {
  const first = fixture();
  const restarted = fixture();
  const expected = {
    status: "draft",
    draft: { markdown: "# Kept source facts", generation: generationTime, sources: [] },
    completedAt,
    usage: { complete: false },
  };
  assert.deepEqual(await first.adapter.inspect(reference), expected);
  assert.deepEqual(await restarted.adapter.inspect(reference), expected);
  assert.equal(restarted.calls.ends, 0);
});

await test("sources come only from completed research for the accepted turn", async () => {
  const events = [consumed, ...research, ...finished];
  const { adapter } = fixture({ events });
  assert.deepEqual(await adapter.inspect(reference), {
    status: "draft",
    draft: { markdown: "# Kept source facts", generation: generationTime, sources: [draftSource] },
    completedAt,
    usage: { complete: false },
  });
  const otherTurn = research.map((value) => ({ ...value, scope: { turnId: "other-turn" } }));
  const without = fixture({ events: [consumed, ...otherTurn, ...finished] });
  const result = await without.adapter.inspect(reference);
  assert.equal(result.status, "draft");
  if (result.status === "draft") assert.deepEqual(result.draft.sources, []);
});

function proposalEvents(proposal: { title: string; markdown: string }) {
  return finished.map((value) => {
    if (value.type === "model.settled")
      return event({ ...value, data: { ...value.data, finishReason: "tool-calls" } });
    if (value.type === "content.completed")
      return event({ ...value, data: { ...value.data, kind: "result", value: proposal } });
    return value;
  });
}

await test("a completed structured proposal preserves the requested title, body and recorded sources", async () => {
  const proposal = { title: "Review checklist", markdown: "Check the source links." };
  const started = (runId: string, attempt: number, modelId: string) =>
    event({ type: "model.started", scope, data: { runId, attempt, modelId } });
  const events = [
    consumed,
    started("model-1", 0, "original-attempt"),
    started("model-1", 1, "producing-model"),
    started("different-run", 0, "research-model"),
    ...research,
    ...proposalEvents(proposal),
  ];
  assert.deepEqual(await fixture({ events, maxModelCalls: 1 }).adapter.inspect(reference), {
    status: "draft",
    draft: {
      ...proposal,
      generation: { ...generationTime, durationMs: 0, runtimeModelId: "producing-model" },
      sources: [draftSource],
    },
    completedAt,
    usage: { complete: false },
  });
});

await test("the final allowed model step can await delivery only if it produced the reply", async () => {
  const [reply, settled] = proposalEvents({ title: "Plan", markdown: "Test 30 notes." });
  const observe = (events: SessionStreamEvent[]) =>
    fixture({ events: [consumed, ...events], maxModelCalls: 1 }).adapter.inspect(reference);
  assert.equal((await observe([reply!, settled!])).status, "running");
  assert.equal((await observe([research[0]!, settled!])).status, "failed");
});

await test("invalid titles and model-authored provenance cannot become drafts", async () => {
  for (const fields of [
    { title: " " },
    { title: "a".repeat(257) },
    { title: "OK", sources: [] },
    {
      title: "OK",
      generation: { generatedAt: "2099-01-01T00:00:00Z", runtimeModelId: "fake-model" },
    },
  ]) {
    const events = [consumed, ...proposalEvents({ ...fields, markdown: "Body" })];
    assert.deepEqual(await fixture({ events }).adapter.inspect(reference), {
      status: "failed",
      reason: "invalid_draft",
      usage: { complete: false },
    });
  }
});

await test("unfinished research is progress, never a completed draft", async () => {
  const { adapter } = fixture({ events: [consumed, research[0]!] });
  assert.deepEqual(await adapter.inspect(reference), {
    status: "running",
    phase: "researching",
    phaseStartedAt: completedAt,
    lastProgressAt: completedAt,
    usage: { complete: false },
  });
});

await test("a turn finishing before its delivery settles remains in progress", async () => {
  assert.deepEqual(
    await fixture({ events: [consumed, ...finished.slice(0, -1)] }).adapter.inspect(reference),
    {
      status: "running",
      phase: "writing",
      phaseStartedAt: completedAt,
      lastProgressAt: completedAt,
      usage: { complete: false },
    },
  );
});

await test("truncated output and interrupted parts are not successful drafts", async () => {
  for (const events of [
    [
      consumed,
      ...finished.map((value) =>
        value.type === "model.settled"
          ? event({ ...value, data: { ...value.data, finishReason: "length" } })
          : value,
      ),
    ],
    [
      consumed,
      ...finished.map((value) =>
        value.type === "content.completed"
          ? event({ ...value, data: { ...value.data, interrupted: true } })
          : value,
      ),
    ],
    [
      consumed,
      ...finished.map((value) =>
        value.type === "content.completed"
          ? event({ ...value, data: { ...value.data, phase: "narration" } })
          : value,
      ),
    ],
  ]) {
    assert.equal((await fixture({ events }).adapter.inspect(reference)).status, "failed");
  }
});

await test("invalid research metadata fails closed", async () => {
  const events = research.map((value) =>
    value.type === "call.settled"
      ? event({
          ...value,
          data: { ...value.data, output: { text: "unsupported", sources: [], usage: {} } },
        })
      : value,
  );
  assert.deepEqual(
    await fixture({ events: [consumed, ...events, ...finished] }).adapter.inspect(reference),
    { status: "failed", reason: "invalid_draft", usage: { complete: false } },
  );
});

await test("read failures leave generation running and permit later inspection", async () => {
  const { adapter, calls } = fixture({ snapshotError: new Error("network") });
  await assert.rejects(adapter.inspect(reference), /Existing work was not cancelled/);
  assert.equal(calls.ends, 0);
});

await test("retirement verifies the end independently after losing its response", async () => {
  const ended = event({ type: "session.ended", data: { outcome: "completed" } });
  const { adapter } = fixture({ events: [ended], endError: new Error("lost response") });
  assert.deepEqual(await adapter.retire(reference), { status: "ended" });
});

await test("accepted retirement waits for the durable end without sending another command", async () => {
  const ended = event({ type: "session.ended", data: { outcome: "completed" } });
  const { adapter, calls } = fixture({ events: [ended], initialActiveReads: 1 });
  assert.deepEqual(await adapter.retire(reference), { status: "ended" });
  assert.deepEqual(calls, { ends: 1, reads: 2 });
});

await test("an accepted end cannot confirm retirement when its verification deadline expires", async () => {
  const { adapter, calls } = fixture({ events: [], requestTimeoutMs: 10 });
  await assert.rejects(adapter.retire(reference), /unconfirmed/);
  assert.deepEqual(calls, { ends: 1, reads: 1 });
});

await test("an empty history or failed cleanup is not proof of retirement", async () => {
  await assert.rejects(
    fixture({ events: [], endError: new Error("inactive") }).adapter.retire(reference),
    /retirement is unconfirmed/,
  );
});

await test("expired history is recognized for read and cleanup", async () => {
  const error = new ClientError(410, JSON.stringify({ code: "session_expired" }));
  const { adapter } = fixture({ snapshotError: error, endError: error });
  assert.deepEqual(await adapter.inspect(reference), { status: "failed", reason: "expired" });
  assert.deepEqual(await adapter.retire(reference), { status: "expired" });
});

await test("private runtime credentials cannot be sent to insecure remote or credential-bearing endpoints", () => {
  for (const baseUrl of [
    "http://remote.example.com",
    "https://user:password@example.com",
    "https://example.com?token=x",
    "https://example.com#x",
  ]) {
    assert.throws(
      () => createDurableEveOrganizer({ baseUrl, serviceToken }),
      /endpoint or service credential/,
    );
  }
});

await test("deployment access supplements service auth and cannot follow redirects", async () => {
  const adapter = createDurableEveOrganizer({
    baseUrl: "https://organizer.example.com",
    serviceToken,
    deploymentProtectionSecret: "synthetic-preview-access",
    fetchImpl: async (_url, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-vercel-protection-bypass"), "synthetic-preview-access");
      assert.equal(
        headers.get("authorization"),
        `Basic ${Buffer.from(`api:${serviceToken}`).toString("base64")}`,
      );
      assert.equal(init?.redirect, "error");
      return Response.json({ ok: true, ...reference }, { status: 202 });
    },
  });
  assert.deepEqual(
    await adapter.submit({
      sessionId: reference.sessionId,
      operationId: "run",
      note: { title: "Synthetic", content: "Test" },
    }),
    reference,
  );
});

function usageEvent(runId: string, inputTokens: number, outputTokens: number, costUsd?: number) {
  return event({
    type: "usage.recorded",
    scope,
    data: {
      kind: "model",
      owner: { runId },
      usage: {
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        ...(costUsd === undefined ? {} : { costUsd }),
      },
    },
  });
}

await test("usage aggregates distinct outer models and research without counting replayed facts twice", async () => {
  const outer = usageEvent("model-1", 20, 5, 0.01);
  const researched = research.map((value) =>
    value.type === "call.settled"
      ? event({
          ...value,
          data: {
            ...value.data,
            output: {
              text: "Sourced fact",
              sources: [source],
              usage: { inputTokens: 30, outputTokens: 7, costUsd: 0.02 },
            },
          },
        })
      : value,
  );
  const firstModel = event({
    type: "model.settled",
    scope,
    data: { runId: "model-0", outcome: "completed", finishReason: "tool-calls" },
  });
  const firstUsage = usageEvent("model-0", 10, 2, 0.005);
  const sessionTotal = event({
    type: "usage.recorded",
    scope,
    data: {
      kind: "model",
      usage: {
        inputTokens: 999,
        outputTokens: 999,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 99,
      },
    },
  });
  const delegated = event({
    type: "usage.recorded",
    scope,
    data: {
      kind: "model",
      owner: { callId: "research-1" },
      usage: {
        inputTokens: 30,
        outputTokens: 7,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.02,
      },
    },
  });
  const events = [
    consumed,
    firstModel,
    firstUsage,
    ...researched,
    delegated,
    ...finished,
    outer,
    outer,
    sessionTotal,
  ];
  const expected = { inputTokens: 60, outputTokens: 14, costUsd: 0.035, complete: true };
  const result = await fixture({ events }).adapter.inspect(reference);
  assert.deepEqual(result.usage, expected);
  assert.deepEqual((await fixture({ events }).adapter.inspect(reference)).usage, expected);
  assert.equal(result.status, "draft");
  if (result.status === "draft") assert.deepEqual(result.draft.sources, [draftSource]);
});

await test("unknown cost is absent, partial cost is explicit, and failed or cancelled work preserves reported usage", async () => {
  const tokensOnly = usageEvent("model-1", 20, 5);
  const base = [consumed, ...finished, tokensOnly];
  assert.deepEqual((await fixture({ events: base }).adapter.inspect(reference)).usage, {
    inputTokens: 20,
    outputTokens: 5,
    complete: false,
  });
  const knownResearch = research.map((value) =>
    value.type === "call.settled"
      ? event({
          ...value,
          data: {
            ...value.data,
            output: {
              text: "Fact",
              sources: [source],
              usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.02 },
            },
          },
        })
      : value,
  );
  const expected = { inputTokens: 30, outputTokens: 7, costUsd: 0.02, complete: false };
  for (const outcome of ["failed", "cancelled"] as const) {
    const events = [
      consumed,
      ...knownResearch,
      ...finished.map((value) =>
        value.type === "turn.settled"
          ? event({ ...value, data: { ...value.data, outcome } })
          : // A failed turn whose text was cut off, so it cannot stand in for the draft.
            value.type === "model.settled"
            ? event({ ...value, data: { ...value.data, finishReason: "length" } })
            : value,
      ),
      tokensOnly,
    ];
    const result = await fixture({ events }).adapter.inspect(reference);
    assert.equal(result.status, outcome);
    assert.deepEqual(result.usage, expected);
  }
});

await test("malformed usage cannot produce negative, non-finite or unsafe metrics", async () => {
  for (const inputTokens of [
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const result = await fixture({
      events: [consumed, ...finished, usageEvent("model-1", inputTokens, 5, 0.01)],
    }).adapter.inspect(reference);
    assert.deepEqual(result.usage, { complete: false });
  }
  for (const costUsd of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = await fixture({
      events: [consumed, ...finished, usageEvent("model-1", 10, 5, costUsd)],
    }).adapter.inspect(reference);
    assert.deepEqual(result.usage, { complete: false });
  }
});

await test("running usage is provisional while another model has no settled metrics", async () => {
  const requested = event({
    type: "model.requested",
    scope,
    data: { runId: "model-2", owner: { turnId: "turn-1" } },
  });
  const settled = finished.find((entry) => entry.type === "model.settled")!;
  const events = [consumed, settled, usageEvent("model-1", 20, 5, 0.01), requested];
  const result = await fixture({ events }).adapter.inspect(reference);
  assert.equal(result.status, "running");
  assert.deepEqual(result.usage, {
    inputTokens: 20,
    outputTokens: 5,
    costUsd: 0.01,
    complete: false,
  });
});

await test("phase age and last progress come from durable events, including repeated research and reconnect", async () => {
  const at = (value: SessionStreamEvent, seconds: number): SessionStreamEvent => ({
    ...value,
    meta: { ...value.meta, at: new Date(completedAt + seconds * 1000).toISOString() },
  });
  const events = [at(consumed, 0), at(research[0]!, 2)];
  const expected = {
    status: "running",
    phase: "researching",
    phaseStartedAt: completedAt + 2000,
    lastProgressAt: completedAt + 2000,
    usage: { complete: false },
  };
  assert.deepEqual(await fixture({ events }).adapter.inspect(reference), expected);
  assert.deepEqual(await fixture({ events }).adapter.inspect(reference), expected);
  events.push(
    at(
      event({
        type: "call.progress",
        scope,
        data: { callId: "research-1", output: "Fetched source" },
      }),
      4,
    ),
  );
  let result = await fixture({ events }).adapter.inspect(reference);
  assert.equal(result.status, "running");
  if (result.status === "running") {
    assert.equal(result.phaseStartedAt, completedAt + 2000);
    assert.equal(result.lastProgressAt, completedAt + 4000);
  }
  events.push(at(research[1]!, 6));
  result = await fixture({ events }).adapter.inspect(reference);
  assert.equal(result.status, "running");
  if (result.status === "running") {
    assert.equal(result.phase, "writing");
    assert.equal(result.phaseStartedAt, completedAt + 6000);
    assert.equal(result.lastProgressAt, completedAt + 6000);
  }
  const unrelated = at(
    event({
      type: "content.completed",
      scope: { turnId: "other-turn" },
      data: {
        partId: "other",
        runId: "other-model",
        kind: "text",
        phase: "reply",
        value: "Other note",
      },
    }),
    100,
  );
  const replay = await fixture({ events: [...events, unrelated] }).adapter.inspect(reference);
  assert.deepEqual(replay, result);
});

await test("an admitted but unconsumed delivery exposes a stable starting timestamp", async () => {
  const admitted = event({ type: "delivery.admitted", data: { deliveryId: reference.deliveryId } });
  assert.deepEqual(await fixture({ events: [admitted] }).adapter.inspect(reference), {
    status: "running",
    phase: "starting",
    phaseStartedAt: completedAt,
    lastProgressAt: completedAt,
  });
  assert.deepEqual(await fixture({ events: [] }).adapter.inspect(reference), {
    status: "running",
    phase: "starting",
  });
});

// eve's code for a turn that ended without the structured reply.
const failedTurn = (events: SessionStreamEvent[], code = "OUTPUT_SCHEMA_NOT_FULFILLED") =>
  events.map((value) =>
    value.type === "turn.settled"
      ? event({
          ...value,
          data: { ...value.data, outcome: "failed", error: { code, message: "Failed." } },
        })
      : value,
  );

await test("a body written as text without the structured reply is still the draft", async () => {
  // Shape of a live run that wrote its preview text and stopped before the reply tool.
  const textOnly = await fixture({ events: [consumed, ...failedTurn(finished)] }).adapter.inspect(
    reference,
  );
  assert.equal(textOnly.status, "draft");
  if (textOnly.status === "draft") assert.equal(textOnly.draft.markdown, "# Kept source facts");

  // Live runs also wrote the structured reply itself as text. It is the reply, not a body.
  const written = (value: string) =>
    failedTurn(finished).map((item) =>
      item.type === "content.completed" ? event({ ...item, data: { ...item.data, value } }) : item,
    );
  const serialized = (value: object) => written(JSON.stringify(value));
  const asText = await fixture({
    events: [consumed, ...serialized({ title: "Plan", markdown: "## Steps" })],
  }).adapter.inspect(reference);
  assert.equal(asText.status, "draft");
  if (asText.status === "draft")
    assert.deepEqual(
      { title: asText.draft.title, markdown: asText.draft.markdown },
      { title: "Plan", markdown: "## Steps" },
    );
  assert.deepEqual(
    await fixture({ events: [consumed, ...serialized({ markdown: 1 })] }).adapter.inspect(
      reference,
    ),
    { status: "failed", reason: "invalid_draft", usage: { complete: false } },
  );
  // A reply the model stopped writing is as malformed as an invalid one, never a body.
  assert.deepEqual(
    await fixture({
      events: [consumed, ...written('{"title":"Plan","markdown":"## St')],
    }).adapter.inspect(reference),
    { status: "failed", reason: "invalid_draft", usage: { complete: false } },
  );
  // JSON without the reply's fields is an ordinary body.
  const json = await fixture({
    events: [consumed, ...serialized({ enabled: true })],
  }).adapter.inspect(reference);
  assert.equal(json.status, "draft");
  if (json.status === "draft") assert.equal(json.draft.markdown, '{"enabled":true}');

  const truncated = failedTurn(finished).map((value) =>
    value.type === "model.settled"
      ? event({ ...value, data: { ...value.data, finishReason: "length" } })
      : value,
  );
  const rejectedProposal = failedTurn(
    proposalEvents({ title: "Plan", markdown: "Test 30 notes." }),
  );
  // A turn that failed for another reason after complete text, such as a failing hook.
  const otherFailure = failedTurn(finished, "HOOK_FAILED");
  for (const events of [truncated, rejectedProposal, otherFailure])
    assert.deepEqual(await fixture({ events: [consumed, ...events] }).adapter.inspect(reference), {
      status: "failed",
      reason: "generation_failed",
      usage: { complete: false },
    });
});

await test("a draft preview relays only its own delivery's text until that delivery settles", async () => {
  const line = (value: object) => `${JSON.stringify(value)}\n`;
  const commit = (...facts: object[]) => line({ at: "2026-11-11T00:00:00.000Z", facts });
  const delta = (turnId: string, partId: string, text: string) =>
    line({
      progress: {
        type: "content.delta",
        scope: { turnId },
        data: { partId, kind: "text", delta: text },
      },
    });
  const body =
    commit({ type: "delivery.consumed", data: { ...reference, turnId: "turn-1", parts: [] } }) +
    commit({
      type: "delivery.consumed",
      data: { sessionId: "session-1", deliveryId: "other", turnId: "turn-2", parts: [] },
    }) +
    delta("turn-2", "foreign", "Another delivery") +
    delta("turn-1", "body", "## Plan\n") +
    delta("turn-1", "body", "- Book flights") +
    commit({
      type: "delivery.settled",
      data: { deliveryId: "delivery-1", turnId: "turn-1", outcome: "handled" },
    }) +
    delta("turn-1", "late", "never read");
  // A reply written as text instead of the tool call is never shown.
  const serializedBody =
    commit({ type: "delivery.consumed", data: { ...reference, turnId: "turn-1", parts: [] } }) +
    delta("turn-1", "body", '{"title":"Plan",') +
    delta("turn-1", "body", '"markdown":"## Steps"}');
  // A body that opens with a brace is shown once it cannot be JSON.
  const braceBody =
    commit({ type: "delivery.consumed", data: { ...reference, turnId: "turn-1", parts: [] } }) +
    delta("turn-1", "body", "{") +
    delta("turn-1", "body", "draft} placeholder");
  // A JSON body without the reply's fields is shown once it can no longer become the reply.
  const jsonBody =
    commit({ type: "delivery.consumed", data: { ...reference, turnId: "turn-1", parts: [] } }) +
    delta("turn-1", "body", '{"enabled":') +
    delta("turn-1", "body", "true}");
  const adapter = createDurableEveOrganizer({
    baseUrl: "https://organizer.example.com",
    serviceToken,
  });
  // The eve reader uses the global fetch, so the stream body is scripted there for this read.
  const original = globalThis.fetch;
  let stream = body;
  globalThis.fetch = async () =>
    new Response(stream, {
      headers: { "content-type": "application/x-ndjson", "x-eve-stream-version": "27" },
    });
  try {
    const previews = [];
    for await (const preview of adapter.follow(reference, AbortSignal.timeout(5_000)))
      previews.push(preview);
    assert.deepEqual(previews, [
      { text: "## Plan\n", settled: false },
      { text: "## Plan\n- Book flights", settled: false },
      { text: "## Plan\n- Book flights", settled: true },
    ]);
    stream = serializedBody;
    const hidden = [];
    for await (const preview of adapter.follow(reference, AbortSignal.timeout(5_000)))
      hidden.push(preview.text);
    assert.deepEqual(hidden, ["", ""]);
    stream = braceBody;
    const shown = [];
    for await (const preview of adapter.follow(reference, AbortSignal.timeout(5_000)))
      shown.push(preview.text);
    assert.deepEqual(shown, ["", "{draft} placeholder"]);
    stream = jsonBody;
    const json = [];
    for await (const preview of adapter.follow(reference, AbortSignal.timeout(5_000)))
      json.push(preview.text);
    assert.deepEqual(json, ["", '{"enabled":true}']);
  } finally {
    globalThis.fetch = original;
  }
});

await test("explicitly empty structured fields reach the standalone organizer for clarification or editing", async () => {
  for (const title of ["", "Checklist"]) {
    const events = [consumed, ...proposalEvents({ title, markdown: "" })];
    const result = await fixture({ events }).adapter.inspect(reference);
    assert.equal(result.status, "draft");
    if (result.status === "draft") assert.equal(result.draft.title, title);
  }
});
