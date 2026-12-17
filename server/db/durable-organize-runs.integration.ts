import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vite-plus/test";
import {
  createDurableOrganizeRuns,
  ORGANIZE_METADATA_RETENTION_MS,
  type DurableOrganizer,
} from "../organize-runs.ts";
import { openDatabase, readTestDatabaseUrl } from "./connection.ts";
import { applyMigrations } from "./migrations.ts";
import { createNoteStore } from "./notes.ts";
import { createOrganizeRunStore } from "./organize-runs.ts";
import { notes, organizeRuns } from "./schema.ts";

const databaseName = `atlas_runs_${randomUUID().replaceAll("-", "")}`;
const origin = "https://organizer-revision-one.example";
const noteInput = { title: "Source", content: "Keep 42.", createdAt: "2026-11-01T00:00:00Z" };
let admin: Pool;
let connection: ReturnType<typeof openDatabase>;
let otherConnection: ReturnType<typeof openDatabase>;
let databaseUrl: string;

beforeAll(async () => {
  const url = new URL(readTestDatabaseUrl(process.env));
  admin = new Pool({ connectionString: url.href });
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  url.pathname = `/${databaseName}`;
  databaseUrl = url.href;
  connection = openDatabase(databaseUrl);
  otherConnection = openDatabase(databaseUrl);
  await applyMigrations(connection.db);
});
afterEach(async () => {
  await connection.db.delete(organizeRuns);
  await connection.db.delete(notes);
});
afterAll(async () => {
  await connection?.close();
  await otherConnection?.close();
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
  const noteStore = createNoteStore(connection.db);
  const note = await noteStore.create(owner, noteInput);
  const store = createOrganizeRunStore(connection.db);
  let clock = Date.now() + 60_000;
  let acceptedResponseLost = false;
  let cleanupResponseLost = false;
  let cleanupUnavailable = false;
  let duringInspection: (() => Promise<void>) | undefined;
  let observation: Awaited<ReturnType<DurableOrganizer["inspect"]>> = {
    status: "running",
    phase: "writing",
  };
  const submissions: string[] = [];
  const allocations: string[] = [];
  const payloads: unknown[] = [];
  const destinations: string[] = [];
  const sessions = new Map<string, { sessionId: string; deliveryId: string | null }>();
  const retired = new Set<string>();
  let inspections = 0;
  const runtime: DurableOrganizer = {
    async allocate({ operationId }) {
      allocations.push(operationId);
      let ref = sessions.get(operationId);
      if (!ref) {
        ref = { sessionId: `session-${operationId}`, deliveryId: null };
        sessions.set(operationId, ref);
      }
      return { sessionId: ref.sessionId, deliveryId: null };
    },
    async submit({ sessionId, operationId, note: input }) {
      // A different connection must see the empty session before any model turn is sent.
      const committed = await createOrganizeRunStore(otherConnection.db).read(owner, operationId);
      expect(committed?.runtime?.sessionId).toBe(sessionId);
      submissions.push(operationId);
      payloads.push(input);
      if (retired.has(sessionId)) return { status: "expired" };
      const ref = { sessionId, deliveryId: `delivery-${operationId}` };
      sessions.set(operationId, ref);
      if (acceptedResponseLost) {
        acceptedResponseLost = false;
        throw new Error("Lost acceptance response");
      }
      return ref;
    },
    async inspect() {
      inspections += 1;
      const change = duringInspection;
      duringInspection = undefined;
      await change?.();
      return observation;
    },
    async retire(ref) {
      if (cleanupUnavailable) throw new Error("Temporary cleanup outage");
      const wasRetired = retired.has(ref.sessionId);
      retired.add(ref.sessionId);
      if (cleanupResponseLost) {
        cleanupResponseLost = false;
        throw new Error("Lost retirement receipt");
      }
      return { status: wasRetired ? "expired" : "ended" };
    },
  };
  const wakes: string[] = [];
  const manager = (db = connection.db, runtimeUrl = origin) =>
    createDurableOrganizeRuns({
      onRecoveryNeeded: (kind) => wakes.push(kind),
      store: createOrganizeRunStore(db),
      runtimeUrl,
      runtimeFor: (url) => {
        destinations.push(url);
        return runtime;
      },
      resultRetentionMs: 1_000,
      now: () => clock,
    });
  const start = async (backend = manager()) => {
    const result = await backend.start(owner, note.note.id);
    if (!("runId" in result)) throw new Error("Expected owned run");
    return result.runId;
  };
  return {
    owner,
    note,
    noteStore,
    store,
    runtime,
    wakes,
    manager,
    start,
    submissions,
    allocations,
    payloads,
    sessions,
    retired,
    destinations,
    inspections: () => inspections,
    clock: () => clock,
    observe: (next: Awaited<ReturnType<DurableOrganizer["inspect"]>>) => {
      observation = next;
    },
    duringInspection: (change: () => Promise<void>) => {
      duringInspection = change;
    },
    loseAcceptance: () => {
      acceptedResponseLost = true;
    },
    loseCleanup: () => {
      cleanupResponseLost = true;
    },
    failCleanup: (fail: boolean) => {
      cleanupUnavailable = fail;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    complete: () => {
      observation = {
        status: "draft",
        draft: { markdown: "# Organized\nKeep 42.", sources: [] },
        completedAt: clock,
      };
    },
  };
}

it("coalesces concurrent starts across API pools and reconnects to the same draft", async () => {
  const f = await fixture();
  const [first, second] = await Promise.all([f.start(), f.start(f.manager(otherConnection.db))]);
  expect(first).toBe(second);
  expect(f.submissions).toEqual([first]);
  f.complete();
  const draft = await f.manager(otherConnection.db).read(f.owner, first);
  expect(draft).toEqual({
    status: "draft",
    draft: { markdown: "# Organized\nKeep 42.", sources: [] },
    source: { noteId: f.note.note.id, revision: 1, stale: false },
  });
  expect(await f.manager().read(f.owner, first)).toEqual(draft);
  expect(f.inspections()).toBe(1);
  expect(await f.noteStore.read(f.owner, f.note.note.id)).toEqual(f.note);
});

it("reads five simultaneous runs without exhausting its five-connection pool", async () => {
  // Five owners share one pool, because one owner may not hold five active runs.
  const owners = await Promise.all(Array.from({ length: 5 }, () => fixture()));
  const runs = await Promise.all(owners.map((f) => f.start()));
  for (const f of owners) f.complete();
  const results = await Promise.all(
    owners.map((f, index) => f.manager().read(f.owner, runs[index])),
  );
  expect(results.map((result) => result.status)).toEqual(Array(5).fill("draft"));
});

it("persists available usage before retiring history and keeps only metadata for 48 hours", async () => {
  const f = await fixture();
  const runId = await f.start();
  const usage = { inputTokens: 120, outputTokens: 35, costUsd: 0.004, complete: true };
  f.observe({
    status: "draft",
    draft: { markdown: "Private generated text", sources: [] },
    completedAt: f.clock(),
    usage,
  });
  await f.manager().read(f.owner, runId);
  expect((await f.store.read(f.owner, runId))?.usage).toEqual(usage);
  expect(await f.manager().acknowledge(f.owner, runId)).toEqual({ status: "expired" });
  const retired = await f.store.read(f.owner, runId);
  expect(retired).toMatchObject({
    usage,
    input: null,
    runtime: null,
    state: { status: "expired" },
    active: false,
  });
  expect(retired?.expiresAt).toBe(f.clock() + 48 * 60 * 60 * 1_000);
  expect(ORGANIZE_METADATA_RETENTION_MS).toBe(48 * 60 * 60 * 1_000);
  await f.store.purgeExpired();
  expect(await f.store.read(f.owner, runId)).toBeDefined();
  await connection.db.update(organizeRuns).set({ expiresAt: "2000-01-01T00:00:00Z" });
  await f.store.purgeExpired();
  expect(await f.store.read(f.owner, runId)).toBeUndefined();
});

it("collects partial usage on cancellation without requiring a browser read or double counting retries", async () => {
  const f = await fixture();
  const runId = await f.start();
  const usage = { inputTokens: 40, outputTokens: 7, complete: false };
  f.observe({ status: "running", phase: "writing", usage });
  f.failCleanup(true);
  expect(await f.manager().cancel(f.owner, runId)).toEqual({
    status: "failed",
    reason: "cleanup_failed",
  });
  expect((await f.store.read(f.owner, runId))?.usage).toEqual(usage);
  expect(await f.manager().start(f.owner, f.note.note.id)).toEqual({
    runId,
    status: "cleanup_pending",
  });
  f.failCleanup(false);
  expect(await f.manager(otherConnection.db).cancel(f.owner, runId)).toEqual({
    status: "cancelled",
  });
  expect((await f.store.read(f.owner, runId))?.usage).toEqual(usage);
  expect(f.submissions).toHaveLength(1);
  const next = await f.manager().start(f.owner, f.note.note.id);
  expect(next).not.toHaveProperty("status");
  expect(next).not.toEqual({ runId });
});

it("derives stalled progress from runtime activity instead of resetting it on polls or reconnect", async () => {
  const f = await fixture();
  const runId = await f.start();
  const lastProgressAt = f.clock();
  f.observe({
    status: "running",
    phase: "researching",
    phaseStartedAt: lastProgressAt,
    lastProgressAt,
  });
  expect(await f.manager().read(f.owner, runId)).toEqual({
    status: "running",
    phase: "researching",
    phaseStartedAt: lastProgressAt,
    lastProgressAt,
    stalled: false,
  });
  f.advance(180_000);
  expect(await f.manager(otherConnection.db).read(f.owner, runId)).toMatchObject({
    lastProgressAt,
    stalled: true,
  });
  f.observe({
    status: "running",
    phase: "writing",
    phaseStartedAt: f.clock(),
    lastProgressAt: f.clock(),
  });
  expect(await f.manager().read(f.owner, runId)).toMatchObject({
    phase: "writing",
    stalled: false,
  });
  f.advance(600_000);
  expect(await f.manager().read(f.owner, runId)).toMatchObject({ stalled: true });
  expect(f.submissions).toHaveLength(1);
});

it("commits usage before remote retirement even when terminal database finalization rolls back", async () => {
  const f = await fixture();
  const runId = await f.start();
  const usage = { inputTokens: 30, outputTokens: 4, complete: false };
  f.observe({ status: "running", phase: "writing", usage });
  const failing = createDurableOrganizeRuns({
    store: {
      ...f.store,
      withRun: (owner, id, operate) =>
        f.store.withRun(owner, id, (record, save, readSource) =>
          operate(
            record,
            async (next) => {
              if (!next.active) throw new Error("Injected terminal commit failure");
              await save(next);
            },
            readSource,
          ),
        ),
    },
    runtimeUrl: origin,
    runtimeFor: () => ({
      ...f.runtime,
      retire: async (ref) => {
        // An independent connection sees committed counters before eve destroys its history.
        expect(
          (await createOrganizeRunStore(otherConnection.db).read(f.owner, runId))?.usage,
        ).toEqual(usage);
        return f.runtime.retire(ref);
      },
    }),
    resultRetentionMs: 1_000,
    now: f.clock,
  });
  await expect(failing.cancel(f.owner, runId)).rejects.toThrow("Injected terminal commit failure");
  expect(f.retired.size).toBe(1);
  expect(await f.store.read(f.owner, runId)).toMatchObject({
    usage,
    active: true,
    input: null,
    state: { status: "cleaning" },
  });
  expect(await f.manager(otherConnection.db).cancel(f.owner, runId)).toEqual({
    status: "cancelled",
  });
  expect((await f.store.read(f.owner, runId))?.usage).toEqual(usage);
});

it.each(["edit", "delete"] as const)(
  "rechecks source %s after inspecting the runtime",
  async (change) => {
    const f = await fixture();
    const runId = await f.start();
    const competingNotes = createNoteStore(otherConnection.db);
    f.complete();
    f.duringInspection(async () => {
      if (change === "edit") {
        const result = await competingNotes.update(f.owner, f.note.note.id, 1, {
          title: "Concurrent edit",
          content: "Keep the user's newer source.",
        });
        expect(result.status).toBe("saved");
      } else {
        expect(await competingNotes.delete(f.owner, f.note.note.id, 1)).toEqual({
          status: "deleted",
        });
      }
    });
    const result = await f.manager().read(f.owner, runId);
    if (change === "edit") {
      expect(result).toMatchObject({ status: "draft", source: { revision: 1, stale: true } });
      expect(await competingNotes.read(f.owner, f.note.note.id)).toMatchObject({
        revision: 2,
        note: { title: "Concurrent edit", content: "Keep the user's newer source." },
      });
      expect(f.retired.size).toBe(0);
    } else {
      expect(result).toEqual({ status: "not_found" });
      expect(f.retired).toEqual(new Set([`session-${runId}`]));
      expect(await competingNotes.read(f.owner, f.note.note.id)).toBeUndefined();
    }
  },
);

it("inspects without holding the run lock and discards an answer that a cancel overtook", async () => {
  const f = await fixture();
  const runId = await f.start();
  f.complete();
  let cancelled: unknown;
  f.duringInspection(async () => {
    // A reader that held the row lock across inspect() would block this cancel forever.
    cancelled = await f.manager(otherConnection.db).cancel(f.owner, runId);
  });
  expect(await f.manager().read(f.owner, runId)).toEqual({ status: "cancelled" });
  expect(cancelled).toEqual({ status: "cancelled" });
  expect(f.retired).toEqual(new Set([`session-${runId}`]));
  expect(await f.store.read(f.owner, runId)).toMatchObject({
    active: false,
    state: { status: "cancelled" },
    runtime: null,
  });
});

it("recovers a lost acceptance with the same payload and pinned deployment after restart", async () => {
  const f = await fixture();
  f.loseAcceptance();
  await expect(f.start()).rejects.toThrow("Lost acceptance response");
  expect(f.wakes).toEqual(["organize"]);
  await f.noteStore.update(f.owner, f.note.note.id, 1, { title: "Changed", content: "New source" });
  const runId = await f.start(
    f.manager(otherConnection.db, "https://organizer-revision-two.example"),
  );
  expect(f.submissions).toEqual([runId, runId]);
  expect(f.sessions.size).toBe(1);
  expect(f.allocations).toEqual([runId]);
  expect(f.payloads).toEqual([
    { title: "Source", content: "Keep 42." },
    { title: "Source", content: "Keep 42." },
  ]);
  expect(new Set(f.destinations)).toEqual(new Set([origin]));
  f.complete();
  expect(await f.manager().read(f.owner, runId)).toMatchObject({
    status: "draft",
    source: { revision: 1, stale: true },
  });
});

it("never replaces an expired known session after an uncertain model submission", async () => {
  const f = await fixture();
  f.loseAcceptance();
  await expect(f.start()).rejects.toThrow("Lost acceptance response");
  const runId = f.submissions[0];
  const persisted = await f.store.read(f.owner, runId);
  expect(persisted?.runtime).toEqual({ sessionId: `session-${runId}`, deliveryId: null });
  f.retired.add(`session-${runId}`);
  expect(await f.manager(otherConnection.db).read(f.owner, runId)).toEqual({ status: "expired" });
  expect(await f.store.read(f.owner, runId)).toMatchObject({
    active: false,
    input: null,
    runtime: null,
    cleanupTarget: null,
  });
  expect(f.allocations).toEqual([runId]);
  expect(f.submissions).toEqual([runId, runId]);
});

it.each(["read", "sweep"] as const)(
  "%s never starts a pending run after source deletion",
  async (action) => {
    const f = await fixture();
    const pending = await f.store.claim(f.owner, f.note.note.id, origin);
    if (!pending) throw new Error("Expected owned pending handle");
    await f.noteStore.delete(f.owner, f.note.note.id, 1);
    const recovered = f.manager(otherConnection.db);
    if (action === "sweep")
      expect(await recovered.sweep()).toEqual({ checked: 1, retryPending: 0 });
    expect(await recovered.read(f.owner, pending.runId)).toEqual({ status: "not_found" });
    expect(f.allocations).toHaveLength(0);
    expect(f.submissions).toHaveLength(0);
    expect(f.inspections()).toBe(0);
    expect(await f.store.read(f.owner, pending.runId)).toMatchObject({
      active: false,
      input: null,
      runtime: null,
    });
  },
);

it("only retires the known session when a deleted source has an uncertain submission", async () => {
  const f = await fixture();
  f.loseAcceptance();
  await expect(f.start()).rejects.toThrow("Lost acceptance response");
  const runId = f.submissions[0];
  await f.noteStore.delete(f.owner, f.note.note.id, 1);
  expect(await f.manager(otherConnection.db).read(f.owner, runId)).toEqual({ status: "not_found" });
  expect(f.allocations).toEqual([runId]);
  expect(f.submissions).toEqual([runId]);
  expect(f.retired).toEqual(new Set([`session-${runId}`]));
  expect(f.inspections()).toBe(0);
  expect(await f.store.read(f.owner, runId)).toMatchObject({
    active: false,
    input: null,
    runtime: null,
  });
});

it("cancels an allocated database handle without starting remote work", async () => {
  const f = await fixture();
  const pending = await f.store.claim(f.owner, f.note.note.id, origin);
  if (!pending) throw new Error("Expected owned pending handle");
  expect(await f.manager().cancel(f.owner, pending.runId)).toEqual({ status: "cancelled" });
  expect(f.allocations).toHaveLength(0);
  expect(f.submissions).toHaveLength(0);
  expect(await f.store.read(f.owner, pending.runId)).toMatchObject({
    active: false,
    input: null,
    runtime: null,
  });
});

it("never discloses or mutates another owner's run or invokes the provider for it", async () => {
  const f = await fixture();
  const runId = await f.start();
  const other = f.manager(otherConnection.db);
  expect(await other.start("intruder", f.note.note.id)).toEqual({ status: "not_found" });
  expect(await other.read("intruder", runId)).toEqual({ status: "not_found" });
  expect(await other.cancel("intruder", runId)).toEqual({ status: "not_found" });
  expect(await other.acknowledge("intruder", runId)).toEqual({ status: "not_found" });
  expect(f.submissions).toEqual([runId]);
  expect(f.inspections()).toBe(0);
  expect(f.retired.size).toBe(0);
});

it("persists cleanup failure without content and retries after API replacement", async () => {
  const f = await fixture();
  const runId = await f.start();
  expect(await f.store.hasActiveRuns()).toBe(true);
  f.complete();
  await f.manager().read(f.owner, runId);
  f.failCleanup(true);
  expect(await f.manager().acknowledge(f.owner, runId)).toEqual({
    status: "failed",
    reason: "cleanup_failed",
  });
  const pending = await f.store.read(f.owner, runId);
  expect(pending).toMatchObject({
    active: true,
    input: null,
    state: { status: "failed", reason: "cleanup_failed" },
    cleanupTarget: { status: "expired" },
  });
  expect(pending?.runtime).not.toBeNull();
  // A failed cleanup stays claimable by the sweep without holding a recovery window open.
  expect(await f.store.hasActiveRuns()).toBe(false);
  expect((await f.store.pending(5)).map((run) => run.runId)).toEqual([runId]);
  expect(await f.manager(otherConnection.db).start(f.owner, f.note.note.id)).toEqual({
    runId,
    status: "cleanup_pending",
  });
  f.failCleanup(false);
  expect(await f.manager(otherConnection.db).acknowledge(f.owner, runId)).toEqual({
    status: "expired",
  });
  expect(await f.store.read(f.owner, runId)).toMatchObject({
    active: false,
    runtime: null,
    input: null,
    cleanupTarget: null,
  });
  expect(f.submissions).toEqual([runId]);
});

it("does not recreate a session when its successful retirement receipt was lost", async () => {
  const f = await fixture();
  const runId = await f.start();
  f.loseCleanup();
  expect(f.wakes).toEqual(["organize"]);
  expect(await f.manager().cancel(f.owner, runId)).toEqual({
    status: "failed",
    reason: "cleanup_failed",
  });
  expect(f.retired.size).toBe(1);
  expect(await f.manager(otherConnection.db).cancel(f.owner, runId)).toEqual({
    status: "cancelled",
  });
  f.complete();
  expect(await f.manager().read(f.owner, runId)).toEqual({ status: "cancelled" });
  expect(await f.manager().acknowledge(f.owner, runId)).toEqual({ status: "cancelled" });
  expect(f.submissions).toEqual([runId]);
  expect(f.inspections()).toBe(2);
  expect(f.wakes).toEqual(["organize", "organize"]);
});

it("expires unobserved output from completion time and sweeps without a browser", async () => {
  const f = await fixture();
  const runId = await f.start();
  f.complete();
  f.advance(1_001);
  expect(await f.manager(otherConnection.db).sweep()).toEqual({ checked: 1, retryPending: 0 });
  expect(await f.manager().read(f.owner, runId)).toEqual({ status: "expired" });
  expect(f.retired.size).toBe(1);
  expect(await f.store.read(f.owner, runId)).toMatchObject({
    active: false,
    input: null,
    runtime: null,
  });
});

it("keeps enough runtime identity to clean up when the source note is deleted", async () => {
  const f = await fixture();
  const runId = await f.start();
  await f.noteStore.delete(f.owner, f.note.note.id, 1);
  f.complete();
  expect(await f.manager(otherConnection.db).read(f.owner, runId)).toEqual({ status: "not_found" });
  expect(f.retired.size).toBe(1);
  expect(f.inspections()).toBe(0);
});

it("recovers a completed draft after the writer process exits", async () => {
  const f = await fixture();
  const result = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import { openDatabase } from './server/db/connection.ts';
    import { createOrganizeRunStore } from './server/db/organize-runs.ts';
    import { createDurableOrganizeRuns } from './server/organize-runs.ts';
    const db = openDatabase(process.env.DATABASE_URL);
    try {
      const runs = createDurableOrganizeRuns({
        store: createOrganizeRunStore(db.db), runtimeUrl: '${origin}',
        resultRetentionMs: 600_000,
        runtimeFor: () => ({
          allocate: async () => ({sessionId: 'child-session', deliveryId: null}),
          submit: async () => ({sessionId: 'child-session', deliveryId: 'child-delivery'}),
          inspect: async () => ({status:'draft',draft:{markdown:'Persisted child result',sources:[]},completedAt:Date.now()}),
          retire: async () => ({status:'ended'})
        })
      });
      const {runId} = await runs.start(process.env.OWNER, process.env.NOTE_ID);
      await runs.read(process.env.OWNER, runId);
      console.log(runId);
    } finally { await db.close(); }
  `,
    ],
    {
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: databaseUrl,
        OWNER: f.owner,
        NOTE_ID: f.note.note.id,
      },
      timeout: 15_000,
    },
  );
  const runId = result.stdout.trim();
  expect(await f.manager(otherConnection.db).read(f.owner, runId)).toMatchObject({
    status: "draft",
    draft: { markdown: "Persisted child result" },
    source: { revision: 1, stale: false },
  });
  expect(f.submissions).toHaveLength(0);
  expect(f.inspections()).toBe(0);
});

it("relays live text only for the owner's running run and withdraws it once the run stops", async () => {
  const f = await fixture();
  const backend = f.manager();
  const runId = await f.start(backend);
  await backend.read(f.owner, runId);
  const followed: unknown[] = [];
  let cancelDuringStream = false;
  f.runtime.follow = async function* (reference) {
    followed.push(reference);
    yield { text: "Keep", settled: false };
    if (cancelDuringStream) {
      await backend.cancel(f.owner, runId);
      // Past the window in which the last access check is trusted.
      f.advance(1_001);
    }
    yield { text: "Keep 42.", settled: !cancelDuringStream };
  };
  const collect = async (owner: string) => {
    const events = [];
    for await (const event of backend.follow(owner, runId, new AbortController().signal))
      events.push(event);
    return events;
  };

  expect(await collect(randomUUID())).toEqual([{ type: "end", reason: "idle" }]);
  expect(followed).toEqual([]);

  expect(await collect(f.owner)).toEqual([
    { type: "preview", turnId: runId, text: "Keep" },
    { type: "preview", turnId: runId, text: "Keep 42." },
    { type: "end", reason: "finished" },
  ]);
  expect(followed).toEqual([{ sessionId: `session-${runId}`, deliveryId: `delivery-${runId}` }]);

  cancelDuringStream = true;
  expect(await collect(f.owner)).toEqual([
    { type: "preview", turnId: runId, text: "Keep" },
    { type: "preview", turnId: runId, text: "" },
    { type: "end", reason: "closed" },
  ]);
  // A stopped run opens no stream at all.
  expect(await collect(f.owner)).toEqual([{ type: "end", reason: "idle" }]);
  expect(followed).toHaveLength(2);
});

it("withdraws live text when the run stops while the model is quiet or its stream then ends", async () => {
  const followStopped = async (quiet: boolean) => {
    const f = await fixture();
    const backend = f.manager();
    const runId = await f.start(backend);
    await backend.read(f.owner, runId);
    let upstream = "open";
    f.runtime.follow = async function* (_reference, signal) {
      yield { text: "Keep", settled: false };
      await backend.cancel(f.owner, runId);
      // No more text. A quiet stream stays open until the relay stops it; another one ends.
      await new Promise<void>((resolve) => {
        const ended = setTimeout(resolve, quiet ? 5_000 : 0);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(ended);
            resolve();
          },
          { once: true },
        );
      });
      upstream = signal.aborted ? "stopped by the relay" : "ended";
    };
    const events = [];
    for await (const event of backend.follow(f.owner, runId, new AbortController().signal))
      events.push(event);
    return { runId, events, upstream };
  };

  for (const quiet of [true, false]) {
    const { runId, events, upstream } = await followStopped(quiet);
    expect(events).toEqual([
      { type: "preview", turnId: runId, text: "Keep" },
      { type: "preview", turnId: runId, text: "" },
      { type: "end", reason: "closed" },
    ]);
    // A quiet stream is withdrawn by the periodic check, not when the runtime finally ends it.
    expect(upstream).toBe(quiet ? "stopped by the relay" : "ended");
  }
});
