import { describe, expect, it } from "vite-plus/test";
import type { AnswerStreamEvent } from "./conversation-answers.ts";
import { answerEventStream } from "./conversation-stream.ts";

const turnId = "6f1c2a8e-3b4d-4c5e-8f90-1a2b3c4d5e6f";
const pause = () => new Promise((resolve) => setTimeout(resolve, 80));

describe("answer event stream", () => {
  it("continues sent text and replaces it when a preview is withdrawn", async () => {
    async function* events(): AsyncGenerator<AnswerStreamEvent> {
      yield { type: "preview", turnId, text: "Meeting at" };
      await pause();
      yield { type: "preview", turnId, text: "Meeting at the café" };
      await pause();
      yield { type: "preview", turnId, text: "" };
      yield { type: "end", reason: "closed" };
    }
    const body = await new Response(answerEventStream(events, new AbortController().signal)).text();
    expect(body).toBe(
      [
        ": open\n\n",
        `event: preview\ndata: {"turnId":"${turnId}","offset":0,"text":"Meeting at"}\n\n`,
        `event: preview\ndata: {"turnId":"${turnId}","offset":10,"text":" the café"}\n\n`,
        `event: preview\ndata: {"turnId":"${turnId}","offset":0,"text":""}\n\n`,
        'event: end\ndata: {"reason":"closed"}\n\n',
      ].join(""),
    );
  });

  it("stops the relay when the client disconnects", async () => {
    let relay: AbortSignal | undefined;
    let released = false;
    // Silent until aborted, like a runtime read waiting for the model.
    async function* events(signal: AbortSignal): AsyncGenerator<AnswerStreamEvent> {
      relay = signal;
      try {
        if (!signal.aborted)
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
      } finally {
        released = true;
      }
      yield* [];
    }
    const reader = answerEventStream(events, new AbortController().signal).getReader();
    await reader.read();
    await reader.cancel();
    await expect.poll(() => released).toBe(true);
    expect(relay?.aborted).toBe(true);
  });
});
