/**
 * Layout of a text editor with a preview (IDEA's TextEditorWithPreview): Editor Only / Editor and
 * Preview / Preview Only, per editor tab. Split panes showing the same file each keep their own;
 * tabs opened later take the layout chosen last for that kind of file.
 */
import { create, type StoreApi, type UseBoundStore } from "zustand";

export type LayoutMode = "editor" | "split" | "preview";

const DEFAULT_MODES: readonly LayoutMode[] = ["editor", "split", "preview"];

export interface LayoutModesState<M extends string = LayoutMode> {
  byTab: Record<string, M>;
  /** Mode of tabs opened since: the last one chosen. */
  fallback: M;
}

export const modeOf = <M extends string>(s: LayoutModesState<M>, tabId: string): M => s.byTab[tabId] ?? s.fallback;

export interface LayoutModes<M extends string = LayoutMode> {
  useModes: UseBoundStore<StoreApi<LayoutModesState<M>>>;
  /** Preview Only hides the source editor of `tabId`. */
  useSourceHidden: (tabId: string) => boolean;
  /** Fixes a shown tab's mode, so choosing one in another tab doesn't change it. */
  pin: (tabId: string) => void;
  set: (tabId: string, mode: M) => void;
}

/** The layouts of one kind of file, the last one chosen kept under `storageKey`. */
export function createLayoutModes<M extends string = LayoutMode>(
  storageKey: string,
  allowed: readonly M[] = DEFAULT_MODES as readonly M[],
  initial: M = "split" as M,
): LayoutModes<M> {
  const stored = (): M => {
    try {
      const v = localStorage.getItem(storageKey);
      return allowed.includes(v as M) ? (v as M) : initial;
    } catch {
      return initial;
    }
  };
  const useModes = create<LayoutModesState<M>>(() => ({ byTab: {}, fallback: stored() }));
  return {
    useModes,
    useSourceHidden: (tabId) => useModes((s) => modeOf(s, tabId) === "preview"),
    pin: (tabId) => {
      if (useModes.getState().byTab[tabId]) return;
      useModes.setState((s) => ({ byTab: { ...s.byTab, [tabId]: s.fallback } }));
    },
    set: (tabId, mode) => {
      useModes.setState((s) => ({ byTab: { ...s.byTab, [tabId]: mode }, fallback: mode }));
      try {
        localStorage.setItem(storageKey, mode);
      } catch {
        // Per-viewer convenience only.
      }
    },
  };
}
