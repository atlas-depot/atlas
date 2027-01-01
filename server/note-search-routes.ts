import { Hono } from "hono";
import { apiError } from "../shared/http.ts";
import {
  noteSearchRequestSchema,
  noteSearchResponseSchema,
  type NoteSearchResponse,
} from "../shared/note-search.ts";
import type { AuthEnv } from "./auth.ts";
import { createQueryEmbeddingCache } from "./query-embedding-cache.ts";
import { readJson } from "./request-body.ts";
import { reportStorageFailure } from "./http-errors.ts";
import { rankManualSearch } from "./db/note-search.ts";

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
  admitInstant?: SearchAdmission,
) {
  const routes = new Hono<AuthEnv>();
  const queryCache = createQueryEmbeddingCache();
  routes.post("/", async (c) => {
    const input = noteSearchRequestSchema.safeParse(await readJson(c.req.raw));
    if (!input.success) return c.json(apiError("VALIDATION_ERROR", "Invalid search request."), 400);
    const { query, limit = 5, mode = "full" } = input.data;
    // Typing searches skip the embedding provider and spend their own, larger budget.
    const admitRequest = mode === "full" ? admit : admitInstant;
    const embedQuery = mode === "full" ? embed : undefined;
    if (!store || !admitRequest || (mode === "full" && !embedQuery))
      return c.json(apiError("SERVICE_UNAVAILABLE", "Search is temporarily unavailable."), 503);
    const owner = c.get("user").userId;
    let vector: number[] | null = null;
    let semantic: NoteSearchResponse["semantic"] = "skipped";
    try {
      const admission = await admitRequest(owner);
      if (!admission.allowed) {
        c.header("Retry-After", String(admission.retryAfterSeconds));
        return c.json(apiError("RATE_LIMITED", "Too many search requests. Try again later."), 429);
      }
    } catch (error) {
      reportStorageFailure(c, error);
      return c.json(apiError("SERVICE_UNAVAILABLE", "Search admission is unavailable."), 503);
    }
    if (embedQuery) {
      try {
        vector = await queryCache(owner, query, embedQuery);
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
          candidates: rankManualSearch(query, result.passages),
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
