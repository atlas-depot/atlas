import type { SessionStreamEvent } from "eve/client";
import type { DraftGeneration } from "../../shared/organize.ts";

/** Wall time from the first model invocation through the final reply, including tools. */
export function generationFromEvents(
  scoped: readonly SessionStreamEvent[],
  replyRunId: string | undefined,
  completedAt: number,
): DraftGeneration {
  const first = scoped.find((event) => event.type === "model.started");
  const producer = scoped.findLast(
    (event) => event.type === "model.started" && event.data.runId === replyRunId,
  );
  const start = first ? Date.parse(first.meta.at) : NaN;
  return {
    generatedAt: new Date(completedAt).toISOString(),
    ...(producer?.type === "model.started" ? { runtimeModelId: producer.data.modelId } : {}),
    ...(start <= completedAt ? { durationMs: completedAt - start } : {}),
  };
}
