import assert from "node:assert/strict";
import test from "node:test";
import { drainRecovery } from "./recovery-window.ts";

void test("bursts share a wake per category, release before checking and stop on drain", async () => {
  const slots = new Set<string>();
  const reserve = ({ token }: { token: string }) => ({
    async getConflict() {
      if (slots.has(token)) return { runId: "already-running" };
      slots.add(token);
      return null;
    },
    dispose() {
      slots.delete(token);
    },
  });
  let passes = 0;
  const unexpected = async (): Promise<never> => assert.fail("Unexpected second wake");
  const result = await drainRecovery(
    "chat",
    reserve,
    async (ms) => {
      assert.equal(ms, 60_000);
      assert.equal(await drainRecovery("chat", reserve, unexpected, unexpected), "coalesced");
      assert.equal(
        await drainRecovery(
          "index",
          reserve,
          async () => {},
          async () => false,
        ),
        "idle",
      );
    },
    async (kind) => {
      assert.equal(kind, "chat");
      assert.equal(slots.size, 0);
      return ++passes < 3;
    },
  );
  assert.equal(result, "idle");
  assert.equal(passes, 3);
});

void test("local hook conflicts coalesce, other errors propagate, repeated work is bounded", async () => {
  const run = (error?: unknown) =>
    drainRecovery(
      "organize",
      () => ({
        async getConflict() {
          if (error) throw error;
          return null;
        },
        dispose() {},
      }),
      async () => {},
      async () => {
        checks++;
        return true;
      },
    );
  let checks = 0;
  const conflict = { name: "HookConflictError", token: "atlas-recovery-organize" };
  assert.equal(await run(conflict), "coalesced");
  await assert.rejects(run({ ...conflict, token: "other" }));
  await assert.rejects(run(Error("unavailable")), /unavailable/);
  assert.equal(checks, 0);
  assert.equal(await run(), "exhausted");
  assert.equal(checks, 20);
});
