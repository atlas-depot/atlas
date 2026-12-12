import { z } from "zod";
import { noteTextSchema } from "../../shared/document";
import { apiErrorSchema, ifMatchSchema, readRevision } from "../../shared/http";
import { noteDraftSchema, organizeWorkSchema, type NoteDraft } from "../../shared/drafts";
import {
  noteEnhancementSchema,
  noteEnhancementsSchema,
  updateNoteEnhancementSchema,
  type NoteEnhancement,
} from "../../shared/enhancements";
import type { NoteContent } from "../../shared/document";
import { organizeInputSchema, type OrganizeInput } from "../../shared/organize-input";
import { organizeRunResponseSchema, organizeStartResponseSchema } from "../../shared/organize";
import {
  createNoteKeySchema,
  noteContentSchema,
  noteIdSchema,
  noteSchema,
  requestOriginPreference,
  type UpdateNote,
} from "../../shared/notes";
import { boundedFetch } from "../lib/http";
import { NotesRequestError, type NoteSnapshot } from "./notes-store";
import { followPreviewStream, type StreamPreview } from "./preview-stream";

const versionSchema = z.number().int().positive();
const recoverableRequestSummarySchema = z.strictObject({
  runId: z.uuid(),
  expiresAt: z.iso.datetime(),
});
const recoverableRequestListSchema = z.strictObject({
  requests: z.array(recoverableRequestSummarySchema),
});
const recoverableRequestSchema = z.strictObject({
  runId: z.uuid(),
  text: noteTextSchema,
  expiresAt: z.iso.datetime(),
});

export type RecoverableRequestSummary = z.infer<typeof recoverableRequestSummarySchema>;
export type RecoverableRequest = z.infer<typeof recoverableRequestSchema>;

/** Same-origin private API. No draft content is persisted in browser storage. */
export function createOrganizeClient(request: typeof fetch = globalThis.fetch) {
  async function response(path: string, init: RequestInit = {}) {
    const result = await boundedFetch(
      `/api${path}`,
      { ...init, credentials: "same-origin" },
      30_000,
      request,
    );
    if (!result.ok) {
      const error = apiErrorSchema.safeParse(await result.json().catch(() => null));
      throw new NotesRequestError(
        result.status,
        error.success ? error.data.error.code : "INVALID_RESPONSE",
      );
    }
    return result;
  }
  async function draft(result: Response): Promise<NoteDraft> {
    const value = noteDraftSchema.parse(await result.json());
    if (readRevision(result.headers) !== value.etag) throw new Error("Unexpected draft revision.");
    return value;
  }
  async function enhancement(result: Response): Promise<NoteEnhancement> {
    const value = noteEnhancementSchema.parse(await result.json());
    if (readRevision(result.headers) !== value.etag)
      throw new Error("Unexpected Enhanced notes revision.");
    return value;
  }
  const id = (value: string) => noteIdSchema.parse(value);
  const update = (input: UpdateNote, etag: string) => ({
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": ifMatchSchema.parse(etag) },
    body: JSON.stringify(noteContentSchema.parse(input)),
  });
  return {
    async list(options?: { includeRequests?: boolean }) {
      const path = options?.includeRequests ? "/organize-work?include=requests" : "/organize-work";
      return organizeWorkSchema.parse(await (await response(path)).json());
    },
    async start(noteId: string, etag: string) {
      return organizeStartResponseSchema.parse(
        await (
          await response(`/notes/${id(noteId)}/organize`, {
            method: "POST",
            headers: { "If-Match": ifMatchSchema.parse(etag) },
          })
        ).json(),
      );
    },
    async startRun(input: OrganizeInput, key: string, etag?: string) {
      const parsedInput = organizeInputSchema.parse(input);
      const parsedKey = createNoteKeySchema.parse(key);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Idempotency-Key": parsedKey,
      };
      if (parsedInput.kind === "note") {
        headers["If-Match"] = ifMatchSchema.parse(etag);
      }
      return organizeStartResponseSchema.parse(
        await (
          await response("/organize-runs", {
            method: "POST",
            headers,
            body: JSON.stringify(parsedInput),
          })
        ).json(),
      );
    },
    async listRecoverableRequests(): Promise<RecoverableRequestSummary[]> {
      return recoverableRequestListSchema.parse(await (await response("/organize-requests")).json())
        .requests;
    },
    async recoverRequest(runId: string): Promise<RecoverableRequest> {
      return recoverableRequestSchema.parse(
        await (await response(`/organize-requests/${id(runId)}`)).json(),
      );
    },
    async readRun(runId: string) {
      return organizeRunResponseSchema.parse(
        await (await response(`/organize-runs/${id(runId)}`)).json(),
      );
    },
    /**
     * Follows a running run's live text. The text is a preview only: it is never stored and
     * the published version replaces it. Reads of the run stay the source of truth.
     */
    async stream(
      runId: string,
      options: { signal: AbortSignal; onPreview: (preview: StreamPreview) => void },
    ) {
      // Not bounded like other requests: the stream stays open while text arrives.
      return followPreviewStream(request, `/api/organize-runs/${id(runId)}/stream`, options);
    },
    async cancel(runId: string) {
      return organizeRunResponseSchema.parse(
        await (await response(`/organize-runs/${id(runId)}/cancel`, { method: "POST" })).json(),
      );
    },
    async handoff(runId: string) {
      return draft(await response(`/organize-runs/${id(runId)}/handoff`, { method: "POST" }));
    },
    /** Publishes a saved note's finished run as the note's next Enhanced version. */
    async enhance(runId: string) {
      return enhancement(await response(`/organize-runs/${id(runId)}/enhance`, { method: "POST" }));
    },
    async readEnhanced(noteId: string) {
      return noteEnhancementsSchema.parse(
        await (await response(`/notes/${id(noteId)}/enhanced`)).json(),
      );
    },
    async readEnhancedVersion(noteId: string, version: number) {
      const path = `/notes/${id(noteId)}/enhanced/versions/${versionSchema.parse(version)}`;
      return noteEnhancementSchema.parse(await (await response(path)).json());
    },
    /** Hand edits apply to the current version only. */
    async updateEnhanced(noteId: string, content: NoteContent, etag: string) {
      return enhancement(
        await response(`/notes/${id(noteId)}/enhanced`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "If-Match": ifMatchSchema.parse(etag) },
          body: JSON.stringify(updateNoteEnhancementSchema.parse({ content })),
        }),
      );
    },
    async readDraft(draftId: string, options?: { includeOriginal?: boolean }) {
      const query = options?.includeOriginal ? "?include=original" : "";
      return draft(await response(`/note-drafts/${id(draftId)}${query}`));
    },
    async updateDraft(draftId: string, input: UpdateNote, etag: string) {
      return draft(await response(`/note-drafts/${id(draftId)}`, update(input, etag)));
    },
    async discard(draftId: string, etag: string) {
      await response(`/note-drafts/${id(draftId)}`, {
        method: "DELETE",
        headers: { "If-Match": ifMatchSchema.parse(etag) },
      });
    },
    async save(draftId: string, input: UpdateNote, etag: string): Promise<NoteSnapshot> {
      const change = update(input, etag);
      const result = await response(`/note-drafts/${id(draftId)}/save`, {
        ...change,
        headers: { ...change.headers, Prefer: requestOriginPreference },
        method: "POST",
      });
      return {
        note: noteSchema.parse(await result.json()),
        etag: readRevision(result.headers),
      };
    },
  };
}
type Client = ReturnType<typeof createOrganizeClient>;
/** `stream` is optional: without it a run shows progress only, and polling still completes it. */
export type OrganizeClient = Omit<Client, "stream"> & Partial<Pick<Client, "stream">>;
