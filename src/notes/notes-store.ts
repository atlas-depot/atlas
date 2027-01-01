import { noteEnhancementSchema, type NoteEnhancement } from "../../shared/enhancements";
import {
  historyLayerSchema,
  historyListSchema,
  historySnapshotSchema,
  type HistoryLayer,
  type HistorySnapshot,
  type HistoryVersion,
} from "../../shared/history";
import { apiErrorSchema, ifMatchSchema, readRevision } from "../../shared/http";
import {
  createNoteSchema,
  createNoteKeySchema,
  noteIdSchema,
  noteListSchema,
  requestOriginPreference,
  noteSchema,
  updateNoteSchema,
  type CreateNote,
  type Note,
  type NoteSummary,
  type UpdateNote,
} from "../../shared/notes";
import { boundedFetch } from "../lib/http";

export interface NoteSnapshot {
  note: Note;
  etag: string;
}

/** Matches #45/#56. List rows carry no content; open each note for its content and ETag. */
export interface NotesStore {
  list(): Promise<NoteSummary[]>;
  read(id: string, options?: { includeOriginal?: boolean }): Promise<NoteSnapshot>;
  create(input: CreateNote, key: string): Promise<NoteSnapshot>;
  update(
    id: string,
    input: UpdateNote,
    etag: string,
    options?: { ai: boolean },
  ): Promise<NoteSnapshot>;
  history(id: string, layer: HistoryLayer): Promise<HistoryVersion[]>;
  readHistory(id: string, layer: HistoryLayer, versionId: string): Promise<HistorySnapshot>;
  restoreHistory(
    id: string,
    layer: HistoryLayer,
    versionId: string,
    etag: string,
  ): Promise<NoteSnapshot | NoteEnhancement>;
  delete(id: string, etag: string): Promise<void>;
}

/** The list row for a note the client already holds in full. */
export function toSummary(note: Note): NoteSummary {
  const { content: _content, original: _original, generation: _generation, ...summary } = note;
  return summary;
}

export class NotesRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super("The notes request did not succeed.");
    this.name = "NotesRequestError";
    this.status = status;
    this.code = code;
  }
}

/** Same-origin transport; credentials stay in the browser's HttpOnly cookie. */
export function createNotesClient(
  request: typeof fetch = globalThis.fetch,
  timeoutMs = 30_000,
): NotesStore {
  async function response(path: string, init: RequestInit = {}, expectedStatus = 200) {
    const headers = new Headers(init.headers);
    headers.set("Prefer", requestOriginPreference);
    const result = await boundedFetch(
      `/api/notes${path}`,
      { ...init, headers, credentials: "same-origin" },
      timeoutMs,
      request,
    );
    if (!result.ok) {
      const error = apiErrorSchema.safeParse(await result.json().catch(() => null));
      throw new NotesRequestError(
        result.status,
        error.success ? error.data.error.code : "INVALID_RESPONSE",
      );
    }
    if (result.status !== expectedStatus) throw new Error("Unexpected notes response.");
    return result;
  }
  function historyPath(id: string, layer: HistoryLayer) {
    return `/${noteIdSchema.parse(id)}/history/${historyLayerSchema.parse(layer)}`;
  }
  async function snapshot(result: Response, expectedId?: string): Promise<NoteSnapshot> {
    const note = noteSchema.parse(await result.json());
    const etag = readRevision(result.headers);
    if (expectedId !== undefined && note.id !== expectedId)
      throw new Error("Unexpected note identity.");
    return { note, etag };
  }
  return {
    async list() {
      return noteListSchema.parse(await (await response("")).json()).notes;
    },
    async read(id, options) {
      const query = options?.includeOriginal ? "?include=original" : "";
      return snapshot(await response(`/${noteIdSchema.parse(id)}${query}`), id);
    },
    async create(input, key) {
      return snapshot(
        await response(
          "",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": createNoteKeySchema.parse(key),
            },
            body: JSON.stringify(createNoteSchema.parse(input)),
          },
          201,
        ),
      );
    },
    async update(id, input, etag, options) {
      return snapshot(
        await response(`/${noteIdSchema.parse(id)}`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "If-Match": ifMatchSchema.parse(etag),
            ...(options?.ai ? { "X-Atlas-Edit": "ai" } : {}),
          },
          body: JSON.stringify(updateNoteSchema.parse(input)),
        }),
        id,
      );
    },
    async history(id, layer) {
      const result = await response(historyPath(id, layer));
      return historyListSchema.parse(await result.json()).versions;
    },
    async readHistory(id, layer, versionId) {
      const result = await response(
        `${historyPath(id, layer)}/${historySnapshotSchema.shape.id.parse(versionId)}`,
      );
      const version = historySnapshotSchema.parse(await result.json());
      if (version.id !== versionId) throw new Error("Unexpected history version.");
      return version;
    },
    async restoreHistory(id, layer, versionId, etag) {
      const result = await response(
        `${historyPath(id, layer)}/${historySnapshotSchema.shape.id.parse(versionId)}/restore`,
        {
          method: "POST",
          headers: { "If-Match": ifMatchSchema.parse(etag) },
        },
      );
      if (layer === "plain") return snapshot(result, id);
      const enhancement = noteEnhancementSchema.parse(await result.json());
      if (enhancement.noteId !== id || enhancement.etag !== readRevision(result.headers))
        throw new Error("Unexpected Enhanced revision.");
      return enhancement;
    },
    async delete(id, etag) {
      await response(
        `/${noteIdSchema.parse(id)}`,
        {
          method: "DELETE",
          headers: { "If-Match": ifMatchSchema.parse(etag) },
        },
        204,
      );
    },
  };
}
