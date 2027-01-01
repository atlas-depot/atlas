import { chatNoteDraftUpdateSchema } from "../shared/chat-drafts.ts";
import { expect, test, type Page, type Route } from "@playwright/test";
import type {
  Conversation,
  ConversationMessage,
  ConversationRead,
  ConversationSend,
} from "../shared/conversations.ts";
import type { Note } from "../shared/notes.ts";
import { formatConversationLabel } from "../src/notes/conversation-store.ts";
import { serveEmptyOrganizeWork, serveNotes } from "./notes-editor.ts";

const conversation: Conversation = {
  id: "ca100001-1234-4000-8000-000000000001",
  title: null,
  queuePaused: false,
  createdAt: "2026-10-28T10:00:00.000Z",
  updatedAt: "2026-10-28T10:00:00.000Z",
};
const label = formatConversationLabel(conversation);
const note = {
  id: "fa100001-1234-4000-8000-000000000001",
  title: "Runbook",
  content: "Original note text",
  createdAt: conversation.createdAt,
  updatedAt: conversation.updatedAt,
};

function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function question(sequence: number, text = `Question ${sequence}`): ConversationMessage {
  return {
    id: `ca200001-1234-4000-8000-${String(sequence).padStart(12, "0")}`,
    sequence,
    role: "user",
    text,
    deliveryPolicy: "queue",
    createdAt: conversation.createdAt,
  };
}

function answer(
  sequence: number,
  text: string,
): Extract<ConversationMessage, { role: "assistant" }> {
  return {
    id: `ca200001-1234-4000-8000-${String(sequence).padStart(12, "0")}`,
    sequence,
    role: "assistant",
    text,
    turnId: `ca300001-1234-4000-8000-${String(sequence).padStart(12, "0")}`,
    status: "completed",
    reason: null,
    inputIds: [question(1).id],
    citations: [],
    createdAt: conversation.createdAt,
  };
}

function running(sequence: number): NonNullable<ConversationRead["activeTurn"]> {
  return {
    id: `ca300001-1234-4000-8000-${String(sequence).padStart(12, "0")}`,
    status: "running",
    text: `Working on turn ${sequence}`,
    checkpointVersion: 1,
    inputIds: [question(1).id],
  };
}

async function setupChat(page: Page) {
  await serveNotes(page, [[note, '"v1"']]);
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        user: {
          id: "user_alice",
          email: "alice@example.test",
          firstName: "Alice",
          lastName: null,
        },
      },
    }),
  );
  await serveEmptyOrganizeWork(page);
  const api: {
    history: ConversationMessage[];
    activeTurn: ConversationRead["activeTurn"];
    pageSize: number;
    deleted: boolean;
    queuePaused: boolean;
    sendKeys: string[];
    sendPolicies: Array<"queue" | "steer">;
    sendFocus: Array<string | undefined>;
    createKeys: string[];
    historyCursors: Array<string | null>;
    stopCalls: number;
    resumeCalls: number;
    intercept?: (route: Route) => Promise<boolean>;
    afterSend?: (route: Route, sent: ConversationSend) => Promise<boolean>;
  } = {
    history: [],
    activeTurn: null,
    pageSize: 50,
    deleted: false,
    queuePaused: false,
    sendKeys: [],
    sendPolicies: [],
    sendFocus: [],
    createKeys: [],
    historyCursors: [],
    stopCalls: 0,
    resumeCalls: 0,
  };
  const receipts = new Map<string, ConversationSend>();
  await page.route(
    (url) => url.pathname.startsWith("/api/conversations"),
    async (route) => {
      if (await api.intercept?.(route)) return;
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      const method = request.method();
      const read = () => ({
        conversation: { ...conversation, queuePaused: api.queuePaused },
        activeTurn: api.activeTurn,
        recovery: null,
      });
      if (path === "/api/conversations") {
        if (method === "POST") {
          api.createKeys.push(request.headers()["idempotency-key"]);
          return route.fulfill({ status: 201, json: conversation });
        }
        return route.fulfill({
          json: {
            conversations: api.deleted ? [] : [{ ...conversation, queuePaused: api.queuePaused }],
            nextCursor: null,
          },
        });
      }
      if (path === `/api/conversations/${conversation.id}`) {
        if (api.deleted) return route.fulfill({ status: 404, json: {} });
        if (method === "DELETE") {
          api.deleted = true;
          return route.fulfill({ status: 204 });
        }
        return route.fulfill({ json: read() });
      }
      if (path === `/api/conversations/${conversation.id}/messages`) {
        if (method === "POST") {
          const key = request.headers()["idempotency-key"];
          api.sendKeys.push(key);
          let sent = receipts.get(key);
          if (!sent) {
            const payload = request.postDataJSON() as {
              text: string;
              policy?: "queue" | "steer";
              focusNoteId?: string;
            };
            api.sendPolicies.push(payload.policy ?? "queue");
            api.sendFocus.push(payload.focusNoteId);
            const message = {
              ...question((api.history.at(-1)?.sequence ?? 0) + 1, payload.text),
              deliveryPolicy: payload.policy ?? "queue",
            };
            api.history.push(message);
            sent = { ...read(), message };
            receipts.set(key, sent);
          }
          if (await api.afterSend?.(route, sent)) return;
          return route.fulfill({ status: 202, json: sent });
        }
        const cursor = url.searchParams.get("cursor");
        api.historyCursors.push(cursor);
        const remaining = api.history.filter((message) => message.sequence > Number(cursor ?? 0));
        const messages = remaining.slice(0, api.pageSize);
        return route.fulfill({
          json: {
            messages,
            nextCursor:
              remaining.length > messages.length ? messages.at(-1)!.sequence.toString() : null,
          },
        });
      }
      if (method === "GET" && path === `/api/conversations/${conversation.id}/research-requests`) {
        return route.fulfill({ json: { requests: [] } });
      }
      // A server without live answers: the client keeps polling.
      if (method === "GET" && path === `/api/conversations/${conversation.id}/stream`) {
        return route.fulfill({ status: 404, json: {} });
      }
      if (path.endsWith("/stop")) {
        api.stopCalls += 1;
        api.activeTurn = null;
        api.queuePaused = true;
        return route.fulfill({ json: read() });
      }
      if (path.endsWith("/resume")) {
        api.resumeCalls += 1;
        api.queuePaused = false;
        return route.fulfill({ json: read() });
      }
      throw new Error(`Unexpected conversation request: ${method} ${path}`);
    },
  );
  return api;
}

const chat = (page: Page) => page.getByRole("region", { name: "Chat workspace" });
/** From 1024px the navigation is a sidebar; narrower layouts keep it in a menu drawer. */
const isDesktop = (page: Page) => page.viewportSize()!.width >= 1024;
const newChat = (page: Page) =>
  page
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("button", { name: "New chat", exact: true });
/** Desktop lists saved conversations in the navigation; touch layouts list them inside chat. */
const savedConversations = (page: Page) =>
  page.getByRole("navigation", { name: "Saved conversations" });
/** An open conversation's row also names its first question, so match the label as a prefix. */
const conversationRow = (page: Page, item = conversation) =>
  savedConversations(page).getByRole("button", {
    name: new RegExp(`^${formatConversationLabel(item)}`),
  });

/** Touch layouts keep saved conversations behind chat's history toggle; desktop always shows them. */
async function showHistory(page: Page) {
  if (isDesktop(page)) return;
  await chat(page).getByRole("button", { name: "Conversation history", exact: true }).click();
}

async function openChat(page: Page) {
  await page.goto("/");
  await openSavedConversation(page);
}

/** Opens chat with New chat in the navigation; on touch layouts it sits in the menu drawer. */
async function launchChat(page: Page) {
  const launcher = newChat(page);
  const menu = page.getByRole("button", { name: "Expand navigation", exact: true });
  await expect(launcher.or(menu).first()).toBeVisible();
  if (!(await launcher.isVisible())) await menu.click();
  await launcher.click();
  await expect(chat(page)).toBeVisible();
}

/**
 * Touch layouts return to a closed chat only through New chat, which offers to discard an unsent
 * message before it starts another conversation. Keeping the message keeps the open conversation.
 */
async function reopenChatKeepingDraft(page: Page) {
  await launchChat(page);
  await page
    .getByRole("alertdialog", { name: "Discard unsent message?" })
    .getByRole("button", { name: "Keep message", exact: true })
    .click();
}

/** The selected conversation is open once history has closed and controls are idle. */
async function expectConversationOpen(page: Page) {
  if (isDesktop(page)) {
    // Desktop has neither a history toggle nor a New conversation button in full screen chat;
    // the selected row is disabled while chat is busy, like that button.
    const selected = savedConversations(page).locator('[aria-current="true"]');
    await expect(selected).toBeEnabled();
    await expect(chat(page)).toBeVisible();
    return;
  }
  await expect(
    chat(page).locator("header").getByRole("button", { name: "Conversation history" }),
  ).toHaveAttribute("aria-expanded", "false");
  await expect(
    chat(page).getByRole("button", { name: "New conversation", exact: true }),
  ).toBeEnabled();
}

/** Desktop opens a saved conversation full screen straight from the navigation. */
async function openSavedConversation(page: Page) {
  if (!isDesktop(page)) {
    if (!(await chat(page).isVisible())) await launchChat(page);
    await showHistory(page);
  }
  await conversationRow(page).click();
  await expectConversationOpen(page);
}

const figureSixSources = [
  {
    id: "fa113001-1234-4000-8000-000000000001",
    title: "Retrieval evaluation plan",
    blockId: "retrieval-target",
    claim:
      "We will test 20 factual questions against 30 saved notes. The goal is for a relevant note to appear in the top three results for at least 80 percent of the questions.",
    excerpt:
      "Check whether a relevant note appears among the top three results for at least 80 percent of 20 factual questions over 30 saved notes.",
  },
  {
    id: "fa113001-1234-4000-8000-000000000002",
    title: "Planning notes",
    blockId: "near-duplicates",
    claim:
      "We still need to decide how to count near-duplicates and record the decision before the first timed run.",
    excerpt:
      "Near-duplicates are still undecided. Decide before the first timed run and write it down.",
  },
];

for (const [layout, width, height] of [
  ["desktop", 1280, 800],
  ["mobile", 375, 844],
] as const) {
  test(`chat draft remains editable until explicitly saved as a new note on ${layout}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const api = await setupChat(page);
    const reply = answer(2, "Here is a draft.");
    reply.noteDraft = {
      status: "draft",
      sourceNoteId: note.id,
      generation: {
        generatedAt: "2026-12-18T20:00:00.000Z",
        runtimeModelId: "test/draft-model",
        durationMs: 18060,
      },
      title: "Checklist",
      content: "Check links.",
      revision: 1,
    };
    api.history = [question(1, "Create a checklist note."), reply];
    const savedId = "fa100001-1234-4000-8000-000000000009";
    let saves = 0;
    api.intercept = async (route) => {
      const request = route.request();
      if (
        new URL(request.url()).pathname !==
        `/api/conversations/${conversation.id}/messages/${reply.id}/note-draft`
      )
        return false;
      expect(request.method()).toBe("PUT");
      const input = chatNoteDraftUpdateSchema.parse(request.postDataJSON());
      expect(input.title).toBe("Review checklist");
      expect(JSON.stringify(input.content)).toContain("Verify citations.");
      if (input.save) {
        expect(input.revision).toBe(2);
        saves++;
        await serveNotes(page, [
          [{ ...note, id: savedId, title: input.title, content: input.content }, '"v1"'],
        ]);
        reply.noteDraft = { status: "saved", noteId: savedId };
      } else {
        expect(input.revision).toBe(1);
        reply.noteDraft = {
          status: "draft",
          revision: 2,
          title: input.title,
          content: input.content,
        };
      }
      await route.fulfill({ json: reply.noteDraft });
      return true;
    };
    await openChat(page);
    const card = chat(page).getByRole("region", { name: "Note draft" });
    await expect(card.getByRole("link", { name: note.title })).toHaveAttribute(
      "href",
      `/notes/${note.id}`,
    );
    const info = card.getByRole("button", { name: "Draft info" });
    await expect(info).toHaveAttribute("aria-expanded", "false");
    await info.click();
    await expect(card.getByText("test/draft-model")).toBeVisible();
    await expect(card.getByText(/in 18\.06 s/)).toBeVisible();
    await info.click();
    await expect(card.getByText("test/draft-model")).toHaveCount(0);
    await card.getByRole("button", { name: "Edit draft" }).click();
    const edit = page.getByRole("dialog", { name: "Edit draft" });
    await edit.getByRole("textbox", { name: "Draft title" }).fill("Review checklist");
    const content = edit.getByRole("textbox", { name: "Note content" });
    await content.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Verify citations.");
    await edit.getByRole("button", { name: "Keep draft" }).click();
    await expect(edit).toBeHidden();
    await expect(card).toContainText("Verify citations.");
    expect(saves).toBe(0);
    await openChat(page);
    await expect(card).toContainText("Review checklist");
    await expect(card).toContainText("Verify citations.");
    await card.getByRole("button", { name: "Save as new note" }).click();
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
      "Review checklist",
    );
    await openChat(page);
    await expect(chat(page).getByRole("button", { name: "Open note" })).toBeVisible();
    await expect(card).toHaveCount(0);
    expect(saves).toBe(1);
  });

  test(`Figure 6 claim citations open their exact passages on ${layout} across reload`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: layout === "mobile" ? "dark" : "light" });
    const api = await setupChat(page);
    const fixtures = figureSixSources.map(({ id, title, blockId, excerpt }) => ({
      source: {
        kind: "block" as const,
        noteId: id,
        version: `"${id}:1"`,
        blockId,
        headingPath: [],
      },
      note: {
        id,
        title,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        content: {
          format: "blocknote",
          schemaVersion: 1,
          blocks: [
            ...Array.from({ length: 13 }, (_, index) => ({
              id: `intro-${index}`,
              type: "paragraph" as const,
              props: {
                backgroundColor: "default" as const,
                textColor: "default" as const,
                textAlignment: "left" as const,
              },
              content: [{ type: "text" as const, text: "Earlier discussion", styles: {} }],
              children: [],
            })),
            {
              id: blockId,
              type: "paragraph",
              props: {
                backgroundColor: "default",
                textColor: "default",
                textAlignment: "left",
              },
              content: [{ type: "text", text: excerpt, styles: {} }],
              children: [],
            },
          ],
        },
      } satisfies Note,
      excerpt,
    }));
    await serveNotes(
      page,
      fixtures.map(({ note, source }) => [note, source.version]),
    );
    const [first, second] = figureSixSources;
    const secondStart = first!.claim.length + 2;
    api.history = [
      question(1, "What did we decide about the retrieval evaluation?"),
      {
        ...answer(2, `${first!.claim}\n\n${second!.claim}`),
        citations: fixtures.map(({ source, excerpt }) => ({
          source,
          excerpt,
          deleted: false,
          stale: false,
        })),
        claimCitations: [
          { start: 0, end: first!.claim.length, citationIndexes: [0] },
          { start: secondStart, end: secondStart + second!.claim.length, citationIndexes: [1] },
        ],
      },
    ];

    await openChat(page);
    await expect(chat(page).getByRole("list", { name: "Answer citations" })).toHaveCount(0);
    for (const [index, { claim, title }] of figureSixSources.entries()) {
      const paragraph = chat(page).locator(".chat-claim").filter({ hasText: claim });
      const accessibleName = `Open source ${index + 1}, ${title}, Revision 1`;
      const marker = paragraph.getByRole("button", { name: accessibleName });
      await expect(marker).toHaveText(String(index + 1));
      await expect(marker).toHaveAttribute("title", accessibleName);
      const bounds = await marker.boundingBox();
      expect(bounds?.width).toBeGreaterThanOrEqual(44);
      expect(bounds?.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
    await page.screenshot({ path: testInfo.outputPath(`figure-6-${layout}.png`) });

    for (const [index, { title, blockId }] of figureSixSources.entries()) {
      if (index > 0) {
        await page.reload();
        await openSavedConversation(page);
      }
      const marker = chat(page).getByRole("button", {
        name: `Open source ${index + 1}, ${title}, Revision 1`,
      });
      if (layout === "desktop") await marker.press("Enter");
      else await marker.click();
      const passage = page.locator(`[data-node-type="blockContainer"][data-id="${blockId}"]`);
      await expect(passage).toHaveAttribute("data-cited-block", "true");
      await expect(passage).toBeInViewport({ ratio: 1 });
      await passage.click({ trial: true, timeout: 2_000 });
    }
  });
}

for (const [layout, width] of [
  ["desktop", 1280],
  ["mobile", 375],
] as const) {
  test(`inline citations show the web excerpt and distinguish changed notes on ${layout}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({
      colorScheme: layout === "mobile" ? "dark" : "light",
      reducedMotion: "reduce",
    });
    const api = await setupChat(page);
    const webUrl = "https://status.example.test/schedule";
    const excerpt = "Maintenance starts Friday at 14:00 UTC.";
    const claim = "The update starts Friday afternoon.";
    const general = "UTC stands for Coordinated Universal Time.";
    const standalone = "Canberra is the capital of Australia.";
    api.history = [
      question(1, "What is the capital of Australia?"),
      {
        ...answer(2, standalone),
        claimCitations: [
          { start: 0, end: standalone.length, basis: "general-knowledge", citationIndexes: [] },
        ],
      },
      question(3, "When will maintenance start and what is UTC?"),
      {
        ...answer(4, claim + "\n\n" + general),
        inputIds: [question(3).id],
        citations: [
          {
            source: {
              kind: "web",
              url: webUrl,
              title: "Maintenance schedule",
              retrievedAt: conversation.createdAt,
            },
            excerpt,
            deleted: false,
            stale: false,
          },
          {
            source: {
              kind: "block",
              noteId: note.id,
              version: '"runbook:1"',
              blockId: "old-schedule",
              headingPath: [],
            },
            excerpt: "Maintenance starts at 14:00 UTC.",
            deleted: false,
            stale: true,
          },
        ],
        claimCitations: [
          { start: 0, end: claim.length, citationIndexes: [0, 1] },
          {
            start: claim.length + 2,
            end: claim.length + 2 + general.length,
            basis: "general-knowledge",
            citationIndexes: [],
          },
        ],
      },
    ];
    await openChat(page);

    for (const text of [standalone, general]) {
      const paragraph = chat(page).locator(".chat-claim").filter({ hasText: text });
      await expect(paragraph).toBeVisible();
      await expect(paragraph.getByRole("button")).toHaveCount(0);
      await expect(paragraph.getByRole("link")).toHaveCount(0);
    }
    await expect(chat(page).getByText(claim, { exact: true })).toBeVisible();
    const stale = chat(page).getByRole("button", { name: /Open source 2.*note changed/ });
    await expect(stale).toHaveAttribute("data-citation-stale", "true");
    await expect(stale.locator("svg")).toBeVisible();
    const marker = chat(page).getByRole("button", {
      name: "Web source 1, Maintenance schedule, status.example.test",
    });
    const bounds = await marker.boundingBox();
    expect(bounds?.width).toBeGreaterThanOrEqual(44);
    expect(bounds?.height).toBeGreaterThanOrEqual(44);
    if (layout === "desktop") await marker.press("Enter");
    else await marker.click({ position: { x: 3, y: 3 } });

    const popup = page.getByRole("dialog", { name: /status\.example\.test/ });
    await expect(popup).toContainText(excerpt);
    const source = popup.getByRole("link", { name: "Maintenance schedule" });
    await expect(source).toHaveAttribute("href", webUrl);
    await expect(source).toHaveAttribute("target", "_blank");
    await expect(source).toHaveAttribute("rel", "noopener noreferrer");
    const popupBounds = await popup.boundingBox();
    expect(popupBounds?.x).toBeGreaterThanOrEqual(0);
    expect(popupBounds!.x + popupBounds!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`web-claim-citation-${layout}.png`) });
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    if (layout === "desktop") await expect(marker).toBeFocused();
  });
}

test("a stale send after focus verification retains the same key through a lost retry response", async ({
  page,
}) => {
  const api = await setupChat(page);
  const first = gate();
  const second = gate();
  const firstStarted = gate();
  const secondStarted = gate();
  api.afterSend = async (route) => {
    if (api.sendKeys.length === 1) {
      firstStarted.release();
      await first.promise;
    } else if (api.sendKeys.length === 2) {
      secondStarted.release();
      await second.promise;
      await route.abort("failed");
      return true;
    }
    return false;
  };
  await openChat(page);
  const input = chat(page).getByLabel("Message", { exact: true });
  await input.fill("Send exactly once");
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await firstStarted.promise;

  const session = gate();
  const sessionStarted = gate();
  await page.route("**/api/auth/session", async (route) => {
    sessionStarted.release();
    await session.promise;
    await route.fallback();
  });
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await sessionStarted.promise;
  await expect(input).toBeDisabled();
  session.release();
  await expect(chat(page).getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await secondStarted.promise;
  const originalResponse = page.waitForResponse(
    (response) => response.request().method() === "POST" && response.url().endsWith("/messages"),
  );
  first.release();
  await originalResponse;
  await expect(input).toHaveValue("Send exactly once");
  second.release();
  await expect(chat(page).getByRole("alert")).toContainText("Your unsent message is preserved");
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await expect(input).toBeEmpty();
  await expect(
    chat(page)
      .getByRole("list", { name: "Conversation messages" })
      .getByText("Send exactly once", { exact: true }),
  ).toHaveCount(1);
  expect(api.sendKeys).toHaveLength(3);
  expect(new Set(api.sendKeys).size).toBe(1);
  expect(api.history).toHaveLength(1);
});

test("a quick action preserves the unsent Ask and hovering does not reopen chat", async ({
  page,
}) => {
  const api = await setupChat(page);
  await page.goto(`/notes/${note.id}`);
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(note.title);
  const ask = page.getByRole("textbox", { name: "Ask anything", exact: true });
  await ask.fill("First question");
  await page.getByRole("button", { name: "Write TL;DR", exact: true }).click();
  await expect(chat(page).getByText("Write a TL;DR of this note.")).toBeVisible();
  expect(api.history.map((message) => message.text)).toEqual(["Write a TL;DR of this note."]);
  expect(api.sendFocus).toEqual([note.id]);
  await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
  await expect(chat(page)).toBeHidden();
  await expect(ask).toHaveValue("First question");
  await ask.hover();
  await expect(chat(page)).toBeHidden();
});

for (const anchor of ["last line", "caret", "selection", "manual scroll"] as const) {
  test(`opening and growing the Ask dock respects the ${anchor}`, async ({ page }) => {
    const api = await setupChat(page);
    const content = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}`).join("\n\n");
    await serveNotes(page, [[{ ...note, content }, '"v1"']]);
    await page.goto(`/notes/${note.id}`);
    const column = page.locator(".workspace-content");
    const line = page.getByText(anchor === "last line" ? "Paragraph 60" : "Paragraph 32", {
      exact: true,
    });
    await expect(line).toBeVisible();
    if (anchor === "last line") {
      await column.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
    } else {
      await line.evaluate((el) => el.scrollIntoView({ block: "center" }));
      if (anchor === "selection") {
        await line.dblclick({ position: { x: 12, y: 12 } });
        expect(await page.evaluate("getSelection().toString()")).toContain("Paragraph");
      } else await line.click();
      await column.evaluate((el) => {
        el.scrollTop -= 180;
      });
    }
    await expect(line).toBeInViewport({ ratio: 1 });
    const ask = page.getByRole("textbox", { name: "Ask anything", exact: true });
    const actions = page.getByRole("group", { name: "Quick actions" });
    const viewport = (await column.boundingBox())!;
    expect(viewport.y + viewport.height).toBeLessThanOrEqual((await actions.boundingBox())!.y);
    const sent = gate();
    api.afterSend = async () => {
      await sent.promise;
      api.history.push(answer(2, "A longer reply. ".repeat(120)));
      return false;
    };
    await ask.fill("Read this note");
    await ask.press("Enter");
    await expect(chat(page)).toBeVisible();
    await expect(line).toBeInViewport({ ratio: 1 });
    const before = (await chat(page).boundingBox())!.height;
    const readingPosition = await column.evaluate((el, manual) => {
      if (manual) el.scrollTop += 40;
      return el.scrollTop;
    }, anchor === "manual scroll");
    sent.release();
    await expect.poll(async () => (await chat(page).boundingBox())!.height).toBeGreaterThan(before);
    const dock = (await chat(page).boundingBox())!;
    const quick = page.getByRole("group", { name: "Quick actions" });
    expect(dock.y + dock.height).toBeLessThanOrEqual((await quick.boundingBox())!.y);
    if (anchor === "manual scroll") {
      await expect.poll(() => column.evaluate((el) => el.scrollTop)).toBe(readingPosition);
    } else await expect(line).toBeInViewport({ ratio: 1 });
  });
}

test("repeated and distinct Asks during a pending send go out once in order", async ({ page }) => {
  const api = await setupChat(page);
  const firstSend = gate();
  api.afterSend = async (_route, sent) => {
    if (sent.message.text === "First ask") await firstSend.promise;
    return false;
  };
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  const askBar = page.getByRole("textbox", { name: "Ask anything", exact: true });
  await askBar.fill("First ask");
  await askBar.press("Enter");
  await expect.poll(() => api.history.map((message) => message.text)).toEqual(["First ask"]);
  await askBar.fill("First ask");
  await askBar.press("Enter");
  await askBar.fill("Second ask");
  await askBar.press("Enter");
  firstSend.release();
  await expect
    .poll(() => api.history.map((message) => message.text))
    .toEqual(["First ask", "First ask", "Second ask"]);
  await expect(chat(page).getByText("Second ask")).toBeVisible();
  // The dock hides its own composer while it holds no draft; the Ask bar stands in for it.
  await expect(chat(page).getByLabel("Message", { exact: true })).toHaveValue("");
});

test("an Ask queued behind a draft is not sent to a conversation opened afterwards", async ({
  page,
}) => {
  const api = await setupChat(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openChat(page);
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Unsent draft");
  // A saved conversation opens full screen over the note: close it to reach the Ask bar.
  await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
  const askBar = page.getByRole("textbox", { name: "Ask anything", exact: true });
  await askBar.fill("Asked in the first conversation");
  await askBar.press("Enter");

  // Desktop starts a new conversation from the navigation.
  await newChat(page).click();
  await page.getByRole("button", { name: "Discard message", exact: true }).click();

  // The new chat is an unsaved draft: the Ask waits in it and nothing has been stored or sent.
  await expect(composer).toHaveValue("Asked in the first conversation");
  expect(api.createKeys).toHaveLength(0);
  expect(api.sendKeys).toHaveLength(0);
});

test("an Ask waiting for its note to save is not sent to a conversation opened meanwhile", async ({
  page,
}) => {
  const api = await setupChat(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/notes/${note.id}`);
  await openSavedConversation(page);
  await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Ask anything", exact: true })).toBeFocused();
  const save = gate();
  const saveStarted = gate();
  await page.route(`**/api/notes/${note.id}`, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    saveStarted.release();
    await save.promise;
    const { title, content } = route.request().postDataJSON() as Pick<Note, "title" | "content">;
    return route.fulfill({ json: { ...note, title, content }, headers: { ETag: '"v2"' } });
  });
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Runbook, edited");
  const askBar = page.getByRole("textbox", { name: "Ask anything", exact: true });
  await askBar.fill("Asked in the first conversation");
  await askBar.press("Enter");
  await saveStarted.promise;

  await newChat(page).click();
  const saved = page.waitForResponse(
    (response) => response.request().method() === "PUT" && response.url().endsWith(note.id),
  );
  save.release();
  await saved;
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await expect(composer).toHaveValue("Asked in the first conversation");
  // Long enough for a queued send to have started.
  await page.waitForTimeout(1_000);
  await expect(composer).toHaveValue("Asked in the first conversation");
  // The new conversation stays local until its first message.
  expect(api.createKeys).toHaveLength(0);
  expect(api.sendKeys).toHaveLength(0);
});

const otherNote = {
  ...note,
  id: "fa100001-1234-4000-8000-000000000002",
  title: "Deploy log",
  content: "Deploys run on Fridays.",
};

/** Opens a note from the navigation; on touch layouts the list sits in the menu drawer. */
async function openNote(page: Page, title: string) {
  const list = page.getByRole("navigation", { name: "Notes" });
  if (!(await list.isVisible())) {
    const menu = page.getByRole("button", { name: "Expand navigation", exact: true });
    if (await menu.isVisible()) await menu.click();
    await page
      .getByRole("navigation", { name: "Workspace" })
      .getByRole("button", { name: "Notes", exact: true })
      .click();
  }
  await list.getByRole("button", { name: new RegExp(title) }).click();
}

test("an Ask offered as a draft keeps the note it was asked from until it is sent or cleared", async ({
  page,
}) => {
  const api = await setupChat(page);
  await serveNotes(page, [
    [note, '"v1"'],
    [otherNote, '"v1"'],
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/notes/${note.id}`);
  await openSavedConversation(page);
  const title = page.getByRole("textbox", { name: "Title", exact: true });
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  const askBar = page.getByRole("textbox", { name: "Ask anything", exact: true });
  /** An Ask queued behind a draft returns as a draft once the conversation is left. */
  async function offerAsDraft(text: string) {
    await composer.fill("Unsent draft");
    // Full screen chat covers the note: close it to reach the Ask bar.
    await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
    await askBar.fill(text);
    await askBar.press("Enter");
    await newChat(page).click();
    await page.getByRole("button", { name: "Discard message", exact: true }).click();
    await expect(composer).toHaveValue(text);
  }

  await offerAsDraft("Asked in the runbook");
  await openNote(page, otherNote.title);
  await expect(title).toHaveValue(otherNote.title);
  // Choosing a note closes full screen chat; New chat returns to the unsaved chat and its draft.
  await newChat(page).click();
  await expect(composer).toHaveAccessibleDescription("Answer leads with Runbook");
  await composer.fill("");
  await expect(composer).toHaveAccessibleDescription("Answer leads with Deploy log");

  // Start again from the saved conversation, as the first round did.
  await conversationRow(page).click();
  await offerAsDraft("Asked in the deploy log");
  await openNote(page, note.title);
  await expect(title).toHaveValue(note.title);
  await newChat(page).click();
  await composer.fill("Asked in the deploy log, edited");
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await expect(composer).toBeEmpty();
  await composer.fill("Follow-up");
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await expect(composer).toBeEmpty();
  expect(api.sendFocus).toEqual([otherNote.id, note.id]);
});

for (const width of [375, 1280]) {
  test(`reopening a saved chat ignores the open editor at ${width}px`, async ({ page }) => {
    const api = await setupChat(page);
    await serveNotes(page, [[note, '"v1"']]);
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/notes/${note.id}`);
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(note.title);
    await openSavedConversation(page);
    const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
    await expect(composer).toHaveAccessibleDescription("");
    await composer.fill("What is still undecided?");
    await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
    await expect(composer).toBeEmpty();
    expect(api.sendFocus).toEqual([undefined]);
  });
}

test("chat on a phone names the note an answer leads with and can answer without it", async ({
  page,
}) => {
  const api = await setupChat(page);
  await serveNotes(page, [
    [note, '"v1"'],
    [otherNote, '"v1"'],
  ]);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/notes/${note.id}`);
  const title = page.getByRole("textbox", { name: "Title", exact: true });
  await title.fill("Runbook, unsaved");
  await launchChat(page);
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  // Chat covers the note on a phone, so chat itself names it and the revision it reads.
  await expect(title).toBeHidden();
  await expect(composer).toHaveAccessibleDescription("Answer leads with Runbook (saved version)");

  await chat(page).getByRole("button", { name: "Answer without this note", exact: true }).click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveAccessibleDescription("");
  await composer.fill("Without the note");
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await expect(composer).toBeEmpty();
  await composer.fill("Still without it");
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await expect(composer).toBeEmpty();
  expect(api.sendFocus).toEqual([undefined, undefined]);

  // Another open note is not covered by the earlier choice.
  await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
  await openNote(page, otherNote.title);
  await expect(title).toHaveValue(otherNote.title);
  await launchChat(page);
  await expect(composer).toHaveAccessibleDescription("Answer leads with Deploy log");
});

test("chat stops naming the open note once a save finds it deleted", async ({ page }) => {
  await setupChat(page);
  await page.goto(`/notes/${note.id}`);
  await launchChat(page);
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await expect(composer).toHaveAccessibleDescription("Answer leads with Runbook");
  await page.route(`**/api/notes/${note.id}`, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Gone" } } });
  });
  await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
  await expect(newChat(page)).toBeFocused();
  const title = page.getByRole("textbox", { name: "Title", exact: true });
  await title.fill("Runbook, edited");
  await title.press("ControlOrMeta+s");
  await expect(page.getByRole("button", { name: "Keep as new note", exact: true })).toBeVisible();
  await launchChat(page);
  // The server leaves out a deleted note, so chat must not say the answer leads with it.
  await expect(composer).toHaveAccessibleDescription("");
});

/** Runs one session re-check, as a window focus does, and waits for it to finish. */
async function recheckSession(page: Page) {
  const session = gate();
  const sessionStarted = gate();
  await page.route("**/api/auth/session", async (route) => {
    sessionStarted.release();
    await session.promise;
    await route.fallback();
  });
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await sessionStarted.promise;
  await expect(chat(page).getByLabel("Message", { exact: true })).toBeDisabled();
  session.release();
  await expect(chat(page).getByLabel("Message", { exact: true })).toBeEnabled();
  await page.unroute("**/api/auth/session");
}

test("an open dropped by focus verification shows a retry instead of a hidden selection", async ({
  page,
}) => {
  const api = await setupChat(page);
  api.history.push(question(1));
  const read = gate();
  const readStarted = gate();
  let reads = 0;
  api.intercept = async (route) => {
    const request = route.request();
    if (request.method() !== "GET" || !request.url().endsWith(`/${conversation.id}`)) return false;
    reads += 1;
    if (reads === 1) {
      readStarted.release();
      await read.promise;
    }
    return false;
  };
  await page.goto("/");
  await launchChat(page);
  await showHistory(page);
  await conversationRow(page).click();
  await readStarted.promise;
  await recheckSession(page);
  const dropped = page.waitForResponse(
    (response) => response.request().method() === "GET" && response.url().endsWith(conversation.id),
  );
  read.release();
  await dropped;

  await expect(chat(page).getByRole("alert")).toContainText(
    "Opening this conversation was interrupted",
  );
  await expect(chat(page).getByText("Select a saved conversation")).toHaveCount(0);
  await chat(page).getByRole("button", { name: "Retry opening conversation", exact: true }).click();
  await expect(
    chat(page)
      .getByRole("list", { name: "Conversation messages" })
      .getByText("Question 1", { exact: true }),
  ).toBeVisible();
  await expect(chat(page).getByRole("alert")).toHaveCount(0);
});

test("a replayed create key never adopts a conversation that was used since", async ({ page }) => {
  const api = await setupChat(page);
  const create = gate();
  const createStarted = gate();
  api.intercept = async (route) => {
    if (route.request().method() === "POST" && api.createKeys.length === 0) {
      api.createKeys.push(route.request().headers()["idempotency-key"]);
      createStarted.release();
      await create.promise;
      await route.fulfill({ status: 201, json: conversation });
      return true;
    }
    return false;
  };
  await page.goto("/");
  await launchChat(page);
  // A new chat is stored by its first message, so sending is what creates the conversation.
  const input = chat(page).getByLabel("Message", { exact: true });
  const send = chat(page).getByRole("button", { name: "Send message", exact: true });
  await input.fill("First message");
  await send.click();
  await createStarted.promise;
  await recheckSession(page);
  const dropped = page.waitForResponse(
    (response) => response.request().method() === "POST" && response.status() === 201,
  );
  create.release();
  await dropped;

  // The conversation that dropped create made has been written to in the meantime.
  api.history.push(question(1, "Earlier context"));
  await expect(input).toHaveValue("First message");
  await send.click();
  await expect(input).toBeEmpty();
  expect(api.createKeys).toHaveLength(3);
  expect(api.createKeys[1]).toBe(api.createKeys[0]);
  expect(api.createKeys[2]).not.toBe(api.createKeys[0]);
});

test("opening reads before history and catches up to a newly published answer past page one", async ({
  page,
}) => {
  const api = await setupChat(page);
  api.history = Array.from({ length: 60 }, (_, i) => question(i + 1));
  const read = gate();
  const started = gate();
  api.intercept = async (route) => {
    if (new URL(route.request().url()).pathname === `/api/conversations/${conversation.id}`) {
      started.release();
      await read.promise;
      api.history.push(answer(61, "Published by the read"));
    }
    return false;
  };
  await page.goto("/");
  await launchChat(page);
  await showHistory(page);
  await conversationRow(page).click();
  await started.promise;
  expect(api.historyCursors).toEqual([]);
  read.release();
  await expect(chat(page).getByText("Published by the read", { exact: true })).toBeVisible();
  await expect(
    chat(page)
      .getByRole("list", { name: "Conversation messages", exact: true })
      .getByRole("listitem"),
  ).toHaveCount(61);
  expect(api.historyCursors).toEqual([null, "50"]);
});

test("polling loads finished queued turns and retains running state until terminal history succeeds", async ({
  page,
}) => {
  const api = await setupChat(page);
  api.history = [question(1)];
  api.activeTurn = running(1);
  await openChat(page);
  api.history.push(answer(2, "First queued answer"));
  api.activeTurn = running(2);
  await expect(chat(page).getByText("First queued answer", { exact: true })).toBeVisible({
    timeout: 10_000,
  });
  await expect(chat(page).getByRole("button", { name: "Stop answer", exact: true })).toBeVisible();

  const failed = gate();
  let failHistory = true;
  api.intercept = async (route) => {
    if (route.request().url().includes("/messages") && failHistory) {
      await route.fulfill({ status: 503, json: {} });
      failed.release();
      return true;
    }
    return false;
  };
  api.activeTurn = null;
  api.history.push(answer(3, "Final queued answer"));
  await failed.promise;
  await expect(chat(page).getByRole("button", { name: "Stop answer", exact: true })).toBeVisible();
  failHistory = false;
  await expect(chat(page).getByText("Final queued answer", { exact: true })).toBeVisible({
    timeout: 10_000,
  });
  await expect(chat(page).getByRole("button", { name: "Stop answer", exact: true })).toHaveCount(0);
});

test("a terminal poll waiting on history cannot overwrite a newer send", async ({ page }) => {
  const api = await setupChat(page);
  api.history = [question(1)];
  api.activeTurn = running(1);
  await openChat(page);
  api.activeTurn = null;
  const history = gate();
  const started = gate();
  let hold = true;
  api.intercept = async (route) => {
    if (route.request().method() === "GET" && route.request().url().includes("/messages") && hold) {
      hold = false;
      const snapshot = { messages: [...api.history], nextCursor: null };
      started.release();
      await history.promise;
      await route.fulfill({ json: snapshot });
      return true;
    }
    return false;
  };
  await started.promise;
  api.activeTurn = running(2);
  await chat(page).getByLabel("Message", { exact: true }).fill("New running input");
  await chat(page)
    .getByRole("button", { name: /^(Send|Queue) message$/ })
    .click();
  await expect(chat(page).getByText("Working on turn 2", { exact: true })).toBeVisible();
  const response = page.waitForResponse(
    (result) => result.request().method() === "GET" && result.url().includes("/messages"),
  );
  history.release();
  await response;
  await expect(chat(page).getByRole("button", { name: "Stop answer", exact: true })).toBeVisible();
  await expect(chat(page).getByText("New running input", { exact: true })).toBeVisible();
});

test("a poll 404 releases busy controls while a send is still pending", async ({ page }) => {
  // Full screen chat on desktop has no New conversation button; touch layouts keep it.
  await page.setViewportSize({ width: 375, height: 812 });
  const api = await setupChat(page);
  api.history = [question(1)];
  api.activeTurn = running(1);
  const sending = gate();
  const started = gate();
  api.afterSend = async () => {
    started.release();
    await sending.promise;
    return false;
  };
  await openChat(page);
  const input = chat(page).getByLabel("Message", { exact: true });
  await input.fill("Keep this unsent input");
  // A touch layout has one send button while an answer runs; a tap steers.
  await chat(page).getByRole("button", { name: "Steer answer", exact: true }).click();
  await started.promise;
  api.deleted = true;
  await expect(chat(page).getByRole("alert")).toContainText(
    "This conversation is no longer available",
    { timeout: 10_000 },
  );
  await expect(
    chat(page).getByRole("button", { name: "New conversation", exact: true }),
  ).toBeEnabled();
  await expect(input).toBeEnabled();
  sending.release();
  await expect(input).toHaveValue("Keep this unsent input");
});

test("a 409 during creation clears the conflicting create key", async ({ page }) => {
  const api = await setupChat(page);
  const createKeys: string[] = [];
  api.intercept = async (route) => {
    if (
      route.request().method() === "POST" &&
      new URL(route.request().url()).pathname === "/api/conversations"
    ) {
      createKeys.push(route.request().headers()["idempotency-key"]);
      if (createKeys.length === 1) {
        await route.fulfill({ status: 409, json: {} });
        return true;
      }
    }
    return false;
  };
  await page.goto("/");
  await launchChat(page);
  await chat(page).getByLabel("Message", { exact: true }).fill("Draft after create conflict");
  const button = chat(page).getByRole("button", { name: "Send message", exact: true });
  await button.click();
  await expect(chat(page).getByRole("alert")).toBeVisible();
  await button.click();
  await expect(chat(page).getByRole("alert")).toHaveCount(0);
  await expect(chat(page).getByLabel("Message", { exact: true })).toBeEmpty();
  expect(createKeys).toHaveLength(2);
  expect(createKeys[1]).not.toBe(createKeys[0]);
});

test("a 401 clears private history without remounting or losing the composer", async ({ page }) => {
  const api = await setupChat(page);
  api.history = [question(1, "Private saved message")];
  await openChat(page);
  const input = chat(page).getByLabel("Message", { exact: true });
  await input.fill("Unsent text must survive a 401");
  api.intercept = async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({ status: 401, json: {} });
      return true;
    }
    return false;
  };
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await expect(input).toHaveValue("Unsent text must survive a 401");
  await expect(input).toBeDisabled();
  await expect(chat(page).getByText("Private saved message", { exact: true })).toHaveCount(0);
  await expect(savedConversations(page)).toHaveCount(0);
});

test("forbidden note writes also disable chat writes while preserving its draft", async ({
  page,
}) => {
  await setupChat(page);
  await openChat(page);
  const input = chat(page).getByLabel("Message", { exact: true });
  await input.fill("Keep when writes are forbidden");
  await page.route(`**/api/notes/${note.id}`, async (route) => {
    if (route.request().method() === "PUT") return route.fulfill({ status: 403, json: {} });
    return route.fallback();
  });
  // Closing chat restores focus on the next frame, which can interrupt the title edit.
  await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Ask anything", exact: true })).toBeFocused();
  const noteTitle = page.getByRole("textbox", { name: "Title", exact: true });
  await noteTitle.fill("Changed title");
  await noteTitle.press("ControlOrMeta+s");
  await expect(
    page.getByRole("alert").filter({ hasText: "This request was blocked." }),
  ).toBeVisible();
  // While writes are forbidden, New chat returns to the open conversation without starting one.
  await launchChat(page);
  await expect(input).toBeDisabled();
  await expect(input).toHaveValue("Keep when writes are forbidden");
  await expect(
    chat(page).getByRole("button", { name: "Send message", exact: true }),
  ).toBeDisabled();
});

test("an accepted send with failed catch-up preserves the contiguous history cursor and provides a history-only retry", async ({
  page,
}) => {
  const api = await setupChat(page);
  api.pageSize = 10;
  api.history = Array.from({ length: 250 }, (_, i) => question(i + 1));
  await openChat(page);
  await expect(
    chat(page)
      .getByRole("list", { name: "Conversation messages", exact: true })
      .getByRole("listitem"),
  ).toHaveCount(200);
  let failHistory = true;
  api.intercept = async (route) => {
    if (
      route.request().method() === "GET" &&
      route.request().url().includes("/messages") &&
      failHistory
    ) {
      await route.fulfill({ status: 503, json: {} });
      return true;
    }
    return false;
  };
  const input = chat(page).getByLabel("Message", { exact: true });
  await input.fill("Accepted message 251");
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await expect(chat(page).getByRole("alert")).toContainText("Your action was accepted");
  await expect(input).toBeEmpty();
  await expect(chat(page).getByText("Accepted message 251", { exact: true })).toBeVisible();
  failHistory = false;
  await chat(page).getByRole("button", { name: "Load more messages", exact: true }).click();
  await expect(chat(page).getByText("Question 201", { exact: true })).toBeVisible();
  await expect(chat(page).getByText("Question 210", { exact: true })).toBeVisible();
  // The automatic retry (or explicit retry) must never post the accepted input again.
  await expect(chat(page).getByText("Question 250", { exact: true })).toBeVisible({
    timeout: 10_000,
  });
  const texts = await chat(page).locator(".chat-message-text").allTextContents();
  expect(texts).toEqual([
    ...Array.from({ length: 250 }, (_, i) => `Question ${i + 1}`),
    "Accepted message 251",
  ]);
  expect(api.sendKeys).toHaveLength(1);
});

test("a post-send history error offers a retry that never re-sends the message", async ({
  page,
}) => {
  const api = await setupChat(page);
  await openChat(page);
  let failHistory = true;
  api.intercept = async (route) => {
    if (
      route.request().method() === "GET" &&
      route.request().url().includes("/messages") &&
      failHistory
    ) {
      await route.fulfill({ status: 503, json: {} });
      return true;
    }
    return false;
  };
  await chat(page).getByLabel("Message", { exact: true }).fill("Already accepted");
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await expect(chat(page).getByRole("alert")).toContainText("Your action was accepted");
  failHistory = false;
  await chat(page).getByRole("button", { name: "Retry loading messages", exact: true }).click();
  await expect(chat(page).getByRole("alert")).toHaveCount(0);
  await expect(
    chat(page)
      .getByRole("list", { name: "Conversation messages" })
      .getByText("Already accepted", { exact: true }),
  ).toHaveCount(1);
  expect(api.sendKeys).toHaveLength(1);
});

test("focus verification preserves older list pages and their next cursor", async ({ page }) => {
  const api = await setupChat(page);
  const older = {
    ...conversation,
    id: "ca100001-1234-4000-8000-000000000002",
    createdAt: "2026-10-28T09:00:00.000Z",
  };
  const oldest = {
    ...conversation,
    id: "ca100001-1234-4000-8000-000000000003",
    createdAt: "2026-10-28T08:00:00.000Z",
  };
  api.intercept = async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== "/api/conversations" || route.request().method() !== "GET") return false;
    const cursor = url.searchParams.get("cursor");
    await route.fulfill({
      json: {
        conversations: [cursor === "oldest" ? oldest : cursor === "older" ? older : conversation],
        nextCursor: cursor === "oldest" ? null : cursor === "older" ? "oldest" : "older",
      },
    });
    return true;
  };
  await page.goto("/");
  await launchChat(page);
  await showHistory(page);
  await savedConversations(page)
    .getByRole("button", { name: "Load older conversations", exact: true })
    .click();
  await expect(conversationRow(page, older)).toBeVisible();
  const listResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/conversations",
  );
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await listResponse;
  await expect(conversationRow(page, older)).toBeVisible();
  await savedConversations(page)
    .getByRole("button", { name: "Load older conversations", exact: true })
    .click();
  await expect(conversationRow(page, oldest)).toBeVisible();
});

test("keeping a draft from compact history returns focus to the selected conversation row", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await setupChat(page);
  await page.goto("/");
  await launchChat(page);
  const input = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await input.fill("Keep this unsent draft");
  const historyButton = chat(page).getByRole("button", { name: "Conversation history" });
  await historyButton.press("Enter");
  await expect(
    chat(page)
      .locator(".chat-history-column")
      .getByRole("button", { name: "Conversation history" }),
  ).toBeFocused();
  await expect(historyButton).toHaveAttribute("aria-expanded", "true");
  const row = conversationRow(page);
  const keep = page.getByRole("alertdialog").getByRole("button", { name: "Keep message" });
  for (const key of ["Escape", "Enter"]) {
    await row.press("Enter");
    await expect(keep).toBeFocused();
    await page.keyboard.press(key);
    await expect(row).toBeFocused();
  }
  await historyButton.press("Enter");
  await expect(
    chat(page).locator("header").getByRole("button", { name: "Conversation history" }),
  ).toBeFocused();
  await expect(historyButton).toHaveAttribute("aria-expanded", "false");
  await expect(input).toHaveValue("Keep this unsent draft");
});

for (const width of [1280, 375]) {
  test(`chat layout and dialog keyboard focus work at ${width}px with an open conversation`, async ({
    page,
  }, testInfo) => {
    const api = await setupChat(page);
    api.history = [question(1, "A saved message in the open conversation")];
    await page.setViewportSize({ width, height: 900 });
    await openChat(page);
    const input = chat(page).getByLabel("Message", { exact: true });
    await input.focus();
    await page.keyboard.type("Draft kept across layouts");
    // A saved conversation fills the content column; only touch layouts also cover the navigation.
    await expect(chat(page)).toHaveAttribute("data-chat-presentation", "fullscreen");
    await expect(page.locator(".workspace-content")).toBeHidden();
    if (width === 1280) {
      await expect(page.getByRole("navigation", { name: "Workspace" })).toBeVisible();
    } else {
      await expect(page.getByRole("navigation", { name: "Workspace" })).toBeHidden();
      const workspaceWidth = await page
        .locator(".workspace-shell")
        .evaluate((shell) => shell.clientWidth);
      expect((await chat(page).boundingBox())!.width).toBeCloseTo(workspaceWidth, 0);
    }
    await expect(input).toHaveValue("Draft kept across layouts");
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
    await expect(
      chat(page).locator(".chat-history-column[aria-live], .chat-thread-column[aria-live]"),
    ).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath(`chat-layout-${width}.png`),
      fullPage: true,
    });

    // Desktop starts a conversation from the navigation; chat's own button is for touch layouts.
    const newButton =
      width === 1280
        ? newChat(page)
        : chat(page).getByRole("button", { name: "New conversation", exact: true });
    await newButton.focus();
    await page.keyboard.press("Enter");
    const discard = page.getByRole("alertdialog", { name: "Discard unsent message?" });
    await expect(discard.getByRole("button", { name: "Keep message", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(discard).toBeHidden();
    await expect(input).toBeFocused();
    await showHistory(page);
    const trigger = savedConversations(page).getByRole("button", { name: `Delete ${label}` });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("alertdialog", { name: "Delete conversation?" });
    await expect(
      dialog.getByRole("button", { name: "Keep conversation", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    // Visibility precedes the dialog's initial-focus effect. Send Tab only once
    // the safe action owns focus, otherwise Enter can activate Keep instead.
    await expect(
      dialog.getByRole("button", { name: "Keep conversation", exact: true }),
    ).toBeFocused();
    const deleting = gate();
    let deleteStarted = false;
    api.intercept = async (route) => {
      if (route.request().method() === "DELETE") {
        deleteStarted = true;
        await deleting.promise;
      }
      return false;
    };
    await page.keyboard.press("Tab");
    await expect(
      dialog.getByRole("button", { name: "Delete permanently", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => deleteStarted).toBe(true);
    await expect(dialog).toBeHidden();
    await expect(chat(page).getByRole("heading", { level: 2 }).first()).toBeFocused();
    deleting.release();
    await expect(width === 1280 ? input : newButton).toBeFocused();
    await expect(input).toBeEmpty();
    await chat(page).getByRole("button", { name: "Close chat", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".workspace-content")).toBeVisible();
  });
}

async function setupResearchConsent(page: Page, stale = false) {
  const api = await setupChat(page);
  api.history = [question(1, "Find the public announcement")];
  api.activeTurn = running(1);
  const request = {
    id: "7a100001-1234-4000-8000-000000000001",
    proposedQuery: "Işık  &  Partners: “A+B” <2026>",
    queryHash: "bac05668a734b00b8cfb9c889565fc45a8fb1d2390736f5adbc9516c6d69337c",
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  };
  const decisions: Array<{ path: string; body: unknown }> = [];
  let status: "pending" | "approved" | "denied" = "pending";
  const path = `/api/conversations/${conversation.id}/research-requests`;
  api.intercept = async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (pathname === path && req.method() === "GET") {
      await route.fulfill({
        json: { requests: status === "denied" ? [] : [{ ...request, status }] },
      });
      return true;
    }
    if (!pathname.startsWith(path + "/") || req.method() !== "POST") return false;
    decisions.push({ path: pathname, body: req.postDataJSON() });
    if (stale) {
      status = "denied";
      await route.fulfill({ status: 409, json: { error: "stale" } });
    } else {
      status = pathname.endsWith("/approve") ? "approved" : "denied";
      await route.fulfill({ json: { status } });
    }
    return true;
  };
  return { api, request, decisions, decisionPath: `${path}/${request.id}` };
}

for (const [width, decision] of [
  [1280, "approve"],
  [375, "deny"],
  [375, "approve"],
] as const) {
  test(`research consent shows the exact query and sends an explicit ${decision} at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
    await page.emulateMedia({ colorScheme: "light" });
    const { request, decisions, decisionPath } = await setupResearchConsent(page);
    await openChat(page);
    const allow = chat(page).getByRole("button", { name: "Allow", exact: true });
    const deny = chat(page).getByRole("button", { name: "Deny", exact: true });
    const query = chat(page).getByText(request.proposedQuery, { exact: true });
    await expect(allow).toBeEnabled();
    await expect(deny).toBeEnabled();
    await expect(
      chat(page).getByText(
        "Atlas sends this text to OpenRouter. Its model may rephrase it before searching with Exa.",
        { exact: true },
      ),
    ).toBeVisible();
    expect(await query.textContent()).toBe(request.proposedQuery);
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
    expect(decisions).toEqual([]);
    if (width === 1280) {
      await expect(chat(page)).toHaveAttribute("data-chat-presentation", "fullscreen");
      await page.screenshot({ path: testInfo.outputPath("research-consent-panel.png") });
      const input = chat(page).getByRole("textbox", { name: "Message", exact: true });
      await input.fill("Keep this draft on resize");
      await page.setViewportSize({ width: 375, height: 667 });
      await expect(chat(page)).toHaveAttribute("data-chat-presentation", "fullscreen");
      await expect(input).toHaveValue("Keep this draft on resize");
      await expect(allow).toBeEnabled();
      await page.setViewportSize({ width, height: 900 });
    }
    await expect(chat(page)).toHaveAttribute("data-chat-presentation", "fullscreen");
    if (width === 375 && decision === "approve") {
      const input = chat(page).getByRole("textbox", { name: "Message", exact: true });
      await input.fill("Unsent follow-up");
      await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
      // The launcher sits in the closed menu drawer, so focus returns to the Ask bar.
      await expect(page.getByRole("textbox", { name: "Ask anything", exact: true })).toBeFocused();
      await reopenChatKeepingDraft(page);
      await expect(input).toHaveValue("Unsent follow-up");
      expect(decisions).toEqual([]);
    }
    await deny.scrollIntoViewIfNeeded();
    await expect(allow).toBeInViewport();
    await expect(deny).toBeInViewport();
    const surface = () =>
      chat(page).evaluate(
        (el) => el.ownerDocument.defaultView!.getComputedStyle(el).backgroundColor,
      );
    const lightSurface = await surface();
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(surface).not.toBe(lightSurface);
    await expect(query).toHaveText(request.proposedQuery);
    await page.screenshot({ path: testInfo.outputPath(`research-consent-${width}.png`) });
    if (decision === "approve") {
      await allow.focus();
      await page.keyboard.press("Enter");
      await expect
        .poll(() => decisions)
        .toEqual([{ path: decisionPath + "/approve", body: { queryHash: request.queryHash } }]);
      await expect(allow).toHaveCount(0);
      await expect(deny).toBeEnabled();
      await deny.focus();
      await page.keyboard.press("Enter");
    } else {
      await deny.click();
    }
    await expect(query).toHaveCount(0);
    await expect(deny).toHaveCount(0);
    expect(decisions.map((item) => item.path)).toEqual(
      decision === "approve"
        ? [decisionPath + "/approve", decisionPath + "/deny"]
        : [decisionPath + "/deny"],
    );
    expect(decisions.at(-1)?.body).toEqual({ queryHash: request.queryHash });
  });
}

test("a stale research consent decision removes the old query without replaying approval", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const { request, decisions, decisionPath } = await setupResearchConsent(page, true);
  await openChat(page);
  await chat(page).getByRole("button", { name: "Allow", exact: true }).click();
  await expect(
    chat(page).getByText("This request is no longer available.", { exact: true }),
  ).toBeVisible();
  await expect(chat(page).getByText(request.proposedQuery, { exact: true })).toHaveCount(0);
  expect(decisions).toEqual([
    { path: decisionPath + "/approve", body: { queryHash: request.queryHash } },
  ]);
});

test("a research consent query with a mismatched hash cannot be approved", async ({ page }) => {
  const { request, decisions } = await setupResearchConsent(page);
  request.proposedQuery += " (amended)";
  await openChat(page);
  await expect(
    chat(page).getByText("Could not check web search requests. Retrying...", { exact: true }),
  ).toBeVisible();
  await expect(chat(page).getByRole("region", { name: "Web search permission" })).toHaveCount(0);
  await expect(chat(page).getByRole("button", { name: "Allow", exact: true })).toHaveCount(0);
  expect(decisions).toEqual([]);
});

test("long mobile conversations follow new consent at the bottom and keep a reader's position", async ({
  page,
}) => {
  await page.setViewportSize({ width: 740, height: 320 });
  const { api } = await setupResearchConsent(page);
  api.history = Array.from({ length: 35 }, (_, i) =>
    question(i + 1, `Question ${i + 1}: ${"Trip notes. ".repeat(20)}`),
  );
  const original = api.intercept!;
  let showConsent = false;
  api.intercept = async (route) => {
    if (!showConsent && new URL(route.request().url()).pathname.endsWith("/research-requests")) {
      await route.fulfill({ json: { requests: [] } });
      return true;
    }
    return original(route);
  };
  await openChat(page);
  const transcript = chat(page).getByRole("region", { name: "Message history" });
  const distanceToEnd = () =>
    transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  const allow = chat(page).getByRole("button", { name: "Allow", exact: true });
  await expect(transcript.getByText(api.history.at(-1)!.text, { exact: true })).toBeInViewport();
  await expect.poll(distanceToEnd).toBeLessThanOrEqual(4);
  await chat(page)
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("A longer draft\n".repeat(14));
  showConsent = true;
  await expect(allow).toBeVisible();
  await expect
    .poll(() =>
      allow.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return el.contains(
          el.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
        );
      }),
    )
    .toBe(true);
  // The transcript scrolls without moving the composer or reading position through a view switch.
  const oldTop = await transcript.evaluate((el) => {
    el.scrollTop = Math.floor(el.scrollHeight / 2);
    return el.scrollTop;
  });
  await showHistory(page);
  await showHistory(page);
  await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
  await reopenChatKeepingDraft(page);
  await expect.poll(() => transcript.evaluate((el) => el.scrollTop)).toBe(oldTop);
  showConsent = false;
  await expect(allow).toHaveCount(0);
  showConsent = true;
  await expect(allow).toBeVisible();
  expect(await transcript.evaluate((el) => el.scrollTop)).toBe(oldTop);
});

test("composer aligns a single line with its actions and keeps multiline controls at the bottom", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 650 });
  const api = await setupChat(page);
  await openChat(page);
  const input = chat(page).getByRole("textbox", { name: "Message", exact: true });
  const submit = chat(page).getByRole("button", { name: "Send message", exact: true });
  const box = async (target: typeof submit) => {
    const bounds = await target.boundingBox();
    if (!bounds) throw new Error("The composer control must be visible.");
    return bounds;
  };
  const send = await box(submit);
  expect(Math.abs(send.width - send.height)).toBeLessThanOrEqual(1);
  api.activeTurn = running(1);
  await page.reload();
  await launchChat(page);
  await showHistory(page);
  await conversationRow(page).click();
  // A touch layout keeps one send button while an answer runs: a tap steers, a hold offers both.
  const steer = chat(page).getByRole("button", { name: "Steer answer", exact: true });
  await expect(chat(page).getByRole("button", { name: "Queue message", exact: true })).toHaveCount(
    0,
  );
  const initial = await box(input);
  const bounds = await box(steer);
  expect(bounds.height).toBeGreaterThanOrEqual(44);
  expect(
    Math.abs(initial.y + initial.height / 2 - bounds.y - bounds.height / 2),
  ).toBeLessThanOrEqual(1);
  await input.fill("A thought");
  expect((await box(input)).height).toBe(initial.height);
  await input.fill("A longer thought\n".repeat(5));
  const longer = await box(input);
  const action = await box(steer);
  expect(longer.height).toBeGreaterThan(initial.height);
  expect(Math.abs(longer.y + longer.height - action.y - action.height)).toBeLessThanOrEqual(1);
});

test("empty and running conversations show only their applicable content", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const api = await setupChat(page);
  await page.goto("/");
  await launchChat(page);
  const transcript = chat(page).getByRole("region", { name: "Message history" });
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  const stop = chat(page).getByRole("button", { name: "Stop answer", exact: true });
  await expect(transcript.getByText("Select a saved conversation", { exact: false })).toHaveCount(
    0,
  );
  await expect(composer).toBeEditable();
  await showHistory(page);
  await conversationRow(page).click();
  await expectConversationOpen(page);
  await expect(
    transcript.getByText("No messages in this conversation", { exact: false }),
  ).toHaveCount(0);
  await composer.fill("First question");
  await chat(page).getByRole("button", { name: "Send message", exact: true }).click();
  await expect(transcript.getByText("First question", { exact: true })).toBeVisible();

  api.history = [];
  api.activeTurn = { ...running(1), text: "" };
  await openChat(page);
  await expect(stop).toBeEnabled();
  await expect(transcript.getByText("Working…", { exact: true })).toBeVisible();
  await expect(
    transcript.getByText("No messages in this conversation", { exact: false }),
  ).toHaveCount(0);
  api.activeTurn = { ...api.activeTurn, text: "Friday morning is free.", checkpointVersion: 2 };
  await expect(transcript.getByText("Friday morning is free.", { exact: true })).toBeVisible();
  await expect(transcript.getByText("Working…", { exact: true })).toHaveCount(0);
  await stop.click();
  await expect(stop).toHaveCount(0);
});

const streamPath = `/api/conversations/${conversation.id}/stream`;
const sse = (...events: Array<[string, object]>) =>
  events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

test("streamed answer text shows while the turn runs and the stored answer replaces it once", async ({
  page,
}) => {
  const api = await setupChat(page);
  const turn = { ...running(2), text: "" };
  api.history = [question(1)];
  api.activeTurn = turn;
  api.intercept = async (route) => {
    if (new URL(route.request().url()).pathname !== streamPath) return false;
    await route.fulfill({
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      body: sse(
        ["preview", { turnId: turn.id, offset: 0, text: "Friday morning" }],
        ["preview", { turnId: turn.id, offset: 14, text: " is free." }],
      ),
    });
    return true;
  };
  await openChat(page);
  const transcript = chat(page).getByRole("region", { name: "Message history" });
  // The polled checkpoint is still empty, so this text can only come from the stream.
  await expect(transcript.getByText("Friday morning is free.", { exact: true })).toBeVisible();
  await expect(transcript.getByText("Working…", { exact: true })).toHaveCount(0);

  api.history.push(answer(2, "Friday morning is free."));
  api.activeTurn = null;
  const final = transcript.getByRole("list", { name: "Conversation messages" });
  await expect(final.getByText("Friday morning is free.", { exact: true })).toBeVisible({
    timeout: 10_000,
  });
  expect(await transcript.getByText("Friday morning is free.", { exact: true }).count()).toBe(1);
  await expect(chat(page).getByRole("button", { name: "Stop answer", exact: true })).toHaveCount(0);
});

test("a stream that ends during a stale read is followed by a fresh read", async ({ page }) => {
  const api = await setupChat(page);
  const turn = { ...running(2), text: "" };
  api.history = [question(1)];
  api.activeTurn = turn;
  const readPath = `/api/conversations/${conversation.id}`;
  let streaming = false;
  const endStream = gate();
  const staleReadHeld = gate();
  const releaseStaleRead = gate();
  let reads = 0;
  api.intercept = async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === streamPath) {
      streaming = true;
      await endStream.promise;
      await route.fulfill({
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        body: sse(["end", { reason: "finished" }]),
      });
      return true;
    }
    if (path !== readPath || route.request().method() !== "GET") return false;
    // Reads before the stream opens belong to opening the conversation.
    if (!streaming) return false;
    reads += 1;
    if (reads === 1) {
      // This read is answered with the state from before the answer settled.
      staleReadHeld.release();
      await releaseStaleRead.promise;
      return false;
    }
    if (reads === 2) {
      api.history.push(answer(2, "Settled answer"));
      api.activeTurn = null;
    }
    return false;
  };
  await openChat(page);
  await staleReadHeld.promise;
  endStream.release();
  // Let the client see the stream end while its read is still in flight.
  await page.waitForTimeout(200);
  releaseStaleRead.release();
  // Well inside the 1.5 s polling interval: only the follow-up read can deliver this.
  await expect(chat(page).getByText("Settled answer", { exact: true })).toBeVisible({
    timeout: 900,
  });
});

test("polling delivers the answer when the stream route fails", async ({ page }) => {
  const api = await setupChat(page);
  api.history = [question(1)];
  api.activeTurn = running(2);
  const attempted = gate();
  api.intercept = async (route) => {
    if (new URL(route.request().url()).pathname !== streamPath) return false;
    attempted.release();
    await route.abort("failed");
    return true;
  };
  await openChat(page);
  await attempted.promise;
  await expect(chat(page).getByText("Working on turn 2", { exact: true })).toBeVisible();

  api.history.push(answer(2, "Final answer without a stream"));
  api.activeTurn = null;
  await expect(chat(page).getByText("Final answer without a stream", { exact: true })).toBeVisible({
    timeout: 10_000,
  });
  await expect(chat(page).getByRole("button", { name: "Stop answer", exact: true })).toHaveCount(0);
});

test("queue and steer send distinct policies and stop pauses accepted messages until resume", async ({
  page,
}) => {
  const api = await setupChat(page);
  api.history = [question(1, "Original question")];
  api.activeTurn = running(2);
  await openChat(page);
  const input = chat(page).getByRole("textbox", { name: "Message", exact: true });
  const transcript = chat(page).getByRole("list", { name: "Conversation messages" });

  await input.fill("Queued follow-up");
  await chat(page).getByRole("button", { name: "Queue message", exact: true }).click();
  await expect(transcript.getByText("Queued follow-up", { exact: true })).toBeVisible();
  await expect(transcript.getByText("Queued", { exact: true })).toBeVisible();

  await input.fill("Redirect this answer");
  await chat(page).getByRole("button", { name: "Steer answer", exact: true }).click();
  await expect(transcript.getByText("Redirect this answer", { exact: true })).toBeVisible();
  await expect(transcript.getByText("Steer", { exact: true })).toBeVisible();
  expect(api.sendPolicies).toEqual(["queue", "steer"]);

  await chat(page).getByRole("button", { name: "Stop answer", exact: true }).click();
  await expect(chat(page).getByRole("button", { name: "Resume queue", exact: true })).toBeVisible();
  await expect(chat(page).getByText("Queued follow-up", { exact: true })).toBeVisible();
  expect(api.stopCalls).toBe(1);

  await chat(page).getByRole("button", { name: "Resume queue", exact: true }).click();
  await expect(chat(page).getByRole("button", { name: "Resume queue", exact: true })).toHaveCount(
    0,
  );
  expect(api.resumeCalls).toBe(1);
});

test("system dark theme declares a dark color scheme for native controls", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await setupChat(page);
  await page.goto("/");
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect
    .poll(() => page.evaluate("getComputedStyle(document.documentElement).colorScheme"))
    .toBe("dark");
});

test("a stale citation keeps its used revision and warns that the source changed", async ({
  page,
}) => {
  const api = await setupChat(page);
  const changedNote: Note = {
    ...note,
    title: "Changed runbook",
    content: {
      format: "blocknote" as const,
      schemaVersion: 1 as const,
      blocks: [
        {
          id: "changed-block",
          type: "paragraph",
          props: {
            backgroundColor: "default",
            textColor: "default",
            textAlignment: "left",
          },
          content: [{ type: "text", text: "Current revision sentence.", styles: {} }],
          children: [],
        },
      ],
    },
  };
  await serveNotes(page, [[changedNote, '"v2"']]);
  api.history = [
    question(1),
    {
      ...answer(2, "The earlier revision said this."),
      citations: [
        {
          source: {
            kind: "block",
            noteId: changedNote.id,
            version: '"changed-note:1"',
            blockId: "changed-block",
            headingPath: ["Changed section"],
          },
          excerpt: "Earlier revision sentence.",
          stale: true,
          deleted: false,
        },
      ],
    },
  ];
  await openChat(page);
  const transcript = chat(page).getByRole("list", { name: "Conversation messages" });
  await expect(transcript.getByText("The earlier revision said this.")).toBeVisible();
  await expect(transcript.getByText("Source note changed", { exact: true })).toBeVisible();
  await expect(transcript.getByText(/Revision 1/)).toBeVisible();
  await expect(transcript.getByText("Earlier revision sentence.", { exact: true })).toBeVisible();
});

test("a changed citation offers one explicit regeneration and retains the original answer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const api = await setupChat(page);
  const original = answer(
    2,
    [
      "Original answer",
      "",
      "| Stage | Cost |",
      "| --- | --- |",
      "| Pilot | 5 |",
      "",
      "```sql",
      "select 5;",
      "```",
      "![Cover](https://media.example.test/cover.png)",
    ].join("\n"),
  );
  const source = {
    kind: "block" as const,
    noteId: note.id,
    version: '"1"',
    blockId: "pilot",
    headingPath: [],
  };
  const stale = { source, deleted: false, stale: true, excerpt: "Pilot costs 5" };
  api.history = [
    question(1),
    { ...original, citations: [stale, { ...stale, source: { ...source, blockId: "cost" } }] },
    { ...answer(3, "Deleted source"), citations: [{ ...stale, deleted: true, excerpt: null }] },
    answer(4, "No changed source"),
  ];
  const endpoint = `/api/conversations/${conversation.id}/turns/${original.turnId}/regenerate`;
  const keys: string[] = [];
  api.intercept = async (route) => {
    if (new URL(route.request().url()).pathname !== endpoint) return false;
    expect(route.request().method()).toBe("POST");
    expect(route.request().postData()).toBeNull();
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length === 1) {
      api.history.push(answer(5, "Using the current note"));
      await route.abort("failed");
    } else {
      await route.fulfill({
        status: 202,
        json: { conversation, activeTurn: null, recovery: null },
      });
    }
    return true;
  };
  const remoteImages: string[] = [];
  await page.route("https://media.example.test/**", async (route) => {
    remoteImages.push(route.request().url());
    await route.abort();
  });
  await openChat(page);
  const input = chat(page).getByLabel("Message", { exact: true });
  await input.fill("Unsent draft");
  const prompt = chat(page).getByRole("button", { name: "Regenerate using current note?" });
  await expect(prompt).toHaveCount(1);
  await expect(chat(page).getByRole("cell", { name: "Pilot" })).toBeVisible();
  await expect(chat(page).locator("pre code")).toHaveText("select 5;\n");
  expect(remoteImages).toEqual([]);
  expect(keys).toEqual([]);
  await prompt.press("Enter");
  await expect(chat(page).getByRole("alert")).toContainText("Could not regenerate");
  await prompt.press("Enter");
  await expect(chat(page).getByText("Using the current note", { exact: true })).toHaveCount(1);
  await expect(chat(page).getByText("Original answer", { exact: true })).toBeVisible();
  await expect(input).toHaveValue("Unsent draft");
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^[a-f\d-]{36}$/i);
  expect(keys[1]).toBe(keys[0]);
  expect(api.sendKeys).toEqual([]);
});

test("Enter sends the message and Shift+Enter adds a line", async ({ page }) => {
  const api = await setupChat(page);
  await openChat(page);
  const input = chat(page).getByLabel("Message", { exact: true });
  await input.fill("First line");
  await input.press("Shift+Enter");
  await input.pressSequentially("second line");
  await expect(input).toHaveValue("First line\nsecond line");
  expect(api.sendKeys).toHaveLength(0);

  await input.press("Enter");
  await expect(input).toHaveValue("");
  expect(api.sendKeys).toHaveLength(1);
  expect(api.history.at(-1)?.text).toBe("First line\nsecond line");
});
