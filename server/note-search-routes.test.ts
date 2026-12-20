import { describe, expect, it, vi } from "vite-plus/test";
import { createApp } from "./app.ts";
import type { NoteSearchService, SearchAdmission } from "./note-search-routes.ts";

const vector = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0));
const request = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

function fixture(authenticated = true) {
  const embed = vi.fn().mockResolvedValue(vector);
  const admit = vi.fn<SearchAdmission>().mockResolvedValue({ allowed: true });
  const admitInstant = vi.fn<SearchAdmission>().mockResolvedValue({ allowed: true });
  const candidates = vi.fn<NoteSearchService["candidates"]>().mockResolvedValue({
    passages: [],
    coverage: { ready: 0, pending: 1, failed: 0 },
  });
  const app = createApp(async () => (authenticated ? { userId: "verified-owner" } : null), {
    search: { candidates },
    embedSearch: embed,
    admitSearch: admit,
    admitInstantSearch: admitInstant,
  });
  return { app, embed, candidates, admit, admitInstant };
}

describe("authenticated note search", () => {
  it("uses verified ownership and returns bounded candidate coverage", async () => {
    const { app, embed, candidates, admit } = fixture();
    const response = await app.request(
      "/api/note-search?ownerId=foreign",
      request({
        query: "  Where is the meeting?  ",
        limit: 3,
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      candidates: [],
      semantic: "included",
      coverage: { ready: 0, pending: 1, failed: 0 },
    });
    expect(embed).toHaveBeenCalledExactlyOnceWith("Where is the meeting?");
    expect(candidates).toHaveBeenCalledExactlyOnceWith(
      "verified-owner",
      { query: "Where is the meeting?", vector },
      3,
    );
    expect(admit).toHaveBeenCalledExactlyOnceWith("verified-owner");
  });

  it("reuses only the vector, checks the budget and reads current results on every hit", async () => {
    const { app, candidates, embed, admit } = fixture();
    const search = (limit: number) =>
      app.request("/api/note-search", request({ query: "review", limit }));
    expect((await search(1)).status).toBe(200);
    candidates.mockResolvedValueOnce({
      passages: [],
      coverage: { ready: 0, pending: 0, failed: 0 },
    });
    expect(await (await search(3)).json()).toMatchObject({ coverage: { pending: 0 } });
    admit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 3 });
    expect((await search(3)).status).toBe(429);
    expect(admit).toHaveBeenCalledTimes(3);
    expect(candidates).toHaveBeenCalledTimes(2);
    expect(candidates).toHaveBeenLastCalledWith("verified-owner", { query: "review", vector }, 3);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it("coalesces overlapping requests only for the same owner and exact query", async () => {
    const { candidates, embed, admit } = fixture();
    const app = createApp(async (req) => ({ userId: req.headers.get("x-test-owner")! }), {
      search: { candidates },
      embedSearch: embed,
      admitSearch: admit,
    });
    const search = (owner: string, query: string) =>
      app.request("/api/note-search", {
        ...request({ query }),
        headers: { "content-type": "application/json", "x-test-owner": owner },
      });
    let release!: (value: number[]) => void;
    embed.mockReturnValueOnce(new Promise<number[]>((resolve) => (release = resolve)));
    const a = search("a", "Atlas");
    const b = search("a", " Atlas ");
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2));
    expect(embed).toHaveBeenCalledTimes(1);
    release(vector);
    await Promise.all([a, b]);
    await search("b", "Atlas");
    await search("a", "atlas");
    expect(embed).toHaveBeenCalledTimes(3);
    expect(candidates).toHaveBeenCalledTimes(4);
  });

  it("bounds the cache and evicts the oldest query first", async () => {
    const { app, embed } = fixture();
    const search = (id: number) => app.request("/api/note-search", request({ query: String(id) }));
    for (let i = 0; i < 129; i++) await search(i);
    await search(128);
    expect(embed).toHaveBeenCalledTimes(129);
    await search(0);
    expect(embed).toHaveBeenCalledTimes(130);
  });

  it("expires vectors and never retains a failed embedding", async () => {
    vi.useFakeTimers();
    try {
      const { app, embed } = fixture();
      const search = () => app.request("/api/note-search", request({ query: "search" }));
      embed.mockRejectedValueOnce(new Error("offline"));
      expect(await (await search()).json()).toMatchObject({ semantic: "unavailable" });
      expect(await (await search()).json()).toMatchObject({ semantic: "included" });
      await search();
      expect(embed).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(300_000);
      await search();
      expect(embed).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("denies anonymous calls before embedding or storage", async () => {
    const { app, embed, candidates, admit } = fixture(false);
    expect((await app.request("/api/note-search", request({ query: "private" }))).status).toBe(401);
    expect(embed).not.toHaveBeenCalled();
    expect(candidates).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  });

  it("rejects invalid queries, limits and client-supplied control fields", async () => {
    const { app, embed, admit } = fixture();
    for (const body of [
      { query: "  " },
      { query: "x".repeat(501) },
      { query: "bad\0query" },
      { query: "bad\ud800query" },
      { query: "valid", limit: 11 },
      { query: "valid", ownerId: "other" },
      { query: "valid", vector },
    ]) {
      expect((await app.request("/api/note-search", request(body))).status).toBe(400);
    }
    expect(embed).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  });

  it("searches while typing on its own budget, without the embedding provider", async () => {
    const { app, embed, candidates, admit, admitInstant } = fixture();
    const response = await app.request(
      "/api/note-search",
      request({ query: "atl", mode: "instant" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ semantic: "skipped" });
    expect(candidates).toHaveBeenCalledExactlyOnceWith(
      "verified-owner",
      { query: "atl", vector: null },
      5,
    );
    expect(embed).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
    expect(admitInstant).toHaveBeenCalledExactlyOnceWith("verified-owner");
  });

  it("searches while typing when no embedding provider is configured", async () => {
    const { candidates, admitInstant } = fixture();
    const app = createApp(async () => ({ userId: "verified-owner" }), {
      search: { candidates },
      admitInstantSearch: admitInstant,
    });
    const response = await app.request(
      "/api/note-search",
      request({ query: "atl", mode: "instant" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ semantic: "skipped" });
  });

  it("denies typing searches over their budget before storage and fails closed", async () => {
    const { app, candidates, admitInstant } = fixture();
    admitInstant.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 4 });
    const limited = await app.request(
      "/api/note-search",
      request({ query: "atl", mode: "instant" }),
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("4");
    expect(await limited.text()).toContain("RATE_LIMITED");
    admitInstant.mockRejectedValueOnce(new Error("private admission detail"));
    const unavailable = await app.request(
      "/api/note-search",
      request({ query: "atl", mode: "instant" }),
    );
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).not.toContain("private admission detail");
    expect(candidates).not.toHaveBeenCalled();
  });

  it("falls back to word matches when embedding fails and hides storage details", async () => {
    const { app, embed, candidates } = fixture();
    embed.mockRejectedValueOnce(new Error("private provider detail"));
    const provider = await app.request("/api/note-search", request({ query: "x" }));
    expect(provider.status).toBe(200);
    const body = await provider.text();
    expect(body).toContain('"semantic":"unavailable"');
    expect(body).not.toContain("private provider detail");
    expect(candidates).toHaveBeenLastCalledWith("verified-owner", { query: "x", vector: null }, 5);
    candidates.mockRejectedValueOnce(new Error("private storage detail"));
    const storage = await app.request("/api/note-search", request({ query: "x" }));
    expect(storage.status).toBe(503);
    expect(await storage.text()).toContain("Search storage is unavailable.");
  });

  it("denies exhausted admission before calling the embedding provider", async () => {
    const { app, embed, candidates, admit } = fixture();
    admit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 17 });
    const response = await app.request("/api/note-search", request({ query: "x" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("17");
    expect(await response.text()).toContain("RATE_LIMITED");
    expect(embed).not.toHaveBeenCalled();
    expect(candidates).not.toHaveBeenCalled();
  });

  it("fails closed when admission storage is unavailable", async () => {
    const { app, embed, admit } = fixture();
    admit.mockRejectedValueOnce(new Error("private admission detail"));
    const response = await app.request("/api/note-search", request({ query: "x" }));
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("Search admission is unavailable.");
    expect(embed).not.toHaveBeenCalled();
  });

  it("keeps failed provider attempts admitted and does not refund before a retry", async () => {
    const { app, embed, admit } = fixture();
    embed.mockRejectedValueOnce(new Error("provider failed"));
    admit.mockResolvedValueOnce({ allowed: true });
    admit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 60 });
    expect((await app.request("/api/note-search", request({ query: "x" }))).status).toBe(200);
    expect((await app.request("/api/note-search", request({ query: "x" }))).status).toBe(429);
    expect(admit).toHaveBeenCalledTimes(2);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it("requires admission configuration before paying for a search", async () => {
    const { embed, candidates } = fixture();
    const app = createApp(async () => ({ userId: "verified-owner" }), {
      search: { candidates },
      embedSearch: embed,
    });
    expect((await app.request("/api/note-search", request({ query: "x" }))).status).toBe(503);
    expect(embed).not.toHaveBeenCalled();
  });
});
