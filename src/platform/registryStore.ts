/**
 * Stores of what features register (actions, contributions). Each of the hundreds of
 * registrations of a start-up would otherwise redraw everything that shows one: while
 * registrations are held, the state is current for whoever reads it, and subscribers hear of the
 * changes together, at most every `NOTIFY_INTERVAL_MS`.
 */
import type { StoreApi } from "zustand";

const NOTIFY_INTERVAL_MS = 100;

let holds = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const waiting = new Set<() => void>();

export const registrationsHeld = () => holds > 0;

/** Runs `notify` with the next notification of the held registrations. */
export function whenRegistrationsNotify(notify: () => void): void {
  waiting.add(notify);
  timer ??= setTimeout(notifyWaiting, NOTIFY_INTERVAL_MS);
}

function notifyWaiting() {
  clearTimeout(timer);
  timer = undefined;
  const due = [...waiting];
  waiting.clear();
  for (const notify of due) notify();
}

/** Holds the notifications until the returned function is called, which sends what waits. */
export function holdRegistrations(): () => void {
  holds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--holds === 0) notifyWaiting();
  };
}

type Listener<T> = (state: T, previous: T) => void;

/** `create(registryStore(() => initial))`: a store whose subscribers follow {@link holdRegistrations}. */
export function registryStore<T>(initial: () => T) {
  return (_set: unknown, _get: unknown, api: StoreApi<T>): T => {
    const listeners = new Set<Listener<T>>();
    const send = (state: T, previous: T) => listeners.forEach((listener) => listener(state, previous));
    /** The state subscribers last heard of, while a newer one waits. */
    let heard: { state: T } | null = null;
    const notifyHeld = () => {
      const previous = heard;
      heard = null;
      if (previous) send(api.getState(), previous.state);
    };
    api.subscribe((state, previous) => {
      if (!registrationsHeld() && !heard) return send(state, previous);
      heard ??= { state: previous };
      whenRegistrationsNotify(notifyHeld);
    });
    api.subscribe = (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    return initial();
  };
}
