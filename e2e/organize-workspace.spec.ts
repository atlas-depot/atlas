import { expect, test, type Locator, type Page } from "@playwright/test";
import { noteContentSchema, type Note } from "../shared/notes.ts";
import { noteDraftSchema } from "../shared/drafts.ts";
import {
  serveReviewScenario,
  demoModel,
  planningNote,
  prepareReviewSession,
} from "./organizer-review-fixture.ts";
import { blockNoteDocumentSchema } from "../shared/document.ts";
import { expectEditorContent, organizeWorkUrl, toListRow } from "./notes-editor.ts";

const sourceId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const draftId = runId; // Handoff uses the run ID for the draft.
const savedId = "00000000-0000-4000-8000-000000000004";
const date = "2026-11-05T12:00:00.000Z";
// Reproduce the hosted edge weakening ETags while compressing JSON responses.
const compressedHeaders = (tag: string) => ({ ETag: `W/${tag}`, "Atlas-Revision": tag });

/** Intercepted HTTP state machine; real API/storage coverage lives in notes-organize-api. */
async function fixture(page: Page) {
  let source: Note = {
    id: sourceId,
    title: "Original",
    content: "Original note",
    createdAt: date,
    updatedAt: date,
  };
  let sourceRevision = 1;
  let draftRevision = 1;
  let storedDraft: ReturnType<typeof makeDraft> | null = null;
  let saved: Note | null = null;
  let failSourceSave = false;
  let conflictDraftSave = false;
  let loseFinalSave = false;
  let loseDraftSave = false;
  let loseDiscard = false;
  let conflictFinalSave = false;
  const starts: string[] = [];
  const sourceWrites: unknown[] = [];
  let handoffs = 0;
  let saves = 0;
  const makeDraft = () =>
    noteDraftSchema.extend({ source: noteDraftSchema.shape.source.unwrap() }).parse({
      id: draftId,
      title: "Organized note",
      content: "Generated note",
      etag: `"draft-${draftRevision}"`,
      source: { noteId: sourceId, revision: sourceRevision, stale: false, deleted: false },
      sources: [{ id: "ref-1", title: "Reference", url: "https://example.com/reference" }],
      expiresAt: "2099-11-06T12:00:00.000Z",
      updatedAt: date,
    });
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        user: { id: "user_alice", email: "alice@example.test", firstName: "Alice", lastName: null },
      },
    }),
  );
  await page.route("**/api/notes", (route) =>
    route.fulfill({ json: { notes: [source, ...(saved ? [saved] : [])].map(toListRow) } }),
  );
  await page.route(`**/api/notes/${sourceId}`, (route) => {
    if (route.request().method() === "PUT") {
      sourceWrites.push(route.request().postDataJSON());
      if (failSourceSave)
        return route.fulfill({
          status: 412,
          json: { error: { code: "PRECONDITION_FAILED", message: "Changed" } },
        });
      source = { ...source, ...noteContentSchema.parse(route.request().postDataJSON()) };
      sourceRevision++;
      if (storedDraft) storedDraft.source.stale = true;
    }
    return route.fulfill({
      json: source,
      headers: compressedHeaders(`"source-${sourceRevision}"`),
    });
  });
  await page.route("**/api/organize-requests", (route) =>
    route.fulfill({ json: { requests: [] } }),
  );
  await page.route(organizeWorkUrl, (route) =>
    route.fulfill({
      json: {
        runs: [],
        drafts: storedDraft ? [storedDraft] : [],
      },
    }),
  );
  await page.route("**/api/conversations*", (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  // This note has no Enhanced versions; its legacy draft is the AI text under review.
  await page.route(/\/api\/notes\/[a-f\d-]+\/enhanced$/, (route) =>
    route.fulfill({ json: { current: null, versions: [] } }),
  );
  // Drafts of a saved note are no longer created; a start or handoff here is a regression.
  await page.route(`**/api/notes/${sourceId}/organize`, (route) => {
    starts.push(route.request().headers()["if-match"]);
    return route.fulfill({ status: 202, json: { runId, status: "accepted" } });
  });
  await page.route(`**/api/organize-runs/${runId}/handoff`, (route) => {
    handoffs++;
    return route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "No" } } });
  });
  await page.route(`**/api/note-drafts/${draftId}`, (route) => {
    if (!storedDraft)
      return route.fulfill({
        status: 404,
        json: { error: { code: "NOT_FOUND", message: "Missing" } },
      });
    if (route.request().method() === "DELETE") {
      storedDraft = null;
      if (loseDiscard) {
        loseDiscard = false;
        return route.abort("failed");
      }
      return route.fulfill({ status: 204 });
    }
    if (route.request().method() === "PUT") {
      if (conflictDraftSave)
        return route.fulfill({
          status: 412,
          json: { error: { code: "PRECONDITION_FAILED", message: "Changed" } },
        });
      storedDraft = {
        ...storedDraft,
        ...noteContentSchema.parse(route.request().postDataJSON()),
        etag: `"draft-${++draftRevision}"`,
      };
      if (loseDraftSave) {
        loseDraftSave = false;
        return route.abort("failed");
      }
    }
    return route.fulfill({ json: storedDraft, headers: compressedHeaders(storedDraft.etag) });
  });
  await page.route(`**/api/note-drafts/${draftId}/save`, async (route) => {
    saves++;
    if (conflictFinalSave) {
      conflictFinalSave = false;
      if (storedDraft)
        storedDraft = {
          ...storedDraft,
          title: "Other tab draft",
          etag: `"draft-${++draftRevision}"`,
        };
      return route.fulfill({
        status: 412,
        json: { error: { code: "PRECONDITION_FAILED", message: "Changed" } },
      });
    }
    if (storedDraft && route.request().headers()["if-match"] !== storedDraft.etag) {
      return route.fulfill({
        status: 412,
        json: { error: { code: "PRECONDITION_FAILED", message: "Stale revision" } },
      });
    }
    if (!saved) {
      if (!storedDraft)
        return route.fulfill({
          status: 404,
          json: { error: { code: "NOT_FOUND", message: "Missing draft" } },
        });
      saved = {
        id: savedId,
        ...noteContentSchema.parse(route.request().postDataJSON()),
        createdAt: date,
        updatedAt: date,
        origin: {
          sourceNoteId: storedDraft.source.noteId,
          sourceRevision: storedDraft.source.revision,
          sources: storedDraft.sources,
        },
      };
    }
    storedDraft = null;
    if (loseFinalSave) {
      loseFinalSave = false;
      return route.abort("failed");
    }
    return route.fulfill({ status: 201, json: saved, headers: compressedHeaders('"saved-1"') });
  });
  return {
    starts,
    sourceWrites,
    get source() {
      return source;
    },
    get draft() {
      return storedDraft;
    },
    get saved() {
      return saved;
    },
    get handoffs() {
      return handoffs;
    },
    get saves() {
      return saves;
    },
    failSourceSave() {
      failSourceSave = true;
    },
    conflictDraftSave() {
      conflictDraftSave = true;
    },
    loseDraftSave() {
      loseDraftSave = true;
    },
    loseDiscard() {
      loseDiscard = true;
    },
    conflictFinalSave() {
      conflictFinalSave = true;
    },
    loseFinalSave() {
      loseFinalSave = true;
    },
    resumeDraft(options: { deleted?: boolean; stale?: boolean } = {}) {
      storedDraft = makeDraft();
      storedDraft.source = { ...storedDraft.source, ...options };
    },
  };
}
async function openEnhanced(page: Page) {
  await page.getByRole("button", { name: "Enhanced", exact: true }).click();
}

async function openRequestComposer(page: Page) {
  await page.getByRole("button", { name: "Note actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "New draft from request", exact: true }).click();
}

async function closeChat(page: Page) {
  const close = page.getByRole("button", { name: "Close chat", exact: true });
  if (await close.isVisible()) await close.click();
}

/** On touch layouts the navigation is a drawer behind the menu button; open it first. */
async function revealNavigation(page: Page) {
  if ((page.viewportSize()?.width ?? 1280) >= 1024) return;
  const menu = page.getByRole("button", { name: "Expand navigation", exact: true });
  await expect(menu.or(page.getByRole("button", { name: "Collapse navigation" }))).toBeVisible();
  if (await menu.isVisible()) await menu.click();
}

async function showNotesList(page: Page) {
  if (!(await page.getByRole("navigation", { name: "Notes", exact: true }).isVisible())) {
    await revealNavigation(page);
    await page
      .getByRole("navigation", { name: "Workspace", exact: true })
      .getByRole("button", { name: "Notes", exact: true })
      .click();
  }
}

async function draftAction(draft: Locator, name: string) {
  await draft.getByRole("button", { name: "Draft actions", exact: true }).click();
  return draft.page().getByRole("menuitem", { name, exact: true });
}

async function inspectDraftOriginal(draft: Locator) {
  await (await draftAction(draft, "Original and provenance")).click();
  return draft.page().getByRole("dialog", { name: "Submitted original", exact: true });
}

const panel = (page: Page) => page.getByRole("region", { name: "AI draft", exact: true });
const draftEditor = (page: Page) =>
  panel(page).getByRole("textbox", { name: "Note content", exact: true });

test("an AI draft made before Enhanced layers stays reviewable in Enhanced and its edits survive reload", async ({
  page,
}, testInfo) => {
  const state = await fixture(page);
  state.resumeDraft();
  await page.goto("/");
  const modes = page.getByRole("group", { name: "Note mode" });
  const myNotes = modes.getByRole("button", { name: "My notes", exact: true });
  const enhanced = modes.getByRole("button", { name: "Enhanced", exact: true });
  await expect(myNotes).toHaveAttribute("aria-pressed", "true");
  await expect(panel(page)).toBeHidden();
  await enhanced.focus();
  await page.keyboard.press("Enter");
  await expect(enhanced).toHaveAttribute("aria-pressed", "true");
  await expect(panel(page)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toBeHidden();
  await expectEditorContent(draftEditor(page), "Generated note");
  await draftEditor(page).fill("My revised generated note");
  await myNotes.focus();
  await page.keyboard.press("Space");
  await expect(myNotes).toHaveAttribute("aria-pressed", "true");
  await expect(panel(page)).toBeHidden();
  const original = page.getByRole("region", { name: "Original note", exact: true });
  await expectEditorContent(
    original.getByRole("textbox", { name: "Note content", exact: true }),
    "Original note",
  );
  await openEnhanced(page);
  await expectEditorContent(draftEditor(page), "My revised generated note");
  await expect(panel(page).getByRole("status")).toBeEmpty();
  await expect(panel(page).getByRole("status")).toHaveClass(/\bsr-only\b/);
  await page.reload();
  await openEnhanced(page);
  await expectEditorContent(draftEditor(page), "My revised generated note");
  const submitted = await inspectDraftOriginal(panel(page));
  await expect(submitted.getByRole("link", { name: "Reference" })).toHaveAttribute(
    "href",
    "https://example.com/reference",
  );
  await submitted.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator(".workspace-save-status").getByRole("status")).toHaveClass(
    /\bsr-only\b/,
  );
  await expect(panel(page).getByRole("heading", { name: "AI draft", exact: true })).toHaveCount(0);
  await expect(
    panel(page).getByRole("button", { name: "Save as new note", exact: true }),
  ).toHaveCount(0);
  await closeChat(page);
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("ai-draft-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("ai-draft-mobile.png"), fullPage: true });
  await (await draftAction(panel(page), "Save as new note")).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.source.content).toBe("Original note");
  expect(state.saved?.id).toBe(savedId);
  expect(state.saved?.origin?.sourceNoteId).toBe(sourceId);
  expect(state.starts).toEqual([]);
  expect(state.handoffs).toBe(0);
});

test("a draft whose source note was deleted can be discarded", async ({ page }) => {
  const state = await fixture(page);
  state.resumeDraft({ deleted: true });
  await page.goto("/");
  await openEnhanced(page);
  await expect(panel(page)).toContainText("The source note was deleted.");
  await (await draftAction(panel(page), "Discard draft")).click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(panel(page)).toBeVisible();
  await (await draftAction(panel(page), "Discard draft")).click();
  await page.getByRole("button", { name: "Discard permanently", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.source.content).toBe("Original note");
});

test("a lost final save of a draft recovers one note", async ({ page }) => {
  const state = await fixture(page);
  state.resumeDraft();
  await page.goto("/");
  await openEnhanced(page);
  await expect(draftEditor(page)).toBeVisible();
  await page.clock.install();
  state.loseFinalSave();
  await (await draftAction(panel(page), "Save as new note")).click();
  const saveError = panel(page).getByRole("alert").filter({
    hasText: "Could not confirm the new note was saved.",
  });
  await expect(saveError).toBeVisible();
  await page.clock.fastForward(11_000);
  await panel(page).getByRole("button", { name: "Retry saving note", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.saves).toBe(2);
  expect(state.saved?.id).toBe(savedId);
});

test("a conflicting draft autosave retains local edits until explicit reload confirmation", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft({ stale: true });
  state.conflictDraftSave();
  await page.goto("/");
  await openEnhanced(page);
  await expect(panel(page)).toContainText("This draft belongs to an older version.");
  await draftEditor(page).fill("Keep my unsaved draft");
  await expect(panel(page).getByRole("alert")).toContainText("This draft changed elsewhere.");
  await expectEditorContent(draftEditor(page), "Keep my unsaved draft");
  await panel(page).getByRole("button", { name: "Reload saved draft" }).click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expectEditorContent(draftEditor(page), "Keep my unsaved draft");
  await panel(page).getByRole("button", { name: "Reload saved draft" }).click();
  await page.getByRole("button", { name: "Reload draft", exact: true }).click();
  await expectEditorContent(draftEditor(page), "Generated note");
});

test("lost autosave and discard responses of a draft reconcile committed state", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  await page.goto("/");
  await openEnhanced(page);
  await expect(draftEditor(page)).toBeVisible();
  state.loseDraftSave();
  await draftEditor(page).fill("Recovered draft edits");
  await expect(panel(page).getByRole("status")).toBeEmpty();
  await expect(panel(page).getByRole("alert")).toHaveCount(0);
  await page.reload();
  await openEnhanced(page);
  await expectEditorContent(draftEditor(page), "Recovered draft edits");
  state.loseDiscard();
  await (await draftAction(panel(page), "Discard draft")).click();
  await page.getByRole("button", { name: "Discard permanently", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.draft).toBeNull();
});

test("a rejected final save can reload the current draft and save with its new revision", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  state.conflictFinalSave();
  await page.goto("/");
  await openEnhanced(page);
  await expect(draftEditor(page)).toBeVisible();
  await (await draftAction(panel(page), "Save as new note")).click();
  await expect(panel(page).getByRole("alert")).toContainText("This draft changed elsewhere.");
  await panel(page).getByRole("button", { name: "Reload saved draft" }).click();
  await page.getByRole("button", { name: "Reload draft", exact: true }).click();
  await expect(
    panel(page).getByRole("textbox", { name: "Draft title", exact: true }),
  ).toBeEnabled();
  await expect(panel(page).getByRole("textbox", { name: "Draft title", exact: true })).toHaveValue(
    "Other tab draft",
  );
  await panel(page)
    .getByRole("textbox", { name: "Draft title", exact: true })
    .fill("Recovered current revision");
  await (await draftAction(panel(page), "Save as new note")).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.saved?.title).toBe("Recovered current revision");
  expect(state.saves).toBe(2);
});

test("session revalidation pauses draft autosave and account switching clears private draft state", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  await page.clock.install({ time: new Date(date) });
  await page.goto("/");
  await openEnhanced(page);
  await expect(draftEditor(page)).toBeVisible();
  // Settle the initial Markdown import, then freeze the edit-to-focus interval.
  await page.clock.pauseAt(new Date("2026-11-05T12:01:00.000Z"));
  await expect.poll(() => typeof state.draft?.content).toBe("object");
  await expect(panel(page).getByRole("status")).toBeEmpty();
  let finishSession: (() => void) | undefined;
  const sessionReady = new Promise<void>((resolve) => {
    finishSession = resolve;
  });
  await page.route("**/api/auth/session", async (route) => {
    await sessionReady;
    return route.fulfill({
      json: {
        user: { id: "user_bob", email: "bob@example.test", firstName: "Bob", lastName: null },
      },
    });
  });
  let writes = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/note-drafts/") && request.method() === "PUT") writes++;
  });
  await draftEditor(page).fill("Private Alice draft");
  const sessionCheck = page.waitForRequest("**/api/auth/session");
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await sessionCheck;
  await expect(page.getByText("Checking your session. Note requests are paused.")).toHaveCount(0);
  await expectEditorContent(draftEditor(page), "Private Alice draft");
  await page.clock.fastForward(1_000);
  expect(writes).toBe(0);
  await page.route(organizeWorkUrl, (route) => route.fulfill({ json: { runs: [], drafts: [] } }));
  await page.route("**/api/notes", (route) => route.fulfill({ json: { notes: [] } }));
  finishSession?.();
  await expect(
    page.getByRole("button", { name: "Account, bob@example.test", exact: true }),
  ).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByText("Private Alice draft")).toHaveCount(0);
});

test("generated Markdown imports into rich blocks and persists JSON before any manual edit", async ({
  page,
}, testInfo) => {
  const state = await fixture(page);
  state.resumeDraft();
  const code = 'const symbol = "<tag> &lt;";\nconsole.log(symbol);';
  const markdown =
    "# Synthetic acceptance picnic\n\n## Checklist\n\n- [ ] Plan a fictional picnic\n- [ ] Bring apples\n- [ ] Bring bread\n- [ ] Bring water\n\n[Reference](https://example.com/literal?x=1&y=2)\n\n```typescript\n" +
    code +
    "\n```\n";
  if (state.draft) state.draft.content = markdown;
  await page.goto("/");
  await openEnhanced(page);
  await expect(
    panel(page).getByRole("textbox", { name: "Note content", exact: true }),
  ).toBeVisible();
  await expect(
    panel(page).getByRole("heading", { name: "Synthetic acceptance picnic", exact: true }),
  ).toBeVisible();
  await expect(panel(page).locator("code.bn-inline-content")).toHaveText(code);
  await expect(
    panel(page).locator('.bn-editor a[href="https://example.com/literal?x=1&y=2"]'),
  ).toHaveText("Reference");
  await expect.poll(() => typeof state.draft?.content).toBe("object");
  const persisted = blockNoteDocumentSchema.parse(state.draft?.content);
  expect(persisted.blocks.filter((block) => block.type === "checkListItem")).toHaveLength(4);
  expect(persisted.blocks.find((block) => block.type === "codeBlock")?.content).toEqual([
    { type: "text", text: code, styles: {} },
  ]);
  await page.reload();
  await openEnhanced(page);
  await expect(
    panel(page).getByRole("textbox", { name: "Note content", exact: true }),
  ).toBeVisible();
  await expect(panel(page).locator("code.bn-inline-content")).toHaveText(code);
  await page.screenshot({
    path: testInfo.outputPath("generated-rich-desktop.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("generated-rich-mobile.png"), fullPage: true });
  await (await draftAction(panel(page), "Save as new note")).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.saved?.content).toEqual(persisted);
  expect(state.source.content).toBe("Original note");
});

test("unsupported generated Markdown opens rich as literal text, loads no image and saves its exact string", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  const html = "<div>Keep literal HTML</div>";
  const image = "![Private diagram](https://untrusted.example.test/private.png)";
  const markdown = `${html}\n\n${image}`;
  if (state.draft) state.draft.content = markdown;
  const remoteRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("untrusted.example.test")) remoteRequests.push(request.url());
  });
  await page.clock.install();
  await page.goto("/");
  await openEnhanced(page);
  const editor = panel(page).getByRole("textbox", { name: "Note content", exact: true });
  await expect(editor.locator('[data-content-type="paragraph"]')).toHaveText([html, image]);
  await expect(editor.locator("img")).toHaveCount(0);
  // An import would write the converted draft after opening; this one stays a string.
  await page.clock.runFor(5_000);
  expect(state.draft?.content).toBe(markdown);
  await (await draftAction(panel(page), "Save as new note")).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.saved?.content).toBe(markdown);
  expect(remoteRequests).toEqual([]);
});

test("remote draft refresh preserves visible oversized edits until explicit confirmation", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  await page.clock.install();
  await page.goto("/");
  await openEnhanced(page);
  await expect(draftEditor(page)).toBeVisible();
  await page.clock.runFor(1_000);
  await expect.poll(() => typeof state.draft?.content).toBe("object");
  await expect(panel(page).getByRole("status")).toBeEmpty();
  const oversized = "x".repeat(100_001);
  await draftEditor(page).fill(oversized);
  await expect(panel(page).getByRole("alert")).toContainText("This content cannot be saved yet.");
  if (state.draft) {
    state.draft.content = "Remote valid draft";
    state.draft.etag = '"draft-remote"';
  }
  const refreshed = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/note-drafts/${draftId}`) &&
      response.request().method() === "GET",
  );
  // An open draft has no refresh timer. Returning to the tab rechecks it once the
  // pending autosave attempt has settled.
  await page.clock.runFor(1_000);
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await refreshed;
  await expect(
    panel(page).getByRole("alert").filter({ hasText: "This draft changed elsewhere." }),
  ).toBeVisible();
  expect(await draftEditor(page).evaluate((element) => element.textContent?.length)).toBe(
    oversized.length,
  );
  await expect(await draftAction(panel(page), "Save as new note")).toBeDisabled();
  await page.keyboard.press("Escape");
  await panel(page).getByRole("button", { name: "Reload saved draft", exact: true }).click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  expect(await draftEditor(page).evaluate((element) => element.textContent?.length)).toBe(
    oversized.length,
  );
  await expect(
    panel(page).getByRole("alert").filter({ hasText: "This content cannot be saved yet." }),
  ).toBeVisible();
});

test("invalid draft edits show validation and recover after correction", async ({ page }) => {
  const state = await fixture(page);
  state.resumeDraft();
  const original = "<div>Keep this source</div>";
  if (state.draft) state.draft.content = original;
  await page.goto("/");
  await openEnhanced(page);
  const editor = panel(page).getByRole("textbox", { name: "Note content", exact: true });
  await expectEditorContent(editor, original);
  await editor.fill(original + "\u0000");
  await expect(panel(page).getByRole("alert")).toContainText("This content cannot be saved yet.");
  await expect(await draftAction(panel(page), "Save as new note")).toBeDisabled();
  await page.keyboard.press("Escape");
  expect(state.draft?.content).toBe(original);
  await editor.fill(original + " corrected");
  await expect(panel(page).getByRole("alert")).toHaveCount(0);
  await expect(await draftAction(panel(page), "Save as new note")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect
    .poll(() => blockNoteDocumentSchema.safeParse(state.draft?.content).data?.blocks[0]?.content)
    .toEqual([{ type: "text", text: original + " corrected", styles: {} }]);
  await panel(page)
    .getByRole("textbox", { name: "Draft title", exact: true })
    .fill("Bad\u0000title");
  await expect(panel(page).getByRole("alert")).toContainText("This content cannot be saved yet.");
  await expect(await draftAction(panel(page), "Save as new note")).toBeDisabled();
  await page.keyboard.press("Escape");
  await panel(page)
    .getByRole("textbox", { name: "Draft title", exact: true })
    .fill("Corrected title");
  await expect(panel(page).getByRole("alert")).toHaveCount(0);
  await (await draftAction(panel(page), "Save as new note")).click();
  await expect(panel(page)).toHaveCount(0);
  expect(blockNoteDocumentSchema.parse(state.saved?.content).blocks[0]?.content).toEqual([
    { type: "text", text: original + " corrected", styles: {} },
  ]);
  expect(state.saved?.title).toBe("Corrected title");
});

for (const changed of ["edited", "deleted"] as const) {
  test(`an uncertain Save whose created note was ${changed} keeps inspectable text and closes only locally`, async ({
    page,
  }) => {
    const state = await fixture(page);
    state.resumeDraft();
    await page.goto("/");
    await openEnhanced(page);
    await expect(draftEditor(page)).toBeVisible();
    state.loseFinalSave();
    await (await draftAction(panel(page), "Save as new note")).click();
    await expect(panel(page)).toContainText("Could not confirm the new note was saved.");
    const originalSaved = state.saved;
    const requests: { body: unknown; etag: string }[] = [];
    let deletes = 0;
    page.on("request", (request) => {
      if (request.method() === "DELETE") deletes++;
    });
    await page.route(`**/api/note-drafts/${draftId}/save`, (route) => {
      requests.push({
        body: route.request().postDataJSON(),
        etag: route.request().headers()["if-match"],
      });
      return route.fulfill({
        status: 409,
        json: { error: { code: "CONFLICT", message: "The saved note changed or was deleted." } },
      });
    });
    let listReads = 0;
    await page.route("**/api/notes", (route) => {
      listReads++;
      if (changed === "edited" && listReads === 1)
        return route.fulfill({
          status: 503,
          json: { error: { code: "UNAVAILABLE", message: "Unavailable" } },
        });
      return route.fulfill({
        json: {
          notes: [
            state.source,
            ...(changed === "edited" && originalSaved
              ? [{ ...originalSaved, title: "Changed elsewhere" }]
              : []),
          ].map(toListRow),
        },
      });
    });
    await panel(page).getByRole("button", { name: "Retry saving note", exact: true }).click();
    await expect(panel(page)).toContainText("The saved note may have changed or been deleted.");
    await expect(
      panel(page).getByRole("button", { name: "Reload saved draft", exact: true }),
    ).toHaveCount(0);
    await expect(
      panel(page).getByRole("button", { name: "Retry draft save", exact: true }),
    ).toHaveCount(0);
    await panel(page).getByRole("button", { name: "Check saved notes", exact: true }).click();
    await expect.poll(() => listReads).toBe(1);
    if (changed === "edited") {
      await expectEditorContent(draftEditor(page), "Generated note");
      await panel(page).getByRole("button", { name: "Check saved notes", exact: true }).click();
      await expect.poll(() => listReads).toBe(2);
    }
    await expectEditorContent(draftEditor(page), "Generated note");
    if (changed === "edited") {
      await showNotesList(page);
      await expect(
        page
          .getByRole("navigation", { name: "Notes", exact: true })
          .getByRole("button", { name: "Changed elsewhere", exact: true }),
      ).toBeVisible();
    }
    await (await draftAction(panel(page), "Close panel")).click();
    await page.getByRole("button", { name: "Keep panel open", exact: true }).click();
    await expectEditorContent(draftEditor(page), "Generated note");
    await (await draftAction(panel(page), "Close panel")).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Close panel", exact: true })
      .click();
    await expect(panel(page)).toHaveCount(0);
    expect(deletes).toBe(0);
    expect(state.saves).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0].body).toEqual({
      title: originalSaved?.title,
      content: originalSaved?.content,
    });
    expect(state.source.content).toBe("Original note");
  });
}

test("a source changed after the draft keeps the draft's bound origin when saved", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  await page.goto("/");
  await openEnhanced(page);
  await expect(draftEditor(page)).toBeVisible();
  expect(state.draft?.source.revision).toBe(1);
  // Another client can edit the source while the draft comparison is open.
  const status = await page.evaluate(async (id) => {
    const response = await fetch(`/api/notes/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": '"source-1"' },
      body: JSON.stringify({ title: "Source edited later", content: "Original note" }),
    });
    return response.status;
  }, sourceId);
  expect(status).toBe(200);
  await expect.poll(() => state.source.title).toBe("Source edited later");
  await page.reload();
  await openEnhanced(page);
  await expect(panel(page)).toContainText(
    "The source note has changed. This draft belongs to an older version.",
  );
  await (await draftAction(panel(page), "Save as new note")).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.saved?.origin).toEqual({
    sourceNoteId: sourceId,
    sourceRevision: 1,
    sources: [{ id: "ref-1", title: "Reference", url: "https://example.com/reference" }],
  });
  expect(state.source.title).toBe("Source edited later");
});

test("an uncertain save of a Markdown draft leaves its text selectable and copyable", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 375, height: 812 });
  const state = await fixture(page);
  state.resumeDraft();
  const source = "<div>Keep this exact source</div>\n\n$unconverted$";
  if (state.draft) state.draft.content = source;
  await page.goto("/");
  await openEnhanced(page);
  const editor = panel(page).getByRole("textbox", { name: "Note content", exact: true });
  const paragraphs = editor.locator('[data-content-type="paragraph"]');
  await expect(paragraphs).toHaveText(["<div>Keep this exact source</div>", "$unconverted$"]);
  state.loseFinalSave();
  await (await draftAction(panel(page), "Save as new note")).click();
  await expect(panel(page)).toContainText("Could not confirm the new note was saved.");
  await page.route(`**/api/note-drafts/${draftId}/save`, (route) =>
    route.fulfill({
      status: 409,
      json: { error: { code: "CONFLICT", message: "The saved note changed or was deleted." } },
    }),
  );
  await panel(page).getByRole("button", { name: "Retry saving note", exact: true }).click();
  await expect(panel(page)).toContainText("The saved note may have changed or been deleted.");
  await page.evaluate("navigator.clipboard.writeText('not copied')");
  // The read-only rich editor is not focusable; its text is selected like page text.
  await expect(editor).toHaveAttribute("contenteditable", "false");
  await editor.selectText();
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate("navigator.clipboard.readText()")).toBe(source);
  await paragraphs.first().click();
  await page.keyboard.type("Must not replace the draft");
  await expect(paragraphs).toHaveText(["<div>Keep this exact source</div>", "$unconverted$"]);
  expect(state.saves).toBe(1);
});

test("standalone request creates a draft with no saved note selected, shows original with provenance on demand, saves and inspects original request", async ({
  page,
}, testInfo) => {
  const requestText = "Create a note titled Review checklist: check the source links.";
  const { starts } = await serveReviewScenario(page);

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await openEnhanced(page);
  await expect(
    page
      .getByRole("region", { name: "Enhanced notes" })
      .getByRole("button", { name: "Enhance notes" }),
  ).toBeDisabled();

  await openRequestComposer(page);
  const requestInput = page.getByRole("textbox", { name: "Request or rough text", exact: true });
  await expect(requestInput).toBeVisible();
  await requestInput.fill(requestText);
  await page.getByRole("button", { name: "Create draft", exact: true }).click();

  await expect(panel(page)).toBeVisible();
  expect(starts).toHaveLength(1);
  expect(starts[0].body).toEqual({ kind: "request", text: requestText });
  expect(starts[0].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
  expect(starts[0].ifMatch).toBeNull();

  await closeChat(page);
  await expect(panel(page).getByRole("textbox", { name: "Draft title", exact: true })).toHaveValue(
    "Review checklist",
  );
  await expectEditorContent(draftEditor(page), /Check every source link before publishing\./);
  const submittedOriginal = await inspectDraftOriginal(panel(page));
  await expect(submittedOriginal).toContainText(requestText);
  const provenance = submittedOriginal.getByLabel("Draft provenance");
  await expect(provenance).toContainText(demoModel);
  await expect(provenance.locator('time[datetime="2026-11-30T09:00:00.000Z"]')).toBeVisible();
  await submittedOriginal.getByRole("button", { name: "Close", exact: true }).click();
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("issue-115-standalone-desktop.png"),
    fullPage: true,
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await inspectDraftOriginal(panel(page));
  await expect(submittedOriginal).toContainText(requestText);
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await submittedOriginal.getByRole("button", { name: "Close", exact: true }).click();
  await expectEditorContent(draftEditor(page), /Check every source link before publishing\./);
  await page.screenshot({ path: testInfo.outputPath("issue-115-standalone-mobile.png") });

  await (await draftAction(panel(page), "Save as new note")).click();
  await expect(panel(page)).toHaveCount(0);

  await showNotesList(page);
  const noteItems = page.getByRole("navigation", { name: "Notes", exact: true }).locator("li");
  await expect(noteItems).toHaveCount(1);
  await page
    .getByRole("navigation", { name: "Notes", exact: true })
    .getByRole("button", { name: "Review checklist", exact: true })
    .click();

  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Review checklist",
  );
  await page.getByRole("button", { name: "Note actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Note info", exact: true }).click();
  const details = page.getByRole("region", { name: "Note info", exact: true });
  await expect(details).toContainText("AI-generated");
  await expect(details).toContainText("Request");
  await details.getByRole("button", { name: "Inspect original", exact: true }).click();

  const originalPanel = page.getByRole("region", { name: "Original input", exact: true });
  await expect(originalPanel).toBeVisible();
  await expect(originalPanel).toContainText(requestText);
  await expect(originalPanel).toContainText(demoModel);
  await expect(originalPanel.locator(`time[datetime="2026-11-30T09:00:00.000Z"]`)).toBeVisible();
});

test("legacy draft distinguishes unavailable metadata from a retryable read failure", async ({
  page,
}) => {
  const legacyDraftId = "00000000-0000-4000-8000-000000000302";
  const legacyDraft = {
    id: legacyDraftId,
    title: "Legacy organized draft",
    content: "Draft created before provenance capture.",
    etag: '"legacy-1"',
    source: null,
    sources: [],
    expiresAt: "2099-11-06T12:00:00.000Z",
    updatedAt: date,
  };

  await prepareReviewSession(page);
  await page.route("**/api/notes", (route) => route.fulfill({ json: { notes: [] } }));
  await page.route(organizeWorkUrl, (route) =>
    route.fulfill({ json: { runs: [], drafts: [legacyDraft] } }),
  );
  let failFirstMetadataFetch = true;
  await page.route(
    (url) =>
      url.pathname === `/api/note-drafts/${legacyDraftId}` &&
      (!url.search || url.search === "?include=original"),
    (route) => {
      if (
        failFirstMetadataFetch &&
        new URL(route.request().url()).searchParams.get("include") === "original"
      ) {
        failFirstMetadataFetch = false;
        return route.fulfill({
          status: 503,
          json: { error: { code: "SERVICE_UNAVAILABLE", message: "Temporary failure" } },
        });
      }
      return route.fulfill({ json: legacyDraft, headers: compressedHeaders(legacyDraft.etag) });
    },
  );
  await page.goto("/");
  await openEnhanced(page);
  await expect(panel(page)).toBeVisible();
  const original = await inspectDraftOriginal(panel(page));
  const provenance = original.getByLabel("Draft provenance");
  // A transient metadata fetch failure is retryable and never mislabeled as a legacy draft.
  await expect(provenance).toContainText("Could not load");
  await expect(original).toContainText("Could not load the original input.");
  await original.getByRole("button", { name: "Retry loading original", exact: true }).click();
  // Once a 200 OK omits original and generation, the legacy unavailable state displays truthfully.
  await expect(provenance).toContainText("Model unavailable");
  await expect(provenance).toContainText("Generation time unavailable");
  await expect(original).toContainText("Original input is unavailable for this legacy draft.");
  await original.getByRole("button", { name: "Close", exact: true }).click();

  await expect(original).toBeHidden();
  const actions = panel(page).getByRole("button", { name: "Draft actions", exact: true });
  await expect(actions).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Save as new note", exact: true })).toBeEnabled();
});

async function tabTo(page: Page, target: Locator) {
  // A programmatic focus() would also succeed for an unreachable control.
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press("Tab");
    if (await target.and(page.locator(":focus-visible")).count()) {
      await expect(target).not.toHaveCSS("box-shadow", "none");
      return;
    }
  }
  throw new Error("Control was not reachable by Tab");
}

test("restoring a failed request only replaces existing composer text after confirmation", async ({
  page,
}) => {
  await serveReviewScenario(page);
  const failedReqId = "00000000-0000-4000-8000-000000000301";
  const recoveredText = "  Keep exact indentation\n- Bullet one\n- Bullet two";
  await page.route("**/api/organize-requests", (route) =>
    route.fulfill({
      json: { requests: [{ runId: failedReqId, expiresAt: "2099-11-06T12:00:00.000Z" }] },
    }),
  );
  await page.route(`**/api/organize-requests/${failedReqId}`, (route) =>
    route.fulfill({
      json: {
        runId: failedReqId,
        text: recoveredText,
        expiresAt: "2099-11-06T12:00:00.000Z",
      },
    }),
  );

  await page.goto("/");

  await openEnhanced(page);
  await openRequestComposer(page);
  const input = page.getByRole("textbox", { name: "Request or rough text", exact: true });
  await input.fill("Unsubmitted work");
  const restoreButton = page.getByRole("button", { name: "Restore failed request", exact: true });
  await tabTo(page, restoreButton);
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("alertdialog", { name: "Replace current request?" });
  await confirm.getByRole("button", { name: "Keep current" }).click();
  await expect(input).toHaveValue("Unsubmitted work");
  await restoreButton.click();
  await confirm.getByRole("button", { name: "Replace request" }).click();
  await expect(input).toHaveValue(recoveredText);
  await expect(input).toBeFocused();
});

test("a persistent cleanup failure stops automatic reads and allows reconnecting the same run", async ({
  page,
}) => {
  await page.clock.install();
  await fixture(page);
  await page.route("**/api/organize-work?include=requests", (route) =>
    route.fulfill({ json: { runs: [{ runId, noteId: null }], drafts: [] } }),
  );
  let reads = 0;
  await page.route(`**/api/organize-runs/${runId}`, (route) => {
    reads++;
    return route.fulfill({
      json:
        reads <= 2
          ? { runId, status: "failed", reason: "cleanup_failed" }
          : { runId, status: "cancelled" },
    });
  });
  await page.goto("/");
  await openEnhanced(page);
  const progress = page.getByRole("region", { name: "Organize progress" });
  await expect(progress).toContainText("Cleanup is pending.");
  // Advancing the clock while the retry is in flight also fires its 30s HTTP timeout.
  const retry = page.waitForEvent("requestfinished", (request) =>
    request.url().endsWith(`/api/organize-runs/${runId}`),
  );
  await page.clock.fastForward(60_000);
  await retry;
  expect(reads).toBe(2);
  await page.clock.fastForward(10 * 60_000);
  await expect(progress).toContainText("Cleanup is pending.");
  expect(reads).toBe(2);
  await progress.getByRole("button", { name: "Reconnect generation" }).click();
  await expect(progress).toContainText("Generation cancelled.");
  expect(reads).toBe(3);
});

test("retrying a failed standalone run uses its original input and preserves the current composer", async ({
  page,
}) => {
  const { starts } = await serveReviewScenario(page, { failFirst: true });
  await page.goto("/");
  await openEnhanced(page);
  await openRequestComposer(page);
  const input = page.getByRole("textbox", { name: "Request or rough text", exact: true });
  await input.fill("The first request");
  await page.getByRole("button", { name: "Create draft", exact: true }).click();
  const progress = page.getByRole("region", { name: "Organize progress", exact: true });
  await expect(progress).toContainText("Generation failed.");
  const unrelated = "A different unsent request.";
  await input.fill(unrelated);
  await progress.getByRole("button", { name: "Retry generation", exact: true }).click();
  await expect(panel(page)).toBeVisible();
  expect(starts.map(({ body }) => body)).toEqual([
    { kind: "request", text: "The first request" },
    { kind: "request", text: "The first request" },
  ]);
  await (await draftAction(panel(page), "Discard draft")).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard permanently", exact: true })
    .click();
  await expect(input).toHaveValue(unrelated);
});

test("a retried request keeps its original note scope after switching notes", async ({ page }) => {
  const { starts } = await serveReviewScenario(page, { source: planningNote, failFirst: true });
  const otherNote: Note = { ...planningNote, id: sourceId, title: "Other notes" };
  await page.route("**/api/notes", (route) =>
    route.fulfill({ json: { notes: [planningNote, otherNote].map(toListRow) } }),
  );
  await page.route(`**/api/notes/${otherNote.id}`, (route) =>
    route.fulfill({ json: otherNote, headers: compressedHeaders('"other-1"') }),
  );

  await page.goto("/");
  const title = page.getByRole("textbox", { name: "Title", exact: true });
  await expect(title).toHaveValue(planningNote.title);
  await openEnhanced(page);
  await openRequestComposer(page);
  const text = "Create a release checklist.";
  await page.getByRole("textbox", { name: "Request or rough text", exact: true }).fill(text);
  await page.getByRole("button", { name: "Create draft", exact: true }).click();
  const progress = page.getByRole("region", { name: "Organize progress", exact: true });
  await expect(progress).toContainText("Generation failed.");

  await showNotesList(page);
  const notes = page.getByRole("navigation", { name: "Notes", exact: true });
  await notes.getByRole("button", { name: otherNote.title, exact: true }).click();
  await expect(title).toHaveValue(otherNote.title);
  await progress.getByRole("button", { name: "Retry generation", exact: true }).click();
  const reviewOther = page.getByRole("button", { name: "Review other drafts (1)", exact: true });
  await expect(reviewOther).toBeVisible();
  await expect(panel(page)).toBeHidden();
  expect(starts.map(({ body }) => body)).toEqual([
    { kind: "request", text },
    { kind: "request", text },
  ]);

  await notes.getByRole("button", { name: planningNote.title, exact: true }).click();
  await expect(draftEditor(page)).toBeVisible();
  await expect(reviewOther).toBeHidden();

  await page.reload();
  await openEnhanced(page);
  await expect(reviewOther).toBeVisible();
  await reviewOther.click();
  await expect(draftEditor(page)).toBeVisible();
});

for (const overlay of ["actions", "original", "confirmation"] as const) {
  test(`switching notes closes the draft ${overlay} without losing edits`, async ({ page }) => {
    const state = await fixture(page);
    state.resumeDraft();
    let releaseSelection!: () => void;
    const nextNoteReady = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    await page.route("**/api/notes", (route) =>
      route.fulfill({ json: { notes: [state.source, planningNote].map(toListRow) } }),
    );
    await page.route(`**/api/notes/${planningNote.id}`, async (route) => {
      await nextNoteReady;
      await route.fulfill({ json: planningNote, headers: compressedHeaders('"plan-1"') });
    });

    await page.goto("/");
    await openEnhanced(page);
    await expectEditorContent(draftEditor(page), "Generated note");
    await expect(panel(page).getByRole("status")).toBeEmpty();
    state.conflictDraftSave();
    await draftEditor(page).fill("Keep these unsynced draft edits.");
    await expect(panel(page).getByRole("alert")).toContainText("This draft changed elsewhere.");

    await showNotesList(page);
    const notes = page.getByRole("navigation", { name: "Notes", exact: true });
    await notes.getByRole("button", { name: planningNote.title, exact: true }).click();
    let popup: Locator;
    if (overlay === "actions") {
      popup = await draftAction(panel(page), "Original and provenance");
    } else if (overlay === "original") {
      popup = await inspectDraftOriginal(panel(page));
    } else {
      await (await draftAction(panel(page), "Discard draft")).click();
      popup = page.getByRole("alertdialog", { name: "Discard AI draft?", exact: true });
    }
    await expect(popup).toBeVisible();

    releaseSelection();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      planningNote.title,
    );
    await expect(panel(page)).toBeHidden();
    await expect(popup).toBeHidden();

    await notes.getByRole("button", { name: state.source.title, exact: true }).click();
    await expectEditorContent(draftEditor(page), "Keep these unsynced draft edits.");
    await expect(popup).toBeHidden();
  });
}

test("Enhanced history actions only change the generated draft", async ({ page }) => {
  const state = await fixture(page);
  state.resumeDraft();
  await page.goto("/");
  await openEnhanced(page);
  const editor = draftEditor(page);
  await expectEditorContent(editor, "Generated note");
  await editor.fill("Edited draft");
  await (await draftAction(panel(page), "Undo")).click();
  await expectEditorContent(editor, "Generated note");
  await (await draftAction(panel(page), "Redo")).click();
  await expectEditorContent(editor, "Edited draft");
  await page.getByRole("button", { name: "My notes", exact: true }).click();
  const original = page.getByRole("region", { name: "Original note", exact: true });
  await expectEditorContent(
    original.getByRole("textbox", { name: "Note content" }),
    "Original note",
  );
});

test("multiple visible drafts each have a reachable action menu on mobile", async ({ page }) => {
  const state = await fixture(page);
  state.resumeDraft();
  const initial = state.draft!;
  const second = {
    ...initial,
    id: "00000000-0000-4000-8000-000000000304",
    title: "Other draft",
    content: "<div>Other draft content.</div>",
    source: { ...initial.source, noteId: planningNote.id },
  };
  await page.route(organizeWorkUrl, (route) =>
    route.fulfill({ json: { runs: [], drafts: [initial, second] } }),
  );
  await page.route(`**/api/note-drafts/${second.id}*`, (route) =>
    route.fulfill({ json: second, headers: compressedHeaders(second.etag) }),
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await openEnhanced(page);
  await page.getByRole("button", { name: "Review other drafts (1)", exact: true }).click();
  await expect(panel(page)).toHaveCount(2);
  await expect(page.locator("#organize-drafts")).toHaveAttribute("data-multiple", "true");
  const actionButtons = panel(page).getByRole("button", { name: "Draft actions", exact: true });
  const firstPosition = await actionButtons.nth(0).boundingBox();
  const secondPosition = await actionButtons.nth(1).boundingBox();
  expect(Math.abs(secondPosition!.y - firstPosition!.y)).toBeGreaterThan(firstPosition!.height);

  for (const index of [0, 1]) {
    const viewOriginal = await draftAction(panel(page).nth(index), "Original and provenance");
    await expect(viewOriginal).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(viewOriginal).toBeHidden();
  }
});

test("a draft for another note stays reviewable without blocking Enhance", async ({ page }) => {
  const state = await fixture(page);
  state.resumeDraft();
  const otherRunId = "00000000-0000-4000-8000-000000000303";
  await page.route("**/api/notes", (route) =>
    route.fulfill({ json: { notes: [state.source, planningNote].map(toListRow) } }),
  );
  await page.route(`**/api/notes/${planningNote.id}`, (route) =>
    route.fulfill({ json: planningNote, headers: compressedHeaders('"plan-1"') }),
  );
  await page.route(`**/api/notes/${planningNote.id}/organize`, (route) =>
    route.fulfill({ status: 202, json: { runId: otherRunId, status: "accepted" } }),
  );
  await page.route(`**/api/organize-runs/${otherRunId}`, (route) =>
    route.fulfill({ json: { runId: otherRunId, status: "running", phase: "writing" } }),
  );

  await page.goto("/");
  await openEnhanced(page);
  await expectEditorContent(draftEditor(page), "Generated note");
  const enhancedNotes = page.getByRole("region", { name: "Enhanced notes" });
  await expect(enhancedNotes).toBeHidden();

  await showNotesList(page);
  const notes = page.getByRole("navigation", { name: "Notes", exact: true });
  await notes.getByRole("button", { name: planningNote.title, exact: true }).click();
  await expect(panel(page)).toBeHidden();
  await openRequestComposer(page);
  const request = page.getByRole("textbox", { name: "Request or rough text", exact: true });
  await request.fill("An unsent request for later.");

  await page.getByRole("button", { name: "Review other drafts (1)", exact: true }).click();
  await expectEditorContent(draftEditor(page), "Generated note");
  await expect(request).toBeHidden();
  await page.getByRole("button", { name: "Hide other drafts", exact: true }).click();
  await expect(request).toHaveValue("An unsent request for later.");

  const started = page.waitForRequest(`**/api/notes/${planningNote.id}/organize`);
  await enhancedNotes.getByRole("button", { name: "Enhance notes", exact: true }).click();
  expect((await started).headers()["if-match"]).toBe('"plan-1"');
  await expect(enhancedNotes.getByRole("status")).toHaveText("Enhancing your notes...");
  expect(state.starts).toHaveLength(0);

  await notes.getByRole("button", { name: state.source.title, exact: true }).click();
  await expectEditorContent(draftEditor(page), "Generated note");
  await expect(request).toBeHidden();
});
