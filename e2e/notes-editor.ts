import { expect, type Locator, type Page } from "@playwright/test";
import type { Note, NoteSummary } from "../shared/notes.ts";

/** Assert the visible text of the rich note editor. */
export async function expectEditorContent(editor: Locator, expected: string | RegExp) {
  await expect(editor).toBeVisible();
  // Read in one call: note selection can remount the editor between locator calls.
  const actual = () =>
    editor.evaluate((element) =>
      "innerText" in element ? String(element.innerText) : element.textContent,
    );
  if (typeof expected === "string") await expect.poll(actual).toBe(expected);
  else await expect.poll(actual).toMatch(expected);
}

/**
 * Put the caret after a block's last character. Block content is a flex row whose inline
 * content is only as wide as its text, so click the empty space at the row's right edge.
 */
export async function clickBlockEnd(block: Locator) {
  const box = await block.boundingBox();
  if (!box) throw new Error("The block is not visible.");
  await block.click({ position: { x: box.width - 2, y: box.height / 2 } });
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
