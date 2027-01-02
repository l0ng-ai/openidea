/**
 * Queues keystrokes pressed while the deferred features are still loading, so
 * a shortcut pressed right after launch is not lost. They are replayed after
 * the feature key handlers and the global dispatcher are installed.
 */
interface QueuedKey {
  type: "keydown" | "keyup";
  target: EventTarget | null;
  init: KeyboardEventInit;
  keyCode: number;
  which: number;
}

export interface EarlyKeyQueue {
  /** Stops queueing and replays the queued events in order. Call after installing the dispatcher. */
  release(): void;
  /** Stops queueing without replaying (window disposed). */
  cancel(): void;
}

function snapshot(e: KeyboardEvent, type: "keydown" | "keyup"): QueuedKey {
  return {
    type,
    target: e.target,
    init: {
      key: e.key,
      code: e.code,
      location: e.location,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      repeat: e.repeat,
      isComposing: e.isComposing,
      bubbles: true,
      cancelable: true,
      composed: true,
    },
    keyCode: e.keyCode,
    which: e.which,
  };
}

function replay(event: QueuedKey) {
  const copy = new KeyboardEvent(event.type, event.init);
  if (event.keyCode) Object.defineProperty(copy, "keyCode", { value: event.keyCode });
  if (event.which) Object.defineProperty(copy, "which", { value: event.which });
  const target = event.target;
  const connected = target === window || (target instanceof Node && target.isConnected);
  (connected ? target! : window).dispatchEvent(copy);
}

export function queueEarlyKeys(target: Window = window): EarlyKeyQueue {
  let active = true;
  const queued: QueuedKey[] = [];
  const record = (type: "keydown" | "keyup") => (e: KeyboardEvent) => {
    if (!active || e.isComposing || e.keyCode === 229) return;
    queued.push(snapshot(e, type));
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const onKeyDown = record("keydown");
  const onKeyUp = record("keyup");
  target.addEventListener("keydown", onKeyDown, true);
  target.addEventListener("keyup", onKeyUp, true);
  const stop = () => {
    active = false;
    target.removeEventListener("keydown", onKeyDown, true);
    target.removeEventListener("keyup", onKeyUp, true);
  };
  return {
    release() {
      if (!active) return;
      stop();
      for (const event of queued.splice(0)) replay(event);
    },
    cancel() {
      stop();
      queued.length = 0;
    },
  };
}
