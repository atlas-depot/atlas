import { expect, test, type Locator, type Page } from "@playwright/test";
import type { ConversationMessage } from "../shared/conversations.ts";
import {
  noteEditReviewSchema,
  type NoteEditOperation,
  type NoteEditReview,
} from "../shared/note-edits.ts";
import { updateNoteSchema, type Note } from "../shared/notes.ts";
import { serveEmptyOrganizeWork } from "./notes-editor.ts";

// Chat-proposed note edits reviewed as an in-place diff. Notes and conversations are served by
// route handlers: the proposal reaches the note the way a real answer does, through the
// conversation history after the user asks.

const noteId = "fa100001-1234-4000-8000-0000000000b1";
const otherNoteId = "fa100001-1234-4000-8000-0000000000b2";
const conversationId = "ca100001-1234-4000-8000-0000000000b1";
const created = "2026-10-28T09:00:00.000Z";
const props = { backgroundColor: "default", textColor: "default", textAlignment: "left" } as const;
const wordyText =
  "We really need to basically make sure that the release notes are actually reviewed by the support team in order to avoid surprises on launch day.";
const tightened =
  "We need to make sure that the release notes are reviewed by the support team to avoid surprises on launch day.";
const paragraph = (id: string, text: string) => ({
  id,
  type: "paragraph" as const,
  props,
  content: [{ type: "text" as const, text, styles: {} }],
  children: [],
});
const originalBlocks = [
  {
    id: "heading",
    type: "heading" as const,
    props: { ...props, level: 2 as const, isToggleable: false },
    content: [{ type: "text" as const, text: "Launch checklist", styles: {} }],
    children: [],
  },
  paragraph("wordy", wordyText),
  paragraph("owner", "Marketing owns the final copy."),
  paragraph("history", "Old note: the launch date moved twice before."),
];
// A heading, a list item with a nested item, and a paragraph, for changes of block type.
const typeBlocks = [
  originalBlocks[0],
  {
    id: "item",
    type: "bulletListItem" as const,
    props,
    content: [{ type: "text" as const, text: "Ship the beta", styles: {} }],
    children: [
      {
        id: "item-child",
        type: "bulletListItem" as const,
        props,
        content: [{ type: "text" as const, text: "Invite testers", styles: {} }],
        children: [],
      },
    ],
  },
  paragraph("wordy", wordyText),
];
const words = wordyText.split(" ");
const half = Math.ceil(words.length / 2);

/** What the assistant proposes, by the kind of request a test makes. */
const proposals = {
  fresh: [
    { op: "replace", blockId: "wordy", markdown: tightened },
    {
      op: "insertAfter",
      blockId: "wordy",
      markdown: "- Owner: to confirm\n- Due date: to confirm",
    },
    { op: "delete", blockId: "history" },
  ],
  types: [
    { op: "replace", blockId: "heading", markdown: "## Launch checklist, revised" },
    { op: "replace", blockId: "item", markdown: "- Ship the beta, revised" },
    {
      op: "replace",
      blockId: "wordy",
      markdown: `- ${words.slice(0, half).join(" ")}\n- ${words.slice(half).join(" ")}`,
    },
  ],
  // A list item rewritten together with its nested item.
  nested: [
    {
      op: "replace",
      blockId: "item",
      markdown: "- Ship the beta\n  - Invite the first ten testers",
    },
  ],
  // Text inserted after a block that the same proposal removes.
  anchor: [
    { op: "delete", blockId: "history" },
    { op: "insertAfter", blockId: "history", markdown: "New closing note." },
  ],
  cell: [
    {
      op: "replace",
      blockId: "tasks",
      markdown: "Task | Status\nCheck sources | Done\nReview results | Open",
    },
  ],
  brokenCell: [
    {
      op: "replace",
      blockId: "tasks",
      markdown: "Task | Status\nCheck sources | Done | extra\nReview results | Open",
    },
  ],
  table: [{ op: "append", markdown: "| Task | Owner |\n| --- | --- |\n| Copy | Marketing |" }],
  selection: [{ op: "replace", blockId: "owner", markdown: "Marketing signs off the final copy." }],
} satisfies Record<string, NoteEditOperation[]>;
/** "repeat" answers every message with a new wording of the change to "owner". */
type Kind = keyof typeof proposals | "stale" | "other-note" | "repeat";

type SavedBlock = {
  id: string;
  type: string;
  props?: Record<string, unknown>;
  content?: { text?: string }[] | { type: string };
  children?: SavedBlock[];
};
const textOf = (block: SavedBlock) =>
  Array.isArray(block.content) ? block.content.map((item) => item.text).join("") : "";
const outline = (blocks: SavedBlock[]) => blocks.map((block) => [block.type, textOf(block)]);

type NoteBlocks = Extract<Note["content"], { format: "blocknote" }>["blocks"];
type Workspace = {
  /** Block documents of every note save, oldest first. */
  saves: SavedBlock[][];
  /** The If-Match header of each of those saves. */
  ifMatch: string[];
  /** Review outcomes reported for the proposal, oldest first. */
  reviews: NoteEditReview[];
  /** Bodies of the messages sent to the conversation. */
  sends: { text: string; focusNoteId?: string; selection?: { blockIds: string[] } }[];
  /** The Idempotency-Key header of each of those sends. */
  sendKeys: string[];
  etag: () => string;
};

async function serveWorkspace(
  page: Page,
  kind: Kind,
  blocks: NoteBlocks = originalBlocks,
  { failFirstSend = false } = {},
) {
  let note: Note = {
    id: noteId,
    title: "Launch",
    content: { format: "blocknote", schemaVersion: 1, blocks },
    createdAt: created,
    updatedAt: created,
  };
  let revision = 1;
  const etag = () => `"${noteId}:${revision}"`;
  const workspace: Workspace = {
    saves: [],
    ifMatch: [],
    reviews: [],
    sends: [],
    sendKeys: [],
    etag,
  };
  await serveEmptyOrganizeWork(page);
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: {
        user: { id: "user_alice", email: "alice@example.test", firstName: "Alice", lastName: null },
      },
    }),
  );
  await page.route("**/api/notes", (route) => {
    const { id, title, createdAt, updatedAt } = note;
    return route.fulfill({
      json: {
        notes: [
          { id, title, createdAt, updatedAt },
          { id: otherNoteId, title: "Other", createdAt, updatedAt },
        ],
      },
    });
  });
  await page.route(`**/api/notes/${noteId}`, (route) => {
    if (route.request().method() === "PUT") {
      const input = updateNoteSchema.parse(route.request().postDataJSON());
      if (typeof input.content === "string") throw new Error("Expected a block document.");
      workspace.saves.push(input.content.blocks as SavedBlock[]);
      workspace.ifMatch.push(route.request().headers()["if-match"]!);
      note = { ...note, ...input };
      revision += 1;
    }
    return route.fulfill({ json: note, headers: { ETag: etag() } });
  });

  const conversation = {
    id: conversationId,
    title: null,
    queuePaused: false,
    createdAt: created,
    updatedAt: created,
  };
  let exists = false;
  const history: ConversationMessage[] = [];
  const read = () => ({ conversation, activeTurn: null, recovery: null });
  await page.route(
    (url) => url.pathname.startsWith("/api/conversations"),
    (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const method = request.method();
      if (path === "/api/conversations") {
        if (method === "POST") {
          exists = true;
          return route.fulfill({ status: 201, json: conversation });
        }
        return route.fulfill({
          json: { conversations: exists ? [conversation] : [], nextCursor: null },
        });
      }
      if (path === `/api/conversations/${conversationId}`) return route.fulfill({ json: read() });
      if (path === `/api/conversations/${conversationId}/messages`) {
        if (method !== "POST")
          return route.fulfill({ json: { messages: history, nextCursor: null } });
        const payload = request.postDataJSON() as Workspace["sends"][number];
        workspace.sends.push(payload);
        workspace.sendKeys.push(request.headers()["idempotency-key"]!);
        if (failFirstSend && workspace.sends.length === 1)
          return route.fulfill({ status: 503, json: { error: "unavailable" } });
        // The first exchange keeps the fixed IDs the tests use; later ones count up.
        const sequence = history.length + 1;
        const id = (prefix: string, at: number) =>
          at <= 2 ? `${prefix}-0000000000b${at}` : `${prefix}-${at.toString(16).padStart(12, "0")}`;
        const question: ConversationMessage = {
          id: id("ca200001-1234-4000-8000", sequence),
          sequence,
          role: "user",
          text: payload.text,
          deliveryPolicy: "queue",
          createdAt: created,
        };
        // One proposal per test unless it repeats: a later message is an ordinary question.
        if (history.length === 0 || kind === "repeat")
          history.push(question, {
            id: id("ca200001-1234-4000-8000", sequence + 1),
            sequence: sequence + 1,
            role: "assistant",
            text: "I suggest a few changes.",
            turnId: id("ca300001-1234-4000-8000", sequence),
            status: "completed",
            reason: null,
            inputIds: [question.id],
            citations: [],
            createdAt: created,
            noteEdit: {
              noteId: kind === "other-note" ? otherNoteId : noteId,
              // A stale proposal was written against the revision before the one that is open.
              baseVersion: kind === "stale" ? `"${noteId}:${revision - 1}"` : etag(),
              operations:
                kind === "stale" || kind === "other-note"
                  ? proposals.fresh
                  : kind === "repeat"
                    ? [
                        {
                          op: "replace",
                          blockId: "owner",
                          markdown: `Marketing signs off the final copy, round ${history.length / 2 + 1}.`,
                        },
                      ]
                    : proposals[kind],
              state: "pending",
              accepted: 0,
              rejected: 0,
            },
          });
        return route.fulfill({ status: 202, json: { ...read(), message: question } });
      }
      const reviewed = new RegExp(
        `^/api/conversations/${conversationId}/messages/([0-9a-f-]+)/note-edit$`,
      ).exec(path);
      if (reviewed) {
        const review = noteEditReviewSchema.parse(request.postDataJSON());
        workspace.reviews.push(review);
        const answer = history.find((message) => message.id === reviewed[1]);
        if (answer?.role !== "assistant" || !answer.noteEdit) throw new Error("No proposal.");
        const { status, accepted, rejected } = review;
        answer.noteEdit = { ...answer.noteEdit, state: status, accepted, rejected };
        return route.fulfill({ json: answer });
      }
      if (path.endsWith("/research-requests")) return route.fulfill({ json: { requests: [] } });
      // A server without live answers: the client keeps polling.
      if (path.endsWith("/stream")) return route.fulfill({ status: 404, json: {} });
      throw new Error(`Unexpected conversation request: ${method} ${path}`);
    },
  );
  return workspace;
}

const review = (page: Page) => page.getByRole("region", { name: "Review suggested changes" });
const chat = (page: Page) => page.getByRole("region", { name: "Chat workspace" });
const chatStatus = (page: Page) => chat(page).locator(".chat-note-edit");
const position = (page: Page) => review(page).locator(".atlas-review-position");
const detail = (page: Page) => review(page).locator(".atlas-review-detail");
const action = (page: Page, name: string) =>
  review(page).getByRole("button", { name, exact: true });
const current = (page: Page) => page.locator(".bn-editor .atlas-pending-current");
const struck = (page: Page) => page.locator(".bn-editor .atlas-pending-original");
const suggested = (page: Page) => page.locator(".bn-editor .atlas-pending-proposal");
const block = (page: Page, id: string) =>
  page.locator(`.bn-editor [data-node-type="blockContainer"][data-id="${id}"]`);
const blockOuter = (page: Page, id: string) =>
  page.locator(`.bn-editor [data-node-type="blockOuter"][data-id="${id}"]`);
const announcement = (page: Page) => page.locator('[data-test="pending-edits-announcement"]');
const apple = process.platform === "darwin";
// macOS Chrome ignores End in contenteditable; Cmd+Right moves to the line end there.
const endKey = apple ? "Meta+ArrowRight" : "End";
const reviewKey = (key: string) => `${apple ? "Meta+Alt" : "Control+Shift"}+${key}`;
const keys = {
  previous: reviewKey("Comma"),
  next: reviewKey("Period"),
  accept: reviewKey("Enter"),
  reject: reviewKey("Backspace"),
};

async function openNote(
  page: Page,
  kind: Kind,
  blocks?: NoteBlocks,
  options?: Parameters<typeof serveWorkspace>[3],
) {
  const workspace = await serveWorkspace(page, kind, blocks, options);
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Note content", exact: true })).toContainText(
    "Launch checklist",
  );
  return workspace;
}

/** Ask Atlas for a change from the note's Ask bar, or from chat once a review hides the bar. */
async function ask(page: Page, text = "Tighten this note") {
  const bar = page.getByRole("textbox", { name: "Ask anything", exact: true });
  if (await bar.isVisible()) {
    await bar.fill(text);
    await bar.press("Enter");
  } else {
    const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
    await composer.fill(text);
    await composer.press("Enter");
  }
  await expect(chatStatus(page)).toBeVisible();
}

/** Leave the dock and give the note the whole column. */
async function closeChatDock(page: Page) {
  await expect(chat(page)).toHaveAttribute("data-chat-presentation", "dock");
  await chat(page).getByRole("button", { name: "Close chat", exact: true }).click();
  await expect(chat(page)).toBeHidden();
  await expect(review(page)).toBeVisible();
}

/** The note with the proposal under review, as after asking for it in chat. */
async function openWithProposal(page: Page, kind: Kind = "fresh", blocks?: NoteBlocks) {
  const workspace = await openNote(page, kind, blocks);
  await ask(page);
  // A touch layout shows chat over the note: the answer's own action leads back to the review.
  if ((page.viewportSize()?.width ?? 1280) < 1024)
    await chatStatus(page).getByRole("button", { name: "Review in note", exact: true }).click();
  await expect(review(page)).toBeVisible();
  return workspace;
}

/** Longer than the 650 ms autosave debounce plus a request round trip. */
const settle = (page: Page) => page.waitForTimeout(1_500);

test("the note shows only the diff, and nothing pending reaches a save", async ({ page }) => {
  const { saves } = await openWithProposal(page);
  await expect(struck(page)).toHaveCount(2);
  await expect(struck(page).nth(0)).toHaveAttribute("data-id", "wordy");
  await expect(struck(page).nth(1)).toHaveAttribute("data-id", "history");
  await expect(struck(page).nth(0).locator(".bn-inline-content")).toHaveCSS(
    "text-decoration-line",
    "line-through",
  );
  await expect(blockOuter(page, "wordy")).toHaveAccessibleDescription(
    "Struck through: Atlas suggests replacing this block with the text below. Not saved yet.",
  );
  await expect(suggested(page)).toHaveCount(2);
  await expect(suggested(page).nth(0)).toHaveText(tightened);
  await expect(suggested(page).nth(1)).toContainText("Owner: to confirm");
  // No buttons or caption lines inside the note: review happens in the bar.
  await expect(page.locator(".bn-editor").getByRole("button")).toHaveCount(0);
  await expect(page.locator(".bn-editor")).not.toContainText("Suggested by Atlas");
  await expect(position(page)).toHaveText("Change 1 of 3");
  await settle(page);
  expect(saves).toHaveLength(0);

  await closeChatDock(page);
  await block(page, "owner").locator("p").click();
  await page.keyboard.press(endKey);
  await page.keyboard.type(" Approved.");
  await expect(page.getByRole("status")).toHaveText("Saved");
  await settle(page);
  expect(saves).toHaveLength(1);
  expect(outline(saves[0])).toEqual([
    ["heading", "Launch checklist"],
    ["paragraph", wordyText],
    ["paragraph", "Marketing owns the final copy. Approved."],
    ["paragraph", "Old note: the launch date moved twice before."],
  ]);
  await expect(suggested(page)).toHaveCount(2);
  await expect(position(page)).toHaveText("Change 1 of 3");
});

test("stepping walks the changes in document order; Accept and Reject act on the current change and move on", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page);
  const at = async (label: string, changeId: string) => {
    await expect(position(page)).toHaveText(label);
    await expect(current(page).first()).toHaveAttribute("data-pending-change", changeId);
  };
  await at("Change 1 of 3", "replace:wordy");
  await expect(detail(page)).toHaveText("Replace · suggested by Atlas, not saved yet");
  await action(page, "Next change").click();
  await at("Change 2 of 3", "insertAfter:wordy");
  await action(page, "Next change").click();
  await at("Change 3 of 3", "delete:history");
  await action(page, "Next change").click();
  await at("Change 1 of 3", "replace:wordy");
  await action(page, "Previous change").click();
  await at("Change 3 of 3", "delete:history");
  await action(page, "Previous change").click();
  await at("Change 2 of 3", "insertAfter:wordy");
  await settle(page);
  expect(saves).toHaveLength(0);

  // Accept applies the current change only and moves on to the next one, not back to the first.
  await action(page, "Accept change").click();
  await expect(page.getByRole("status")).toHaveText("Saved");
  await expect.poll(() => saves.length).toBe(1);
  expect(outline(saves[0])).toEqual([
    ["heading", "Launch checklist"],
    ["paragraph", wordyText],
    ["bulletListItem", "Owner: to confirm"],
    ["bulletListItem", "Due date: to confirm"],
    ["paragraph", "Marketing owns the final copy."],
    ["paragraph", "Old note: the launch date moved twice before."],
  ]);
  await at("Change 2 of 2", "delete:history");

  // Reject drops it without a save and wraps to the remaining change.
  await action(page, "Reject change").click();
  await at("Change 1 of 1", "replace:wordy");
  await expect(block(page, "history")).toContainText(
    "Old note: the launch date moved twice before.",
  );

  await action(page, "Accept change").click();
  await expect(review(page)).toHaveCount(0);
  await expect.poll(() => saves.length).toBe(2);
  expect(outline(saves[1]).slice(0, 2)).toEqual([
    ["heading", "Launch checklist"],
    ["paragraph", tightened],
  ]);
  // Accepting is authoring: no AI marker, and the original block id survives for citations.
  await expect(page.getByText("Written by Atlas")).toHaveCount(0);
  await expect(blockOuter(page, "wordy")).toHaveClass("bn-block-outer");
  expect(saves[1][1].id).toBe("wordy");

  // Each Accept is one undo step.
  await block(page, "owner").locator("p").click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => saves.length).toBe(3);
  expect(outline(saves[2])).toEqual(outline(saves[0]));
  expect(saves[2][1].id).toBe("wordy");
});

test("keyboard: shortcuts step, accept and reject, and the bar is ordinary focusable buttons", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page);
  await expect(action(page, "Accept change")).toHaveAttribute(
    "aria-keyshortcuts",
    apple ? "Meta+Alt+Enter" : "Control+Shift+Enter",
  );
  await expect(review(page)).toContainText(apple ? "⌘⌥↵" : "Ctrl+Shift+Enter");
  await expect(review(page)).toContainText(apple ? "⌘⌥⌫" : "Ctrl+Shift+Backspace");

  // From the bar: its buttons take focus and answer the same shortcuts as the note.
  const reject = action(page, "Reject change");
  await reject.focus();
  await expect(reject).toBeFocused();
  await page.keyboard.press(keys.next);
  await expect(position(page)).toHaveText("Change 2 of 3");
  await expect(announcement(page)).toHaveText("Change 2 of 3, insert.");

  // From the note, with the caret in an unrelated block.
  await closeChatDock(page);
  await block(page, "owner").locator("p").click();
  await page.keyboard.press(keys.previous);
  await expect(position(page)).toHaveText("Change 1 of 3");
  await page.keyboard.press(keys.next);
  await expect(position(page)).toHaveText("Change 2 of 3");
  await page.keyboard.press(keys.previous);
  await expect(position(page)).toHaveText("Change 1 of 3");
  await page.keyboard.press(keys.accept);
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0][1].id).toBe("wordy");
  expect(outline(saves[0])[1]).toEqual(["paragraph", tightened]);
  await expect(announcement(page)).toHaveText("Accepted. Change 1 of 2, insert.");
  await page.keyboard.press(keys.reject);
  await expect(announcement(page)).toHaveText("Rejected. Change 1 of 1, remove.");
  await expect(position(page)).toHaveText("Change 1 of 1");
  await expect(block(page, "owner")).toHaveText("Marketing owns the final copy.");

  // Rejecting the last change from the bar hands focus back to the note.
  await reject.focus();
  await page.keyboard.press("Enter");
  await expect(review(page)).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Note content", exact: true })).toBeFocused();
  await expect(announcement(page)).toHaveText("Rejected. No changes left.");
  await settle(page);
  expect(saves).toHaveLength(1);
});

test("the shortcuts also work from the chat composer, which keeps Enter and Shift+Enter", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page);
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/api/conversations"))
      posts.push(request.url());
  });
  // The dock shows chat's own composer only while it holds an unsent draft: write one in the
  // full chat, then go back to the review beside the note with it.
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await chat(page).getByRole("button", { name: "Open full chat", exact: true }).click();
  await composer.fill("Draft question");
  await chatStatus(page).getByRole("button", { name: "Review in note", exact: true }).click();
  await expect(chat(page)).toHaveAttribute("data-chat-presentation", "dock");
  await expect(review(page)).toBeVisible();
  await expect(composer).toBeVisible();
  await composer.press(keys.next);
  await expect(position(page)).toHaveText("Change 2 of 3");
  await composer.press(keys.reject);
  await expect(announcement(page)).toHaveText("Rejected. Change 2 of 2, remove.");
  await composer.press(keys.accept);
  await expect.poll(() => saves.length).toBe(1);
  expect(outline(saves[0])).toEqual(outline(originalBlocks).slice(0, 3));
  await expect(announcement(page)).toHaveText("Accepted. Change 1 of 1, replace.");
  // The composer keeps focus and its draft, and nothing was sent.
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("Draft question");
  expect(posts).toHaveLength(0);

  await composer.press("Shift+Enter");
  await expect(composer).toHaveValue("Draft question\n");
  await composer.press("Enter");
  await expect.poll(() => posts.length).toBeGreaterThan(0);
  await expect(position(page)).toHaveText("Change 1 of 1");
});

test("undo brings an accepted or rejected change back as a pending suggestion, one step per action", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page);
  await action(page, "Accept change").click();
  await expect(position(page)).toHaveText("Change 1 of 2");
  await expect.poll(() => saves.length).toBe(1);
  await action(page, "Reject change").click();
  await expect(position(page)).toHaveText("Change 1 of 1");

  // The first undo takes back only the Reject: the suggestion returns, the Accept stands.
  await closeChatDock(page);
  await block(page, "owner").locator("p").click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(announcement(page)).toHaveText("Suggestion restored. Change 1 of 2, insert.");
  await expect(current(page).first()).toHaveAttribute("data-pending-change", "insertAfter:wordy");
  await expect(block(page, "wordy")).toHaveText(tightened);
  await expect(suggested(page)).toHaveCount(1);

  // The second takes back the Accept: the original text and its suggestion are both back.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(announcement(page)).toHaveText("Suggestion restored. Change 1 of 3, replace.");
  await expect(struck(page)).toHaveCount(2);
  await expect(struck(page).nth(0)).toHaveAttribute("data-id", "wordy");
  await expect(suggested(page).nth(0)).toHaveText(tightened);
  await expect(position(page)).toHaveText("Change 1 of 3");
  await expect.poll(() => saves.length).toBe(2);
  expect(outline(saves[1])).toEqual(outline(originalBlocks));

  // Redo applies the Accept again, with the review where it was after it.
  await page.keyboard.press(apple ? "Meta+Shift+z" : "Control+Shift+z");
  await expect(announcement(page)).toHaveText("Redone. Change 1 of 2, insert.");
  await expect.poll(() => saves.length).toBe(3);
  expect(outline(saves[2])[1]).toEqual(["paragraph", tightened]);

  // Typing straight after an Accept is a separate undo step.
  await action(page, "Accept change").click();
  await expect(position(page)).toHaveText("Change 1 of 1");
  await page.getByText("Due date: to confirm").click();
  await page.keyboard.press(endKey);
  await page.keyboard.type(" soon");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".bn-editor")).toContainText("Due date: to confirm");
  await expect(page.locator(".bn-editor")).not.toContainText("to confirm soon");
  await expect(position(page)).toHaveText("Change 1 of 1");
});

test("Accept keeps the block id across types: heading, list item, and a paragraph replaced by a list", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page, "types", typeBlocks);
  await expect(position(page)).toHaveText("Change 1 of 3");
  // The preview is what Accept saves, kept nested blocks included.
  await expect(suggested(page).nth(1)).toContainText("Invite testers");
  await action(page, "More review actions").click();
  await page.getByRole("menuitem", { name: "Accept all (3)" }).click();
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0].map(({ id, type }) => ({ id, type }))).toEqual([
    { id: "heading", type: "heading" },
    { id: "item", type: "bulletListItem" },
    { id: "wordy", type: "bulletListItem" },
    { id: expect.not.stringMatching(/^(heading|item|wordy)$/), type: "bulletListItem" },
  ]);
  expect(saves[0][0].props?.level).toBe(2);
  expect(outline(saves[0]).map(([, text]) => text)).toEqual([
    "Launch checklist, revised",
    "Ship the beta, revised",
    words.slice(0, half).join(" "),
    words.slice(half).join(" "),
  ]);
  // Nested blocks belong to the note, not the suggestion: they stay under the replacement.
  expect(saves[0][1].children?.map(({ id }) => id)).toEqual(["item-child"]);
});

test("a replacement that rewrites the nested blocks saves them once", async ({ page }) => {
  const { saves } = await openWithProposal(page, "nested", typeBlocks);
  await expect(suggested(page)).toContainText("Invite the first ten testers");
  await expect(suggested(page)).not.toContainText("Invite testers");
  await action(page, "Accept change").click();
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0][1].children?.map(textOf)).toEqual(["Invite the first ten testers"]);
});

test("Accept all and Reject all sit in the overflow menu; Accept all is one undo step", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page);
  await action(page, "Previous change").click();
  await action(page, "Reject change").click();
  await expect(position(page)).toHaveText("Change 1 of 2");
  await action(page, "More review actions").click();
  await page.getByRole("menuitem", { name: "Accept all (2)" }).click();
  await expect(review(page)).toHaveCount(0);
  await expect.poll(() => saves.length).toBe(1);
  expect(outline(saves[0])).toEqual([
    ["heading", "Launch checklist"],
    ["paragraph", tightened],
    ["bulletListItem", "Owner: to confirm"],
    ["bulletListItem", "Due date: to confirm"],
    ["paragraph", "Marketing owns the final copy."],
    ["paragraph", "Old note: the launch date moved twice before."],
  ]);

  await block(page, "owner").locator("p").click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => saves.length).toBe(2);
  expect(outline(saves[1])).toEqual(outline(originalBlocks));
});

test("focus stays in the bar when Accept goes away with a stale change", async ({ page }) => {
  await openWithProposal(page);
  await closeChatDock(page);
  await block(page, "wordy").locator("p").click();
  await page.keyboard.press(endKey);
  await page.keyboard.type(" Really.");
  await expect(detail(page)).toHaveText(
    "Out of date: you edited this block after Atlas suggested it.",
  );
  await action(page, "Previous change").click();
  await expect(position(page)).toHaveText("Change 3 of 3");
  // Accepting the last change wraps to the stale first one, which offers no Accept.
  await action(page, "Accept change").click();
  await expect(position(page)).toHaveText("Change 1 of 2");
  await expect(action(page, "Accept change")).toHaveCount(0);
  await expect(action(page, "Reject change")).toBeFocused();
});

test("text inserted after a block comes before that block's removal, so Accept all keeps both", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page, "anchor");
  await expect(position(page)).toHaveText("Change 1 of 2");
  await expect(detail(page)).toHaveText("Insert · suggested by Atlas, not saved yet");
  await action(page, "More review actions").click();
  await page.getByRole("menuitem", { name: "Accept all (2)" }).click();
  await expect.poll(() => saves.length).toBe(1);
  expect(outline(saves[0])).toEqual([
    ["heading", "Launch checklist"],
    ["paragraph", wordyText],
    ["paragraph", "Marketing owns the final copy."],
    ["paragraph", "New closing note."],
  ]);
});

test("a stale change shows why and offers only Reject", async ({ page }) => {
  const { saves } = await openWithProposal(page);
  await block(page, "wordy").locator("p").click();
  await page.keyboard.press(endKey);
  await page.keyboard.type(" Really.");
  await expect(detail(page)).toHaveText(
    "Out of date: you edited this block after Atlas suggested it.",
  );
  await expect(action(page, "Accept change")).toHaveCount(0);
  await expect(action(page, "Reject change")).toBeVisible();
  await expect(current(page)).toHaveAttribute("data-id", "wordy");
  await expect(struck(page)).toHaveCount(1);
  await expect.poll(() => saves.length).toBe(1);

  await page.keyboard.press(keys.accept);
  await expect(announcement(page)).toHaveText(
    "This change is out of date and cannot be accepted. Reject it instead.",
  );

  // Removing the delete target (merge it into the previous block) leaves nothing to show.
  await closeChatDock(page);
  await block(page, "history").locator("p").click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
  await page.keyboard.press("Backspace");
  await expect.poll(() => saves.length).toBe(2);
  await action(page, "Previous change").click();
  await expect(position(page)).toHaveText("Change 3 of 3");
  await expect(detail(page)).toHaveText("Out of date: the block it targets is gone.");
  await action(page, "More review actions").click();
  await page.getByRole("menuitem", { name: "Accept all (1)" }).click();
  await expect.poll(() => saves.length).toBe(3);
  expect(outline(saves[2])).toEqual([
    ["heading", "Launch checklist"],
    ["paragraph", `${wordyText} Really.`],
    ["bulletListItem", "Owner: to confirm"],
    ["bulletListItem", "Due date: to confirm"],
    ["paragraph", "Marketing owns the final copy.Old note: the launch date moved twice before."],
  ]);
  await expect(position(page)).toHaveText("Change 2 of 2");
  await action(page, "More review actions").click();
  await expect(page.getByRole("menuitem", { name: "Accept all (0)" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await page.getByRole("menuitem", { name: "Reject all (2)" }).click();
  await expect(review(page)).toHaveCount(0);
});

test("a proposal for an older revision shows no diff and can only be rejected", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page, "stale");
  await expect(struck(page)).toHaveCount(0);
  await expect(suggested(page)).toHaveCount(0);
  await expect(detail(page)).toHaveText(
    "Out of date: the note changed after Atlas read it. Ask again for a new suggestion.",
  );
  await expect(action(page, "Accept change")).toHaveCount(0);
  await action(page, "More review actions").click();
  await page.getByRole("menuitem", { name: "Reject all (3)" }).click();
  await expect(review(page)).toHaveCount(0);
  await settle(page);
  expect(saves).toHaveLength(0);
});

const viewports = [
  { width: 1440, height: 900 },
  { width: 375, height: 812 },
] as const;

/** The box once layout has settled: two readings 250 ms apart agree. */
async function settledBox(locator: Locator) {
  let previous = "";
  let box = (await locator.boundingBox())!;
  await expect
    .poll(
      async () => {
        box = (await locator.boundingBox())!;
        const same = JSON.stringify(box) === previous;
        previous = JSON.stringify(box);
        return same;
      },
      { intervals: [250] },
    )
    .toBe(true);
  return box;
}

for (const viewport of viewports)
  test(`the review bar stays below the text at ${viewport.width}px without moving its text`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openNote(page, "fresh");
    const firstParagraph = block(page, "wordy").locator("p");
    // Opening a dock or returning from a full chat must not reflow the note's text.
    const before = await settledBox(firstParagraph);

    await ask(page);
    if (viewport.width < 1024)
      await chatStatus(page).getByRole("button", { name: "Review in note", exact: true }).click();
    await expect(review(page)).toBeVisible();
    const after = await settledBox(firstParagraph);
    expect(after.y).toBe(before.y);
    expect(after.x).toBe(before.x);

    // Docked over the bottom of the note column, never above the note text.
    const bar = (await review(page).boundingBox())!;
    const column = (await page.locator(".workspace-content").boundingBox())!;
    expect(bar.y).toBeGreaterThan(after.y + after.height);
    expect(bar.y + bar.height).toBeLessThanOrEqual(viewport.height);
    expect(bar.y + bar.height).toBeGreaterThan(viewport.height - 40);
    expect(bar.x).toBeGreaterThanOrEqual(Math.max(0, column.x));
    expect(bar.x + bar.width).toBeLessThanOrEqual(
      Math.min(viewport.width, column.x + column.width),
    );
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
  });

test("the first proposal clears the open dock even at the end of a long note", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openWithProposal(page, "table", [
    ...originalBlocks,
    ...Array.from({ length: 15 }, (_, index) => paragraph(`line-${index}`, "Another task")),
  ]);
  const preview = suggested(page).first();
  await expect(preview).toBeInViewport({ ratio: 1 });
  const change = await settledBox(preview);
  const dock = await settledBox(chat(page));
  expect(change.y + change.height).toBeLessThanOrEqual(dock.y);
  expect(dock.y + dock.height).toBeLessThanOrEqual((await settledBox(review(page))).y);
});

for (const viewport of viewports)
  test(`typing keeps the caret line above the review bar at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openWithProposal(page);
    await expect(review(page)).toBeVisible();
    await block(page, "owner").locator("p").click();
    await page.keyboard.press(endKey);
    for (let line = 1; line <= 30; line += 1) {
      await page.keyboard.press("Enter");
      await page.keyboard.type(`Line ${line}`);
    }
    await expect(page.locator(".bn-editor")).toContainText("Line 30");
    const caret: { top: number; bottom: number } = await page.evaluate(`(() => {
      const rect = getSelection().getRangeAt(0).getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    })()`);
    const bar = (await settledBox(review(page)))!;
    expect(caret.bottom).toBeGreaterThan(caret.top);
    expect(caret.bottom).toBeLessThanOrEqual(bar.y);
  });

/** WCAG contrast of an element's text on its composited background, and the text colour. */
function textContrast(locator: Locator) {
  return locator.evaluate((element) => {
    // The e2e project has no DOM typings; reach the page through the element.
    const view = element.ownerDocument.defaultView;
    const canvas = element.ownerDocument.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const paint = (color: string) => {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    paint("#fff");
    const layers: string[] = [];
    for (let node = element; node; node = node.parentElement)
      layers.unshift(view.getComputedStyle(node).backgroundColor);
    let background = [255, 255, 255];
    for (const layer of layers) background = paint(layer);
    // Opacity on the element or an ancestor fades the text towards its background.
    let opacity = 1;
    for (let node = element; node; node = node.parentElement)
      opacity *= Number(view.getComputedStyle(node).opacity);
    const text = paint(view.getComputedStyle(element).color).map(
      (channel, index) => channel * opacity + background[index] * (1 - opacity),
    );
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map((value) => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [high, low] = [luminance(text), luminance(background)].sort((a, b) => b - a);
    return { ratio: (high + 0.05) / (low + 0.05), text };
  });
}

/** The contrast once hover transitions have finished: two readings 150 ms apart agree. */
async function settledContrast(locator: Locator) {
  let previous = -1;
  let ratio = 0;
  await expect
    .poll(
      async () => {
        ratio = (await textContrast(locator)).ratio;
        const same = ratio === previous;
        previous = ratio;
        return same;
      },
      { intervals: [150] },
    )
    .toBe(true);
  return ratio;
}

for (const colorScheme of ["light", "dark"] as const)
  test(`Accept, Reject and the diff text meet WCAG AA contrast in the ${colorScheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    await openWithProposal(page);
    await expect(page.locator("html")).toHaveClass(colorScheme === "dark" ? /dark/ : /^(?!.*dark)/);
    const accept = action(page, "Accept change");
    const reject = action(page, "Reject change");
    const checks = {
      accept,
      "accept key": accept.locator("kbd"),
      reject,
      "reject key": reject.locator("kbd"),
      "step key": review(page).locator(".atlas-review-step-key"),
      "suggested text": suggested(page).first().locator("p"),
      "struck text": struck(page).first().locator(".bn-inline-content"),
    };
    for (const [name, locator] of Object.entries(checks))
      expect((await textContrast(locator)).ratio, name).toBeGreaterThanOrEqual(4.5);
    // The label takes the success colour, not an inherited one.
    const [red, green, blue] = (await textContrast(accept)).text;
    expect(green).toBeGreaterThan(red + 40);
    expect(green).toBeGreaterThan(blue + 40);
    for (const button of [accept, reject]) {
      await button.hover();
      for (const locator of [button, button.locator("kbd")])
        expect(
          await settledContrast(locator),
          `${await button.textContent()} on hover`,
        ).toBeGreaterThanOrEqual(4.5);
    }
  });

test("accepting saves exactly the proposed block under the note's If-Match and tells chat the outcome", async ({
  page,
}) => {
  const { saves, ifMatch, reviews, etag } = await openWithProposal(page);
  await expect(chatStatus(page)).toContainText(
    '3 changes suggested for "Launch". Nothing is saved until you accept it there.',
  );
  const before = etag();
  await action(page, "Accept change").click();
  await expect.poll(() => saves.length).toBe(1);
  // One block changed and it kept its id; the precondition is the revision the editor holds.
  expect(ifMatch).toEqual([before]);
  expect(saves[0]).toEqual([
    originalBlocks[0],
    { ...originalBlocks[1], content: [{ type: "text", text: tightened, styles: {} }] },
    originalBlocks[2],
    originalBlocks[3],
  ]);
  await expect(chatStatus(page)).toHaveText('You accepted 1 of 3 changes suggested for "Launch".');
  await expect(chatStatus(page).getByRole("button")).toHaveCount(0);

  // The remaining changes stay reviewable although the note has moved on by the accepted save.
  await action(page, "Reject change").click();
  await action(page, "Reject change").click();
  await expect(review(page)).toHaveCount(0);
  await expect.poll(() => reviews.at(-1)).toEqual({ status: "applied", accepted: 1, rejected: 2 });
  await settle(page);
  expect(saves).toHaveLength(1);

  // Nothing pending survives a reload: the note is the saved text and no review reopens.
  await page.reload();
  await expect(block(page, "wordy")).toHaveText(tightened);
  await expect(block(page, "history")).toBeVisible();
  await expect(suggested(page)).toHaveCount(0);
  await expect(review(page)).toHaveCount(0);
});

test("rejecting every change leaves the note untouched and records the review as dismissed", async ({
  page,
}) => {
  const { saves, reviews } = await openWithProposal(page);
  await action(page, "More review actions").click();
  await page.getByRole("menuitem", { name: "Reject all (3)" }).click();
  await expect(review(page)).toHaveCount(0);
  await expect.poll(() => reviews).toEqual([{ status: "dismissed", accepted: 0, rejected: 3 }]);
  await expect(chatStatus(page)).toHaveText('You rejected the changes suggested for "Launch".');
  await settle(page);
  expect(saves).toHaveLength(0);
  // The next real edit saves the note exactly as it was, plus that edit.
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Launch day");
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0]).toEqual(originalBlocks);
});

test("undoing the only accepted change reopens the review in chat", async ({ page }) => {
  const { reviews } = await openWithProposal(page);
  await action(page, "Accept change").click();
  await expect.poll(() => reviews.at(-1)).toEqual({ status: "applied", accepted: 1, rejected: 0 });
  await block(page, "wordy").locator("p").click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(position(page)).toHaveText("Change 1 of 3");
  await expect.poll(() => reviews.at(-1)).toEqual({ status: "pending", accepted: 0, rejected: 0 });
  await expect(chatStatus(page)).toContainText("3 changes suggested");
});

test("a proposal for another note never enters the open note", async ({ page }) => {
  const { saves } = await openNote(page, "other-note");
  await ask(page);
  await expect(chatStatus(page)).toContainText('3 changes suggested for "Other".');
  await expect(review(page)).toHaveCount(0);
  await expect(suggested(page)).toHaveCount(0);
  await expect(struck(page)).toHaveCount(0);
  await block(page, "owner").locator("p").click();
  await page.keyboard.press(keys.accept);
  await settle(page);
  expect(saves).toHaveLength(0);
});

test("a proposal written before unsaved edits is out of date and cannot be accepted", async ({
  page,
}) => {
  const workspace = await openNote(page, "fresh");
  // Hold the save back: the request leaves while the note still has edits Atlas cannot have read.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/notes/${noteId}`, async (route) => {
    if (route.request().method() === "PUT") await held;
    await route.fallback();
  });
  await block(page, "owner").locator("p").click();
  await page.keyboard.press(endKey);
  await page.keyboard.type(" Approved.");
  // The note's Ask bar saves the note before it asks; chat's own composer does not wait for it.
  await page
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("button", { name: "New chat", exact: true })
    .click();
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Tighten this note");
  await composer.press("Enter");
  await chatStatus(page).getByRole("button", { name: "Review in note", exact: true }).click();
  await expect(review(page)).toBeVisible();
  await expect(detail(page)).toHaveText(
    "Out of date: the note changed after Atlas read it. Ask again for a new suggestion.",
  );
  await expect(action(page, "Accept change")).toHaveCount(0);
  await expect(suggested(page)).toHaveCount(0);
  release();
  await expect.poll(() => workspace.saves.length).toBe(1);
  expect(outline(workspace.saves[0])[1]).toEqual(["paragraph", wordyText]);
  await action(page, "More review actions").click();
  await expect(page.getByRole("menuitem", { name: "Accept all (0)" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await page.getByRole("menuitem", { name: "Reject all (3)" }).click();
  await expect
    .poll(() => workspace.reviews)
    .toEqual([{ status: "dismissed", accepted: 0, rejected: 3 }]);
  expect(workspace.saves).toHaveLength(1);
});

const tasks: NoteBlocks = [
  originalBlocks[0],
  {
    id: "tasks",
    type: "table",
    props: { textColor: "default" },
    children: [],
    content: {
      type: "tableContent",
      columnWidths: [180, 140],
      headerRows: 1,
      rows: [
        ["Task", "Status"],
        ["Check sources", "Open"],
        ["Review results", "Open"],
      ].map((row) => ({
        cells: row.map((value) => [
          {
            type: "text" as const,
            text: value,
            styles: value === "Check sources" ? { bold: true } : {},
          },
        ]),
      })),
    },
  },
];

test("a table cell edit without a delimiter keeps the table, layout and untouched cells", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page, "cell", tasks);
  const preview = suggested(page).locator("table");
  await expect(preview).toContainText("Done");
  await expect(preview.locator("td").first()).toHaveCSS("border-top-style", "solid");
  await action(page, "Accept change").click();
  await expect(block(page, "tasks").locator("table")).toContainText("Done");
  await expect(block(page, "tasks").locator("strong")).toContainText("Check sources");
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0][1]).toMatchObject({
    type: "table",
    id: "tasks",
    content: { columnWidths: [180, 140], headerRows: 1 },
  });
});

test("a ragged pipe edit cannot flatten a table or silently drop cells", async ({ page }) => {
  const { saves } = await openWithProposal(page, "brokenCell", tasks);
  await expect(action(page, "Accept change")).toHaveCount(0);
  expect(saves).toHaveLength(0);
});

test("a table proposed for the end of the note is saved as a table block after the text", async ({
  page,
}) => {
  const { saves } = await openWithProposal(page, "table");
  await expect(detail(page)).toHaveText("Insert · suggested by Atlas, not saved yet");
  await expect(suggested(page).locator("table")).toHaveCount(1);
  await settle(page);
  expect(saves).toHaveLength(0);
  await action(page, "Accept change").click();
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0].map(({ type }) => type)).toEqual([
    "heading",
    "paragraph",
    "paragraph",
    "paragraph",
    "table",
  ]);
  expect(saves[0].slice(0, 4)).toEqual(originalBlocks);
});

test("an Accept that would take the note past its size limits stays pending and saves nothing", async ({
  page,
}) => {
  // 1,000 blocks, the most a note can save: one more block could never be saved.
  const full = [
    ...originalBlocks,
    ...Array.from({ length: 1_000 - originalBlocks.length }, (_, index) =>
      paragraph(`line-${index}`, `Line ${index + 1}`),
    ),
  ];
  const { saves, reviews } = await openWithProposal(page, "table", full);
  await action(page, "Accept change").click();
  await expect(detail(page)).toHaveText(
    "Too large to accept: the note would go over 1,000 blocks or 100,000 characters. Make room first, or reject it.",
  );
  await expect(announcement(page)).toHaveText("Not accepted: the note would be too large to save.");
  await expect(position(page)).toHaveText("Change 1 of 1");
  await expect(action(page, "Accept change")).toBeVisible();
  await expect(suggested(page).locator("table")).toHaveCount(1);
  // The note itself stays as it was, so it can still be saved.
  await expect(
    page.getByText("The text contains unsupported characters", { exact: false }),
  ).toHaveCount(0);
  await settle(page);
  expect(saves).toHaveLength(0);
  expect(reviews).toEqual([]);
});

for (const viewport of viewports)
  test(`Ask Atlas to edit sends the selected blocks as the scope of the request at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const { saves, sends } = await openNote(page, "selection");
    await block(page, "owner").locator("p").click({ clickCount: 3 });
    await page.getByRole("button", { name: "Ask Atlas to edit", exact: true }).click();
    const request = page.getByRole("textbox", {
      name: "Tell Atlas what to change in the selection",
      exact: true,
    });
    await expect(request).toBeFocused();
    await expect(page.locator(".note-ask-scope")).toHaveText("1 block");
    // The scoped bar fits the phone: no sideways scroll and the field is still usable.
    expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")).toBe(
      true,
    );
    expect((await request.boundingBox())!.width).toBeGreaterThan(120);
    await request.fill("Make this firmer");
    await request.press("Enter");
    await expect(chatStatus(page)).toBeVisible();
    expect(sends).toEqual([
      {
        text: "Make this firmer",
        policy: "queue",
        focusNoteId: noteId,
        selection: { blockIds: ["owner"] },
      },
    ]);
    if (viewport.width < 1024)
      await chatStatus(page).getByRole("button", { name: "Review in note", exact: true }).click();
    await expect(position(page)).toHaveText("Change 1 of 1");
    await action(page, "Accept change").click();
    await expect.poll(() => saves.length).toBe(1);
    expect(outline(saves[0])[2]).toEqual(["paragraph", "Marketing signs off the final copy."]);
    // The next question is about the whole note again.
    await expect(page.getByRole("textbox", { name: "Ask anything", exact: true })).toBeVisible();
  });

test("a later proposal opens in the note after a review the user chose in chat ends", async ({
  page,
}) => {
  const { reviews } = await openWithProposal(page, "repeat");
  await chatStatus(page).getByRole("button", { name: "Review in note", exact: true }).click();
  await action(page, "Reject change").click();
  await expect(review(page)).toHaveCount(0);
  await expect.poll(() => reviews).toEqual([{ status: "dismissed", accepted: 0, rejected: 1 }]);

  const bar = page.getByRole("textbox", { name: "Ask anything", exact: true });
  await bar.fill("Make it firmer again");
  await bar.press("Enter");
  await expect(chatStatus(page)).toHaveCount(2);
  await expect(position(page)).toHaveText("Change 1 of 1");
  await expect(current(page).first()).toHaveAttribute("data-pending-change", "replace:owner");
});

test("a failed Ask keeps its selection and retry key when sent again from chat", async ({
  page,
}) => {
  const { sends, sendKeys } = await openNote(page, "selection", undefined, {
    failFirstSend: true,
  });
  await block(page, "owner").locator("p").click({ clickCount: 3 });
  await page.getByRole("button", { name: "Ask Atlas to edit", exact: true }).click();
  const request = page.getByRole("textbox", {
    name: "Tell Atlas what to change in the selection",
    exact: true,
  });
  await request.fill("Make this firmer");
  await request.press("Enter");
  await expect(page.getByText("Could not send your message.", { exact: false })).toBeVisible();
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await expect(composer).toHaveValue("Make this firmer");
  await composer.press("Enter");
  await expect(chatStatus(page)).toBeVisible();
  expect(sends).toHaveLength(2);
  expect(sends[1]).toEqual({
    text: "Make this firmer",
    policy: "queue",
    focusNoteId: noteId,
    selection: { blockIds: ["owner"] },
  });
  expect(sendKeys[1]).toBe(sendKeys[0]);
});

/** Selects the "owner" block and opens the Ask bar for a change to it. */
async function askToEditOwner(page: Page) {
  await block(page, "owner").locator("p").click({ clickCount: 3 });
  await page.getByRole("button", { name: "Ask Atlas to edit", exact: true }).click();
  return page.getByRole("textbox", {
    name: "Tell Atlas what to change in the selection",
    exact: true,
  });
}

test("an Ask from a note that cannot be saved sends nothing and keeps its text and selection", async ({
  page,
}) => {
  const { sends } = await openNote(page, "selection");
  await page.route(`**/api/notes/${noteId}`, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({
          status: 500,
          json: { error: { code: "INTERNAL_ERROR", message: "Save failed" } },
        })
      : route.fallback(),
  );
  await block(page, "history").locator("p").click();
  await page.keyboard.press(endKey);
  await page.keyboard.type(" Still true.");
  const request = await askToEditOwner(page);
  await request.fill("Make this firmer");
  await request.press("Enter");
  await expect(
    page.getByText("Save failed. Your changes are still here. Try again."),
  ).toBeVisible();
  await expect(request).toHaveValue("Make this firmer");
  await expect(request).toBeEnabled();
  await expect(page.locator(".note-ask-scope")).toHaveText("1 block");
  await settle(page);
  expect(sends).toEqual([]);
  await expect(chat(page)).toBeHidden();
});

test("an Ask waits for the save in flight and goes out once the newest text is saved", async ({
  page,
}) => {
  const workspace = await openNote(page, "selection");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let started = () => {};
  const firstSave = new Promise<void>((resolve) => (started = resolve));
  let puts = 0;
  await page.route(`**/api/notes/${noteId}`, async (route) => {
    if (route.request().method() === "PUT" && ++puts === 1) {
      started();
      await held;
    }
    await route.fallback();
  });
  // How many saves the server had when each message arrived.
  const savesAtSend: number[] = [];
  await page.route(`**/api/conversations/${conversationId}/messages`, (route) => {
    if (route.request().method() === "POST") savesAtSend.push(workspace.saves.length);
    return route.fallback();
  });
  await block(page, "history").locator("p").click();
  await page.keyboard.press(endKey);
  await page.keyboard.type(" Still true.");
  // The autosave leaves with this text and is held; the next words are typed while it waits.
  await firstSave;
  await page.keyboard.type(" Checked.");
  const request = await askToEditOwner(page);
  await request.fill("Make this firmer");
  await request.press("Enter");
  await settle(page);
  expect(workspace.sends).toEqual([]);
  release();
  await expect.poll(() => workspace.sends.length).toBe(1);
  expect(savesAtSend).toEqual([2]);
  expect(outline(workspace.saves[1])[3]).toEqual([
    "paragraph",
    "Old note: the launch date moved twice before. Still true. Checked.",
  ]);
  expect(workspace.sends[0]).toEqual({
    text: "Make this firmer",
    policy: "queue",
    focusNoteId: noteId,
    selection: { blockIds: ["owner"] },
  });
  await expect(request).toBeHidden();
});

test("a newer proposal for the same block shows its own text", async ({ page }) => {
  await openWithProposal(page, "repeat");
  await expect(suggested(page)).toHaveText("Marketing signs off the final copy, round 1.");
  const composer = chat(page).getByRole("textbox", { name: "Message", exact: true });
  await chat(page).getByRole("button", { name: "Open full chat", exact: true }).click();
  await composer.fill("Make it firmer again");
  await composer.press("Enter");
  await expect(chatStatus(page)).toHaveCount(2);
  await chatStatus(page)
    .last()
    .getByRole("button", { name: "Review in note", exact: true })
    .click();
  await expect(suggested(page)).toHaveText("Marketing signs off the final copy, round 2.");
});

test("the review acts only on My notes: Enhanced hides it and Review in note returns", async ({
  page,
}) => {
  await openWithProposal(page);
  const modes = page.getByRole("group", { name: "Note mode" });
  await modes.getByRole("button", { name: "Enhanced", exact: true }).click();
  await expect(review(page)).toHaveCount(0);
  await chatStatus(page).getByRole("button", { name: "Review in note", exact: true }).click();
  await expect(modes.getByRole("button", { name: "My notes", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(review(page)).toBeVisible();
});

test("review shortcuts do nothing while chat covers the note", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const { saves } = await openNote(page, "fresh");
  await ask(page);
  await chat(page).getByRole("textbox", { name: "Message", exact: true }).focus();
  await page.keyboard.press(keys.accept);
  await settle(page);
  expect(saves).toHaveLength(0);
  await chatStatus(page).getByRole("button", { name: "Review in note", exact: true }).click();
  await expect(position(page)).toHaveText("Change 1 of 3");
});

test("Enter uses the visible caret even before the browser reports a selection change", async ({
  page,
}) => {
  await openNote(page, "fresh");
  await block(page, "heading").locator("h2").click();
  // Reproduce click, End and Enter in one browser task, before selectionchange fires.
  await block(page, "history")
    .locator("p")
    .evaluate((line) => {
      const view = line.ownerDocument.defaultView!;
      const selection = view.getSelection()!;
      selection.collapse(line.firstChild, line.textContent!.length);
      line.dispatchEvent(
        new view.KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  await page.keyboard.type("Follow up.");
  const lines = page.locator(".atlas-original-editor .bn-editor [data-content-type]");
  await expect(lines).toHaveText([
    "Launch checklist",
    wordyText,
    "Marketing owns the final copy.",
    "Old note: the launch date moved twice before.",
    "Follow up.",
  ]);
});
