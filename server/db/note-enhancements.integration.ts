import { historyListSchema } from "../../shared/history.ts";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vite-plus/test";
import {
  ENHANCEMENT_VERSION_LIMIT,
  noteEnhancementSchema,
  noteEnhancementsSchema,
} from "../../shared/enhancements.ts";
import { createApp } from "../app.ts";
import { createDurableOrganizeRuns, type DurableOrganizer } from "../organize-runs.ts";
import { openDatabase, readTestDatabaseUrl } from "./connection.ts";
import { applyMigrations } from "./migrations.ts";
import { withoutRepeatedTitle } from "./note-enhancements.ts";
import { createNoteStore, noteTag } from "./notes.ts";
import { createOrganizeRunStore } from "./organize-runs.ts";
import {
  noteDrafts,
  noteEnhancements,
  notes,
  organizeRuns,
  noteHistory,
  noteIndexIntents,
} from "./schema.ts";

// Hono, ownership-scoped storage, migrations and PostgreSQL transactions are real.
// Authentication and eve are synthetic; no WorkOS or model/provider claim is made.
const databaseName = `atlas_enhanced_${randomUUID().replaceAll("-", "")}`;
let admin: Pool;
let connection: ReturnType<typeof openDatabase>;

beforeAll(async () => {
  const url = new URL(readTestDatabaseUrl(process.env));
  admin = new Pool({ connectionString: url.href });
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  url.pathname = `/${databaseName}`;
  connection = openDatabase(url.href);
  await applyMigrations(connection.db);
});
afterEach(async () => {
  await connection.db.delete(noteEnhancements);
  await connection.db.delete(noteDrafts);
  await connection.db.delete(organizeRuns);
  await connection.db.delete(notes);
});
afterAll(async () => {
  await connection?.close();
  if (admin) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.end();
    }
  }
});

async function fixture() {
  const owner = randomUUID();
  const notesStore = createNoteStore(connection.db);
  const source = await notesStore.create(owner, {
    title: "Weekly sync",
    content: "Ship search, then titles.",
    createdAt: "2026-12-10T09:00:00.000Z",
  });
  const noteId = source.note.id;
  let generated = 0;
  const runtime: DurableOrganizer = {
    allocate: async ({ operationId }) => ({
      sessionId: `session-${operationId}`,
      deliveryId: null,
    }),
    submit: async ({ sessionId, operationId }) => ({
      sessionId,
      deliveryId: `delivery-${operationId}`,
    }),
    inspect: async () => {
      generated += 1;
      return {
        status: "draft",
        draft: {
          // The organizer proposes its own title. It opens with the note's title first, then
          // with its own.
          title: "Search rollout",
          markdown: `# ${generated === 1 ? "Weekly sync" : "Search rollout"}\n\n- Version ${generated}: ship search, then titles.`,
          sources: [],
        },
        completedAt: Date.now(),
      };
    },
    retire: async () => ({ status: "ended" }),
  };
  const organizer = createDurableOrganizeRuns({
    store: createOrganizeRunStore(connection.db),
    runtimeUrl: "https://organizer.example",
    runtimeFor: () => runtime,
    resultRetentionMs: 60_000,
    now: () => Date.now(),
  });
  const app = createApp(
    async (request) => {
      const id = request.headers.get("X-Test-Owner");
      return id ? { userId: id } : null;
    },
    { notes: notesStore, organizer },
  );
  const request = (path: string, init: RequestInit = {}, identity = owner) => {
    const headers = new Headers(init.headers);
    headers.set("X-Test-Owner", identity);
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    return app.request(`/api${path}`, { ...init, headers });
  };
  const revision = async () =>
    (await connection.db.select().from(notes).where(eq(notes.id, noteId)))[0]!.revision;
  /** Starts, completes and returns one organize run of the note at its current revision. */
  async function run() {
    const started = await request(`/notes/${noteId}/organize`, {
      method: "POST",
      headers: { "If-Match": noteTag(noteId, await revision()) },
    });
    expect(started.status).toBe(202);
    const { runId } = (await started.json()) as { runId: string };
    expect((await request(`/organize-runs/${runId}`)).status).toBe(200);
    return runId;
  }
  async function enhance(runId?: string) {
    const response = await request(`/organize-runs/${runId ?? (await run())}/enhance`, {
      method: "POST",
    });
    expect(response.status).toBe(200);
    return noteEnhancementSchema.parse(await response.json());
  }
  const read = async (identity = owner) => {
    const response = await request(`/notes/${noteId}/enhanced`, {}, identity);
    return { status: response.status, body: await response.json() };
  };
  return { owner, noteId, notesStore, request, revision, run, enhance, read };
}

it("publishes a run as the note's Enhanced layer without touching the note, once per run", async () => {
  const f = await fixture();
  const runId = await f.run();
  const first = await f.enhance(runId);
  expect(first).toMatchObject({
    noteId: f.noteId,
    version: 1,
    basedOnRevision: 1,
    stale: false,
    editedAt: null,
    // The heading repeating the note's title is dropped; Enhanced is shown under that title.
    content: "- Version 1: ship search, then titles.",
  });
  expect(await f.enhance(runId)).toEqual(first);
  const [note] = await connection.db.select().from(notes).where(eq(notes.id, f.noteId));
  expect(note).toMatchObject({ content: "Ship search, then titles.", revision: 1 });
  expect(await connection.db.select().from(noteDrafts)).toEqual([]);
  // A delivered run is retired, so it cannot become a second version or a draft.
  expect((await f.request(`/organize-runs/${runId}/handoff`, { method: "POST" })).status).not.toBe(
    200,
  );
  expect(await connection.db.select().from(noteEnhancements)).toHaveLength(1);
});

it("returns the published version to its owner's retry after the run's metadata is purged", async () => {
  const f = await fixture();
  const runId = await f.run();
  const first = await f.enhance(runId);
  await connection.db
    .update(organizeRuns)
    .set({ expiresAt: "2000-01-01T00:00:00Z" })
    .where(eq(organizeRuns.id, runId));
  await createOrganizeRunStore(connection.db).purgeExpired();
  expect(await connection.db.select().from(organizeRuns)).toEqual([]);

  expect(await f.enhance(runId)).toEqual(first);
  const stranger = randomUUID();
  expect(
    (await f.request(`/organize-runs/${runId}/enhance`, { method: "POST" }, stranger)).status,
  ).toBe(404);
});

it("returns the organizer's original input only when a version is read with include=original", async () => {
  const f = await fixture();
  const first = await f.enhance();
  const version = async (query = "") =>
    (await f.request(`/notes/${f.noteId}/enhanced/versions/${first.version}${query}`)).json();
  expect(await version()).not.toHaveProperty("original");
  expect((await f.read()).body).not.toHaveProperty("current.original");
  expect(await version("?include=original")).toHaveProperty("original");
});

it("keeps versions newest first, marks a version stale after the note changes and hides it from others", async () => {
  const f = await fixture();
  await f.enhance();
  await f.notesStore.update(f.owner, f.noteId, 1, {
    title: "Weekly sync",
    content: "Ship search, then titles, then drafts.",
  });
  const before = noteEnhancementsSchema.parse((await f.read()).body);
  expect(before.current).toMatchObject({ version: 1, basedOnRevision: 1, stale: true });
  await f.enhance();
  const after = noteEnhancementsSchema.parse((await f.read()).body);
  expect(after.current).toMatchObject({ version: 2, basedOnRevision: 2, stale: false });
  expect(after.versions.map((item) => item.version)).toEqual([2, 1]);
  const old = await f.request(`/notes/${f.noteId}/enhanced/versions/1`);
  expect(noteEnhancementSchema.parse(await old.json())).toMatchObject({ version: 1, stale: true });

  const stranger = randomUUID();
  expect((await f.read(stranger)).status).toBe(404);
  expect((await f.request(`/notes/${f.noteId}/enhanced/versions/1`, {}, stranger)).status).toBe(
    404,
  );
});

it("rejects an edit queued behind publication without changing history", async () => {
  const f = await fixture();
  const first = await f.enhance();
  const run = await f.run();
  const waitForLocks = (count: number) =>
    vi.waitFor(
      async () => {
        const result = await admin.query<{ waiting: number }>(
          "select count(*)::int as waiting from pg_stat_activity where datname=$1 and wait_event_type='Lock'",
          [databaseName],
        );
        expect(result.rows[0]?.waiting).toBe(count);
      },
      { timeout: 5000, interval: 10 },
    );

  // Hold the note until publication is first in the PostgreSQL lock queue.
  let publish!: ReturnType<typeof f.enhance>;
  let edit!: Promise<Response>;
  await connection.db.transaction(async (tx) => {
    await tx
      .select({ id: notes.id })
      .from(notes)
      .where(eq(notes.id, f.noteId))
      .for("no key update");
    publish = f.enhance(run);
    await waitForLocks(1);
    edit = Promise.resolve(
      f.request(`/notes/${f.noteId}/enhanced`, {
        method: "PUT",
        headers: { "If-Match": first.etag },
        body: JSON.stringify({ content: "Late edit" }),
      }),
    );
    await Promise.race([waitForLocks(2), edit]);
  });
  expect((await publish).version).toBe(2);
  expect((await edit).status).toBe(412);
  const [previous] = await connection.db
    .select()
    .from(noteEnhancements)
    .where(eq(noteEnhancements.version, 1));
  expect(previous?.content).toBe(first.content);
});

it("edits only the current version under If-Match and records the hand edit", async () => {
  const f = await fixture();
  const first = await f.enhance();
  const put = (etag: string | undefined, content: unknown) =>
    f.request(`/notes/${f.noteId}/enhanced`, {
      method: "PUT",
      headers: etag === undefined ? {} : { "If-Match": etag },
      body: JSON.stringify({ content }),
    });
  expect((await put(undefined, "Edited")).status).toBe(428);
  const edited = await put(first.etag, "Edited by hand");
  expect(edited.status).toBe(200);
  const saved = noteEnhancementSchema.parse(await edited.json());
  expect(saved).toMatchObject({ version: 1, content: "Edited by hand" });
  expect(saved.editedAt).not.toBeNull();
  expect(saved.etag).not.toBe(first.etag);
  expect((await put(first.etag, "Lost update")).status).toBe(412);
  // Saving the same content again is not an edit: the tag and the edit time stay.
  const repeated = await put(saved.etag, "Edited by hand");
  expect(repeated.status).toBe(200);
  expect(noteEnhancementSchema.parse(await repeated.json())).toMatchObject({
    etag: saved.etag,
    editedAt: saved.editedAt,
  });
  // A regenerated version leaves the edited one in history and is not itself edited.
  const next = await f.enhance();
  expect(next).toMatchObject({ version: 2, editedAt: null });
  expect((await put(saved.etag, "Edit of an old version")).status).toBe(412);
  const history = noteEnhancementsSchema.parse((await f.read()).body).versions;
  expect(history.find((item) => item.version === 1)?.editedAt).toBe(saved.editedAt);
});

it("keeps Enhanced text that is valid JSON as text", async () => {
  const f = await fixture();
  const first = await f.enhance();
  // A model once wrote its whole reply as JSON text; reading it back as an object broke publishing.
  const content = '{"title":"Plan","markdown":"## Steps"}';
  const edited = await f.request(`/notes/${f.noteId}/enhanced`, {
    method: "PUT",
    headers: { "If-Match": first.etag },
    body: JSON.stringify({ content }),
  });
  expect(edited.status).toBe(200);
  expect((await f.read()).body).toMatchObject({ current: { content } });
});

it(`keeps the last ${ENHANCEMENT_VERSION_LIMIT} versions and deletes them with the note`, async () => {
  const f = await fixture();
  for (let index = 0; index <= ENHANCEMENT_VERSION_LIMIT; index += 1) await f.enhance();
  const { current, versions } = noteEnhancementsSchema.parse((await f.read()).body);
  // A heading repeating the proposed title is dropped on publish, like the note's own.
  expect(current?.content).toMatch(/^- Version \d+: ship search, then titles\.$/);
  expect(versions.map((item) => item.version)).toEqual(
    Array.from(
      { length: ENHANCEMENT_VERSION_LIMIT },
      (_, index) => ENHANCEMENT_VERSION_LIMIT + 1 - index,
    ),
  );
  expect((await f.notesStore.delete(f.owner, f.noteId, await f.revision())).status).toBe("deleted");
  expect(await connection.db.select().from(noteEnhancements)).toEqual([]);
});

it("does not publish a request run, which has no note to enhance", async () => {
  const f = await fixture();
  const started = await f.request("/organize-runs", {
    method: "POST",
    headers: { "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ kind: "request", text: "Draft a packing list." }),
  });
  expect(started.status).toBe(202);
  const { runId } = (await started.json()) as { runId: string };
  expect((await f.request(`/organize-runs/${runId}`)).status).toBe(200);
  expect((await f.request(`/organize-runs/${runId}/enhance`, { method: "POST" })).status).toBe(409);
});

it("drops only a leading heading that repeats the note's or the proposed title", () => {
  const titles = ["Weekly sync", "Search rollout"];
  expect(withoutRepeatedTitle("## weekly  SYNC\n\nBody", titles)).toBe("Body");
  expect(withoutRepeatedTitle("# Search rollout\n\nBody", titles)).toBe("Body");
  expect(withoutRepeatedTitle("# Other\n\nBody", titles)).toBe("# Other\n\nBody");
  expect(withoutRepeatedTitle("# Weekly sync", titles)).toBe("# Weekly sync");
});

it("checkpoints edit bursts, AI edits and restores independently, scoped to the note owner", async () => {
  const f = await fixture();
  const path = `/notes/${f.noteId}`,
    history = path + "/history/plain";
  const list = async () =>
    historyListSchema.parse(await (await f.request(history)).json()).versions;
  const [initial] = await list();
  expect(initial).toMatchObject({ kind: "initial", title: "Weekly sync" });
  expect(initial).not.toHaveProperty("content");
  const route = history + "/" + initial!.id;
  expect(await (await f.request(route)).json()).toMatchObject({
    content: "Ship search, then titles.",
  });
  const change = async (title: string, ai = false) => {
    const result = await f.request(path, {
      method: "PUT",
      headers: {
        "If-Match": noteTag(f.noteId, await f.revision()),
        ...(ai ? { "X-Atlas-Edit": "ai" } : {}),
      },
      body: JSON.stringify({ title, content: "Edited" }),
    });
    expect(result.status).toBe(200);
  };
  await change("a");
  const first = (await list())[0]!;
  await change("ab");
  expect((await f.request(history + "/" + first.id)).status).toBe(404);
  await connection.db
    .update(noteHistory)
    .set({ createdAt: "2025-01-01T00:00:00.000Z" })
    .where(eq(noteHistory.kind, "edit"));
  await change("abc");
  await change("AI", true);
  await change("abcd");
  expect((await list()).map((v) => [v.kind, v.title])).toEqual([
    ["edit", "abcd"],
    ["ai", "AI"],
    ["edit", "abc"],
    ["edit", "ab"],
    ["initial", "Weekly sync"],
  ]);
  const other = randomUUID();
  const restore = route + "/restore";
  const post = { method: "POST", headers: { "If-Match": noteTag(f.noteId, 6) } };
  expect((await f.request(history, {}, other)).status).toBe(404);
  expect((await f.request(route, {}, other)).status).toBe(404);
  expect((await f.request(restore, post, other)).status).toBe(404);
  expect((await f.request(restore, { method: "POST" })).status).toBe(428);
  const responses = await Promise.all([f.request(restore, post), f.request(restore, post)]);
  expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 412]);
  const success = responses.find((r) => r.status === 200)!;
  expect(success.headers.get("ETag")).toBe(noteTag(f.noteId, 7));
  expect(await success.json()).toMatchObject({
    title: "Weekly sync",
    content: "Ship search, then titles.",
  });
  expect((await list()).slice(0, 2).map((v) => v.kind)).toEqual(["restore", "edit"]);
  expect((await connection.db.select().from(noteIndexIntents))[0]?.revision).toBe(7);
  for (let i = 0; i < 51; i++) await change("v" + i, true);
  const kept = await list();
  expect(kept).toHaveLength(50);
  expect(kept.at(-1)?.title).toBe("v1");
  expect((await f.request(route)).status).toBe(404);
  await f.notesStore.delete(f.owner, f.noteId, await f.revision());
  expect(await connection.db.select().from(noteHistory)).toHaveLength(0);
});

it("restores Enhanced with its original source revision, protects hand edits and leaves My notes alone", async () => {
  const f = await fixture();
  const path = `/notes/${f.noteId}`,
    history = path + "/history/enhanced";
  const list = async () =>
    historyListSchema.parse(await (await f.request(history)).json()).versions;
  expect(await list()).toEqual([]);
  const initial = await f.enhance();
  const [version] = await list();
  const restore = history + "/" + version!.id + "/restore";
  const changed = await f.request(path + "/enhanced", {
    method: "PUT",
    headers: { "If-Match": initial.etag },
    body: JSON.stringify({ content: "My edit" }),
  });
  expect(changed.status).toBe(200);
  await f.notesStore.update(f.owner, f.noteId, 1, { title: "Changed", content: "Current source" });
  const second = await f.enhance();
  const post = { method: "POST", headers: { "If-Match": second.etag } };
  expect((await f.request(restore, post, randomUUID())).status).toBe(404);
  const restored = await f.request(restore, post);
  expect(restored.status).toBe(200);
  const result = noteEnhancementSchema.parse(await restored.json());
  expect(restored.headers.get("ETag")).toBe(result.etag);
  expect(result).toMatchObject({
    content: initial.content,
    stale: true,
    basedOnRevision: 1,
    version: 3,
  });
  expect(result.editedAt).not.toBeNull();
  expect((await f.request(restore, post)).status).toBe(412);
  expect((await list()).map((v) => v.kind)).toEqual(["restore", "ai", "edit", "ai"]);
  expect(await f.revision()).toBe(2);
});
