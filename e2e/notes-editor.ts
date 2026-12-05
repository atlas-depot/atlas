import { expect, type Locator, type Page } from "@playwright/test";
import type { Note, NoteSummary } from "../shared/notes.ts";

/** Assert actual editable content for both preserved source and structured notes. */
export async function expectEditorContent(editor: Locator, expected: string | RegExp) {
  await expect(editor).toBeVisible();
  // Read type and value from the same node: note selection can remount the
  // editor between separate locator calls (source textarea -> rich textbox).
  const actual = () =>
    editor.evaluate((element) => {
      if (element.tagName === "TEXTAREA" && "value" in element) return String(element.value);
      return "innerText" in element ? String(element.innerText) : element.textContent;
    });
  if (typeof expected === "string") await expect.poll(actual).toBe(expected);
  else await expect.poll(actual).toMatch(expected);
}

/** Exact visible text plus the versioned JSON envelope, independent of generated block IDs. */
export function paragraphDocument(text: string) {
  return expect.objectContaining({
    format: "blocknote",
    schemaVersion: 1,
    blocks: [
      expect.objectContaining({
        type: "paragraph",
        content: [{ type: "text", text, styles: {} }],
        children: [],
      }),
    ],
  });
}

export async function serveEmptyOrganizeWork(page: Page) {
  await page.route(organizeWorkUrl, (route) => route.fulfill({ json: { runs: [], drafts: [] } }));
  await page.route("**/api/organize-requests", (route) =>
    route.fulfill({ json: { requests: [] } }),
  );
}

export const organizeWorkUrl = /\/api\/organize-work(?:\?include=requests)?$/;

/** Independently model the public list fields so full-note fixtures cannot leak private details. */
export function toListRow(note: Note): NoteSummary {
  const { id, title, origin, createdAt, updatedAt } = note;
  return { id, title, origin, createdAt, updatedAt };
}

/**
 * Serve GET /api/notes as list rows and each note with its ETag at /api/notes/:id.
 * Leave out an ETag to list a note without serving it. Routes registered later run
 * first, so a test can override one note or method and call `route.fallback()` for the rest.
 */
export async function serveNotes(
  page: Page,
  notes: readonly (readonly [note: Note, etag?: string])[],
) {
  await page.route("**/api/notes", (route) =>
    route.fulfill({ json: { notes: notes.map(([note]) => toListRow(note)) } }),
  );
  for (const [note, etag] of notes)
    if (etag !== undefined)
      await page.route(`**/api/notes/${note.id}`, (route) =>
        route.fulfill({ json: note, headers: { ETag: etag } }),
      );
}

/** Open the note-specific confirmation without authorizing deletion. */
export async function openNoteDeleteDialog(page: Page) {
  await page.getByRole("button", { name: "Note actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete note", exact: true }).click();
}

/** Read-only note actions remain available when deletion is fenced. */
export async function expectReadOnlyNoteActions(page: Page) {
  await page.getByRole("button", { name: "Note actions", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Delete note", exact: true })).toBeDisabled();
  await expect(page.getByRole("menuitem", { name: "Note info", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
}
