import {
  clickBlockEnd,
  openNoteDeleteDialog,
  expectEditorContent,
  paragraphDocument,
} from "./notes-editor.ts";
import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { noteListSchema, noteSchema } from "../shared/notes.ts";
import { minimumSearchDisplaySimilarity } from "../src/notes/note-search-display.ts";
import { noteSearchResponseSchema } from "../shared/note-search.ts";
import { conversationHistorySchema } from "../shared/conversations.ts";

const origin = "http://127.0.0.1:4185";
const newAccount = () => `test_${randomUUID().replaceAll("-", "")}`;

/** Identity only is synthetic; browser requests, production routes and PostgreSQL are real. */
async function signIn(context: BrowserContext, account: string) {
  await context.addCookies([
    { name: "atlas_session", value: account, url: origin, httpOnly: true, sameSite: "Lax" },
  ]);
}
async function listNotes(page: Page) {
  const response = await page.request.get("/api/notes");
  expect(response.status()).toBe(200);
  return noteListSchema.parse(await response.json()).notes;
}
/** List rows carry no content; the individual read is the authoritative document. */
async function readNote(page: Page, id: string) {
  const response = await page.request.get(`/api/notes/${id}`);
  expect(response.status()).toBe(200);
  return noteSchema.parse(await response.json());
}
function workspaceNav(page: Page) {
  return page.getByRole("navigation", { name: "Workspace", exact: true });
}

/** On touch layouts the navigation is a drawer behind the menu button; open it first. */
async function revealNavigation(page: Page) {
  if ((page.viewportSize()?.width ?? 1280) >= 1024) return;
  const menu = page.getByRole("button", { name: "Expand navigation", exact: true });
  await expect(menu.or(page.getByRole("button", { name: "Collapse navigation" }))).toBeVisible();
  if (await menu.isVisible()) await menu.click();
}

/** Chat opens full screen from the navigation; nothing is created until a message is sent. */
async function launchChat(page: Page) {
  await revealNavigation(page);
  await workspaceNav(page).getByRole("button", { name: "New chat", exact: true }).click();
}

/** Desktop lists saved conversations in the navigation; touch layouts keep them behind chat's toggle. */
async function showHistory(page: Page) {
  if ((page.viewportSize()?.width ?? 1280) >= 1024) return;
  await page
    .getByRole("region", { name: "Chat workspace" })
    .getByRole("button", { name: "Conversation history", exact: true })
    .click();
}

const savedConversations = (page: Page) =>
  page.getByRole("navigation", { name: "Saved conversations" });

/** Search opens from the magnifier in the navigation header. */
async function openSearch(page: Page) {
  await revealNavigation(page);
  await page
    .locator(".atlas-navigation")
    .getByRole("button", { name: "Search", exact: true })
    .click();
}

async function startNote(page: Page) {
  await revealNavigation(page);
  await workspaceNav(page).getByRole("button", { name: "New note", exact: true }).click();
}

async function createInEditor(page: Page, title: string, content: string) {
  await page.goto("/");
  await startNote(page);
  await page.getByRole("textbox", { name: "Title", exact: true }).fill(title);
  await page.getByRole("textbox", { name: "Note content", exact: true }).fill(content);
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByRole("status")).toHaveText("Saved");
}

test.beforeEach(async ({ context }) => signIn(context, newAccount()));

test("mobile keyboard CRUD persists through reload and deletion", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await createInEditor(page, "Persisted browser note", "# First version");
  const [listed] = await listNotes(page);
  expect(listed).toMatchObject({ title: "Persisted browser note" });
  expect(listed).not.toHaveProperty("content");
  const created = await readNote(page, listed.id);
  expect(created).toMatchObject({
    title: "Persisted browser note",
    content: paragraphDocument("# First version"),
  });
  await page.reload();
  const source = page.getByRole("textbox", { name: "Note content", exact: true });
  await expectEditorContent(source, "# First version");
  await source.fill("# Updated through HTTP");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByRole("status")).toHaveText("Saved");
  expect(await readNote(page, created.id)).toEqual(
    expect.objectContaining({
      id: created.id,
      content: paragraphDocument("# Updated through HTTP"),
      createdAt: created.createdAt,
    }),
  );
  expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
    true,
  );
  await page.screenshot({ path: testInfo.outputPath("real-api-mobile.png"), fullPage: true });
  const actions = page.getByRole("button", { name: "Note actions", exact: true });
  await actions.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem").last()).toHaveText("Delete note");
  await expect(menu.getByRole("separator")).toHaveCount(2);
  await page.keyboard.press("d");
  const remove = page.getByRole("menuitem", { name: "Delete note", exact: true });
  await expect(remove).toBeFocused();
  await page.keyboard.press("Enter");
  const confirmation = page.getByRole("alertdialog", { name: "Delete note?", exact: true });
  await expect(confirmation).toContainText("Persisted browser note");
  const keep = confirmation.getByRole("button", { name: "Keep note", exact: true });
  await expect(keep).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alertdialog")).toBeHidden();
  await expect(actions).toBeFocused();
  await expect(page.getByRole("menu")).toBeHidden();
  expect(await readNote(page, created.id)).toMatchObject({ id: created.id });
  await openNoteDeleteDialog(page);
  await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(page.getByText("Note deleted. No notes left.")).toBeVisible();
  expect(await listNotes(page)).toEqual([]);
  await page.reload();
  await revealNavigation(page);
  await workspaceNav(page).getByRole("button", { name: "Notes", exact: true }).click();
  await expect(page.getByText("No notes yet. Create a new note to get started.")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("");
  await expect(
    page.getByRole("textbox", { name: "Note content", exact: true }).locator(".bn-inline-content"),
  ).toHaveText("");
});

test("a real competing edit returns 412 and preserves the local draft", async ({ page }) => {
  await createInEditor(page, "Shared revision", "Original");
  const [created] = await listNotes(page);
  const read = await page.request.get(`/api/notes/${created.id}`);
  const tag = read.headers().etag;
  expect(tag).toBeTruthy();
  const remote = await page.request.put(`/api/notes/${created.id}`, {
    headers: { Origin: origin, "If-Match": tag },
    data: { title: "Shared revision", content: "Saved by another tab" },
  });
  expect(remote.status()).toBe(200);
  const source = page.getByRole("textbox", { name: "Note content", exact: true });
  await source.fill("Keep my local work");
  const failure = page.waitForResponse(
    (response) => response.request().method() === "PUT" && response.status() === 412,
  );
  await page.keyboard.press("ControlOrMeta+s");
  await failure;
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await expectEditorContent(source, "Keep my local work");
  expect((await readNote(page, created.id)).content).toBe("Saved by another tab");
  await page.getByRole("button", { name: "Compare latest" }).click();
  await expect(page.getByRole("heading", { name: "Latest saved version" })).toBeVisible();
  await expect(page.getByText("Saved by another tab", { exact: true })).toBeVisible();
  await expectEditorContent(source, "Keep my local work");
});

test("a lost committed POST replays one creation then saves newer local edits", async ({
  page,
}) => {
  const keys: string[] = [];
  const payloads: string[] = [];
  let committedId = "";
  await page.route("**/api/notes", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    keys.push(route.request().headers()["idempotency-key"]);
    payloads.push(route.request().postData() ?? "");
    // Exercise the real database write, then lose only its response to the browser.
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    const note = noteSchema.parse(await response.json());
    if (keys.length === 1) {
      committedId = note.id;
      return route.abort("failed");
    }
    expect(note.id).toBe(committedId);
    return route.fulfill({ response });
  });
  await page.goto("/");
  await startNote(page);
  const source = page.getByRole("textbox", { name: "Note content", exact: true });
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Retry draft");
  await source.fill("Original submitted draft");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByRole("alert")).toContainText("Could not confirm creation");
  expect(await listNotes(page)).toEqual([expect.objectContaining({ id: committedId })]);
  expect((await readNote(page, committedId)).content).toEqual(
    paragraphDocument("Original submitted draft"),
  );
  await source.fill("Newer local draft");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByRole("status")).toHaveText("Saved");
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(payloads[1]).toBe(payloads[0]);
  expect((await readNote(page, committedId)).content).toEqual(
    paragraphDocument("Newer local draft"),
  );
  await page.reload();
  await expectEditorContent(source, "Newer local draft");
});

test("switching synthetic accounts clears the editor and cannot read or write another account's note", async ({
  page,
  context,
}) => {
  await createInEditor(page, "Alice private", "Alice private content");
  const [aliceNote] = await listNotes(page);
  const read = await page.request.get(`/api/notes/${aliceNote.id}`);
  const tag = read.headers().etag;
  await page.getByRole("textbox", { name: "Note content", exact: true }).fill("Alice unsaved work");
  const bob = newAccount();
  await signIn(context, bob);
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await expect(
    page.getByRole("button", { name: `Account, ${bob}@example.test`, exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("");
  await expect(
    page.getByRole("textbox", { name: "Note content", exact: true }).locator(".bn-inline-content"),
  ).toHaveText("");
  await workspaceNav(page).getByRole("button", { name: "Notes", exact: true }).click();
  const noteList = page.getByRole("navigation", { name: "Notes", exact: true });
  await expect(noteList).toBeVisible();
  await expect(noteList.getByRole("button", { name: "Alice private", exact: true })).toHaveCount(0);
  expect(await listNotes(page)).toEqual([]);
  for (const method of ["GET", "PUT", "DELETE"] as const) {
    const response = await page.request.fetch(`/api/notes/${aliceNote.id}`, {
      method,
      headers: { Origin: origin, "If-Match": tag },
      ...(method === "PUT" ? { data: { title: "Forged", content: "Forged" } } : {}),
    });
    expect(response.status()).toBe(404);
    expect(await response.text()).not.toContain("Alice");
  }
  await createInEditor(page, "Bob private", "Bob content");
  expect(await listNotes(page)).toEqual([expect.objectContaining({ title: "Bob private" })]);
});

test("structured blocks persist IDs, nested lists and tables through save and API reordering", async ({
  page,
}, testInfo) => {
  const content = {
    format: "blocknote",
    schemaVersion: 1,
    blocks: [
      {
        id: "intro",
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "Structured introduction", styles: { bold: true } }],
        children: [],
      },
      {
        id: "list",
        type: "bulletListItem",
        props: {},
        content: [{ type: "text", text: "Parent", styles: {} }],
        children: [
          {
            id: "child",
            type: "bulletListItem",
            props: {},
            content: [{ type: "text", text: "Nested child", styles: {} }],
            children: [],
          },
        ],
      },
      {
        id: "table",
        type: "table",
        props: {},
        content: {
          type: "tableContent",
          columnWidths: [null],
          headerRows: 1,
          rows: [
            { cells: [[{ type: "text", text: "Column", styles: {} }]] },
            { cells: [[{ type: "text", text: "Cell", styles: {} }]] },
          ],
        },
        children: [],
      },
    ],
  };
  const created = await page.request.post("/api/notes", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: { title: "Structured note", content, createdAt: "2026-11-05T12:00:00.000Z" },
  });
  expect(created.status()).toBe(201);
  const note = noteSchema.parse(await created.json());
  expect(typeof note.content).toBe("object");
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const editor = page.getByRole("textbox", { name: "Note content", exact: true });
  await expect(editor).toContainText("Structured introduction");
  await expect(editor.locator("table")).toContainText("Cell");
  await expect(editor.locator('[data-node-type="blockContainer"][data-id="child"]')).toContainText(
    "Nested child",
  );
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Renamed structured note");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByRole("status")).toHaveText("Saved");
  const saved = await readNote(page, note.id);
  expect(saved.content).toEqual(note.content);
  const current = await page.request.get(`/api/notes/${note.id}`);
  if (typeof saved.content === "string") throw new Error("Expected structured content");
  const reordered = {
    ...saved.content,
    blocks: [saved.content.blocks[2], saved.content.blocks[0], saved.content.blocks[1]],
  };
  const updated = await page.request.put(`/api/notes/${note.id}`, {
    headers: { Origin: origin, "If-Match": current.headers().etag },
    data: { title: saved.title, content: reordered },
  });
  expect(updated.status()).toBe(200);
  await page.reload();
  await expect(editor.locator('[data-node-type="blockContainer"]').first()).toHaveAttribute(
    "data-id",
    "table",
  );
  expect((await readNote(page, note.id)).content).toEqual(reordered);
  expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
    true,
  );
  await page.screenshot({
    path: testInfo.outputPath("structured-note-mobile.png"),
    fullPage: true,
  });
});

test("a legacy Markdown note opens rich from the real API and stays a string until edited", async ({
  page,
}, testInfo) => {
  // Figure 7 content, plus the issue's fenced copy requirement.
  const table = "| Task | Status |\n| --- |\n| Check sources | Open |";
  const content = [
    "## Evaluation set",
    "",
    "Set aside time for a trial run before collecting results.",
    "",
    table,
    "",
    "## Review checklist",
    "",
    "- Check each answer against its source.",
    "",
    "## Example check",
    "",
    "```text",
    "within_target = result_rank <= 3",
    "```",
    "",
    "Source: [Meeting agenda](https://example.com/meeting-agenda)",
    "",
    "## Table source example",
    "",
    "```markdown",
    table,
    "```",
  ].join("\n");

  const created = await page.request.post("/api/notes", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {
      title: "Evaluation checklist",
      content,
      createdAt: "2026-11-25T12:00:00.000Z",
    },
  });
  expect(created.status()).toBe(201);
  const note = noteSchema.parse(await created.json());

  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Evaluation checklist",
  );
  const editor = page.getByRole("textbox", { name: "Note content", exact: true });
  await expect(editor.getByRole("heading", { level: 2 })).toHaveText([
    "Evaluation set",
    "Review checklist",
    "Example check",
    "Table source example",
  ]);
  // BlockNote reads a delimiter row with a missing cell as a table; every cell keeps its text.
  await expect(editor.locator("table td, table th")).toHaveText([
    "Task",
    "Status",
    "Check sources",
    "Open",
  ]);
  await expect(editor.locator('[data-content-type="bulletListItem"]')).toHaveText(
    "Check each answer against its source.",
  );
  await expect(editor.getByRole("link", { name: "Meeting agenda" })).toHaveAttribute(
    "href",
    "https://example.com/meeting-agenda",
  );
  await expect(editor.locator(".note-code-block code")).toHaveText([
    "within_target = result_rank <= 3",
    table,
  ]);
  await expect(page.getByRole("status")).toHaveText("Saved");
  expect((await readNote(page, note.id)).content).toBe(content);
  await page.screenshot({
    path: testInfo.outputPath("legacy-markdown-opened.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
    true,
  );
  await page.screenshot({
    path: testInfo.outputPath("legacy-markdown-opened-mobile.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 1280, height: 720 });

  await clickBlockEnd(editor.locator('[data-content-type="heading"]').first());
  await page.keyboard.type(" v2");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByRole("status")).toHaveText("Saved");
  const saved = (await readNote(page, note.id)).content;
  expect(typeof saved).toBe("object");
  const texts: string[] = [];
  JSON.stringify(saved, (key, value: unknown) => {
    if (key === "text" && typeof value === "string") texts.push(value);
    return value;
  });
  expect(texts[0]).toBe("Evaluation set v2");
  expect(texts).toEqual(expect.arrayContaining(["Check sources", "Open", table]));

  await page.reload();
  await expect(editor.getByRole("heading", { level: 2 }).first()).toHaveText("Evaluation set v2");
  await expect(editor.locator(".note-code-block code").last()).toHaveText(table);
});

test("keyboard search opens a source and hides unsupported real API candidates on mobile", async ({
  page,
}, testInfo) => {
  const firstResponse = await page.request.post("/api/notes", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {
      title: "Incident Response",
      content: {
        format: "blocknote",
        schemaVersion: 1,
        blocks: [
          {
            id: "incident-heading",
            type: "heading",
            props: { level: 2 },
            content: [{ type: "text", text: "Escalation", styles: {} }],
            children: [],
          },
          {
            id: "incident-body",
            type: "paragraph",
            props: {},
            content: [
              {
                type: "text",
                text: "Page the primary oncall engineer immediately.",
                styles: {},
              },
            ],
            children: [],
          },
        ],
      },
      createdAt: "2026-11-08T10:00:00.000Z",
    },
  });
  expect(firstResponse.status()).toBe(201);
  const incidentNote = noteSchema.parse(await firstResponse.json());

  const secondResponse = await page.request.post("/api/notes", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {
      title: "Vector Search Architecture",
      content: {
        format: "blocknote",
        schemaVersion: 1,
        blocks: [
          {
            id: "vector-heading",
            type: "heading",
            props: { level: 2 },
            content: [{ type: "text", text: "Retrieval Pipeline", styles: {} }],
            children: [],
          },
          ...Array.from({ length: 30 }, (_, index) => ({
            id: `context-${index}`,
            type: "paragraph",
            props: {},
            content: [
              {
                type: "text",
                text: `Background paragraph ${index} for source navigation.`,
                styles: {},
              },
            ],
            children: [],
          })),
          {
            id: "vector-block",
            type: "paragraph",
            props: {},
            content: [
              {
                type: "text",
                text: "PostgreSQL pgvector ranks passages by cosine similarity.",
                styles: {},
              },
            ],
            children: [],
          },
        ],
      },
      createdAt: "2026-11-08T10:01:00.000Z",
    },
  });
  expect(secondResponse.status()).toBe(201);
  const vectorNote = noteSchema.parse(await secondResponse.json());

  for (const { id } of [incidentNote, vectorNote]) {
    await expect
      .poll(async () => {
        const statusResponse = await page.request.get(`/api/notes/${id}/index`);
        if (statusResponse.status() !== 200) return "pending";
        const body = (await statusResponse.json()) as { status: string };
        return body.status;
      })
      .toBe("ready");
  }

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");

  await openSearch(page);
  const searchRegion = page.getByRole("region", { name: "Search notes" });
  const searchInput = searchRegion.getByLabel("Search saved notes");
  await searchInput.focus();
  await page.keyboard.type("pgvector cosine");
  await page.keyboard.press("Enter");

  await expect(searchRegion.getByRole("searchbox")).toHaveValue("pgvector cosine");
  await expect(searchRegion.getByText("Vector Search Architecture").first()).toBeVisible();
  await expect(
    searchRegion.getByText("PostgreSQL pgvector ranks passages by cosine similarity."),
  ).toBeVisible();

  const openSourceButton = searchRegion
    .getByRole("button", { name: "Open source", exact: true })
    .first();
  await expect(openSourceButton).toHaveAccessibleDescription(/Retrieval Pipeline, Revision 1/);
  await openSourceButton.focus();
  await page.keyboard.press("Enter");

  // The opened passage is shown by its highlight in the note alone.
  await expect(page.getByRole("region", { name: "Opened source" })).toHaveCount(0);
  await expect(
    page.locator('[data-node-type="blockContainer"][data-id="vector-block"]'),
  ).toHaveAttribute("data-cited-block", "true");
  const matched = page.locator('[data-node-type="blockContainer"][data-id="vector-block"]');
  await expect(matched).toBeInViewport();
  await expect(matched).toBeFocused();
  expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
    true,
  );
  await page.screenshot({
    path: testInfo.outputPath("search-source-mobile-api.png"),
    fullPage: true,
  });

  await expect(searchRegion).toBeHidden();
  await openSearch(page);
  const unrelated = "Do koalas sleep in eucalyptus trees?";
  const nearMiss =
    "What room hosts the PostgreSQL pgvector service for ranking passages by cosine similarity?";
  for (const query of [unrelated, nearMiss]) {
    const rawResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/note-search") &&
        response.request().postDataJSON().mode === "full" &&
        response.request().postDataJSON().query === query,
    );
    await searchInput.fill(query);
    await searchInput.press("Enter");
    const response = await rawResponse;
    expect(response.status()).toBe(200);
    const { candidates, coverage } = noteSearchResponseSchema.parse(await response.json());
    expect(coverage).toEqual({ ready: 2, pending: 0, failed: 0 });
    expect(candidates.length).toBeGreaterThan(0);
    if (query === nearMiss) {
      expect(candidates[0].source.noteId).toBe(vectorNote.id);
      expect(candidates[0].score).toBeGreaterThan(minimumSearchDisplaySimilarity);
    }
    await expect(searchRegion.getByText(`No saved notes matched "${query}".`)).toBeVisible();
    await expect(searchRegion.getByRole("list", { name: "Search results" })).toHaveCount(0);
  }
});

test("saved conversations reopen across reload, redact deleted note excerpts, enforce ownership and deletion fences, and work on narrow mobile", async ({
  page,
  context,
}, testInfo) => {
  const aliceCookies = await context.cookies(origin);
  const excerpt = "PostgreSQL pgvector durability relies on synchronous WAL flushing.";
  const sourceName = "Open source 1, Postgres Durability Guide, Revision 1";
  const deletedSourceName = "Open source 1, Deleted note source, Revision 1";
  const noteResponse = await page.request.post("/api/notes", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {
      title: "Postgres Durability Guide",
      content: {
        format: "blocknote",
        schemaVersion: 1,
        blocks: [
          {
            id: "durability-heading",
            type: "heading",
            props: { level: 2 },
            content: [{ type: "text", text: "Write-Ahead Logging", styles: {} }],
            children: [],
          },
          {
            id: "durability-block",
            type: "paragraph",
            props: {},
            content: [
              {
                type: "text",
                text: excerpt,
                styles: {},
              },
            ],
            children: [],
          },
        ],
      },
      createdAt: "2026-11-08T11:00:00.000Z",
    },
  });
  expect(noteResponse.status()).toBe(201);
  const createdNote = noteSchema.parse(await noteResponse.json());
  const noteRead = await page.request.get(`/api/notes/${createdNote.id}`);
  const noteEtag = noteRead.headers().etag;
  expect(noteEtag).toBeTruthy();

  await expect
    .poll(async () => {
      const statusResponse = await page.request.get(`/api/notes/${createdNote.id}/index`);
      if (statusResponse.status() !== 200) return "pending";
      const body = (await statusResponse.json()) as { status: string };
      return body.status;
    })
    .toBe("ready");

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");

  const chatRegion = page.getByRole("region", { name: "Chat workspace" });
  await launchChat(page);
  const messageInput = chatRegion.getByRole("textbox", { name: "Message", exact: true });
  await messageInput.focus();
  await page.keyboard.type("How does pgvector durability work?");
  await chatRegion.getByRole("button", { name: "Send message", exact: true }).click();

  await expect(
    chatRegion
      .getByRole("list", { name: "Conversation messages" })
      .getByText("How does pgvector durability work?"),
  ).toBeVisible();
  await expect(
    chatRegion.getByText(
      "Grounded answer from your notes: PostgreSQL pgvector durability relies on synchronous WAL flushing.",
    ),
  ).toBeVisible();
  await expect(chatRegion.getByRole("button", { name: sourceName, exact: true })).toBeVisible();

  const listResponse = await page.request.get("/api/conversations?limit=50");
  expect(listResponse.status()).toBe(200);
  const listBody = (await listResponse.json()) as {
    conversations: Array<{ id: string; title: string }>;
  };
  expect(listBody.conversations).toHaveLength(1);
  const conversationId = listBody.conversations[0].id;

  // Reload and reopen the persisted conversation on narrow mobile using keyboard.
  await page.reload();
  const reopenedChat = page.getByRole("region", { name: "Chat workspace" });
  await launchChat(page);
  await showHistory(page);
  const convButton = savedConversations(page).getByRole("button").first();
  await convButton.focus();
  await page.keyboard.press("Enter");

  await expect(
    reopenedChat
      .getByRole("list", { name: "Conversation messages" })
      .getByText("How does pgvector durability work?"),
  ).toBeVisible();
  await reopenedChat.getByRole("button", { name: sourceName, exact: true }).press("Enter");
  await expect(
    page.locator('[data-node-type="blockContainer"][data-id="durability-block"]'),
  ).toHaveAttribute("data-cited-block", "true");

  // A follow-up after reload uses the persisted conversation and returns another grounded answer.
  // The source closed chat; New chat starts an empty one, so the saved row leads back.
  await launchChat(page);
  await showHistory(page);
  await savedConversations(page).getByRole("button").first().click();
  const followUpInput = reopenedChat.getByRole("textbox", { name: "Message", exact: true });
  await followUpInput.fill("How does pgvector confirm durability?");
  await reopenedChat.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(
    reopenedChat
      .getByRole("list", { name: "Conversation messages" })
      .getByText("How does pgvector confirm durability?", { exact: true }),
  ).toBeVisible();
  await expect(reopenedChat.getByText(/Grounded answer from your notes/)).toHaveCount(2, {
    timeout: 20_000,
  });

  // Delete the cited source note and verify reopening preserves the answer but removes the stored excerpt.
  const deleteNoteResponse = await page.request.delete(`/api/notes/${createdNote.id}`, {
    headers: { Origin: origin, "If-Match": noteEtag },
  });
  expect(deleteNoteResponse.status()).toBe(204);

  await page.reload();
  const afterNoteDeleteChat = page.getByRole("region", { name: "Chat workspace" });
  await launchChat(page);
  await showHistory(page);
  await savedConversations(page).getByRole("button").first().click();
  await expect(
    afterNoteDeleteChat
      .getByText(
        "Grounded answer from your notes: PostgreSQL pgvector durability relies on synchronous WAL flushing.",
      )
      .first(),
  ).toBeVisible();
  const deletedMarkers = afterNoteDeleteChat.getByRole("button", {
    name: deletedSourceName,
    exact: true,
  });
  await expect(deletedMarkers).toHaveCount(2);
  expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
    true,
  );
  await page.screenshot({
    path: testInfo.outputPath("conversations-mobile-api.png"),
    fullPage: true,
  });
  // A deleted source has nothing to open: the marker already says so.
  await deletedMarkers.first().click();
  await expect(page.getByRole("region", { name: "Opened source" })).toHaveCount(0);

  // Verify ownership isolation across synthetic accounts before deleting the conversation.
  const bob = newAccount();
  await signIn(context, bob);
  for (const path of [
    `/api/conversations/${conversationId}`,
    `/api/conversations/${conversationId}/messages?limit=50`,
  ]) {
    const res = await page.request.get(path);
    expect(res.status()).toBe(404);
  }
  const bobDelete = await page.request.delete(`/api/conversations/${conversationId}`, {
    headers: { Origin: origin },
  });
  expect(bobDelete.status()).toBe(404);

  // Switch browser focus to Bob and confirm Alice's conversation history is cleared.
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await revealNavigation(page);
  await expect(
    page.getByRole("button", { name: `Account, ${bob}@example.test`, exact: true }),
  ).toBeVisible();
  await launchChat(page);
  await showHistory(page);
  await expect(
    page.getByText("No saved conversations yet. Start a new conversation to ask about your notes."),
  ).toBeVisible();

  // A rejected cross-account delete must leave the owner's data intact.
  await context.addCookies(aliceCookies);
  const aliceRead = await page.request.get(`/api/conversations/${conversationId}`);
  expect(aliceRead.status()).toBe(200);
  const aliceList = await page.request.get("/api/conversations?limit=50");
  expect(aliceList.status()).toBe(200);
  expect((await aliceList.json()).conversations).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: conversationId })]),
  );
});

test("compaction keeps delivered answers in UI history and continues from the compacted context", async ({
  page,
}) => {
  // The synthetic runtime returns a long cited answer for [long-answer], forcing the next turn
  // through compaction. Its follow-up marker can only appear when the compacted summary is used.
  const noteResponse = await page.request.post("/api/notes", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {
      title: "Compaction source",
      content: "Cedar compaction source with durable details.",
      createdAt: "2026-11-15T09:00:00.000Z",
    },
  });
  expect(noteResponse.status()).toBe(201);
  const note = noteSchema.parse(await noteResponse.json());
  await expect
    .poll(async () => {
      const statusResponse = await page.request.get(`/api/notes/${note.id}/index`);
      return statusResponse.status() === 200 ? (await statusResponse.json()).status : "pending";
    })
    .toBe("ready");
  const createdConversation = await page.request.post("/api/conversations", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {},
  });
  expect(createdConversation.status()).toBe(201);
  const { id } = (await createdConversation.json()) as { id: string };
  const sent = await page.request.post(`/api/conversations/${id}/messages`, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {
      text: "[long-answer] Tell me about the Cedar compaction source.",
      policy: "queue",
    },
  });
  expect(sent.status()).toBe(202);
  await expect
    .poll(
      async () => {
        await page.request.get(`/api/conversations/${id}`);
        const history = await page.request.get(`/api/conversations/${id}/messages?limit=50`);
        const body = conversationHistorySchema.parse(await history.json());
        return body.messages.some(
          (message) => message.role === "assistant" && message.status === "completed",
        )
          ? "ready"
          : "pending";
      },
      { timeout: 30_000 },
    )
    .toBe("ready");

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  const chat = page.getByRole("region", { name: "Chat workspace" });
  await launchChat(page);
  await showHistory(page);
  await savedConversations(page).getByRole("button").first().click();
  await expect(chat.getByText(/Long answer detail\./)).toBeVisible();
  const input = chat.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("What did we discuss?");
  await chat.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(chat.getByText("Compacted context used.", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(chat.getByText(/Long answer detail\./)).toBeVisible();

  // Deleting the source after compaction keeps the delivered answer and removes only its excerpt.
  const noteRead = await page.request.get(`/api/notes/${note.id}`);
  const removed = await page.request.delete(`/api/notes/${note.id}`, {
    headers: { Origin: origin, "If-Match": noteRead.headers().etag! },
  });
  expect(removed.status()).toBe(204);
  await page.reload();
  const reopened = page.getByRole("region", { name: "Chat workspace" });
  await launchChat(page);
  await showHistory(page);
  await savedConversations(page).getByRole("button").first().click();
  await expect(reopened.getByText(/Long answer detail\./)).toBeVisible();
  await expect(reopened.getByText("Compacted context used.", { exact: true })).toBeVisible();
  const deletedMarker = reopened.getByRole("button", {
    name: "Open source 1, Deleted note source, Revision 1",
    exact: true,
  });
  await deletedMarker.click();
  await expect(page.getByRole("region", { name: "Opened source" })).toHaveCount(0);
});

test("long indexed passages produce a bounded exact citation without splitting Unicode", async ({
  page,
}) => {
  // The emoji straddles the 1,000-code-unit limit in the synthetic answer runtime.
  const content = `${"pgvector ".padEnd(999, "a")}😀${" durability".repeat(100)}`;
  const created = await page.request.post("/api/notes", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: { title: "Long pgvector passage", content, createdAt: "2026-11-08T11:00:00.000Z" },
  });
  expect(created.status()).toBe(201);
  const saved = noteSchema.parse(await created.json());
  await expect
    .poll(async () => {
      const response = await page.request.get(`/api/notes/${saved.id}/index`);
      return response.status() === 200 ? (await response.json()).status : "pending";
    })
    .toBe("ready");
  const createdConversation = await page.request.post("/api/conversations", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {},
  });
  expect(createdConversation.status()).toBe(201);
  const { id } = await createdConversation.json();
  const sent = await page.request.post(`/api/conversations/${id}/messages`, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: { text: "pgvector durability", policy: "queue" },
  });
  expect(sent.status()).toBe(202);
  await expect
    .poll(async () => {
      const read = await page.request.get(`/api/conversations/${id}`);
      expect(read.status()).toBe(200);
      const history = await page.request.get(`/api/conversations/${id}/messages?limit=50`);
      expect(history.status()).toBe(200);
      const body = conversationHistorySchema.parse(await history.json());
      const assistant = body.messages.find((message) => message.role === "assistant");
      if (!assistant || assistant.role !== "assistant") return "pending";
      expect(assistant.citations).toHaveLength(1);
      const excerpt = assistant.citations[0].excerpt;
      expect(excerpt).not.toBeNull();
      expect(excerpt!.length).toBeLessThanOrEqual(1_000);
      expect(content).toContain(excerpt);
      expect(excerpt).not.toMatch(/\p{Surrogate}/u);
      return assistant.status;
    })
    .toBe("completed");
});

test("chat leads with the open note and names the conflicting note after it", async ({ page }) => {
  // Talha's note matches the question word for word; only the open note can put Onat first.
  const notes = [
    [
      "Monday plan",
      "Who prepares the presentation deck today? Talha prepares the presentation deck.",
    ],
    ["Demo day", "Change of plan: Onat will handle it."],
  ] as const;
  const ids: string[] = [];
  for (const [title, content] of notes) {
    const response = await page.request.post("/api/notes", {
      headers: { Origin: origin, "Idempotency-Key": randomUUID() },
      data: { title, content, createdAt: new Date().toISOString() },
    });
    expect(response.status()).toBe(201);
    ids.push(noteSchema.parse(await response.json()).id);
  }
  for (const id of ids)
    await expect
      .poll(async () => {
        const status = await page.request.get(`/api/notes/${id}/index`);
        return status.status() === 200 ? ((await status.json()) as { status: string }).status : "";
      })
      .toBe("ready");

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await workspaceNav(page).getByRole("button", { name: "Notes", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Notes" })
    .getByRole("button", { name: /Demo day/ })
    .click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Demo day");
  await page
    .getByRole("textbox", { name: "Ask anything" })
    .fill("Who prepares the presentation deck today?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();

  const answer = page.getByRole("region", { name: "Chat workspace" }).locator(".chat-claim");
  await expect(answer.first()).toContainText("Onat will handle it.");
  await expect(answer.nth(1)).toContainText("Another note records something different");
  await expect(answer.nth(1)).toContainText("Talha prepares the presentation deck.");
});

test("a requested edit is reviewed in the note: accepted blocks are saved, rejected and pending ones never are", async ({
  page,
}) => {
  const paragraph = (id: string, text: string) => ({
    id,
    type: "paragraph",
    props: { backgroundColor: "default", textColor: "default", textAlignment: "left" },
    content: [{ type: "text", text, styles: {} }],
    children: [],
  });
  const created = await page.request.post("/api/notes", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {
      title: "Launch plan",
      content: {
        format: "blocknote",
        schemaVersion: 1,
        blocks: [
          paragraph("opening", "Launch plan for the spring release, first draft."),
          paragraph("venue", "Deniz books the venue by Tuesday."),
          paragraph("closing", "Remember to bring the old banner."),
        ],
      },
      createdAt: new Date().toISOString(),
    },
  });
  expect(created.status()).toBe(201);
  const { id } = noteSchema.parse(await created.json());
  const savedText = async () => {
    const { content } = await readNote(page, id);
    if (typeof content === "string") throw new Error("Expected a block document.");
    return content.blocks.map((block) =>
      block.type === "table"
        ? "table"
        : (block.content as { text?: string }[]).map((item) => item.text ?? "").join(""),
    );
  };
  const proposals = async () => {
    const list = (await (await page.request.get("/api/conversations")).json()) as {
      conversations: { id: string }[];
    };
    const history = conversationHistorySchema.parse(
      await (
        await page.request.get(`/api/conversations/${list.conversations[0]!.id}/messages`)
      ).json(),
    );
    return history.messages.flatMap((message) =>
      message.role === "assistant" && message.noteEdit
        ? [[message.noteEdit.state, message.noteEdit.accepted, message.noteEdit.rejected]]
        : [],
    );
  };
  const original = await savedText();

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/notes/${id}`);
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Launch plan",
  );
  await page.getByRole("textbox", { name: "Ask anything" }).fill("Please tidy this note");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const chat = page.getByRole("region", { name: "Chat workspace" });
  const review = page.getByRole("region", { name: "Review suggested changes" });
  await expect(chat.locator(".chat-note-edit")).toContainText("3 changes suggested");
  await expect(review).toContainText("Change 1 of 3");
  // Past the autosave debounce: the proposal is on screen and not in the stored note.
  await page.waitForTimeout(1_500);
  expect(await savedText()).toEqual(original);
  expect(await proposals()).toEqual([["pending", 0, 0]]);

  await review.getByRole("button", { name: "Accept change", exact: true }).click();
  await review.getByRole("button", { name: "Reject change", exact: true }).click();
  await review.getByRole("button", { name: "Accept change", exact: true }).click();
  await expect(review).toHaveCount(0);
  await expect
    .poll(savedText)
    .toEqual(["Launch plan, tightened.", "Deniz books the venue by Tuesday."]);
  await expect.poll(proposals).toEqual([["applied", 2, 1]]);
  await expect(chat.locator(".chat-note-edit")).toHaveText(
    'You accepted 2 of 3 changes suggested for "Launch plan".',
  );

  // A second proposal is written against the revision the accepted changes produced.
  // With the review finished, the Ask bar is the dock's composer again.
  const composer = page.getByRole("textbox", { name: "Ask anything" });
  await composer.fill("Add a table of tasks and owners");
  await composer.press("Enter");
  await expect(review).toContainText("Change 1 of 1");
  await expect(page.locator(".bn-editor .atlas-pending-proposal table")).toHaveCount(1);
  await page.waitForTimeout(1_500);
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Launch plan",
  );
  await expect(page.getByRole("textbox", { name: "Note content", exact: true })).toContainText(
    "Deniz books the venue by Tuesday.",
  );
  await expect(page.locator(".bn-editor table")).toHaveCount(0);
  expect(await savedText()).toEqual([
    "Launch plan, tightened.",
    "Deniz books the venue by Tuesday.",
  ]);

  // The note moving on makes the unreviewed proposal out of date for good.
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Launch plan v2");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByRole("status")).toHaveText("Saved");
  expect(await proposals()).toEqual([
    ["applied", 2, 1],
    ["stale", 0, 0],
  ]);
});
test("UT-01 invalid creation does not reserve a key", async ({ page }) => {
  const headers = { Origin: origin, "Idempotency-Key": randomUUID() };
  const data = { title: "", content: "draft", createdAt: new Date().toISOString() };
  const post = (title: string) =>
    page.request.post("/api/notes", { headers, data: { ...data, title } });
  const rejected = await post("");
  expect(rejected.status()).toBe(400);
  expect((await rejected.json()).error.message).toBe("Add a title before saving.");
  expect(await listNotes(page)).toHaveLength(0);
  expect((await post("Review")).status()).toBe(201);
  expect(await listNotes(page)).toHaveLength(1);
});
