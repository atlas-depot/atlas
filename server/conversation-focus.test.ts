import { expect, it } from "vite-plus/test";
import { composeFocus } from "./conversation-answers.ts";

it("names the open note by ID only and leaves unfocused questions unchanged", () => {
  const id = "4f1c2a9e-1b2c-4d3e-8f40-5a6b7c8d9e0f";
  expect(composeFocus(undefined, "Who prepares?")).toBe("Who prepares?");
  expect(composeFocus(null, "Who prepares?")).toBe("Who prepares?");
  expect(composeFocus(id, "Who prepares?")).toBe(
    `Open note: the user is viewing note ${id} while asking. Except for a new draft based solely on user input, search it first with search_notes noteId "${id}", then search all notes.\n\nWho prepares?`,
  );
});
