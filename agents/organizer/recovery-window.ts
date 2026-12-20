import { RECOVERY_PASS_MS, RECOVERY_PASSES } from "../../shared/recovery.ts";

export type RecoveryKind = "chat" | "organize" | "index";

type Slot = {
  getConflict(): Promise<unknown>;
  dispose(): void;
};

/** Coalesce bursts. Release before reading so a racing commit can reserve the next wake. */
export async function drainRecovery(
  kind: RecoveryKind,
  reserve: (options: { token: string }) => Slot,
  wait: (ms: number) => Promise<unknown>,
  check: (kind: RecoveryKind) => Promise<boolean>,
) {
  for (let pass = 0; pass < RECOVERY_PASSES; pass++) {
    const token = `atlas-recovery-${kind}`;
    const slot = reserve({ token });
    try {
      if (await slot.getConflict()) return "coalesced";
    } catch (error) {
      // Local eve can reject instead of resolving to a Run when its registry
      // lacks a Run deserializer. Only this exact token collision is benign.
      if (
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        error.name === "HookConflictError" &&
        "token" in error &&
        error.token === token
      )
        return "coalesced";
      throw error;
    }
    try {
      await wait(RECOVERY_PASS_MS);
    } finally {
      slot.dispose();
    }
    if (!(await check(kind))) return "idle";
  }
  return "exhausted";
}
