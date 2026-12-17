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
  const kinds = ["organize", "index", "chat"] as const;
  const results = await Promise.allSettled(
    kinds.map(async (kind) => {
      if (await sweep(kind)) await startRecovery(kind);
    }),
  );
  if (results.some((result) => result.status === "rejected"))
    throw new Error("Maintenance has pending work.");
}
