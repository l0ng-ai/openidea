/** The agent session holding focus, and those shown elsewhere, for actions scoped to a task view. */
import { useEffect, type RefObject } from "react";
import { setContext } from "@/platform/context";

export interface FocusedSession {
  taskId?: string;
  openFind(): void;
  showFinishedSubagents?: () => void;
  openTurns?: () => void;
  focusInput?: () => void;
}

let focused: FocusedSession | null = null;
/** Sessions on screen that accept input, least recently focused first. */
let reachable: FocusedSession[] = [];
const focusListeners = new Set<() => void>();

export function onSessionFocusChange(fn: () => void): () => void {
  focusListeners.add(fn);
  return () => focusListeners.delete(fn);
}

/** The session `Focus Agent Input` targets: the focused one, else the most recently used shown one. */
export function inputSession(): FocusedSession | null {
  if (focused) return focused.focusInput ? focused : null;
  return reachable.at(-1) ?? null;
}

function publish() {
  setContext("agentFinishedSubagentsAvailable", !!focused?.showFinishedSubagents);
  setContext("agentSessionFocus", !!focused);
  setContext("agentInputAvailable", !!inputSession());
  focusListeners.forEach((fn) => fn());
}

export function setFocusedSession(session: FocusedSession | null) {
  focused = session;
  if (session && reachable.includes(session)) reachable = [...reachable.filter((s) => s !== session), session];
  publish();
}

/** Lists a shown session that accepts input as a target for the shortcut; returns a disposer. */
export function registerReachableSession(session: FocusedSession): () => void {
  reachable = [...reachable.filter((s) => s !== session), session];
  publish();
  return () => {
    reachable = reachable.filter((s) => s !== session);
    publish();
  };
}

export const focusedSession = () => focused;

/**
 * The editor area and auxiliary-window initial-focus logic target the editor kind's
 * `[data-editor-focus]` wrapper. Forward that focus to the composer's editable content so a
 * newly opened or focused agent window/tab accepts typing immediately without an extra click.
 * A focus that comes from a pointer press inside the view (selecting reply text, clicking
 * empty space) stays where the user put it.
 */
export function useForwardComposerFocus(
  root: RefObject<HTMLElement | null>,
  enabled: boolean,
  onFallback?: () => void,
) {
  useEffect(() => {
    if (!enabled) return;
    const container = root.current;
    const host = container?.closest<HTMLElement>("[data-editor-focus]");
    if (!container || !host) return;
    // Only the composer's editor: replies above it render their own CodeMirror views.
    const forward = () => {
      const input = container.querySelector<HTMLElement>("[data-agent-composer] .cm-content");
      if (input) input.focus({ preventScroll: true });
      else onFallback?.();
    };
    let pressing = false;
    const onPointerDown = () => {
      pressing = true;
    };
    const onPointerUp = () => {
      pressing = false;
    };
    const onFocus = (event: FocusEvent) => {
      if (event.target === host && !pressing) forward();
    };
    host.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerUp, true);
    // A press released outside the window never sends pointerup here.
    window.addEventListener("blur", onPointerUp);
    host.addEventListener("focus", onFocus);
    if (document.activeElement === host) forward();
    return () => {
      host.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
      window.removeEventListener("blur", onPointerUp);
      host.removeEventListener("focus", onFocus);
    };
  }, [root, enabled, onFallback]);
}
