import { expect, test, type Page } from "@playwright/test";
import { noteSchema, updateNoteSchema, type Note } from "../shared/notes.ts";
import { type BlockNoteDocument } from "../shared/document.ts";
import { serveEmptyOrganizeWork, toListRow } from "./notes-editor.ts";

const noteId = "fa100001-1234-4000-8000-000000000053";
const text = (value: string) => [{ type: "text" as const, text: value, styles: {} }];
const paragraph = (value: string) => ({
  id: "paragraph",
  type: "paragraph" as const,
  props: {},
  content: text(value),
  children: [],
});
const code = (language: string, value: string) => ({
  id: "code",
  type: "codeBlock" as const,
  props: { language },
  content: text(value),
  children: [],
});

async function openDocument(page: Page, blocks: unknown[]) {
  let note: Note = noteSchema.parse({
    id: noteId,
    title: "Editor controls",
    content: { format: "blocknote", schemaVersion: 1, blocks },
    createdAt: "2026-11-01T09:00:00.000Z",
    updatedAt: "2026-11-01T09:00:00.000Z",
  });
  let writes = 0;
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        user: { id: "user_alice", email: "alice@example.test", firstName: "Alice", lastName: null },
      },
    }),
  );
  await serveEmptyOrganizeWork(page);
  await page.route("**/api/conversations*", (route) =>
    route.fulfill({ json: { conversations: [], nextCursor: null } }),
  );
  await page.route("**/api/notes", (route) =>
    route.fulfill({ json: { notes: [toListRow(note)] } }),
  );
  await page.route(`**/api/notes/${noteId}`, (route) => {
    if (route.request().method() === "PUT") {
      const input = updateNoteSchema.parse(route.request().postDataJSON());
      note = { ...note, ...input };
      writes++;
    }
    return route.fulfill({ json: note, headers: { ETag: `"controls-${writes}"` } });
  });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Note content", exact: true })).toBeVisible();
  return { document: () => note.content as BlockNoteDocument, writes: () => writes };
}

async function expectAutosaved(page: Page, state: { writes: () => number }) {
  await expect.poll(state.writes).toBeGreaterThan(0);
  await expect(page.locator(".workspace-save-status").getByRole("status")).toHaveText("Saved");
}

test("the save shortcut persists an edit while the autosave clock is stopped", async ({ page }) => {
  const state = await openDocument(page, [paragraph("Original text")]);
  const now = new Date();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(new Date(now.getTime() + 10_000));
  const editor = page.getByRole("textbox", { name: "Note content", exact: true });
  await editor.fill("Shortcut edit");
  await expect(page.locator(".workspace-save-status").getByRole("status")).toHaveText(
    "Unsaved changes",
  );
  expect(state.writes()).toBe(0);

  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(state.writes).toBe(1);
  expect(state.document().blocks[0]).toMatchObject({ content: text("Shortcut edit") });
});

for (const acceptKey of ["Tab", "Enter"]) {
  test(`${acceptKey} applies the selected slash command`, async ({ page }) => {
    await openDocument(page, [paragraph("")]);
    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    await editor.click();
    await page.keyboard.type("/hea");
    const secondHeading = page.getByRole("option", { name: /^Heading 2\b/ });
    await expect(secondHeading).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(secondHeading).toHaveAttribute("aria-selected", "true");
    if (acceptKey === "Tab") {
      await editor.evaluate((element) => {
        element.addEventListener(
          "keydown",
          () => element.setAttribute("data-tab-propagated", "true"),
          { capture: true, once: true },
        );
      });
    }
    await page.keyboard.press(acceptKey);
    await expect(editor).not.toHaveAttribute("data-tab-propagated", "true");
    await page.keyboard.type("Selected heading");
    await expect(editor.getByRole("heading", { level: 2, name: "Selected heading" })).toBeVisible();
    await expect(secondHeading).toHaveCount(0);
  });
}

test("Tab outside the slash menu keeps normal table cell navigation", async ({ page }) => {
  await openDocument(page, [
    {
      id: "tab-table",
      type: "table",
      props: {},
      content: {
        type: "tableContent",
        columnWidths: [120, 120],
        rows: [{ cells: [text("First"), text("Second")] }],
      },
      children: [],
    },
  ]);
  const cells = page.getByRole("cell");
  await cells.first().getByText("First").click();
  await page.keyboard.press("Tab");
  await page.keyboard.insertText("Edited ");
  await expect(cells.nth(1)).toContainText("Edited");
  await expect(cells.first()).toHaveText("First");
});

test("language grammars stay lazy behind the complete catalog", async () => {
  const { codeLanguageChoices, createNoteCodeHighlighter } =
    await import("../src/notes/code-theme.ts");
  expect(codeLanguageChoices.map((choice) => choice.id)).toEqual(
    expect.arrayContaining(["text", "python", "sql", "c", "rust", "typescript"]),
  );
  const highlighter = await createNoteCodeHighlighter();
  try {
    expect(highlighter.getLoadedLanguages()).toEqual([]);
    await highlighter.loadLanguage("python");
    expect(highlighter.getLoadedLanguages()).toContain("python");
    expect(highlighter.getLoadedLanguages()).not.toContain("sql");
    expect(highlighter.getLoadedThemes().sort()).toEqual([
      "catppuccin-latte-light",
      "catppuccin-mocha-dark",
    ]);
  } finally {
    highlighter.dispose();
  }
});

test("unknown code remains readable and catalog alias search saves a deliberate language", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const source = "let answer: u32 = 42;";
  const state = await openDocument(page, [
    code("atlas-dsl", source),
    { ...code("ts", "const later: number = 42;"), id: "known-code" },
  ]);
  const picker = page.getByRole("combobox", { name: "Code language", exact: true }).first();
  const unknown = page.locator("code.bn-inline-content").first();
  const known = page.locator("code.bn-inline-content").nth(1);
  await expect.poll(() => known.locator("span.shiki").count()).toBeGreaterThan(2);
  await expect(unknown.locator("span.shiki")).toHaveCount(0);
  await expect(picker).toHaveText("atlas-dsl");
  await expect(unknown).toHaveText(source);
  await page.reload();
  await expect(picker).toHaveText("atlas-dsl");
  await picker.click();
  await page.getByRole("combobox", { name: "Search code languages" }).fill("rs");
  await page.getByRole("option", { name: "Rust", exact: true }).click();
  await expect(picker).toHaveText("Rust");
  await expect.poll(() => unknown.locator("span.shiki").count()).toBeGreaterThan(2);
  await expectAutosaved(page, state);
  expect(state.document().blocks[0]).toMatchObject({
    id: "code",
    props: { language: "rust" },
    content: text(source),
  });
  await page.reload();
  await expect(picker).toHaveText("Rust");
  expect(errors).toEqual([]);
});

for (const scenario of [
  {
    language: "typescript",
    label: "TypeScript",
    source: "const answer: number = 42;",
    width: 1280,
  },
  {
    language: "python",
    label: "Python",
    source: 'def greet(name):\n    return "Hello " + name',
    width: 375,
  },
])
  test(`real ${scenario.language} syntax and font survive mobile editing and reload`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: scenario.width, height: 900 });
    const state = await openDocument(page, [code("text", scenario.source)]);
    const picker = page.getByRole("combobox", { name: "Code language", exact: true });
    await picker.focus();
    await picker.press("Enter");
    const search = page.getByRole("combobox", { name: "Search code languages" });
    await expect(search).toBeFocused();
    await expect(search).toHaveCSS("outline-style", "solid");
    await expect(search).toHaveCSS("outline-width", "2px");
    await expect(search).toHaveCSS(
      "outline-color",
      await search.evaluate(
        (element) => element.ownerDocument.defaultView!.getComputedStyle(element).color,
      ),
    );
    await search.fill(scenario.language === "python" ? "py" : "typescript");
    await expect(page.getByRole("option", { name: scenario.label, exact: true })).toBeVisible();
    if (scenario.language === "python")
      await page.screenshot({
        path: testInfo.outputPath("editor-language-menu-mobile.png"),
        fullPage: true,
      });
    if (scenario.language === "python") await search.press("Enter");
    else await page.getByRole("option", { name: "TypeScript", exact: true }).click();
    await expect(picker).toHaveText(scenario.label);
    const content = page.locator("code.bn-inline-content");
    await expect(content).toHaveCSS("font-family", /Efe Mono/);
    await expect.poll(() => page.evaluate(`document.fonts.check('14px "Efe Mono"')`)).toBe(true);
    await expect.poll(() => content.locator("span.shiki").count()).toBeGreaterThan(2);
    expect(
      await content
        .locator("span.shiki")
        .evaluateAll(
          (spans) =>
            new Set(
              spans.map((span) => span.ownerDocument.defaultView?.getComputedStyle(span).color),
            ).size,
        ),
    ).toBeGreaterThan(2);
    await content.click();
    await content.evaluate((element) => {
      const doc = element.ownerDocument;
      const range = doc.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const event = doc.createEvent("Event");
      event.initEvent("selectionchange", false, false);
      doc.dispatchEvent(event);
    });
    await page.keyboard.press("ArrowRight");
    await page.keyboard.insertText(" ");
    await expectAutosaved(page, state);
    expect(state.document().blocks[0]).toMatchObject({
      props: { language: scenario.language },
      content: text(scenario.source + " "),
    });
    await page.reload();
    await expect(picker).toHaveText(scenario.label);
    await expect(content).toHaveText(scenario.source + " ");
    await expect.poll(() => content.locator("span.shiki").count()).toBeGreaterThan(2);
    expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`editor-${scenario.language}.png`),
      fullPage: true,
    });
  });

test("saved headings keep one size per level, largest first", async ({ page }) => {
  const heading = (level: number) => ({
    id: `heading-${level}`,
    type: "heading" as const,
    props: { level },
    content: text(`Heading ${level}`),
    children: [],
  });
  await openDocument(page, [1, 2, 3, 4, 5, 6].map(heading));
  const sizes: number[] = [];
  for (const level of [1, 2, 3, 4, 5, 6]) {
    const block = page.locator(`[data-id="heading-${level}"] .bn-block-content`);
    await expect(block).toBeVisible();
    sizes.push(
      Number(
        await page.evaluate(
          `parseFloat(getComputedStyle(document.querySelector('[data-id="heading-${level}"] .bn-block-content')).fontSize)`,
        ),
      ),
    );
  }
  for (let index = 1; index < sizes.length; index++) {
    expect(sizes[index], `H${index + 1} is smaller than H${index}`).toBeLessThan(sizes[index - 1]);
  }
});

test("block color checkmarks update immediately and persist", async ({ page }) => {
  // Keep both color sections in view so a pointer action does not scroll the menu's anchor.
  await page.setViewportSize({ width: 1280, height: 900 });
  const state = await openDocument(page, [paragraph("Keep this thought")]);
  await page.locator('[data-id="paragraph"]').last().hover();
  await page.getByRole("button", { name: "Open block menu" }).click();
  await page.getByRole("menuitem", { name: "Colors", exact: true }).hover();
  const red = page.locator('[data-test="text-color-red"]');
  await red.click();
  await expect(red).toHaveAttribute("aria-checked", "true");
  await expect(page.locator('[data-test="text-color-default"]')).toHaveAttribute(
    "aria-checked",
    "false",
  );
  const blue = page.locator('[data-test="background-color-blue"]');
  await blue.click();
  await expect(blue).toHaveAttribute("aria-checked", "true");
  await expect(red).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expectAutosaved(page, state);
  expect(state.document().blocks[0]).toMatchObject({
    props: { textColor: "red", backgroundColor: "blue" },
  });
});

test("quote input shortcut creates a real quote with keyboard undo and redo", async ({ page }) => {
  const state = await openDocument(page, [paragraph("")]);
  const editor = page.getByRole("textbox", { name: "Note content", exact: true });
  await editor.click();
  await page.keyboard.type("> A source worth keeping");
  await expect(page.locator('[data-content-type="quote"]')).toHaveText("A source worth keeping");
  await expectAutosaved(page, state);
  expect(state.document().blocks[0]).toMatchObject({
    type: "quote",
    content: text("A source worth keeping"),
  });
  await page.locator('[data-content-type="quote"] .bn-inline-content').click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).not.toHaveText("A source worth keeping");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(page.locator('[data-content-type="quote"]')).toHaveText("A source worth keeping");
});

test("table cells stay editable and their controls render at mobile width", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  const state = await openDocument(page, [
    {
      id: "table",
      type: "table",
      props: {},
      content: {
        type: "tableContent",
        columnWidths: [120, 120],
        rows: [{ cells: [text("One"), text("Two")] }, { cells: [text("Three"), text("Four")] }],
      },
      children: [],
    },
  ]);
  const cell = page.getByRole("cell").first().locator("p");
  await cell.click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" edited");
  await expect(cell).toContainText("edited");
  await cell.hover();
  await expect(page.locator(".bn-table-handle").first()).toBeVisible();
  await expectAutosaved(page, state);
  await page.reload();
  await expect(cell).toContainText("edited");
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
});

test.describe("mobile block controls", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("long notes keep history actions in the top menu when scrolling", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openDocument(
      page,
      Array.from({ length: 64 }, (_, index) => ({
        ...paragraph(
          `Review section ${index + 1}. Compare the ranked results with the expected source.`,
        ),
        id: `section-${index + 1}`,
      })),
    );
    const scroll = page.locator(".workspace-content");
    const trigger = page.getByRole("button", { name: "Note actions", exact: true });
    for (const offset of [400, 900]) {
      await scroll.evaluate((element, top) => {
        element.scrollTop = top;
      }, offset);
      await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(offset);
      await expect(trigger).toBeInViewport();
      const bounds = (await trigger.boundingBox())!;
      const scrollBounds = (await scroll.boundingBox())!;
      expect(bounds.y - scrollBounds.y).toBeLessThanOrEqual(48);
      expect(bounds.width).toBeGreaterThanOrEqual(44);
      expect(bounds.height).toBeGreaterThanOrEqual(44);
    }

    const editor = page.getByRole("textbox", { name: "Note content", exact: true });
    const section = editor.locator(".bn-inline-content").nth(24);
    const initial = await section.innerText();
    await section.tap();
    await section.press("End");
    await page.keyboard.insertText(" Revised.");
    await expect(section).toContainText("Revised.");
    const revised = await section.innerText();

    await trigger.tap();
    await page.getByRole("menuitem", { name: "Undo", exact: true }).tap();
    await expect(section).toHaveText(initial);
    await expect(trigger).toBeInViewport();
    await trigger.tap();
    await page.getByRole("menuitem", { name: "Redo", exact: true }).tap();
    await expect(section).toHaveText(revised);
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  });

  for (const width of [375, 440])
    test(`mobile ${width}px first code block actions stay clear of the note tabs`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 850 });
      await openDocument(page, [code("python", 'print("Atlas")')]);
      await page.locator("code.bn-inline-content").tap();
      const tabs = (await page.locator(".note-control-row").boundingBox())!;
      const block = (await page.locator('[data-content-type="codeBlock"]').boundingBox())!;
      for (const name of ["Add block", "Open block menu"]) {
        const button = page.getByRole("button", { name, exact: true });
        await expect(button).toBeVisible();
        const bounds = (await button.boundingBox())!;
        expect(bounds.y).toBeGreaterThanOrEqual(tabs.y + tabs.height);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(block.y + 1);
      }
    });

  for (const width of [375, 320])
    test(`mobile ${width}px controls have separate touch targets without covering quote or code`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await openDocument(page, [
        paragraph("A paragraph aligned with the title"),
        { ...paragraph("A quoted thought"), id: "quote", type: "quote" },
        code("python", 'print("A small example")'),
      ]);
      const title = await page.getByRole("textbox", { name: "Title", exact: true }).boundingBox();
      const paragraphText = await page
        .locator('[data-content-type="paragraph"] .bn-inline-content')
        .filter({ hasText: "A paragraph aligned with the title" })
        .boundingBox();
      expect(Math.abs(paragraphText!.x - title!.x)).toBeLessThanOrEqual(2);
      // The body starts right under the title, or under its control row when one is shown.
      const row = await page.locator(".note-control-row").boundingBox();
      const above = row ?? title!;
      const bodyGap = paragraphText!.y - (above.y + above.height);
      expect(bodyGap).toBeGreaterThanOrEqual(0);
      expect(bodyGap).toBeLessThanOrEqual(32);
      const quote = page.locator('[data-content-type="quote"]');
      await quote.tap();
      const add = page.getByRole("button", { name: "Add block", exact: true });
      const menu = page.getByRole("button", { name: "Open block menu", exact: true });
      await expect(menu).toBeVisible();
      const quoteRect = (await quote.boundingBox())!;
      const addRect = (await add.boundingBox())!;
      const menuRect = (await menu.boundingBox())!;
      for (const rect of [addRect, menuRect]) {
        expect(rect.width).toBeGreaterThanOrEqual(44);
        expect(rect.height).toBeGreaterThanOrEqual(44);
        expect(rect.x).toBeGreaterThanOrEqual(0);
        expect(rect.x + rect.width).toBeLessThanOrEqual(width);
        expect(rect.y + rect.height).toBeLessThanOrEqual(quoteRect.y + 1);
      }
      expect(addRect.x + addRect.width).toBeLessThanOrEqual(menuRect.x);
      await expect(add.locator("svg")).toHaveCSS("width", "14px");
      await expect(menu.locator("svg")).toHaveCSS("height", "14px");
      await page.screenshot({
        path: testInfo.outputPath(`quote-targets-${width}.png`),
        fullPage: true,
      });
      await menu.tap();
      await expect(page.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      const picker = page.getByRole("combobox", { name: "Code language", exact: true });
      const pickerRect = (await picker.boundingBox())!;
      expect(pickerRect.height).toBeGreaterThanOrEqual(44);
      expect(pickerRect.width).toBeGreaterThanOrEqual(44);
      const codeRect = (await page.locator("code.bn-inline-content").boundingBox())!;
      expect(codeRect.y).toBeGreaterThanOrEqual(pickerRect.y + pickerRect.height);
      await picker.click();
      const search = page.getByRole("combobox", { name: "Search code languages" });
      await expect(search).toHaveCSS("font-size", "16px");
      expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await search.fill("sql");
      const option = page.getByRole("option", { name: "SQL", exact: true });
      expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const popup = (await page
        .getByRole("dialog", { name: "Choose code language" })
        .boundingBox())!;
      expect(popup.x).toBeGreaterThanOrEqual(0);
      expect(popup.x + popup.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
      await page.screenshot({
        path: testInfo.outputPath(`code-picker-${width}.png`),
        fullPage: true,
      });
      await page.keyboard.press("Escape");
      await quote.tap();
      await add.tap();
      await expect(page.getByRole("option", { name: /^Heading 1\b/ })).toBeVisible();
    });
});

test("dragging selected note text into chat copies it as one undoable edit", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await openDocument(page, [paragraph("Studio Nami")]);
  const source = page.locator(".bn-editor .bn-inline-content").first();
  const chat = page.getByRole("region", { name: "Chat workspace" });
  const input = chat.getByRole("textbox", { name: "Message", exact: true });
  // Chat docked over the note shows its own composer only to hold a message that could not be
  // sent: ask from the note while the conversation cannot be created.
  await page.route("**/api/conversations", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 503, json: {} })
      : route.fallback(),
  );
  const ask = page.getByRole("textbox", { name: "Ask anything", exact: true });
  await ask.fill("Before [place] after");
  await ask.press("Enter");
  await expect(chat).toHaveAttribute("data-chat-presentation", "dock");
  await expect(input).toBeVisible();
  await expect(input).toHaveValue("Before [place] after");
  await input.press("Home");
  for (let i = 0; i < 7; i++) await input.press("ArrowRight");
  for (let i = 0; i < 7; i++) await input.press("Shift+ArrowRight");
  const text = await source.evaluate((el) => {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    const box = range.getBoundingClientRect();
    return { left: box.left, right: box.right, y: box.top + box.height / 2 };
  });
  await page.mouse.move(text.left + 1, text.y);
  await page.mouse.down();
  await page.mouse.move(text.right - 1, text.y, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(() => source.evaluate((el) => el.ownerDocument.getSelection()?.toString()))
    .toBe("Studio Nami");

  // Find a point inside the composer's selected word, independent of font metrics.
  const drop = await input.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    const y = bounds.top + bounds.height / 2;
    for (let x = bounds.left; x < bounds.right; x += 2) {
      const caret = el.ownerDocument.caretPositionFromPoint(x, y);
      if (caret?.offsetNode === el && caret.offset === 10) return { x, y };
    }
    throw new Error("Could not locate the selected word.");
  });
  await page.mouse.move((text.left + text.right) / 2, text.y);
  await page.mouse.down();
  // Chromium requires a sustained press to drag the selection rather than start a new one.
  await page.waitForTimeout(250);
  await page.mouse.move(drop.x, drop.y, { steps: 24 });
  await page.mouse.move(drop.x + 1, drop.y);
  await page.mouse.up();
  await expect(input).toHaveValue("Before Studio Nami after");
  await expect(source).toHaveText("Studio Nami");
  await expect(page.locator(".workspace-save-status").getByRole("status")).toHaveText("Saved");
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveValue("Before [place] after");
  await input.press("ControlOrMeta+Shift+z");
  await expect(input).toHaveValue("Before Studio Nami after");

  // Return to the editor before narrowing. An earlier chat interaction must not hide it.
  await source.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(source).toBeVisible();
  await expect(chat).toBeHidden();
  await page.getByRole("button", { name: "Expand navigation", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("button", { name: "New chat", exact: true })
    .click();
  await expect(input).toHaveValue("Before Studio Nami after");
  expect(state.writes()).toBe(0);
});
