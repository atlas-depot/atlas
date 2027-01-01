import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  blockNoteDocumentSchema,
  noteContentPlainText,
  type NoteContent,
} from "../../shared/document.ts";
import { EMBEDDING_DIMENSIONS, EMBEDDING_FINGERPRINT } from "../../shared/embedding.ts";
import { projectNotePassages } from "../passages.ts";
import * as projection from "../passages.ts";
import { setupIndexTestDatabase } from "./index-test-database.ts";
import { createNoteIndexJobs } from "./note-index-jobs.ts";
import { createNoteIndexStore } from "./note-index.ts";
import { createSearchAdmission, instantSearchBudget } from "./note-search-admission.ts";
import { createNoteSearchStore } from "./note-search.ts";
import { createNoteStore } from "./notes.ts";
import { noteEmbeddings, noteIndexes, noteIndexIntents, notePassages, notes } from "./schema.ts";
import * as schema from "./schema.ts";

const database = setupIndexTestDatabase();
const vector = () => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));
afterEach(() => vi.restoreAllMocks());

function observedSearch() {
  const queries: string[] = [];
  const db = drizzle({
    client: database.db.$client,
    schema,
    logger: { logQuery: (query) => queries.push(query) },
  });
  return {
    search: createNoteSearchStore(db),
    admit: createSearchAdmission(db, instantSearchBudget),
    queries,
    project: vi.spyOn(projection, "projectNotePassages"),
  };
}

async function published(owner: string, content: string) {
  const note = await createNoteStore(database.db).create(owner, {
    title: "Search fixture",
    content,
    createdAt: "2026-11-09T10:00:00.000Z",
  });
  const claim = await createNoteIndexJobs(database.db).claim(note.note.id, "https://index.test");
  if (!claim) throw new Error("Fixture claim failed");
  const runId = randomUUID();
  await createNoteIndexJobs(database.db).bind(claim, runId);
  const projection = projectNotePassages({
    noteId: note.note.id,
    version: JSON.stringify(`${note.note.id}:${note.revision}`),
    content,
  });
  expect(
    await createNoteIndexStore(database.db).publish(
      owner,
      {
        noteId: note.note.id,
        revision: note.revision,
        fingerprint: EMBEDDING_FINGERPRINT,
        projection,
        embeddings: projection.passages.map(vector),
      },
      { claim, runId },
    ),
  ).toBe("published");
  return note;
}

it("searches only owned, current passages and removes edited or deleted evidence", async () => {
  const owner = randomUUID();
  const foreign = randomUUID();
  const own = await published(owner, "My private search evidence.");
  await published(foreign, "Another account's secret.");
  const search = createNoteSearchStore(database.db);
  const first = await search.candidates(owner, { query: "", vector: vector() });
  expect(first.passages.map((item) => item.text)).toEqual(["My private search evidence."]);
  expect(first.passages[0].source.noteId).toBe(own.note.id);
  expect(first.passages[0].score).toBeCloseTo(1);
  expect(first.coverage).toEqual({ ready: 1, pending: 0, failed: 0 });

  expect(
    (
      await createNoteStore(database.other).update(owner, own.note.id, 1, {
        title: "Changed",
        content: "New content awaiting an index.",
      })
    ).status,
  ).toBe("saved");
  expect(await search.candidates(owner, { query: "", vector: vector() })).toEqual({
    passages: [],
    coverage: { ready: 0, pending: 1, failed: 0 },
  });
  expect(await createNoteStore(database.other).delete(owner, own.note.id, 2)).toEqual({
    status: "deleted",
  });
  expect(await search.candidates(owner, { query: "", vector: vector() })).toEqual({
    passages: [],
    coverage: { ready: 0, pending: 0, failed: 0 },
  });
});

it("searches legacy inline vectors beside new references and prohibits cross-note references", async () => {
  const owner = randomUUID();
  const legacy = await published(owner, "Before migration.");
  const current = await published(owner, "After migration.");
  const oldId = legacy.note.id;
  const orthogonal = vector().reverse();
  await database.db
    .update(noteEmbeddings)
    .set({ embedding: orthogonal })
    .where(eq(noteEmbeddings.noteId, current.note.id));
  await database.db
    .update(notePassages)
    .set({ inputHash: null, embedding: vector() })
    .where(eq(notePassages.noteId, oldId));
  await database.db.delete(noteEmbeddings).where(eq(noteEmbeddings.noteId, oldId));
  const [row] = await database.db
    .select()
    .from(notePassages)
    .where(eq(notePassages.noteId, current.note.id));
  expect(row.inputHash).not.toBeNull();
  await expect(
    database.db
      .update(notePassages)
      .set({ inputHash: row.inputHash, embedding: null })
      .where(eq(notePassages.noteId, oldId)),
  ).rejects.toThrow();
  await expect(
    database.db
      .update(notePassages)
      .set({ embedding: vector() })
      .where(eq(notePassages.noteId, current.note.id)),
  ).rejects.toThrow();
  const result = await createNoteSearchStore(database.db).candidates(owner, {
    query: "",
    vector: vector(),
  });
  expect(result.passages.map((p) => [p.text, p.score])).toEqual([
    ["Before migration.", 1],
    ["After migration.", 0],
  ]);
  for (const id of [oldId, current.note.id]) {
    const ready = await createNoteIndexStore(database.db).readCurrent(owner, id);
    expect(ready?.passages[0].embedding).toEqual(id === oldId ? vector() : orthogonal);
  }
});

it("rejects mismatched index profile and tampered source references", async () => {
  const owner = randomUUID();
  const note = await published(owner, "Supported source.");
  const search = createNoteSearchStore(database.db);
  await database.db
    .update(notePassages)
    .set({
      source: {
        kind: "markdown",
        noteId: note.note.id,
        version: "wrong",
        headingPath: [],
        startOffset: 0,
        endOffset: 1,
      },
    })
    .where(eq(notePassages.noteId, note.note.id));
  expect((await search.candidates(owner, { query: "", vector: vector() })).passages).toEqual([]);
  await database.db
    .update(noteIndexes)
    .set({ fingerprint: "obsolete-profile" })
    .where(eq(noteIndexes.noteId, note.note.id));
  expect(await search.candidates(owner, { query: "", vector: vector() })).toEqual({
    passages: [],
    coverage: { ready: 0, pending: 1, failed: 0 },
  });
});

it("revalidates the live source even when a stored revision was not advanced", async () => {
  const owner = randomUUID();
  const note = await published(owner, "Old indexed evidence.");
  await database.db
    .update(notes)
    .set({ content: "Changed without an index update." })
    .where(eq(notes.id, note.note.id));
  expect(
    await createNoteSearchStore(database.db).candidates(owner, { query: "", vector: vector() }),
  ).toEqual({
    passages: [],
    coverage: { ready: 1, pending: 0, failed: 0 },
  });
});

it("ranks bounded candidates and reports failed indexing separately", async () => {
  const owner = randomUUID();
  await published(owner, "Closest evidence.");
  const distant = await published(owner, "Distant evidence.");
  await database.db
    .update(noteEmbeddings)
    .set({ embedding: Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === 1 ? 1 : 0)) })
    .where(eq(noteEmbeddings.noteId, distant.note.id));
  const failed = await createNoteStore(database.db).create(owner, {
    title: "Index failed",
    content: "Unindexed evidence.",
    createdAt: "2026-11-09T10:00:00.000Z",
  });
  await database.db
    .update(noteIndexIntents)
    .set({ failureCode: "provider_unavailable" })
    .where(eq(noteIndexIntents.noteId, failed.note.id));
  const result = await createNoteSearchStore(database.db).candidates(
    owner,
    { query: "", vector: vector() },
    1,
  );
  expect(result.passages.map((item) => item.text)).toEqual(["Closest evidence."]);
  expect(result.coverage).toEqual({ ready: 2, pending: 0, failed: 1 });
});

it("distinguishes a complete empty index from unfinished coverage", async () => {
  const owner = randomUUID();
  const search = createNoteSearchStore(database.db);
  expect(await search.candidates(owner, { query: "", vector: vector() })).toEqual({
    passages: [],
    coverage: { ready: 0, pending: 0, failed: 0 },
  });
  await published(owner, "");
  expect(await search.candidates(owner, { query: "", vector: vector() })).toEqual({
    passages: [],
    coverage: { ready: 1, pending: 0, failed: 0 },
  });
  await createNoteStore(database.db).create(owner, {
    title: "Awaiting indexing",
    content: "A future passage.",
    createdAt: "2026-11-09T10:00:00.000Z",
  });
  expect(await search.candidates(owner, { query: "", vector: vector() })).toEqual({
    passages: [],
    coverage: { ready: 1, pending: 1, failed: 0 },
  });
});

it("counts current processing and failed revisions without counting another owner", async () => {
  const owner = randomUUID();
  const processing = await createNoteStore(database.db).create(owner, {
    title: "Processing",
    content: "Awaiting a worker.",
    createdAt: "2026-11-09T10:00:00.000Z",
  });
  const failed = await createNoteStore(database.db).create(owner, {
    title: "Failed",
    content: "Worker failed.",
    createdAt: "2026-11-09T10:00:00.000Z",
  });
  await published(owner, "");
  await published(randomUUID(), "Foreign evidence.");
  await createNoteIndexJobs(database.db).claim(processing.note.id, "https://index.test");
  await database.db
    .update(noteIndexIntents)
    .set({ failureCode: "provider_unavailable" })
    .where(eq(noteIndexIntents.noteId, failed.note.id));
  expect(
    (await createNoteSearchStore(database.db).candidates(owner, { query: "", vector: vector() }))
      .coverage,
  ).toEqual({
    ready: 1,
    pending: 1,
    failed: 1,
  });
});

it("overfetches and skips invalid top passages while retaining a later safe candidate", async () => {
  const owner = randomUUID();
  const invalid = await published(owner, "Tampered top-ranked passage.");
  const valid = await published(owner, "Still safe to return.");
  await database.db
    .update(notePassages)
    .set({ text: "Tampered private text." })
    .where(eq(notePassages.noteId, invalid.note.id));
  const result = await createNoteSearchStore(database.db).candidates(
    owner,
    { query: "", vector: vector() },
    1,
  );
  expect(result.passages.map((item) => item.text)).toEqual(["Still safe to return."]);
  expect(result.passages[0].source.noteId).toBe(valid.note.id);
  expect(result.coverage).toEqual({ ready: 2, pending: 0, failed: 0 });
});

it("allows either cascade order on note deletion without allowing orphaned passages", async () => {
  const { note } = await published(randomUUID(), "Indexed before deletion.");
  const embedding = eq(noteEmbeddings.noteId, note.id);
  await expect(
    database.db.transaction(async (tx) => {
      await tx.delete(noteEmbeddings).where(embedding);
    }),
  ).rejects.toMatchObject({ cause: { code: "23503" } });

  // Reproduce the cascade order where embeddings disappear before the note's index.
  await database.db.transaction(async (tx) => {
    const removed = await tx
      .delete(noteEmbeddings)
      .where(embedding)
      .returning({ id: noteEmbeddings.noteId });
    expect(removed).toHaveLength(1);
    await tx.delete(notes).where(eq(notes.id, note.id));
  });
  expect(
    await database.db.select().from(notePassages).where(eq(notePassages.noteId, note.id)),
  ).toEqual([]);
});

it.each(["edit", "delete"])(
  "suppresses a candidate when a source %s commits while search waits on its lock",
  async (change) => {
    const owner = randomUUID();
    const note = await published(owner, "Evidence about to change.");
    let entered!: () => void;
    let release!: () => void;
    const writerEntered = new Promise<void>((resolve) => (entered = resolve));
    const writerGate = new Promise<void>((resolve) => (release = resolve));
    const writer = database.other.transaction(async (tx) => {
      await tx.select().from(notes).where(eq(notes.id, note.note.id)).for("update");
      if (change === "edit") {
        await tx
          .update(notes)
          .set({ content: "Replacement text.", revision: 2 })
          .where(eq(notes.id, note.note.id));
        await tx.delete(noteIndexes).where(eq(noteIndexes.noteId, note.note.id));
      } else {
        await tx.delete(notes).where(eq(notes.id, note.note.id));
      }
      entered();
      await writerGate;
    });
    await Promise.race([writerEntered, writer]);
    const search = createNoteSearchStore(database.db).candidates(owner, {
      query: "",
      vector: vector(),
    });
    try {
      const deadline = Date.now() + 5_000;
      let waiting = false;
      while (Date.now() < deadline && !waiting) {
        const result = await database.db.execute(
          sql`select exists(select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock') as waiting`,
        );
        waiting = result.rows[0].waiting === true;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    } finally {
      release();
      await writer;
    }
    expect((await search).passages).toEqual([]);
  },
);

it.each([
  { noteCount: 1, passagesPerNote: 5, limit: 5 },
  { noteCount: 5, passagesPerNote: 1, limit: 5 },
  { noteCount: 1, passagesPerNote: 10, limit: 10 },
  { noteCount: 10, passagesPerNote: 1, limit: 10 },
  { noteCount: 10, passagesPerNote: 1, limit: 5 },
])(
  "bounds validation to $limit passages with $noteCount available notes",
  async ({ noteCount, passagesPerNote, limit }) => {
    const owner = randomUUID();
    const fixtures = [];
    for (let i = 0; i < noteCount; i++) {
      const texts = Array.from({ length: passagesPerNote }, (_, j) => `Note ${i}, passage ${j}.`);
      const note = await published(owner, texts.join("\n\n"));
      fixtures.push({ id: note.note.id, texts });
    }
    const observed = observedSearch();
    const result = await observed.search.candidates(owner, { query: "", vector: vector() }, limit);
    const expected = fixtures
      .sort((a, b) => a.id.localeCompare(b.id))
      .flatMap((note) => note.texts)
      .slice(0, limit);
    expect(result.passages.map((passage) => passage.text)).toEqual(expected);
    expect(result.coverage).toEqual({ ready: noteCount, pending: 0, failed: 0 });
    expect(observed.project).toHaveBeenCalledTimes(Math.min(noteCount, limit));
    expect(observed.queries.filter((query) => query.includes("for share"))).toHaveLength(1);
    // BEGIN, ranking, one source read, coverage, COMMIT. No per-result round trips.
    expect(observed.queries).toHaveLength(5);
  },
);

it("reuses source validation across rejected windows and still returns later ranked evidence", async () => {
  const owner = randomUUID();
  const invalid = await published(
    owner,
    Array.from({ length: 6 }, (_, i) => `Invalid ${i}.`).join("\n\n"),
  );
  const valid = await published(owner, "Valid first.\n\nValid second.");
  await database.db
    .update(notePassages)
    .set({ text: "Tampered." })
    .where(eq(notePassages.noteId, invalid.note.id));
  await database.db
    .update(noteEmbeddings)
    .set({
      embedding: Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === 1 ? 1 : 0)),
    })
    .where(eq(noteEmbeddings.noteId, valid.note.id));
  const observed = observedSearch();
  const result = await observed.search.candidates(owner, { query: "", vector: vector() }, 2);
  expect(result.passages.map((passage) => passage.text)).toEqual(["Valid first.", "Valid second."]);
  expect(observed.project).toHaveBeenCalledTimes(2);
  expect(observed.queries.filter((query) => query.includes("for share"))).toHaveLength(2);
});

it("does not load sources for an empty candidate set", async () => {
  const observed = observedSearch();
  expect(
    (await observed.search.candidates(randomUUID(), { query: "", vector: vector() })).passages,
  ).toEqual([]);
  expect(observed.project).not.toHaveBeenCalled();
  expect(observed.queries.filter((query) => query.includes("for share"))).toHaveLength(0);
});

it("limits a note-scoped search to that note and never widens it to another account", async () => {
  const owner = randomUUID();
  const open = await published(owner, "Onat prepares the deck.");
  await published(owner, "Talha prepares the deck.");
  const foreign = await published(randomUUID(), "Another account's deck owner.");
  const search = createNoteSearchStore(database.db);
  for (const input of [
    { query: "deck", vector: vector() },
    { query: "deck", vector: null },
    { query: "", vector: vector() },
  ]) {
    const scoped = await search.candidates(owner, input, 5, open.note.id);
    expect(scoped.passages.map((item) => item.text)).toEqual(["Onat prepares the deck."]);
    expect(scoped.coverage.ready).toBe(1);
    const other = await search.candidates(owner, input, 5, foreign.note.id);
    expect(other.passages).toEqual([]);
    expect(other.coverage.ready).toBe(0);
  }
});

it("admits and reads typing results in two statements, including a miss with coverage", async () => {
  const owner = randomUUID();
  await published(owner, "Rehearsal notes");
  const { admit, search, queries } = observedSearch();
  for (const query of ["rehear", "absent"]) {
    queries.length = 0;
    expect(await admit(owner)).toEqual({ allowed: true });
    const result = await search.candidates(owner, { query, vector: null });
    expect(result.passages).toHaveLength(query === "absent" ? 0 : 1);
    expect(result.coverage).toEqual({ ready: 1, pending: 0, failed: 0 });
    expect(queries).toHaveLength(2);
  }
});

it("finds owned notes by word prefix before and after edits, without an index", async () => {
  const owner = randomUUID();
  const notesStore = createNoteStore(database.db);
  const created = await notesStore.create(owner, {
    title: "Launch plan",
    content: "First line.\n\nThe Atlas demo is on Friday.",
    createdAt: "2026-12-10T10:00:00.000Z",
  });
  await notesStore.create(randomUUID(), {
    title: "Atlas secret",
    content: "Another account's Atlas note.",
    createdAt: "2026-12-10T10:00:00.000Z",
  });
  const search = createNoteSearchStore(database.db);

  const typed = await search.candidates(owner, { query: "atl", vector: null });
  expect(typed.passages).toEqual([
    expect.objectContaining({
      text: "The Atlas demo is on Friday.",
      score: null,
      match: "lexical",
      source: expect.objectContaining({ noteId: created.note.id }),
    }),
  ]);
  expect(typed.coverage).toEqual({ ready: 0, pending: 1, failed: 0 });

  expect(
    (
      await notesStore.update(owner, created.note.id, 1, {
        title: "Launch plan",
        content: "Moved to Monday.",
      })
    ).status,
  ).toBe("saved");
  expect((await search.candidates(owner, { query: "atlas", vector: null })).passages).toEqual([]);
  expect(
    (await search.candidates(owner, { query: "monday", vector: null })).passages.map(
      (item) => item.source.version,
    ),
  ).toEqual([JSON.stringify(`${created.note.id}:2`)]);
  // A title-only match points at the note's first passage.
  expect(
    (await search.candidates(owner, { query: "launch", vector: null })).passages.map(
      (item) => item.text,
    ),
  ).toEqual(["Moved to Monday."]);
});

it("fuses a passage found by both rankings into one result", async () => {
  const owner = randomUUID();
  await published(owner, "Quarterly budget review.");
  const { search, queries, project } = observedSearch();
  const result = await search.candidates(owner, {
    query: "budget",
    vector: vector(),
  });
  expect(result.passages).toEqual([
    expect.objectContaining({ text: "Quarterly budget review.", match: "both" }),
  ]);
  expect(result.passages[0].score).toBeCloseTo(1);
  expect(project).toHaveBeenCalledTimes(1);
  expect(queries).toHaveLength(5);
});

it("requires every query word so question filler does not match unrelated notes", async () => {
  const owner = randomUUID();
  await createNoteStore(database.db).create(owner, {
    title: "Garden",
    content: "Tomatoes grow in the sun.",
    createdAt: "2026-12-10T10:00:00.000Z",
  });
  const search = createNoteSearchStore(database.db);
  expect(
    (await search.candidates(owner, { query: "Do koalas sleep in trees?", vector: null })).passages,
  ).toEqual([]);
  expect(
    (await search.candidates(owner, { query: "tomatoes su", vector: null })).passages,
  ).toHaveLength(1);
});

it.each([
  { word: "İstanbul", queries: ["İstanbul", "istanbul", "ist"] },
  { word: "हिन्दी", queries: ["हिन्दी", "हिन्"] },
])("finds $word and its passage by the words people type", async ({ word, queries }) => {
  const owner = randomUUID();
  const content = `Ferry timetable.\n\nWe moved to ${word} in May.`;
  const created = await createNoteStore(database.db).create(owner, {
    title: "Moving",
    content,
    createdAt: "2026-12-12T10:00:00.000Z",
  });
  const search = createNoteSearchStore(database.db);
  for (const query of queries) {
    const { passages } = await search.candidates(owner, { query, vector: null });
    expect(
      passages.map((item) => item.text),
      query,
    ).toEqual([`We moved to ${word} in May.`]);
    // The source range drives the highlight when the passage is opened.
    const source = passages[0].source;
    if (source.kind !== "markdown") throw new Error("Expected a Markdown source");
    expect(source.noteId).toBe(created.note.id);
    expect(content.slice(source.startOffset, source.endOffset)).toBe(passages[0].text);
  }
});

it("derives the same plain text in Postgres as noteContentPlainText", async () => {
  const text = (value: string, styles = {}) => ({ type: "text", text: value, styles });
  const documents = [
    "# Markdown\n\n**At**las stays one word.",
    {
      format: "blocknote",
      schemaVersion: 1,
      blocks: [
        {
          id: "split",
          type: "paragraph",
          props: {},
          content: [text("At"), text("las", { bold: true }), text(" demo 😀")],
          children: [
            {
              id: "child",
              type: "checkListItem",
              props: { checked: false },
              content: [
                text("See "),
                { type: "link", href: "https://example.test/plan", content: [text("plan")] },
              ],
              children: [],
            },
          ],
        },
        {
          id: "table",
          type: "table",
          props: {},
          content: {
            type: "tableContent",
            columnWidths: [null, null],
            rows: [
              {
                cells: [
                  [text("Com"), text("pact", { italic: true })],
                  { type: "tableCell", props: {}, content: [text("Structured")] },
                ],
              },
            ],
          },
          children: [],
        },
      ],
    },
  ] as NoteContent[];
  for (const content of documents) {
    const result = await database.db.execute<{ text: string }>(
      sql`SELECT note_search_text(${JSON.stringify(content)}::jsonb) AS text`,
    );
    expect(result.rows[0].text).toBe(noteContentPlainText(content));
  }
});

it("matches a word split across styled spans", async () => {
  const owner = randomUUID();
  await createNoteStore(database.db).create(owner, {
    title: "Styled",
    content: blockNoteDocumentSchema.parse({
      format: "blocknote",
      schemaVersion: 1,
      blocks: [
        {
          id: "styled",
          type: "paragraph",
          props: {},
          content: [
            { type: "text", text: "At", styles: {} },
            { type: "text", text: "las launch", styles: { bold: true } },
          ],
          children: [],
        },
      ],
    }),
    createdAt: "2026-12-10T10:00:00.000Z",
  });
  const result = await createNoteSearchStore(database.db).candidates(owner, {
    query: "atlas",
    vector: null,
  });
  expect(result.passages.map((item) => item.match)).toEqual(["lexical"]);
});

it("derives the search vector when the session search_path is empty, as during pg_restore", async () => {
  const text = (value: string) => ({ type: "text", text: value, styles: {} });
  const content = {
    format: "blocknote",
    schemaVersion: 1,
    blocks: [
      {
        id: "parent",
        type: "paragraph",
        props: {},
        content: [{ type: "link", href: "https://example.test/ferry", content: [text("Ferry")] }],
        children: [
          { id: "child", type: "paragraph", props: {}, content: [text("timetable")], children: [] },
        ],
      },
    ],
  };
  const lexemes = await database.db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL search_path = ''`);
    const inserted = await tx.execute<{ id: string }>(sql`
      INSERT INTO public.notes (owner_id, title, content, created_at, updated_at)
      VALUES (${randomUUID()}, 'Restore', ${JSON.stringify(content)}::jsonb, now(), now())
      RETURNING id
    `);
    await tx.execute(sql`
      UPDATE public.notes SET content = jsonb_set(content, '{blocks,0,children,0,content,0,text}',
        '"schedule"') WHERE id = ${inserted.rows[0].id}
    `);
    const result = await tx.execute<{ words: string[] }>(sql`
      SELECT tsvector_to_array(search_vector) AS words FROM public.notes
      WHERE id = ${inserted.rows[0].id}
    `);
    return result.rows[0].words;
  });
  expect(lexemes).toEqual(expect.arrayContaining(["restore", "ferry", "schedule"]));
  expect(lexemes).not.toContain("timetable");
});
