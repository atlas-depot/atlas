import assert from "node:assert/strict";
import test from "node:test";
import { runRepairs } from "./recovery-runtime.ts";

void test("hourly repair reports only failed categories and phases and finishes independent work", async () => {
  const scheduled: string[] = [];
  await assert.rejects(
    runRepairs(
      async (kind) => {
        if (kind === "index") throw new Error("PRIVATE_DATABASE_URL");
        return true;
      },
      async (kind) => {
        scheduled.push(kind);
        if (kind === "chat") throw new Error("PRIVATE_SESSION_ID");
      },
    ),
    { message: "Maintenance failed (index sweep, chat dispatch)." },
  );
  assert.deepEqual(scheduled.sort(), ["chat", "organize"]);
});

void test("idle maintenance succeeds without scheduling a recovery", async () => {
  await runRepairs(
    async () => false,
    async () => assert.fail("Unexpected recovery"),
  );
});
