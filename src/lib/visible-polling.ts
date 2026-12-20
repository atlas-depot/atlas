type VisibilitySource = Pick<
  Document,
  "visibilityState" | "addEventListener" | "removeEventListener"
>;

/**
 * Like setInterval, but silent while the tab is hidden. A forgotten background tab
 * must not keep the database awake; returning to it ticks once immediately.
 */
export function pollWhileVisible(
  tick: () => void,
  ms: number,
  source: VisibilitySource = document,
): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const sync = () => {
    if (source.visibilityState === "visible") {
      if (timer !== undefined) return;
      timer = setInterval(tick, ms);
      tick();
    } else if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  if (source.visibilityState === "visible") timer = setInterval(tick, ms);
  source.addEventListener("visibilitychange", sync);
  return () => {
    source.removeEventListener("visibilitychange", sync);
    if (timer !== undefined) clearInterval(timer);
  };
}

/** Like setTimeout, but an elapsed timer in a hidden tab waits until the tab is visible. */
export function visibleTimeout(
  run: () => void,
  ms: number,
  source: VisibilitySource = document,
): () => void {
  let waiting = false;
  const onVisible = () => {
    if (source.visibilityState !== "visible") return;
    source.removeEventListener("visibilitychange", onVisible);
    waiting = false;
    run();
  };
  const timer = setTimeout(() => {
    if (source.visibilityState === "visible") return run();
    waiting = true;
    source.addEventListener("visibilitychange", onVisible);
  }, ms);
  return () => {
    clearTimeout(timer);
    if (waiting) source.removeEventListener("visibilitychange", onVisible);
  };
}
