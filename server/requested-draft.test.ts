import { expect, it } from "vite-plus/test";
import { requestedDraft, wantsSeparateDraft } from "./requested-draft.ts";

const message = {
  text: "Create a note titled Review checklist: check the source links.",
  steer: false,
};
const draft = {
  title: "Review checklist: check the source links.",
  markdown: "- [ ] check the source links",
};

it("separates the exact title and a single sentence before publishing the draft", () => {
  expect(requestedDraft([message])?.(draft)).toEqual({
    title: "Review checklist",
    markdown: "Check the source links.",
  });
});

it("keeps colons within quoted titles and leaves generated material intact", () => {
  const request = requestedDraft([
    { text: 'Create a note titled "Phase 1: scope": outline risks.', steer: false },
  ]);
  const markdown = "## Risks\n\n- Uncertain dates";
  expect(request?.({ ...draft, markdown })).toEqual({ title: "Phase 1: scope", markdown });
});

it("does not interpret ambiguous names, history, batches or steers", () => {
  for (const text of [
    "Create a note titled Plan: next steps: summarize.",
    "Earlier: " + message.text,
    message.text + "\nMore",
  ]) {
    expect(requestedDraft([{ text, steer: false }])).toBeUndefined();
  }
  expect(requestedDraft([message, message])).toBeUndefined();
  expect(requestedDraft([{ ...message, steer: true }])).toBeUndefined();
});

it("retains the valid model proposal when a requested title exceeds the title limit", () => {
  expect(
    requestedDraft([
      { text: "Create a note titled " + "a".repeat(257) + ": text.", steer: false },
    ])?.(draft),
  ).toBe(draft);
});

it("reserves the draft response for explicit, unambiguous requests", () => {
  const input = {
    text: "Organize this note into sections.",
    focusNoteId: "open",
    selectionBlockIds: null,
  };
  expect(wantsSeparateDraft([input])).toBe(true);
  expect(wantsSeparateDraft([{ ...input, text: message.text, focusNoteId: null }])).toBe(true);
  expect(wantsSeparateDraft([{ ...input, focusNoteId: null }])).toBe(false);
  expect(wantsSeparateDraft([{ ...input, selectionBlockIds: ["one"] }])).toBe(false);
  expect(wantsSeparateDraft([input, input])).toBe(false);
  for (const text of [
    "Organize this note into sections in place",
    "How do I organize this note into sections?",
    "Update this note",
    "Earlier: " + input.text,
  ]) {
    expect(wantsSeparateDraft([{ ...input, text }])).toBe(false);
  }
});
