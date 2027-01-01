import { Hono } from "hono";
import { z } from "zod";
import { historyLayerSchema } from "../shared/history.ts";
import { apiError, ifMatchSchema, revisionHeaders } from "../shared/http.ts";
import type { AuthEnv } from "./auth.ts";
import type { createHistoryStore } from "./db/note-history.ts";
import { noteTag } from "./db/notes.ts";
import { reportStorageFailure } from "./http-errors.ts";
import { wakeNoteIndex, type NoteSaved } from "./note-index-routes.ts";
import { hasEmptyBody } from "./request-body.ts";

const invalid = () => apiError("VALIDATION_ERROR", "Invalid history request.");
const missing = () => apiError("NOT_FOUND", "Note or version not found.");
const unavailable = () =>
  apiError("SERVICE_UNAVAILABLE", "Version history is temporarily unavailable.");
const target = z.object({
  id: z.uuid(),
  layer: historyLayerSchema,
  versionId: z.uuid().optional(),
});
export function createHistoryRoutes(
  history?: ReturnType<typeof createHistoryStore>,
  onSaved?: NoteSaved,
) {
  const routes = new Hono<AuthEnv>();
  routes.get("/:id/history/:layer/:versionId?", async (c) => {
    const input = target.safeParse(c.req.param());
    if (!input.success) return c.json(invalid(), 400);
    if (!history) return c.json(unavailable(), 503);
    const { id, layer, versionId } = input.data;
    const owner = c.get("user").userId;
    try {
      const result = versionId
        ? await history.read(owner, id, layer, versionId)
        : await history.list(owner, id, layer);
      return result ? c.json(result, 200) : c.json(missing(), 404);
    } catch (error) {
      reportStorageFailure(c, error);
      return c.json(unavailable(), 503);
    }
  });
  routes.post("/:id/history/:layer/:versionId/restore", async (c) => {
    const input = target.required().safeParse(c.req.param());
    if (!input.success || !(await hasEmptyBody(c.req.raw))) return c.json(invalid(), 400);
    if (!history) return c.json(unavailable(), 503);
    const expected = c.req.header("If-Match");
    if (expected === undefined)
      return c.json(apiError("PRECONDITION_REQUIRED", "If-Match is required."), 428);
    if (!ifMatchSchema.safeParse(expected).success) return c.json(invalid(), 400);
    const { id, layer, versionId } = input.data;
    try {
      const result = await history.restore(c.get("user").userId, id, layer, versionId, expected);
      if (result.status === "not_found") return c.json(missing(), 404);
      if (result.status === "stale")
        return c.json(
          apiError("PRECONDITION_FAILED", "Reload the current version before restoring."),
          412,
        );
      if (result.status === "enhanced")
        return c.json(result.value, 200, revisionHeaders(result.value.etag));
      const { note, revision } = result.value;
      wakeNoteIndex(onSaved, note.id);
      return c.json(note, 200, revisionHeaders(noteTag(note.id, revision)));
    } catch (error) {
      reportStorageFailure(c, error);
      return c.json(unavailable(), 503);
    }
  });
  return routes;
}
