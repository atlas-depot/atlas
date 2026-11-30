import { expect, test, type Page } from "@playwright/test";
import { noteContentSchema, type Note } from "../shared/notes.ts";
import { noteDraftSchema } from "../shared/drafts.ts";
import { blockNoteDocumentSchema } from "../shared/document.ts";
import { expectEditorContent } from "./notes-editor.ts";

const sourceId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const draftId = runId; // Handoff uses the run ID for the draft.
const savedId = "00000000-0000-4000-8000-000000000004";
const date = "2026-11-05T12:00:00.000Z";
/** GET /api/notes rows carry no content; per-note routes return the full note. */
const listRow = ({
  content: _content,
  original: _original,
  generation: _generation,
  ...row
}: Note) => row;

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
  let run = false;
  let failGeneration = false;
  let failSourceSave = false;
  let conflictDraftSave = false;
  let loseFinalSave = false;
  let loseDraftSave = false;
  let loseDiscard = false;
  let loseHandoff = false;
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
    route.fulfill({ json: { notes: [source, ...(saved ? [saved] : [])].map(listRow) } }),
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
  await page.route("**/api/organize-work*", (route) =>
    route.fulfill({
      json: {
        runs: run ? [{ runId, noteId: sourceId }] : [],
        drafts: storedDraft ? [storedDraft] : [],
      },
    }),
  );
  await page.route("**/api/conversations*", (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  await page.route(`**/api/notes/${sourceId}/organize`, (route) => {
    starts.push(route.request().headers()["if-match"]);
    run = true;
    return route.fulfill({ status: 202, json: { runId, status: "accepted" } });
  });
  await page.route(`**/api/organize-runs/${runId}`, (route) =>
    route.fulfill({
      json: failGeneration
        ? { runId, status: "failed", reason: "generation_failed" }
        : {
            runId,
            status: "draft",
            draft: { markdown: "Generated note", sources: [] },
            source: { noteId: sourceId, revision: sourceRevision, stale: false },
          },
    }),
  );
  await page.route(`**/api/organize-runs/${runId}/handoff`, (route) => {
    handoffs++;
    run = false;
    storedDraft ??= makeDraft();
    if (loseHandoff) {
      loseHandoff = false;
      return route.abort("failed");
    }
    return route.fulfill({ json: storedDraft, headers: compressedHeaders(storedDraft.etag) });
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
    failGeneration(value: boolean) {
      failGeneration = value;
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
    loseHandoff() {
      loseHandoff = true;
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
    resumeRun() {
      run = true;
    },
  };
}
const panel = (page: Page) => page.getByRole("region", { name: "AI draft", exact: true });
const draftEditor = (page: Page) =>
  panel(page).getByRole("textbox", { name: /^(Note content|Markdown source)$/ });

test("Save & organize binds the saved revision and preserves source while draft edits survive reload", async ({
  page,
}, testInfo) => {
  const state = await fixture(page);
  await page.goto("/");
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Saved source revision");
  await page.getByRole("button", { name: "Save & organize", exact: true }).click();
  await expect(panel(page)).toBeVisible();
  expect(state.starts).toEqual(['"source-2"']);
  expect(state.sourceWrites).toHaveLength(1);
  expect(state.handoffs).toBe(1);
  await expect(page.getByRole("button", { name: "Organize", exact: true })).toBeDisabled();
  await expectEditorContent(draftEditor(page), "Generated note");
  await draftEditor(page).fill("My revised generated note");
  await expect(panel(page).getByRole("status")).toHaveText("Draft saved");
  await page.reload();
  await expectEditorContent(draftEditor(page), "My revised generated note");
  await expect(panel(page).getByRole("link", { name: "Reference" })).toHaveAttribute(
    "href",
    "https://example.com/reference",
  );
  await expect(page.locator("main > header").getByRole("status")).toHaveText("Saved");
  await expect(
    panel(page).locator("header").getByRole("button", { name: "Save as new note", exact: true }),
  ).toBeVisible();
  const originalBox = await page
    .getByRole("region", { name: "Original note", exact: true })
    .boundingBox();
  const aiBox = await panel(page).boundingBox();
  expect(originalBox).not.toBeNull();
  expect(aiBox).not.toBeNull();
  if (originalBox && aiBox)
    expect(aiBox.x).toBeGreaterThanOrEqual(originalBox.x + originalBox.width);
  await page.screenshot({ path: testInfo.outputPath("ai-draft-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("ai-draft-mobile.png"), fullPage: true });
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.source.content).toBe("Original note");
  expect(state.saved?.id).toBe(savedId);
  expect(state.saved?.origin?.sourceNoteId).toBe(sourceId);
});

test("a source save conflict never starts generation", async ({ page }) => {
  const state = await fixture(page);
  state.failSourceSave();
  await page.goto("/");
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Keep my text");
  await page.getByRole("button", { name: "Save & organize", exact: true }).click();
  await expect(page.getByRole("button", { name: "Compare latest", exact: true })).toBeVisible();
  expect(state.starts).toEqual([]);
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Keep my text",
  );
});

test("existing work reconnects without another start and a deleted-source draft can be discarded", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeRun();
  await page.goto("/");
  await expect(draftEditor(page)).toBeVisible();
  expect(state.starts).toEqual([]);
  state.resumeDraft({ deleted: true });
  await page.reload();
  await expect(panel(page)).toContainText("The source note was deleted.");
  await panel(page).getByRole("button", { name: "Discard draft", exact: true }).click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(panel(page)).toBeVisible();
  await panel(page).getByRole("button", { name: "Discard draft", exact: true }).click();
  await page.getByRole("button", { name: "Discard permanently", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.source.content).toBe("Original note");
});

test("failed generation offers an explicit retry and a lost final save recovers one note", async ({
  page,
}) => {
  const state = await fixture(page);
  state.failGeneration(true);
  await page.goto("/");
  await page.getByRole("button", { name: "Organize", exact: true }).click();
  await expect(page.getByRole("region", { name: "Organize progress" })).toContainText(
    "Generation failed",
  );
  state.failGeneration(false);
  await page.getByRole("button", { name: "Retry generation", exact: true }).click();
  await expect(draftEditor(page)).toBeVisible();
  await page.clock.install();
  state.loseFinalSave();
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
  await expect(panel(page)).toContainText("Could not confirm the new note was saved.");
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

test("lost handoff, autosave and discard responses reconcile committed state", async ({ page }) => {
  const state = await fixture(page);
  state.loseHandoff();
  await page.goto("/");
  await page.getByRole("button", { name: "Organize", exact: true }).click();
  await expect(draftEditor(page)).toBeVisible();
  expect(state.handoffs).toBe(1);
  state.loseDraftSave();
  await draftEditor(page).fill("Recovered draft edits");
  await expect(panel(page).getByRole("status")).toHaveText("Draft saved");
  await expect(panel(page).getByRole("alert")).toHaveCount(0);
  await page.reload();
  await expectEditorContent(draftEditor(page), "Recovered draft edits");
  state.loseDiscard();
  await panel(page).getByRole("button", { name: "Discard draft", exact: true }).click();
  await page.getByRole("button", { name: "Discard permanently", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.draft).toBeNull();
});

test("running work reconnects and cancellation never creates a note", async ({ page }) => {
  const state = await fixture(page);
  state.resumeRun();
  let cancelled = false;
  let interrupted = true;
  await page.route(`**/api/organize-runs/${runId}`, (route) => {
    if (interrupted) return route.abort("failed");
    return route.fulfill({
      json: cancelled
        ? { runId, status: "cancelled" }
        : { runId, status: "running", phase: "researching", stalled: true },
    });
  });
  await page.route(`**/api/organize-runs/${runId}/cancel`, (route) => {
    cancelled = true;
    return route.fulfill({ json: { runId, status: "cancelled" } });
  });
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Organize progress" })).toContainText(
    "Connection interrupted.",
  );
  interrupted = false;
  await page.getByRole("button", { name: "Reconnect generation", exact: true }).click();
  await expect(page.getByRole("region", { name: "Organize progress" })).toContainText(
    "Researching sources...",
  );
  await expect(page.getByRole("region", { name: "Organize progress" })).toContainText(
    "No recent progress.",
  );
  await page.getByRole("button", { name: "Cancel generation", exact: true }).click();
  await expect(page.getByRole("region", { name: "Organize progress" })).toContainText(
    "Generation cancelled.",
  );
  expect(state.starts).toEqual([]);
  expect(state.handoffs).toBe(0);
  expect(state.saved).toBeNull();
});

test("a rejected final save can reload the current draft and save with its new revision", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  state.conflictFinalSave();
  await page.goto("/");
  await expect(draftEditor(page)).toBeVisible();
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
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
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.saved?.title).toBe("Recovered current revision");
  expect(state.saves).toBe(2);
});

test("reconnecting other work does not erase local edits to a remotely removed draft", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  if (state.draft) state.draft.source.noteId = savedId;
  await page.goto("/");
  await expect(draftEditor(page)).toBeVisible();
  await page.route("**/api/organize-work*", (route) =>
    route.fulfill({ json: { runs: [], drafts: [] } }),
  );
  await page.route(`**/api/notes/${sourceId}/organize`, (route) => route.abort("failed"));
  await draftEditor(page).fill("Do not lose these local edits");
  await page.getByRole("button", { name: "Organize", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Could not confirm Organize started" }),
  ).toBeVisible();
  await expectEditorContent(draftEditor(page), "Do not lose these local edits");
});

test("session revalidation pauses draft autosave and account switching clears private draft state", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  await page.clock.install({ time: new Date(date) });
  await page.goto("/");
  await expect(draftEditor(page)).toBeVisible();
  // Settle the initial Markdown import, then freeze the edit-to-focus interval.
  await page.clock.pauseAt(new Date("2026-11-05T12:01:00.000Z"));
  await expect.poll(() => typeof state.draft?.content).toBe("object");
  await expect(panel(page).getByRole("status")).toHaveText("Draft saved");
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
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await expect(page.getByText("Checking your session. Note requests are paused.")).toBeVisible();
  await page.clock.fastForward(1_000);
  expect(writes).toBe(0);
  await page.route("**/api/organize-work*", (route) =>
    route.fulfill({ json: { runs: [], drafts: [] } }),
  );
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
  await expect(
    panel(page).getByRole("textbox", { name: "Note content", exact: true }),
  ).toBeVisible();
  await expect(
    panel(page).getByRole("textbox", { name: "Markdown source", exact: true }),
  ).toHaveCount(0);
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
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.saved?.content).toEqual(persisted);
  expect(state.source.content).toBe("Original note");
});

test("unsupported generated Markdown stays exact editable source with no remote image loading", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  const markdown =
    "<div>Keep literal HTML</div>\n\n![Private diagram](https://untrusted.example.test/private.png)";
  if (state.draft) state.draft.content = markdown;
  const remoteRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("untrusted.example.test")) remoteRequests.push(request.url());
  });
  await page.goto("/");
  await expect(
    panel(page).getByRole("textbox", { name: "Markdown source", exact: true }),
  ).toHaveValue(markdown);
  await expect(panel(page).getByRole("textbox", { name: "Note content", exact: true })).toHaveCount(
    0,
  );
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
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
  await expect(draftEditor(page)).toBeVisible();
  await page.clock.runFor(1_000);
  await expect.poll(() => typeof state.draft?.content).toBe("object");
  await expect(panel(page).getByRole("status")).toHaveText("Draft saved");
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
  await page.clock.fastForward(10_001);
  await refreshed;
  await expect(
    panel(page).getByRole("alert").filter({ hasText: "This draft changed elsewhere." }),
  ).toBeVisible();
  expect(await draftEditor(page).evaluate((element) => element.textContent?.length)).toBe(
    oversized.length,
  );
  await expect(
    panel(page).getByRole("button", { name: "Save as new note", exact: true }),
  ).toBeDisabled();
  await panel(page).getByRole("button", { name: "Reload saved draft", exact: true }).click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  expect(await draftEditor(page).evaluate((element) => element.textContent?.length)).toBe(
    oversized.length,
  );
  await expect(
    panel(page).getByRole("alert").filter({ hasText: "This content cannot be saved yet." }),
  ).toBeVisible();
});

test("a confirmed missing run can be dismissed without stranding Organize", async ({ page }) => {
  const state = await fixture(page);
  state.resumeRun();
  await page.route(`**/api/organize-runs/${runId}`, (route) =>
    route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } }),
  );
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Dismiss generation", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel generation", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Organize", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Dismiss generation", exact: true }).click();
  await expect(page.getByRole("region", { name: "Organize progress", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Organize", exact: true })).toBeEnabled();
  expect(state.starts).toEqual([]);
});

test("a missing run recovers an already delivered draft before offering dismissal", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeRun();
  state.resumeDraft();
  let reads = 0;
  await page.route("**/api/organize-work*", (route) =>
    route.fulfill({
      json: { runs: [{ runId, noteId: sourceId }], drafts: reads++ === 0 ? [] : [state.draft] },
    }),
  );
  await page.route(`**/api/organize-runs/${runId}`, (route) =>
    route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } }),
  );
  await page.goto("/");
  await expect(draftEditor(page)).toBeVisible();
  await expect(page.getByRole("region", { name: "Organize progress", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Dismiss generation", exact: true })).toHaveCount(
    0,
  );
  expect(state.starts).toEqual([]);
});

test("missing run recovery stays retryable while the delivered-draft check is unavailable", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeRun();
  let reads = 0;
  await page.route("**/api/organize-work*", (route) =>
    reads++ === 0
      ? route.fulfill({ json: { runs: [{ runId, noteId: sourceId }], drafts: [] } })
      : route.abort("failed"),
  );
  await page.route(`**/api/organize-runs/${runId}`, (route) =>
    route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } }),
  );
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Reconnect generation", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Dismiss generation", exact: true })).toHaveCount(
    0,
  );
});

test("invalid source-mode draft edits show validation and recover after correction", async ({
  page,
}) => {
  const state = await fixture(page);
  state.resumeDraft();
  const original = "<div>Keep this source</div>";
  if (state.draft) state.draft.content = original;
  await page.goto("/");
  const editor = panel(page).getByRole("textbox", { name: "Markdown source", exact: true });
  await expect(editor).toHaveValue(original);
  await editor.fill(original + "\u0000");
  await expect(panel(page).getByRole("alert")).toContainText("This content cannot be saved yet.");
  await expect(
    panel(page).getByRole("button", { name: "Save as new note", exact: true }),
  ).toBeDisabled();
  expect(state.draft?.content).toBe(original);
  await editor.fill(original + " corrected");
  await expect(panel(page).getByRole("alert")).toHaveCount(0);
  await expect(
    panel(page).getByRole("button", { name: "Save as new note", exact: true }),
  ).toBeEnabled();
  await expect.poll(() => state.draft?.content).toBe(original + " corrected");
  await panel(page)
    .getByRole("textbox", { name: "Draft title", exact: true })
    .fill("Bad\u0000title");
  await expect(panel(page).getByRole("alert")).toContainText("This content cannot be saved yet.");
  await expect(
    panel(page).getByRole("button", { name: "Save as new note", exact: true }),
  ).toBeDisabled();
  await panel(page)
    .getByRole("textbox", { name: "Draft title", exact: true })
    .fill("Corrected title");
  await expect(panel(page).getByRole("alert")).toHaveCount(0);
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.saved?.content).toBe(original + " corrected");
  expect(state.saved?.title).toBe("Corrected title");
});

for (const settled of [false, true]) {
  test(`a delayed recovery list cannot ${settled ? "resurrect a dismissed" : "erase a newly started"} run`, async ({
    page,
  }) => {
    await fixture(page);
    let listCalls = 0;
    let releaseList: (() => void) | undefined;
    const delayed = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    await page.route("**/api/organize-work*", async (route) => {
      if (++listCalls === 3) {
        await delayed;
        return route.fulfill({
          json: { runs: settled ? [{ runId, noteId: sourceId }] : [], drafts: [] },
        });
      }
      return route.fulfill({ json: { runs: [], drafts: [] } });
    });
    let starts = 0;
    await page.route(`**/api/notes/${sourceId}/organize`, (route) =>
      ++starts === 1
        ? route.abort("failed")
        : route.fulfill({ status: 202, json: { runId, status: "accepted" } }),
    );
    let cancelled = false;
    await page.route(`**/api/organize-runs/${runId}`, (route) =>
      route.fulfill({
        json: cancelled
          ? { runId, status: "cancelled" }
          : { runId, status: "running", phase: "writing" },
      }),
    );
    await page.route(`**/api/organize-runs/${runId}/cancel`, (route) => {
      cancelled = true;
      return route.fulfill({ json: { runId, status: "cancelled" } });
    });
    await page.goto("/");
    await page.getByRole("button", { name: "Organize", exact: true }).click();
    await page.getByRole("button", { name: "Reconnect", exact: true }).click();
    await expect.poll(() => listCalls).toBe(3);
    await page.getByRole("button", { name: "Organize", exact: true }).click();
    const progress = page.getByRole("region", { name: "Organize progress", exact: true });
    await expect(progress).toContainText("Writing your draft");
    if (settled) {
      await page.getByRole("button", { name: "Cancel generation", exact: true }).click();
      await page.getByRole("button", { name: "Dismiss generation", exact: true }).click();
      await expect(progress).toHaveCount(0);
    }
    const received = page.waitForResponse((response) =>
      response.url().includes("/api/organize-work"),
    );
    releaseList?.();
    await (await received).finished();
    await page.evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    if (settled) {
      await expect(progress).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Organize", exact: true })).toBeEnabled();
    } else {
      await expect(progress).toBeVisible();
      await expect(page.getByRole("button", { name: "Organize", exact: true })).toBeDisabled();
    }
    expect(starts).toBe(2);
  });
}

for (const changed of ["edited", "deleted"] as const) {
  test(`an uncertain Save whose created note was ${changed} keeps inspectable text and closes only locally`, async ({
    page,
  }) => {
    const state = await fixture(page);
    state.resumeDraft();
    await page.goto("/");
    await expect(draftEditor(page)).toBeVisible();
    state.loseFinalSave();
    await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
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
          ].map(listRow),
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
    if (changed === "edited")
      await expect(
        page
          .getByRole("navigation", { name: "Notes", exact: true })
          .getByRole("button", { name: "Changed elsewhere", exact: true }),
      ).toBeVisible();
    await panel(page).getByRole("button", { name: "Close panel", exact: true }).click();
    await page.getByRole("button", { name: "Keep panel open", exact: true }).click();
    await expectEditorContent(draftEditor(page), "Generated note");
    await panel(page).getByRole("button", { name: "Close panel", exact: true }).click();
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

test("a source changed after handoff keeps the draft's bound origin when saved", async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Organize", exact: true }).click();
  await expect(draftEditor(page)).toBeVisible();
  expect(state.draft?.source.revision).toBe(1);
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Source edited later");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => state.source.title).toBe("Source edited later");
  await page.reload();
  await expect(panel(page)).toContainText(
    "The source note has changed. This draft belongs to an older version.",
  );
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(state.saved?.origin).toEqual({
    sourceNoteId: sourceId,
    sourceRevision: 1,
    sources: [{ id: "ref-1", title: "Reference", url: "https://example.com/reference" }],
  });
  expect(state.source.title).toBe("Source edited later");
});

test("an uncertain source-mode save leaves its exact text selectable and copyable", async ({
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
  const editor = panel(page).getByRole("textbox", { name: "Markdown source", exact: true });
  await expect(editor).toHaveValue(source);
  state.loseFinalSave();
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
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
  await editor.focus();
  await expect(editor).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate("navigator.clipboard.readText()")).toBe(source);
  await page.keyboard.type("Must not replace the draft");
  await expect(editor).toHaveValue(source);
  expect(state.saves).toBe(1);
});

test("standalone request creates a draft with no saved note selected, shows provenance beside original, saves and inspects original request", async ({
  page,
}, testInfo) => {
  const requestText = "Create a note titled Review checklist: check the source links.";
  const requestRunId = "00000000-0000-4000-8000-000000000101";
  const savedReviewId = "00000000-0000-4000-8000-000000000102";
  const generatedAt = "2026-11-30T08:15:00.000Z";
  const modelId = "gemini-2.5-flash";
  const starts: { body: unknown; idempotencyKey: string | null; ifMatch: string | null }[] = [];
  let activeRun = false;
  let storedDraft: {
    id: string;
    title: string;
    content: string | Record<string, unknown>;
    etag: string;
    source: null;
    sources: { id: string; title: string; url: string }[];
    original: { kind: "request"; text: string };
    generation: { generatedAt: string; runtimeModelId: string };
    expiresAt: string;
    updatedAt: string;
  } | null = null;
  let draftRevision = 1;
  let savedNote: Note | null = null;

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        user: { id: "user_alice", email: "alice@example.test", firstName: "Alice", lastName: null },
      },
    }),
  );
  await page.route("**/api/conversations*", (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  await page.route("**/api/organize-requests", (route) =>
    route.fulfill({ json: { requests: [] } }),
  );
  await page.route("**/api/notes", (route) =>
    route.fulfill({ json: { notes: savedNote ? [listRow(savedNote)] : [] } }),
  );
  await page.route(`**/api/notes/${savedReviewId}*`, (route) => {
    if (!savedNote) return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
    const includeOriginal =
      new URL(route.request().url()).searchParams.get("include") === "original";
    const { original, generation, ...base } = savedNote;
    return route.fulfill({
      json: includeOriginal ? { ...base, original, generation } : base,
      headers: compressedHeaders('"review-1"'),
    });
  });
  await page.route("**/api/organize-work*", (route) => {
    const includeRequests =
      new URL(route.request().url()).searchParams.get("include") === "requests";
    const drafts =
      includeRequests && storedDraft
        ? [
            (() => {
              const { original: _o, generation: _g, ...plain } = storedDraft;
              return plain;
            })(),
          ]
        : [];
    return route.fulfill({
      json: {
        runs: includeRequests && activeRun ? [{ runId: requestRunId, noteId: null }] : [],
        drafts,
      },
    });
  });
  await page.route("**/api/organize-runs", (route) => {
    starts.push({
      body: route.request().postDataJSON(),
      idempotencyKey: route.request().headers()["idempotency-key"] ?? null,
      ifMatch: route.request().headers()["if-match"] ?? null,
    });
    activeRun = true;
    return route.fulfill({ status: 202, json: { runId: requestRunId, status: "accepted" } });
  });
  await page.route(`**/api/organize-runs/${requestRunId}`, (route) =>
    route.fulfill({
      json: {
        runId: requestRunId,
        status: "draft",
        source: null,
        draft: {
          title: "Review checklist",
          markdown: "- Check every source link before publishing.",
          sources: [],
          generation: { generatedAt, runtimeModelId: modelId },
        },
      },
    }),
  );
  await page.route(`**/api/organize-runs/${requestRunId}/handoff`, (route) => {
    activeRun = false;
    storedDraft = {
      id: requestRunId,
      title: "Review checklist",
      content: "- Check every source link before publishing.",
      etag: `"req-draft-${draftRevision}"`,
      source: null,
      sources: [],
      original: { kind: "request", text: requestText },
      generation: { generatedAt, runtimeModelId: modelId },
      expiresAt: "2099-11-06T12:00:00.000Z",
      updatedAt: date,
    };
    const { original: _o, generation: _g, ...plain } = storedDraft;
    return route.fulfill({ json: plain, headers: compressedHeaders(storedDraft.etag) });
  });
  await page.route(`**/api/note-drafts/${requestRunId}**`, (route) => {
    if (!storedDraft) return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/save") && route.request().method() === "POST") {
      const parsed = noteContentSchema.parse(route.request().postDataJSON());
      savedNote = {
        id: savedReviewId,
        title: parsed.title,
        content: parsed.content,
        origin: { sourceNoteId: null, sourceRevision: null, sources: [] },
        original: storedDraft.original,
        generation: storedDraft.generation,
        createdAt: date,
        updatedAt: date,
      };
      storedDraft = null;
      const { original: _o, generation: _g, ...base } = savedNote;
      return route.fulfill({
        status: 201,
        json: base,
        headers: compressedHeaders('"review-1"'),
      });
    }
    if (route.request().method() === "PUT") {
      const parsed = noteContentSchema.parse(route.request().postDataJSON());
      draftRevision += 1;
      storedDraft = {
        ...storedDraft,
        ...parsed,
        etag: `"req-draft-${draftRevision}"`,
      };
      const { original: _o, generation: _g, ...plain } = storedDraft;
      return route.fulfill({ json: plain, headers: compressedHeaders(storedDraft.etag) });
    }
    const includeOriginal = url.searchParams.get("include") === "original";
    const { original: _o, generation: _g, ...plain } = storedDraft;
    return route.fulfill({
      json: includeOriginal ? storedDraft : plain,
      headers: compressedHeaders(storedDraft.etag),
    });
  });

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await expect(page.getByText("No notes yet. Create a new note to get started.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save & organize", exact: true })).toBeDisabled();

  const requestInput = page.getByRole("textbox", { name: "Request or rough text", exact: true });
  await expect(requestInput).toBeVisible();
  await requestInput.fill(requestText);
  await page.getByRole("button", { name: "Create draft", exact: true }).click();

  await expect(panel(page)).toBeVisible();
  expect(starts).toHaveLength(1);
  expect(starts[0].body).toEqual({ kind: "request", text: requestText });
  expect(starts[0].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
  expect(starts[0].ifMatch).toBeNull();

  await expect(panel(page)).toContainText("Model-generated draft");
  const provenance = panel(page).getByLabel("Draft provenance");
  await expect(provenance).toContainText("Request");
  await expect(provenance).toContainText(modelId);
  await expect(provenance.locator(`time[datetime="${generatedAt}"]`)).toBeVisible();

  const submittedOriginal = panel(page).getByRole("region", {
    name: "Submitted original",
    exact: true,
  });
  await expect(submittedOriginal).toContainText(requestText);
  await expect(panel(page).getByRole("textbox", { name: "Draft title", exact: true })).toHaveValue(
    "Review checklist",
  );
  await expectEditorContent(draftEditor(page), /Check every source link before publishing\./);

  // Desktop side-by-side: Submitted original sits beside the editable draft with zero overflow.
  const originalPaneBox = await submittedOriginal.boundingBox();
  const draftPaneBox = await panel(page).locator(".ai-draft-editor-pane").boundingBox();
  expect(originalPaneBox).not.toBeNull();
  expect(draftPaneBox).not.toBeNull();
  if (originalPaneBox && draftPaneBox) {
    expect(draftPaneBox.x).toBeGreaterThanOrEqual(originalPaneBox.x + originalPaneBox.width);
  }
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("issue-115-standalone-desktop.png"),
    fullPage: true,
  });

  // Mobile switcher shows Original and Editable draft without losing edits or overflowing.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel(page).getByRole("button", { name: "Original", exact: true })).toBeVisible();
  await panel(page).getByRole("button", { name: "Original", exact: true }).click();
  await expect(submittedOriginal).toBeVisible();
  await expect(panel(page).getByRole("textbox", { name: "Draft title", exact: true })).toBeHidden();
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("issue-115-standalone-mobile.png"),
    fullPage: true,
  });
  await panel(page).getByRole("button", { name: "Editable draft", exact: true }).click();
  await expect(
    panel(page).getByRole("textbox", { name: "Draft title", exact: true }),
  ).toBeVisible();

  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);

  const noteItems = page.getByRole("navigation", { name: "Notes", exact: true }).locator("li");
  await expect(noteItems).toHaveCount(1);
  await page
    .getByRole("navigation", { name: "Notes", exact: true })
    .getByRole("button", { name: "Review checklist", exact: true })
    .click();

  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Review checklist",
  );
  const details = page.getByRole("region", { name: "Note details", exact: true });
  await expect(details).toContainText("AI-generated");
  await expect(details).toContainText("Request");
  await details.getByRole("button", { name: "Inspect original", exact: true }).click();

  const originalPanel = page.getByRole("region", { name: "Original input", exact: true });
  await expect(originalPanel).toBeVisible();
  await expect(originalPanel).toContainText(requestText);
  await expect(originalPanel).toContainText(modelId);
  await expect(originalPanel.locator(`time[datetime="${generatedAt}"]`)).toBeVisible();
});

test("instructed organize of Planning notes compares exact original, preserves mobile edits across view switches, and handles discard, failure, and lost save", async ({
  page,
}, testInfo) => {
  const planningId = "00000000-0000-4000-8000-000000000201";
  const savedOrganizedId = "00000000-0000-4000-8000-000000000209";
  const instructionText = "Organize with an objective, method, and open questions.";
  const planningBody =
    "Test size: 24 participants\nTarget: 95% completion rate\nRough study notes.";
  const generatedAt = "2026-11-30T09:00:00.000Z";
  const modelId = "gemini-2.5-pro";
  const planningNote: Note = {
    id: planningId,
    title: "Planning notes",
    content: planningBody,
    createdAt: date,
    updatedAt: date,
  };
  let runCounter = 0;
  let activeRun: { runId: string; shouldFail: boolean; instruction: string } | null = null;
  let storedDraft: {
    id: string;
    title: string;
    content: string | Record<string, unknown>;
    etag: string;
    source: { noteId: string; revision: number; stale: boolean; deleted: boolean };
    sources: { id: string; title: string; url: string }[];
    original: {
      kind: "note";
      noteId: string;
      revision: number;
      title: string;
      content: string;
      instruction?: string;
    };
    generation: { generatedAt: string; runtimeModelId: string };
    expiresAt: string;
    updatedAt: string;
  } | null = null;
  let draftRevision = 1;
  let savedNote: Note | null = null;
  let loseNextFinalSave = false;
  let saveCalls = 0;
  const runRequests: { body: unknown; ifMatch: string | null; key: string | null }[] = [];

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        user: { id: "user_alice", email: "alice@example.test", firstName: "Alice", lastName: null },
      },
    }),
  );
  await page.route("**/api/conversations*", (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  await page.route("**/api/organize-requests", (route) =>
    route.fulfill({ json: { requests: [] } }),
  );
  await page.route("**/api/notes", (route) =>
    route.fulfill({
      json: { notes: [planningNote, ...(savedNote ? [savedNote] : [])].map(listRow) },
    }),
  );
  await page.route(`**/api/notes/${planningId}*`, (route) =>
    route.fulfill({ json: planningNote, headers: compressedHeaders('"plan-1"') }),
  );
  await page.route(`**/api/notes/${savedOrganizedId}*`, (route) => {
    if (!savedNote) return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
    return route.fulfill({ json: savedNote, headers: compressedHeaders('"org-1"') });
  });
  await page.route("**/api/organize-work*", (route) => {
    const drafts = storedDraft
      ? [
          (() => {
            const { original: _o, generation: _g, ...plain } = storedDraft;
            return plain;
          })(),
        ]
      : [];
    return route.fulfill({
      json: {
        runs: activeRun ? [{ runId: activeRun.runId, noteId: planningId }] : [],
        drafts,
      },
    });
  });
  await page.route("**/api/organize-runs", (route) => {
    const body = route.request().postDataJSON() as {
      kind: "note";
      noteId: string;
      instruction?: string;
    };
    runRequests.push({
      body,
      ifMatch: route.request().headers()["if-match"] ?? null,
      key: route.request().headers()["idempotency-key"] ?? null,
    });
    runCounter += 1;
    const nextRunId = `00000000-0000-4000-8000-00000000021${runCounter}`;
    activeRun = {
      runId: nextRunId,
      shouldFail: runCounter === 1,
      instruction: body.instruction ?? "",
    };
    return route.fulfill({ status: 202, json: { runId: nextRunId, status: "accepted" } });
  });
  await page.route("**/api/organize-runs/**", (route) => {
    const url = new URL(route.request().url());
    const segments = url.pathname.split("/").filter(Boolean);
    const currentRunId = segments[2];
    const action = segments[3];
    if (action === "handoff" && activeRun && activeRun.runId === currentRunId) {
      const instruction = activeRun.instruction;
      activeRun = null;
      draftRevision = 1;
      storedDraft = {
        id: currentRunId,
        title: "Structured planning notes",
        content:
          "## Objective\nValidate completion with 24 participants.\n\n## Method\nTarget 95% completion rate.\n\n## Open questions\n- Confirm recruitment timeline.",
        etag: `"plan-draft-${draftRevision}"`,
        source: { noteId: planningId, revision: 1, stale: false, deleted: false },
        sources: [],
        original: {
          kind: "note",
          noteId: planningId,
          revision: 1,
          title: planningNote.title,
          content: planningBody,
          instruction,
        },
        generation: { generatedAt, runtimeModelId: modelId },
        expiresAt: "2099-11-06T12:00:00.000Z",
        updatedAt: date,
      };
      const { original: _o, generation: _g, ...plain } = storedDraft;
      return route.fulfill({ json: plain, headers: compressedHeaders(storedDraft.etag) });
    }
    if (!activeRun || activeRun.runId !== currentRunId) {
      return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
    }
    if (activeRun.shouldFail) {
      return route.fulfill({
        json: { runId: currentRunId, status: "failed", reason: "generation_failed" },
      });
    }
    return route.fulfill({
      json: {
        runId: currentRunId,
        status: "draft",
        source: { noteId: planningId, revision: 1, stale: false },
        draft: {
          title: "Structured planning notes",
          markdown:
            "## Objective\nValidate completion with 24 participants.\n\n## Method\nTarget 95% completion rate.\n\n## Open questions\n- Confirm recruitment timeline.",
          sources: [],
          generation: { generatedAt, runtimeModelId: modelId },
        },
      },
    });
  });
  await page.route("**/api/note-drafts/**", (route) => {
    const url = new URL(route.request().url());
    if (!storedDraft && !url.pathname.endsWith("/save")) {
      return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
    }
    if (url.pathname.endsWith("/save") && route.request().method() === "POST") {
      const parsed = noteContentSchema.parse(route.request().postDataJSON());
      if (!savedNote) {
        saveCalls += 1;
        savedNote = {
          id: savedOrganizedId,
          title: parsed.title,
          content: parsed.content,
          origin: { sourceNoteId: planningId, sourceRevision: 1, sources: [] },
          original: storedDraft?.original,
          generation: storedDraft?.generation,
          createdAt: date,
          updatedAt: date,
        };
      }
      if (loseNextFinalSave) {
        loseNextFinalSave = false;
        return route.abort("failed");
      }
      storedDraft = null;
      const { original: _o, generation: _g, ...base } = savedNote;
      return route.fulfill({
        status: 201,
        json: base,
        headers: compressedHeaders('"org-1"'),
      });
    }
    if (route.request().method() === "DELETE") {
      storedDraft = null;
      return route.fulfill({ status: 204 });
    }
    if (route.request().method() === "PUT" && storedDraft) {
      const parsed = noteContentSchema.parse(route.request().postDataJSON());
      draftRevision += 1;
      storedDraft = { ...storedDraft, ...parsed, etag: `"plan-draft-${draftRevision}"` };
      const { original: _o, generation: _g, ...plain } = storedDraft;
      return route.fulfill({ json: plain, headers: compressedHeaders(storedDraft.etag) });
    }
    if (!storedDraft) return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
    const includeOriginal = url.searchParams.get("include") === "original";
    const { original: _o, generation: _g, ...plain } = storedDraft;
    return route.fulfill({
      json: includeOriginal ? storedDraft : plain,
      headers: compressedHeaders(storedDraft.etag),
    });
  });

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Planning notes",
  );

  // Enter optional instruction and trigger a failed first generation, then retry.
  const instructionInput = page.getByRole("textbox", {
    name: "Organize instruction (optional)",
    exact: true,
  });
  await instructionInput.fill(instructionText);
  await page.getByRole("button", { name: "Organize", exact: true }).click();

  const progress = page.getByRole("region", { name: "Organize progress", exact: true });
  await expect(progress).toContainText("Generation failed. Your original is unchanged.");
  await expect(instructionInput).toHaveValue(instructionText);
  expect(runRequests).toHaveLength(1);
  expect(runRequests[0]).toMatchObject({
    body: { kind: "note", noteId: planningId, instruction: instructionText },
    ifMatch: '"plan-1"',
  });

  await progress.getByRole("button", { name: "Retry generation", exact: true }).click();
  await expect(panel(page)).toBeVisible();
  expect(runRequests).toHaveLength(2);
  expect(runRequests[1].body).toEqual({
    kind: "note",
    noteId: planningId,
    instruction: instructionText,
  });

  // Verify exact submitted original (test size, target, instruction) and provenance.
  const submittedOriginal = panel(page).getByRole("region", {
    name: "Submitted original",
    exact: true,
  });
  await expect(submittedOriginal).toContainText("Planning notes");
  await expect(submittedOriginal).toContainText("Revision 1");
  await expect(submittedOriginal).toContainText(instructionText);
  await expect(submittedOriginal).toContainText("Test size: 24 participants");
  await expect(submittedOriginal).toContainText("Target: 95% completion rate");
  await expect(panel(page).getByLabel("Draft provenance")).toContainText(modelId);
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("issue-115-instructed-desktop.png"),
    fullPage: true,
  });

  // Mobile width: edit the draft, switch to Original and back, confirming edits stay intact.
  await page.setViewportSize({ width: 390, height: 844 });
  const draftTitle = panel(page).getByRole("textbox", { name: "Draft title", exact: true });
  await draftTitle.fill("Planning notes — structured");
  await draftEditor(page).press("End");
  await page.keyboard.insertText(" Checked test size 24 and 95% target.");
  await expectEditorContent(draftEditor(page), /Checked test size 24 and 95% target\./);

  await panel(page).getByRole("button", { name: "Original", exact: true }).click();
  await expect(submittedOriginal).toBeVisible();
  await expect(submittedOriginal).toContainText("Test size: 24 participants");
  await expect(draftTitle).toBeHidden();
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("issue-115-instructed-mobile.png"),
    fullPage: true,
  });

  await panel(page).getByRole("button", { name: "Editable draft", exact: true }).click();
  await expect(draftTitle).toHaveValue("Planning notes — structured");
  await expectEditorContent(draftEditor(page), /Checked test size 24 and 95% target\./);

  // Confirmed discard leaves Planning notes intact.
  await panel(page).getByRole("button", { name: "Discard draft", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard permanently", exact: true })
    .click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Planning notes",
  );
  await expect(
    page.getByRole("navigation", { name: "Notes", exact: true }).locator("li"),
  ).toHaveCount(1);

  // Run again and exercise a lost save response reconciling into one saved note.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("button", { name: "Organize", exact: true }).click();
  await expect(panel(page)).toBeVisible();
  loseNextFinalSave = true;
  await panel(page).getByRole("button", { name: "Save as new note", exact: true }).click();
  await expect(panel(page)).toContainText("Could not confirm the new note was saved.");
  await expect(
    panel(page).getByRole("button", { name: "Discard draft", exact: true }),
  ).toBeDisabled();
  await panel(page).getByRole("button", { name: "Retry saving note", exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(saveCalls).toBe(1);
  await expect(
    page.getByRole("navigation", { name: "Notes", exact: true }).locator("li"),
  ).toHaveCount(2);
  expect(planningNote.content).toBe(planningBody);
});

test("legacy draft displays unavailable metadata truthfully and recoverable failed standalone request restores exact text", async ({
  page,
}) => {
  const failedReqId = "00000000-0000-4000-8000-000000000301";
  const legacyDraftId = "00000000-0000-4000-8000-000000000302";
  const recoveredText = "  Keep exact indentation\n- Bullet one\n- Bullet two";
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

  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        user: { id: "user_alice", email: "alice@example.test", firstName: "Alice", lastName: null },
      },
    }),
  );
  await page.route("**/api/conversations*", (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  await page.route("**/api/notes", (route) => route.fulfill({ json: { notes: [] } }));
  await page.route("**/api/organize-work*", (route) =>
    route.fulfill({ json: { runs: [], drafts: [legacyDraft] } }),
  );
  let failFirstMetadataFetch = true;
  await page.route(`**/api/note-drafts/${legacyDraftId}*`, (route) => {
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
  });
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
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).toContainText("Model-generated draft");
  const provenance = panel(page).getByLabel("Draft provenance");
  await expect(provenance).toContainText("Request");
  // A transient metadata fetch failure is retryable and never mislabeled as a legacy draft.
  await expect(provenance).toContainText("Could not load");
  await expect(
    panel(page).getByRole("region", { name: "Submitted original", exact: true }),
  ).toContainText("Could not load the original input.");
  await panel(page).getByRole("button", { name: "Retry loading original", exact: true }).click();
  // Once a 200 OK omits original and generation, the legacy unavailable state displays truthfully.
  await expect(provenance).toContainText("Model unavailable");
  await expect(provenance).toContainText("Generation time unavailable");
  await expect(
    panel(page).getByRole("region", { name: "Submitted original", exact: true }),
  ).toContainText("Original input is unavailable for this legacy draft.");

  // Keyboard access & visible focus on recoverable request restore and draft actions.
  const restoreButton = page.getByRole("button", { name: "Restore failed request", exact: true });
  await expect(restoreButton).toBeVisible();
  await restoreButton.focus();
  await expect(restoreButton).toBeFocused();
  await page.keyboard.press("Enter");

  const requestInput = page.getByRole("textbox", { name: "Request or rough text", exact: true });
  await expect(requestInput).toHaveValue(recoveredText);
  await expect(requestInput).toBeFocused();

  const saveButton = panel(page).getByRole("button", { name: "Save as new note", exact: true });
  await saveButton.focus();
  await expect(saveButton).toBeFocused();
});
