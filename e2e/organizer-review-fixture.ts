import { randomUUID } from "node:crypto";
import { expect, type Page, type Route } from "@playwright/test";
import type { NoteDraft } from "../shared/drafts.ts";
import { noteContentSchema, type Note, type OrganizerOriginal } from "../shared/notes.ts";
import { organizeInputSchema, type OrganizeInput } from "../shared/organize-input.ts";
import { organizeWorkUrl, toListRow } from "./notes-editor.ts";

export const demoModel = "openai/gpt-6-luna";
export const planningBody =
  "Test size: 24 participants\nTarget: 95% completion rate\nRough study notes.";
const generatedAt = "2026-11-30T09:00:00.000Z";
export const planningNote: Note = {
  id: "00000000-0000-4000-8000-000000000201",
  title: "Planning notes",
  content: planningBody,
  createdAt: generatedAt,
  updatedAt: generatedAt,
};

const headers = (etag: string) => ({ ETag: `W/${etag}`, "Atlas-Revision": etag });
const notFound = (route: Route) =>
  route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
const methodNotAllowed = (route: Route) => route.fulfill({ status: 405 });
const generation = { generatedAt, runtimeModelId: demoModel };

function withoutOriginal<T extends NoteDraft | Note>({
  original: _input,
  generation: _metadata,
  ...body
}: T) {
  return body;
}

export async function prepareReviewSession(page: Page) {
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
}

// Model only the Figure 4 controls exercised here. API/DB tests cover the real transactions.
export async function serveReviewScenario(
  page: Page,
  options: { source?: Note; failFirst?: boolean } = {},
) {
  await prepareReviewSession(page);
  const { source } = options;
  const starts: {
    body: OrganizeInput;
    idempotencyKey: string | undefined;
    ifMatch: string | null;
  }[] = [];
  const sourceWrites: string[] = [];
  let run: { id: string; input: OrganizeInput; failed: boolean } | null = null;
  let draft: NoteDraft | null = null;
  let draftRevision = 1;
  let receipt: { draftId: string; note: Note } | null = null;
  let loseSave = false;

  await page.route("**/api/notes", (route) =>
    route.fulfill({
      json: {
        notes: [...(source ? [source] : []), ...(receipt ? [receipt.note] : [])].map(toListRow),
      },
    }),
  );
  await page.route(/\/api\/notes\/[a-f\d-]+(?:\?include=original)?$/, (route) => {
    const url = new URL(route.request().url());
    const [, , , id] = url.pathname.split("/");
    const note = source?.id === id ? source : receipt?.note.id === id ? receipt.note : null;
    if (route.request().method() !== "GET") {
      if (source?.id === id) sourceWrites.push(route.request().method());
      return methodNotAllowed(route);
    }
    if (!note) return notFound(route);
    return route.fulfill({
      json: url.search ? note : withoutOriginal(note),
      headers: headers(note === source ? '"plan-1"' : '"saved-1"'),
    });
  });
  await page.route(organizeWorkUrl, (route) => {
    if (route.request().method() !== "GET") return methodNotAllowed(route);
    const standalone = new URL(route.request().url()).search === "?include=requests";
    return route.fulfill({
      json: {
        runs:
          run && (run.input.kind === "note" || standalone)
            ? [{ runId: run.id, noteId: run.input.kind === "note" ? run.input.noteId : null }]
            : [],
        drafts: draft && (draft.source || standalone) ? [withoutOriginal(draft)] : [],
      },
    });
  });
  await page.route("**/api/organize-runs", (route) => {
    if (route.request().method() !== "POST") return methodNotAllowed(route);
    const input = organizeInputSchema.parse(route.request().postDataJSON());
    starts.push({
      body: input,
      idempotencyKey: route.request().headers()["idempotency-key"],
      ifMatch: route.request().headers()["if-match"] ?? null,
    });
    run = { id: randomUUID(), input, failed: Boolean(options.failFirst && starts.length === 1) };
    return route.fulfill({ status: 202, json: { runId: run.id, status: "accepted" } });
  });
  await page.route(/\/api\/organize-runs\/[a-f\d-]+(?:\/handoff)?$/, (route) => {
    const [, , , id, action] = new URL(route.request().url()).pathname.split("/");
    if (!run || run.id !== id) return notFound(route);
    const sourceRef =
      run.input.kind === "note" ? { noteId: run.input.noteId, revision: 1, stale: false } : null;
    const proposal = sourceRef
      ? {
          title: "Structured planning notes",
          markdown:
            "## Objective\nValidate completion with 24 participants.\n\n## Method\nTarget 95% completion rate.\n\n## Open questions\n- Confirm recruitment timeline.",
        }
      : { title: "Review checklist", markdown: "- Check every source link before publishing." };
    if (action === "handoff") {
      if (route.request().method() !== "POST" || run.failed) return methodNotAllowed(route);
      let original: OrganizerOriginal;
      if (run.input.kind === "request") original = run.input;
      else {
        if (!source || run.input.noteId !== source.id) return notFound(route);
        original = { ...run.input, title: source.title, content: source.content, revision: 1 };
      }
      draftRevision = 1;
      draft = {
        id,
        title: proposal.title,
        content: proposal.markdown,
        original,
        generation,
        etag: '"draft-1"',
        source: sourceRef && { ...sourceRef, deleted: false },
        sources: [],
        expiresAt: "2099-11-06T12:00:00.000Z",
        updatedAt: generatedAt,
      };
      run = null;
      return route.fulfill({ json: withoutOriginal(draft), headers: headers(draft.etag) });
    }
    if (route.request().method() !== "GET") return methodNotAllowed(route);
    return route.fulfill({
      json: run.failed
        ? { runId: id, status: "failed", reason: "generation_failed" }
        : {
            runId: id,
            status: "draft",
            source: sourceRef,
            draft: { ...proposal, sources: [], generation },
          },
    });
  });
  await page.route(/\/api\/note-drafts\/[a-f\d-]+(?:\?include=original|\/save)?$/, (route) => {
    const url = new URL(route.request().url());
    const [, , , id, action] = url.pathname.split("/");
    const method = route.request().method();
    if (action === "save") {
      if (method !== "POST") return methodNotAllowed(route);
      const input = noteContentSchema.parse(route.request().postDataJSON());
      if (draft?.id === id) {
        expect(route.request().headers()["if-match"]).toBe(draft.etag);
        receipt = {
          draftId: id,
          note: {
            ...input,
            id: randomUUID(),
            createdAt: generatedAt,
            updatedAt: generatedAt,
            original: draft.original,
            generation,
            origin: draft.source
              ? {
                  sourceNoteId: draft.source.noteId,
                  sourceRevision: draft.source.revision,
                  sources: [],
                }
              : { sourceNoteId: null, sourceRevision: null, sources: [] },
          },
        };
        draft = null;
      }
      if (!receipt || receipt.draftId !== id) return notFound(route);
      expect(input).toEqual({ title: receipt.note.title, content: receipt.note.content });
      if (loseSave) {
        loseSave = false;
        return route.abort("failed");
      }
      return route.fulfill({
        status: 201,
        json: withoutOriginal(receipt.note),
        headers: headers('"saved-1"'),
      });
    }
    if (!draft || draft.id !== id) return notFound(route);
    if (method === "GET")
      return route.fulfill({
        json: url.search ? draft : withoutOriginal(draft),
        headers: headers(draft.etag),
      });
    expect(route.request().headers()["if-match"]).toBe(draft.etag);
    if (method === "DELETE") {
      draft = null;
      return route.fulfill({ status: 204 });
    }
    if (method !== "PUT") return methodNotAllowed(route);
    draft = {
      ...draft,
      ...noteContentSchema.parse(route.request().postDataJSON()),
      etag: `"draft-${++draftRevision}"`,
    };
    return route.fulfill({ json: withoutOriginal(draft), headers: headers(draft.etag) });
  });
  return {
    starts,
    sourceWrites,
    get saved() {
      return receipt?.note;
    },
    loseNextSave() {
      loseSave = true;
    },
  };
}
