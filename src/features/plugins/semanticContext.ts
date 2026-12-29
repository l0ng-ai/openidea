import type { EditorView } from "@codemirror/view";
import type { WorkbenchEvent } from "@/bindings";
import { observeFocusedEditorContext, type FocusedEditorContext } from "@/editor/focusedContext";

/**
 * Dispatch immediately when idle. If native IPC is busy, retain at most the
 * newest transition and a focus-loss barrier, never one promise per move.
 */
export function trackSemanticContext(
  post: (events: WorkbenchEvent[], navigation?: string) => Promise<void>,
  observe?: (sample: FocusedEditorContext | null) => string | undefined,
): {
  requeue(navigation: string): void;
  wanted(on: boolean): void;
  reset(): void;
  windowFocus(on: boolean): void;
  dispose(): void;
} {
  let off: (() => void) | null = null;
  let pending: FocusedEditorContext | undefined;
  let pendingNavigation: string | undefined;
  let invalidate = false;
  let windowBlurred = false;
  let busy = false;
  let active: FocusedEditorContext | null = null;
  let blockedView: EditorView | null = null;
  const flush = () => {
    if (busy || (!invalidate && !pending)) return;
    const events: WorkbenchEvent[] = [];
    if (invalidate) events.push({ kind: "editorContextChanged", value: null });
    if (pending && active === pending && pending.view.hasFocus) {
      const { path, context, language, documentVersion } = pending;
      events.push({ kind: "editorContextChanged", value: { path, context, language, documentVersion } });
    }
    const navigation = events.some((e) => e.kind === "editorContextChanged" && e.value) ? pendingNavigation : undefined;
    pending = undefined;
    pendingNavigation = undefined;
    invalidate = false;
    if (!events.length) return;
    busy = true;
    void (navigation ? post(events, navigation) : post(events))
      .catch(() => {})
      .finally(() => {
        busy = false;
        flush();
      });
  };
  const signal = (sample: FocusedEditorContext | null) => {
    if (sample && (windowBlurred || sample.view === blockedView)) return;
    blockedView = null;
    active = sample;
    const navigation = observe?.(sample);
    if (sample) {
      pending = sample;
      pendingNavigation = navigation;
    } else {
      pending = undefined;
      pendingNavigation = undefined;
      invalidate = true;
    }
    flush();
  };
  const stop = () => {
    off?.();
    off = null;
    if (active) signal(null);
  };
  return {
    requeue(navigation) {
      if (!active) return;
      // Supersede the previous host admission in the same batch. Otherwise
      // the host deduplicates the unchanged sample and drops the retry.
      invalidate = true;
      pending = active;
      pendingNavigation = navigation;
      flush();
    },
    wanted(on) {
      if (on && !off) off = observeFocusedEditorContext(signal);
      else if (!on) stop();
    },
    reset() {
      const old = active?.view;
      if (active) signal(null);
      // A project handoff can update project metadata while the prior editor
      // is still mounted. Only a freshly focused view may sample the new scope.
      blockedView = old ?? blockedView;
    },
    windowFocus(on) {
      windowBlurred = !on;
      if (!off) return;
      if (on) {
        // Window focus can return to the same contentDOM without an element
        // focus event. Read the current caret, not an old queued position.
        off();
        off = observeFocusedEditorContext(signal);
      } else if (active) signal(null);
    },
    dispose: stop,
  };
}
