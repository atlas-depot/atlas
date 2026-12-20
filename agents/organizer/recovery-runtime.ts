import { recoveryWorkflow } from "./recovery-workflow.ts";
import { start } from "eve/workflow/api";
import { reconcileConversationAnswers, reconcileOrganizerRuns } from "./maintenance.ts";
import { reconcileNoteIndexes } from "./index-runtime.ts";
import type { RecoveryKind } from "./recovery-window.ts";

export async function startRecovery(kind: RecoveryKind) {
  if (process.env.ORGANIZER_MAINTENANCE_ENABLED !== "true") return;
  await start(recoveryWorkflow, [kind]);
}

export async function sweep(kind: RecoveryKind): Promise<boolean> {
  switch (kind) {
    case "index": {
      const result = await reconcileNoteIndexes();
      if (result?.uncertain) console.warn("Index status uncertain. Claims retained.");
      return result?.pending ?? false;
    }
    case "chat":
      return (await reconcileConversationAnswers())?.pending ?? false;
    case "organize":
      return (await reconcileOrganizerRuns())?.pending ?? false;
  }
}

/** Lost dispatches and time-based purges still have an independent backstop. */
export async function repairMissedWork() {
  return runRepairs(sweep, startRecovery);
}

export async function runRepairs(check: typeof sweep, schedule: typeof startRecovery) {
  const kinds = ["organize", "index", "chat"] as const;
  const results = await Promise.all(
    kinds.map(async (kind) => {
      let phase = "sweep";
      try {
        if (!(await check(kind))) return;
        phase = "dispatch";
        await schedule(kind);
      } catch {
        // The schedule surfaces the thrown message. Never forward driver or provider errors.
        return `${kind} ${phase}`;
      }
    }),
  );
  const failures = results.filter(Boolean);
  if (failures.length) throw new Error(`Maintenance failed (${failures.join(", ")}).`);
}
