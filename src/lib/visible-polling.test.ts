import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { pollWhileVisible, visibleTimeout } from "./visible-polling.ts";

function tab(initial: DocumentVisibilityState) {
  const listeners = new Set<() => void>();
  const source = {
    visibilityState: initial,
    addEventListener: (_: string, listener: () => void) => void listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => void listeners.delete(listener),
  };
  return {
    source: source as unknown as Document,
    listeners,
    show(state: DocumentVisibilityState) {
      source.visibilityState = state;
      for (const listener of [...listeners]) listener();
    },
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("polls only while visible and catches up once on return", () => {
  const t = tab("visible");
  const tick = vi.fn();
  const stop = pollWhileVisible(tick, 1_000, t.source);
  vi.advanceTimersByTime(2_000);
  expect(tick).toHaveBeenCalledTimes(2);
  t.show("hidden");
  vi.advanceTimersByTime(600_000);
  expect(tick).toHaveBeenCalledTimes(2);
  t.show("visible");
  expect(tick).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(1_000);
  expect(tick).toHaveBeenCalledTimes(4);
  stop();
  vi.advanceTimersByTime(5_000);
  expect(tick).toHaveBeenCalledTimes(4);
  expect(t.listeners.size).toBe(0);
});

it("holds an elapsed timeout in a hidden tab until it is visible, and cancels cleanly", () => {
  const t = tab("hidden");
  const run = vi.fn();
  visibleTimeout(run, 1_000, t.source);
  vi.advanceTimersByTime(60_000);
  expect(run).not.toHaveBeenCalled();
  t.show("visible");
  expect(run).toHaveBeenCalledTimes(1);
  expect(t.listeners.size).toBe(0);

  const cancel = visibleTimeout(run, 1_000, t.source);
  t.show("hidden");
  vi.advanceTimersByTime(1_000);
  cancel();
  t.show("visible");
  expect(run).toHaveBeenCalledTimes(1);
  expect(t.listeners.size).toBe(0);
});
