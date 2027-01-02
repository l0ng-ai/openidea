import type { HttpStreamEvent } from "@/platform/ipc";

export type BodyEvent = Exclude<HttpStreamEvent, { type: "signIn" }>;
type ChunkEvent = Extract<HttpStreamEvent, { type: "chunk" }>;

/** Shortest time between two updates of the response shown. */
const MIN_INTERVAL_MS = 50;
/** Updates take at most about one part in this many of the UI thread's time. */
const SHARE = 4;

/**
 * Hands the streamed events on. An update lays the whole body out again, so chunks that come faster than
 * that are joined, and the wait between two updates grows with what the last one cost.
 */
export function liveBody(apply: (event: BodyEvent) => void) {
  let waiting: ChunkEvent | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interval = MIN_INTERVAL_MS;
  let last = -Infinity;
  let disposed = false;

  const update = () => {
    timer = undefined;
    if (!waiting) return;
    const event = waiting;
    waiting = null;
    const start = performance.now();
    last = start;
    apply(event);
    // Measured after the frame that shows it; one that never comes (a hidden window) leaves the wait as it is.
    requestAnimationFrame(() =>
      setTimeout(() => {
        last = performance.now();
        interval = Math.max(MIN_INTERVAL_MS, (last - start) * (SHARE - 1));
        if (timer !== undefined) schedule();
      }),
    );
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = disposed ? undefined : setTimeout(update, Math.max(0, last + interval - performance.now()));
  };

  return {
    push(event: BodyEvent) {
      if (disposed) return;
      if (event.type === "head") {
        apply(event);
        return;
      }
      const text = event.text === null ? (waiting?.text ?? null) : (waiting?.text ?? "") + event.text;
      waiting = { ...event, text };
      if (timer !== undefined) return;
      if (performance.now() - last >= interval) update();
      else schedule();
    },
    dispose() {
      disposed = true;
      waiting = null;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
