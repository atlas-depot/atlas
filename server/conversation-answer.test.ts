import { expect, it } from "vite-plus/test";
import type { NotePassageSource } from "../shared/passages.ts";
import {
  evidenceId,
  isGeneralKnowledgeOnly,
  readResearchEvidence,
  readSearchEvidence,
  resolveAnswer,
} from "./conversation-answer.ts";

const source: NotePassageSource = {
  kind: "block",
  noteId: "389e1044-164c-4931-b054-0384d66b9523",
  version: '"389e1044-164c-4931-b054-0384d66b9523:1"',
  blockId: "meeting-block",
  headingPath: [],
};
const evidence = [{ id: evidenceId(source), text: "Meeting at the library at 14:00.", source }];
const answer = (citations: unknown[], status = "completed") => ({
  status,
  claims:
    status === "no-support" && !citations.length ? [] : [{ text: "It is at 14:00.", citations }],
  missingEvidence: status === "no-support" ? "The notes do not establish the time." : "",
});

it("publishes the server's own source record for a citation that quotes retrieved text exactly", () => {
  expect(
    resolveAnswer(answer([{ passageId: evidence[0]!.id, excerpt: "library at 14:00" }]), evidence),
  ).toEqual({
    ok: true,
    answer: {
      status: "completed",
      text: "It is at 14:00.",
      citations: [{ source, excerpt: "library at 14:00", deleted: false }],
      claimCitations: [{ start: 0, end: 15, citationIndexes: [0] }],
    },
  });
});

it("publishes explicit general knowledge without inventing a source", () => {
  const text = "Canberra is the capital of Australia.";
  const general = { text, basis: "general-knowledge", citations: [] };
  const result = { status: "completed", claims: [general], missingEvidence: "" };
  expect(isGeneralKnowledgeOnly(result)).toBe(true);
  expect(resolveAnswer(result, [])).toEqual({
    ok: true,
    answer: {
      status: "completed",
      text,
      citations: [],
      claimCitations: [
        { start: 0, end: text.length, citationIndexes: [], basis: "general-knowledge" },
      ],
    },
  });
  expect(isGeneralKnowledgeOnly({ ...result, missingEvidence: "Your booking is unknown." })).toBe(
    false,
  );
  const citation = { passageId: evidence[0]!.id, excerpt: "library" };
  const mislabeled = { ...result, claims: [{ ...general, citations: [citation] }] };
  expect(resolveAnswer(mislabeled, evidence)).toEqual({ ok: false, reason: "malformed_result" });
  const mixed = { ...result, claims: [general, ...answer([citation]).claims] };
  expect(isGeneralKnowledgeOnly(mixed)).toBe(false);
  expect(resolveAnswer(mixed, evidence)).toMatchObject({
    ok: true,
    answer: {
      claimCitations: [
        { basis: "general-knowledge", citationIndexes: [] },
        { citationIndexes: [0] },
      ],
    },
  });
});

it("keeps the editable draft out of the answer text and distinct from an edit or a fact", () => {
  const noteDraft = { title: "Review checklist", markdown: "- Check the source links." };
  const result = { status: "completed", claims: [], missingEvidence: "", noteDraft };
  expect(isGeneralKnowledgeOnly(result)).toBe(false);
  expect(resolveAnswer(result, [])).toEqual({
    ok: true,
    answer: { status: "completed", text: "Draft ready for review.", citations: [], noteDraft },
  });
  for (const invalid of [
    { ...result, noteEdit: { summary: "Replace.", operations: [{ op: "append", markdown: "x" }] } },
    { ...result, status: "no-support", missingEvidence: "Unknown." },
    { ...result, noteDraft: { ...noteDraft, markdown: " " } },
    { ...result, noteDraft: { ...noteDraft, title: "a".repeat(257) } },
    { ...result, noteDraft: { ...noteDraft, noteId: source.noteId } },
  ]) {
    expect(resolveAnswer(invalid, [])).toEqual({ ok: false, reason: "malformed_result" });
  }
});

it("validates public citations separately and returns the provider's web source record", () => {
  const webSource = {
    kind: "web" as const,
    url: "https://example.test/release",
    title: "Official release",
    retrievedAt: "2026-11-13T12:00:00.000Z",
  };
  const webPassage = {
    id: evidenceId(webSource),
    text: "The release is on 14 October.",
    source: webSource,
  };
  expect(
    resolveAnswer(answer([{ passageId: webPassage.id, excerpt: "release is on 14 October" }]), [
      webPassage,
    ]),
  ).toEqual({
    ok: true,
    answer: {
      status: "completed",
      text: "It is at 14:00.",
      claimCitations: [{ start: 0, end: 15, citationIndexes: [0] }],
      citations: [
        {
          source: webSource,
          excerpt: "release is on 14 October",
          deleted: false,
        },
      ],
    },
  });
  expect(
    readResearchEvidence({
      status: "completed",
      question: "What is the release date?",
      text: webPassage.text,
      sources: [{ id: "p_0000000000000000", source: webSource, snippet: webPassage.text }],
    }),
  ).toBeUndefined();
  expect(readResearchEvidence({ status: "not_performed", reason: "denied" })).toEqual({
    status: "not_performed",
    reason: "denied",
  });
});

it("binds a web excerpt to its own provider-attributed snippet, not the research summary", () => {
  const webSource = {
    kind: "web" as const,
    url: "https://example.test/release",
    title: "Official release",
    retrievedAt: "2026-11-13T12:00:00.000Z",
  };
  const id = evidenceId(webSource);
  const research = readResearchEvidence({
    status: "completed",
    question: "What is the release date?",
    text: "The summary says the release is on 14 October.",
    sources: [{ id, source: webSource, snippet: "Official notice: 14 October release." }],
  });
  expect(research).toEqual({
    status: "completed",
    evidence: [{ id, text: "Official notice: 14 October release.", source: webSource }],
  });
  if (research?.status !== "completed") throw new Error("Expected recorded research evidence.");
  expect(
    resolveAnswer(
      answer([{ passageId: id, excerpt: "summary says the release" }]),
      research.evidence,
    ),
  ).toEqual({ ok: false, reason: "excerpt_mismatch" });
  expect(
    resolveAnswer(answer([{ passageId: id, excerpt: "14 October release" }]), research.evidence),
  ).toMatchObject({ ok: true, answer: { status: "completed" } });
});

it("rejects a well-formed citation of a passage this attempt never retrieved", () => {
  const foreign = evidenceId({ ...source, noteId: "eb48a657-9f15-4da4-8fbc-54cb775da632" });
  expect(resolveAnswer(answer([{ passageId: foreign, excerpt: "library" }]), evidence)).toEqual({
    ok: false,
    reason: "unknown_source",
  });
});

it("rejects an excerpt the cited passage does not contain", () => {
  expect(
    resolveAnswer(answer([{ passageId: evidence[0]!.id, excerpt: "library at 15:00" }]), evidence),
  ).toEqual({ ok: false, reason: "excerpt_mismatch" });
});

it.each([
  ["a completed answer without citations", answer([])],
  [
    "a no-support answer carrying citations",
    answer([{ passageId: evidence[0]!.id, excerpt: "library" }], "no-support"),
  ],
  ["an unknown field", { ...answer([]), status: "no-support", tool: "research" }],
  ["plain text", "It is at 14:00."],
])("rejects %s as malformed", (_name, result) => {
  expect(resolveAnswer(result, evidence)).toEqual({ ok: false, reason: "malformed_result" });
});

it("keeps no-support distinct and free of sources", () => {
  expect(resolveAnswer(answer([], "no-support"), evidence)).toEqual({
    ok: true,
    answer: { status: "no-support", text: "The notes do not establish the time.", citations: [] },
  });
});

it("keeps each claim's range and source indexes when two claims share a citation", () => {
  const first = "📅 The meeting is at 14:00.";
  const second = "It is at the library.";
  const citation = { passageId: evidence[0]!.id, excerpt: "library at 14:00" };
  const result = resolveAnswer(
    {
      status: "completed",
      claims: [
        { text: first, citations: [citation, citation] },
        { text: second, citations: [citation] },
      ],
      missingEvidence: "The date is not recorded.",
    },
    evidence,
    true,
  );
  expect(result).toEqual({
    ok: true,
    answer: {
      status: "completed",
      text: `${first}\n\n${second}\n\nThe date is not recorded.\n\nA web research request did not return usable evidence.`,
      citations: [{ source, excerpt: citation.excerpt, deleted: false }],
      claimCitations: [
        { start: 0, end: first.length, citationIndexes: [0] },
        { start: first.length + 2, end: first.length + 2 + second.length, citationIndexes: [0] },
      ],
    },
  });
});

it.each(["completed", "no-support"] as const)(
  "rejects a %s answer when the web research notice would exceed the text limit",
  (status) => {
    const result =
      status === "completed"
        ? {
            status,
            claims: [
              {
                text: "x".repeat(100_000),
                citations: [{ passageId: evidence[0]!.id, excerpt: "library at 14:00" }],
              },
            ],
            missingEvidence: "",
          }
        : { status, claims: [], missingEvidence: "x".repeat(100_000) };
    expect(resolveAnswer(result, evidence)).toMatchObject({ ok: true });
    const resolved = resolveAnswer(result, evidence, true);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe("malformed_result");
  },
);

it("recomputes passage identity from the recorded source instead of trusting a returned id", () => {
  expect(
    readSearchEvidence({ passages: [{ id: "p_0000000000000000", text: "Text", source }] }),
  ).toEqual([{ id: evidenceId(source), text: "Text", source }]);
  expect(readSearchEvidence({ passages: [{ id: "x", text: "Text" }] })).toBeUndefined();
});

it("keeps a cleaned model title without letting a bad title reject the answer", () => {
  const titled = (title: unknown) =>
    resolveAnswer({ ...answer([], "no-support"), title }, evidence);
  expect(titled('  "Library meeting\n time?"  ')).toMatchObject({
    ok: true,
    answer: { status: "no-support", title: "Library meeting time" },
  });
  for (const unusable of [42, "", " ?! ", undefined]) {
    const result = titled(unusable);
    expect(result).toMatchObject({ ok: true, answer: { status: "no-support" } });
    expect(result.ok && "title" in result.answer).toBe(false);
  }
  const long = titled("👩🏽‍💻".repeat(30));
  expect(long.ok && long.answer.title?.length).toBeLessThanOrEqual(80);
  expect(long.ok && long.answer.title).toBe("👩🏽‍💻".repeat(Math.floor(80 / "👩🏽‍💻".length)));
});

const openNote = {
  noteId: source.noteId,
  version: source.version,
  blockIds: ["meeting-block", "agenda-block"],
};
const editing = (operations: unknown[], extra: object = {}) => ({
  status: "completed",
  claims: [],
  missingEvidence: "",
  noteEdit: { summary: "I suggest a table of the meeting.", operations },
  ...extra,
});

it("takes a proposal's note and version from Atlas's own read, and its text from the reply", () => {
  const table = "| When | Where |\n| --- | --- |\n| 14:00 | Library |";
  const reply = editing([
    { op: "replace", blockId: "meeting-block", markdown: "Meeting: library, 14:00." },
    { op: "insertAfter", blockId: "agenda-block", markdown: table },
    { op: "insertAtStart", markdown: "# Plan" },
    { op: "append", markdown: "Done." },
    { op: "delete", blockId: "agenda-block" },
  ]);
  expect(isGeneralKnowledgeOnly(reply)).toBe(false);
  expect(
    resolveAnswer(reply, evidence, false, {
      openNote,
      focus: { noteId: source.noteId.toUpperCase(), blockIds: null },
    }),
  ).toEqual({
    ok: true,
    answer: {
      status: "completed",
      text: "I suggest a table of the meeting.",
      citations: [],
      noteEdit: {
        noteId: source.noteId,
        baseVersion: source.version,
        operations: [
          { op: "replace", blockId: "meeting-block", markdown: "Meeting: library, 14:00." },
          { op: "insertAfter", blockId: "agenda-block", markdown: table },
          { op: "insertAfter", blockId: null, markdown: "# Plan" },
          { op: "append", markdown: "Done." },
          { op: "delete", blockId: "agenda-block" },
        ],
      },
    },
  });
});

it("tells a start-of-note insert apart from an insert after a block whose ID is start", () => {
  const reply = editing([
    { op: "insertAtStart", markdown: "# Plan" },
    { op: "insertAfter", blockId: "start", markdown: "More." },
  ]);
  expect(
    resolveAnswer(reply, evidence, false, {
      openNote: { ...openNote, blockIds: ["start"] },
      focus: { noteId: source.noteId, blockIds: null },
    }),
  ).toMatchObject({ ok: true, answer: { noteEdit: { operations: { length: 2 } } } });
});

it("reads a long block ID the model mistyped by a character as the block it read", () => {
  // A live reply dropped one character of a UUID and the whole answer was rejected.
  const first = "0a7a89d8-fbbf-4e49-a4ce-e33113138f80";
  const second = "0a7a89d8-fbbf-4e49-a4ce-e33113138f81";
  const read = (blockIds: string[]) => ({
    openNote: { ...openNote, blockIds },
    focus: { noteId: source.noteId, blockIds: null },
  });
  const replace = (blockId: string) =>
    editing([{ op: "replace", blockId, markdown: "Rewritten." }]);
  const mistyped = "0a7a89d8-fbbf-4e49-a4e-e33113138f80";
  expect(resolveAnswer(replace(mistyped), evidence, false, read([first]))).toMatchObject({
    ok: true,
    answer: { noteEdit: { operations: [{ op: "replace", blockId: first }] } },
  });
  // Two read blocks are both within two edits, the ID is far from every block, or the IDs are short.
  for (const [blockId, blockIds] of [
    [mistyped, [first, second]],
    ["0a7a89d8-0000-4e49-a4ce-e33113138f80", [first]],
    ["meeting-blok", ["meeting-block"]],
  ] as const)
    expect(resolveAnswer(replace(blockId), evidence, false, read([...blockIds]))).toEqual({
      ok: false,
      reason: "invalid_note_edit",
    });
});

it("puts the proposal summary after cited claims so the claim ranges stay valid", () => {
  const cited = {
    ...editing([{ op: "append", markdown: "Agenda" }]),
    claims: [
      { text: "It is at 14:00.", citations: [{ passageId: evidence[0]!.id, excerpt: "14:00" }] },
    ],
  };
  const resolved = resolveAnswer(cited, evidence, false, {
    openNote,
    focus: { noteId: source.noteId, blockIds: null },
  });
  expect(resolved).toMatchObject({
    ok: true,
    answer: {
      text: "It is at 14:00.\n\nI suggest a table of the meeting.",
      claimCitations: [{ start: 0, end: 15, citationIndexes: [0] }],
    },
  });
});

it("rejects a proposal outside the turn's focus note, the blocks read or the user's selection", () => {
  const replace = (blockId: string) => ({ op: "replace", blockId, markdown: "Rewritten." });
  const focus = { noteId: source.noteId, blockIds: null };
  const otherNote = "6f1c1f3e-58a7-4d51-9d1c-0f6a7f0c9a11";
  const rejected: [unknown[], Parameters<typeof resolveAnswer>[3]][] = [
    // No note was open, or the model never read it.
    [[replace("meeting-block")], { openNote, focus: null }],
    [[replace("meeting-block")], { focus }],
    // The blocks were read from a note that is not the focus note.
    [[replace("meeting-block")], { openNote, focus: { noteId: otherNote, blockIds: null } }],
    [[replace("invented-block")], { openNote, focus }],
    [[replace("agenda-block")], { openNote, focus: { ...focus, blockIds: ["meeting-block"] } }],
    [
      [{ op: "append", markdown: "More." }],
      { openNote, focus: { ...focus, blockIds: ["meeting-block"] } },
    ],
    // Contradictory or oversized operations are not repaired.
    [[{ op: "append", blockId: "meeting-block", markdown: "More." }], { openNote, focus }],
    [[{ op: "delete", blockId: "meeting-block", markdown: "More." }], { openNote, focus }],
    [[replace("meeting-block"), { op: "delete", blockId: "meeting-block" }], { openNote, focus }],
    [[{ op: "append", markdown: "x".repeat(8_001) }], { openNote, focus }],
    [Array.from({ length: 21 }, () => ({ op: "append", markdown: "More." })), { openNote, focus }],
  ];
  for (const [operations, context] of rejected)
    expect(resolveAnswer(editing(operations), evidence, false, context)).toEqual({
      ok: false,
      reason: "invalid_note_edit",
    });
  // A reply cannot both report no support and propose an edit.
  expect(
    resolveAnswer(
      editing([replace("meeting-block")], { status: "no-support", missingEvidence: "Unknown." }),
      evidence,
      false,
      { openNote, focus },
    ),
  ).toEqual({ ok: false, reason: "malformed_result" });
});
