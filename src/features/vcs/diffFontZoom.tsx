import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { EditorView } from "@codemirror/view";
import { create } from "zustand";
import {
  fontZoom as cmFontZoom,
  getSharedFontZoom,
  resetAllEditorsFontZoom,
  setFontZoom,
  setSharedFontZoom,
  subscribeSharedFontZoom,
} from "@/editor/core/cm/prefs";
import { getAction } from "@/platform/actions";
import { editorPrefs } from "@/platform/editorSettings";
import { bindingsFor, isMacHost, normalizeBinding, registerKeyClaim, strokeOf } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { wheelZoomStep } from "@/platform/wheelZoom";
import { registerFontZoomSurface, useEditorTabId } from "@/workbench/contributions";

const MIN_FONT_ZOOM = -6;
const MAX_FONT_ZOOM = 36;

const clampZoom = (value: number) => Math.max(MIN_FONT_ZOOM, Math.min(MAX_FONT_ZOOM, value));

export const useDiffFontZoom = create<{ shared: number; bySurface: Record<string, number> }>(() => ({
  shared: getSharedFontZoom(),
  bySurface: {},
}));

subscribeSharedFontZoom((shared) => {
  if (useDiffFontZoom.getState().shared !== shared) useDiffFontZoom.setState({ shared });
});

export function currentDiffSurfaceFontZoom(surfaceKey: string): number {
  const s = useDiffFontZoom.getState();
  return editorPrefs().general.wheelZoomScope === "all" ? s.shared : (s.bySurface[surfaceKey] ?? 0);
}

/** Steps one diff surface's font zoom by `delta` px (-6..36), or resets it when `delta === 0`. */
export function stepDiffSurfaceFontZoom(surfaceKey: string, delta: number): void {
  if (editorPrefs().general.wheelZoomScope === "all") {
    if (delta === 0) {
      resetAllEditorsFontZoom();
      useDiffFontZoom.setState((s) => (Object.keys(s.bySurface).length ? { shared: 0, bySurface: {} } : { shared: 0 }));
      return;
    }
    setSharedFontZoom(getSharedFontZoom() + delta);
    return;
  }
  useDiffFontZoom.setState((s) => {
    const current = s.bySurface[surfaceKey] ?? 0;
    const next = delta === 0 ? 0 : clampZoom(current + delta);
    if (next === current) return s;
    if (next === 0) {
      const { [surfaceKey]: _, ...rest } = s.bySurface;
      return { bySurface: rest };
    }
    return { bySurface: { ...s.bySurface, [surfaceKey]: next } };
  });
}

export function clearDiffSurfaceFontZoom(surfaceKey: string): void {
  useDiffFontZoom.setState((s) => {
    if (!(surfaceKey in s.bySurface)) return s;
    const { [surfaceKey]: _, ...rest } = s.bySurface;
    return { bySurface: rest };
  });
}

export function clearDiffTabFontZoom(tabId: string): void {
  clearDiffSurfaceFontZoom(`tab:${tabId}`);
}

export function resetAllDiffFontZoom(): void {
  useDiffFontZoom.setState({ shared: getSharedFontZoom(), bySurface: {} });
}

function isActionStroke(stroke: string, actionId: string): boolean {
  return bindingsFor(actionId).some((b) => normalizeBinding(b) === stroke);
}

const INCREASE_STROKES_MAC = new Set(["Meta+=", "Shift+Meta+=", "Meta++", "Meta+NumpadAdd"]);
const DECREASE_STROKES_MAC = new Set(["Meta+-", "Meta+NumpadSubtract"]);
const INCREASE_STROKES_WIN = new Set(["Ctrl+=", "Ctrl+Shift+=", "Ctrl++", "Ctrl+NumpadAdd"]);
const DECREASE_STROKES_WIN = new Set(["Ctrl+-", "Ctrl+NumpadSubtract"]);

/**
 * Matches primary-modifier font zoom shortcuts (`⌘=` / `⌘-` on macOS, `Ctrl+=` / `Ctrl+-` on
 * Windows/Linux, plus `Shift+=` and numpad +/-). Leaves `⌘0` (`toolwindow.commit`) and macOS
 * `Ctrl+-` (`navigate.back` in VS Code keymap) untouched.
 */
export function diffFontZoomDeltaForStroke(stroke: string | null): 1 | -1 | 0 | null {
  if (!stroke) return null;
  const mac = isMacHost();
  if ((mac ? INCREASE_STROKES_MAC : INCREASE_STROKES_WIN).has(stroke)) return 1;
  if ((mac ? DECREASE_STROKES_MAC : DECREASE_STROKES_WIN).has(stroke)) return -1;
  // Standalone diff windows do not register workbench editor actions: honor configured bindings there too.
  if (!getAction("editor.increaseFontSize") && isActionStroke(stroke, "editor.increaseFontSize")) return 1;
  if (!getAction("editor.decreaseFontSize") && isActionStroke(stroke, "editor.decreaseFontSize")) return -1;
  if (!getAction("editor.resetFontSize") && isActionStroke(stroke, "editor.resetFontSize")) return 0;
  return null;
}

/** Applies `zoom` to each CodeMirror pane of a diff viewer and schedules re-measurement. */
export function applyDiffFontZoom(views: Iterable<EditorView | null | undefined>, zoom: number): void {
  for (const view of views) {
    if (!view || view.state.field(cmFontZoom, false) === undefined) continue;
    if (view.state.field(cmFontZoom) === zoom) continue;
    view.dispatch({ effects: setFontZoom.of(zoom) });
    view.requestMeasure();
  }
}

interface DiffFontZoomScope {
  surfaceKey: string;
  /** When true, an ancestor (`CombinedDiffView`) owns key, wheel, and surface registration. */
  ownedByParent: boolean;
}

const DiffFontZoomContext = createContext<DiffFontZoomScope | null>(null);

export function DiffFontZoomProvider({
  surfaceKey,
  ownedByParent = false,
  children,
}: {
  surfaceKey: string;
  ownedByParent?: boolean;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ surfaceKey, ownedByParent }), [surfaceKey, ownedByParent]);
  return <DiffFontZoomContext.Provider value={value}>{children}</DiffFontZoomContext.Provider>;
}

/**
 * Wires diff review font zoom (`⌘=`/`⌘-` on macOS, `Ctrl+=`/`Ctrl+-` on Windows/Linux,
 * `editor.increaseFontSize`/`decreaseFontSize`/`resetFontSize`, and `⌘/Ctrl+wheel` when
 * `editor.general.wheelZoom` is enabled) to a diff surface, respecting `editor.general.wheelZoomScope`.
 */
export function useDiffFontZoomSurface(
  ref: RefObject<HTMLElement | null>,
  options?: { surfaceKey?: string; enabled?: boolean },
): {
  surfaceKey: string;
  fontZoom: number;
  handleKeyDown: (e: KeyboardEvent) => boolean;
} {
  const parent = useContext(DiffFontZoomContext);
  const tabId = useEditorTabId();
  const fallbackId = useId();
  const surfaceKey = options?.surfaceKey ?? parent?.surfaceKey ?? (tabId ? `tab:${tabId}` : `diff:${fallbackId}`);
  const ownedByParent = !options?.surfaceKey && !!parent?.ownedByParent;
  const enabled = options?.enabled ?? true;
  const allScope = useProject((s) => editorPrefs(s.settings).general.wheelZoomScope === "all");
  const fontZoom = useDiffFontZoom((s) => (allScope ? s.shared : (s.bySurface[surfaceKey] ?? 0)));

  useEffect(() => {
    const el = ref.current;
    if (!enabled || ownedByParent || !el) return;
    const step = (delta: number) => stepDiffSurfaceFontZoom(surfaceKey, delta);
    const releaseSurface = registerFontZoomSurface(el, step);
    const releaseClaim = registerKeyClaim((e, stroke) => {
      if (!el.contains(e.target as Node | null)) return false;
      const delta = diffFontZoomDeltaForStroke(stroke);
      if (delta === null) return false;
      e.preventDefault();
      e.stopPropagation();
      step(delta);
      return true;
    });
    const onWheel = (e: WheelEvent) => {
      if (!editorPrefs().general.wheelZoom) return;
      const zoom = wheelZoomStep(e);
      if (zoom === null) return;
      e.preventDefault();
      e.stopPropagation();
      if (zoom) step(zoom);
    };
    el.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel, { capture: true });
      releaseClaim();
      releaseSurface();
    };
  }, [ref, enabled, ownedByParent, surfaceKey]);

  const handleKeyDown = (e: KeyboardEvent): boolean => {
    if (!enabled || ownedByParent || e.defaultPrevented) return false;
    const delta = diffFontZoomDeltaForStroke(strokeOf(e.nativeEvent));
    if (delta === null) return false;
    e.preventDefault();
    e.stopPropagation();
    stepDiffSurfaceFontZoom(surfaceKey, delta);
    return true;
  };

  return { surfaceKey, fontZoom, handleKeyDown };
}
