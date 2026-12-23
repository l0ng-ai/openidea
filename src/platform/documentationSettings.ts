/**
 * Quick Documentation preferences (Settings › Editor › Code Editing):
 * IDE-level, kept in localStorage and picked up by every window through
 * `storage` events, like external documentation and Vim settings.
 */
import { create } from "zustand";

export interface DocumentationSettings {
  /** F1 opens a popup even while the Documentation tool window is visible. */
  openInPopup: boolean;
  /** Refresh the Documentation tool window as the caret or active editor changes. */
  autoUpdate: boolean;
}

export const DOCUMENTATION_SETTINGS_KEY = "openidea.documentation";

export const DEFAULT_DOCUMENTATION_SETTINGS: DocumentationSettings = { openInPopup: false, autoUpdate: true };

/** Settings as stored, validated: unknown or malformed values fall back to the defaults. */
export function parseDocumentationSettings(raw: string | null | undefined): DocumentationSettings {
  if (!raw) return DEFAULT_DOCUMENTATION_SETTINGS;
  try {
    const value = JSON.parse(raw) as { openInPopup?: unknown; autoUpdate?: unknown } | null;
    if (!value || typeof value !== "object") return DEFAULT_DOCUMENTATION_SETTINGS;
    return {
      openInPopup:
        typeof value.openInPopup === "boolean" ? value.openInPopup : DEFAULT_DOCUMENTATION_SETTINGS.openInPopup,
      autoUpdate:
        typeof value.autoUpdate === "boolean" ? value.autoUpdate : DEFAULT_DOCUMENTATION_SETTINGS.autoUpdate,
    };
  } catch {
    return DEFAULT_DOCUMENTATION_SETTINGS;
  }
}

function load(): DocumentationSettings {
  try {
    return parseDocumentationSettings(globalThis.localStorage?.getItem(DOCUMENTATION_SETTINGS_KEY));
  } catch {
    return DEFAULT_DOCUMENTATION_SETTINGS;
  }
}

export const useDocumentationSettings = create<DocumentationSettings>(() => load());

export function documentationSettings(): DocumentationSettings {
  return useDocumentationSettings.getState();
}

export function updateDocumentationSettings(patch: Partial<DocumentationSettings>) {
  useDocumentationSettings.setState(patch);
  try {
    globalThis.localStorage?.setItem(DOCUMENTATION_SETTINGS_KEY, JSON.stringify(useDocumentationSettings.getState()));
  } catch {
    // Storage unavailable: the setting lasts for this session.
  }
}

/** Picks up changes saved by another window (the Settings window). */
export function syncDocumentationSettingsFromStorage(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === DOCUMENTATION_SETTINGS_KEY) useDocumentationSettings.setState(load(), true);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
