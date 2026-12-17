import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { createIndexProcessor } from "../../agents/organizer/index-processor.ts";
import { EMBEDDING_DIMENSIONS } from "../../shared/embedding.ts";
import { documentContentSchema, type NoteContent } from "../../shared/document.ts";
import { hashEmbeddingInput } from "../embedding-input.ts";
import { setupIndexTestDatabase } from "./index-test-database.ts";
import { createNoteIndexJobs } from "./note-index-jobs.ts";
import { createNoteIndexStore } from "./note-index.ts";
import { createNoteStore } from "./notes.ts";
import { noteEmbeddings, noteIndexIntents, notePassages } from "./schema.ts";

// Real save/index/publication transactions, synthetic embeddings and identity.
const database = setupIndexTestDatabase();
const vector = (text: string) =>
  Array.from({ length: EMBEDDING_DIMENSIONS }, (_, index) => (index === 0 ? text.length : 0));
const cacheRows = (id: string) =>
  database.db
    .select()
    .from(noteEmbeddings)
    .where(eq(noteEmbeddings.noteId, id))
    .orderBy(noteEmbeddings.inputHash);
async function fixture(content: NoteContent = "Alpha.\n\nBeta.\n\nAlpha.") {
  const owner = randomUUID();
  const notes = createNoteStore(database.db);
  const source = await notes.create(owner, {
    title: "Synthetic",
    content,
    createdAt: "2026-11-10T10:00:00Z",
  });
  const id = source.note.id;
  const store = createNoteIndexStore(database.db);
  const jobs = createNoteIndexJobs(database.db);
  const calls: string[][] = [];
  const index = async (
    embed = async (texts: string[]) => {
      calls.push(texts);
      return texts.map(vector);
    },
  ) => {
    const claim = await jobs.claim(id, "https://index.test");
    if (!claim) throw Error("Expected current claim");
    return createIndexProcessor({ jobs, store, embed })(claim, randomUUID());
  };
  const update = async (revision: number, next: NoteContent) => {
    expect(
      (await notes.update(owner, id, revision, { title: "Updated", content: next })).status,
    ).toBe("saved");
  };
  return { owner, id, notes, store, jobs, calls, index, update };
}

it("deduplicates exact inputs, reuses reordered passages and rebinds their current source locations", async () => {
  const f = await fixture();
  expect(await f.index()).toBe("published");
  expect(f.calls).toEqual([["Alpha.", "Beta."]]);
  expect(await cacheRows(f.id)).toHaveLength(2);
  await f.update(1, "**Beta.**\n\nAlpha.\n\nAlpha.");
  expect(await f.store.readCurrent(f.owner, f.id)).toBeUndefined();
  expect(await f.index()).toBe("published");
  expect(f.calls).toHaveLength(1);
  const ready = await f.store.readCurrent(f.owner, f.id);
  expect(ready?.revision).toBe(2);
  expect(ready?.passages.map((passage) => passage.text)).toEqual(["Beta.", "Alpha.", "Alpha."]);
  expect(ready?.passages[0].source).toMatchObject({
    noteId: f.id,
    version: JSON.stringify(`${f.id}:2`),
    startOffset: 0,
    endOffset: 9,
  });
});

it("reuses BlockNote text across block IDs while keeping the new block source", async () => {
  const document = (id: string, bold: boolean) =>
    documentContentSchema.parse({
      format: "blocknote",
      schemaVersion: 1,
      blocks: [
        {
          id,
          type: "paragraph",
          props: {},
          content: [{ type: "text", text: "Alpha.", styles: bold ? { bold: true } : {} }],
          children: [],
        },
      ],
    });
  const f = await fixture(document("before", false));
  await f.index();
  await f.update(1, document("after", true));
  expect(await f.index()).toBe("published");
  expect(f.calls).toEqual([["Alpha."]]);
  expect((await f.store.readCurrent(f.owner, f.id))?.passages[0].source).toMatchObject({
    kind: "block",
    blockId: "after",
    version: JSON.stringify(`${f.id}:2`),
  });
});

it("retains only the last successful projection and clears it on a successful empty publication", async () => {
  const f = await fixture("Alpha.\n\nBeta.");
  await f.index();
  await f.update(1, "Alpha.\n\nGamma.");
  expect(await f.index()).toBe("published");
  expect(f.calls).toEqual([["Alpha.", "Beta."], ["Gamma."]]);
  expect((await cacheRows(f.id)).map((row) => row.inputHash).sort()).toEqual(
    [hashEmbeddingInput("Alpha."), hashEmbeddingInput("Gamma.")].sort(),
  );
  await f.update(2, "Alpha.\n\nBeta.");
  await f.index();
  expect(f.calls.at(-1)).toEqual(["Beta."]);
  await f.update(3, "");
  expect(await f.index()).toBe("published");
  expect(await cacheRows(f.id)).toEqual([]);
  expect((await f.store.readCurrent(f.owner, f.id))?.passages).toEqual([]);
});

it("keeps last-successful vectors through failures but never exposes stale searchable passages", async () => {
  const f = await fixture();
  await f.index();
  const before = await cacheRows(f.id);
  await f.update(1, "Changed.");
  expect(
    await f.index(async () => {
      throw Error("Synthetic provider outage");
    }),
  ).toBe("failed");
  expect(await cacheRows(f.id)).toEqual(before);
  expect(await f.store.readCurrent(f.owner, f.id)).toBeUndefined();
  await f.update(2, "![unsupported](https://example.com/image.png)");
  expect(await f.index()).toBe("failed");
  expect(await cacheRows(f.id)).toEqual(before);
});

it("fences owner, claim and revision, distinguishing a miss from lost authority", async () => {
  const f = await fixture("Alpha.");
  await f.index();
  await f.update(1, "Alpha.");
  const claim = await f.jobs.claim(f.id, "https://index.test");
  if (!claim) throw Error("Expected claim");
  await f.jobs.bind(claim, "run");
  const hashes = [hashEmbeddingInput("Alpha.")];
  const read = () => f.store.readReusable(f.owner, claim, "run", hashes);
  expect((await read())?.size).toBe(1);
  expect(await f.store.readReusable("foreign", claim, "run", hashes)).toBeNull();
  expect(
    await f.store.readReusable(f.owner, { ...claim, token: randomUUID() }, "run", hashes),
  ).toBeNull();
  expect(await f.store.readReusable(f.owner, claim, "other", hashes)).toBeNull();
  expect(await f.store.readReusable(f.owner, claim, "run", ["0".repeat(64)])).toEqual(new Set());
  await f.update(2, "Different.");
  expect(await read()).toBeNull();
});

it.each([0, 1e-30, 1e30])(
  "replaces invalid %s vectors and preserves one copy of each healthy vector in place",
  async (component) => {
    const f = await fixture();
    await f.index();
    const stored = () =>
      database.db
        .select({ hash: noteEmbeddings.inputHash, version: sql<string>`xmin::text` })
        .from(noteEmbeddings)
        .where(eq(noteEmbeddings.noteId, f.id));
    const before = await stored();
    expect(before).toHaveLength(2);
    const refs = await database.db.select().from(notePassages).where(eq(notePassages.noteId, f.id));
    expect(refs).toHaveLength(3);
    for (const ref of refs) {
      expect(ref.embedding).toBeNull();
      expect(ref.inputHash).toBe(hashEmbeddingInput(ref.text));
    }
    await f.update(1, "Alpha.\n\nBeta.");
    await database.db
      .update(noteEmbeddings)
      .set({ embedding: Array(EMBEDDING_DIMENSIONS).fill(component) })
      .where(
        and(
          eq(noteEmbeddings.noteId, f.id),
          eq(noteEmbeddings.inputHash, hashEmbeddingInput("Alpha.")),
        ),
      );
    expect(await f.index()).toBe("published");
    expect(f.calls.at(-1)).toEqual(["Alpha."]);
    const kept = before.find((row) => row.hash === hashEmbeddingInput("Beta."));
    expect(await stored()).toContainEqual(kept);
    expect((await cacheRows(f.id)).every((row) => row.embedding[0] > 0)).toBe(true);
  },
);

it("rejects a late cache publication after an edit or deletion and cascades retained vectors", async () => {
  const f = await fixture("Alpha.");
  await f.index();
  await f.update(1, "Beta.");
  expect(
    await f.index(async (texts) => {
      await f.update(2, "Gamma.");
      return texts.map(vector);
    }),
  ).toBe("superseded");
  expect((await cacheRows(f.id)).map((row) => row.inputHash)).toEqual([
    hashEmbeddingInput("Alpha."),
  ]);
  expect(
    await f.index(async (texts) => {
      expect(await f.notes.delete(f.owner, f.id, 3)).toEqual({ status: "deleted" });
      return texts.map(vector);
    }),
  ).toBe("superseded");
  expect(await cacheRows(f.id)).toEqual([]);
  expect(await f.store.readCurrent(f.owner, f.id)).toBeUndefined();
});

it("rolls back both cache and canonical publication if cache replacement fails", async () => {
  const f = await fixture("Alpha.");
  await f.index();
  const before = await cacheRows(f.id);
  await f.update(1, "Beta.");
  await database.db.execute(
    sql`ALTER TABLE note_embeddings ADD CONSTRAINT synthetic_cache_failure CHECK (false) NOT VALID`,
  );
  try {
    expect(await f.index()).toBe("failed");
    expect(await cacheRows(f.id)).toEqual(before);
    expect(await f.store.readCurrent(f.owner, f.id)).toBeUndefined();
    expect(
      await database.db.select().from(noteIndexIntents).where(eq(noteIndexIntents.noteId, f.id)),
    ).toHaveLength(1);
  } finally {
    await database.db.execute(
      sql`ALTER TABLE note_embeddings DROP CONSTRAINT synthetic_cache_failure`,
    );
  }
});
