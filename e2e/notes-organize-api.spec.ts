import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { noteContentPlainText } from "../shared/document.ts";
import { readRevision } from "../shared/http.ts";
import { noteListSchema, noteSchema, type Note, type NoteSummary } from "../shared/notes.ts";
import { noteDraftSchema, organizeWorkSchema } from "../shared/drafts.ts";
import { organizeRunResponseSchema, organizeStartResponseSchema } from "../shared/organize.ts";
import { expectEditorContent } from "./notes-editor.ts";

const origin = "http://127.0.0.1:4185";
const account = () => `test_${randomUUID().replaceAll("-", "")}`;
async function signIn(context: BrowserContext, user = account()) {
  await context.addCookies([
    { name: "atlas_session", value: user, url: origin, httpOnly: true, sameSite: "Lax" },
  ]);
  return user;
}
function summaryOf({ id, title, createdAt, updatedAt, origin }: Note): NoteSummary {
  return { id, title, createdAt, updatedAt, origin };
}
async function readNote(page: Page, id: string) {
  const response = await page.request.get(`/api/notes/${id}`);
  expect(response.status()).toBe(200);
  return noteSchema.parse(await response.json());
}
async function notes(page: Page) {
  const response = await page.request.get("/api/notes");
  expect(response.status()).toBe(200);
  return noteListSchema.parse(await response.json()).notes;
}
async function work(page: Page) {
  const response = await page.request.get("/api/organize-work");
  expect(response.status()).toBe(200);
  return organizeWorkSchema.parse(await response.json());
}
async function createSource(page: Page, title = "Acceptance source") {
  const response = await page.request.post("/api/notes", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: {
      title,
      content: "Budget: 42 EUR.",
      createdAt: "2026-11-05T12:00:00.000Z",
    },
  });
  expect(response.status()).toBe(201);
  return noteSchema.parse(await response.json());
}

test.beforeEach(async ({ context }) => {
  await signIn(context);
});

test("a standalone request produces a titled draft without creating a source note", async ({
  page,
}) => {
  const input = { kind: "request", text: "Create a plan for the review.\nBudget: 42 EUR." };
  const start = await page.request.post("/api/organize-runs", {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: input,
  });
  expect(start.status()).toBe(202);
  const { runId, status } = organizeStartResponseSchema.parse(await start.json());
  expect(status).toBe("accepted");
  const runPath = `/api/organize-runs/${runId}`;
  await expect
    .poll(async () => {
      const read = await page.request.get(runPath);
      expect(read.status()).toBe(200);
      return organizeRunResponseSchema.parse(await read.json()).status;
    })
    .toBe("draft");

  const handoff = await page.request.post(`${runPath}/handoff`, { headers: { Origin: origin } });
  expect(handoff.status()).toBe(200);
  const { id } = noteDraftSchema.parse(await handoff.json());
  const read = await page.request.get(`/api/note-drafts/${id}?include=original`);
  expect(read.status()).toBe(200);
  expect(noteDraftSchema.parse(await read.json())).toMatchObject({
    title: "Organized plan",
    content: "# Organized plan\n\nBudget: 42 EUR.",
    source: null,
    original: input,
  });
  expect(await notes(page)).toEqual([]);
});

async function selectDraftAction(page: Page, name: string) {
  await page.getByRole("button", { name: "Draft actions", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function openEnhanced(page: Page) {
  await page.getByRole("button", { name: "Enhanced", exact: true }).click();
}

test("reload reconnects to the same persisted generation", async ({ page }) => {
  const source = await createSource(page);
  const starts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith(`/api/notes/${source.id}/organize`)) {
      starts.push(request.url());
    }
  });
  await page.goto("/");
  await openEnhanced(page);
  const firstPoll = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" && /\/api\/organize-runs\/[^/]+$/.test(response.url()),
  );
  await page.getByRole("button", { name: "Generate draft", exact: true }).click();
  const observation = organizeRunResponseSchema.parse(await (await firstPoll).json());
  expect(observation.status).toBe("running");
  const active = await work(page);
  expect(active.runs).toEqual([{ runId: observation.runId, noteId: source.id }]);
  await page.reload();
  await openEnhanced(page);
  await expect(
    page
      .getByRole("region", { name: "AI draft", exact: true })
      .getByRole("textbox", { name: "Draft title", exact: true }),
  ).toBeVisible();
  expect(starts).toHaveLength(1);
  const resumed = await work(page);
  expect(resumed.runs).toEqual([]);
  expect(resumed.drafts).toHaveLength(1);
  expect(resumed.drafts[0].source?.noteId).toBe(source.id);
  expect(await notes(page)).toEqual([summaryOf(source)]);
});

test("Generate draft keeps its source and saves an edited derivative through reload", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const source = await createSource(page);
  await page.goto("/");
  await openEnhanced(page);
  await page
    .getByRole("textbox", { name: "Title", exact: true })
    .fill("Saved revision for Organize");
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" && response.url().endsWith(`/api/notes/${source.id}`),
  );
  await page.getByRole("button", { name: "Generate draft", exact: true }).click();
  expect((await saved).status()).toBe(200);
  const panel = page.getByRole("region", { name: "AI draft", exact: true });
  await expect(panel.getByRole("textbox", { name: "Draft title", exact: true })).toBeVisible();
  const draft = (await work(page)).drafts[0];
  expect(draft.source).toMatchObject({
    noteId: source.id,
    revision: 2,
    stale: false,
    deleted: false,
  });
  const original = await readNote(page, source.id);
  expect(original).toMatchObject({ title: "Saved revision for Organize", content: source.content });

  await panel
    .getByRole("textbox", { name: "Draft title", exact: true })
    .fill("My edited derivative");
  const draftContent = panel.getByRole("textbox", { name: /^(Note content|Markdown source)$/ });
  await draftContent.fill("Budget: 42 EUR.");
  await draftContent.press("End");
  await draftContent.press("Enter");
  await page.keyboard.insertText("Keep this edit after reload.");
  await expectEditorContent(draftContent, /Keep this edit after reload\./);
  await expect(panel.getByRole("textbox", { name: "Draft title", exact: true })).toHaveValue(
    "My edited derivative",
  );
  await expect
    .poll(async () => noteContentPlainText((await work(page)).drafts[0].content))
    .toContain("Keep this edit after reload.");
  await expect(panel.getByRole("status")).toBeEmpty();
  const edited = (await work(page)).drafts[0];
  await page.reload();
  await openEnhanced(page);
  await expect(panel.getByRole("textbox", { name: "Draft title", exact: true })).toHaveValue(
    "My edited derivative",
  );
  await expectEditorContent(draftContent, /Keep this edit after reload\./);
  expect((await work(page)).drafts[0].content).toEqual(edited.content);
  await selectDraftAction(page, "Save as new note");
  await expect.poll(async () => (await notes(page)).length).toBe(2);
  const after = await notes(page);
  expect(after.find((note) => note.id === source.id)).toEqual(summaryOf(original));
  const derivative = await readNote(page, after.find((note) => note.id !== source.id)!.id);
  expect(derivative).toMatchObject({
    title: "My edited derivative",
    content: edited.content,
    origin: { sourceNoteId: source.id, sourceRevision: 2, sources: edited.sources },
  });
  expect((await work(page)).drafts).toEqual([]);
  await page.goto(`/notes/${derivative.id}`);
  expect(await notes(page)).toEqual(after);
  await expectEditorContent(
    page.getByRole("textbox", { name: /^(Note content|Markdown source)$/ }),
    /Keep this edit after reload\./,
  );
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("organized-derivative-mobile.png"),
    fullPage: true,
  });
});

test("a source deleted after handoff still permits a separate save with provenance", async ({
  page,
}) => {
  const source = await createSource(page);
  await page.goto("/");
  await openEnhanced(page);
  await page.getByRole("button", { name: "Generate draft", exact: true }).click();
  const panel = page.getByRole("region", { name: "AI draft", exact: true });
  await expect(panel.getByRole("textbox", { name: "Draft title", exact: true })).toBeVisible();
  const read = await page.request.get(`/api/notes/${source.id}`);
  const removed = await page.request.delete(`/api/notes/${source.id}`, {
    headers: { Origin: origin, "If-Match": read.headers().etag },
  });
  expect(removed.status()).toBe(204);
  await page.reload();
  await openEnhanced(page);
  await expect(panel).toContainText(/source.*deleted/i);
  await selectDraftAction(page, "Save as new note");
  await expect.poll(async () => (await notes(page)).length).toBe(1);
  const [derivative] = await notes(page);
  expect(derivative.id).not.toBe(source.id);
  expect(derivative.origin).toMatchObject({ sourceNoteId: source.id, sourceRevision: 1 });
  expect((await page.request.get(`/api/notes/${source.id}`)).status()).toBe(404);
});

test("discarding an edited private draft preserves the Planning notes source across reload", async ({
  page,
  context,
}) => {
  const owner = await signIn(context);
  const source = await createSource(page, "Planning notes");
  const sourcePath = `/api/notes/${source.id}`;
  const before = await page.request.get(sourcePath);
  const revision = readRevision(new Headers(before.headers()));
  await page.goto("/");
  await openEnhanced(page);
  await page.getByRole("button", { name: "Generate draft", exact: true }).click();
  const panel = page.getByRole("region", { name: "AI draft", exact: true });
  await expect(panel.getByRole("textbox", { name: "Draft title", exact: true })).toBeVisible();
  const draft = (await work(page)).drafts[0];
  await signIn(context);
  await page.reload();
  await openEnhanced(page);
  await expect(panel).toHaveCount(0);
  expect((await work(page)).drafts).toEqual([]);
  expect((await page.request.get(`/api/note-drafts/${draft.id}`)).status()).toBe(404);
  await signIn(context, owner);
  await page.reload();
  await openEnhanced(page);
  const draftEditor = panel.getByRole("textbox", { name: /^(Note content|Markdown source)$/ });
  const edit = "Only the draft should contain this edit.";
  await draftEditor.press("End");
  await page.keyboard.insertText(edit);
  await expect
    .poll(async () => noteContentPlainText((await work(page)).drafts[0].content))
    .toContain(edit);
  await selectDraftAction(page, "Discard draft");
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard permanently", exact: true })
    .click();
  await expect.poll(async () => (await work(page)).drafts.length).toBe(0);
  await page.reload();
  await openEnhanced(page);
  await expect(panel).toHaveCount(0);
  expect(await notes(page)).toEqual([summaryOf(source)]);
  const after = await page.request.get(sourcePath);
  expect(after.status()).toBe(200);
  expect(await after.json()).toEqual(source);
  expect(readRevision(new Headers(after.headers()))).toBe(revision);
});
