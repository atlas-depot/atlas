import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import type { NotePassageSource } from "../../shared/passages.ts";
import { setupIndexTestDatabase } from "./index-test-database.ts";
import { createConversationStore } from "./conversations.ts";
import { createConversationTurns } from "./conversation-turns.ts";
import {
  conversationAdmissions,
  conversationCitations,
  conversationMessages,
  conversationTurnInputs,
  conversationTurns,
  conversations,
} from "./conversation-schema.ts";
import { createNoteStore, noteTag } from "./notes.ts";
import { notes, noteIndexIntents, noteHistory } from "./schema.ts";

const database = setupIndexTestDatabase();
async function fixture() {
  const owner = randomUUID();
  const [parent] = await database.db.insert(conversations).values({ ownerId: owner }).returning();
  const first = createConversationTurns(database.db);
  const second = createConversationTurns(database.other);
  const id = parent!.id;
  async function input(text = "Synthetic question", policy: "queue" | "steer" = "queue") {
    const result = await first.acceptInput(owner, id, randomUUID(), { text, policy });
    if (result.status !== "saved") throw new Error("Input not saved");
    return result.value;
  }
  async function start(inputIds: string[], retryOfId?: string) {
    const result = await first.startAttempt(owner, id, randomUUID(), { inputIds, retryOfId });
    if (result.status !== "saved") throw new Error(`Attempt not saved: ${result.status}`);
    return result.value;
  }
  return { owner, id, first, second, input, start };
}

it("serializes duplicate acceptance across two pools and never changes the original input", async () => {
  const f = await fixture();
  const key = randomUUID();
  const payload = { text: "Original synthetic message" };
  const [a, b] = await Promise.all([
    f.first.acceptInput(f.owner, f.id, key, payload),
    f.second.acceptInput(f.owner, f.id, key, payload),
  ]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({ status: "saved", value: { sequence: 1, deliveryPolicy: "queue" } });
  expect(await f.first.acceptInput(f.owner, f.id, key, { text: "Different" })).toEqual({
    status: "conflict",
  });
  expect(await f.first.acceptInput(randomUUID(), f.id, key, payload)).toEqual({
    status: "not_found",
  });
  const next = await f.input();
  expect(next.sequence).toBe(2);
});

it("admits one attempt, preserves grouped input order and rejects stale/checkpoint and terminal writes", async () => {
  const f = await fixture();
  const inputs = [await f.input("One"), await f.input("Two")];
  const inputIds = inputs.map((input) => input.id);
  const operation = randomUUID();
  const [a, b] = await Promise.all([
    f.first.startAttempt(f.owner, f.id, operation, { inputIds }),
    f.second.startAttempt(f.owner, f.id, operation, { inputIds }),
  ]);
  expect(a).toEqual(b);
  if (a.status !== "saved") throw new Error("Missing attempt");
  const turn = a.value;
  expect(await f.second.startAttempt(f.owner, f.id, randomUUID(), { inputIds })).toMatchObject({
    status: "busy",
  });
  expect(await f.first.checkpoint(f.owner, f.id, turn.id, 0, "Partial")).toEqual({
    status: "saved",
    version: 1,
  });
  expect(await f.second.checkpoint(f.owner, f.id, turn.id, 0, "Partial")).toEqual({
    status: "saved",
    version: 1,
  });
  expect(await f.first.checkpoint(f.owner, f.id, turn.id, 0, "Stale overwrite")).toEqual({
    status: "conflict",
  });
  const result = {
    status: "no-support" as const,
    text: "No support in current notes.",
    citations: [],
    expectedVersion: 1,
  };
  expect(await f.first.finalize(f.owner, f.id, turn.id, { ...result, expectedVersion: 0 })).toEqual(
    { status: "conflict" },
  );
  const final = await f.first.finalize(f.owner, f.id, turn.id, result);
  expect(final).toMatchObject({
    status: "saved",
    value: { status: "no-support", inputIds, sequence: 3 },
  });
  expect(await f.second.finalize(f.owner, f.id, turn.id, result)).toEqual(final);
  expect(
    await f.first.finalize(f.owner, f.id, turn.id, { ...result, text: "Replacement" }),
  ).toEqual({ status: "conflict" });
  expect(await f.first.checkpoint(f.owner, f.id, turn.id, 1, "Late chunk")).toEqual({
    status: "conflict",
  });
  expect(await f.first.startAttempt(f.owner, f.id, randomUUID(), { inputIds })).toEqual({
    status: "conflict",
  });
});

it("Stop preserves partial output and queued messages, requires resume and explicit retry keeps original identity", async () => {
  const f = await fixture();
  const question = await f.input();
  const turn = await f.start([question.id]);
  await f.first.checkpoint(f.owner, f.id, turn.id, 0, "Useful unfinished text");
  const queued = await f.input("Next question");
  const stopped = await f.second.stop(f.owner, f.id);
  expect(stopped).toMatchObject({
    status: "paused",
    message: {
      status: "incomplete",
      reason: "cancelled",
      text: "Useful unfinished text",
      inputIds: [question.id],
    },
  });
  expect(
    await f.first.startAttempt(f.owner, f.id, randomUUID(), { inputIds: [queued.id] }),
  ).toEqual({ status: "paused" });
  expect(await createConversationStore(database.other).read(f.owner, f.id)).toMatchObject({
    conversation: { queuePaused: true },
    activeTurn: null,
  });
  await f.first.resume(f.owner, f.id);
  const retry = await f.start([question.id], turn.id);
  expect(retry.id).not.toBe(turn.id);
  await f.first.finalize(f.owner, f.id, retry.id, {
    status: "incomplete",
    reason: "failed",
    text: "Retry failed",
    citations: [],
    expectedVersion: 0,
  });
  const history = await createConversationStore(database.db).messages(f.owner, f.id, { limit: 50 });
  expect(history?.messages.filter((message) => message.role === "user")).toHaveLength(2);
  expect(history?.messages.filter((message) => message.role === "assistant")).toMatchObject([
    { text: "Useful unfinished text", status: "incomplete" },
    { text: "Retry failed", status: "incomplete" },
  ]);
  expect((await f.start([queued.id])).status).toBe("running");
});

it("concurrent Stop and completion publish exactly one terminal answer", async () => {
  const f = await fixture();
  const turn = await f.start([(await f.input()).id]);
  await f.first.checkpoint(f.owner, f.id, turn.id, 0, "Partial answer");
  const [stopped, finalized] = await Promise.all([
    f.first.stop(f.owner, f.id),
    f.second.finalize(f.owner, f.id, turn.id, {
      status: "no-support",
      text: "No supporting source",
      citations: [],
      expectedVersion: 1,
    }),
  ]);
  expect(stopped.status).toBe("paused");
  expect(["saved", "conflict"]).toContain(finalized.status);
  const history = await createConversationStore(database.db).messages(f.owner, f.id, { limit: 50 });
  expect(history?.messages).toHaveLength(2);
  expect(history?.messages[1]).toMatchObject(
    finalized.status === "saved"
      ? { status: "no-support", text: "No supporting source" }
      : { status: "incomplete", reason: "cancelled", text: "Partial answer" },
  );
});

it("rejects input reordering and foreign identity, and starts a steer normally when nothing is running", async () => {
  const f = await fixture();
  const one = await f.input("One");
  const two = await f.input("Two");
  const steer = await f.input("Different direction", "steer");
  expect(
    await f.first.startAttempt(f.owner, f.id, randomUUID(), { inputIds: [two.id, one.id] }),
  ).toEqual({ status: "conflict" });
  expect(
    await f.first.startAttempt(f.owner, f.id, randomUUID(), { inputIds: [randomUUID()] }),
  ).toEqual({ status: "conflict" });
  expect(steer).toMatchObject({ deliveryPolicy: "steer" });
  expect(await f.first.startNext(f.owner, f.id)).toMatchObject({ status: "started" });
  expect(await createConversationStore(database.db).read(f.owner, f.id)).toMatchObject({
    activeTurn: { inputIds: [one.id, two.id, steer.id] },
  });
  // It opened the attempt, so it is delivered with the opening inputs, not as a steer.
  expect(
    (await database.db.select().from(conversationTurnInputs)).filter(
      (input) => input.messageId === steer.id,
    ),
  ).toMatchObject([{ steer: false, deliveryId: null }]);
});

async function source(owner: string) {
  const stored = await createNoteStore(database.db).create(owner, {
    title: "Synthetic source",
    content: "The source excerpt.",
    createdAt: new Date().toISOString(),
  });
  const source: NotePassageSource = {
    kind: "markdown",
    noteId: stored.note.id,
    version: noteTag(stored.note.id, stored.revision),
    headingPath: [],
    startOffset: 0,
    endOffset: 19,
  };
  return { source, excerpt: "The source excerpt.", deleted: false };
}

it("requires claim citations for new completed publications and replays an existing legacy answer", async () => {
  const f = await fixture();
  const citation = await source(f.owner);
  const turn = await f.start([(await f.input()).id]);
  const legacyPayload = {
    status: "completed" as const,
    text: "Supported answer",
    citations: [citation],
    expectedVersion: 0,
  };
  await expect(f.first.finalize(f.owner, f.id, turn.id, legacyPayload)).rejects.toThrow(
    "A completed answer must include claim citations.",
  );
  expect(
    await database.db
      .select()
      .from(conversationMessages)
      .where(eq(conversationMessages.turnId, turn.id)),
  ).toHaveLength(0);

  // An already committed pre-0013 answer used this payload shape to calculate its hash.
  const payloadHash = createHash("sha256")
    .update(JSON.stringify({ ...legacyPayload, sourceDependencies: [], provenanceComplete: false }))
    .digest("hex");
  const [legacy] = await database.db
    .insert(conversationMessages)
    .values({
      conversationId: f.id,
      operationId: randomUUID(),
      payloadHash,
      sequence: 2,
      role: "assistant",
      turnId: turn.id,
      text: legacyPayload.text,
    })
    .returning();
  await database.db.insert(conversationCitations).values({
    ...citation,
    conversationId: f.id,
    messageId: legacy.id,
    ordinal: 0,
    noteId: citation.source.noteId,
  });
  await database.db
    .update(conversationTurns)
    .set({ status: "completed", runningText: null })
    .where(eq(conversationTurns.id, turn.id));
  const replay = await f.second.finalize(f.owner, f.id, turn.id, legacyPayload);
  expect(replay).toMatchObject({
    status: "saved",
    value: { id: legacy.id, citations: [{ excerpt: citation.excerpt }] },
  });
  expect(replay).not.toHaveProperty("value.claimCitations");
});

it.each([false, true])(
  "publishes and replays a general fact with an accompanying note: %s",
  async (withNote) => {
    const f = await fixture();
    const turn = await f.start([(await f.input()).id]);
    const citation = await source(f.owner);
    const generalText = "Canberra is Australia's capital.";
    const general = {
      start: 0,
      end: generalText.length,
      citationIndexes: [],
      basis: "general-knowledge" as const,
    };
    const text = withNote ? generalText + "\n\n" + citation.excerpt : generalText;
    const payload = {
      status: "completed" as const,
      text,
      citations: withNote ? [citation] : [],
      claimCitations: withNote
        ? [general, { start: general.end + 2, end: text.length, citationIndexes: [0] }]
        : [general],
      expectedVersion: 0,
    };
    const saved = await f.first.finalize(f.owner, f.id, turn.id, payload);
    expect(saved).toMatchObject({
      status: "saved",
      value: { text, claimCitations: payload.claimCitations, citations: payload.citations },
    });
    expect(await f.second.finalize(f.owner, f.id, turn.id, payload)).toEqual(saved);
    const history = await createConversationStore(database.other).messages(f.owner, f.id, {
      limit: 50,
    });
    expect(history?.messages.at(-1)).toMatchObject({
      text,
      claimCitations: payload.claimCitations,
      citations: payload.citations,
    });
  },
);

it("publishes a used old revision as stale and replay returns redacted citations after source deletion", async () => {
  const f = await fixture();
  const citation = await source(f.owner);
  const turn = await f.start([(await f.input()).id]);
  await database.db.update(notes).set({ revision: 2 }).where(eq(notes.id, citation.source.noteId));
  const payload = {
    status: "completed" as const,
    text: "Supported answer",
    citations: [citation],
    claimCitations: [{ start: 0, end: "Supported answer".length, citationIndexes: [0] }],
    expectedVersion: 0,
  };
  expect(await f.first.finalize(f.owner, f.id, turn.id, payload)).toMatchObject({
    status: "saved",
    value: { citations: [{ stale: true, excerpt: citation.excerpt }] },
  });
  expect(await createNoteStore(database.other).delete(f.owner, citation.source.noteId, 2)).toEqual({
    status: "deleted",
  });
  expect(await f.second.finalize(f.owner, f.id, turn.id, payload)).toMatchObject({
    status: "saved",
    value: {
      text: "Supported answer",
      citations: [{ deleted: true, excerpt: null, stale: false }],
    },
  });
});

it("source access lost before finalization erases the partial checkpoint and fences late Stop/publication", async () => {
  const f = await fixture();
  const citation = await source(randomUUID());
  const turn = await f.start([(await f.input()).id]);
  await f.first.checkpoint(f.owner, f.id, turn.id, 0, "Must not survive refusal");
  const payload = {
    status: "completed" as const,
    text: "Private source output",
    citations: [citation],
    claimCitations: [{ start: 0, end: "Private source output".length, citationIndexes: [0] }],
    expectedVersion: 1,
  };
  expect(await f.first.finalize(f.owner, f.id, turn.id, payload)).toEqual({
    status: "source_unavailable",
  });
  expect(await f.first.finalize(f.owner, f.id, turn.id, payload)).toEqual({ status: "conflict" });
  await f.first.stop(f.owner, f.id);
  const history = await createConversationStore(database.db).messages(f.owner, f.id, { limit: 50 });
  expect(history?.messages.at(-1)).toMatchObject({
    status: "no-support",
    reason: null,
    text: "There is not enough verified evidence to answer this question.",
    citations: [],
  });
  const [row] = await database.db
    .select()
    .from(conversationTurns)
    .where(eq(conversationTurns.id, turn.id));
  expect(row?.runningText).toBeNull();
});

it("bounds accepted input and quote text before any database write", async () => {
  const f = await fixture();
  await expect(f.input("x".repeat(100_001))).rejects.toThrow();
  await expect(f.input("\ud800")).rejects.toThrow();
  const turn = await f.start([(await f.input()).id]);
  const citation = await source(f.owner);
  await expect(
    f.first.finalize(f.owner, f.id, turn.id, {
      status: "completed",
      text: "Answer",
      citations: [{ ...citation, excerpt: "x".repeat(1_001) }],
      claimCitations: [{ start: 0, end: "Answer".length, citationIndexes: [0] }],
      expectedVersion: 0,
    }),
  ).rejects.toThrow();
  const messages = await database.db
    .select()
    .from(conversationMessages)
    .where(eq(conversationMessages.conversationId, f.id));
  expect(messages).toHaveLength(1);
});

it("accepts 100 grouped inputs and citations, rejects 101 before writing, and preserves the remaining queue", async () => {
  const f = await fixture();
  const inputIds: string[] = [];
  // Simulate accepted sends spanning multiple rate-limit windows.
  for (let index = 0; index < 101; index++) {
    if (index > 0 && index % 20 === 0)
      await database.db
        .delete(conversationAdmissions)
        .where(eq(conversationAdmissions.ownerId, f.owner));
    inputIds.push((await f.input(`Question ${index}`)).id);
  }
  await expect(f.first.startAttempt(f.owner, f.id, randomUUID(), { inputIds })).rejects.toThrow();
  expect(
    await database.db
      .select()
      .from(conversationTurns)
      .where(eq(conversationTurns.conversationId, f.id)),
  ).toHaveLength(0);
  const turn = await f.start(inputIds.slice(0, 100));
  const citation = await source(f.owner);
  const citations = Array.from({ length: 100 }, () => citation);
  const payload = {
    status: "completed" as const,
    text: "Answer for the first hundred inputs",
    citations,
    claimCitations: [
      {
        start: 0,
        end: "Answer for the first hundred inputs".length,
        citationIndexes: citations.map((_, index) => index),
      },
    ],
    expectedVersion: 0,
  };
  await expect(
    f.first.finalize(f.owner, f.id, turn.id, { ...payload, citations: [...citations, citation] }),
  ).rejects.toThrow();
  expect(
    await database.db
      .select()
      .from(conversationMessages)
      .where(eq(conversationMessages.turnId, turn.id)),
  ).toHaveLength(0);
  const completed = await f.first.finalize(f.owner, f.id, turn.id, payload);
  expect(completed).toMatchObject({ status: "saved", value: { inputIds: inputIds.slice(0, 100) } });
  if (completed.status !== "saved" || completed.value.role !== "assistant")
    throw new Error("Missing answer");
  expect(completed.value.citations).toHaveLength(100);
  const remaining = await f.start([inputIds[100]!]);
  expect(await createConversationStore(database.db).read(f.owner, f.id)).toMatchObject({
    activeTurn: { id: remaining.id, inputIds: [inputIds[100]] },
  });
});

it("keeps an owned open note on the message and drops another account's note", async () => {
  const f = await fixture();
  const create = (owner: string) =>
    createNoteStore(database.db).create(owner, {
      title: "Open note",
      content: "Onat prepares the deck.",
      createdAt: new Date().toISOString(),
    });
  const owned = (await create(f.owner)).note.id;
  const foreign = (await create(randomUUID())).note.id;
  const key = randomUUID();
  const send = (focusNoteId: string) =>
    f.first.acceptInput(f.owner, f.id, key, { text: "Who prepares?", focusNoteId });
  expect(await send(owned)).toMatchObject({ status: "saved" });
  // The same key with another open note is a different request, not a replay.
  expect(await send(foreign)).toEqual({ status: "conflict" });
  await f.first.acceptInput(f.owner, f.id, randomUUID(), {
    text: "And now?",
    focusNoteId: foreign,
  });
  const stored = await database.db
    .select({ text: conversationMessages.text, focus: conversationMessages.focusNoteId })
    .from(conversationMessages)
    .where(eq(conversationMessages.conversationId, f.id))
    .orderBy(conversationMessages.sequence);
  expect(stored).toEqual([
    { text: "Who prepares?", focus: owned },
    { text: "And now?", focus: null },
  ]);
});

it("names a conversation once: from its first answer's title, else from the first question", async () => {
  const store = createConversationStore(database.other);
  const answer = async (
    f: Awaited<ReturnType<typeof fixture>>,
    question: string,
    title?: string,
  ) => {
    const turn = await f.start([(await f.input(question)).id]);
    await f.first.finalize(f.owner, f.id, turn.id, {
      status: "no-support",
      text: "No support in current notes.",
      citations: [],
      expectedVersion: 0,
      ...(title && { title }),
    });
  };
  const titled = await fixture();
  await answer(titled, "When does the library group meet?", "Library meeting");
  await answer(titled, "And where?", "Something else");
  expect(await store.read(titled.owner, titled.id)).toMatchObject({
    conversation: { title: "Library meeting" },
  });
  expect((await store.list(titled.owner, { limit: 10 })).conversations).toMatchObject([
    { id: titled.id, title: "Library meeting" },
  ]);

  // An answer that leaves the title out still names the conversation, and stays named.
  const untitled = await fixture();
  await answer(untitled, "  When does the library\ngroup meet?  ");
  await answer(untitled, "And where?", "Something else");
  expect(await store.read(untitled.owner, untitled.id)).toMatchObject({
    conversation: { title: "When does the library group meet" },
  });
});

it("keeps draft changes on the answer, commits once under concurrent Save and isolates deletion", async () => {
  const f = await fixture();
  const store = createConversationStore(database.db);
  const other = createConversationStore(database.other);
  const draft = async () => {
    const turn = await f.start([(await f.input("Create a note")).id]);
    const publication = await f.first.finalize(f.owner, f.id, turn.id, {
      status: "completed",
      expectedVersion: 0,
      text: "Draft ready.",
      citations: [],
      noteDraft: { title: "Checklist", markdown: "Verify citations" },
    });
    if (publication.status !== "saved") throw new Error("Draft missing");
    expect(publication.value).toMatchObject({
      role: "assistant",
      noteDraft: { status: "draft", title: "Checklist", content: "Verify citations", revision: 1 },
    });
    return publication.value.id;
  };
  const input = { title: "Final checklist", content: "Check sources", save: false, revision: 1 };
  const discarded = await draft();
  const discard = { ...input, discard: true as const };
  expect((await other.updateNoteDraft(randomUUID(), f.id, discarded, discard)).status).toBe(
    "not_found",
  );
  expect(
    (await store.updateNoteDraft(f.owner, f.id, discarded, { ...discard, revision: 2 })).status,
  ).toBe("conflict");
  for (const db of [store, other]) {
    expect(await db.updateNoteDraft(f.owner, f.id, discarded, discard)).toMatchObject({
      status: "ok",
      value: null,
    });
  }
  expect(
    (await store.updateNoteDraft(f.owner, f.id, discarded, { ...input, save: true })).status,
  ).toBe("not_found");
  const message = await draft();
  expect((await other.updateNoteDraft(randomUUID(), f.id, message, input)).status).toBe(
    "not_found",
  );
  const update = await store.updateNoteDraft(f.owner, f.id, message, input);
  expect(update).toMatchObject({ value: { status: "draft", revision: 2 } });
  expect((await other.updateNoteDraft(f.owner, f.id, message, input)).value).toEqual(update.value);
  expect(
    (await other.updateNoteDraft(f.owner, f.id, message, { ...input, save: true })).status,
  ).toBe("conflict");
  const page = await other.messages(f.owner, f.id, { limit: 10 });
  expect(page?.messages.at(-1)).toMatchObject({
    noteDraft: { ...update.value, content: "Check sources", revision: 2 },
  });
  const owned = () => database.db.select().from(notes).where(eq(notes.ownerId, f.owner));
  expect(await owned()).toHaveLength(0);
  const save = { ...input, save: true, revision: 2 };
  const results = await Promise.all(
    [store, other].map((client) => client.updateNoteDraft(f.owner, f.id, message, save)),
  );
  const rows = await owned();
  expect(rows).toHaveLength(1);
  const note = rows[0]!;
  expect(note).toMatchObject({
    title: input.title,
    content: input.content,
    origin: { sourceNoteId: null },
  });
  for (const result of results) expect(result.value).toEqual({ status: "saved", noteId: note.id });
  expect(results.filter((r) => r.created)).toHaveLength(1);
  expect(
    (await other.updateNoteDraft(f.owner, f.id, message, { ...save, title: "Changed" })).status,
  ).toBe("conflict");
  expect(
    await database.db.select().from(noteIndexIntents).where(eq(noteIndexIntents.noteId, note.id)),
  ).toHaveLength(1);
  expect(
    await database.db.select().from(noteHistory).where(eq(noteHistory.noteId, note.id)),
  ).toHaveLength(1);
  const second = await draft();
  const command = { ...input, save: true };
  const created = await other.updateNoteDraft(f.owner, f.id, second, command);
  if (created.value?.status !== "saved") throw new Error("Missing receipt");
  await database.db.delete(notes).where(eq(notes.id, created.value.noteId));
  expect((await store.updateNoteDraft(f.owner, f.id, second, command)).status).toBe("conflict");
  expect(await owned()).toEqual(rows);

  const unsaved = await draft();
  await store.delete(f.owner, f.id);
  expect((await other.updateNoteDraft(f.owner, f.id, unsaved, input)).status).toBe("not_found");
  expect(
    await database.db
      .select()
      .from(conversationMessages)
      .where(eq(conversationMessages.conversationId, f.id)),
  ).toHaveLength(0);
  expect(await owned()).toEqual(rows);
});

it("links a note saved from a chat draft to the open note at the revision the turn read", async () => {
  const f = await fixture();
  const original = await source(f.owner);
  const { noteId, version } = original.source;
  const input = await f.first.acceptInput(f.owner, f.id, randomUUID(), {
    text: "Make a checklist from this note",
    focusNoteId: noteId,
  });
  if (input.status !== "saved") throw new Error("Input not saved");
  const turn = await f.start([input.value.id]);
  const publication = await f.first.finalize(f.owner, f.id, turn.id, {
    status: "completed",
    expectedVersion: 0,
    text: "Draft ready.",
    citations: [],
    sourceDependencies: [{ noteId, version }],
    noteDraft: { title: "Checklist", markdown: "Verify citations" },
  });
  if (publication.status !== "saved") throw new Error("Draft missing");
  expect(publication.value).toMatchObject({ noteDraft: { sourceNoteId: noteId } });
  const saved = await createConversationStore(database.db).updateNoteDraft(
    f.owner,
    f.id,
    publication.value.id,
    { title: "Checklist", content: "Verify citations", save: true, revision: 1 },
  );
  if (saved.value?.status !== "saved") throw new Error("Missing receipt");
  expect(
    await database.db
      .select({ origin: notes.origin })
      .from(notes)
      .where(eq(notes.id, saved.value.noteId)),
  ).toEqual([{ origin: { sourceNoteId: noteId, sourceRevision: 1, sources: [] } }]);
});
