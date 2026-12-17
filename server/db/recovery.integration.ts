import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { reconcileNoteIndexes } from "../../agents/organizer/index-runtime.ts";
import { reconcileConversationAnswers } from "../../agents/organizer/maintenance.ts";
import { setupIndexTestDatabase } from "./index-test-database.ts";
import { createNoteIndexJobs } from "./note-index-jobs.ts";
import { createNoteStore } from "./notes.ts";
import { conversationCleanupIntents } from "./schema.ts";

const database = setupIndexTestDatabase();
const runtimeUrl = "https://synthetic.invalid";
const environment = () => ({
  DATABASE_URL: database.url,
  ORGANIZER_MAINTENANCE_ENABLED: "true",
  ORGANIZER_RUNTIME_URL: runtimeUrl,
  ORGANIZER_SERVICE_TOKEN: "synthetic-maintenance-service-token",
});

it("keeps future retries armed without starting early and stops for permanent failures", async () => {
  const jobs = createNoteIndexJobs(database.db);
  const notes = createNoteStore(database.db);
  for (const retry of [900_000, 3_600_000, null]) {
    const { note } = await notes.create("owner", {
      title: "Test",
      content: "Example",
      createdAt: new Date().toISOString(),
    });
    const claim = await jobs.claim(note.id, runtimeUrl);
    if (!claim) throw Error("Expected claim");
    await jobs.bind(claim, "run");
    await jobs.fail(
      claim,
      "run",
      retry ? "provider_unavailable" : "unsupported_content",
      retry ? new Date(Date.now() + retry) : null,
    );
    await jobs.release(claim, "run");
    // A slow retry beyond the 20 minute window waits for the hourly repair.
    expect(await reconcileNoteIndexes(environment())).toMatchObject({
      checked: 0,
      pending: retry === 900_000,
    });
    await notes.delete("owner", note.id, 1);
    expect(await jobs.hasWork()).toBe(false);
  }
});

it("keeps delayed chat cleanup armed even when the current batch is empty", async () => {
  expect(await reconcileConversationAnswers(environment())).toMatchObject({ pending: false });
  await database.db.insert(conversationCleanupIntents).values({
    allocationOperationId: randomUUID(),
    ownerId: "owner",
    conversationId: randomUUID(),
    runtimeUrl,
    retryAt: new Date(Date.now() + 900_000).toISOString(),
  });
  expect(await reconcileConversationAnswers(environment())).toEqual({
    cleanupPending: 0,
    pending: true,
  });
});

it("leaves slow chat cleanup retries to the hourly repair", async () => {
  await database.db.delete(conversationCleanupIntents);
  await database.db.insert(conversationCleanupIntents).values({
    allocationOperationId: randomUUID(),
    ownerId: "owner",
    conversationId: randomUUID(),
    runtimeUrl,
    retryAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  expect(await reconcileConversationAnswers(environment())).toEqual({
    cleanupPending: 0,
    pending: false,
  });
});
