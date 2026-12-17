import { createHook, sleep, FatalError } from "eve/workflow";
import { drainRecovery, type RecoveryKind } from "./recovery-window.ts";

// Only the work category and a boolean cross durable boundaries.
async function checkWork(kind: RecoveryKind) {
  "use step";
  try {
    const { sweep } = await import("./recovery-runtime.ts");
    return await sweep(kind);
  } catch {
    throw new Error("Recovery check failed.");
  }
}
checkWork.maxRetries = 2;

export async function recoveryWorkflow(kind: RecoveryKind) {
  "use workflow";
  if ((await drainRecovery(kind, createHook, sleep, checkWork)) === "exhausted")
    throw new FatalError("Recovery window exhausted. Hourly repair will retry.");
}
