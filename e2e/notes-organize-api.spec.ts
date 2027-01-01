import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { noteContentPlainText } from "../shared/document.ts";
import { readRevision } from "../shared/http.ts";
import { noteListSchema, noteSchema, type Note, type NoteSummary } from "../shared/notes.ts";
import { noteDraftSchema, organizeWorkSchema } from "../shared/drafts.ts";
import { noteEnhancementsSchema } from "../shared/enhancements.ts";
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
async function enhanced(page: Page, noteId: string) {
  const response = await page.request.get(`/api/notes/${noteId}/enhanced`);
  expect(response.status()).toBe(200);
  return noteEnhancementsSchema.parse(await response.json());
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

test("a standalone draft from before chat can still be saved without creating a source note", async ({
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

  await page.goto("/");
  await openEnhanced(page);
  const draft = page.getByRole("region", { name: "AI draft", exact: true });
  await expect(draft.getByRole("textbox", { name: "Draft title" })).toHaveValue("Organized plan");
  await draft.getByRole("button", { name: "Draft actions" }).click();
  await page.getByRole("menuitem", { name: "Save as new note", exact: true }).click();
  await expect(draft).toBeHidden();
  await expect
    .poll(async () => (await notes(page)).map((note) => note.title))
    .toEqual(["Organized plan"]);
});

async function openEnhanced(page: Page) {
  await page.getByRole("button", { name: "Enhanced", exact: true }).click();
}

const enhancedRegion = (page: Page) => page.getByRole("region", { name: "Enhanced notes" });
const enhancedEditor = (page: Page) =>
  enhancedRegion(page).getByRole("textbox", { name: "Note content", exact: true });

test("reload reconnects to the same persisted generation and shows its version", async ({
  page,
}) => {
  const source = await createSource(page);
  const starts: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/api\/(notes\/[^/]+\/organize|organize-runs)$/.test(request.url())
    )
      starts.push(request.url());
  });
  await page.goto("/");
  const firstPoll = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" && /\/api\/organize-runs\/[^/]+$/.test(response.url()),
  );
  await openEnhanced(page);
  const observation = organizeRunResponseSchema.parse(await (await firstPoll).json());
  expect(observation.status).toBe("running");
  const active = await work(page);
  expect(active.runs).toEqual([{ runId: observation.runId, noteId: source.id }]);
  await page.reload();
  await openEnhanced(page);
  await expectEditorContent(enhancedEditor(page), "Budget: 42 EUR.");
  expect(starts).toHaveLength(1);
  const layer = await enhanced(page, source.id);
  expect(layer.current).toMatchObject({ version: 1, basedOnRevision: 1, stale: false });
  expect(layer.versions).toHaveLength(1);
  expect(await work(page)).toEqual({ runs: [], drafts: [] });
  expect(await notes(page)).toEqual([summaryOf(source)]);
});

test("Enhance keeps My notes as written and a hand edit to Enhanced survives reload", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const source = await createSource(page);
  await page.goto("/");
  await page
    .getByRole("textbox", { name: "Title", exact: true })
    .fill("Saved revision for Enhance");
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" && response.url().endsWith(`/api/notes/${source.id}`),
  );
  await openEnhanced(page);
  expect((await saved).status()).toBe(200);
  await expectEditorContent(enhancedEditor(page), "Budget: 42 EUR.");
  expect((await enhanced(page, source.id)).current).toMatchObject({
    version: 1,
    basedOnRevision: 2,
    editedAt: null,
  });
  const original = await readNote(page, source.id);
  expect(original).toMatchObject({ title: "Saved revision for Enhance", content: source.content });

  await enhancedEditor(page).press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("Keep this edit after reload.");
  await expect
    .poll(async () => {
      const current = (await enhanced(page, source.id)).current;
      return current?.editedAt ? noteContentPlainText(current.content) : "";
    })
    .toContain("Keep this edit after reload.");
  await page.reload();
  await openEnhanced(page);
  await expectEditorContent(enhancedEditor(page), /Keep this edit after reload\./);
  expect(await readNote(page, source.id)).toEqual(original);
  expect(await notes(page)).toEqual([summaryOf(original)]);
  expect((await work(page)).drafts).toEqual([]);
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("enhanced-hand-edit-mobile.png"),
    fullPage: true,
  });
});

test("another account can neither read nor edit a note's Enhanced layer", async ({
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
  await expectEditorContent(enhancedEditor(page), "Budget: 42 EUR.");
  const { current } = await enhanced(page, source.id);

  await signIn(context);
  expect((await page.request.get(`${sourcePath}/enhanced`)).status()).toBe(404);
  const write = await page.request.put(`${sourcePath}/enhanced`, {
    headers: { Origin: origin, "If-Match": current!.etag },
    data: { content: "Overwritten by someone else." },
  });
  expect(write.status()).toBe(404);
  await page.reload();
  await expect(page.getByRole("region", { name: "Unavailable source" })).toBeVisible();
  await expect(page.getByText("Planning notes")).toHaveCount(0);
  await expect(page.getByText("Budget: 42 EUR.")).toHaveCount(0);

  await signIn(context, owner);
  await page.reload();
  await openEnhanced(page);
  await expectEditorContent(enhancedEditor(page), "Budget: 42 EUR.");
  expect((await enhanced(page, source.id)).current).toEqual(current);
  const after = await page.request.get(sourcePath);
  expect(await after.json()).toEqual(source);
  expect(readRevision(new Headers(after.headers()))).toBe(revision);
});
