import { createContext, useContext, useEffect, useId, useMemo, type ReactNode, type RefObject } from "react";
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
import { useTabs } from "@/editor/core/controller";
import { editorPrefs } from "@/platform/editorSettings";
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

subscribeSharedFontZoom((shared, reset) => {
  const s = useDiffFontZoom.getState();
  if (reset) {
    if (s.shared !== 0 || Object.keys(s.bySurface).length) useDiffFontZoom.setState({ shared: 0, bySurface: {} });
    return;
  }
  if (s.shared !== shared) useDiffFontZoom.setState({ shared });
});

function tabIdsOf(state: ReturnType<typeof useTabs.getState>): Set<string> {
  const ids = new Set<string>();
  for (const pane of Object.values(state.panes)) {
    for (const tab of pane.tabs) ids.add(tab.id);
  }
  return ids;
}

useTabs.subscribe((next, prev) => {
  const { bySurface } = useDiffFontZoom.getState();
  const keys = Object.keys(bySurface).filter((k) => k.startsWith("tab:"));
  if (!keys.length) return;
  const prevIds = tabIdsOf(prev);
  const nextIds = tabIdsOf(next);
  const removed = keys.filter((k) => {
    const id = k.slice(4);
    return prevIds.has(id) && !nextIds.has(id);
  });
  if (!removed.length) return;
  useDiffFontZoom.setState((s) => {
    const nextBySurface = { ...s.bySurface };
    for (const k of removed) delete nextBySurface[k];
    return { bySurface: nextBySurface };
  });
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

export function resetAllDiffFontZoom(): void {
  useDiffFontZoom.setState({ shared: getSharedFontZoom(), bySurface: {} });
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
  /** When true, an ancestor (`CombinedDiffView`) owns surface and wheel registration. */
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
 * Wires diff review font zoom (`editor.increaseFontSize`/`decreaseFontSize`/`resetFontSize` via
 * `registerFontZoomSurface` and `⌘/Ctrl+wheel` when `editor.general.wheelZoom` is enabled) to a
 * diff surface, respecting `editor.general.wheelZoomScope`.
 */
export function useDiffFontZoomSurface(
  ref: RefObject<HTMLElement | null>,
  options?: { surfaceKey?: string; enabled?: boolean },
): {
  surfaceKey: string;
  fontZoom: number;
} {
  const parent = useContext(DiffFontZoomContext);
  const tabId = useEditorTabId();
  const fallbackId = useId();
  const surfaceKey = options?.surfaceKey ?? parent?.surfaceKey ?? (tabId ? `tab:${tabId}` : `diff:${fallbackId}`);
  const ownedByParent = !options?.surfaceKey && !!parent?.ownedByParent;
  const ownsEphemeralKey = !options?.surfaceKey && !parent && !tabId;
  const enabled = options?.enabled ?? true;
  const allScope = useProject((s) => editorPrefs(s.settings).general.wheelZoomScope === "all");
  const fontZoom = useDiffFontZoom((s) => (allScope ? s.shared : (s.bySurface[surfaceKey] ?? 0)));

  useEffect(() => {
    if (!ownsEphemeralKey) return;
    return () => clearDiffSurfaceFontZoom(surfaceKey);
  }, [ownsEphemeralKey, surfaceKey]);

  useEffect(() => {
    const el = ref.current;
    if (!enabled || ownedByParent || !el) return;
    const step = (delta: number) => stepDiffSurfaceFontZoom(surfaceKey, delta);
    const releaseSurface = registerFontZoomSurface(el, step);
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
      releaseSurface();
    };
  }, [ref, enabled, ownedByParent, surfaceKey]);

  return { surfaceKey, fontZoom };
}
