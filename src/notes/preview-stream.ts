import {
  conversationStreamEndSchema,
  conversationStreamPreviewSchema,
  type ConversationStreamEndReason,
} from "../../shared/conversations";
import { NotesRequestError } from "./notes-store";

/** Live model text of running work, as relayed by a stream. */
export type StreamPreview = { turnId: string; text: string };

const STREAM_IDLE_MS = 45_000;
const MAX_PREVIEW = 100_000;

/**
 * Follows one preview stream until the server ends it. Resolves with the end reason, or
 * "closed" when the stream stops early or goes out of sync. Rejects when the stream cannot
 * open. Polling stays the source of truth either way.
 */
export async function followPreviewStream(
  request: typeof fetch,
  url: string,
  { signal, onPreview }: { signal: AbortSignal; onPreview: (preview: StreamPreview) => void },
): Promise<ConversationStreamEndReason> {
  if (signal.aborted) return "closed";
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  let idle: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    clearTimeout(idle);
    idle = setTimeout(abort, STREAM_IDLE_MS);
  };
  watch();
  try {
    const response = await request(url, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "text/event-stream" },
      signal: controller.signal,
    });
    const type = response.headers.get("Content-Type") ?? "";
    if (!response.ok || !response.body || !type.startsWith("text/event-stream")) {
      await response.body?.cancel().catch(() => undefined);
      throw new NotesRequestError(response.status, "STREAM_UNAVAILABLE");
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let preview: StreamPreview = { turnId: "", text: "" };
    let buffer = "";
    let event = "";
    let data: string[] = [];
    // Applies one event. Returns the end reason, or undefined to keep reading.
    const apply = (): ConversationStreamEndReason | undefined => {
      const payload = data.join("\n");
      const name = event;
      event = "";
      data = [];
      if (name !== "end" && name !== "preview") return undefined;
      let value: unknown;
      try {
        value = JSON.parse(payload);
      } catch {
        return "closed";
      }
      if (name === "end") {
        const end = conversationStreamEndSchema.safeParse(value);
        return end.success ? end.data.reason : "closed";
      }
      const next = conversationStreamPreviewSchema.safeParse(value);
      if (!next.success) return "closed";
      const { turnId, offset, text } = next.data;
      let joined: string;
      if (offset === 0) joined = text;
      else if (turnId === preview.turnId && offset === preview.text.length)
        joined = preview.text + text;
      // A gap means an event was lost: reconnecting restarts from a full preview.
      else return "closed";
      // Text past the cap is never shown.
      if (joined.length > MAX_PREVIEW) return "closed";
      preview = { turnId, text: joined };
      return undefined;
    };
    try {
      for (;;) {
        const chunk = await reader.read();
        // A read can resolve after the caller stopped; its text must not reach the caller.
        if (chunk.done || controller.signal.aborted) return "closed";
        watch();
        buffer += chunk.value;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        const before = preview;
        let reason: ConversationStreamEndReason | undefined;
        for (const raw of lines) {
          const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
          if (line === "") {
            if (data.length > 0) reason = apply();
            else event = "";
          } else if (!line.startsWith(":")) {
            const colon = line.indexOf(":");
            const field = colon < 0 ? line : line.slice(0, colon);
            const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
            if (field === "event") event = value;
            else if (field === "data") data.push(value);
          }
          if (reason) break;
        }
        // One update per network chunk keeps rendering proportional to arrivals.
        if (preview !== before && preview.turnId) onPreview(preview);
        if (reason) return reason;
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  } catch (error) {
    if (controller.signal.aborted) return "closed";
    throw error;
  } finally {
    clearTimeout(idle);
    signal.removeEventListener("abort", abort);
    controller.abort();
  }
}
