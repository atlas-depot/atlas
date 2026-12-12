import type { ConversationStreamEndReason } from "../shared/conversations.ts";
import type { AnswerStreamEvent } from "./conversation-answers.ts";

/** Comment lines keep proxies from closing an idle response between previews. */
const HEARTBEAT_MS = 15_000;
/** Ends each relay before common proxy and function limits; the client reconnects. */
const MAX_STREAM_MS = 55_000;
/** Previews written closer together than this are sent as one event. */
const FLUSH_MS = 50;

const encoder = new TextEncoder();
const frame = (event: string, data: object) =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

/**
 * Encodes answer events as server-sent events. A preview continues the text already sent when
 * it can and replaces it otherwise. The relay stops when the client disconnects, the events
 * end or the time limit passes. Errors end the stream without logging: previews and runtime
 * errors can carry private text.
 */
export function answerEventStream(
  open: (signal: AbortSignal) => AsyncIterable<AnswerStreamEvent>,
  request: AbortSignal,
): ReadableStream<Uint8Array> {
  const relay = new AbortController();
  let disconnected = false;
  const disconnect = () => {
    disconnected = true;
    relay.abort();
  };
  return new ReadableStream<Uint8Array>({
    start(stream) {
      let sent = { turnId: "", text: "" };
      let pending: Extract<AnswerStreamEvent, { type: "preview" }> | undefined;
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      const write = (chunk: Uint8Array) => {
        if (disconnected) return;
        try {
          stream.enqueue(chunk);
        } catch {
          disconnect();
        }
      };
      const flush = () => {
        clearTimeout(flushTimer);
        flushTimer = undefined;
        const next = pending;
        pending = undefined;
        if (!next || (next.turnId === sent.turnId && next.text === sent.text)) return;
        const continues = next.turnId === sent.turnId && next.text.startsWith(sent.text);
        const offset = continues ? sent.text.length : 0;
        write(frame("preview", { turnId: next.turnId, offset, text: next.text.slice(offset) }));
        sent = next;
      };
      const heartbeat = setInterval(() => write(encoder.encode(": keepalive\n\n")), HEARTBEAT_MS);
      const deadline = setTimeout(() => relay.abort(), MAX_STREAM_MS);
      request.addEventListener("abort", disconnect, { once: true });
      if (request.aborted) disconnect();
      write(encoder.encode(": open\n\n"));
      void (async () => {
        let reason: ConversationStreamEndReason = "closed";
        try {
          for await (const event of open(relay.signal)) {
            if (event.type === "end") {
              reason = event.reason;
              break;
            }
            pending = event;
            flushTimer ??= setTimeout(flush, FLUSH_MS);
          }
        } catch {
          reason = "closed";
        }
        flush();
        write(frame("end", { reason }));
        clearInterval(heartbeat);
        clearTimeout(deadline);
        request.removeEventListener("abort", disconnect);
        relay.abort();
        if (!disconnected)
          try {
            stream.close();
          } catch {
            // The client disconnected while the last event was written.
          }
      })();
    },
    cancel: disconnect,
  });
}
