/**
 * Per-tab layout mode state (Editor Only / Editor and Preview / Preview Only),
 * Compose preview availability per tab, and active preview tab controller registry.
 */
import { create } from "zustand";
import { isAndroidPreviewXmlPath } from "./paths";

export type AndroidPreviewMode = "editor" | "split" | "preview";

const STORAGE_KEY = "openidea.androidPreview.defaultMode";
const ALLOWED: readonly AndroidPreviewMode[] = ["editor", "split", "preview"];

interface AndroidPreviewModesState {
  byTab: Record<string, AndroidPreviewMode>;
  /** Tracks whether a tab currently exposes a preview (always true for XML; detected for `.kt`). */
  availableByTab: Record<string, boolean>;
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
  availableByTab: {},
  fallback: readStoredMode(),
}));

export function modeOf(state: AndroidPreviewModesState, tabId: string): AndroidPreviewMode {
  return state.byTab[tabId] ?? state.fallback;
}

export function isTabPreviewAvailable(state: AndroidPreviewModesState, tabId: string, path: string): boolean {
  if (isAndroidPreviewXmlPath(path)) return true;
  return state.availableByTab[tabId] === true;
}

export function setAndroidPreviewAvailable(tabId: string, available: boolean): void {
  const prev = useAndroidPreviewModes.getState().availableByTab[tabId];
  if (prev === available) return;
  useAndroidPreviewModes.setState((s) => ({
    availableByTab: { ...s.availableByTab, [tabId]: available },
  }));
}

export function clearAndroidPreviewAvailability(tabId: string): void {
  if (!(tabId in useAndroidPreviewModes.getState().availableByTab)) return;
  useAndroidPreviewModes.setState((s) => {
    const next = { ...s.availableByTab };
    delete next[tabId];
    return { availableByTab: next };
  });
}

export function useAndroidPreviewSourceHidden(tabId: string): boolean {
  return useAndroidPreviewModes((s) => s.availableByTab[tabId] === true && modeOf(s, tabId) === "preview");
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
