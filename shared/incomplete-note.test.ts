import { expect, it } from "vite-plus/test";
import { incompleteNoteRequest } from "./incomplete-note.ts";

it.each([
  ["Create a note.", "", ""],
  ["Could you please make a new note?", "", ""],
  ["Create a note titled Checklist.", "Checklist", ""],
  ['Draft a note named "Budget 2027".', "Budget 2027", ""],
  [
    "Create a note with this content only: Bring the green suitcase. I have not chosen a title.",
    "",
    "Bring the green suitcase.",
  ],
  ["Write a note with the body: One.\nTwo.", "", "One.\nTwo."],
])("preserves supplied fields for %s", (text, title, content) => {
  expect(incompleteNoteRequest(text)).toEqual({ title, content });
});

it.each([
  "Create a note titled Review checklist: Check the source links.",
  "Create a note titled Notes.\n\nBring lunch.",
  "Create a note named Travel and include a packing list.",
  "Write a note about climate change.",
  "Create a note with content: X\nTitle: Y",
  "How do I create a note?",
])("leaves complete or ambiguous input to the model for %s", (text) => {
  expect(incompleteNoteRequest(text)).toBeNull();
});
