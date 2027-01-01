import {
  clickBlockEnd,
  openNoteDeleteDialog,
  expectReadOnlyNoteActions,
  serveEmptyOrganizeWork,
  expectEditorContent,
  paragraphDocument,
  serveNotes,
  toListRow,
} from "./notes-editor.ts";
import { readFile, readdir } from "node:fs/promises";
import { createNoteSchema, updateNoteSchema, type Note, type CreateNote } from "../shared/notes.ts";
import { blockNoteDocumentSchema } from "../shared/document.ts";
import { formatConversationLabel } from "../src/notes/conversation-store.ts";
import { expect, test, type Locator, type Page, type Response } from "@playwright/test";

const browserUser = {
  id: "user_alice",
  email: "alice@example.test",
  firstName: "Alice",
  lastName: null,
};

const firstId = "fa100001-1234-4000-8000-000000000001";
const secondId = "fa100001-1234-4000-8000-000000000002";
const serverNote = {
  id: firstId,
  title: "A",
  content: "Original text",
  createdAt: "2026-10-28T09:00:00.000Z",
  updatedAt: "2026-10-28T09:00:00.000Z",
};

/** Desktop keeps the navigation beside the content; narrower layouts make it a drawer. */
function isDesktop(page: Page) {
  return (page.viewportSize()?.width ?? 1280) >= 1024;
}

/** On touch layouts the navigation is a drawer behind the menu button; open it first. */
async function revealNavigation(page: Page) {
  if (isDesktop(page)) return;
  const menu = page.getByRole("button", { name: "Expand navigation", exact: true });
  await expect(menu.or(page.getByRole("button", { name: "Collapse navigation" }))).toBeVisible();
  if (await menu.isVisible()) await menu.click();
}

/**
 * Shows the saved conversations and returns their container. Desktop lists them in the navigation
 * sidebar at all times; touch layouts keep them inside chat, where history and the thread take
 * turns behind the "Conversation history" toggle.
 */
async function setHistoryOpen(chat: Locator, open: boolean) {
  const page = chat.page();
  if (isDesktop(page)) {
    const history = page.locator(".atlas-nav-threads");
    await expect(history.getByRole("heading", { name: "Chats", exact: true })).toBeVisible();
    return history;
  }
  // Opening history moves its toggle from the chat header into the history column.
  const toggle = chat.getByRole("button", { name: "Conversation history", exact: true });
  if ((await toggle.getAttribute("aria-expanded")) !== String(open)) await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", String(open));
  return chat;
}

/** The notes library covers the main area; choosing a note or Escape closes it again. */
async function openNotesList(page: Page) {
  const list = page.getByRole("region", { name: "Notes library" }).getByRole("navigation", {
    name: "Notes",
  });
  if (!(await list.isVisible())) {
    await revealNavigation(page);
    await page
      .getByRole("navigation", { name: "Workspace" })
      .getByRole("button", {
        name: "Notes",
        exact: true,
      })
      .click();
  }
  await expect(list).toBeVisible();
  return list;
}

/** While the library is open the note behind it is inert; the Notes toggle closes it again. */
async function closeNotesList(page: Page) {
  const library = page.getByRole("region", { name: "Notes library" });
  await revealNavigation(page);
  await page
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("button", { name: "Notes", exact: true })
    .click();
  // On touch layouts the drawer stays open after the toggle; Escape closes it.
  if (!isDesktop(page)) await page.keyboard.press("Escape");
  await expect(library).toHaveCount(0);
}

/** Search is a modal dialog; opening a result, Escape or the backdrop closes it again. */
async function openSearch(page: Page) {
  const search = page
    .getByRole("dialog", { name: "Search notes" })
    .getByRole("region", { name: "Search notes" });
  if (!(await search.isVisible())) {
    await revealNavigation(page);
    await page
      .locator(".atlas-navigation")
      .getByRole("button", {
        name: "Search",
        exact: true,
      })
      .click();
  }
  await expect(search).toBeVisible();
  return search;
}

/**
 * The modal search covers the note. Escape closes it; it is pressed on the dialog rather than in
 * the query field, where the browser's own Escape would clear the query.
 */
async function closeSearch(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Search notes" });
  await dialog.press("Escape");
  await expect(dialog).toBeHidden();
}

/** "New chat" in the navigation opens chat full screen; nothing is created before a message. */
async function openChat(page: Page) {
  const chat = page.getByRole("region", { name: "Chat workspace" });
  if (await chat.isVisible()) return chat;
  await revealNavigation(page);
  await page
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("button", { name: "New chat", exact: true })
    .click();
  await expect(chat).toHaveAttribute("data-chat-presentation", "fullscreen");
  return chat;
}

async function openNoteDetails(page: Page) {
  const details = page.getByRole("region", { name: "Note info" });
  if (!(await details.isVisible())) {
    await page.getByRole("button", { name: "Note actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Note info", exact: true }).click();
  }
  return details;
}

async function disableDeviceDrafts(page: Page) {
  await page.addInitScript(`
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith("atlas.notes-draft.")) {
        throw new DOMException("Storage unavailable", "QuotaExceededError");
      }
      originalSetItem.call(this, key, value);
    };
  `);
}

async function setDeviceOffline(page: Page, offline: boolean) {
  await page.evaluate(
    offline
      ? `sessionStorage.setItem("atlas-test-offline", "yes"); window.dispatchEvent(new Event("offline"));`
      : `sessionStorage.removeItem("atlas-test-offline"); window.dispatchEvent(new Event("online"));`,
  );
}

test.beforeEach(async ({ page }) => {
  await serveEmptyOrganizeWork(page);
  await page.route("**/api/conversations*", (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({ json: { user: browserUser } }),
  );
});

for (const width of [390, 1280]) {
  test(`the library shows authorship, source status and edit time at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const generated = {
      ...serverNote,
      id: secondId,
      title: "Plan",
      origin: { sourceNoteId: firstId, sourceRevision: 1, sources: [] },
    };
    await serveNotes(page, [
      [serverNote, '"v1"'],
      [generated],
      [
        {
          ...generated,
          id: crypto.randomUUID(),
          title: "Standalone",
          origin: { sourceNoteId: null, sourceRevision: null, sources: [] },
        },
      ],
      [
        {
          ...generated,
          id: crypto.randomUUID(),
          title: "Orphan",
          origin: { ...generated.origin, sourceNoteId: crypto.randomUUID() },
        },
      ],
    ]);
    await page.goto("/");
    const list = await openNotesList(page);
    const byTitle = (name: string) =>
      list.getByRole("listitem").filter({ has: page.getByRole("button", { name, exact: true }) });
    const row = byTitle("A");
    await expect(row.getByText("No source", { exact: true })).toBeVisible();
    await expect(byTitle("Plan")).toContainText("AI-generated");
    await expect(byTitle("Plan")).toContainText("Source linked");
    await expect(byTitle("Standalone")).toContainText("AI-generated");
    await expect(byTitle("Standalone")).toContainText("No source");
    await expect(byTitle("Orphan")).toContainText("Source unavailable");
    await expect(list).not.toContainText("Original text");
    await expect(row.getByRole("button", { name: "A", exact: true })).toBeVisible();
    await expect(row.getByText("User-authored", { exact: true })).toBeVisible();
    await expect(row.locator("time")).toBeVisible();
    await expect(row.locator("time")).toHaveAttribute("datetime", serverNote.updatedAt);
  });

  test(`incomplete notes stay local until both fields are present at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const writes: CreateNote[] = [];
    await page.route("**/api/notes", (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { notes: [] } });
      const data = createNoteSchema.parse(route.request().postDataJSON());
      writes.push(data);
      return route.fulfill({
        status: 201,
        json: { ...serverNote, ...data },
        headers: { ETag: '"v1"' },
      });
    });
    await page.goto("/");
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await source.fill("draft");
    await expect(page.getByText("Add a title before saving.")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+s");
    await page.reload();
    await expectEditorContent(source, "draft");
    await source.fill("");
    await title.fill("Review");
    await expect(page.getByText("Add content before saving.")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+s");
    await expect(title).toHaveValue("Review");
    expect(writes).toHaveLength(0);
    await source.fill("draft");
    await expect(page).toHaveURL(new RegExp(`/notes/${firstId}$`));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ title: "Review", content: paragraphDocument("draft") });
  });
}

test.describe("loading and selection", () => {
  test("the touch drawer keeps keyboard focus inside and Escape hands it back", async ({
    page,
  }) => {
    await serveNotes(page, [[serverNote, '"v1"']]);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");
    const opener = page.getByRole("button", { name: "Expand navigation", exact: true });
    await opener.focus();
    await page.keyboard.press("Enter");
    const insideDrawer = () =>
      page.evaluate("Boolean(document.activeElement?.closest('.atlas-navigation'))");
    for (let step = 0; step < 12; step++) {
      await page.keyboard.press("Tab");
      expect(await insideDrawer(), `Tab ${step + 1} stays in the drawer`).toBe(true);
    }
    for (let step = 0; step < 12; step++) {
      await page.keyboard.press("Shift+Tab");
      expect(await insideDrawer(), `Shift+Tab ${step + 1} stays in the drawer`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    await expect(page.locator(".atlas-navigation")).toHaveAttribute("data-collapsed", "true");
    // Escape in a popover inside the drawer closes only the popover.
    await opener.click();
    await page.getByRole("button", { name: /^Account, / }).click();
    await expect(page.getByRole("dialog", { name: "Account" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Account" })).toHaveCount(0);
    await expect(page.locator(".atlas-navigation")).toHaveAttribute("data-collapsed", "false");
  });

  test("the touch drawer lists notes in one column", async ({ page }) => {
    const other = { ...serverNote, id: secondId, title: "B" };
    await serveNotes(page, [[serverNote, '"v1"'], [other]]);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");
    const rows = (await openNotesList(page)).getByRole("button");
    await expect(rows).toHaveCount(2);
    const [first, second] = [await rows.nth(0).boundingBox(), await rows.nth(1).boundingBox()];
    expect(second!.x).toBeCloseTo(first!.x, 0);
    expect(second!.y).toBeGreaterThan(first!.y + first!.height - 1);
  });

  test("opening the notes list shows a note saved elsewhere since the page loaded", async ({
    page,
  }) => {
    const elsewhere = { ...serverNote, id: secondId, title: "Saved on another device" };
    const listed = [serverNote];
    await page.route("**/api/notes", (route) =>
      route.fulfill({ json: { notes: listed.map(toListRow) } }),
    );
    await page.route(`**/api/notes/${firstId}`, (route) =>
      route.fulfill({ json: serverNote, headers: { ETag: '"v1"' } }),
    );
    await page.goto("/");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("A");
    listed.push(elsewhere);
    const list = await openNotesList(page);
    await expect(list.getByRole("button", { name: /Saved on another device/ })).toBeVisible();
  });

  test("normal production has a neutral unavailable state and ignores fixture query switches", async ({
    page,
  }) => {
    await page.route("**/api/notes", (route) =>
      route.fulfill({
        status: 501,
        json: { error: { code: "NOT_IMPLEMENTED", message: "Storage unavailable" } },
      }),
    );
    await page.goto("/?notesExample=empty&example=briefing");
    await expect(page.getByRole("heading", { name: "Atlas notes", exact: true })).toBeVisible();
    await expect(page.getByRole("status")).toHaveText(
      "Your notes are not available yet. Please try again later.",
    );
    await expect(page.getByRole("alert")).toBeEmpty();
    await expect(page.getByRole("button", { name: /Retry/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New note", exact: true })).toBeDisabled();
    await expect(page.getByText(/Development preview with synthetic/)).toHaveCount(0);
  });

  test("normal production assets exclude synthetic note data", async () => {
    const assets = ".cache/production-build/assets";
    const scripts = (await readdir(assets)).filter((name) => name.endsWith(".js"));
    expect(scripts.length).toBeGreaterThan(0);
    const content = (
      await Promise.all(scripts.map((name) => readFile(`${assets}/${name}`, "utf8")))
    ).join("\n");
    for (const fixtureText of [
      "Prepare the **budget summary**",
      "Synthetic request failure.",
      "Deniz (synthetic)",
      "Fixed synthetic example data.",
    ])
      expect(content).not.toContain(fixtureText);
  });

  test("a forbidden read does not block the current draft or another allowed note", async ({
    page,
  }) => {
    const other = { ...serverNote, id: secondId, title: "Forbidden" };
    await serveNotes(page, [[serverNote, '"v1"'], [other]]);
    await page.route(`**/api/notes/${secondId}`, (route) =>
      route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN", message: "Denied" } } }),
    );
    await page.setViewportSize({ width: 375, height: 812 });
    await disableDeviceDrafts(page);
    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Original text");
    const notes = await openNotesList(page);
    const shortButton = notes.getByRole("button", { name: "A", exact: true });
    expect((await shortButton.boundingBox())?.width).toBeGreaterThanOrEqual(44);
    await openNotesList(page);
    await page.getByRole("button", { name: "Forbidden", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("This request was blocked.");
    await source.fill("Still editable");

    await expect(
      (await openNotesList(page)).getByRole("button", { name: "A", exact: true }),
    ).toBeEnabled();
    await revealNavigation(page);
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await page.getByRole("button", { name: "Discard changes", exact: true }).click();
    await (await openNotesList(page)).getByRole("button", { name: "A", exact: true }).click();
    await expectEditorContent(source, "Original text");
  });

  test("initial missing read removes the entry and gives recovery that exists", async ({
    page,
  }) => {
    await serveNotes(page, [[serverNote]]);
    await page.route(`**/api/notes/${firstId}`, (route) =>
      route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } }),
    );
    await page.goto("/");
    await expect(page.getByRole("alert")).toContainText(
      "Refresh the notes list or choose another note.",
    );
    await expect(page.getByRole("alert")).not.toContainText("keep your text as a new note");
    await expect(page.getByRole("navigation", { name: "Notes" }).getByRole("button")).toHaveCount(
      0,
    );
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("");
  });

  test("a missing different note preserves the current draft and offers only applicable recovery", async ({
    page,
  }) => {
    const missing = { ...serverNote, id: secondId, title: "Deleted elsewhere" };
    await serveNotes(page, [[serverNote, '"v1"'], [missing]]);
    await page.route(`**/api/notes/${secondId}`, (route) =>
      route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } }),
    );
    await disableDeviceDrafts(page);
    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Original text");
    await openNotesList(page);
    await page.getByRole("button", { name: "Deleted elsewhere", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Your current text is unchanged.");
    await expectEditorContent(source, "Original text");
    // Opening the notes list reads it again: the server no longer lists the missing note.
    await serveNotes(page, [[serverNote]]);
    await expect(
      (await openNotesList(page)).getByRole("button", { name: "Deleted elsewhere", exact: true }),
    ).toHaveCount(0);
    await closeNotesList(page);
    await expect(page.getByRole("button", { name: "Keep as new note", exact: true })).toHaveCount(
      0,
    );
    await source.fill("Edit the still-existing note");

    await page.getByRole("button", { name: "New note", exact: true }).click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expectEditorContent(source, "Edit the still-existing note");
  });

  test("a forbidden list describes loading access rather than a save failure", async ({ page }) => {
    await page.route("**/api/notes", (route) =>
      route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN", message: "Blocked" } } }),
    );
    await page.goto("/");
    await expect(page.getByRole("alert")).toHaveText(
      "The notes list request was blocked. Restore request access, then reload the page. Your current text is preserved.",
    );
    await expect(page.getByRole("alert")).not.toContainText("Saving");
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New note", exact: true })).toBeDisabled();
  });

  test("retrying a failed different-note read requires confirmation before replacing a dirty draft", async ({
    page,
  }) => {
    const other = { ...serverNote, id: secondId, title: "B", content: "Original B" };
    let otherReads = 0;
    await serveNotes(page, [
      [serverNote, '"a1"'],
      [other, '"b1"'],
    ]);
    await page.route(`**/api/notes/${secondId}`, (route) => {
      otherReads++;
      return otherReads === 1
        ? route.fulfill({
            status: 500,
            json: { error: { code: "INTERNAL_ERROR", message: "Read failed" } },
          })
        : route.fallback();
    });
    await disableDeviceDrafts(page);
    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Original text");
    await openNotesList(page);
    await page.getByRole("button", { name: "B", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Could not open note");
    await source.fill("Unsaved A must survive");
    await expect(page.getByRole("status")).toHaveText("Unsaved changes");
    await page.getByRole("button", { name: "Retry opening", exact: true }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    expect(otherReads).toBe(1);
    await page.getByRole("button", { name: "Keep editing", exact: true }).click();
    await expectEditorContent(source, "Unsaved A must survive");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("A");
    // A background autosave of A must not remove the unresolved retry for B.
    await page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" && response.url().endsWith(`/api/notes/${firstId}`),
    );
    await page.getByRole("button", { name: "Retry opening", exact: true }).click();
    await page.getByRole("button", { name: "Discard changes", exact: true }).click();
    await expectEditorContent(source, "Original B");
    expect(otherReads).toBe(2);
  });

  test("a legacy Markdown list opens in the rich editor and writes nothing until edited", async ({
    page,
  }) => {
    const note = {
      ...serverNote,
      content:
        "# Weekly plan\n\n- Draft the agenda\n- Book the room\n  - Ask facilities\n- Send invites\n\n- [ ] Pending task\n- [x] Completed task\n",
    };
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "GET" && request.url().includes("/api/notes")) {
        writes.push(`${request.method()} ${request.url()}`);
      }
    });
    await serveNotes(page, [[note, '"legacy"']]);
    await page.clock.install();
    await page.goto("/");
    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    await expect(editor.getByRole("heading", { level: 1 })).toHaveText("Weekly plan");
    await expect(editor.locator('[data-content-type="bulletListItem"]')).toHaveText([
      "Draft the agenda",
      "Book the room",
      "Ask facilities",
      "Send invites",
    ]);
    const tasks = editor.locator('[data-content-type="checkListItem"]');
    await expect(tasks).toHaveText(["Pending task", "Completed task"]);
    await expect(tasks.getByRole("checkbox")).toHaveCount(2);
    await expect(tasks.nth(0).getByRole("checkbox")).not.toBeChecked();
    await expect(tasks.nth(1).getByRole("checkbox")).toBeChecked();
    // Autosave fires 650 ms after a change; run well past it.
    await page.clock.runFor(5_000);
    await expect(page.getByRole("status")).toHaveText("Saved");
    expect(writes).toEqual([]);
  });

  test("unsupported legacy Markdown stays literal, loads nothing, and saves as blocks once edited", async ({
    page,
  }) => {
    const fragments = [
      "See <kbd>Ctrl</kbd> + <kbd>S</kbd>.<br>",
      '<div class="callout">Raw **HTML** block</div>',
      "<!-- private reminder -->",
      "<script>window.atlasInjected = true</script>",
      "A claim needs support.[^1]",
      "Read [the guide][guide] and the ",
      '[titled link](https://example.com/t "Tooltip")',
      "[Run this](javascript:alert(1)) or [](https://example.com/empty).",
      "![Diagram](https://untrusted.example.test/diagram.png)",
      "![Badge](https://untrusted.example.test/badge.svg)",
      "<b>indented code</b> *kept*",
      "[^1]: Footnote text.",
      '[guide]: https://example.com/guide "Guide title"',
    ];
    const content = [
      "## Sources",
      fragments[0],
      fragments[1],
      fragments[2],
      fragments[3],
      fragments[4],
      `${fragments[5]}${fragments[6]}.`,
      fragments[7],
      fragments[8],
      `[${fragments[9]}](https://example.com/badge)`,
      `    ${fragments[10]}`,
      fragments[11],
      fragments[12],
    ].join("\n\n");
    const note = { ...serverNote, content };
    const remote: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("untrusted.example.test")) remote.push(request.url());
    });
    const saves: unknown[] = [];
    await serveNotes(page, [[note, '"legacy"']]);
    await page.route(`**/api/notes/${firstId}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const payload = updateNoteSchema.parse(route.request().postDataJSON());
      saves.push(payload.content);
      await route.fulfill({ json: { ...note, ...payload }, headers: { ETag: '"edited"' } });
    });
    await page.goto("/");
    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    await expect(editor.getByRole("heading", { level: 2 })).toHaveText("Sources");
    // Each fragment reads as plain characters, in source order, in an ordinary block.
    const text = await editor.innerText();
    const positions = fragments.map((fragment) => text.indexOf(fragment));
    expect(positions.filter((position) => position < 0)).toEqual([]);
    expect(positions).toEqual(positions.toSorted((left, right) => left - right));
    await expect(
      editor.locator('[data-content-type="paragraph"]').filter({ hasText: fragments[1] }),
    ).toHaveCount(1);
    await expect(editor.locator(".note-code-block code")).toHaveText(fragments[10]);
    await expect(editor.getByRole("link", { name: fragments[9] })).toHaveAttribute(
      "href",
      "https://example.com/badge",
    );
    await expect(editor.locator("img, script, iframe, kbd, .callout")).toHaveCount(0);
    expect(await page.evaluate("window.atlasInjected")).toBeUndefined();
    expect(saves).toEqual([]);

    await clickBlockEnd(editor.locator('[data-content-type="heading"]'));
    await page.keyboard.type(" edited");
    await expect.poll(() => saves.length).toBe(1);
    const texts: string[] = [];
    JSON.stringify(blockNoteDocumentSchema.parse(saves[0]), (key, value: unknown) => {
      if (key === "text" && typeof value === "string") texts.push(value);
      return value;
    });
    expect(texts[0]).toBe("Sources edited");
    for (const fragment of fragments) expect(texts.join("")).toContain(fragment);
    expect(remote).toEqual([]);
  });
});

test.describe("saving and conflicts", () => {
  test("production editor opens and updates through actual HTTP requests with If-Match", async ({
    page,
  }) => {
    const id = "fa100001-1234-4000-8000-000000000001";
    const note = {
      id,
      title: "HTTP contract",
      content: "Individual HTTP source",
      createdAt: "2026-10-28T09:00:00.000Z",
      updatedAt: "2026-10-28T09:00:00.000Z",
    };
    let updates = 0;
    // Only the list read at load is behind the note: opening the notes list reads it again.
    let lists = 0;
    await page.route("**/api/notes", (route) =>
      route.fulfill({
        json: {
          notes: [
            lists++ === 0 ? { ...toListRow(note), title: "Old list title" } : toListRow(note),
          ],
        },
      }),
    );
    await page.route(`**/api/notes/${id}`, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ json: note, headers: { ETag: '"http-v1"' } });
        return;
      }
      expect(route.request().method()).toBe("PUT");
      expect(route.request().headers()["if-match"]).toBe(updates === 0 ? '"http-v1"' : '"http-v2"');
      const payload = updateNoteSchema.parse(route.request().postDataJSON());
      expect(payload).toMatchObject({
        title: "HTTP contract",
        content: paragraphDocument(updates === 0 ? "First HTTP edit" : "Second HTTP edit"),
      });
      updates++;
      await route.fulfill({
        json: { ...note, ...payload },
        headers: { ETag: updates === 1 ? '"http-v2"' : '"http-v3"' },
      });
    });
    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Individual HTTP source");
    await expect(
      (await openNotesList(page)).getByRole("button", { name: "HTTP contract", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Old list title", exact: true })).toHaveCount(0);
    await closeNotesList(page);
    for (const content of ["First HTTP edit", "Second HTTP edit"]) {
      await source.fill(content);
      await expect(page.getByRole("status")).toHaveText("Saved");
    }
    expect(updates).toBe(2);
  });

  test("keeps the address bar and reload on the selected note", async ({ page }) => {
    const second = { ...serverNote, id: secondId, title: "B" };
    await serveNotes(page, [
      [serverNote, `"${firstId}:1"`],
      [second, `"${secondId}:1"`],
    ]);
    await page.goto(`/notes/${firstId}`);
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    await expect(title).toHaveValue("A");
    await openNotesList(page);
    await page.getByRole("button", { name: "B", exact: true }).click();
    await expect(title).toHaveValue("B");
    await expect(page).toHaveURL(new RegExp(`/notes/${secondId}$`));
    await page.reload();
    await expect(title).toHaveValue("B");
  });

  test("keeps the unavailable state and URL when opening a deleted note link directly", async ({
    page,
  }) => {
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    await page.route(`**/api/notes/${secondId}`, (route) =>
      route.fulfill({
        status: 404,
        json: { error: { code: "NOT_FOUND", message: "Note not found." } },
      }),
    );
    await page.goto(`/notes/${secondId}`);
    const unavailableBanner = page.getByRole("region", { name: "Unavailable source" });
    await expect(unavailableBanner).toBeVisible();
    await expect(unavailableBanner).toContainText("This source note is unavailable.");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/notes/${secondId}$`));

    await openNotesList(page);
    await page.getByRole("button", { name: "A", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("A");
    await expect(page).toHaveURL(new RegExp(`/notes/${firstId}$`));
    await expect(unavailableBanner).toHaveCount(0);
  });

  test("copies a working note link", async ({ page }) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    await page.goto(`/notes/${firstId}`);
    const expected = new URL(`/notes/${firstId}`, page.url()).href;
    await page.getByRole("button", { name: "Note actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Copy note link", exact: true }).click();
    await expect(page.getByText("Note link copied.", { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate<string>("navigator.clipboard.readText()")).toBe(expected);
    await page.goto(expected);
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("A");
  });

  test("adopting a conflict version synchronizes its changed title in the sidebar", async ({
    page,
  }) => {
    let reads = 0;
    await serveNotes(page, [[serverNote]]);
    await page.route(`**/api/notes/${firstId}`, (route) => {
      if (route.request().method() === "PUT")
        return route.fulfill({
          status: 412,
          json: { error: { code: "PRECONDITION_FAILED", message: "Changed" } },
        });
      reads++;
      if (reads === 2)
        return route.fulfill({
          status: 500,
          json: { error: { code: "INTERNAL_ERROR", message: "Comparison failed" } },
        });
      return route.fulfill({
        json: { ...serverNote, title: reads === 1 ? "A" : "Authoritative renamed note" },
        headers: { ETag: reads === 1 ? '"v1"' : '"v2"' },
      });
    });
    await page.goto("/");
    await page.getByRole("textbox", { name: "Note content", exact: true }).fill("Local edit");
    await page.keyboard.press("ControlOrMeta+s");
    await page.getByRole("button", { name: "Compare latest" }).click();
    await page.getByRole("button", { name: "Retry opening", exact: true }).click();
    await expectEditorContent(
      page.getByRole("textbox", { name: "Note content", exact: true }),
      "Local edit",
    );
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Latest saved version" })).toBeInViewport();
    await expect(page.getByText("Authoritative renamed note", { exact: true })).toBeInViewport();
    const useLatest = page.getByRole("button", { name: "Use latest version" });
    await expect(useLatest).toBeInViewport({ ratio: 1 });
    await useLatest.click();
    await page.getByRole("button", { name: "Discard changes", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Authoritative renamed note",
    );
    // Opening the notes list reads it again: the server lists the renamed note.
    await serveNotes(page, [[{ ...serverNote, title: "Authoritative renamed note" }]]);
    await expect(
      (await openNotesList(page)).getByRole("button", {
        name: "Authoritative renamed note",
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "A", exact: true })).toHaveCount(0);
  });

  test("an autosave failure stays visible near the end of a long note", async ({ page }) => {
    const paragraphs = Array.from({ length: 44 }, (_, i) => `Paragraph ${i + 1}`);
    await serveNotes(page, [[{ ...serverNote, content: paragraphs.join("\n\n") }, '"v1"']]);
    await page.route(`**/api/notes/${firstId}`, (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({
            status: 503,
            json: { error: { code: "UNAVAILABLE", message: "Try again" } },
          })
        : route.fallback(),
    );
    await page.goto("/");
    const scroll = page.locator(".workspace-content");
    await page.getByText("Paragraph 44", { exact: true }).click();
    await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(200);
    await page.keyboard.press("End");
    await page.keyboard.type(" edited");
    await expect(page.getByRole("alert").filter({ hasText: "Save failed" })).toBeInViewport();
    await expect(page.getByRole("button", { name: "Retry save", exact: true })).toBeInViewport();
  });

  test("unsupported text stays recoverable on mobile while normal Unicode can be saved", async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 375, height: 812 });
    let creates = 0;
    await page.route("**/api/notes", (route) => {
      if (route.request().method() !== "POST") return route.fulfill({ json: { notes: [] } });
      creates++;
      return route.fulfill({
        status: 201,
        json: { ...serverNote, ...createNoteSchema.parse(route.request().postDataJSON()) },
        headers: { ETag: '"unicode-created"' },
      });
    });
    await page.goto("/");
    await revealNavigation(page);
    await page.getByRole("button", { name: "New note", exact: true }).click();
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await setDeviceOffline(page, true);
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Draft");
    await source.fill("Previous device draft");
    await expect(page.getByText("Offline · Draft on this device", { exact: true })).toBeVisible();
    const unsupported = "Keep this\u0000draft";
    await source.fill(unsupported);
    await expectEditorContent(source, unsupported);
    const validationWarning = page.getByRole("alert").filter({ hasText: "unsupported characters" });
    await expect(validationWarning).toContainText("The current text is only in this tab.");
    await expect(page.getByText("Offline · Keep this tab open", { exact: true })).toBeVisible();
    await revealNavigation(page);
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await page.getByRole("button", { name: "Keep editing", exact: true }).click();
    await expectEditorContent(source, unsupported);
    const warning = page.waitForEvent("dialog");
    const reload = page.evaluate("window.location.reload()");
    const dialog = await warning;
    expect(dialog.type()).toBe("beforeunload");
    await dialog.dismiss();
    await reload;
    await expectEditorContent(source, unsupported);
    await page.screenshot({
      path: testInfo.outputPath("unsupported-text-mobile.png"),
      fullPage: true,
    });
    await page.keyboard.press("ControlOrMeta+s");
    expect(creates).toBe(0);
    const valid = "İstanbul, café, 中文 👩🏽‍💻";
    await source.fill(valid);
    await expect(validationWarning).toHaveCount(0);
    await expect(page.getByRole("alert")).toBeEmpty();
    await setDeviceOffline(page, false);
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expectEditorContent(source, valid);
    expect(creates).toBe(1);
  });

  test("opening and undo preserve the original Markdown until an actual edit is saved", async ({
    page,
  }, testInfo) => {
    let note: Note = { ...serverNote, content: "Original text\n\n" };
    let writes = 0;
    await page.route("**/api/notes", (route) =>
      route.fulfill({ json: { notes: [toListRow(note)] } }),
    );
    await page.route(`**/api/notes/${firstId}`, (route) => {
      if (route.request().method() === "PUT") {
        note = { ...note, ...updateNoteSchema.parse(route.request().postDataJSON()) };
        writes++;
      }
      return route.fulfill({ json: note, headers: { ETag: `"v${writes}"` } });
    });
    await page.goto("/");
    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(editor, "Original text");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+z");
    await expectEditorContent(editor, "Original text");
    await page.keyboard.press("End");
    await page.keyboard.type(" edited");
    await page.keyboard.press("ControlOrMeta+z");
    await expectEditorContent(editor, "Original text");
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Renamed only");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("status")).toHaveText("Saved");
    expect(note.content).toBe("Original text\n\n");
    await editor.fill("Edited in blocks");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("status")).toHaveText("Saved");
    expect(note.content).toEqual(paragraphDocument("Edited in blocks"));
    await page.reload();
    await expectEditorContent(editor, "Edited in blocks");
    for (const width of [1440, 375, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(editor).toBeVisible();
      expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
        true,
      );
      await expect(page.getByRole("heading", { name: "Preview", exact: true })).toHaveCount(0);
      await page.screenshot({
        path: testInfo.outputPath(`block-editor-${width}.png`),
        fullPage: true,
      });
    }
  });
});

test.describe("autosave and device recovery", () => {
  for (const rejectsWrite of [false, true]) {
    test(`honors the requested note switch when pre-navigation saving ${rejectsWrite ? "fails" : "succeeds"}`, async ({
      page,
    }) => {
      const other = { ...serverNote, id: secondId, title: "Other note", content: "Other text" };
      await serveNotes(page, [[serverNote], [other, '"other-v1"']]);
      let writes = 0;
      let note: Note = serverNote;
      await page.route(`**/api/notes/${firstId}`, (route) => {
        if (route.request().method() === "PUT") {
          writes++;
          expect(route.request().headers()["if-match"]).toBe('"v1"');
          if (rejectsWrite) {
            return route.fulfill({
              status: 503,
              json: { error: { code: "UNAVAILABLE", message: "Cannot write now" } },
            });
          }
          note = { ...note, ...updateNoteSchema.parse(route.request().postDataJSON()) };
        }
        return route.fulfill({ json: note, headers: { ETag: `"v${writes + 1}"` } });
      });
      await page.goto("/");
      const editor = page.getByRole("textbox", { name: "Note content", exact: true });
      await expectEditorContent(editor, "Original text");
      const time = new Date();
      await page.clock.install({ time });
      await page.clock.pauseAt(new Date(time.getTime() + 1_000));
      await page.getByRole("textbox", { name: "Title", exact: true }).fill("Edit before switching");
      // The library covers the note, so it opens only after the edit.
      const notes = await openNotesList(page);
      expect(writes).toBe(0);
      await notes.getByRole("button", { name: "Other note", exact: true }).click();
      await expect.poll(() => writes).toBe(1);
      await page.clock.resume();
      await expectEditorContent(editor, "Other text");
      expect(writes).toBe(1);
      if (rejectsWrite) {
        await (await openNotesList(page)).getByRole("button", { name: "A", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
          "Edit before switching",
        );
      } else expect(note.title).toBe("Edit before switching");
    });
  }

  test("shows unavailable storage after a 501 autosave and keeps the editor text", async ({
    page,
  }) => {
    await serveNotes(page, [[serverNote, '"v1"']]);
    let writes = 0;
    await page.route(`**/api/notes/${firstId}`, (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      writes++;
      return route.fulfill({
        status: 501,
        json: { error: { code: "NOT_IMPLEMENTED", message: "Storage unavailable" } },
      });
    });
    await page.goto("/");
    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(editor, "Original text");
    await editor.fill("Keep this edit");
    const status = page.getByRole("status").filter({ hasText: "Your notes are not available yet" });
    await expect(status).toBeVisible();
    expect((await status.boundingBox())?.width).toBeGreaterThan(1);
    await expectEditorContent(editor, "Keep this edit");
    expect(writes).toBe(1);
  });

  test("keeps an offline edit through switching and reload, then autosaves it with its ETag", async ({
    page,
  }) => {
    await page.addInitScript(`
      Object.defineProperty(navigator, "onLine", {
        get: () => sessionStorage.getItem("atlas-test-offline") !== "yes",
      });
    `);
    let first: Note = serverNote;
    let version = 1;
    const second = { ...serverNote, id: secondId, title: "Other note", content: "Other text" };
    await serveNotes(page, [[first], [second, '"other-v1"']]);
    let listUnavailable = false;
    await page.route("**/api/notes", (route) =>
      listUnavailable ? route.abort("internetdisconnected") : route.fallback(),
    );
    await page.route(`**/api/notes/${firstId}`, (route) => {
      if (route.request().method() === "PUT") {
        expect(route.request().headers()["if-match"]).toBe('"v1"');
        first = { ...first, ...updateNoteSchema.parse(route.request().postDataJSON()) };
        version++;
      }
      return route.fulfill({ json: first, headers: { ETag: `"v${version}"` } });
    });
    await page.goto("/");
    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    await expectEditorContent(editor, "Original text");
    await setDeviceOffline(page, true);
    await title.fill("Draft on device");
    await (
      await openNotesList(page)
    )
      .getByRole("button", { name: "Other note", exact: true })
      .click();
    await expectEditorContent(editor, "Other text");
    await (await openNotesList(page)).getByRole("button", { name: "A", exact: true }).click();
    await expect(title).toHaveValue("Draft on device");
    listUnavailable = true;
    await page.reload();
    await expect(title).toHaveValue("Draft on device");
    await expectEditorContent(editor, "Original text");
    await title.fill("Newer offline edit");
    await page.reload();
    await expect(title).toHaveValue("Newer offline edit");
    expect(version).toBe(1);
    listUnavailable = false;
    await setDeviceOffline(page, false);
    await expect.poll(() => version).toBe(2);
    await expect.poll(() => first.title).toBe("Newer offline edit");
    await page.reload();
    await expect(title).toHaveValue("Newer offline edit");
    await expect(page.getByRole("alert")).toBeEmpty();
  });

  for (const revision of ["matching", "changed", "missing"]) {
    test(`preserves edits held only in the editor after bootstrap retry (${revision} server revision)`, async ({
      page,
    }) => {
      await page.addInitScript(`
        Object.defineProperty(navigator, "onLine", {
          get: () => sessionStorage.getItem("atlas-test-offline") !== "yes",
        });
        const originalSetItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key.startsWith("atlas.notes-draft.") &&
            sessionStorage.getItem("atlas-test-block-draft-writes") === "yes") {
            throw new DOMException("Storage unavailable", "QuotaExceededError");
          }
          originalSetItem.call(this, key, value);
        };
      `);
      let listUnavailable = false;
      let recoveredService = false;
      let note: Note = serverNote;
      const writes: string[] = [];
      await page.route("**/api/notes", (route) =>
        listUnavailable
          ? route.fulfill({
              status: 503,
              json: { error: { code: "UNAVAILABLE", message: "Try later" } },
            })
          : route.fulfill({
              json: { notes: recoveredService && revision === "missing" ? [] : [toListRow(note)] },
            }),
      );
      await page.route(`**/api/notes/${firstId}`, (route) => {
        if (route.request().method() === "PUT") {
          writes.push(route.request().headers()["if-match"]);
          note = { ...note, ...updateNoteSchema.parse(route.request().postDataJSON()) };
        } else if (recoveredService && revision === "missing") {
          return route.fulfill({
            status: 404,
            json: { error: { code: "NOT_FOUND", message: "Removed" } },
          });
        }
        return route.fulfill({
          json: note,
          headers: { ETag: revision === "changed" && recoveredService ? '"v2"' : '"v1"' },
        });
      });
      await page.goto("/");
      const editor = page.getByRole("textbox", { name: "Note content", exact: true });
      await expectEditorContent(editor, "Original text");
      await setDeviceOffline(page, true);
      await editor.fill("Copy on the device");
      listUnavailable = true;
      await page.reload();
      await expectEditorContent(editor, "Copy on the device");
      await page.evaluate('sessionStorage.setItem("atlas-test-block-draft-writes", "yes")');
      await editor.fill("Latest text held only in the editor");
      await expect(page.getByText("Offline · Keep this tab open", { exact: true })).toBeVisible();

      listUnavailable = false;
      recoveredService = true;
      if (revision === "changed") {
        note = { ...note, content: "A newer server copy" };
        await setDeviceOffline(page, false);
        await expect(page.getByRole("alert")).toContainText("changed on the server");
        await page.getByRole("button", { name: "Compare latest", exact: true }).click();
        await expect(page.getByText("A newer server copy", { exact: true })).toBeVisible();
        await page.keyboard.press("ControlOrMeta+s");
        expect(writes).toHaveLength(0);
      } else {
        await page.getByRole("button", { name: "Retry loading", exact: true }).click();
        await expect(page.getByRole("button", { name: "Retry loading", exact: true })).toHaveCount(
          0,
        );
        await setDeviceOffline(page, false);
        if (revision === "missing") {
          await expect(page.getByRole("alert")).toContainText("no longer available");
          await expect(
            page.getByRole("button", { name: "Keep as new note", exact: true }),
          ).toBeVisible();
          expect(writes).toHaveLength(0);
        } else {
          await expect.poll(() => writes).toEqual(['"v1"']);
          expect(note.content).toEqual(paragraphDocument("Latest text held only in the editor"));
        }
      }
      await expectEditorContent(editor, "Latest text held only in the editor");
    });
  }

  test("uses one capture key when a second tab recovers and edits the same offline capture", async ({
    page,
    context,
  }) => {
    await context.addInitScript(`
      Object.defineProperty(navigator, "onLine", {
        get: () => sessionStorage.getItem("atlas-test-capture-online") === "yes",
      });
    `);
    const keys: string[] = [];
    let created: { note: Note; input: CreateNote; key: string } | undefined;
    await context.route("**/api/auth/session", (route) =>
      route.fulfill({ json: { user: browserUser } }),
    );
    await context.route("**/api/notes", (route) => {
      if (route.request().method() === "GET")
        return route.fulfill({ json: { notes: created ? [toListRow(created.note)] : [] } });
      const key = route.request().headers()["idempotency-key"];
      const input = createNoteSchema.parse(route.request().postDataJSON());
      keys.push(key);
      if (!created) created = { note: { ...serverNote, ...input }, input, key };
      if (created.key !== key)
        return route.fulfill({
          status: 201,
          json: { ...serverNote, ...input, id: secondId },
          headers: { ETag: '"duplicate"' },
        });
      if (JSON.stringify(created.input) !== JSON.stringify(input))
        return route.fulfill({
          status: 409,
          json: { error: { code: "CONFLICT", message: "Different payload" } },
        });
      return route.fulfill({ status: 201, json: created.note, headers: { ETag: '"created"' } });
    });
    await page.goto("/");
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    await title.fill("One offline capture");
    await page.getByRole("textbox", { name: "Note content", exact: true }).fill("Offline text");
    await expect(page.getByText("Offline · Draft on this device", { exact: true })).toBeVisible();

    const other = await context.newPage();
    await serveEmptyOrganizeWork(other);
    await other.route("**/api/conversations*", (route) =>
      route.fulfill({ json: { conversations: [], nextCursor: null } }),
    );
    await other.goto("/");
    const otherTitle = other.getByRole("textbox", { name: "Title", exact: true });
    await expect(otherTitle).toHaveValue("One offline capture");
    await otherTitle.fill("Edits in a second tab");
    const goOnline = (tab: Page) =>
      tab.evaluate(
        `sessionStorage.setItem("atlas-test-capture-online", "yes"); window.dispatchEvent(new Event("online"));`,
      );
    await goOnline(page);
    await expect(page).toHaveURL(new RegExp(`/notes/${firstId}$`));
    await goOnline(other);
    await expect(other.getByRole("alert")).toContainText("Could not reconcile this creation");
    await expect(otherTitle).toHaveValue("Edits in a second tab");
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(created?.note.title).toBe("One offline capture");
  });

  test("refreshes a retired working copy at unload while the current tab is still dirty", async ({
    page,
  }) => {
    await page.addInitScript(`
      Object.defineProperty(navigator, "onLine", { get: () => false });
    `);
    await serveNotes(page, []);
    await page.goto("/");
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    await title.fill("Restore this live draft before unload");
    await expect(page.getByText("Offline · Draft on this device", { exact: true })).toBeVisible();
    await page.evaluate(`
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("atlas.notes-draft.")) localStorage.removeItem(key);
      }
    `);
    await page.reload();
    await expect(title).toHaveValue("Restore this live draft before unload");
  });

  test("adopts the newer ETag when bootstrap recovers identical editor text", async ({ page }) => {
    await page.addInitScript(`
      Object.defineProperty(navigator, "onLine", {
        get: () => sessionStorage.getItem("atlas-test-offline") !== "yes",
      });
    `);
    let listUnavailable = false;
    let note: Note = serverNote;
    let etag = '"v1"';
    const writes: string[] = [];
    await page.route("**/api/notes", (route) =>
      listUnavailable
        ? route.fulfill({
            status: 503,
            json: { error: { code: "UNAVAILABLE", message: "Try later" } },
          })
        : route.fulfill({ json: { notes: [toListRow(note)] } }),
    );
    await page.route(`**/api/notes/${firstId}`, (route) => {
      if (route.request().method() === "PUT") {
        writes.push(route.request().headers()["if-match"]);
        note = { ...note, ...updateNoteSchema.parse(route.request().postDataJSON()) };
      }
      return route.fulfill({ json: note, headers: { ETag: etag } });
    });
    await page.goto("/");
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    await expect(title).toHaveValue("A");
    await setDeviceOffline(page, true);
    await title.fill("Same text in both copies");
    listUnavailable = true;
    await page.reload();
    await expect(title).toHaveValue("Same text in both copies");
    note = { ...note, title: "Same text in both copies" };
    etag = '"v2"';
    listUnavailable = false;
    await setDeviceOffline(page, false);
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expect(page.getByRole("alert")).toBeEmpty();
    expect(writes).toHaveLength(0);
    await title.fill("Edit after reconciliation");
    await expect.poll(() => writes).toEqual(['"v2"']);
    expect(note.title).toBe("Edit after reconciliation");
  });

  test("starts a fresh note offline and recovers each stashed draft once", async ({ page }) => {
    await page.addInitScript(`
      Object.defineProperty(navigator, "onLine", {
        get: () => sessionStorage.getItem("atlas-test-offline") !== "yes",
      });
    `);
    const saved: Note[] = [];
    let listUnavailable = false;
    await page.route("**/api/notes", (route) => {
      if (route.request().method() !== "POST") {
        return listUnavailable
          ? route.fulfill({
              status: 503,
              json: { error: { code: "UNAVAILABLE", message: "Try later" } },
            })
          : route.fulfill({ json: { notes: saved.map(toListRow) } });
      }
      const input = createNoteSchema.parse(route.request().postDataJSON());
      const note = { ...serverNote, ...input, id: saved.length ? secondId : firstId };
      saved.push(note);
      return route.fulfill({ status: 201, json: note, headers: { ETag: '"created"' } });
    });
    await page.route("**/api/notes/*", (route) =>
      route.fulfill({
        json: saved.find(({ id }) => route.request().url().endsWith(id)),
        headers: { ETag: '"created"' },
      }),
    );
    await page.goto("/");
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    const capture = page.getByRole("button", { name: "New note", exact: true });
    await expect(title).toHaveValue("");
    await setDeviceOffline(page, true);
    await title.fill("First offline draft");
    await page.getByRole("textbox", { name: "Note content", exact: true }).fill("Offline text");
    await capture.click();
    await expect(title).toHaveValue("");
    await title.fill("Second offline draft");
    await page.getByRole("textbox", { name: "Note content", exact: true }).fill("Offline text");
    listUnavailable = true;
    await page.reload();
    await expect(title).toHaveValue("Second offline draft");
    await title.fill("Updated second offline draft");
    await page.reload();
    await expect(title).toHaveValue("Updated second offline draft");

    expect(saved).toHaveLength(0);
    listUnavailable = false;
    await setDeviceOffline(page, false);
    await expect(page).toHaveURL(new RegExp(`/notes/${firstId}$`));
    const notes = await openNotesList(page);
    const recover = notes.getByRole("button", { name: "Recover device draft", exact: true });
    await recover.click();
    await expect(title).toHaveValue("First offline draft");
    await expect(page).toHaveURL(new RegExp(`/notes/${secondId}$`));
    await openNotesList(page);
    await expect(recover).toHaveCount(0);
    expect(saved.map((note) => note.title)).toEqual([
      "Updated second offline draft",
      "First offline draft",
    ]);
  });

  test("does not overwrite a newer version when recovering an unsynced device draft", async ({
    page,
  }) => {
    await page.addInitScript(`
      Object.defineProperty(navigator, "onLine", {
        get: () => sessionStorage.getItem("atlas-test-offline") !== "yes",
      });
    `);
    let revision = 1;
    let updates = 0;
    await serveNotes(page, [[serverNote]]);
    await page.route(`**/api/notes/${firstId}`, (route) => {
      if (route.request().method() === "PUT") {
        updates++;
        return route.fulfill({
          status: 412,
          json: { error: { code: "PRECONDITION_FAILED", message: "Stale ETag" } },
        });
      }
      return route.fulfill({
        json: revision === 1 ? serverNote : { ...serverNote, content: "Server edit" },
        headers: { ETag: `"v${revision}"` },
      });
    });
    await page.goto("/");
    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(editor, "Original text");
    await setDeviceOffline(page, true);
    await editor.fill("Unsynced edit");
    revision++;
    await page.reload();
    await expectEditorContent(editor, "Unsynced edit");
    await expect(page.getByRole("alert")).toContainText("changed on the server");
    await setDeviceOffline(page, false);
    await page.keyboard.press("ControlOrMeta+s");
    await page.getByRole("button", { name: "Compare latest", exact: true }).click();
    await expect(page.getByText("Server edit", { exact: true })).toBeVisible();
    await expectEditorContent(editor, "Unsynced edit");
    expect(updates).toBe(0);
  });

  for (const changed of [false, true]) {
    test(`checks an unlisted device draft against the existing note (${changed ? "newer" : "matching"} ETag)`, async ({
      page,
    }) => {
      await page.addInitScript(`
        Object.defineProperty(navigator, "onLine", {
          get: () => sessionStorage.getItem("atlas-test-offline") !== "yes",
        });
      `);
      const other = { ...serverNote, id: secondId, title: "Other note", content: "Other text" };
      let staleList = false;
      let listFailures = 0;
      let listMissing = false;
      let holdList = false;
      let releaseList!: () => void;
      const delayedList = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      let note: Note = serverNote;
      let etag = '"v1"';
      let reads = 0;
      const writes: string[] = [];
      await page.route("**/api/notes", async (route) => {
        if (listMissing) {
          listFailures++;
          return route.fulfill({
            status: 404,
            json: { error: { code: "NOT_FOUND", message: "List temporarily missing" } },
          });
        }
        if (holdList) await delayedList;
        return route.fulfill({
          json: { notes: (staleList ? [other] : [note, other]).map(toListRow) },
        });
      });
      await page.route(`**/api/notes/${firstId}`, (route) => {
        if (route.request().method() === "PUT") {
          writes.push(route.request().headers()["if-match"]);
          note = { ...note, ...updateNoteSchema.parse(route.request().postDataJSON()) };
        } else reads++;
        return route.fulfill({ json: note, headers: { ETag: etag } });
      });
      await page.route(`**/api/notes/${secondId}`, (route) =>
        route.fulfill({ json: other, headers: { ETag: '"other-v1"' } }),
      );
      await page.goto("/");
      const editor = page.getByRole("textbox", { name: "Note content", exact: true });
      await expectEditorContent(editor, "Original text");
      await setDeviceOffline(page, true);
      await editor.fill("Unlisted local edit");

      let notes = await openNotesList(page);
      await notes.getByRole("button", { name: "Other note", exact: true }).click();
      await expectEditorContent(editor, "Other text");
      staleList = true;
      await page.reload();
      await expectEditorContent(editor, "Other text");
      notes = await openNotesList(page);
      await expect(notes.getByRole("button", { name: "A", exact: true })).toHaveCount(0);
      await notes.getByRole("button", { name: "Recover device draft", exact: true }).click();
      await expectEditorContent(editor, "Unlisted local edit");
      await expect(page.getByRole("button", { name: "Keep as new note", exact: true })).toHaveCount(
        0,
      );
      expect(reads).toBe(1);
      expect(writes).toHaveLength(0);

      if (changed) {
        etag = '"v2"';
        note = { ...note, content: "A newer server edit" };
      }
      listMissing = !changed;
      await setDeviceOffline(page, false);
      if (!changed) {
        await expect.poll(() => listFailures).toBe(1);
        await expectEditorContent(editor, "Unlisted local edit");
        await expect(
          page.getByRole("button", { name: "Keep as new note", exact: true }),
        ).toHaveCount(0);
        listMissing = false;
        holdList = true;
        await page.getByRole("button", { name: "Retry loading", exact: true }).click();
        notes = await openNotesList(page);
        await expect(notes.getByRole("button", { name: "Other note", exact: true })).toBeDisabled();
        await closeNotesList(page);
        await editor.fill("Newer text while checking the list");
        releaseList();
      }
      await expect.poll(() => reads).toBe(2);
      if (changed) {
        await expect(page.getByRole("alert")).toContainText("changed on the server");
        await page.getByRole("button", { name: "Compare latest", exact: true }).click();
        await expect(page.getByText("A newer server edit", { exact: true })).toBeVisible();
        expect(writes).toHaveLength(0);
      } else {
        await expect.poll(() => writes).toEqual(['"v1"']);
        expect(note.content).toEqual(paragraphDocument("Newer text while checking the list"));
      }
      await expectEditorContent(
        editor,
        changed ? "Unlisted local edit" : "Newer text while checking the list",
      );
    });
  }

  for (const entry of [
    "direct reload",
    "stale list entry",
    "refreshed notes list",
    "device quota failure",
  ]) {
    test(`recovers a deleted server note's device draft via ${entry}`, async ({ page }) => {
      await page.addInitScript(`
      Object.defineProperty(navigator, "onLine", {
        get: () => sessionStorage.getItem("atlas-test-offline") !== "yes",
      });
        const originalSetItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key.startsWith("atlas.notes-draft.") &&
            sessionStorage.getItem("atlas-test-block-draft-writes") === "yes") {
            throw new DOMException("Storage unavailable", "QuotaExceededError");
          }
          originalSetItem.call(this, key, value);
        };
    `);
      const other = { ...serverNote, id: secondId, title: "Other note", content: "Other text" };
      const recoveredId = "fa100001-1234-4000-8000-000000000003";
      let removed = false;
      let recovered: CreateNote | undefined;
      await page.route("**/api/notes", (route) => {
        if (route.request().method() === "POST") {
          recovered = createNoteSchema.parse(route.request().postDataJSON());
          return route.fulfill({
            status: 201,
            json: { ...serverNote, ...recovered, id: recoveredId },
            headers: { ETag: '"recovered-v1"' },
          });
        }
        return route.fulfill({
          json: { notes: (removed ? [other] : [serverNote, other]).map(toListRow) },
        });
      });
      await page.route(`**/api/notes/${firstId}`, (route) =>
        removed
          ? route.fulfill({
              status: 404,
              json: { error: { code: "NOT_FOUND", message: "Removed" } },
            })
          : route.fulfill({ json: serverNote, headers: { ETag: '"v1"' } }),
      );
      await page.route(`**/api/notes/${secondId}`, (route) =>
        route.fulfill({ json: other, headers: { ETag: '"other-v1"' } }),
      );
      await page.goto("/");
      const editor = page.getByRole("textbox", { name: "Note content", exact: true });
      await expectEditorContent(editor, "Original text");
      await setDeviceOffline(page, true);
      await editor.fill("Keep my local copy");
      if (entry === "stale list entry" || entry === "refreshed notes list") {
        const notes = await openNotesList(page);
        await notes.getByRole("button", { name: "Other note", exact: true }).click();
        await expectEditorContent(editor, "Other text");
        await editor.fill("Other note's local edit");
        if (entry === "stale list entry") {
          // The list is read when it opens: the note goes missing while it is on screen.
          const listed = page.waitForResponse(
            (response) => new URL(response.url()).pathname === "/api/notes",
          );
          const stale = await openNotesList(page);
          await listed;
          removed = true;
          await stale.getByRole("button", { name: "A", exact: true }).click();
        } else {
          removed = true;
          await page.reload();
          await expectEditorContent(editor, "Other note's local edit");
          const refreshed = await openNotesList(page);
          await expect(refreshed.getByRole("button", { name: "A", exact: true })).toHaveCount(0);
          await refreshed
            .getByRole("button", { name: "Recover device draft", exact: true })
            .click();
          await expectEditorContent(editor, "Keep my local copy");
          await setDeviceOffline(page, false);
        }
      } else {
        removed = true;
        await page.reload();
      }
      await expectEditorContent(editor, "Keep my local copy");
      await expect(page.getByRole("alert")).toContainText("no longer available");
      expect(recovered).toBeUndefined();
      if (entry === "device quota failure")
        await page.evaluate('sessionStorage.setItem("atlas-test-block-draft-writes", "yes")');
      await page.getByRole("button", { name: "Keep as new note", exact: true }).click();
      if (entry === "device quota failure")
        await expect(page.getByText("Offline · Keep this tab open", { exact: true })).toBeVisible();
      await setDeviceOffline(page, false);
      await expect(page).toHaveURL(new RegExp(`/notes/${recoveredId}$`));
      expect(recovered?.content).toEqual(paragraphDocument("Keep my local copy"));
      if (entry === "device quota failure") {
        await page.goto(`/notes/${firstId}`);
        await expect(page.getByRole("region", { name: "Unavailable source" })).toBeVisible();
        await expect(editor).toHaveCount(0);
      }
      if (entry === "stale list entry" || entry === "refreshed notes list") {
        await setDeviceOffline(page, true);
        const notes = await openNotesList(page);
        await notes.getByRole("button", { name: "Other note", exact: true }).click();
        await expectEditorContent(editor, "Other note's local edit");
      }
    });
  }
});

test.describe("create and delete", () => {
  test("a lost create response offers list reconciliation without automatically creating again", async ({
    page,
  }) => {
    let creates = 0;
    await page.route("**/api/notes", (route) => {
      if (route.request().method() === "POST") {
        creates++;
        return route.abort("failed");
      }
      return route.fulfill({ json: { notes: creates ? [toListRow(serverNote)] : [] } });
    });
    await page.goto("/");
    await revealNavigation(page);
    await page.getByRole("button", { name: "New note", exact: true }).click();
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    await title.fill("A");
    await page.getByRole("textbox", { name: "Note content", exact: true }).fill("Original text");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("alert")).toContainText("note may already exist");
    await page.getByRole("button", { name: "Refresh notes", exact: true }).click();
    await expect(
      (await openNotesList(page)).getByRole("button", { name: "A", exact: true }),
    ).toBeVisible();
    await expect(title).toHaveValue("A");
    await page.route(`**/api/notes/${firstId}`, (route) =>
      route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } }),
    );
    await (await openNotesList(page)).getByRole("button", { name: "A", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("This note is no longer available");
    const refresh = page.getByRole("button", { name: "Refresh notes", exact: true });
    await expect(refresh).toHaveCount(1);
    await refresh.click();
    await expect(title).toHaveValue("A");
    expect(creates).toBe(1);
  });

  test("a 401 delete blocks writes, keeps the draft and offers sign-in", async ({ page }) => {
    await serveNotes(page, [[serverNote, '"v1"']]);
    await page.route(`**/api/notes/${firstId}`, (route) =>
      route.request().method() === "DELETE"
        ? route.fulfill({
            status: 401,
            json: { error: { code: "UNAUTHENTICATED", message: "Session ended" } },
          })
        : route.fallback(),
    );
    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Original text");
    await source.fill("Unsaved delete draft");
    await openNoteDeleteDialog(page);
    await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Your session has ended.");
    await expect(page.getByRole("link", { name: "Sign in again", exact: true })).toBeFocused();
    await expect(page.getByRole("navigation", { name: "Notes" }).getByRole("button")).toHaveCount(
      0,
    );
    await expectEditorContent(source, "Unsaved delete draft");
    await page.keyboard.press("ControlOrMeta+s");
  });

  test("delete sends the current ETag and selects the next, previous, or empty state", async ({
    page,
  }) => {
    const first = { ...serverNote, title: "A", content: "First content" };
    const second = { ...serverNote, id: secondId, title: "B", content: "Second content" };
    const thirdId = "fa100001-1234-4000-8000-000000000003";
    const third = { ...serverNote, id: thirdId, title: "C", content: "Third content" };
    let notes = [first, second, third];
    const deletedEtags: string[] = [];
    await page.route("**/api/notes", (route) =>
      route.fulfill({ json: { notes: notes.map(toListRow) } }),
    );
    for (const [note, etag] of [
      [first, '"first-v1"'],
      [second, '"second-v1"'],
      [third, '"third-v1"'],
    ] as const) {
      await page.route(`**/api/notes/${note.id}`, (route) => {
        if (route.request().method() === "DELETE") {
          deletedEtags.push(route.request().headers()["if-match"]);
          notes = notes.filter((item) => item.id !== note.id);
          return route.fulfill({ status: 204 });
        }
        return route.fulfill({ json: note, headers: { ETag: etag } });
      });
    }

    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "First content");
    await openNoteDeleteDialog(page);
    const confirm = page.getByRole("alertdialog", { name: "Delete note?", exact: true });
    const actions = page.getByRole("button", { name: "Note actions", exact: true });
    await expect(confirm).toContainText('"A"');
    await expect(confirm.getByRole("button", { name: "Keep note", exact: true })).toBeFocused();
    expect(deletedEtags).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(confirm).toBeHidden();
    await expect(actions).toBeFocused();
    await expect(page.getByRole("menu")).toBeHidden();
    expect(deletedEtags).toEqual([]);
    await openNoteDeleteDialog(page);
    await confirm.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("B");
    await expectEditorContent(source, "Second content");
    const list = await openNotesList(page);
    await expect(list.getByRole("button", { name: "A", exact: true })).toHaveCount(0);

    await list.getByRole("button", { name: "C", exact: true }).click();
    await expectEditorContent(source, "Third content");
    await openNoteDeleteDialog(page);
    await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("B");
    await expectEditorContent(source, "Second content");
    await openNotesList(page);
    await expect(list.getByRole("button", { name: "C", exact: true })).toHaveCount(0);
    await closeNotesList(page);

    await openNoteDeleteDialog(page);
    await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveCount(0);
    await expect(page.getByRole("status")).toHaveText("Note deleted. No notes left.");
    await openNotesList(page);
    await expect(list.getByText("No notes yet. Create a new note to get started.")).toBeVisible();
    expect(deletedEtags).toEqual(['"first-v1"', '"third-v1"', '"second-v1"']);
  });

  test("a stale delete keeps the note and requires a fresh comparison and confirmation", async ({
    page,
  }) => {
    let reads = 0;
    let deletes = 0;
    await serveNotes(page, [[serverNote]]);
    await page.route(`**/api/notes/${firstId}`, (route) => {
      if (route.request().method() === "DELETE") {
        deletes++;
        if (deletes === 1)
          return route.fulfill({
            status: 412,
            json: { error: { code: "PRECONDITION_FAILED", message: "Changed" } },
          });
        expect(route.request().headers()["if-match"]).toBe('"v2"');
        return route.fulfill({ status: 204 });
      }
      reads++;
      return route.fulfill({
        json: {
          ...serverNote,
          title: reads === 1 ? "A" : "A renamed",
          content: reads === 1 ? "Original text" : "A newer server version",
        },
        headers: { ETag: reads === 1 ? '"v1"' : '"v2"' },
      });
    });

    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Original text");
    await source.fill("Local delete draft");
    await openNoteDeleteDialog(page);
    await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText(
      "This note changed on the server. Nothing was deleted.",
    );
    await expectEditorContent(source, "Local delete draft");
    await openNotesList(page);
    await expect(page.getByRole("button", { name: "A", exact: true })).toBeVisible();
    await closeNotesList(page);
    await expectReadOnlyNoteActions(page);
    await page.keyboard.press("ControlOrMeta+s");

    await page.getByRole("button", { name: "Compare latest", exact: true }).click();
    await expect(page.getByText("A newer server version", { exact: true })).toBeVisible();
    await expectReadOnlyNoteActions(page);
    await page.getByRole("button", { name: "Use latest version", exact: true }).click();
    await page.getByRole("button", { name: "Discard changes", exact: true }).click();
    await expectEditorContent(source, "A newer server version");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "A renamed",
    );
    await expect(page.getByRole("button", { name: "Note actions", exact: true })).toBeEnabled();

    await openNoteDeleteDialog(page);
    await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect.poll(() => deletes).toBe(2);
    // Opening the notes list reads it again: the server no longer lists the deleted note.
    await serveNotes(page, []);
    await expect(
      (await openNotesList(page)).getByText("No notes yet. Create a new note to get started."),
    ).toBeVisible();
  });

  test("deleting an already missing note keeps the draft and offers recovery", async ({ page }) => {
    await serveNotes(page, [[serverNote, '"v1"']]);
    await page.route(`**/api/notes/${firstId}`, (route) =>
      route.request().method() === "DELETE"
        ? route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } })
        : route.fallback(),
    );
    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Original text");
    await openNoteDeleteDialog(page);
    await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText(
      "This note is no longer available. Your unsaved text is preserved. Refresh the notes list or keep your text as a new note.",
    );
    await expect(page.getByRole("button", { name: "A", exact: true })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("A");
    await expectEditorContent(source, "Original text");
    await expectReadOnlyNoteActions(page);
    await expect(page.getByRole("button", { name: "Refresh notes", exact: true })).toBeVisible();
    const keepAsNew = page.getByRole("button", { name: "Keep as new note", exact: true });
    await expect(keepAsNew).toBeVisible();
    await keepAsNew.click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("A");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toBeFocused();
    await expectEditorContent(source, "Original text");
  });

  test("an unconfirmed delete preserves the draft and offers list reconciliation", async ({
    page,
  }) => {
    let notes = [serverNote];
    await page.route("**/api/notes", (route) =>
      route.fulfill({ json: { notes: notes.map(toListRow) } }),
    );
    await page.route(`**/api/notes/${firstId}`, (route) => {
      if (route.request().method() === "DELETE") {
        notes = [];
        return route.abort("failed");
      }
      return route.fulfill({ json: serverNote, headers: { ETag: '"v1"' } });
    });
    await page.goto("/");
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Original text");
    await source.fill("Uncertain delete draft");
    await openNoteDeleteDialog(page);
    await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Could not confirm deletion.");
    await expectEditorContent(source, "Uncertain delete draft");
    await expectReadOnlyNoteActions(page);
    await page.keyboard.press("ControlOrMeta+s");

    await page.getByRole("button", { name: "Refresh notes", exact: true }).click();
    await expect(page.getByRole("button", { name: "A", exact: true })).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveText(
      "This note is no longer available. Your unsaved text is preserved. Refresh the notes list or keep your text as a new note.",
    );
    await expectEditorContent(source, "Uncertain delete draft");
    await expect(title).toBeFocused();
    await expectReadOnlyNoteActions(page);
    await expect(page.getByRole("button", { name: "Keep as new note", exact: true })).toBeVisible();
  });

  for (const failFirstUpdate of [false, true]) {
    test(`lost creation recovers its original snapshot and newer edits (update failure: ${failFirstUpdate})`, async ({
      page,
    }) => {
      let committed: Note | null = null;
      let original: CreateNote | null = null;
      const keys: string[] = [];
      let postCount = 0;
      let putCount = 0;
      let releaseReplay!: () => void;
      const replay = new Promise<void>((resolve) => {
        releaseReplay = resolve;
      });
      await page.route("**/api/notes", async (route) => {
        if (route.request().method() !== "POST")
          return route.fulfill({ json: { notes: committed ? [toListRow(committed)] : [] } });
        const input = createNoteSchema.parse(route.request().postDataJSON());
        keys.push(route.request().headers()["idempotency-key"]);
        postCount++;
        if (postCount === 1) {
          original = input;
          committed = { ...serverNote, ...input };
          return route.abort("failed");
        }
        expect(input).toEqual(original);
        expect(keys[1]).toBe(keys[0]);
        await replay;
        return route.fulfill({ status: 201, json: committed, headers: { ETag: '"created"' } });
      });
      await page.route(`**/api/notes/${firstId}`, (route) => {
        if (route.request().method() === "PUT") {
          expect(route.request().headers()["if-match"]).toBe(
            putCount === 0 || failFirstUpdate ? '"created"' : '"updated-1"',
          );
          if (putCount === 0 && failFirstUpdate) {
            putCount++;
            return route.fulfill({
              status: 500,
              json: { error: { code: "INTERNAL_ERROR", message: "Retry" } },
            });
          }
          const input = updateNoteSchema.parse(route.request().postDataJSON());
          committed = { ...serverNote, ...committed, ...input };
          putCount++;
        }
        return route.fulfill({ json: committed, headers: { ETag: `"updated-${putCount}"` } });
      });
      await page.goto("/");
      await page.getByRole("button", { name: "New note", exact: true }).click();
      const source = page.getByRole("textbox", { name: "Note content", exact: true });
      await page.getByRole("textbox", { name: "Title", exact: true }).fill("Draft");
      await source.fill("Original submitted text");
      await page.keyboard.press("ControlOrMeta+s");
      await expect(page.getByRole("alert")).toContainText("Could not confirm creation");
      await source.fill("New text before retry");
      if (failFirstUpdate) {
        await page.reload();
        await expectEditorContent(source, "New text before retry");
      }
      await page.keyboard.press("ControlOrMeta+s");
      await expect.poll(() => postCount).toBe(2);
      await source.fill("Even newer text during replay");
      releaseReplay();
      if (failFirstUpdate) await expect(page.getByRole("alert")).toContainText("Save failed");
      else await expect(page.getByRole("status")).toHaveText("Unsaved changes");
      await expectEditorContent(source, "Even newer text during replay");
      expect(committed).toMatchObject({
        content: paragraphDocument(
          failFirstUpdate ? "Original submitted text" : "New text before retry",
        ),
      });
      expect(putCount).toBe(1);
      await page.keyboard.press("ControlOrMeta+s");
      await expect(page.getByRole("status")).toHaveText("Saved");
      expect(postCount).toBe(2);
      expect(putCount).toBe(2);
      await page.reload();
      await expectEditorContent(source, "Even newer text during replay");
    });
  }

  test("creation replay conflict retains text and blocks a fresh creation key", async ({
    page,
  }) => {
    const keys: string[] = [];
    await page.route("**/api/notes", (route) => {
      if (route.request().method() !== "POST") return route.fulfill({ json: { notes: [] } });
      keys.push(route.request().headers()["idempotency-key"]);
      return keys.length === 1
        ? route.abort("failed")
        : route.fulfill({
            status: 409,
            json: { error: { code: "CONFLICT", message: "Replay unavailable" } },
          });
    });
    await page.goto("/");
    await revealNavigation(page);
    await page.getByRole("button", { name: "New note", exact: true }).click();
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Draft");
    await source.fill("Preserve this draft");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("alert")).toContainText("Could not confirm creation");
    await source.fill("Preserve the newer draft too");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("alert")).toContainText("Could not reconcile this creation");
    await expectEditorContent(source, "Preserve the newer draft too");
    await page.keyboard.press("ControlOrMeta+s");
    await page.keyboard.press("ControlOrMeta+s");
    await page.getByRole("button", { name: "Refresh notes", exact: true }).click();
    await page.keyboard.press("ControlOrMeta+s");
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
  });
});

test.describe("recovery and auth", () => {
  test("normal production offers authentication recovery for 401", async ({ page }) => {
    await page.route("**/api/notes", (route) =>
      route.fulfill({
        status: 401,
        json: { error: { code: "UNAUTHENTICATED", message: "No session" } },
      }),
    );
    await page.goto("/");
    await expect(page.getByRole("alert")).toContainText("Your session has ended.");
    await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
      "href",
      "/api/auth/login",
    );
    await expect(page.getByRole("button", { name: "Retry loading" })).toHaveCount(0);
  });

  test("preserves a note deep link through sign-in", async ({ page }) => {
    await page.route("**/api/auth/login*", (route) => route.fulfill({ body: "Hosted login" }));
    await page.route("**/api/auth/session", (route) =>
      route.fulfill({
        status: 401,
        json: { error: { code: "UNAUTHENTICATED", message: "No session" } },
      }),
    );
    await page.goto(`/notes/${firstId}`);
    const returnTo = encodeURIComponent(`/notes/${firstId}`);
    await expect(page).toHaveURL(new URL(`/api/auth/login?returnTo=${returnTo}`, page.url()).href);
  });

  test("production requires a browser session before requesting notes", async ({ page }) => {
    await page.route("**/api/auth/login*", (route) => route.fulfill({ body: "Hosted login" }));
    let noteRequests = 0;
    await page.route("**/api/auth/session", (route) =>
      route.fulfill({
        status: 401,
        json: { error: { code: "UNAUTHENTICATED", message: "No session" } },
      }),
    );
    await page.route("**/api/notes", (route) => {
      noteRequests++;
      return route.fulfill({ json: { notes: [] } });
    });
    await page.goto("/");
    await expect(page).toHaveURL(/\/api\/auth\/login$/);
    expect(noteRequests).toBe(0);
  });

  test("signing out clears private note content", async ({ page }) => {
    await page.route("**/api/auth/login*", (route) => route.fulfill({ body: "Hosted login" }));
    const privateNote = {
      ...serverNote,
      title: "Private note",
      content: "Private note content",
    };
    let signedOut = false;
    await page.route("**/api/auth/session", (route) =>
      signedOut
        ? route.fulfill({
            status: 401,
            json: { error: { code: "UNAUTHENTICATED", message: "No session" } },
          })
        : route.fulfill({ json: { user: browserUser } }),
    );
    await serveNotes(page, [[privateNote, '"private-v1"']]);
    await page.route("**/api/auth/logout", (route) => {
      expect(route.request().method()).toBe("POST");
      signedOut = true;
      return route.fulfill({ status: 303, headers: { Location: "/" } });
    });
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");
    await expectEditorContent(
      page.getByRole("textbox", { name: "Note content", exact: true }),
      "Private note content",
    );
    const account = page.getByRole("button", {
      name: `Account, ${browserUser.email}`,
      exact: true,
    });
    await expect(page.getByRole("button", { name: "Sign out" })).toBeHidden();
    await revealNavigation(page);
    await account.press("Enter");
    const menu = page.getByRole("dialog", { name: "Account" });
    await expect(menu.getByText(browserUser.email)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(account).toBeFocused();
    await account.press("Enter");
    const signOut = menu.getByRole("button", { name: "Sign out", exact: true });
    expect((await signOut.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
    await signOut.click();
    await expect(page).toHaveURL(/\/api\/auth\/login$/);
    await expect(page.getByText("Private note content")).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveCount(0);
  });

  test("signing out keeps the dirty beforeunload guard", async ({ page }) => {
    const privateNote = {
      ...serverNote,
      title: "Dirty sign out",
      content: "Private note content",
    };
    await serveNotes(page, [[privateNote, '"private-v1"']]);
    await disableDeviceDrafts(page);
    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Private note content");
    await source.fill("Keep this unsaved sign-out draft");
    await page.getByRole("button", { name: `Account, ${browserUser.email}`, exact: true }).click();
    const warning = page.waitForEvent("dialog");
    const signOut = page.getByRole("button", { name: "Sign out", exact: true }).click();
    const dialog = await warning;
    expect(dialog.type()).toBe("beforeunload");
    await dialog.dismiss();
    await signOut.catch(() => undefined);
    await expectEditorContent(source, "Keep this unsaved sign-out draft");
  });

  test("an account change remounts the workspace and ignores the previous account's pending read", async ({
    page,
  }) => {
    const aliceFirst = { ...serverNote, title: "Alice first", content: "Alice first content" };
    const aliceSecond = {
      ...serverNote,
      id: secondId,
      title: "Alice second",
      content: "Alice second content",
    };
    const bob = {
      id: "user_bob",
      email: "bob@example.test",
      firstName: "Bob",
      lastName: null,
    };
    const bobNote = {
      ...serverNote,
      id: "fa100001-1234-4000-8000-000000000003",
      title: "Bob note",
      content: "Bob content",
    };
    let account: "alice" | "bob" = "alice";
    let releasePendingRead!: () => void;
    const pendingRead = new Promise<void>((resolve) => {
      releasePendingRead = resolve;
    });
    let previousReadFinished = false;
    await page.route("**/api/auth/session", (route) =>
      route.fulfill({
        json: { user: account === "alice" ? browserUser : bob },
      }),
    );
    await page.route("**/api/notes", (route) =>
      route.fulfill({
        json: {
          notes: (account === "alice" ? [aliceFirst, aliceSecond] : [bobNote]).map(toListRow),
        },
      }),
    );
    await page.route(`**/api/notes/${aliceFirst.id}`, (route) =>
      route.fulfill({ json: aliceFirst, headers: { ETag: '"alice-first"' } }),
    );
    await page.route(`**/api/notes/${aliceSecond.id}`, async (route) => {
      await pendingRead;
      await route.fulfill({ json: aliceSecond, headers: { ETag: '"alice-second"' } });
      previousReadFinished = true;
    });
    await page.route(`**/api/notes/${bobNote.id}`, (route) =>
      route.fulfill({ json: bobNote, headers: { ETag: '"bob-first"' } }),
    );

    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Alice first content");
    await openNotesList(page);
    await page.getByRole("button", { name: "Alice second", exact: true }).click();
    account = "bob";
    await page.evaluate("window.dispatchEvent(new Event('focus'))");
    await expect(
      page.getByRole("button", { name: "Account, bob@example.test", exact: true }),
    ).toBeVisible();
    await expectEditorContent(source, "Bob content");
    await expect(
      (await openNotesList(page)).getByRole("button", { name: "Alice second", exact: true }),
    ).toHaveCount(0);

    releasePendingRead();
    await expect.poll(() => previousReadFinished).toBe(true);
    await expectEditorContent(source, "Bob content");
    await expect(
      page.getByRole("button", { name: "Account, bob@example.test", exact: true }),
    ).toBeVisible();
  });

  for (const operation of ["list", "read", "save"] as const) {
    test(`hung ${operation} releases controls after the request deadline`, async ({ page }) => {
      await page.clock.install();
      let stalled = false;
      await serveNotes(page, [[serverNote, '"v1"']]);
      await page.route("**/api/notes", (route) => {
        if (operation === "list") {
          stalled = true;
          return;
        }
        return route.fallback();
      });
      await page.route(`**/api/notes/${firstId}`, (route) => {
        if (operation === "read" || route.request().method() === "PUT") {
          stalled = true;
          return;
        }
        return route.fallback();
      });
      await page.goto("/");
      if (operation === "save") {
        await page
          .getByRole("textbox", { name: "Note content", exact: true })
          .fill("Preserve stalled edit");
        await page.keyboard.press("ControlOrMeta+s");
      }
      await expect.poll(() => stalled).toBe(true);
      await page.clock.fastForward(30_001);
      const expectedAlert =
        operation === "list"
          ? "Could not load"
          : operation === "read"
            ? "Could not open"
            : "Save failed";
      // The chat workspace publishes its own alert, and the forwarded clock can time
      // out its pending list request, so match the note alert by its message.
      await expect(page.getByRole("alert").filter({ hasText: expectedAlert })).toBeVisible();
      if (operation === "list")
        await expect(page.getByRole("button", { name: "Retry loading" })).toBeEnabled();
      else await expect(page.getByRole("button", { name: "New note", exact: true })).toBeEnabled();
      if (operation === "save")
        await expectEditorContent(
          page.getByRole("textbox", { name: "Note content", exact: true }),
          "Preserve stalled edit",
        );
    });
  }

  test("a 401 list refresh overrides a stale read failure and blocks writes", async ({ page }) => {
    const other = { ...serverNote, id: secondId, title: "B", content: "Original B" };
    let refreshBlocked = false;
    await serveNotes(page, [[serverNote, '"a1"'], [other]]);
    await page.route("**/api/notes", (route) => {
      if (route.request().method() === "GET" && refreshBlocked)
        return route.fulfill({
          status: 401,
          json: { error: { code: "UNAUTHENTICATED", message: "Session ended" } },
        });
      return route.fallback();
    });
    await page.route(`**/api/notes/${secondId}`, (route) =>
      route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } }),
    );
    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Original text");
    await openNotesList(page);
    await page.getByRole("button", { name: "B", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("This note is no longer available");
    await source.fill("Unsaved A must survive");
    refreshBlocked = true;
    await page.getByRole("button", { name: "Refresh notes", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Your session has ended");
    await expect(page.getByRole("link", { name: "Sign in again" })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("button", { name: "Refresh notes", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Retry opening", exact: true })).toHaveCount(0);
    await expectEditorContent(source, "Unsaved A must survive");
  });

  test("session revalidation blocks private requests until the account is confirmed", async ({
    page,
  }) => {
    let releaseSession!: () => void;
    const heldSession = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    let revalidating = false;
    let privateRequests = 0;
    const creationKeys: string[] = [];
    await page.route("**/api/auth/session", async (route) => {
      if (revalidating) await heldSession;
      await route.fulfill({
        json: {
          user: revalidating
            ? { ...browserUser, id: "user_bob", email: "bob@example.test" }
            : browserUser,
        },
      });
    });
    await page.route("**/api/notes", (route) => {
      if (revalidating) privateRequests++;
      if (route.request().method() === "POST") {
        creationKeys.push(route.request().headers()["idempotency-key"]);
        if (creationKeys.length === 1) return route.abort("failed");
        return route.fulfill({
          status: 201,
          json: { ...serverNote, ...createNoteSchema.parse(route.request().postDataJSON()) },
          headers: { ETag: '"bob-created"' },
        });
      }
      return route.fulfill({ json: { notes: [] } });
    });
    await page.goto("/");
    await revealNavigation(page);
    await page.getByRole("button", { name: "New note", exact: true }).click();
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Draft");
    await source.fill("Alice private draft");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("alert")).toContainText("Could not confirm creation");
    revalidating = true;
    await page.evaluate(`
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    `);
    await page.keyboard.press("ControlOrMeta+s");
    await expectEditorContent(source, "Alice private draft");
    expect(privateRequests).toBe(0);
    await expect(page.getByText(/Checking your session|Note requests are paused/)).toHaveCount(0);
    releaseSession();
    await expect(
      page.getByRole("button", { name: "Account, bob@example.test", exact: true }),
    ).toBeVisible();
    await expectEditorContent(source, /^\s*$/);
    await expect(page.getByRole("button", { name: "New note", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Draft");
    await source.fill("Bob separate draft");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("status")).toHaveText("Saved");
    expect(creationKeys).toHaveLength(2);
    expect(creationKeys[1]).not.toBe(creationKeys[0]);
  });

  test("failed session revalidation preserves a mobile draft and blocks writes until retry", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    let sessionFails = false;
    let creates = 0;
    await page.route("**/api/auth/session", (route) =>
      route.fulfill(
        sessionFails
          ? { status: 503, json: { error: { code: "INTERNAL_ERROR", message: "Try later" } } }
          : { json: { user: browserUser } },
      ),
    );
    await page.route("**/api/notes", (route) => {
      if (route.request().method() === "POST") {
        creates++;
        const input = route.request().postDataJSON();
        return route.fulfill({
          status: 201,
          json: { ...serverNote, ...input },
          headers: { ETag: '"new"' },
        });
      }
      return route.fulfill({ json: { notes: [] } });
    });
    await page.goto("/");
    await revealNavigation(page);
    await page.getByRole("button", { name: "New note", exact: true }).click();
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Draft");
    await source.fill("Keep my draft while offline");
    sessionFails = true;
    await page.evaluate("window.dispatchEvent(new Event('focus'))");
    const retry = page.getByRole("button", { name: "Retry session check" });
    await expect(retry).toBeVisible();
    await expectEditorContent(source, "Keep my draft while offline");
    await page.keyboard.press("ControlOrMeta+s");
    await page.keyboard.press("ControlOrMeta+s");
    expect(creates).toBe(0);
    sessionFails = false;
    await retry.click();

    await expectEditorContent(source, "Keep my draft while offline");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("status")).toHaveText("Saved");
    expect(creates).toBe(1);
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
  });
});

test.describe("search and source opening", () => {
  test("the touch Search button opens the drawer with the cursor in the query field", async ({
    page,
  }) => {
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");
    await page.getByRole("button", { name: "Search notes", exact: true }).click();
    await expect(page.getByRole("searchbox", { name: "Search saved notes" })).toBeFocused();
  });

  test("disables source opening during a save without erasing the search", async ({ page }) => {
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    let releaseSave!: () => void;
    const saved = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    await page.route(`**/api/notes/${firstId}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      await saved;
      return route.fulfill({
        json: { ...serverNote, ...updateNoteSchema.parse(route.request().postDataJSON()) },
        headers: { ETag: `"${firstId}:2"` },
      });
    });
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [
            {
              text: "Original text",
              score: 0.9,
              match: "semantic",
              source: {
                kind: "markdown",
                noteId: firstId,
                version: `"${firstId}:1"`,
                startOffset: 0,
                endOffset: 13,
                headingPath: [],
              },
            },
          ],
          semantic: "included",
          coverage: { ready: 1, pending: 0, failed: 0 },
        },
      }),
    );
    await page.goto("/");
    const search = await openSearch(page);
    const query = search.getByLabel("Search saved notes");
    await query.fill("saved evidence");
    await query.press("Enter");
    const open = search.getByRole("button", { name: "Open source", exact: true });
    await expect(open).toBeEnabled();
    await closeSearch(page);
    await page.getByRole("textbox", { name: "Note content", exact: true }).fill("Updated text");
    const request = page.waitForRequest((request) => request.method() === "PUT");
    await page.keyboard.press("ControlOrMeta+s");
    await request;
    await openSearch(page);
    await expect(open).toBeDisabled();
    await expect(query).toHaveValue("saved evidence");
    releaseSave();
    await expect(open).toBeEnabled();
    await expect(query).toHaveValue("saved evidence");
    // The save status belongs to the note, which the modal search hides until it closes.
    await closeSearch(page);
    await expect(page.getByRole("status")).toHaveText("Saved");
  });

  test("a background search metadata 401 pauses writes and preserves the draft", async ({
    page,
  }) => {
    const missingId = "fa100001-1234-4000-8000-000000000004";
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    await page.route(`**/api/notes/${missingId}`, (route) =>
      route.fulfill({
        status: 401,
        json: { error: { code: "UNAUTHENTICATED", message: "No session" } },
      }),
    );
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [
            {
              text: "Original text",
              score: 0.9,
              match: "semantic",
              source: {
                kind: "markdown",
                noteId: missingId,
                version: `"${missingId}:1"`,
                startOffset: 0,
                endOffset: 13,
                headingPath: [],
              },
            },
          ],
          semantic: "included",
          coverage: { ready: 2, pending: 0, failed: 0 },
        },
      }),
    );

    await page.goto("/");
    const source = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(source, "Original text");
    const search = await openSearch(page);
    await search.getByLabel("Search saved notes").fill("original");
    await search.getByLabel("Search saved notes").press("Enter");
    await expect(search.getByLabel("Search saved notes")).toBeDisabled();
    // The session notice belongs to the note, which the modal search hides until it closes.
    await closeSearch(page);

    await expect(page.getByRole("alert")).toContainText("Your session has ended.");
    await expect(page.getByRole("link", { name: "Sign in again" })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+s");
    await expectEditorContent(source, "Original text");
  });

  test("retains a missing source title and clears stale source errors on dismiss or another failure", async ({
    page,
  }) => {
    const thirdId = "fa100001-1234-4000-8000-000000000003";
    const missing = { ...serverNote, id: secondId, title: "Missing evidence" };
    const denied = { ...serverNote, id: thirdId, title: "Other evidence" };
    await serveNotes(page, [[serverNote, `"${firstId}:1"`], [missing], [denied]]);
    await page.route(`**/api/notes/${secondId}`, (route) =>
      route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } }),
    );
    let failureStatus = 403;
    await page.route(`**/api/notes/${thirdId}`, (route) =>
      route.fulfill({
        status: failureStatus,
        json: { error: { code: "FORBIDDEN", message: "Denied" } },
      }),
    );
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [missing, denied].map((note) => ({
            text: "Original text",
            score: 0.9,
            match: "semantic",
            source: {
              kind: "markdown",
              noteId: note.id,
              version: `"${note.id}:1"`,
              startOffset: 0,
              endOffset: 13,
              headingPath: [],
            },
          })),
          semantic: "included",
          coverage: { ready: 3, pending: 0, failed: 0 },
        },
      }),
    );
    await page.goto("/");
    const search = await openSearch(page);
    await search.getByLabel("Search saved notes").fill("evidence");
    await search.getByLabel("Search saved notes").press("Enter");
    const openMissing = search
      .locator(".note-search-card")
      .filter({ hasText: "Missing evidence" })
      .getByRole("button", { name: "Open source", exact: true });
    const openOther = search
      .locator(".note-search-card")
      .filter({ hasText: "Other evidence" })
      .getByRole("button", { name: "Open source", exact: true });
    const alert = page.getByRole("alert");
    async function openMissingSource() {
      await openMissing.click();
      // Wait for the outgoing dialog to close before openSearch checks its visibility.
      await expect(search).toBeHidden();
      await expect(alert).toContainText("This note is no longer available");
    }

    await openMissingSource();
    await openSearch(page);
    await expect(openMissing).toBeEnabled();
    await closeSearch(page);
    await page.keyboard.press("Escape");
    await expect(alert).toBeEmpty();
    await expect(page.getByRole("button", { name: "Refresh notes", exact: true })).toHaveCount(0);
    for (const [status, message] of [
      [403, "This request was blocked"],
      [500, "Could not open note"],
    ] as const) {
      failureStatus = status;
      await openSearch(page);
      await openMissingSource();
      await openSearch(page);
      await openOther.click();
      await expect(search).toBeHidden();
      await expect(alert).toContainText(message);
      await expect(page.getByRole("region", { name: "Opened source" })).toHaveCount(0);
      await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("A");
      await expectEditorContent(
        page.getByRole("textbox", { name: "Note content", exact: true }),
        "Original text",
      );
    }
  });

  test("never displays a delayed search from the previous account", async ({ page }) => {
    let bob = false;
    let releaseAlice!: () => void;
    const aliceResponse = new Promise<void>((resolve) => {
      releaseAlice = resolve;
    });
    await page.route("**/api/auth/session", (route) =>
      route.fulfill({
        json: {
          user: bob ? { ...browserUser, id: "user_bob", email: "bob@example.test" } : browserUser,
        },
      }),
    );
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    await page.route("**/api/notes", (route) =>
      route.fulfill({ json: { notes: bob ? [] : [toListRow(serverNote)] } }),
    );
    await page.route("**/api/note-search", async (route) => {
      const alice = route.request().postDataJSON().query === "Alice private query";
      if (alice) await aliceResponse;
      return route.fulfill({
        json: {
          candidates: [
            {
              text: alice ? "Alice private search evidence" : "Bob separate search evidence",
              score: 0.9,
              match: "semantic",
              source: {
                kind: "markdown",
                noteId: alice ? firstId : secondId,
                version: `"${alice ? firstId : secondId}:1"`,
                startOffset: 0,
                endOffset: 13,
                headingPath: [],
              },
            },
          ],
          semantic: "included",
          coverage: { ready: 1, pending: 0, failed: 0 },
        },
      });
    });
    await page.goto("/");
    const search = await openSearch(page);
    const query = search.getByLabel("Search saved notes");
    await query.fill("Alice private query");
    const started = page.waitForRequest((request) => request.url().endsWith("/api/note-search"));
    await query.press("Enter");
    await started;
    bob = true;
    await page.evaluate("window.dispatchEvent(new Event('focus'))");
    await expect(
      page.getByRole("button", { name: "Account, bob@example.test", exact: true }),
    ).toBeVisible();
    await openSearch(page);
    await expect(query).toHaveValue("");
    await query.fill("Bob query");
    await query.press("Enter");
    await expect(search.getByText("Bob separate search evidence")).toBeVisible();
    const completed = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/note-search") &&
        response.request().postDataJSON().query === "Alice private query",
    );
    releaseAlice();
    await (await completed).finished();
    await page.evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    await expect(page.getByText("Alice private search evidence")).toHaveCount(0);
    await expect(search.getByText("Bob separate search evidence")).toBeVisible();
    await expect(query).toHaveValue("Bob query");
  });

  for (const width of [375, 1280]) {
    for (const syntax of ["plain", "raw HTML"]) {
      test(`reveals the exact ${syntax} Markdown match at ${width}px without reselecting edits`, async ({
        page,
      }, testInfo) => {
        const prefix = (
          syntax === "plain" ? "A saved paragraph.\n\n" : "<aside>Keep exact HTML.</aside>\n\n"
        ).repeat(80);
        const evidence = "Matched 🧭 evidence near the end.";
        const content = `${prefix}${evidence}\n\nTrailing context.`;
        const note = { ...serverNote, content };
        await serveNotes(page, [[note, `"${firstId}:1"`]]);
        await page.route("**/api/note-search", (route) =>
          route.fulfill({
            json: {
              candidates: [
                {
                  text: evidence,
                  score: 0.9,
                  match: "semantic",
                  source: {
                    kind: "markdown",
                    noteId: firstId,
                    version: `"${firstId}:1"`,
                    headingPath: [],
                    startOffset: prefix.length,
                    endOffset: prefix.length + evidence.length,
                  },
                },
              ],
              semantic: "included",
              coverage: { ready: 1, pending: 0, failed: 0 },
            },
          }),
        );
        await page.setViewportSize({ width, height: 812 });
        await page.goto("/");
        const search = await openSearch(page);
        await search.getByLabel("Search saved notes").fill("matched evidence");
        await search.getByLabel("Search saved notes").press("Enter");
        await search.getByRole("button", { name: "Open source", exact: true }).press("Enter");
        // Raw HTML stays literal text, so its blocks keep their place in the source ranges.
        const block = page.locator('[data-cited-block="true"]');
        await expect(block).toHaveText(evidence);
        await expect(block).toBeFocused();
        await expect(block).toBeInViewport();
        // No notice about the note or its source; the navigation's saved conversations keep their own.
        await expect(page.locator(".workspace-content").getByRole("note")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Save", exact: true })).toBeHidden();
        expect(
          await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"),
        ).toBe(true);
        await page.screenshot({
          path: testInfo.outputPath(`markdown-source-${syntax.replace(" ", "-")}-${width}.png`),
        });
        await page
          .getByRole("textbox", { name: "Note content", exact: true })
          .fill("Locally rewritten evidence");
        await expect(page.locator('[data-cited-block="true"]')).toHaveCount(0);
        await expect(page.locator("[data-cited-range]")).toHaveCount(0);
      });
    }
  }

  test("opens a matching block source, warns when the note revision changed, and reports missing blocks explicitly", async ({
    page,
  }) => {
    const firstBlockNote: Note = {
      ...serverNote,
      id: firstId,
      title: "Incident Overview",
      content: "First note overview",
    };
    let secondEtag = `"${secondId}:2"`;
    let secondBlockNote: Note = {
      ...serverNote,
      id: secondId,
      title: "Database Runbook",
      content: {
        format: "blocknote",
        schemaVersion: 1,
        blocks: [
          {
            id: "heading-storage",
            type: "heading",
            props: {
              backgroundColor: "default",
              textColor: "default",
              textAlignment: "left",
              level: 2,
            },
            content: [{ type: "text", text: "Storage Recovery", styles: {} }],
            children: [],
          },
          {
            id: "block-pgvector",
            type: "paragraph",
            props: {
              backgroundColor: "default",
              textColor: "default",
              textAlignment: "left",
            },
            content: [
              {
                type: "text",
                text: "Verify pgvector index coverage after failover.",
                styles: {},
              },
            ],
            children: [],
          },
        ],
      },
    };

    await page.route("**/api/notes", (route) =>
      route.fulfill({ json: { notes: [toListRow(firstBlockNote), toListRow(secondBlockNote)] } }),
    );
    await page.route(`**/api/notes/${firstId}`, (route) =>
      route.fulfill({ json: firstBlockNote, headers: { ETag: `"${firstId}:1"` } }),
    );
    await page.route(`**/api/notes/${secondId}`, (route) =>
      route.fulfill({ json: secondBlockNote, headers: { ETag: secondEtag } }),
    );
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [
            {
              text: "Verify pgvector index coverage after failover.",
              score: 0.94,
              match: "semantic",
              source: {
                kind: "block",
                noteId: secondId,
                version: `"${secondId}:2"`,
                blockId: "block-pgvector",
                headingPath: ["Storage Recovery"],
              },
            },
          ],
          semantic: "included",
          coverage: { ready: 2, pending: 0, failed: 0 },
        },
      }),
    );

    await page.goto("/");
    const searchRegion = await openSearch(page);
    await searchRegion.getByLabel("Search saved notes").fill("pgvector failover");
    await searchRegion.getByRole("button", { name: "Search", exact: true }).click();

    await expect(searchRegion.getByRole("searchbox")).toHaveValue("pgvector failover");
    await expect(searchRegion.getByText("Database Runbook")).toBeVisible();
    await searchRegion.getByRole("searchbox").fill("new query");
    await expect(searchRegion.getByText("Results for “pgvector failover”")).toBeVisible();
    await expect(
      searchRegion.getByRole("button", { name: "Open source" }),
    ).toHaveAccessibleDescription(/Storage Recovery, Revision 2/);
    await expect(
      searchRegion.getByText("Verify pgvector index coverage after failover."),
    ).toBeVisible();

    await searchRegion.getByRole("button", { name: "Open source", exact: true }).click();
    // The opened passage is shown by its highlight in the note alone.
    await expect(page.getByRole("region", { name: "Opened source" })).toHaveCount(0);
    await expect(
      page.locator('[data-node-type="blockContainer"][data-id="block-pgvector"]'),
    ).toHaveAttribute("data-cited-block", "true");

    await page
      .getByRole("textbox", { name: "Note content", exact: true })
      .fill("Locally replaced evidence");
    await expect(page.locator("[data-cited-block='true']")).toHaveCount(0);

    secondEtag = `"${secondId}:3"`;
    await openSearch(page);
    await searchRegion.getByRole("button", { name: "Open source", exact: true }).click();
    await page.getByRole("button", { name: "Discard changes", exact: true }).click();
    // A passage that survived a later revision is still highlighted.
    await expect(
      page.locator('[data-node-type="blockContainer"][data-id="block-pgvector"]'),
    ).toHaveAttribute("data-cited-block", "true");

    secondEtag = `"${secondId}:4"`;
    secondBlockNote = {
      ...secondBlockNote,
      content: {
        format: "blocknote",
        schemaVersion: 1,
        blocks: [
          {
            id: "different-block",
            type: "paragraph",
            props: {
              backgroundColor: "default",
              textColor: "default",
              textAlignment: "left",
            },
            content: [{ type: "text", text: "Replacement paragraph only.", styles: {} }],
            children: [],
          },
        ],
      },
    };
    await openSearch(page);
    await searchRegion.getByRole("button", { name: "Open source", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Note content", exact: true })).toContainText(
      "Replacement paragraph only.",
    );
    await expect(page.locator("[data-cited-block='true']")).toHaveCount(0);
  });

  test("preserves unsaved-edit safeguards, and never applies stale Markdown UTF-16 ranges", async ({
    page,
  }) => {
    const markdownContent = "| Col |\n| --- |\n| UTF-16 exact evidence |";
    let secondEtag = `"${secondId}:1"`;
    const firstNote: Note = { ...serverNote, id: firstId, title: "Draft Note", content: "Initial" };
    const legacyNote: Note = {
      ...serverNote,
      id: secondId,
      title: "Legacy Table Note",
      content: markdownContent,
    };

    await page.route("**/api/notes", (route) =>
      route.fulfill({ json: { notes: [toListRow(firstNote), toListRow(legacyNote)] } }),
    );
    await page.route(`**/api/notes/${firstId}`, (route) =>
      route.fulfill({ json: firstNote, headers: { ETag: `"${firstId}:1"` } }),
    );
    await page.route(`**/api/notes/${secondId}`, (route) =>
      route.fulfill({ json: legacyNote, headers: { ETag: secondEtag } }),
    );
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [
            {
              text: "UTF-16 exact evidence",
              score: 0.89,
              match: "semantic",
              source: {
                kind: "markdown",
                noteId: secondId,
                version: `"${secondId}:1"`,
                headingPath: [],
                startOffset: 18,
                endOffset: 39,
              },
            },
          ],
          semantic: "included",
          coverage: { ready: 2, pending: 0, failed: 0 },
        },
      }),
    );

    await disableDeviceDrafts(page);
    await page.goto("/");
    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    await expectEditorContent(editor, "Initial");
    await setDeviceOffline(page, true);
    await editor.fill("Unsaved local edit");

    const searchRegion = await openSearch(page);
    await searchRegion.getByLabel("Search saved notes").fill("UTF-16");
    await searchRegion.getByRole("button", { name: "Search", exact: true }).click();

    secondEtag = `"${secondId}:2"`;
    await searchRegion.getByRole("button", { name: "Open source", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Discard unsaved changes?", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Keep editing", exact: true }).click();
    await expectEditorContent(editor, "Unsaved local edit");

    await openSearch(page);
    await searchRegion.getByRole("button", { name: "Open source", exact: true }).click();
    await page.getByRole("button", { name: "Discard changes", exact: true }).click();

    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Legacy Table Note",
    );
    await expect(page.locator("[data-cited-range]")).toHaveCount(0);
  });

  test("hides unrelated and near-miss passages while a semantic paraphrase opens its source", async ({
    page,
  }, testInfo) => {
    const designReview = {
      ...serverNote,
      title: "Design review",
      content: "The design review is on Friday at 09:30 in room B12.",
    };
    const projector = {
      ...serverNote,
      id: secondId,
      title: "Media lab",
      content: "Mina will bring the borrowed projector back to the media lab on Wednesday.",
    };
    const candidate = (note: typeof designReview, score: number) => ({
      text: note.content,
      score,
      match: "semantic",
      source: {
        kind: "markdown",
        noteId: note.id,
        version: `"${note.id}:1"`,
        headingPath: [],
        startOffset: 0,
        endOffset: note.content.length,
      },
    });
    const unrelated = "Antarktika’da hangi penguen türleri ürer?";
    const nearMiss = "What time will the projector be picked up from the media lab?";
    const paraphrase = "Where is the Friday critique?";
    const candidates = new Map([
      [unrelated, [candidate(designReview, 0.19)]],
      [nearMiss, [candidate(projector, 0.751), candidate(designReview, 0.42)]],
      [paraphrase, [candidate(designReview, 0.546)]],
    ]);

    await serveNotes(page, [
      [designReview, `"${firstId}:1"`],
      [projector, `"${secondId}:1"`],
    ]);
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: candidates.get(route.request().postDataJSON().query),
          semantic: "included",
          coverage: { ready: 2, pending: 0, failed: 0 },
        },
      }),
    );

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");
    const search = await openSearch(page);
    const input = search.getByRole("searchbox");
    for (const query of [unrelated, nearMiss]) {
      const rawResponse = page.waitForResponse(isSearch(query, "full"));
      await input.fill(query);
      await input.press("Enter");
      const response = await (await rawResponse).json();
      expect(response.candidates).toEqual(candidates.get(query));
      expect(response.candidates.length).toBeGreaterThan(0);
      expect(response.coverage).toEqual({ ready: 2, pending: 0, failed: 0 });
      await expect(search.getByText(`No saved notes matched "${query}".`)).toBeVisible();
      await expect(search.getByRole("list", { name: "Search results" })).toHaveCount(0);
    }
    await page.screenshot({ path: testInfo.outputPath("search-near-miss.png") });

    await input.fill(paraphrase);
    await input.press("Enter");
    await search.getByRole("button", { name: "Open source" }).press("Enter");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      designReview.title,
    );
    await page.screenshot({ path: testInfo.outputPath("search-paraphrase-source.png") });
  });

  test("opens a loaded title by keyboard before the first search timer fires", async ({ page }) => {
    const note = { ...serverNote, id: secondId, title: "İzmir Gezi Planı" };
    await serveNotes(page, [
      [serverNote, `"${firstId}:1"`],
      [note, `"${secondId}:1"`],
    ]);
    let searches = 0;
    await page.route("**/api/note-search", (route) => {
      searches++;
      return route.abort();
    });
    await page.clock.install();
    await page.goto("/");
    const search = await openSearch(page);
    const input = search.getByRole("searchbox");
    await page.clock.pauseAt(new Date(Date.now() + 5000));
    await input.fill("izmir");
    const match = search.getByRole("button", { name: note.title });
    await expect(match).toBeVisible();
    await input.fill("unrelated");
    await expect(match).toHaveCount(0);
    await input.fill("gezi plani");
    await match.press("Enter");
    await page.clock.resume();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(note.title);
    await page.clock.fastForward(1000);
    expect(searches).toBe(0);
  });

  test("a full search retires shortcuts deleted or renamed in another tab", async ({ page }) => {
    const deleted = { ...serverNote, id: secondId, title: "Old checklist" };
    const renamed = {
      ...serverNote,
      id: "fa100001-1234-4000-8000-000000000003",
      title: "Old plan",
    };
    await serveNotes(page, [[serverNote, '"v1"'], [deleted], [renamed]]);
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [],
          coverage: { ready: 2, pending: 0, failed: 0 },
          semantic: route.request().postDataJSON().mode === "instant" ? "skipped" : "included",
        },
      }),
    );
    await page.goto("/");
    const search = await openSearch(page);
    let refreshes = 0;
    await page.route("**/api/notes", (route) => {
      refreshes++;
      return route.fulfill({
        json: { notes: [toListRow(serverNote), toListRow({ ...renamed, title: "New plan" })] },
      });
    });
    const input = search.getByRole("searchbox");
    await input.fill("old");
    await expect(search.getByText('No saved notes matched "old".')).toBeVisible();
    await expect(search.getByRole("button", { name: /^Old / })).toHaveCount(0);
    expect(refreshes).toBe(1);
    await input.fill("new");
    await expect(search.getByRole("button", { name: "New plan" })).toBeVisible();
  });

  test("keeps a local title on mobile when neither server search finds a passage", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const note = { ...serverNote, title: "İzmir Gezi Planı" };
    await serveNotes(page, [[note, `"${firstId}:1"`]]);
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [],
          coverage: { ready: 1, pending: 0, failed: 0 },
          semantic: route.request().postDataJSON().mode === "instant" ? "skipped" : "included",
        },
      }),
    );
    await page.goto("/");
    const search = await openSearch(page);
    await search.getByRole("searchbox").fill("gezi plani");
    await expect(search.locator('[data-search-outcome="no-match"]')).toBeAttached();
    await expect(search.getByText("Searching…")).toHaveCount(0);
    await expect(search.getByText(/No saved notes matched/)).toHaveCount(0);
    await search.getByRole("button", { name: note.title }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(note.title);
  });

  test("shows word matches while typing and adds meaning-based results after a pause", async ({
    page,
  }) => {
    await serveNotes(page, [[{ ...serverNote, title: "Atlas" }, `"${firstId}:1"`]]);
    const requests: Array<{ query: string; mode?: string }> = [];
    let releaseFull!: () => void;
    const fullGate = new Promise<void>((resolve) => {
      releaseFull = resolve;
    });
    await page.route("**/api/note-search", async (route) => {
      const body = route.request().postDataJSON() as { query: string; mode?: string };
      requests.push(body);
      const instant = body.mode === "instant";
      if (!instant) await fullGate;
      return route.fulfill({
        json: {
          candidates: [
            {
              text: instant ? "Atlas launch is on Friday." : "Atlas launch and the demo plan.",
              score: instant ? null : 0.2,
              match: instant ? "lexical" : "both",
              source: {
                kind: "markdown",
                noteId: firstId,
                version: `"${firstId}:1"`,
                startOffset: 0,
                endOffset: 13,
                headingPath: [],
              },
            },
          ],
          semantic: instant ? "skipped" : "included",
          coverage: { ready: 1, pending: 0, failed: 0 },
        },
      });
    });
    await page.goto("/");
    const search = await openSearch(page);
    let refreshes = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/api/notes")) refreshes++;
    });
    await search.getByLabel("Search saved notes").pressSequentially("atl");
    // No click and no Enter: the word match appears while typing.
    await expect(search.getByText("Atlas launch is on Friday.")).toBeVisible();
    expect(requests[0]).toEqual({ query: "atl", mode: "instant" });
    await expect.poll(() => requests.length).toBe(2);
    releaseFull();
    // A low similarity score never hides a passage that contains the typed word.
    await expect(search.getByText("Atlas launch and the demo plan.")).toBeVisible();
    expect(refreshes).toBe(0);
    expect(requests.at(-1)).toEqual({ query: "atl", mode: "full" });
    expect(requests.filter((request) => request.mode === "full")).toHaveLength(1);
  });

  const typedCandidate = (text: string, match: "lexical" | "semantic" | "both") => ({
    text,
    score: match === "lexical" ? null : 0.8,
    match,
    source: {
      kind: "markdown",
      noteId: firstId,
      version: `"${firstId}:1"`,
      startOffset: 0,
      endOffset: 13,
      headingPath: [],
    },
  });
  const isSearch = (query: string, mode: "instant" | "full") => (response: Response) =>
    response.url().endsWith("/api/note-search") &&
    response.request().postDataJSON().query === query &&
    response.request().postDataJSON().mode === mode;

  for (const scenario of [
    "typing",
    "Enter",
    "full first",
    "full fails first",
    "leave search",
  ] as const) {
    test(`keeps word matches responsive during a slow search: ${scenario}`, async ({
      page,
    }, testInfo) => {
      await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
      if (scenario === "Enter") await page.setViewportSize({ width: 390, height: 844 });
      const requests: string[] = [];
      const word = "Atlas word result.";
      const ranked = "Atlas ranked result.";
      let releaseWords!: () => void;
      let releaseRanked!: () => void;
      const words = new Promise<void>((resolve) => {
        releaseWords = resolve;
      });
      const full = new Promise<void>((resolve) => {
        releaseRanked = resolve;
      });
      await page.route("**/api/note-search", async (route) => {
        const { mode } = route.request().postDataJSON();
        requests.push(mode);
        const instant = mode === "instant";
        await (instant ? words : full);
        if (!instant && scenario === "full fails first") {
          return route.fulfill({
            status: 429,
            headers: { "Retry-After": "30" },
            json: { error: { code: "RATE_LIMITED", message: "Too many search requests." } },
          });
        }
        await route.fulfill({
          json: {
            candidates: [
              instant ? typedCandidate(word, "lexical") : typedCandidate(ranked, "both"),
            ],
            semantic: instant ? "skipped" : "included",
            coverage: { ready: 1, pending: 0, failed: 0 },
          },
        });
      });

      await page.goto("/");
      const search = await openSearch(page);
      const input = search.getByRole("searchbox");
      await input.fill("atlas");
      if (scenario === "Enter") await input.press("Enter");
      await expect.poll(() => requests.includes("full")).toBe(true);

      if (scenario === "leave search") {
        await closeSearch(page);
        const responses = Promise.all([
          page.waitForResponse(isSearch("atlas", "instant")),
          page.waitForResponse(isSearch("atlas", "full")),
        ]);
        releaseWords();
        releaseRanked();
        await Promise.all((await responses).map((response) => response.finished()));
        await openSearch(page);
        await expect(input).toHaveValue("atlas");
        await expect(search.getByRole("list", { name: "Search results" })).toHaveCount(0);
        return;
      }
      if (scenario === "full fails first") {
        releaseRanked();
        await expect(search.getByRole("alert")).toContainText("Search rate limit");
        releaseWords();
        await expect(search.getByText(word)).toBeVisible();
        await expect(search.getByRole("alert")).toBeVisible();
        return;
      }
      if (scenario === "full first") {
        releaseRanked();
        await expect(search.getByText(ranked)).toBeVisible();
        const late = page.waitForResponse(isSearch("atlas", "instant"));
        releaseWords();
        await (await late).finished();
        await page.evaluate(
          "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
        );
      } else {
        // Neither a slow first response nor Enter should make word matches wait for the provider.
        releaseWords();
        await expect(search.getByText(word)).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("search-word-result.png") });
        await input.press("Enter");
        releaseRanked();
      }
      await expect(search.getByText(ranked)).toBeVisible();
      await expect(search.getByText(word)).toHaveCount(0);
      expect(requests.sort()).toEqual(["full", "instant"]);
    });
  }

  test("waits for the meaning-based search before saying no note contains the words", async ({
    page,
  }, testInfo) => {
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    let releaseFull!: () => void;
    const fullGate = new Promise<void>((resolve) => {
      releaseFull = resolve;
    });
    await page.route("**/api/note-search", async (route) => {
      const instant = route.request().postDataJSON().mode === "instant";
      if (!instant) await fullGate;
      return route.fulfill({
        json: {
          candidates: instant ? [] : [typedCandidate("The review moved to Thursday.", "semantic")],
          semantic: instant ? "skipped" : "included",
          coverage: { ready: 1, pending: 0, failed: 0 },
        },
      });
    });
    await page.goto("/");
    const search = await openSearch(page);
    const instantAnswered = page.waitForResponse(isSearch("when is the review", "instant"));
    await search.getByLabel("Search saved notes").pressSequentially("when is the review");
    await instantAnswered;
    // No word matched, but the meaning-based search has not answered yet.
    await expect(search.getByText("Searching…")).toBeVisible();
    await expect(search.getByText(/No notes contain/)).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("search-awaiting-full.png") });
    releaseFull();
    await expect(search.getByText("The review moved to Thursday.")).toBeVisible();
    await expect(search.getByText("Searching…")).toHaveCount(0);
  });

  test("reports a failed meaning-based search while typing and keeps the word matches", async ({
    page,
  }, testInfo) => {
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    let fullFails = true;
    let releaseDemo!: () => void;
    const demoGate = new Promise<void>((resolve) => {
      releaseDemo = resolve;
    });
    await page.route("**/api/note-search", async (route) => {
      const { query, mode } = route.request().postDataJSON() as { query: string; mode?: string };
      const limited = {
        status: 429,
        headers: { "Retry-After": "30" },
        json: { error: { code: "RATE_LIMITED", message: "Too many search requests." } },
      };
      if (mode === "instant") {
        // A typing search over its budget is skipped silently; the full search follows.
        if (query === "atlas demo") return route.fulfill(limited);
        return route.fulfill({
          json: {
            candidates: [typedCandidate("Atlas launch is on Friday.", "lexical")],
            semantic: "skipped",
            coverage: { ready: 1, pending: 0, failed: 0 },
          },
        });
      }
      if (query === "atlas demo") await demoGate;
      else if (fullFails) return route.fulfill(limited);
      return route.fulfill({
        json: {
          candidates: [
            typedCandidate(
              query === "atlas demo" ? "The demo follows the launch." : "Atlas launch and plan.",
              "both",
            ),
          ],
          semantic: "included",
          coverage: { ready: 1, pending: 0, failed: 0 },
        },
      });
    });
    await page.goto("/");
    const search = await openSearch(page);
    const input = search.getByLabel("Search saved notes");
    await input.pressSequentially("atlas");
    await expect(search.getByRole("alert")).toHaveText(
      "Search rate limit reached. Wait a moment and retry your search.",
    );
    await expect(search.getByText("Atlas launch is on Friday.")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("search-background-failure.png") });

    fullFails = false;
    await search.getByRole("button", { name: "Retry search", exact: true }).click();
    await expect(search.getByText("Atlas launch and plan.")).toBeVisible();
    await expect(search.getByRole("alert")).toHaveCount(0);

    const instantLimited = page.waitForResponse(isSearch("atlas demo", "instant"));
    await input.fill("atlas demo");
    await instantLimited;
    await expect(search.getByRole("alert")).toHaveCount(0);
    await expect(search.getByText("Atlas launch and plan.")).toBeVisible();
    releaseDemo();
    await expect(search.getByText("The demo follows the launch.")).toBeVisible();
  });

  test("drops a search scheduled while typing when requests pause", async ({ page }) => {
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    const searches: Array<{ query: string; mode?: string }> = [];
    await page.route("**/api/note-search", (route) => {
      searches.push(route.request().postDataJSON());
      return route.fulfill({
        json: {
          candidates: [],
          semantic: "included",
          coverage: { ready: 1, pending: 0, failed: 0 },
        },
      });
    });
    let holdSession = false;
    let releaseSession!: () => void;
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    await page.route("**/api/auth/session", async (route) => {
      if (holdSession) await sessionGate;
      return route.fulfill({ json: { user: browserUser } });
    });
    const start = new Date("2026-12-12T09:00:00.000Z");
    await page.clock.install({ time: start });
    await page.goto("/");
    const search = await openSearch(page);
    const input = search.getByLabel("Search saved notes");
    await expect(input).toBeEnabled();
    // Freeze timers so the typing searches stay scheduled while the session is rechecked.
    await page.clock.pauseAt(new Date(start.getTime() + 20_000));
    await input.pressSequentially("budget");
    holdSession = true;
    await page.evaluate("window.dispatchEvent(new Event('focus'))");
    await expect(input).toBeDisabled();
    releaseSession();
    await expect(input).toBeEnabled();
    await page.clock.runFor(1_000);
    expect(searches).toEqual([]);
    const submitted = Promise.all([
      page.waitForResponse(isSearch("budget", "instant")),
      page.waitForResponse(isSearch("budget", "full")),
    ]);
    await input.press("Enter");
    await submitted;
    expect(searches).toHaveLength(2);
  });

  test("drops a search failure once the query changes", async ({ page }) => {
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    await page.route("**/api/note-search", async (route) => {
      if (route.request().postDataJSON().query === "atlas") await firstGate;
      return route.fulfill({
        status: 429,
        headers: { "Retry-After": "30" },
        json: { error: { code: "RATE_LIMITED", message: "Too many search requests." } },
      });
    });
    const start = new Date("2026-12-12T09:00:00.000Z");
    await page.clock.install({ time: start });
    await page.goto("/");
    const search = await openSearch(page);
    const input = search.getByLabel("Search saved notes");
    await expect(input).toBeEnabled();
    // Frozen timers keep the edited query's typing searches from starting.
    await page.clock.pauseAt(new Date(start.getTime() + 20_000));
    await input.fill("atlas");
    await input.press("Enter");
    await expect(search.getByText("Searching…")).toBeVisible();
    await input.fill("atlas demo");
    releaseFirst();
    await expect(search.getByText("Searching…")).toHaveCount(0);
    await expect(search.getByRole("alert")).toHaveCount(0);

    await input.press("Enter");
    await expect(search.getByRole("alert")).toBeVisible();
    await input.fill("atlas demo plan");
    await expect(search.getByRole("alert")).toHaveCount(0);
  });

  test("distinguishes no-match, index-updating, index-failed, and request failure with retry and race protection", async ({
    page,
  }) => {
    await serveNotes(page, [[serverNote, '"v1"']]);

    let mode: "updating" | "index-failed" | "request-error" | "no-match" | "race" = "updating";
    let resolveSlowQuery!: () => void;
    const slowQueryGate = new Promise<void>((resolve) => {
      resolveSlowQuery = resolve;
    });

    const weakCandidates = [
      {
        text: serverNote.content,
        score: 0.19,
        match: "semantic",
        source: {
          kind: "markdown",
          noteId: firstId,
          version: '"v1"',
          headingPath: [],
          startOffset: 0,
          endOffset: serverNote.content.length,
        },
      },
    ];
    await page.route("**/api/note-search", async (route) => {
      const body = route.request().postDataJSON() as { query: string };
      if (mode === "updating") {
        return route.fulfill({
          json: {
            candidates: weakCandidates,
            semantic: "included",
            coverage: { ready: 0, pending: 2, failed: 0 },
          },
        });
      }
      if (mode === "index-failed") {
        return route.fulfill({
          json: {
            candidates: weakCandidates,
            semantic: "included",
            coverage: { ready: 1, pending: 0, failed: 1 },
          },
        });
      }
      if (mode === "request-error") {
        return route.fulfill({
          status: 503,
          json: {
            error: {
              code: "SERVICE_UNAVAILABLE",
              message: "Search embedding is unavailable.",
            },
          },
        });
      }
      if (mode === "no-match") {
        return route.fulfill({
          json: {
            candidates: [],
            semantic: "included",
            coverage: { ready: 2, pending: 0, failed: 0 },
          },
        });
      }
      if (body.query === "older query") {
        await slowQueryGate;
        return route.fulfill({
          json: {
            candidates: [
              {
                text: "Stale older query passage that must never replace newer results.",
                score: 0.95,
                match: "semantic",
                source: {
                  kind: "block",
                  noteId: firstId,
                  version: '"v1"',
                  blockId: "old-block",
                  headingPath: [],
                },
              },
            ],
            semantic: "included",
            coverage: { ready: 1, pending: 0, failed: 0 },
          },
        });
      }
      return route.fulfill({
        json: {
          candidates: [
            {
              text: "Current query passage wins over older in-flight response.",
              score: 0.91,
              match: "semantic",
              source: {
                kind: "block",
                noteId: firstId,
                version: '"v1"',
                blockId: "current-block",
                headingPath: [],
              },
            },
          ],
          semantic: "included",
          coverage: { ready: 1, pending: 0, failed: 0 },
        },
      });
    });

    await page.goto("/");
    const searchRegion = await openSearch(page);
    const searchInput = searchRegion.getByLabel("Search saved notes");

    await searchInput.fill("preserved query");
    await searchRegion.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      searchRegion.getByText("Search index is still updating (2 notes pending)."),
    ).toBeVisible();
    await expect(searchInput).toHaveValue("preserved query");

    mode = "index-failed";
    await searchRegion.getByRole("button", { name: "Retry search", exact: true }).click();
    await expect(searchRegion.getByText(/Search index failed for 1 note/)).toBeVisible();
    await expect(searchInput).toHaveValue("preserved query");

    mode = "request-error";
    await searchRegion.getByRole("button", { name: "Retry search", exact: true }).click();
    await expect(searchRegion.getByRole("alert")).toContainText(
      "Search could not be completed. Your query is preserved so you can retry.",
    );
    await expect(searchInput).toHaveValue("preserved query");

    mode = "no-match";
    await searchRegion.getByRole("button", { name: "Retry search", exact: true }).click();
    await expect(searchRegion.getByText('No saved notes matched "preserved query".')).toBeVisible();

    mode = "race";
    await searchInput.fill("older query");
    await searchRegion.getByRole("button", { name: "Search", exact: true }).click();
    await searchInput.fill("newer query");
    await searchRegion.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      searchRegion.getByText("Current query passage wins over older in-flight response."),
    ).toBeVisible();
    const oldResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/note-search") &&
        response.request().postDataJSON().query === "older query",
    );
    resolveSlowQuery();
    await (await oldResponse).finished();
    await page.evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    await expect(
      searchRegion.getByText("Current query passage wins over older in-flight response."),
    ).toBeVisible();
    await expect(
      searchRegion.getByText("Stale older query passage that must never replace newer results."),
    ).toHaveCount(0);
  });
});

test.describe("saved conversations and chat history", () => {
  const convOneId = "ca100001-1234-4000-8000-000000000001";
  const convTwoId = "ca100001-1234-4000-8000-000000000002";
  const convOlderId = "ca100001-1234-4000-8000-000000000003";
  const deletedNoteId = "fa100001-1234-4000-8000-000000000099";

  /** Mirrors the label ChatWorkspace renders, so list controls are selected by role name. */
  function conversationLabel(id: string, createdAt: string) {
    return formatConversationLabel({ id, queuePaused: false, createdAt, updatedAt: createdAt });
  }

  const convOneLabel = conversationLabel(convOneId, "2026-10-28T10:00:00.000Z");
  const convTwoLabel = conversationLabel(convTwoId, "2026-10-28T09:00:00.000Z");
  const convOlderLabel = conversationLabel(convOlderId, "2026-10-27T08:00:00.000Z");

  /** Anchors the label so the row's "Delete ..." control cannot also match. */
  function conversationName(label: string) {
    return new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
  }

  test("loads bounded conversation list, reopens persisted history, cites sources, and preserves deleted-source, incomplete-answer, and paused-queue states", async ({
    page,
  }) => {
    const richNote: Note = {
      id: firstId,
      title: "Architecture Runbook",
      content: {
        format: "blocknote",
        schemaVersion: 1,
        blocks: [
          {
            id: "heading-1",
            type: "heading",
            props: {
              backgroundColor: "default",
              textColor: "default",
              textAlignment: "left",
              level: 2,
            },
            content: [{ type: "text", text: "Storage Guarantees", styles: {} }],
            children: [],
          },
          {
            id: "cited-block",
            type: "paragraph",
            props: {
              backgroundColor: "default",
              textColor: "default",
              textAlignment: "left",
            },
            content: [
              {
                type: "text",
                text: "All conversation turns persist in PostgreSQL with revision-bound citations.",
                styles: {},
              },
            ],
            children: [],
          },
        ],
      },
      createdAt: "2026-10-28T09:00:00.000Z",
      updatedAt: "2026-10-28T09:00:00.000Z",
    };

    await serveNotes(page, [[richNote, '"1"']]);

    let listMode: "fail" | "ready" = "fail";
    let resumeCalls = 0;
    let queuePaused = true;

    await page.route(
      (url) => url.pathname.startsWith("/api/conversations"),
      async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/conversations" && route.request().method() === "GET") {
          expect(url.searchParams.get("limit")).toBe("50");
          if (listMode === "fail") {
            return route.fulfill({
              status: 503,
              json: { error: { code: "UNAVAILABLE", message: "Database unavailable" } },
            });
          }
          if (url.searchParams.get("cursor") === "cursor_page_2") {
            return route.fulfill({
              json: {
                conversations: [
                  {
                    id: convOlderId,
                    queuePaused: false,
                    createdAt: "2026-10-27T08:00:00.000Z",
                    updatedAt: "2026-10-27T08:05:00.000Z",
                  },
                ],
                nextCursor: null,
              },
            });
          }
          return route.fulfill({
            json: {
              conversations: [
                {
                  id: convOneId,
                  queuePaused,
                  createdAt: "2026-10-28T10:00:00.000Z",
                  updatedAt: "2026-10-28T10:05:00.000Z",
                },
              ],
              nextCursor: "cursor_page_2",
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convOneId}` &&
          route.request().method() === "GET"
        ) {
          return route.fulfill({
            json: {
              conversation: {
                id: convOneId,
                queuePaused,
                createdAt: "2026-10-28T10:00:00.000Z",
                updatedAt: "2026-10-28T10:05:00.000Z",
              },
              activeTurn: null,
              recovery: queuePaused
                ? {
                    turnId: "ca200001-1234-4000-8000-000000000004",
                    reason: "history_unavailable",
                  }
                : null,
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convOneId}/messages` &&
          route.request().method() === "GET"
        ) {
          return route.fulfill({
            json: {
              messages: [
                {
                  id: "ca200001-1234-4000-8000-000000000001",
                  sequence: 1,
                  role: "user",
                  text: "How are conversation citations stored?",
                  deliveryPolicy: "queue",
                  createdAt: "2026-10-28T10:00:00.000Z",
                },
                {
                  id: "ca200001-1234-4000-8000-000000000002",
                  sequence: 2,
                  role: "assistant",
                  turnId: "ca300001-1234-4000-8000-000000000001",
                  text: "Turns persist in PostgreSQL with revision-bound citations.",
                  status: "completed",
                  reason: null,
                  inputIds: ["ca200001-1234-4000-8000-000000000001"],
                  citations: [
                    {
                      source: {
                        kind: "block",
                        noteId: firstId,
                        version: '"1"',
                        blockId: "cited-block",
                        headingPath: ["Storage Guarantees"],
                      },
                      excerpt:
                        "All conversation turns persist in PostgreSQL with revision-bound citations.",
                      stale: false,
                      deleted: false,
                    },
                    {
                      source: {
                        kind: "block",
                        noteId: deletedNoteId,
                        version: '"1"',
                        blockId: "deleted-block",
                        headingPath: ["Legacy Appendix"],
                      },
                      excerpt: null,
                      stale: false,
                      deleted: true,
                    },
                  ],
                  createdAt: "2026-10-28T10:01:00.000Z",
                },
                {
                  id: "ca200001-1234-4000-8000-000000000003",
                  sequence: 3,
                  role: "assistant",
                  turnId: "ca300001-1234-4000-8000-000000000002",
                  text: "Partial cancelled draft that was stopped early.",
                  status: "incomplete",
                  reason: "cancelled",
                  inputIds: ["ca200001-1234-4000-8000-000000000001"],
                  citations: [],
                  createdAt: "2026-10-28T10:02:00.000Z",
                },
                {
                  id: "ca200001-1234-4000-8000-000000000004",
                  sequence: 4,
                  role: "assistant",
                  turnId: "ca300001-1234-4000-8000-000000000003",
                  text: "",
                  status: "incomplete",
                  reason: "failed",
                  inputIds: ["ca200001-1234-4000-8000-000000000001"],
                  citations: [],
                  createdAt: "2026-10-28T10:03:00.000Z",
                },
                {
                  id: "ca200001-1234-4000-8000-000000000005",
                  sequence: 5,
                  role: "user",
                  text: "Pending follow-up question while queue is paused",
                  deliveryPolicy: "queue",
                  createdAt: "2026-10-28T10:04:00.000Z",
                },
              ],
              nextCursor: null,
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convOneId}/resume` &&
          route.request().method() === "POST"
        ) {
          resumeCalls += 1;
          queuePaused = false;
          return route.fulfill({
            json: {
              conversation: {
                id: convOneId,
                queuePaused: false,
                createdAt: "2026-10-28T10:00:00.000Z",
                updatedAt: "2026-10-28T10:06:00.000Z",
              },
              activeTurn: null,
              recovery: null,
            },
          });
        }

        return route.fallback();
      },
    );

    await page.goto("/");
    const chatRegion = await openChat(page);
    const savedChats = await setHistoryOpen(chatRegion, true);
    await expect(savedChats.getByRole("alert")).toContainText(
      "Could not load saved conversations. Check your connection and try again.",
    );

    listMode = "ready";
    await savedChats
      .getByRole("button", { name: "Retry loading conversations", exact: true })
      .click();
    await expect(
      savedChats.getByRole("button", { name: conversationName(convOneLabel) }),
    ).toBeVisible();

    await savedChats.getByRole("button", { name: "Load older conversations", exact: true }).click();
    await expect(
      savedChats.getByRole("button", { name: conversationName(convOlderLabel) }),
    ).toBeVisible();

    await savedChats.getByRole("button", { name: conversationName(convOneLabel) }).click();
    await expect(
      chatRegion.getByText("Turns persist in PostgreSQL with revision-bound citations.", {
        exact: true,
      }),
    ).toBeVisible();
    expect(resumeCalls).toBe(0);

    await expect(chatRegion.getByText("Supported answer")).toBeVisible();
    await expect(chatRegion.getByText("Incomplete (cancelled)")).toBeVisible();
    await expect(chatRegion.getByText("Incomplete (failed)")).toBeVisible();
    await expect(chatRegion.getByText("Deleted source")).toBeVisible();
    await expect(
      chatRegion.getByText("Source note was deleted; stored excerpt was removed."),
    ).toBeVisible();

    // Open live citation source and verify cited block is highlighted and visible.
    const openSourceButtons = chatRegion.getByRole("button", { name: "Open source", exact: true });
    await openSourceButtons.first().click();
    const citedBlock = page.locator('[data-node-type="blockContainer"][data-id="cited-block"]');
    await expect(citedBlock).toHaveAttribute("data-cited-block", "true");
    await expect(citedBlock).toBeInViewport();

    // A deleted citation source has nothing to open.
    await openSourceButtons.nth(1).click();
    await expect(page.getByRole("region", { name: "Opened source" })).toHaveCount(0);

    // Explicit Resume queue action resumes the paused queue.
    await chatRegion.getByRole("button", { name: "Resume queue", exact: true }).click();
    expect(resumeCalls).toBe(1);
    await expect(chatRegion.getByRole("button", { name: "Resume queue", exact: true })).toHaveCount(
      0,
    );
  });

  test("loads the newest page when a running answer completes in a long conversation", async ({
    page,
  }) => {
    await serveNotes(page, [[serverNote]]);

    const history = Array.from({ length: 50 }, (_, index) => ({
      id: `ca200001-1234-4000-8000-${String(index + 1).padStart(12, "0")}`,
      sequence: index + 1,
      role: "user" as const,
      text: `Question ${index + 1}`,
      deliveryPolicy: "queue" as const,
      createdAt: "2026-10-28T10:00:00.000Z",
    }));
    const answer = {
      id: "ca200001-1234-4000-8000-000000000051",
      sequence: 51,
      role: "assistant" as const,
      turnId: "ca300001-1234-4000-8000-000000000051",
      text: "Final grounded answer.",
      status: "completed" as const,
      reason: null,
      inputIds: [history[0].id],
      citations: [],
      createdAt: "2026-10-28T10:06:00.000Z",
    };
    let turnRunning = true;

    await page.route(
      (url) => url.pathname.startsWith("/api/conversations"),
      async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/conversations" && route.request().method() === "GET") {
          return route.fulfill({
            json: {
              conversations: [
                {
                  id: convOneId,
                  queuePaused: false,
                  createdAt: "2026-10-28T10:00:00.000Z",
                  updatedAt: "2026-10-28T10:05:00.000Z",
                },
              ],
              nextCursor: null,
            },
          });
        }
        if (
          url.pathname === `/api/conversations/${convOneId}` &&
          route.request().method() === "GET"
        ) {
          return route.fulfill({
            json: {
              conversation: {
                id: convOneId,
                queuePaused: false,
                createdAt: "2026-10-28T10:00:00.000Z",
                updatedAt: "2026-10-28T10:05:00.000Z",
              },
              activeTurn: turnRunning
                ? {
                    id: "ca300001-1234-4000-8000-000000000051",
                    status: "running",
                    text: "Searching notes and preparing a grounded answer...",
                    checkpointVersion: 1,
                    inputIds: [history[0].id],
                  }
                : null,
              recovery: null,
            },
          });
        }
        if (
          url.pathname === `/api/conversations/${convOneId}/messages` &&
          route.request().method() === "GET"
        ) {
          const cursor = url.searchParams.get("cursor");
          if (cursor === "50") {
            return route.fulfill({
              json: { messages: turnRunning ? [] : [answer], nextCursor: null },
            });
          }
          return route.fulfill({ json: { messages: history, nextCursor: "50" } });
        }
        return route.fallback();
      },
    );

    await page.goto("/");
    const chatRegion = await openChat(page);
    const savedChats = await setHistoryOpen(chatRegion, true);
    await savedChats.getByRole("button", { name: conversationName(convOneLabel) }).click();
    await expect(chatRegion.getByText("Question 50")).toBeVisible();
    await expect(
      chatRegion.getByRole("button", { name: "Load more messages", exact: true }),
    ).toHaveCount(0);
    await expect(chatRegion.getByText("Final grounded answer.")).toHaveCount(0);
    await expect(
      chatRegion.getByRole("button", { name: "Stop answer", exact: true }),
    ).toBeVisible();

    // The answer is published after the first page, so the terminal refresh has to
    // page forward past the loaded history before it can display it.
    turnRunning = false;
    await expect(chatRegion.getByText("Final grounded answer.")).toBeVisible({ timeout: 10_000 });
    await expect(chatRegion.getByRole("button", { name: "Stop answer", exact: true })).toHaveCount(
      0,
    );
    await expect(
      chatRegion.getByRole("button", { name: "Load more messages", exact: true }),
    ).toHaveCount(0);
  });

  test("protects unsent messages when switching conversations and prevents stale or missing reads from displaying cached messages", async ({
    page,
  }) => {
    await serveNotes(page, [[serverNote]]);

    let resolveSlowFirstRead: () => void = () => {};
    let markSlowFirstStarted: () => void = () => {};
    let slowFirstMode = false;
    let missingSecondMode = false;

    await page.route(
      (url) => url.pathname.startsWith("/api/conversations"),
      async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/conversations" && route.request().method() === "GET") {
          return route.fulfill({
            json: {
              conversations: [
                {
                  id: convOneId,
                  queuePaused: false,
                  createdAt: "2026-10-28T10:00:00.000Z",
                  updatedAt: "2026-10-28T10:05:00.000Z",
                },
                {
                  id: convTwoId,
                  queuePaused: false,
                  createdAt: "2026-10-28T09:00:00.000Z",
                  updatedAt: "2026-10-28T09:05:00.000Z",
                },
              ],
              nextCursor: null,
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convOneId}` &&
          route.request().method() === "GET"
        ) {
          if (slowFirstMode) {
            const gate = new Promise<void>((resolve) => {
              resolveSlowFirstRead = resolve;
            });
            markSlowFirstStarted();
            await gate;
          }
          return route.fulfill({
            json: {
              conversation: {
                id: convOneId,
                queuePaused: false,
                createdAt: "2026-10-28T10:00:00.000Z",
                updatedAt: "2026-10-28T10:05:00.000Z",
              },
              activeTurn: null,
              recovery: null,
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convOneId}/messages` &&
          route.request().method() === "GET"
        ) {
          return route.fulfill({
            json: {
              messages: [
                {
                  id: "ca200001-1234-4000-8000-000000000011",
                  sequence: 1,
                  role: "user",
                  text: "Unique message from First thread",
                  deliveryPolicy: "queue",
                  createdAt: "2026-10-28T10:00:00.000Z",
                },
              ],
              nextCursor: null,
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convTwoId}` &&
          route.request().method() === "GET"
        ) {
          if (missingSecondMode) {
            return route.fulfill({
              status: 404,
              json: { error: { code: "NOT_FOUND", message: "Conversation not found" } },
            });
          }
          return route.fulfill({
            json: {
              conversation: {
                id: convTwoId,
                queuePaused: false,
                createdAt: "2026-10-28T09:00:00.000Z",
                updatedAt: "2026-10-28T09:05:00.000Z",
              },
              activeTurn: null,
              recovery: null,
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convTwoId}/messages` &&
          route.request().method() === "GET"
        ) {
          if (missingSecondMode) {
            return route.fulfill({
              status: 404,
              json: { error: { code: "NOT_FOUND", message: "Conversation not found" } },
            });
          }
          return route.fulfill({
            json: {
              messages: [
                {
                  id: "ca200001-1234-4000-8000-000000000022",
                  sequence: 1,
                  role: "user",
                  text: "Unique message from Second thread",
                  deliveryPolicy: "queue",
                  createdAt: "2026-10-28T09:00:00.000Z",
                },
              ],
              nextCursor: null,
            },
          });
        }

        return route.fallback();
      },
    );

    await page.goto("/");
    const chatRegion = await openChat(page);
    const savedChats = await setHistoryOpen(chatRegion, true);
    await savedChats.getByRole("button", { name: conversationName(convOneLabel) }).click();
    await expect(
      chatRegion
        .getByRole("list", { name: "Conversation messages" })
        .getByText("Unique message from First thread"),
    ).toBeVisible();

    // Type an unsent message and attempt to switch to Second thread.
    const messageInput = chatRegion.getByRole("textbox", { name: "Message", exact: true });
    await messageInput.fill("Unsent draft for First thread");
    await setHistoryOpen(chatRegion, true);
    await savedChats.getByRole("button", { name: conversationName(convTwoLabel) }).click();

    const discardDialog = page.getByRole("alertdialog", { name: "Discard unsent message?" });
    await expect(discardDialog).toBeVisible();
    await discardDialog.getByRole("button", { name: "Keep message", exact: true }).click();
    await setHistoryOpen(chatRegion, false);
    await expect(messageInput).toHaveValue("Unsent draft for First thread");
    await expect(
      chatRegion
        .getByRole("list", { name: "Conversation messages" })
        .getByText("Unique message from First thread"),
    ).toBeVisible();

    // Explicitly discard unsent message to switch to Second thread.
    await setHistoryOpen(chatRegion, true);
    await savedChats.getByRole("button", { name: conversationName(convTwoLabel) }).click();
    await discardDialog.getByRole("button", { name: "Discard message", exact: true }).click();
    await expect(messageInput).toHaveValue("");
    await expect(
      chatRegion
        .getByRole("list", { name: "Conversation messages" })
        .getByText("Unique message from Second thread"),
    ).toBeVisible();
    await expect(
      chatRegion
        .getByRole("list", { name: "Conversation messages" })
        .getByText("Unique message from First thread"),
    ).toHaveCount(0);

    // A slow read keeps the workspace busy: no other conversation can be selected
    // while it is pending, so its late response cannot replace a newer selection.
    slowFirstMode = true;
    const slowFirstStarted = new Promise<void>((resolve) => {
      markSlowFirstStarted = resolve;
    });
    await setHistoryOpen(chatRegion, true);
    await savedChats.getByRole("button", { name: conversationName(convOneLabel) }).click();
    await slowFirstStarted;
    await setHistoryOpen(chatRegion, true);
    await expect(
      savedChats.getByRole("button", { name: conversationName(convTwoLabel) }),
    ).toBeDisabled();
    resolveSlowFirstRead();
    await setHistoryOpen(chatRegion, false);
    await expect(
      chatRegion
        .getByRole("list", { name: "Conversation messages" })
        .getByText("Unique message from First thread"),
    ).toBeVisible();
    slowFirstMode = false;

    // Now make Second thread missing (404) and click it: First thread's messages must clear immediately.
    missingSecondMode = true;
    await setHistoryOpen(chatRegion, true);
    await savedChats.getByRole("button", { name: conversationName(convTwoLabel) }).click();
    await expect(chatRegion.getByRole("alert")).toContainText(
      "This conversation is no longer available.",
    );
    await expect(
      chatRegion
        .getByRole("list", { name: "Conversation messages" })
        .getByText("Unique message from First thread"),
    ).toHaveCount(0);
    await setHistoryOpen(chatRegion, true);
    await expect(
      savedChats.getByRole("button", { name: conversationName(convTwoLabel) }),
    ).toHaveCount(0);
  });

  test("confirms conversation deletion, retains failed deletions for retry, fences active conversation deletion, and clears private history on account switch", async ({
    page,
  }) => {
    await serveNotes(page, [[serverNote]]);

    let currentSessionUser = browserUser;
    let failDeleteOnce = true;
    let deletedIds = new Set<string>();
    let holdAliceDetail = false;
    let releaseAliceDetail: () => void = () => {};
    let markAliceDetailStarted: () => void = () => {};

    await page.route("**/api/auth/session", (route) =>
      route.fulfill({ json: { user: currentSessionUser } }),
    );

    await page.route(
      (url) => url.pathname.startsWith("/api/conversations"),
      async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/conversations" && route.request().method() === "GET") {
          if (currentSessionUser.id !== "user_alice") {
            return route.fulfill({ json: { conversations: [], nextCursor: null } });
          }
          const all = [
            {
              id: convOneId,
              queuePaused: false,
              createdAt: "2026-10-28T10:00:00.000Z",
              updatedAt: "2026-10-28T10:05:00.000Z",
            },
            {
              id: convTwoId,
              queuePaused: false,
              createdAt: "2026-10-28T09:00:00.000Z",
              updatedAt: "2026-10-28T09:05:00.000Z",
            },
          ].filter((item) => !deletedIds.has(item.id));
          return route.fulfill({ json: { conversations: all, nextCursor: null } });
        }

        if (
          url.pathname === `/api/conversations/${convTwoId}` &&
          route.request().method() === "GET"
        ) {
          return route.fulfill({
            json: {
              conversation: {
                id: convTwoId,
                queuePaused: false,
                createdAt: "2026-10-28T09:00:00.000Z",
                updatedAt: "2026-10-28T09:05:00.000Z",
              },
              activeTurn: null,
              recovery: null,
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convTwoId}/messages` &&
          route.request().method() === "GET"
        ) {
          return route.fulfill({
            json: {
              messages: [
                {
                  id: "ca200001-1234-4000-8000-000000000099",
                  sequence: 1,
                  role: "user",
                  text: "Message inside Thread to delete",
                  deliveryPolicy: "queue",
                  createdAt: "2026-10-28T09:00:00.000Z",
                },
              ],
              nextCursor: null,
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convTwoId}` &&
          route.request().method() === "DELETE"
        ) {
          if (failDeleteOnce) {
            failDeleteOnce = false;
            return route.fulfill({
              status: 503,
              json: { error: { code: "UNAVAILABLE", message: "Delete failed" } },
            });
          }
          deletedIds.add(convTwoId);
          return route.fulfill({ status: 204 });
        }

        if (
          url.pathname === `/api/conversations/${convOneId}` &&
          route.request().method() === "GET"
        ) {
          if (holdAliceDetail) {
            holdAliceDetail = false;
            const gate = new Promise<void>((resolve) => {
              releaseAliceDetail = resolve;
            });
            markAliceDetailStarted();
            await gate;
          }
          return route.fulfill({
            json: {
              conversation: {
                id: convOneId,
                queuePaused: false,
                createdAt: "2026-10-28T10:00:00.000Z",
                updatedAt: "2026-10-28T10:05:00.000Z",
              },
              activeTurn: null,
              recovery: null,
            },
          });
        }

        if (
          url.pathname === `/api/conversations/${convOneId}/messages` &&
          route.request().method() === "GET"
        ) {
          return route.fulfill({
            json: {
              messages: [
                {
                  id: "ca200001-1234-4000-8000-000000000088",
                  sequence: 1,
                  role: "user",
                  text: "Secret Alice message",
                  deliveryPolicy: "queue",
                  createdAt: "2026-10-28T10:00:00.000Z",
                },
              ],
              nextCursor: null,
            },
          });
        }

        return route.fallback();
      },
    );

    await page.goto("/");
    const chatRegion = await openChat(page);
    const savedChats = await setHistoryOpen(chatRegion, true);
    await savedChats.getByRole("button", { name: conversationName(convTwoLabel) }).click();
    await expect(
      chatRegion
        .getByRole("list", { name: "Conversation messages" })
        .getByText("Message inside Thread to delete"),
    ).toBeVisible();

    // Open delete confirmation and cancel first.
    await setHistoryOpen(chatRegion, true);
    // Row actions appear on hover, as a pointer user would reveal them.
    await savedChats.getByRole("button", { name: conversationName(convTwoLabel) }).hover();
    await savedChats.getByRole("button", { name: `Delete ${convTwoLabel}` }).click();
    const deleteDialog = page.getByRole("alertdialog", { name: "Delete conversation?" });
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole("button", { name: "Keep conversation", exact: true }).click();
    await expect(
      savedChats.getByRole("button", { name: conversationName(convTwoLabel) }),
    ).toBeVisible();

    // Confirm deletion; first attempt fails with 503, retaining the item and exposing Retry delete.
    // Row actions appear on hover, as a pointer user would reveal them.
    await savedChats.getByRole("button", { name: conversationName(convTwoLabel) }).hover();
    await savedChats.getByRole("button", { name: `Delete ${convTwoLabel}` }).click();
    await deleteDialog.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(chatRegion.getByRole("alert")).toContainText(
      "Could not delete conversation. The conversation was retained so you can retry.",
    );
    await expect(
      savedChats.getByRole("button", { name: conversationName(convTwoLabel) }),
    ).toBeVisible();
    await setHistoryOpen(chatRegion, false);
    await expect(
      chatRegion
        .getByRole("list", { name: "Conversation messages" })
        .getByText("Message inside Thread to delete"),
    ).toBeVisible();

    // Retry delete succeeds (204) and clears the active conversation view.
    await chatRegion.getByRole("button", { name: "Retry delete", exact: true }).click();
    await expect(chatRegion.getByText("Conversation deleted.")).toBeVisible();
    await expect(
      chatRegion
        .getByRole("list", { name: "Conversation messages" })
        .getByText("Message inside Thread to delete"),
    ).toHaveCount(0);
    await setHistoryOpen(chatRegion, true);
    await expect(
      savedChats.getByRole("button", { name: conversationName(convTwoLabel) }),
    ).toHaveCount(0);

    // Start a slow read of Alice's thread, then switch accounts while the read is held.
    // Wait for the intercepted request so the gate is armed before the account changes.
    holdAliceDetail = true;
    const aliceDetailStarted = new Promise<void>((resolve) => {
      markAliceDetailStarted = resolve;
    });
    await savedChats.getByRole("button", { name: conversationName(convOneLabel) }).click();
    await aliceDetailStarted;
    currentSessionUser = {
      id: "user_bob",
      email: "bob@example.test",
      firstName: "Bob",
      lastName: null,
    };
    await page.evaluate("window.dispatchEvent(new Event('focus'))");
    await expect(
      page.getByRole("button", { name: "Account, bob@example.test", exact: true }),
    ).toBeVisible();
    releaseAliceDetail();
    await page.evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    // The account switch closes chat; reopen it as Bob.
    await openChat(page);
    await setHistoryOpen(chatRegion, true);
    await expect(
      savedChats.getByText(
        "No saved conversations yet. Start a new conversation to ask about your notes.",
      ),
    ).toBeVisible();
    await expect(chatRegion.getByText("Secret Alice message")).toHaveCount(0);
    await expect(
      savedChats.getByRole("button", { name: conversationName(convOneLabel) }),
    ).toHaveCount(0);
  });
});

test.describe("authorship, source links, and modification dates (#110)", () => {
  const blockParagraph = (id: string, text: string) => ({
    format: "blocknote" as const,
    schemaVersion: 1 as const,
    blocks: [
      {
        id,
        type: "paragraph" as const,
        props: {
          backgroundColor: "default",
          textColor: "default",
          textAlignment: "left" as const,
        },
        content: [{ type: "text" as const, text, styles: {} }],
        children: [],
      },
    ],
  });

  test("saves and reopens Figure 3 examples, navigates explicit links by keyboard, and preserves createdAt on edit", async ({
    page,
  }) => {
    const meetingId = "fa110001-1234-4000-8000-000000000001";
    const createdIds = [
      "fa110001-1234-4000-8000-000000000002",
      "fa110001-1234-4000-8000-000000000003",
    ];
    let nextCreateIndex = 0;
    const versions = new Map<string, number>([[meetingId, 1]]);
    const notesById = new Map<string, Note>([
      [
        meetingId,
        {
          id: meetingId,
          title: "Meeting agenda",
          content: "Agenda items:\n\n- Review milestones\n- Confirm dates",
          createdAt: "2026-11-20T09:00:00.000Z",
          updatedAt: "2026-11-20T09:00:00.000Z",
        },
      ],
    ]);

    const tag = (id: string) => `"${id}:${versions.get(id) ?? 1}"`;

    await page.route("**/api/notes", async (route) => {
      const method = route.request().method();
      if (method === "GET") {
        return route.fulfill({
          json: {
            notes: [...notesById.values()]
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
              .map(toListRow),
          },
        });
      }
      if (method === "POST") {
        const input = createNoteSchema.parse(route.request().postDataJSON());
        const id = createdIds[nextCreateIndex++] ?? crypto.randomUUID();
        const created: Note = { ...input, id, updatedAt: input.createdAt };
        notesById.set(id, created);
        versions.set(id, 1);
        return route.fulfill({ status: 201, json: created, headers: { ETag: tag(id) } });
      }
      return route.fallback();
    });

    await page.route("**/api/notes/*", async (route) => {
      const id = route.request().url().split("/api/notes/")[1] ?? "";
      const existing = notesById.get(id);
      if (!existing) {
        return route.fulfill({
          status: 404,
          json: { error: { code: "NOT_FOUND", message: "Note not found." } },
        });
      }
      if (route.request().method() === "GET") {
        return route.fulfill({ json: existing, headers: { ETag: tag(id) } });
      }
      if (route.request().method() === "PUT") {
        const input = updateNoteSchema.parse(route.request().postDataJSON());
        const updated: Note = {
          ...existing,
          ...input,
          updatedAt: "2026-11-25T16:45:00.000Z",
        };
        notesById.set(id, updated);
        versions.set(id, (versions.get(id) ?? 1) + 1);
        return route.fulfill({ json: updated, headers: { ETag: tag(id) } });
      }
      return route.fallback();
    });

    await page.goto("/");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Meeting agenda",
    );

    // Create "Evaluation checklist" with an explicit link to "Meeting agenda" through the editor UI.
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Evaluation checklist");
    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    await editor.click();
    await page.keyboard.type("Check items from Meeting agenda");
    for (let step = 0; step < "Meeting agenda".length; step++) {
      await page.keyboard.press("Shift+ArrowLeft");
    }
    await page.getByRole("button", { name: "Create link" }).click();
    const meetingLinkUrl = new URL(`/notes/${meetingId}`, page.url()).href;
    await page.locator('input[name="url"]').fill(meetingLinkUrl);
    await page.keyboard.press("Enter");
    await expect(editor.locator(`a[href="${meetingLinkUrl}"]`)).toHaveText("Meeting agenda");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("status")).toHaveText("Saved");

    const checklistId = createdIds[0];
    const savedChecklist = notesById.get(checklistId)!;
    const originalCreatedAt = savedChecklist.createdAt;
    expect(JSON.stringify(savedChecklist.content)).toContain(meetingLinkUrl);

    // A copied note URL opens that note on a fresh load.
    await page.goto(`/notes/${checklistId}`);
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Evaluation checklist",
    );

    // Create unlinked "Open questions".
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Open questions");
    await page.getByRole("textbox", { name: "Note content", exact: true }).click();
    await page.keyboard.type("Which metrics stay frozen?");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("status")).toHaveText("Saved");

    // Reopen "Open questions": user-authored, timestamps visible, no source link.
    await (
      await openNotesList(page)
    )
      .getByRole("button", { name: "Meeting agenda", exact: true })
      .click();
    await (
      await openNotesList(page)
    )
      .getByRole("button", { name: "Open questions", exact: true })
      .click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Open questions",
    );
    await expect(page.getByRole("region", { name: "Note info" })).toHaveCount(0);
    await expect(page.locator(".note-control-row time")).toHaveAttribute("aria-label", /^Edited /);
    const details = await openNoteDetails(page);
    await expect(details).toContainText("User-authored");
    await expect(details).toContainText("Created");
    await expect(details).toContainText("Last edited");
    await expect(details.getByRole("link")).toHaveCount(0);

    // Reopen "Evaluation checklist": authorship stays User-authored and links to "Meeting agenda".
    await (
      await openNotesList(page)
    )
      .getByRole("button", { name: "Evaluation checklist", exact: true })
      .click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Evaluation checklist",
    );
    await openNoteDetails(page);
    await expect(details).toContainText("User-authored");
    const createdTime = details.locator("time").nth(0);
    const updatedTime = details.locator("time").nth(1);
    await expect(createdTime).toHaveAttribute("datetime", originalCreatedAt);
    const sourceLink = details.getByRole("link", { name: "Meeting agenda", exact: true });
    await expect(sourceLink).toBeVisible();

    // Edit "Evaluation checklist" and save: updatedAt advances while createdAt is preserved.
    const checklistEditor = page.getByRole("textbox", { name: "Note content", exact: true });
    await checklistEditor.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" and confirm rubric");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expect(createdTime).toHaveAttribute("datetime", originalCreatedAt);
    await expect(updatedTime).toHaveAttribute("datetime", "2026-11-25T16:45:00.000Z");

    // Reopen once more to confirm persisted timestamps and follow the source link via keyboard.
    await (
      await openNotesList(page)
    )
      .getByRole("button", { name: "Open questions", exact: true })
      .click();
    await (
      await openNotesList(page)
    )
      .getByRole("button", { name: "Evaluation checklist", exact: true })
      .click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Evaluation checklist",
    );
    await openNoteDetails(page);
    await expect(createdTime).toHaveAttribute("datetime", originalCreatedAt);
    await expect(updatedTime).toHaveAttribute("datetime", "2026-11-25T16:45:00.000Z");
    await sourceLink.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Meeting agenda",
    );
    await expect(await openNoteDetails(page)).toContainText("User-authored");
    await expect(details.getByRole("link")).toHaveCount(0);
  });

  test("surfaces Figure 5 authorship, timestamps, and sorting in Search on desktop and mobile", async ({
    page,
  }, testInfo) => {
    const planningId = "fa110002-1234-4000-8000-000000000001";
    const planId = "fa110002-1234-4000-8000-000000000002";
    const planningNote: Note = {
      id: planningId,
      title: "Planning notes",
      content: blockParagraph("p-plan", "Compare retrieval recall across bilingual test queries."),
      createdAt: "2026-11-21T08:00:00.000Z",
      updatedAt: "2026-11-22T10:15:00.000Z",
    };
    const evalPlanNote: Note = {
      id: planId,
      title: "Retrieval evaluation plan",
      origin: {
        sourceNoteId: planningId,
        sourceRevision: 2,
        sources: [],
      },
      content: blockParagraph(
        "p-eval",
        "Measure top-5 recall against frozen queries before staging review.",
      ),
      createdAt: "2026-11-24T16:00:00.000Z",
      updatedAt: "2026-11-24T16:40:00.000Z",
    };

    await serveNotes(page, [
      [planningNote, `"${planningId}:2"`],
      [evalPlanNote, `"${planId}:1"`],
    ]);
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [
            {
              text: "Measure top-5 recall against frozen queries before staging review.",
              score: 0.95,
              match: "semantic",
              source: {
                kind: "block",
                noteId: planId,
                version: `"${planId}:1"`,
                blockId: "p-eval",
                headingPath: ["Evaluation"],
              },
            },
            {
              text: "Compare retrieval recall across bilingual test queries.",
              score: 0.89,
              match: "semantic",
              source: {
                kind: "block",
                noteId: planningId,
                version: `"${planningId}:2"`,
                blockId: "p-plan",
                headingPath: [],
              },
            },
          ].reverse(),
          semantic: "included",
          coverage: { ready: 2, pending: 0, failed: 0 },
        },
      }),
    );

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/");
    const search = await openSearch(page);
    await search.getByLabel("Search saved notes").fill("retrieval recall");
    await search.getByLabel("Search saved notes").press("Enter");

    const planCard = search
      .locator(".note-search-card")
      .filter({ hasText: "Retrieval evaluation plan" });
    const planningCard = search.locator(".note-search-card").filter({ hasText: "Planning notes" });

    await expect(planCard).toContainText("AI-generated");
    await expect(planCard.locator('time[datetime="2026-11-24T16:40:00.000Z"]')).toBeVisible();
    await expect(planCard).toContainText("Measure top-5 recall against frozen queries");
    await expect(planCard.getByRole("link")).toHaveCount(0);
    await expect(planCard.getByTitle("AI-generated")).toBeVisible();
    await expect(planningCard).toContainText("User-authored");
    await expect(planningCard.locator('time[datetime="2026-11-22T10:15:00.000Z"]')).toBeVisible();
    await expect(planningCard).toContainText(
      "Compare retrieval recall across bilingual test queries.",
    );
    await expect(planningCard.getByRole("link")).toHaveCount(0);

    const firstCard = search.locator(".note-search-card").first();
    const sort = search.getByRole("combobox", { name: "Sort matching notes" });
    await expect(firstCard).toContainText("Planning notes");
    await sort.selectOption("recent");
    await expect(firstCard).toContainText("Retrieval evaluation plan");
    await sort.selectOption("relevance");
    await expect(firstCard).toContainText("Planning notes");

    // Open the matching passage in "Retrieval evaluation plan".
    await planCard.getByRole("button", { name: "Open source", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Retrieval evaluation plan",
    );
    const details = await openNoteDetails(page);
    await expect(details).toContainText("AI-generated");
    await expect(details.getByRole("link", { name: "Planning notes", exact: true })).toBeVisible();
    await expect(details).toContainText("Revision 2");
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
    await page.screenshot({
      path: testInfo.outputPath("issue-110-desktop.png"),
      fullPage: true,
    });

    // Follow the separate source link in note details by keyboard.
    await details.getByRole("link", { name: "Planning notes", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Planning notes",
    );
    await expect(await openNoteDetails(page)).toContainText("User-authored");

    // Verify narrow mobile layout without horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    // Details are already visible on desktop. Wait for the mobile-only control before measuring.
    await expect(page.getByRole("button", { name: "Search notes", exact: true })).toBeVisible();
    await expect(details).toBeVisible();
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
    await page.screenshot({
      path: testInfo.outputPath("issue-110-mobile.png"),
      fullPage: true,
    });
  });

  test("loads metadata for a search result created after the note list loaded", async ({
    page,
  }) => {
    const sourceId = "fa110005-1234-4000-8000-000000000002";
    const newId = "fa110005-1234-4000-8000-000000000001";
    const sourceNote: Note = {
      id: sourceId,
      title: "Origin note",
      content: blockParagraph("p-origin", "Origin body."),
      createdAt: "2026-11-25T09:00:00.000Z",
      updatedAt: "2026-11-25T09:30:00.000Z",
    };
    const newNote: Note = {
      id: newId,
      title: "New evidence",
      origin: { sourceNoteId: sourceId, sourceRevision: 2, sources: [] },
      content: blockParagraph("p-new-evidence", "Fresh source text."),
      createdAt: "2026-11-26T09:00:00.000Z",
      updatedAt: "2026-11-26T09:30:00.000Z",
    };
    await serveNotes(page, [[serverNote, `"${firstId}:1"`]]);
    await page.route(`**/api/notes/${sourceId}`, (route) =>
      route.fulfill({ json: sourceNote, headers: { ETag: `"${sourceId}:1"` } }),
    );
    await page.route(`**/api/notes/${newId}`, (route) =>
      route.fulfill({ json: newNote, headers: { ETag: `"${newId}:1"` } }),
    );
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [
            {
              text: "Fresh source text.",
              score: 0.92,
              match: "semantic",
              source: {
                kind: "block",
                noteId: newId,
                version: `"${newId}:1"`,
                blockId: "p-new-evidence",
                headingPath: [],
              },
            },
          ],
          semantic: "included",
          coverage: { ready: 2, pending: 0, failed: 0 },
        },
      }),
    );

    await page.goto("/");
    const search = await openSearch(page);
    await search.getByLabel("Search saved notes").fill("fresh");
    await search.getByLabel("Search saved notes").press("Enter");

    const card = search.locator(".note-search-card").filter({ hasText: "New evidence" });
    await expect(card).toContainText("AI-generated");
    await expect(card).toContainText("Last edited");
    await expect(card.getByTitle("AI-generated")).toBeVisible();
    await expect(card.getByRole("link")).toHaveCount(0);
    await closeSearch(page);
    // Opening the notes list reads it again: the server lists the new note by now.
    await serveNotes(page, [[serverNote], [newNote]]);
    await expect(
      (await openNotesList(page)).getByRole("button", { name: "New evidence", exact: true }),
    ).toBeVisible();
  });

  test("shows an explicit unavailable state for source links on a large note", async ({ page }) => {
    const large = {
      ...serverNote,
      content: `${"a".repeat(20_001)} [Meeting agenda](/notes/${secondId})`,
    };
    await serveNotes(page, [[large, `"${firstId}:1"`]]);
    await page.goto("/");
    const details = await openNoteDetails(page);
    await expect(details).toContainText("Source links are unavailable for this note.");
    await expect(details.getByRole("link")).toHaveCount(0);
  });

  test("shows an unavailable state for deleted and second-account sources without exposing target title or content", async ({
    page,
  }) => {
    const aliceSecretId = "fa110003-1234-4000-8000-000000000001";
    const bobGeneratedId = "fa110003-1234-4000-8000-000000000002";
    const bobLinkedId = "fa110003-1234-4000-8000-000000000003";
    const deletedSourceId = "fa110003-1234-4000-8000-000000000004";
    const bobDeletedGeneratedId = "fa110003-1234-4000-8000-000000000005";

    const aliceSecret: Note = {
      id: aliceSecretId,
      title: "Alice confidential plan",
      content: blockParagraph("p-alice-secret", "Top secret alpha content."),
      createdAt: "2026-11-23T09:00:00.000Z",
      updatedAt: "2026-11-23T09:30:00.000Z",
    };
    const bobGenerated: Note = {
      id: bobGeneratedId,
      title: "Bob summary",
      origin: {
        sourceNoteId: aliceSecretId,
        sourceRevision: 1,
        sources: [],
      },
      content: blockParagraph("p-bob-gen", "Summary whose source is inaccessible."),
      createdAt: "2026-11-24T10:00:00.000Z",
      updatedAt: "2026-11-24T10:30:00.000Z",
    };
    const bobLinked: Note = {
      id: bobLinkedId,
      title: "Bob checklist",
      content: `See [external reference](/notes/${aliceSecretId}) for context.\n\n**Keep markdown source**  \n`,
      createdAt: "2026-11-24T11:00:00.000Z",
      updatedAt: "2026-11-24T11:30:00.000Z",
    };
    const bobDeletedGenerated: Note = {
      id: bobDeletedGeneratedId,
      title: "Bob deleted-source summary",
      origin: {
        sourceNoteId: deletedSourceId,
        sourceRevision: 3,
        sources: [],
      },
      content: blockParagraph("p-bob-deleted", "Summary whose source was deleted."),
      createdAt: "2026-11-24T12:00:00.000Z",
      updatedAt: "2026-11-24T12:30:00.000Z",
    };

    const notesByOwner: Record<string, Note[]> = {
      user_alice: [aliceSecret],
      user_bob: [bobGenerated, bobLinked, bobDeletedGenerated],
    };
    let activeUser = {
      id: "user_alice",
      email: "alice@example.test",
      firstName: "Alice",
      lastName: null as string | null,
    };
    let bobDeniedReads = 0;

    await page.route("**/api/auth/session", (route) =>
      route.fulfill({ json: { user: activeUser } }),
    );
    await page.route("**/api/notes", (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const owned = notesByOwner[activeUser.id] ?? [];
      return route.fulfill({ json: { notes: owned.map(toListRow) } });
    });
    await page.route("**/api/notes/*", (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const id = route.request().url().split("/api/notes/")[1] ?? "";
      const owned = (notesByOwner[activeUser.id] ?? []).find((note) => note.id === id);
      if (!owned) {
        if (activeUser.id === "user_bob" && id === aliceSecretId) bobDeniedReads++;
        return route.fulfill({
          status: 404,
          json: { error: { code: "NOT_FOUND", message: "Note not found." } },
        });
      }
      return route.fulfill({ json: owned, headers: { ETag: `"${owned.id}:1"` } });
    });
    await page.route("**/api/note-search", (route) =>
      route.fulfill({
        json: {
          candidates: [
            {
              text: "Summary whose source is inaccessible.",
              score: 0.91,
              match: "semantic",
              source: {
                kind: "block",
                noteId: bobGeneratedId,
                version: `"${bobGeneratedId}:1"`,
                blockId: "p-bob-gen",
                headingPath: [],
              },
            },
            {
              text: "Summary whose source was deleted.",
              score: 0.9,
              match: "semantic",
              source: {
                kind: "block",
                noteId: bobDeletedGeneratedId,
                version: `"${bobDeletedGeneratedId}:1"`,
                blockId: "p-bob-deleted",
                headingPath: [],
              },
            },
          ],
          semantic: "included",
          coverage: { ready: 3, pending: 0, failed: 0 },
        },
      }),
    );

    // First verify Alice's protected note exists and is readable by Alice.
    await page.goto("/");
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Alice confidential plan",
    );
    await expect(page.getByText("Top secret alpha content.")).toBeVisible();

    // Switch to Bob (second account) and verify Alice's note is never exposed.
    activeUser = {
      id: "user_bob",
      email: "bob@example.test",
      firstName: "Bob",
      lastName: null,
    };
    await page.reload();
    await expect(page.getByRole("region", { name: "Unavailable source" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/notes/${aliceSecretId}$`));
    await expect(page.locator("body")).not.toContainText("Alice confidential plan");
    await expect(page.locator("body")).not.toContainText("Top secret alpha");

    await (
      await openNotesList(page)
    )
      .getByRole("button", { name: "Bob summary", exact: true })
      .click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Bob summary",
    );
    const details = await openNoteDetails(page);
    await expect(details).toContainText("AI-generated");
    await expect(details).toContainText("Source note unavailable (Revision 1)");
    await expect(details.getByRole("link")).toHaveCount(0);

    // Search cards identify AI authorship without revealing the original note.
    const search = await openSearch(page);
    await search.getByLabel("Search saved notes").fill("inaccessible");
    await search.getByLabel("Search saved notes").press("Enter");
    const card = search.locator(".note-search-card").filter({ hasText: "Bob summary" });
    await expect(card).toContainText("AI-generated");
    await expect(card.getByTitle("AI-generated")).toBeVisible();
    await expect(card.getByRole("link")).toHaveCount(0);

    // A deleted source shows the same unavailable state without exposing a title.
    const deletedCard = search
      .locator(".note-search-card")
      .filter({ hasText: "Bob deleted-source summary" });
    await expect(deletedCard).toContainText("AI-generated");
    await expect(deletedCard.getByTitle("AI-generated")).toBeVisible();
    await expect(deletedCard.getByRole("link")).toHaveCount(0);
    await closeSearch(page);
    await (
      await openNotesList(page)
    )
      .getByRole("button", { name: "Bob deleted-source summary", exact: true })
      .click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Bob deleted-source summary",
    );
    const deletedDetails = await openNoteDetails(page);
    await expect(deletedDetails).toContainText("AI-generated");
    await expect(deletedDetails).toContainText("Source note unavailable (Revision 3)");
    await expect(deletedDetails.getByRole("link")).toHaveCount(0);

    // Open Bob's authored note linking to Alice's note ID.
    await (
      await openNotesList(page)
    )
      .getByRole("button", { name: "Bob checklist", exact: true })
      .click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Bob checklist",
    );
    const checklistDetails = await openNoteDetails(page);
    await expect(checklistDetails).toContainText("User-authored");
    await expect(checklistDetails).toContainText("Source note unavailable");
    await expect(checklistDetails.getByRole("link")).toHaveCount(0);

    // Opening the legacy note's inline link exercises the 404 auth boundary and displays a
    // keyboard-dismissible unavailable state without leaking Alice's note.
    const deniedBefore = bobDeniedReads;
    await page
      .getByRole("textbox", { name: "Note content", exact: true })
      .getByRole("link", { name: "external reference", exact: true })
      .click({ modifiers: ["ControlOrMeta"] });
    await expect.poll(() => bobDeniedReads).toBeGreaterThan(deniedBefore);
    const unavailableBanner = page.getByRole("region", { name: "Unavailable source" });
    await expect(unavailableBanner).toBeVisible();
    await expect(unavailableBanner).toContainText("This source note is unavailable.");
    const dismissButton = unavailableBanner.getByRole("button", { name: "Dismiss", exact: true });
    await dismissButton.focus();
    await page.keyboard.press("Enter");
    await expect(unavailableBanner).toHaveCount(0);

    // Confirm Bob's current note stayed intact and no foreign title or content appeared.
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Bob checklist",
    );
    await expect(page.locator("body")).not.toContainText("Alice confidential plan");
    await expect(page.locator("body")).not.toContainText("Top secret alpha");
  });
});
