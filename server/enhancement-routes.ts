import { Hono } from "hono";
import { z } from "zod";
import { updateNoteEnhancementSchema } from "../shared/enhancements.ts";
import { apiError, ifMatchSchema, revisionHeaders } from "../shared/http.ts";
import { noteIdSchema } from "../shared/notes.ts";
import type { AuthEnv } from "./auth.ts";
import { reportStorageFailure } from "./http-errors.ts";
import type { OrganizeService } from "./organize-routes.ts";
import { hasEmptyBody, readJson } from "./request-body.ts";

const invalid = () => apiError("VALIDATION_ERROR", "Invalid Enhanced notes request.");
const missing = () => apiError("NOT_FOUND", "Enhanced notes not found.");
const unavailable = () =>
  apiError("SERVICE_UNAVAILABLE", "Enhanced notes storage is temporarily unavailable.");
const versionSchema = z.coerce.number().int().positive().max(2_147_483_647);

/** The AI layer of saved notes. Mounted behind requireAuth with the organize routes. */
export function createEnhancementRoutes(service?: OrganizeService) {
  const routes = new Hono<AuthEnv>();

  routes.post("/organize-runs/:id/enhance", async (c) => {
    const id = noteIdSchema.safeParse(c.req.param("id"));
    if (!id.success || !(await hasEmptyBody(c.req.raw))) return c.json(invalid(), 400);
    if (!service?.enhance) return c.json(unavailable(), 503);
    try {
      const result = await service.enhance(c.get("user").userId, id.data);
      if (result.status === "not_found") return c.json(missing(), 404);
      if (result.status !== "ready")
        return c.json(apiError("CONFLICT", "This run has no Enhanced notes to deliver."), 409);
      return c.json(result.enhancement, 200, revisionHeaders(result.enhancement.etag));
    } catch (error) {
      reportStorageFailure(c, error);
      return c.json(unavailable(), 503);
    }
  });

  routes.get("/notes/:id/enhanced", async (c) => {
    const id = noteIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return c.json(invalid(), 400);
    if (!service?.enhancements) return c.json(unavailable(), 503);
    try {
      const result = await service.enhancements.read(c.get("user").userId, id.data);
      if (!result) return c.json(missing(), 404);
      return result.current
        ? c.json(result, 200, revisionHeaders(result.current.etag))
        : c.json(result, 200);
    } catch (error) {
      reportStorageFailure(c, error);
      return c.json(unavailable(), 503);
    }
  });

  routes.get("/notes/:id/enhanced/versions/:version", async (c) => {
    const id = noteIdSchema.safeParse(c.req.param("id"));
    const version = versionSchema.safeParse(c.req.param("version"));
    if (!id.success || !version.success) return c.json(invalid(), 400);
    if (!service?.enhancements) return c.json(unavailable(), 503);
    try {
      const result = await service.enhancements.version(
        c.get("user").userId,
        id.data,
        version.data,
        c.req.query("include") === "original",
      );
      return result ? c.json(result, 200) : c.json(missing(), 404);
    } catch (error) {
      reportStorageFailure(c, error);
      return c.json(unavailable(), 503);
    }
  });

  routes.put("/notes/:id/enhanced", async (c) => {
    const id = noteIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return c.json(invalid(), 400);
    if (!service?.enhancements) return c.json(unavailable(), 503);
    const expected = c.req.header("If-Match");
    if (expected === undefined)
      return c.json(apiError("PRECONDITION_REQUIRED", "If-Match is required."), 428);
    if (!ifMatchSchema.safeParse(expected).success) return c.json(invalid(), 400);
    const input = updateNoteEnhancementSchema.safeParse(await readJson(c.req.raw));
    if (!input.success) return c.json(invalid(), 400);
    try {
      const result = await service.enhancements.update(
        c.get("user").userId,
        id.data,
        expected,
        input.data.content,
      );
      if (result.status === "not_found") return c.json(missing(), 404);
      if (result.status !== "saved")
        return c.json(
          apiError("PRECONDITION_FAILED", "Enhanced notes changed. Reload before retrying."),
          412,
        );
      return c.json(result.enhancement, 200, revisionHeaders(result.enhancement.etag));
    } catch (error) {
      reportStorageFailure(c, error);
      return c.json(unavailable(), 503);
    }
  });

  return routes;
}
