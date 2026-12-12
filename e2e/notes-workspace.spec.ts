import {
  openNoteDeleteDialog,
  expectEditorContent,
  expectReadOnlyNoteActions,
} from "./notes-editor.ts";
import { expect, test, type Page } from "@playwright/test";

/** On touch layouts the navigation is a drawer behind the menu button; open it first. */
async function revealNavigation(page: Page) {
  if ((page.viewportSize()?.width ?? 1280) >= 1024) return;
  const menu = page.getByRole("button", { name: "Expand navigation", exact: true });
  await expect(menu.or(page.getByRole("button", { name: "Collapse navigation" }))).toBeVisible();
  if (await menu.isVisible()) await menu.click();
}

test("edit, keyboard save, and switching notes preserve the literal Markdown", async ({ page }) => {
  await page.goto("/");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Project review",
  );
  const markdown =
    "# My note\n\n**Important**  \n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```js\nconst x = '<script>';\n```\n";
  await source.fill(markdown);
  await expect(page.getByRole("status")).toHaveText("Unsaved changes");
  await expect(
    page
      .getByRole("region", { name: "Markdown preview" })
      .getByRole("heading", { name: "My note" }),
  ).toBeVisible();
  await page.keyboard.press("Control+s");
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
  await page.getByRole("button", { name: "Reading notes", exact: true }).click();
  await page.getByRole("button", { name: "Project review", exact: true }).click();
  await expectEditorContent(source, markdown);
});

test("saves to the local preview store while the browser is offline", async ({ page, context }) => {
  await page.goto("/");
  const editor = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await expectEditorContent(editor, /Prepare the/);
  await context.setOffline(true);
  await expect.poll(() => page.evaluate("navigator.onLine")).toBe(false);
  await editor.fill("Saved within this offline preview session");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
  await page.getByRole("button", { name: "Reading notes", exact: true }).click();
  await page.getByRole("button", { name: "Project review", exact: true }).click();
  await expectEditorContent(editor, "Saved within this offline preview session");
});

test("failed save retains edits and can be retried with Cmd+S", async ({ page }) => {
  await page.goto("/?notesExample=save-failure");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await source.fill("Do not lose this draft.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "Save failed. Your changes are still here. Try again.",
  );
  await expectEditorContent(source, "Do not lose this draft.");
  await page.keyboard.press("Meta+s");
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
});

test("typing during save stays unsaved and repeated shortcuts do not acknowledge it", async ({
  page,
}) => {
  await page.goto("/?notesExample=slow-save");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await expectEditorContent(source, /Prepare the/);
  await page.clock.install({ time: new Date(0) });
  await page.clock.pauseAt(new Date(1000));
  await source.fill("First snapshot");
  await page.keyboard.press("Control+s");
  await expect(page.getByRole("status")).toHaveText("Saving...");
  await source.fill("A newer edit");
  await expect(page.getByRole("status")).toHaveText(
    "Saving earlier edits. Newer changes are unsaved.",
  );
  await page.keyboard.press("Control+s");
  await page.clock.runFor(1501);
  await expect(page.getByRole("status")).toHaveText("Unsaved changes");
  await expectEditorContent(source, "A newer edit");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.clock.runFor(1501);
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
});

test("dirty navigation can be cancelled or explicitly discarded, including with the keyboard", async ({
  page,
}) => {
  await page.goto("/");
  const title = page.getByRole("textbox", { name: "Title", exact: true });
  await title.fill("Unsaved title");
  await page.getByRole("button", { name: "Reading notes", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Keep editing" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(title).toHaveValue("Unsaved title");
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(title).toHaveValue("");
  await expect(title).toBeFocused();
  await expect(page.getByRole("status")).toHaveText("New note");
});

test("browser navigation warns about unsaved input", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Keep me");
  const warning = page.waitForEvent("dialog");
  const reload = page.evaluate("window.location.reload()");
  const dialog = await warning;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
  await reload;
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Keep me");
});

test("empty and failed loading states have usable recovery", async ({ page }) => {
  await page.goto("/?notesExample=load-failure");
  await expect(page.getByRole("alert")).toHaveText("Could not load notes. Try again.");
  await page.getByRole("button", { name: "Retry loading" }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Project review",
  );
  await page.goto("/?notesExample=empty");
  await expect(page.getByText("No notes yet. Create a new note to get started.")).toBeVisible();
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("My first note");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
  await expect(
    page.getByRole("navigation", { name: "Notes" }).getByRole("button", { name: "My first note" }),
  ).toBeVisible();
});

test("malicious Markdown cannot execute or load remote images", async ({ page }) => {
  let remoteRequests = 0;
  await page.route("https://example.com/**", (route) => {
    remoteRequests++;
    return route.abort();
  });
  await page.goto("/");
  await page
    .getByRole("textbox", { name: /^(Markdown source|Note content)$/ })
    .fill(
      '<script>window.hacked = true</script>\n\n<img src=x onerror="window.hacked = true">\n\n[unsafe](javascript:alert%281%29)\n\n![tracking](https://example.com/pixel.png)\n\n[safe](https://example.com)',
    );
  const preview = page.getByRole("region", { name: "Markdown preview" });
  await expect(preview.locator("script, img, iframe")).toHaveCount(0);
  await expect(preview.getByRole("link", { name: "safe", exact: true })).toHaveAttribute(
    "href",
    "https://example.com",
  );
  await expect(preview.getByText("unsafe", { exact: true })).not.toHaveAttribute(
    "href",
    /javascript:/i,
  );
  expect(await page.evaluate(() => Reflect.get(globalThis, "hacked"))).toBeUndefined();
  expect(remoteRequests).toBe(0);
});

test("individual-note opening supplies content and successive saves retain updated ETags", async ({
  page,
}) => {
  await page.goto("/");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await expectEditorContent(source, /Prepare the \*\*budget summary\*\*/);
  for (const content of ["First save", "Second save with the returned ETag"]) {
    await source.fill(content);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
  }
  await page.getByRole("button", { name: "Reading notes", exact: true }).click();
  await expectEditorContent(source, /Next steps/);
  await page.getByRole("button", { name: "Project review", exact: true }).click();
  await expectEditorContent(source, "Second save with the returned ETag");
});

test("a server-assigned note identity is used for subsequent updates, without duplicate creates", async ({
  page,
}) => {
  await page.goto("/?notesExample=empty");
  await expect(page.getByText("No notes yet. Create a new note to get started.")).toBeVisible();
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("New server note");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
  await page
    .getByRole("textbox", { name: /^(Markdown source|Note content)$/ })
    .fill("Edited after creation");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
  await expect(page.getByRole("navigation", { name: "Notes" }).getByRole("button")).toHaveCount(1);
});

test("failed individual-note opening is recoverable without using a list record as editor content", async ({
  page,
}) => {
  await page.goto("/?notesExample=read-failure");
  await expect(page.getByRole("alert")).toHaveText(
    "Could not open note. Your current changes are still here. Try again.",
  );
  await expect(page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "Retry opening" }).click();
  await expectEditorContent(
    page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ }),
    /Prepare the/,
  );
});

test("conflict preserves local text and explicit comparison/adoption obtains a usable new ETag", async ({
  page,
}) => {
  await page.goto("/?notesExample=conflict");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await source.fill("My unsaved local edit");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("This note changed on the server.");
  await expectEditorContent(source, "My unsaved local edit");
  await page.getByRole("button", { name: "Compare latest" }).click();
  await expect(
    page.getByText("A newer version saved by another client.", { exact: true }),
  ).toBeVisible();
  await expectEditorContent(source, "My unsaved local edit");
  await page.getByRole("button", { name: "Use latest version" }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expectEditorContent(source, "My unsaved local edit");
  await page.getByRole("button", { name: "Use latest version" }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expectEditorContent(source, "A newer version saved by another client.");
  await source.fill("Edit based on the latest version");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
});

test("notes workspace fits desktop and mobile and supports keyboard editing", async ({
  page,
}, testInfo) => {
  await page.goto("/?example=briefing");
  await expect(page.getByRole("heading", { name: "Atlas", exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("before-source-viewer.png"), fullPage: true });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ }),
  ).toBeVisible();
  await expect(page.getByText("Opening editor...", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("after-notes-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.screenshot({ path: testInfo.outputPath("after-notes-mobile.png"), fullPage: true });
  await page
    .getByRole("textbox", { name: /^(Markdown source|Note content)$/ })
    .fill("# Mobile\n\n" + "longword".repeat(100));
  expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
    true,
  );
  const save = page.getByRole("button", { name: "Save", exact: true });
  // Save lives in the page header. Reach it through the actual reverse tab order.
  for (
    let step = 0;
    step < 16 && !(await save.evaluate((element) => element.matches(":focus")));
    step++
  ) {
    await page.keyboard.press("Shift+Tab");
  }
  await expect(save).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
  await page.screenshot({ path: testInfo.outputPath("mobile-long-content.png"), fullPage: true });
});

test("an untouched new note can be left without a warning or explicitly saved empty", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Project review",
  );
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("New note");
  await page.getByRole("button", { name: "Reading notes", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Reading notes",
  );
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
  await expect(page.getByRole("button", { name: "Untitled note", exact: true })).toBeVisible();
});

test("expired-session save preserves the current text and removes other cached notes", async ({
  page,
}) => {
  await page.goto("/?notesExample=expired-save");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await source.fill("Copy this text before signing in again.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Your session has ended.");
  await expectEditorContent(source, "Copy this text before signing in again.");
  const returnTo = encodeURIComponent(new URL(page.url()).pathname);
  await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
    "href",
    `/api/auth/login?returnTo=${returnTo}`,
  );
  await expect(page.getByRole("navigation", { name: "Notes" }).getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
});

test("a forbidden save keeps input and blocks further writes", async ({ page }) => {
  await page.goto("/?notesExample=forbidden-save");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await source.fill("Preserve denied edit");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("This request was blocked.");
  await expectEditorContent(source, "Preserve denied edit");
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "New note", exact: true })).toBeEnabled();
  const other = page.getByRole("button", { name: "Reading notes", exact: true });
  await expect(other).toBeEnabled();
  await other.click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expectEditorContent(source, "Preserve denied edit");
  await other.click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expectEditorContent(source, /Next steps/);
  await source.fill("A different note remains readable, with writes blocked");
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("");
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
});

test("a missing save removes the old entry before explicit creation, without requiring refresh", async ({
  page,
}) => {
  await page.goto("/?notesExample=missing-save");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await source.fill("Keep this orphaned local edit");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("This note is no longer available.");

  await expect(
    page
      .getByRole("navigation", { name: "Notes" })
      .getByRole("button", { name: "Project review", exact: true }),
  ).toHaveCount(0);
  await expectEditorContent(source, "Keep this orphaned local edit");
  await page.getByRole("button", { name: "Keep as new note", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Saved for this preview session");
  await expectEditorContent(source, "Keep this orphaned local edit");
  await expect(
    page
      .getByRole("navigation", { name: "Notes" })
      .getByRole("button", { name: "Project review", exact: true }),
  ).toHaveCount(1);
});

test("controls and preview remain usable across laptop, tablet and narrow touch widths", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Project review",
  );
  const previewHeading = page.getByRole("heading", { name: "Preview", exact: true });
  const editor = page
    .getByRole("region", { name: "Original note", exact: true })
    .getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await expect(editor).toBeVisible();
  for (const width of [1440, 1280, 1024, 768, 767, 375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    await page.evaluate("window.scrollTo(0, 0)");
    expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    expect(
      await page.evaluate(
        "parseFloat(getComputedStyle(document.querySelector('#note-title')).fontSize)",
      ),
    ).toBeGreaterThanOrEqual(16);
    expect(
      await editor.evaluate((element) =>
        Number.parseFloat(
          element.ownerDocument.defaultView?.getComputedStyle(element).fontSize ?? "0",
        ),
      ),
    ).toBeGreaterThanOrEqual(16);
    expect(
      (await page.getByRole("textbox", { name: "Title", exact: true }).boundingBox())?.height,
    ).toBeGreaterThanOrEqual(44);
    const buttons = page.getByRole("button");
    for (const button of await buttons.all()) {
      expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      expect((await button.boundingBox())?.width).toBeGreaterThanOrEqual(44);
    }
    if (width >= 1200 || width <= 375)
      expect((await previewHeading.boundingBox())?.y).toBeLessThan(812);
  }
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Unsaved mobile edit");
  await revealNavigation(page);
  await page.getByRole("button", { name: "New note", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  for (const button of await dialog.getByRole("button").all())
    await expect
      .poll(async () => (await button.boundingBox())?.height ?? 0)
      .toBeGreaterThanOrEqual(44);
  await page.getByRole("button", { name: "Keep editing" }).click();
});

test("deleting asks for confirmation, warns about unsaved edits, and selects the next or empty state", async ({
  page,
}) => {
  await page.goto("/");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await expectEditorContent(source, /Prepare the/);
  await source.fill("Unsaved deletion draft");
  await openNoteDeleteDialog(page);
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText('"Project review"');
  await expect(dialog).toContainText("Your unsaved changes will also be discarded.");
  await expect(page.getByRole("button", { name: "Keep note", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expectEditorContent(source, "Unsaved deletion draft");

  await openNoteDeleteDialog(page);
  await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Reading notes",
  );
  await expectEditorContent(source, /Next steps/);
  await expect(
    page.getByRole("navigation", { name: "Notes" }).getByRole("button", { name: "Project review" }),
  ).toHaveCount(0);

  await openNoteDeleteDialog(page);
  await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveCount(0);
  await expect(page.getByText("No notes yet. Create a new note to get started.")).toBeVisible();
  await expect(page.getByRole("status")).toHaveText("Note deleted. No notes left.");
  await expect(page.getByRole("button", { name: "New note", exact: true })).toBeFocused();
});

test("a stale delete keeps the note and requires comparison before a new confirmation", async ({
  page,
}) => {
  await page.goto("/?notesExample=delete-conflict");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await source.fill("Local delete draft");
  await openNoteDeleteDialog(page);
  await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "This note changed on the server. Nothing was deleted.",
  );
  await expectEditorContent(source, "Local delete draft");
  await expect(
    page
      .getByRole("navigation", { name: "Notes" })
      .getByRole("button", { name: "Project review", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Compare latest", exact: true })).toBeFocused();
  await expectReadOnlyNoteActions(page);

  await page.getByRole("button", { name: "Compare latest", exact: true }).click();
  await expect(
    page.getByText("A newer version saved by another client.", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Use latest version", exact: true }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expectEditorContent(source, "A newer version saved by another client.");
  await expect(page.getByRole("button", { name: "Note actions", exact: true })).toBeEnabled();

  await openNoteDeleteDialog(page);
  await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Reading notes",
  );
  await expect(
    page
      .getByRole("navigation", { name: "Notes" })
      .getByRole("button", { name: "Project review", exact: true }),
  ).toHaveCount(0);
});

test("a failed delete keeps the note and can be retried", async ({ page }) => {
  await page.goto("/?notesExample=delete-failure");
  const source = page.getByRole("textbox", { name: /^(Markdown source|Note content)$/ });
  await openNoteDeleteDialog(page);
  await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "Could not confirm deletion. Your text is preserved. Refresh the notes list before trying again; the note may already be gone.",
  );
  await expectEditorContent(source, /Prepare the/);
  await expect(
    page
      .getByRole("navigation", { name: "Notes" })
      .getByRole("button", { name: "Project review", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Refresh notes", exact: true })).toBeFocused();
  await expectReadOnlyNoteActions(page);

  await page.getByRole("button", { name: "Refresh notes", exact: true }).click();
  await expect(page.getByRole("button", { name: "Note actions", exact: true })).toBeEnabled();
  await openNoteDeleteDialog(page);
  await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "Reading notes",
  );
});

test("GFM task checkboxes keep native proportions while the title keeps its touch target", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("textbox", { name: /^(Markdown source|Note content)$/ })
    .fill("- [ ] Pending task\n- [x] Completed task");
  const preview = page.getByRole("region", { name: "Markdown preview" });
  const checkboxes = preview.getByRole("checkbox");
  await expect(checkboxes).toHaveCount(2);
  await expect(checkboxes.nth(0)).not.toBeChecked();
  await expect(checkboxes.nth(1)).toBeChecked();
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 812 });
    for (const checkbox of await checkboxes.all()) {
      await expect(checkbox).toBeDisabled();
      const box = await checkbox.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height).toBeLessThan(24);
      expect(Math.abs(box!.height - box!.width)).toBeLessThanOrEqual(2);
    }
    expect(
      (await page.getByRole("textbox", { name: "Title", exact: true }).boundingBox())?.height,
    ).toBeGreaterThanOrEqual(44);
  }
});
