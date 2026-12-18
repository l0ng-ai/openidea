/**
 * Per-tab layout mode state (Editor Only / Editor and Preview / Preview Only)
 * and active preview tab controller registry for `android.preview.*` actions.
 */
import { create } from "zustand";

export type AndroidPreviewMode = "editor" | "split" | "preview";

const STORAGE_KEY = "openidea.androidPreview.defaultMode";
const ALLOWED: readonly AndroidPreviewMode[] = ["editor", "split", "preview"];

interface AndroidPreviewModesState {
  byTab: Record<string, AndroidPreviewMode>;
  fallback: AndroidPreviewMode;
}

function readStoredMode(): AndroidPreviewMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return ALLOWED.includes(raw as AndroidPreviewMode) ? (raw as AndroidPreviewMode) : "split";
  } catch {
    return "split";
  }
}

export const useAndroidPreviewModes = create<AndroidPreviewModesState>(() => ({
  byTab: {},
  fallback: readStoredMode(),
}));

export function modeOf(state: AndroidPreviewModesState, tabId: string): AndroidPreviewMode {
  return state.byTab[tabId] ?? state.fallback;
}

export function useAndroidPreviewSourceHidden(tabId: string): boolean {
  return useAndroidPreviewModes((s) => modeOf(s, tabId) === "preview");
}

export function pinAndroidPreviewMode(tabId: string): void {
  if (useAndroidPreviewModes.getState().byTab[tabId]) return;
  useAndroidPreviewModes.setState((s) => ({ byTab: { ...s.byTab, [tabId]: s.fallback } }));
}

export function setAndroidPreviewMode(tabId: string, mode: AndroidPreviewMode): void {
  useAndroidPreviewModes.setState((s) => ({ byTab: { ...s.byTab, [tabId]: mode }, fallback: mode }));
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Per-viewer convenience only.
  }
}

export interface AndroidPreviewTabController {
  refresh(): void;
  cancel(): void;
  isRendering(): boolean;
}

const controllers = new Map<string, AndroidPreviewTabController>();

export function registerPreviewTabController(tabId: string, controller: AndroidPreviewTabController): () => void {
  controllers.set(tabId, controller);
  return () => {
    if (controllers.get(tabId) === controller) controllers.delete(tabId);
  };
}

export function previewTabController(tabId: string | null | undefined): AndroidPreviewTabController | undefined {
  return tabId ? controllers.get(tabId) : undefined;
}
