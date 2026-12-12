import { Hono } from "hono";
import { apiError } from "../shared/http.ts";
import {
  noteSearchRequestSchema,
  noteSearchResponseSchema,
  type NoteSearchResponse,
} from "../shared/note-search.ts";
import type { AuthEnv } from "./auth.ts";
import { readJson } from "./request-body.ts";
import { reportStorageFailure } from "./http-errors.ts";

export interface NoteSearchService {
  candidates(
    ownerId: string,
    query: { query: string; vector: number[] | null },
    limit: number,
  ): Promise<{
    passages: NoteSearchResponse["candidates"];
    coverage: NoteSearchResponse["coverage"];
  }>;
}

export type SearchAdmission = (
  ownerId: string,
) => Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;

/** Authentication and cookie-origin protection are supplied by the parent API. */
export function createNoteSearchRoutes(
  store?: NoteSearchService,
  embed?: (query: string) => Promise<number[]>,
  admit?: SearchAdmission,
) {
  const routes = new Hono<AuthEnv>();
  routes.post("/", async (c) => {
    const input = noteSearchRequestSchema.safeParse(await readJson(c.req.raw));
    if (!input.success) return c.json(apiError("VALIDATION_ERROR", "Invalid search request."), 400);
    if (!store || !embed || !admit)
      return c.json(apiError("SERVICE_UNAVAILABLE", "Search is temporarily unavailable."), 503);
    const owner = c.get("user").userId;
    const { query, limit = 5, mode = "full" } = input.data;
    let vector: number[] | null = null;
    let semantic: NoteSearchResponse["semantic"] = "skipped";
    // Typing searches skip the embedding provider and its per-minute admission budget.
    if (mode === "full") {
      try {
        const admission = await admit(owner);
        if (!admission.allowed) {
          c.header("Retry-After", String(admission.retryAfterSeconds));
          return c.json(
            apiError("RATE_LIMITED", "Too many search requests. Try again later."),
            429,
          );
        }
      } catch (error) {
        reportStorageFailure(c, error);
        return c.json(apiError("SERVICE_UNAVAILABLE", "Search admission is unavailable."), 503);
      }
      try {
        vector = await embed(query);
        semantic = "included";
      } catch {
        // Exact-word matches stay useful when the embedding provider is down.
        semantic = "unavailable";
      }
    }
    try {
      const result = await store.candidates(owner, { query, vector }, limit);
      return c.json(
        noteSearchResponseSchema.parse({
          candidates: result.passages,
          semantic,
          coverage: result.coverage,
        }),
      );
    } catch (error) {
      reportStorageFailure(c, error);
      return c.json(apiError("SERVICE_UNAVAILABLE", "Search storage is unavailable."), 503);
    }
  });
  return routes;
}
