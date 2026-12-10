import { maybeEditorService } from "./contributions";
import {
  hideAllToolWindows,
  SLOTS,
  toggleMaximizeToolWindow,
  toolWindowsRestorable,
  useToolWindowLayout,
} from "./toolwindows/store";

interface EditorMaximizeSession {
  hidToolWindows: boolean;
  savedSplits: Record<string, Record<string, number>> | null;
}

let session: EditorMaximizeSession | null = null;
let pendingFrame: number | null = null;

function cancelPendingFrame() {
  if (pendingFrame === null) return;
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(pendingFrame);
  pendingFrame = null;
}

function visibleToolWindowOnMaximizedSide(): string | null {
  const s = useToolWindowLayout.getState();
  if (!s.maximized) return null;
  return s.visible[s.maximized] ?? s.visible[`${s.maximized}-split`] ?? null;
}

/**
 * Toggles maximizing whichever workbench surface currently has focus:
 * - In a tool window (or while a tool window is already maximized): toggles
 *   maximizing / restoring that tool window.
 * - In an editor tab: maximizes by hiding all visible tool windows and squeezing
 *   sibling split panes to their minimum size; pressed again once maximized,
 *   restores the hidden tool windows and previous split proportions.
 */
export function toggleMaximizeActiveView(): void {
  const tw = useToolWindowLayout.getState();
  if (tw.focused) {
    cancelPendingFrame();
    toggleMaximizeToolWindow(tw.focused);
    return;
  }
  const maximizedWindow = visibleToolWindowOnMaximizedSide();
  if (maximizedWindow) {
    cancelPendingFrame();
    toggleMaximizeToolWindow(maximizedWindow);
    return;
  }

  const editor = maybeEditorService();
  const anyToolWindowVisible = SLOTS.some((slot) => tw.visible[slot]);
  const canMaximizeSplit = editor?.canMaximizeActiveSplit?.() ?? false;
  const splitMaximized = editor?.isActiveSplitMaximized?.() ?? false;

  if (anyToolWindowVisible || canMaximizeSplit) {
    cancelPendingFrame();
    const keepSavedSplits = !!session?.savedSplits && (!anyToolWindowVisible || splitMaximized);
    const snapshot = keepSavedSplits ? session!.savedSplits : (editor?.snapshotSplitLayouts?.() ?? null);
    const savedSplits = snapshot && Object.keys(snapshot).length > 0 ? snapshot : null;
    const hidToolWindows = anyToolWindowVisible ? true : !!(session?.hidToolWindows && toolWindowsRestorable());

    if (anyToolWindowVisible) hideAllToolWindows();
    editor?.maximizeActiveSplit?.();
    session = { hidToolWindows, savedSplits };

    // Hiding tool windows widens the editor on the next layout commit and updates
    // react-resizable-panels' pixel minSize constraints in ResizeObserver; wait two
    // animation frames so the re-squeeze sees the expanded container size.
    if (anyToolWindowVisible && typeof requestAnimationFrame === "function") {
      const current = session;
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = requestAnimationFrame(() => {
          pendingFrame = null;
          if (session !== current) return;
          maybeEditorService()?.maximizeActiveSplit?.();
        });
      });
    }
    return;
  }

  cancelPendingFrame();
  const restoreTools = session ? session.hidToolWindows && toolWindowsRestorable() : toolWindowsRestorable();
  const savedSplits = session?.savedSplits ?? null;
  session = null;
  if (restoreTools) hideAllToolWindows();
  if (savedSplits || splitMaximized) editor?.restoreSplitLayouts?.(savedSplits);
}

/** Test helper: drops any remembered maximize session and pending layout frame. */
export function resetMaximizeActiveViewState(): void {
  cancelPendingFrame();
  session = null;
}
