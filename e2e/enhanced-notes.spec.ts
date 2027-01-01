import { expect, test, type Page, type Request } from "@playwright/test";
import type { NoteContent } from "../shared/document.ts";
import type { NoteEnhancement } from "../shared/enhancements.ts";
import { noteContentSchema, type Note } from "../shared/notes.ts";
import { organizeInputSchema } from "../shared/organize-input.ts";
import { expectEditorContent, organizeWorkUrl, serveNotes, toListRow } from "./notes-editor.ts";

const noteId = "00000000-0000-4000-8000-000000000501";
const date = "2026-12-12T09:00:00.000Z";
const generated = "## Summary\n- Flights on Friday\n\n## Open items\n- Ask Sam about the car";
const headers = (tag: string) => ({ ETag: `W/${tag}`, "Atlas-Revision": tag });
const failure = (status: number, code: string) => ({ status, json: { error: { code } } });

type Version = { content: NoteContent; basedOn: number; editedAt: string | null; revision: number };

/**
 * Intercepted HTTP model of one saved note and its Enhanced layer. The real routes and
 * storage are covered by the database tests and notes-organize-api.
 */
async function serveEnhanced(
  page: Page,
  options: { versions?: Partial<Version>[]; title?: string; failFirstRun?: boolean } = {},
) {
  let note: Note = {
    id: noteId,
    title: options.title ?? "Lisbon trip",
    content: "Flights Friday, ask Sam about the car",
    createdAt: date,
    updatedAt: date,
  };
  let revision = 1;
  const versions: Version[] = (options.versions ?? []).map((version) => ({
    content: generated,
    basedOn: 1,
    editedAt: null,
    revision: 1,
    ...version,
  }));
  const runs = new Map<string, { basedOn: number; reads: number; failed: boolean }>();
  const writes: Request[] = [];
  const starts: { ifMatch?: string; instruction?: string }[] = [];
  const enhanceCalls: string[] = [];
  const enhancedPuts: { ifMatch?: string; content: NoteContent }[] = [];
  let conflictNextPut: NoteContent | null = null;
  let runState: ((runId: string) => object | null) | null = null;

  const tag = (index: number) => `"enh-${index + 1}-${versions[index]!.revision}"`;
  const present = (index: number): NoteEnhancement => ({
    noteId,
    version: index + 1,
    etag: tag(index),
    content: versions[index]!.content,
    basedOnRevision: versions[index]!.basedOn,
    stale: versions[index]!.basedOn !== revision,
    sources: [],
    editedAt: versions[index]!.editedAt,
    createdAt: new Date(Date.parse(date) + index * 60_000).toISOString(),
  });
  const layer = () => ({
    current: versions.length ? present(versions.length - 1) : null,
    versions: versions
      .map((version, index) => ({
        version: index + 1,
        editedAt: version.editedAt,
        createdAt: present(index).createdAt,
      }))
      .reverse(),
  });
  const startRun = (body?: unknown) => {
    const runId = crypto.randomUUID();
    runs.set(runId, {
      basedOn: revision,
      reads: 0,
      failed: Boolean(options.failFirstRun && starts.length === 0),
    });
    starts.push({ instruction: (body as { instruction?: string } | undefined)?.instruction });
    return runId;
  };

  page.on("request", (request) => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/"))
      writes.push(request);
  });
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        user: { id: "user_alice", email: "alice@example.test", firstName: "Alice", lastName: null },
      },
    }),
  );
  await page.route(/\/api\/conversations(?:\?[^/]*)?$/, (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  await page.route("**/api/organize-requests", (route) =>
    route.fulfill({ json: { requests: [] } }),
  );
  await page.route(organizeWorkUrl, (route) =>
    route.fulfill({
      json: { runs: [...runs.keys()].map((runId) => ({ runId, noteId })), drafts: [] },
    }),
  );
  await page.route("**/api/notes", (route) => {
    if (route.request().method() !== "GET") return route.fulfill(failure(405, "METHOD"));
    return route.fulfill({ json: { notes: [toListRow(note)] } });
  });
  await page.route(`**/api/notes/${noteId}`, (route) => {
    if (route.request().method() === "PUT") {
      if (route.request().headers()["if-match"] !== `"note-${revision}"`)
        return route.fulfill(failure(412, "PRECONDITION_FAILED"));
      note = { ...note, ...noteContentSchema.parse(route.request().postDataJSON()) };
      revision++;
    }
    return route.fulfill({ json: note, headers: headers(`"note-${revision}"`) });
  });
  // Every start attempt is recorded, including ones the server would reject.
  await page.route(`**/api/notes/${noteId}/organize`, (route) => {
    const ifMatch = route.request().headers()["if-match"];
    if (ifMatch !== `"note-${revision}"`) {
      starts.push({ ifMatch });
      return route.fulfill(failure(412, "PRECONDITION_FAILED"));
    }
    const runId = startRun();
    starts.at(-1)!.ifMatch = ifMatch;
    return route.fulfill({ status: 202, json: { runId, status: "accepted" } });
  });
  await page.route("**/api/organize-runs", (route) => {
    const input = organizeInputSchema.parse(route.request().postDataJSON());
    const runId = startRun(input);
    starts.at(-1)!.ifMatch = route.request().headers()["if-match"];
    return route.fulfill({ status: 202, json: { runId, status: "accepted" } });
  });
  await page.route(/\/api\/organize-runs\/[a-f\d-]+(?:\/(?:enhance|cancel|handoff))?$/, (route) => {
    const [, , , runId, action] = new URL(route.request().url()).pathname.split("/");
    const run = runs.get(runId!);
    if (!run) return route.fulfill(failure(404, "NOT_FOUND"));
    if (action === "enhance") {
      enhanceCalls.push(runId!);
      versions.push({ content: generated, basedOn: run.basedOn, editedAt: null, revision: 1 });
      runs.delete(runId!);
      return route.fulfill({
        json: present(versions.length - 1),
        headers: headers(tag(versions.length - 1)),
      });
    }
    if (action === "cancel") {
      runs.delete(runId!);
      return route.fulfill({ json: { runId, status: "cancelled" } });
    }
    if (action === "handoff") return route.fulfill(failure(409, "CONFLICT"));
    const scripted = runState?.(runId!);
    if (scripted) return route.fulfill({ json: scripted });
    run.reads++;
    if (run.failed) {
      runs.delete(runId!);
      return route.fulfill({ json: { runId, status: "failed", reason: "generation_failed" } });
    }
    return route.fulfill({
      json:
        run.reads < 2
          ? { runId, status: "running", phase: "writing" }
          : {
              runId,
              status: "draft",
              draft: { markdown: generated, sources: [] },
              source: { noteId, revision: run.basedOn, stale: false },
            },
    });
  });
  await page.route(`**/api/notes/${noteId}/enhanced`, (route) => {
    if (route.request().method() === "PUT") {
      const index = versions.length - 1;
      const body = route.request().postDataJSON() as { content: NoteContent };
      enhancedPuts.push({ ifMatch: route.request().headers()["if-match"], content: body.content });
      if (conflictNextPut !== null) {
        versions[index] = {
          ...versions[index]!,
          content: conflictNextPut,
          revision: versions[index]!.revision + 1,
        };
        conflictNextPut = null;
      }
      if (route.request().headers()["if-match"] !== tag(index))
        return route.fulfill(failure(412, "PRECONDITION_FAILED"));
      versions[index] = {
        ...versions[index]!,
        content: body.content,
        editedAt: date,
        revision: versions[index]!.revision + 1,
      };
      return route.fulfill({ json: present(index), headers: headers(tag(index)) });
    }
    const value = layer();
    return route.fulfill({
      json: value,
      headers: value.current ? headers(value.current.etag) : {},
    });
  });
  await page.route(
    new RegExp(`/api/notes/${noteId}/history/enhanced(?:/[a-f0-9-]+(?:/restore)?)?$`),
    (route) => {
      const [, versionId, action] = new URL(route.request().url()).pathname
        .split("/enhanced")[1]!
        .split("/");
      const history = versions.map((version, index) => ({
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        title: note.title,
        createdAt: present(index).createdAt,
        kind: version.editedAt ? "edit" : "ai",
      }));
      if (!versionId) return route.fulfill({ json: { versions: history.reverse() } });
      const index = history.findIndex((row) => row.id === versionId);
      if (index < 0) return route.fulfill(failure(404, "NOT_FOUND"));
      if (action === "restore") {
        if (
          route.request().method() !== "POST" ||
          route.request().headers()["if-match"] !== tag(versions.length - 1)
        )
          return route.fulfill(failure(412, "PRECONDITION_FAILED"));
        versions.push({ ...versions[index]!, editedAt: date });
        return route.fulfill({
          json: present(versions.length - 1),
          headers: headers(tag(versions.length - 1)),
        });
      }
      return route.fulfill({ json: { ...history[index], content: versions[index]!.content } });
    },
  );
  return {
    writes,
    starts,
    enhanceCalls,
    enhancedPuts,
    get revision() {
      return revision;
    },
    get note() {
      return note;
    },
    get versions() {
      return versions;
    },
    conflictNextPut(content: NoteContent) {
      conflictNextPut = content;
    },
    resumeRun() {
      return startRun();
    },
    scriptRun(state: (runId: string) => object | null) {
      runState = state;
    },
  };
}

const modes = (page: Page) => page.getByRole("group", { name: "Note mode", exact: true });
const myNotesButton = (page: Page) => modes(page).getByRole("button", { name: "My notes" });
const enhancedButton = (page: Page) => modes(page).getByRole("button", { name: "Enhanced" });
const enhancedRegion = (page: Page) => page.getByRole("region", { name: "Enhanced notes" });
const enhancedEditor = (page: Page) =>
  enhancedRegion(page).getByRole("textbox", { name: "Note content", exact: true });
const myNotesEditor = (page: Page) =>
  page.locator(".atlas-original-editor").getByRole("textbox", { name: "Note content" });
const writesTo = (writes: Request[], path: RegExp) =>
  writes.filter((request) => path.test(new URL(request.url()).pathname));

async function openMenuItem(page: Page, name: string) {
  await page.getByRole("button", { name: "Note actions", exact: true }).click();
  return page.getByRole("menuitem", { name, exact: true });
}

async function openNote(page: Page) {
  await page.goto(`/notes/${noteId}`);
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(/./);
}

test("opening a note starts nothing; choosing Enhanced on a note without it starts one generation", async ({
  page,
}) => {
  const state = await serveEnhanced(page);
  await openNote(page);
  await expect(myNotesButton(page)).toHaveAttribute("aria-pressed", "true");
  await expect(enhancedButton(page)).toHaveText("Enhanced");

  // Generation starts only from the user's action.
  await page.waitForTimeout(1_000);
  expect(state.writes.map((request) => `${request.method()} ${request.url()}`)).toEqual([]);

  await enhancedButton(page).focus();
  await page.keyboard.press("Enter");
  await expect(enhancedButton(page)).toHaveAttribute("aria-pressed", "true");
  await expect(myNotesEditor(page)).toBeHidden();
  await expectEditorContent(enhancedEditor(page), /Summary\s+Flights on Friday/);
  await myNotesButton(page).focus();
  await page.keyboard.press("Space");
  await expectEditorContent(myNotesEditor(page), "Flights Friday, ask Sam about the car");
  // A note that has Enhanced text is only shown: no second generation.
  await enhancedButton(page).click();
  await expectEditorContent(enhancedEditor(page), /Summary\s+Flights on Friday/);
  expect(state.starts).toHaveLength(1);
});

test("the quick action above the ask bar opens Enhanced and starts one generation", async ({
  page,
}) => {
  const state = await serveEnhanced(page);
  await openNote(page);
  const quick = page.getByRole("group", { name: "Quick actions" });
  await quick.getByRole("button", { name: "Enhance notes" }).click();
  await expect(enhancedButton(page)).toHaveAttribute("aria-pressed", "true");
  await expectEditorContent(enhancedEditor(page), /Summary\s+Flights on Friday/);
  expect(state.starts).toHaveLength(1);
  // Enhanced is on screen: only the questions stay.
  await expect(quick.getByRole("button", { name: "Enhance notes" })).toBeHidden();
  await expect(quick.getByRole("button", { name: "Write TL;DR" })).toBeVisible();
});

for (const trigger of ["mobile tab", "quick action"]) {
  test(`switching notes drops a pending Enhanced request from the ${trigger}`, async ({ page }) => {
    if (trigger === "mobile tab") await page.setViewportSize({ width: 390, height: 844 });
    const state = await serveEnhanced(page);
    const first = { ...state.note, id: crypto.randomUUID(), title: "First note" };
    await serveNotes(page, [[first, '"first"'], [state.note]]);
    let releaseRead!: () => void;
    const read = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    await page.route(`**/api/notes/${first.id}/enhanced`, async (route) => {
      await read;
      await route.fulfill({ json: { current: null, versions: [] } });
    });
    await page.goto(`/notes/${first.id}`);
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      first.title,
    );
    const pending = page.waitForRequest(`**/api/notes/${first.id}/enhanced`);
    if (trigger === "mobile tab") await enhancedButton(page).click();
    else await page.getByRole("button", { name: "Enhance notes", exact: true }).click();
    await pending;

    if (trigger === "mobile tab")
      await page.getByRole("button", { name: "Expand navigation", exact: true }).click();
    await page
      .getByRole("navigation", { name: "Workspace" })
      .getByRole("button", { name: "Notes", exact: true })
      .click();
    await page
      .getByRole("region", { name: "Notes library" })
      .getByRole("button", { name: state.note.title, exact: true })
      .click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      state.note.title,
    );
    releaseRead();
    await expect(enhancedRegion(page)).toContainText("Nothing here yet");
    await myNotesButton(page).click();
    expect(state.starts).toHaveLength(0);

    await enhancedButton(page).click();
    await expectEditorContent(enhancedEditor(page), /Summary\s+Flights on Friday/);
    expect(state.starts).toHaveLength(1);
  });
}

test("a later press on Enhanced writes again only after My notes changed, never over hand edits", async ({
  page,
}) => {
  const state = await serveEnhanced(page, { versions: [{}] });
  await openNote(page);
  await enhancedButton(page).click();
  await expectEditorContent(enhancedEditor(page), /Summary/);
  await myNotesButton(page).click();
  await myNotesEditor(page).fill("Flights moved to Saturday");
  await enhancedButton(page).click();
  await expect.poll(() => state.starts).toEqual([{ ifMatch: '"note-2"', instruction: undefined }]);
  await expect.poll(() => state.versions.length).toBe(2);

  // Hand edits to Enhanced are the user's text: a changed note only offers Regenerate.
  await enhancedEditor(page).fill("My own wording");
  await expect.poll(() => state.versions[1]!.editedAt).toBe(date);
  await myNotesButton(page).click();
  await myNotesEditor(page).fill("Flights moved to Sunday");
  await enhancedButton(page).click();
  await expect(enhancedRegion(page).getByText("Your notes changed since this was")).toBeVisible();
  await expectEditorContent(enhancedEditor(page), "My own wording");
  expect(state.starts).toHaveLength(1);
});

test("Enhanced publishes a version of the same note and leaves My notes untouched", async ({
  page,
}) => {
  const state = await serveEnhanced(page);
  await openNote(page);
  await enhancedButton(page).click();
  await expect(enhancedRegion(page).getByRole("status")).toHaveText(/Enhancing your notes/);
  await expectEditorContent(enhancedEditor(page), /Summary\s+Flights on Friday[\s\S]*Ask Sam/);

  expect(state.starts).toEqual([{ ifMatch: '"note-1"', instruction: undefined }]);
  expect(state.enhanceCalls).toHaveLength(1);
  expect(state.versions).toHaveLength(1);
  expect(writesTo(state.writes, /^\/api\/(notes|note-drafts)$|\/handoff$|\/save$/)).toEqual([]);
  await myNotesButton(page).click();
  await expectEditorContent(myNotesEditor(page), "Flights Friday, ask Sam about the car");
  expect(state.note.content).toBe("Flights Friday, ask Sam about the car");
});

test("hand edits autosave with If-Match and a 412 keeps the text until the user loads the latest", async ({
  page,
}) => {
  const state = await serveEnhanced(page, { versions: [{}] });
  await openNote(page);
  await enhancedButton(page).click();
  await expectEditorContent(enhancedEditor(page), /Summary/);
  await enhancedEditor(page).fill("My own wording");
  await expect.poll(() => state.enhancedPuts.length).toBe(1);
  expect(state.enhancedPuts[0]!.ifMatch).toBe('"enh-1-1"');
  await expect.poll(() => state.versions[0]!.editedAt).toBe(date);

  state.conflictNextPut("Edited in another tab");
  await enhancedEditor(page).fill("My second wording");
  await expect(enhancedRegion(page).getByRole("alert")).toContainText("changed in another tab");
  await expectEditorContent(enhancedEditor(page), "My second wording");
  await page.waitForTimeout(1_000);
  expect(state.enhancedPuts).toHaveLength(2);

  await enhancedRegion(page).getByRole("button", { name: "Load latest" }).click();
  await page.getByRole("button", { name: "Keep my text", exact: true }).click();
  await expectEditorContent(enhancedEditor(page), "My second wording");
  await enhancedRegion(page).getByRole("button", { name: "Load latest" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Load latest", exact: true })
    .click();
  await expectEditorContent(enhancedEditor(page), "Edited in another tab");
  await expect(enhancedRegion(page).getByRole("alert")).toHaveCount(0);
});

test("regenerating a hand-edited version asks first and keeps the edited version", async ({
  page,
}) => {
  const state = await serveEnhanced(page, { versions: [{ editedAt: date }] });
  await openNote(page);
  await enhancedButton(page).click();
  await expectEditorContent(enhancedEditor(page), /Summary/);

  await (await openMenuItem(page, "Regenerate...")).click();
  const dialog = page.getByRole("alertdialog", { name: "Regenerate Enhanced notes?" });
  await expect(dialog).toContainText("You edited this version.");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(state.starts).toEqual([]);

  await (await openMenuItem(page, "Regenerate...")).click();
  await dialog.getByRole("textbox", { name: "Instruction (optional)" }).fill("Only decisions");
  await dialog.getByRole("button", { name: "Regenerate", exact: true }).click();
  await expect.poll(() => state.versions.length).toBe(2);
  expect(state.starts).toEqual([{ ifMatch: '"note-1"', instruction: "Only decisions" }]);
  await page.getByRole("button", { name: "Note actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Version history" }).click();
  await expect(page.getByRole("button", { name: /Edited$/ })).toBeVisible();
});

test("a saved change to My notes shows the quiet stale line with Regenerate", async ({ page }) => {
  const state = await serveEnhanced(page, { versions: [{}] });
  await openNote(page);
  await enhancedButton(page).click();
  await expectEditorContent(enhancedEditor(page), /Summary/);
  const stale = enhancedRegion(page).getByText("Your notes changed since this was generated.");
  await expect(stale).toBeHidden();

  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Lisbon trip, revised");
  await expect.poll(() => state.revision).toBe(2);
  await expect(stale).toBeVisible();
  await enhancedRegion(page).getByRole("button", { name: "Regenerate", exact: true }).click();
  await expect(page.getByRole("alertdialog", { name: "Regenerate Enhanced notes?" })).toBeVisible();
});

test("Enhanced history previews read-only text and restores only that layer", async ({ page }) => {
  const state = await serveEnhanced(page, {
    versions: [{ content: "First generated version" }, { content: "Second generated version" }],
  });
  await openNote(page);
  await enhancedButton(page).click();
  await expectEditorContent(enhancedEditor(page), "Second generated version");
  await (await openMenuItem(page, "Version history")).click();
  const dialog = page.getByRole("dialog", { name: "Version history" });
  const restore = dialog.getByRole("button", { name: "Restore version" });
  await expect(restore).toBeDisabled();
  await dialog.getByRole("button", { name: /AI edit$/ }).click();
  await expect(dialog).toContainText("First generated version");
  await expect(dialog.locator('[contenteditable="true"]')).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close history" }).click();
  await expectEditorContent(enhancedEditor(page), "Second generated version");
  expect(state.writes).toHaveLength(0);

  await (await openMenuItem(page, "Version history")).click();
  await dialog.getByRole("button", { name: /AI edit$/ }).click();
  await restore.click();
  await expect(dialog).toBeHidden();
  await expectEditorContent(enhancedEditor(page), "First generated version");
  await expect(enhancedEditor(page)).toHaveAttribute("contenteditable", "true");
  expect(state.versions).toHaveLength(3);
  expect(state.revision).toBe(1);
  expect(state.enhancedPuts).toEqual([]);
});

for (const width of [375, 768, 1280]) {
  test(`My notes history guards stale restores at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const state = await serveEnhanced(page);
    const original = {
      id: crypto.randomUUID(),
      title: "Original plan",
      kind: "initial",
      createdAt: date,
    };
    const latest = {
      id: crypto.randomUUID(),
      title: state.note.title,
      kind: "edit",
      createdAt: "2026-12-13T12:00:00.000Z",
    };
    const path = `**/api/notes/${noteId}/history/plain`;
    await page.route(path, (route) => route.fulfill({ json: { versions: [latest, original] } }));
    await page.route(`${path}/${latest.id}`, (route) =>
      route.fulfill({ json: { ...latest, content: state.note.content } }),
    );
    await page.route(`${path}/${original.id}`, (route) =>
      route.fulfill({ json: { ...original, content: "Saturday flights" } }),
    );
    await page.route(`${path}/${original.id}/restore`, (route) => {
      expect(route.request().headers()["if-match"]).toBe('"note-1"');
      return route.fulfill(
        width === 768
          ? failure(412, "PRECONDITION_FAILED")
          : {
              json: { ...state.note, title: original.title, content: "Saturday flights" },
              headers: headers('"note-2"'),
            },
      );
    });
    await openNote(page);
    await (await openMenuItem(page, "Version history")).click();
    const dialog = page.getByRole("dialog", { name: "Version history" });
    await dialog.getByRole("button", { name: /Original$/ }).click();
    await expect(dialog).toContainText("Saturday flights");
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole("button", { name: /Current$/ })).toBeInViewport({ ratio: 1 });
    const restore = dialog.getByRole("button", { name: "Restore version" });
    await expect(restore).toBeInViewport({ ratio: 1 });
    await restore.click();
    if (width === 768) {
      await expect(dialog.getByRole("alert")).toContainText("changed elsewhere");
      await expect(restore).toBeDisabled();
      await dialog.getByRole("button", { name: /Current$/ }).click();
      await dialog.getByRole("button", { name: /Original$/ }).click();
      await expect(dialog).toContainText("Saturday flights");
      await expect(restore).toBeDisabled();
      await page.keyboard.press("Escape");
      await expectEditorContent(myNotesEditor(page), "Flights Friday, ask Sam about the car");
    } else {
      await expect(dialog).toBeHidden();
      await expectEditorContent(myNotesEditor(page), "Saturday flights");
      await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
        original.title,
      );
    }
  });
}

for (const width of [1440, 1024, 768, 375]) {
  test(`a long title never runs under the note actions button at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await serveEnhanced(page, {
      title: "A deliberately long note title that keeps going well past the actions button",
    });
    await openNote(page);
    const title = await page.getByRole("textbox", { name: "Title", exact: true }).boundingBox();
    const actions = await page
      .getByRole("button", { name: "Note actions", exact: true })
      .boundingBox();
    expect(title && actions).toBeTruthy();
    const overlaps =
      title!.x < actions!.x + actions!.width &&
      actions!.x < title!.x + title!.width &&
      title!.y < actions!.y + actions!.height &&
      actions!.y < title!.y + title!.height;
    expect(overlaps).toBe(false);
  });
}

test("a failed save of My notes never starts a generation", async ({ page }) => {
  const state = await serveEnhanced(page);
  await openNote(page);
  await page.route(`**/api/notes/${noteId}`, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill(failure(412, "PRECONDITION_FAILED"))
      : route.fallback(),
  );
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Keep my title");
  await enhancedButton(page).click();
  await expect(page.getByRole("button", { name: "Compare latest", exact: true })).toBeVisible();
  expect(state.starts).toEqual([]);
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Keep my title",
  );
});

test("a failed generation says so and Try again publishes", async ({ page }) => {
  const state = await serveEnhanced(page, { failFirstRun: true });
  await openNote(page);
  await enhancedButton(page).click();
  await expect(enhancedRegion(page).getByRole("alert")).toContainText(
    "Atlas could not enhance these notes. Your notes are unchanged.",
  );
  await enhancedRegion(page).getByRole("button", { name: "Try again" }).click();
  await expectEditorContent(enhancedEditor(page), /Summary/);
  expect(state.starts).toHaveLength(2);
  expect(state.enhanceCalls).toHaveLength(1);
});

test("Enhance notes retries a failed generation once on the revised source", async ({ page }) => {
  const state = await serveEnhanced(page, { failFirstRun: true });
  await openNote(page);
  await enhancedButton(page).click();
  await expect(enhancedRegion(page).getByRole("alert")).toBeVisible();
  await myNotesButton(page).click();
  await myNotesEditor(page).fill("Flights moved to Saturday");
  expect(state.starts).toHaveLength(1);

  await page.getByRole("button", { name: "Enhance notes", exact: true }).click();
  await expectEditorContent(enhancedEditor(page), /Summary/);
  expect(state.starts.map((start) => start.ifMatch)).toEqual(['"note-1"', '"note-2"']);
  expect(state.enhanceCalls).toHaveLength(1);
});

test("a publish the server keeps failing stops with an error instead of retrying forever", async ({
  page,
}) => {
  await serveEnhanced(page);
  let attempts = 0;
  await page.route("**/api/organize-runs/*/enhance", (route) => {
    attempts++;
    return route.fulfill(failure(503, "UNAVAILABLE"));
  });
  await openNote(page);
  await enhancedButton(page).click();
  await expect(enhancedRegion(page).getByRole("alert")).toContainText(
    "Atlas could not enhance these notes. Your notes are unchanged.",
    { timeout: 15_000 },
  );
  const stopped = attempts;
  expect(stopped).toBe(4);
  // Two more poll intervals pass without another attempt.
  await page.waitForTimeout(3_500);
  expect(attempts).toBe(stopped);
});

test("a running generation reconnects after reload and Cancel never publishes", async ({
  page,
}) => {
  const state = await serveEnhanced(page);
  state.resumeRun();
  let interrupted = true;
  state.scriptRun((runId) =>
    interrupted ? null : { runId, status: "running", phase: "researching", stalled: true },
  );
  await page.route(/\/api\/organize-runs\/[a-f\d-]+$/, (route) =>
    interrupted ? route.abort("failed") : route.fallback(),
  );
  await openNote(page);
  await enhancedButton(page).click();
  const status = enhancedRegion(page).getByRole("status");
  await expect(status).toHaveText("Enhancing your notes...");
  interrupted = false;
  await expect(status).toHaveText("Researching sources... No recent progress.");
  await enhancedRegion(page).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(enhancedRegion(page).getByText(/^Nothing here yet\./)).toBeVisible();
  expect(state.starts).toHaveLength(1);
  expect(state.enhanceCalls).toEqual([]);
  expect(writesTo(state.writes, /^\/api\/notes$|\/handoff$/)).toEqual([]);
});

test("text being written shows as pending, is never saved, and the published version replaces it", async ({
  page,
}) => {
  const state = await serveEnhanced(page, { versions: [{ content: "An earlier version." }] });
  let writing = true;
  state.scriptRun((runId) => (writing ? { runId, status: "running", phase: "writing" } : null));
  await page.route(/\/api\/organize-runs\/[a-f\d-]+\/stream$/, (route) => {
    const turnId = new URL(route.request().url()).pathname.split("/")[3]!;
    const event = (offset: number, text: string) =>
      `event: preview\ndata: ${JSON.stringify({ turnId, offset, text })}\n\n`;
    return route.fulfill({
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      body: event(0, "## Draft so far\n") + event(16, "- Flights on Fri"),
    });
  });
  await openNote(page);
  await enhancedButton(page).click();
  await (await openMenuItem(page, "Regenerate...")).click();
  await page.getByRole("button", { name: "Regenerate", exact: true }).click();

  // The run reads as running with no text, so this can only come from the stream.
  const pending = enhancedRegion(page).getByLabel("Enhanced notes being written");
  await expect(pending.getByRole("heading", { name: "Draft so far" })).toBeVisible();
  await expect(pending.getByText("Flights on Fri", { exact: true })).toBeVisible();
  // Pending text is not editable and stands in for the saved version only while it is written.
  await expect(enhancedEditor(page)).toHaveCount(0);
  expect(state.enhancedPuts).toEqual([]);
  expect(state.versions).toHaveLength(1);

  writing = false;
  await expectEditorContent(enhancedEditor(page), /Summary\s+Flights on Friday[\s\S]*Ask Sam/);
  await expect(pending).toHaveCount(0);
  expect(state.enhancedPuts).toEqual([]);
  expect(state.versions).toHaveLength(2);
  expect(writesTo(state.writes, /^\/api\/notes(\/[a-f\d-]+)?$/)).toEqual([]);
});

test("Enhanced pauses its stream and reconnect timer while the browser tab is hidden", async ({
  page,
}) => {
  const state = await serveEnhanced(page);
  const runId = state.resumeRun();
  state.scriptRun(() => ({ runId, status: "running", phase: "writing" }));
  const url = "/api/organize-runs/" + runId + "/stream";
  const visibility = (value: "visible" | "hidden") =>
    page.locator("html").evaluate((html, state) => {
      const document = html.ownerDocument;
      Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
      document.dispatchEvent(new Event("visibilitychange"));
    }, value);

  await page.clock.install();
  let streams = 0;
  await page.route(url, (route) => {
    streams++;
    if (streams === 1) return; // Hold the first connection open until the tab is hidden.
    return route.fulfill({
      contentType: "text/event-stream",
      body:
        "event: preview\ndata: " +
        JSON.stringify({ turnId: runId, offset: 0, text: "Resumed draft" }) +
        "\n\n",
    });
  });
  await openNote(page);
  await enhancedButton(page).click();
  await expect.poll(() => streams).toBe(1);
  const aborted = page.waitForEvent("requestfailed", {
    predicate: (request) => new URL(request.url()).pathname === url,
  });
  await visibility("hidden");
  await aborted;
  await page.clock.fastForward(10_000);
  expect(streams).toBe(1);

  await visibility("visible");
  await expect(enhancedRegion(page).getByText("Resumed draft")).toBeVisible();
  // The second response ended early, so hiding must also cancel its scheduled reconnect.
  await visibility("hidden");
  await page.clock.fastForward(10_000);
  expect(streams).toBe(2);
  expect(state.starts).toHaveLength(1);
});

test("Enhanced stops after one cleanup retry and can check the same run manually", async ({
  page,
}) => {
  await page.clock.install();
  const state = await serveEnhanced(page);
  const runId = state.resumeRun();
  let reads = 0;
  state.scriptRun(() => {
    reads++;
    return { runId, status: "failed", reason: "cleanup_failed" };
  });
  await openNote(page);
  await enhancedButton(page).click();
  await expect(enhancedRegion(page).getByText("Finishing...")).toBeVisible();
  await page.clock.fastForward(50_000);
  expect(reads).toBe(1);
  await page.clock.fastForward(13_000);
  await expect.poll(() => reads).toBe(2);
  await expect(enhancedRegion(page).getByRole("button", { name: "Check again" })).toBeVisible();
  await page.clock.fastForward(125_000);
  expect(reads).toBe(2);
  state.scriptRun(() => ({ runId, status: "cancelled" }));
  await enhancedRegion(page).getByRole("button", { name: "Check again" }).click();
  await expect(enhancedRegion(page).getByText(/^Nothing here yet\./)).toBeVisible();
  expect(state.starts).toHaveLength(1);
});
