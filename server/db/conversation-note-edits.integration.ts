import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import type { BlockNoteDocument } from "../../shared/document.ts";
import type { NotePassageSource } from "../../shared/passages.ts";
import { evidenceId, type AnswerObservation, type AnswerRuntime } from "../conversation-answer.ts";
import { createConversationAnswers } from "../conversation-answers.ts";
import { createConversationCleanupStore } from "./conversation-cleanup.ts";
import { createConversationContextStore } from "./conversation-contexts.ts";
import { conversationNoteEdits, conversations } from "./conversation-schema.ts";
import { createConversationStore } from "./conversations.ts";
import { createConversationTurns } from "./conversation-turns.ts";
import { setupIndexTestDatabase } from "./index-test-database.ts";
import { createNoteStore, noteTag } from "./notes.ts";

const database = setupIndexTestDatabase();

const paragraph = (id: string, text: string) => ({
  id,
  type: "paragraph" as const,
  props: { backgroundColor: "default", textColor: "default", textAlignment: "left" as const },
  content: [{ type: "text" as const, text, styles: {} }],
  children: [],
});
const document = (...blocks: ReturnType<typeof paragraph>[]): BlockNoteDocument => ({
  format: "blocknote",
  schemaVersion: 1,
  blocks,
});

async function fixture(owner = randomUUID()) {
  let observation: AnswerObservation = { status: "running", text: "" };
  const submitted: string[] = [];
  const runtime: AnswerRuntime = {
    allocate: async (operationId) => `session-${operationId}`,
    async submit(sessionId, key, message) {
      submitted.push(message);
      return { status: "delivered", sessionId, deliveryId: `delivery-${key}` };
    },
    steer: async (sessionId, key) => ({
      status: "delivered",
      sessionId,
      deliveryId: `delivery-${key}`,
    }),
    inspect: async () => observation,
    retire: async () => ({ status: "ended" }),
  };
  const answers = createConversationAnswers({
    turns: createConversationTurns(database.db),
    cleanup: createConversationCleanupStore(database.db),
    contexts: createConversationContextStore(database.db),
    compactorFor: () => {
      throw new Error("No compaction in these tests.");
    },
    runtimeUrl: "https://answers.example.test",
    runtimeFor: () => runtime,
  });
  const [parent] = await database.db.insert(conversations).values({ ownerId: owner }).returning();
  const id = parent!.id;
  const store = createConversationStore(database.db);
  const notes = createNoteStore(database.db);
  async function note(...blocks: ReturnType<typeof paragraph>[]) {
    const stored = await notes.create(owner, {
      title: "Plan",
      content: document(...blocks),
      createdAt: new Date().toISOString(),
    });
    return { noteId: stored.note.id, revision: stored.revision, blocks };
  }
  /** What a completed read_open_note call followed by a proposing reply looks like. */
  function proposal(
    read: { noteId: string; revision: number; blocks: ReturnType<typeof paragraph>[] },
    operations: unknown[],
  ): AnswerObservation {
    const version = noteTag(read.noteId, read.revision);
    const evidence = read.blocks.map((block) => {
      const source: NotePassageSource = {
        kind: "block",
        noteId: read.noteId,
        version,
        blockId: block.id,
        headingPath: [],
      };
      return { id: evidenceId(source), text: block.content[0]!.text, source };
    });
    return {
      status: "result",
      evidence,
      openNote: { noteId: read.noteId, version, blockIds: read.blocks.map((block) => block.id) },
      result: {
        status: "completed",
        claims: [],
        missingEvidence: "",
        noteEdit: { summary: "I suggest a clearer first line.", operations },
      },
    };
  }
  const answer = async () => {
    await answers.refresh(owner, id);
    const last = (await store.messages(owner, id, { limit: 50 }))!.messages.at(-1);
    if (last?.role !== "assistant") throw new Error("No answer was published.");
    return last;
  };
  return {
    owner,
    id,
    store,
    notes,
    answers,
    note,
    proposal,
    answer,
    submitted,
    observe: (next: AnswerObservation) => void (observation = next),
  };
}

it("stores a proposal for the focus note with the answer and never changes the note", async () => {
  const f = await fixture();
  const open = await f.note(paragraph("a", "Meeting at 14:00."), paragraph("b", "Bring slides."));
  await f.answers.send(f.owner, f.id, randomUUID(), {
    text: "Tighten the first line",
    focusNoteId: open.noteId,
  });
  f.observe(
    f.proposal(open, [
      { op: "replace", blockId: "a", markdown: "Meeting: 14:00." },
      { op: "append", markdown: "| When | Where |\n| --- | --- |\n| 14:00 | Library |" },
    ]),
  );
  expect(await f.answer()).toMatchObject({
    status: "completed",
    text: "I suggest a clearer first line.",
    noteEdit: {
      noteId: open.noteId,
      baseVersion: noteTag(open.noteId, open.revision),
      state: "pending",
      accepted: 0,
      rejected: 0,
      operations: [
        { op: "replace", blockId: "a", markdown: "Meeting: 14:00." },
        { op: "append", markdown: "| When | Where |\n| --- | --- |\n| 14:00 | Library |" },
      ],
    },
  });
  // Publishing a proposal is not an edit: the note keeps its content and revision.
  const current = await f.notes.read(f.owner, open.noteId);
  expect(current).toMatchObject({ revision: open.revision });
  expect(current?.note.content).toEqual(document(...open.blocks));
});

it("fails the attempt when the proposal was read from a note other than the turn's focus note", async () => {
  const f = await fixture();
  const open = await f.note(paragraph("a", "Open note."));
  const other = await f.note(paragraph("x", "Another note of the same owner."));
  await f.answers.send(f.owner, f.id, randomUUID(), {
    text: "Rewrite this",
    focusNoteId: open.noteId,
  });
  f.observe(f.proposal(other, [{ op: "replace", blockId: "x", markdown: "Rewritten." }]));
  expect(await f.answer()).toMatchObject({ status: "incomplete", reason: "failed", text: "" });
  expect(await database.db.select().from(conversationNoteEdits)).not.toContainEqual(
    expect.objectContaining({ conversationId: f.id }),
  );
  expect((await f.notes.read(f.owner, other.noteId))?.note.content).toEqual(
    document(...other.blocks),
  );
});

it("fails the attempt when no note was open, a block was never read or it is outside the selection", async () => {
  const cases: {
    send: (noteId: string) => { text: string; focusNoteId?: string; selection?: object };
    operations: unknown[];
  }[] = [
    {
      send: () => ({ text: "Rewrite the plan" }),
      operations: [{ op: "append", markdown: "More." }],
    },
    {
      send: (focusNoteId) => ({ text: "Rewrite the plan", focusNoteId }),
      operations: [{ op: "delete", blockId: "never-read" }],
    },
    {
      send: (focusNoteId) => ({
        text: "Shorten this",
        focusNoteId,
        selection: { blockIds: ["a"] },
      }),
      operations: [{ op: "replace", blockId: "b", markdown: "Slides." }],
    },
    {
      send: (focusNoteId) => ({
        text: "Shorten this",
        focusNoteId,
        selection: { blockIds: ["a"] },
      }),
      operations: [{ op: "append", markdown: "Outside the selection." }],
    },
  ];
  for (const { send, operations } of cases) {
    const f = await fixture();
    const open = await f.note(paragraph("a", "Meeting at 14:00."), paragraph("b", "Bring slides."));
    await f.answers.send(f.owner, f.id, randomUUID(), send(open.noteId) as never);
    f.observe(f.proposal(open, operations));
    expect(await f.answer()).toMatchObject({ status: "incomplete", reason: "failed" });
  }
});

it("names the selected blocks to the model and accepts a change inside the selection", async () => {
  const f = await fixture();
  const open = await f.note(paragraph("a", "Meeting at 14:00."), paragraph("b", "Bring slides."));
  await f.answers.send(f.owner, f.id, randomUUID(), {
    text: "Shorten this",
    focusNoteId: open.noteId,
    selection: { blockIds: ["b"] },
  });
  expect(f.submitted[0]).toContain('the user selected blocks ["b"] of that note');
  f.observe(f.proposal(open, [{ op: "replace", blockId: "b", markdown: "Slides." }]));
  expect((await f.answer()).noteEdit).toMatchObject({ state: "pending" });
});

it("shows an unreviewed proposal as stale once the note moved, and keeps a recorded outcome", async () => {
  const f = await fixture();
  const open = await f.note(paragraph("a", "Meeting at 14:00."));
  await f.answers.send(f.owner, f.id, randomUUID(), { text: "Fix it", focusNoteId: open.noteId });
  f.observe(f.proposal(open, [{ op: "replace", blockId: "a", markdown: "Meeting: 14:00." }]));
  const message = await f.answer();
  const edited = await f.notes.update(f.owner, open.noteId, open.revision, {
    title: "Plan",
    content: document(paragraph("a", "Meeting at 15:00.")),
  });
  expect(edited.status).toBe("saved");
  expect((await f.answer()).noteEdit).toMatchObject({ state: "stale", accepted: 0 });

  // Another account can neither see nor settle this proposal.
  const stranger = randomUUID();
  const review = { status: "applied" as const, accepted: 1, rejected: 0 };
  expect(await f.store.reviewNoteEdit(stranger, f.id, message.id, review)).toEqual({
    status: "not_found",
  });
  // The counts are of this proposal's one change, and a dismissal rejects all of it.
  for (const unfit of [
    { status: "applied" as const, accepted: 1, rejected: 1 },
    { status: "dismissed" as const, accepted: 0, rejected: 0 },
  ])
    expect(await f.store.reviewNoteEdit(f.owner, f.id, message.id, unfit)).toEqual({
      status: "invalid",
    });
  expect((await f.answer()).noteEdit).toMatchObject({ state: "stale", accepted: 0 });
  expect(await f.store.reviewNoteEdit(f.owner, f.id, message.id, review)).toMatchObject({
    status: "saved",
    value: { noteEdit: { state: "applied", accepted: 1, rejected: 0 } },
  });
  expect((await f.answer()).noteEdit).toMatchObject({ state: "applied" });
});

it("removes a note's proposals when the note is deleted and keeps the answer text", async () => {
  const f = await fixture();
  const open = await f.note(paragraph("a", "Door code 4471."));
  await f.answers.send(f.owner, f.id, randomUUID(), { text: "Fix it", focusNoteId: open.noteId });
  f.observe(f.proposal(open, [{ op: "replace", blockId: "a", markdown: "Door code: 4471." }]));
  const message = await f.answer();
  expect(await f.notes.delete(f.owner, open.noteId, open.revision)).toEqual({ status: "deleted" });
  expect(
    await database.db
      .select()
      .from(conversationNoteEdits)
      .where(eq(conversationNoteEdits.messageId, message.id)),
  ).toEqual([]);
  const after = await f.answer();
  expect(after.text).toBe("I suggest a clearer first line.");
  expect(after.noteEdit).toBeUndefined();
});
