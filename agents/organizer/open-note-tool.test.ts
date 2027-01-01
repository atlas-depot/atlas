import assert from "node:assert/strict";
import { test } from "node:test";
import { readOpenNoteEvidence, resolveAnswer } from "../../server/conversation-answer.ts";
import { projectNotePassages } from "../../server/passages.ts";
import type { BlockNoteDocument } from "../../shared/document.ts";
import {
  OPEN_NOTE_BYTES,
  openNoteInputSchema,
  readOpenNote,
  UNANCHORED_EDITING,
} from "./open-note-tool.ts";

const noteId = "389e1044-164c-4931-b054-0384d66b9523";
const version = `"${noteId}:4"`;
const paragraph = (id: string, text: string) => ({
  id,
  type: "paragraph" as const,
  props: { backgroundColor: "default", textColor: "default", textAlignment: "left" as const },
  content: [{ type: "text" as const, text, styles: {} }],
  children: [],
});
const content = (...blocks: ReturnType<typeof paragraph>[]): BlockNoteDocument => ({
  format: "blocknote",
  schemaVersion: 1,
  blocks,
});

function fixture(
  focus: { noteId: string; blockIds: string[] | null } | null,
  document: BlockNoteDocument | string = content(paragraph("a", "Meeting at 14:00.")),
  { refuse = false } = {},
) {
  const reads: [string, string][] = [];
  const recorded: { sources: unknown }[] = [];
  const run = () =>
    readOpenNote("session-1", {
      focusOfSession: async (sessionId) =>
        sessionId === "session-1" ? { ownerId: "owner-1", focus } : undefined,
      async readNote(ownerId, id) {
        reads.push([ownerId, id]);
        return id === noteId ? { noteId, version, content: document } : undefined;
      },
      async record(_sessionId, sources) {
        recorded.push({ sources });
        return !refuse;
      },
    });
  return { run, reads, recorded };
}

/** Prose long enough that the projector splits it into several passages of one block. */
const prose = (sentences: number) =>
  Array.from({ length: sentences }, (_, index) => `Sentence ${index} is about the launch.`).join(
    " ",
  );

await test("the open note is chosen by Atlas's turn record and the model can supply no identity", async () => {
  assert.equal(openNoteInputSchema.safeParse({}).success, true);
  assert.equal(openNoteInputSchema.safeParse({ noteId }).success, false);
  assert.equal(openNoteInputSchema.safeParse({ ownerId: "other" }).success, false);
  const f = fixture(
    { noteId, blockIds: null },
    content(paragraph("a", "One."), paragraph("b", "Two.")),
  );
  const output = await f.run();
  assert.deepEqual(f.reads, [["owner-1", noteId]]);
  assert.equal(output.status, "read");
  // Lineage is recorded for exactly the version that was read.
  assert.deepEqual(f.recorded, [{ sources: [{ noteId, version }] }]);
  const read = readOpenNoteEvidence(output);
  assert.deepEqual(read?.read, { noteId, version, blockIds: ["a", "b"] });
  // What the tool returned is exactly what a proposal may then name.
  const reply = (blockId: string) => ({
    status: "completed",
    claims: [],
    missingEvidence: "",
    noteEdit: { summary: "Shorter.", operations: [{ op: "replace", blockId, markdown: "1." }] },
  });
  const context = { openNote: read?.read, focus: { noteId, blockIds: null } };
  assert.equal(resolveAnswer(reply("b"), read?.evidence ?? [], false, context).ok, true);
  assert.deepEqual(resolveAnswer(reply("c"), read?.evidence ?? [], false, context), {
    ok: false,
    reason: "invalid_note_edit",
  });
});

await test("refused lineage withholds the note from the model", async () => {
  const f = fixture({ noteId, blockIds: null }, undefined, { refuse: true });
  await assert.rejects(f.run(), /unavailable or exceeded the context budget/);
  assert.equal(f.recorded.length, 1);
});

await test("a block cut off by the byte budget is left out whole, so no edit can name it", async () => {
  const output = await fixture(
    { noteId, blockIds: null },
    content(paragraph("a", "Intro."), paragraph("big", prose(800)), paragraph("c", "After.")),
  ).run();
  assert.equal(output.status, "read");
  if (output.status !== "read") return;
  assert.equal(output.truncated, true);
  assert.deepEqual(readOpenNoteEvidence(output)?.read.blockIds, ["a"]);
});

await test("selected blocks past the projector's passage limit are read whole", async () => {
  const partsOf = (block: ReturnType<typeof paragraph>) =>
    projectNotePassages({ noteId, version, content: content(block) }).passages.length;
  const early = paragraph("early", prose(1_000));
  const big = paragraph("big", prose(250));
  const parts = partsOf(big);
  assert.ok(parts > 1);
  // A note holds at most 1,000 blocks, so long blocks are what reach the 1,000-passage limit.
  // Here it falls after the first part of the selected block, and the other selected block
  // lies past it.
  const filler = Array.from({ length: 1_000 - partsOf(early) - 1 }, (_, index) =>
    paragraph(`p-${index}`, "x"),
  );
  const blocks = [early, ...filler, big, paragraph("tail", "Tail.")];
  const output = await fixture({ noteId, blockIds: ["big", "tail"] }, content(...blocks)).run();
  assert.equal(output.status, "read");
  if (output.status !== "read") return;
  const ids = output.passages.map(({ source }) => (source.kind === "block" ? source.blockId : ""));
  assert.deepEqual(ids.slice(0, parts + 1), [...Array<string>(parts).fill("big"), "tail"]);
});

await test("the model knows which pipe rows are tables without altering the cited passage", async () => {
  const text = "Task | Status\nCheck sources | Open";
  const document: BlockNoteDocument = {
    format: "blocknote",
    schemaVersion: 1,
    blocks: [
      paragraph("prose", "One | Two"),
      {
        id: "task-table",
        type: "table",
        props: { textColor: "default" },
        children: [],
        content: {
          type: "tableContent",
          columnWidths: [100, 100],
          rows: [
            ["Task", "Status"],
            ["Check sources", "Open"],
          ].map((row) => ({
            cells: row.map((value) => [{ type: "text" as const, text: value, styles: {} }]),
          })),
        },
      },
    ],
  };
  const result = await fixture({ noteId, blockIds: null }, document).run();
  assert.equal(result.status, "read");
  if (result.status !== "read") return;
  assert.equal(result.passages[0].editing, undefined);
  assert.match(result.passages[1].editing ?? "", /separator row/);
  assert.equal(readOpenNoteEvidence(result)?.evidence[1].text, text);
});

await test("without an open note nothing is read or recorded", async () => {
  const none = fixture(null);
  assert.deepEqual(await none.run(), { status: "unavailable", reason: "no_open_note" });
  const gone = fixture({ noteId: "6f1c1f3e-58a7-4d51-9d1c-0f6a7f0c9a11", blockIds: null });
  assert.deepEqual(await gone.run(), { status: "unavailable", reason: "no_open_note" });
  assert.deepEqual(none.reads, []);
  assert.deepEqual([...none.recorded, ...gone.recorded], []);
  assert.equal(readOpenNoteEvidence({ status: "unavailable", reason: "no_open_note" }), undefined);
});

await test("a long note is cut at the byte budget with the selected blocks kept", async () => {
  const blocks = Array.from({ length: 60 }, (_, index) =>
    paragraph(`block-${index}`, `${index} `.padEnd(1_000, "x")),
  );
  const output = await fixture({ noteId, blockIds: ["block-59"] }, content(...blocks)).run();
  assert.equal(output.status, "read");
  if (output.status !== "read") return;
  assert.equal(output.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(output.passages)) <= OPEN_NOTE_BYTES + 100);
  const ids = readOpenNoteEvidence(output)?.read.blockIds ?? [];
  assert.equal(ids[0], "block-59");
  assert.ok(ids.length < 60 && !ids.includes("block-58"));
});

await test("a legacy Markdown note is readable but offers no block to anchor to", async () => {
  const output = await fixture({ noteId, blockIds: null }, "# Plan\n\nMeeting at 14:00.").run();
  const read = readOpenNoteEvidence(output);
  assert.deepEqual(read?.read, { noteId, version, blockIds: [] });
  assert.ok((read?.evidence.length ?? 0) > 0);
  assert.equal(output.status, "read");
  if (output.status === "read") assert.equal(output.editing, UNANCHORED_EDITING);
});

await test("a result naming one note cannot carry blocks of another note or revision", () => {
  const source = { kind: "block", noteId, version, blockId: "a", headingPath: [] };
  const passage = { id: "p_0000000000000000", text: "One.", source };
  assert.ok(readOpenNoteEvidence({ note: { noteId, version }, passages: [passage] }));
  for (const forged of [
    { ...source, noteId: "6f1c1f3e-58a7-4d51-9d1c-0f6a7f0c9a11" },
    { ...source, version: `"${noteId}:5"` },
  ])
    assert.equal(
      readOpenNoteEvidence({
        note: { noteId, version },
        passages: [{ ...passage, source: forged }],
      }),
      undefined,
    );
});
