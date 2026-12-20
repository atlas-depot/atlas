import { createHash } from "node:crypto";

const MAX_VECTORS = 128;
const REUSE_MS = 5 * 60_000;
type Entry = { expires: number; value: number[] | Promise<number[]> };

// One cache per warm API or tool instance, each bound to a single embedding profile.
// Store only a digest and the vector. A new lookup always reads current notes separately.
export function createQueryEmbeddingCache() {
  const entries = new Map<string, Entry>();
  return async (
    owner: string,
    query: string,
    embed: (query: string) => Promise<number[]>,
    signal?: AbortSignal,
  ): Promise<number[]> => {
    signal?.throwIfAborted();
    const key = createHash("sha256")
      .update(JSON.stringify([owner, query]))
      .digest("hex");
    const now = performance.now();
    // FIFO expiry is lazy. A hit never extends the original reuse window.
    for (const [id, entry] of entries) {
      if (entry.expires > now) break;
      entries.delete(id);
    }
    const cached = entries.get(key);
    if (cached) {
      // A cancelled turn must never abort or delay a different turn's lookup.
      if (signal && !Array.isArray(cached.value)) return embed(query);
      return cached.value;
    }

    const entry: Entry = { expires: now + REUSE_MS, value: embed(query) };
    if (entries.size >= MAX_VECTORS) entries.delete(entries.keys().next().value!);
    entries.set(key, entry);
    try {
      const vector = await entry.value;
      signal?.throwIfAborted();
      entry.value = vector;
      return vector;
    } catch (error) {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    }
  };
}
