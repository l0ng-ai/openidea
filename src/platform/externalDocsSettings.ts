/**
 * External documentation prefix → URL mappings (Settings › Python › External
 * Documentation): IDE-level, kept in localStorage and picked up by every window
 * through `storage` events, like web preview and Vim settings.
 */
import { create } from "zustand";

export interface ExternalDocMapping {
  /** Module or symbol prefix, e.g. `numpy` or `django.db.models`. */
  prefix: string;
  /** URL template: `{name}`, `{qname}` and `{module}` are replaced. */
  url: string;
}

export interface ExternalDocsSettings {
  mappings: ExternalDocMapping[];
}

export const EXTERNAL_DOCS_SETTINGS_KEY = "openidea.externalDocs";

export const DEFAULT_EXTERNAL_DOCS_SETTINGS: ExternalDocsSettings = { mappings: [] };

/** Trimmed, non-empty mappings from stored or edited data. */
export function normalizeExternalDocMappings(raw: unknown): ExternalDocMapping[] {
  if (!Array.isArray(raw)) return [];
  const out: ExternalDocMapping[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { prefix, url } = item as { prefix?: unknown; url?: unknown };
    if (typeof prefix !== "string" || typeof url !== "string") continue;
    const normalizedPrefix = prefix.trim().replace(/^\.+|\.+$/g, "");
    const template = url.trim();
    if (normalizedPrefix && template) out.push({ prefix: normalizedPrefix, url: template });
  }
  return out;
}

/** Settings as stored, validated: unknown or malformed values are dropped. */
export function parseExternalDocsSettings(raw: string | null | undefined): ExternalDocsSettings {
  if (!raw) return DEFAULT_EXTERNAL_DOCS_SETTINGS;
  try {
    const value = JSON.parse(raw) as { mappings?: unknown } | null;
    return { mappings: normalizeExternalDocMappings(value?.mappings) };
  } catch {
    return DEFAULT_EXTERNAL_DOCS_SETTINGS;
  }
}

function load(): ExternalDocsSettings {
  try {
    return parseExternalDocsSettings(globalThis.localStorage?.getItem(EXTERNAL_DOCS_SETTINGS_KEY));
  } catch {
    return DEFAULT_EXTERNAL_DOCS_SETTINGS;
  }
}

export const useExternalDocsSettings = create<ExternalDocsSettings>(() => load());

/** Current user mappings, for the Python resolver. */
export function externalDocsMappings(): ExternalDocMapping[] {
  return useExternalDocsSettings.getState().mappings;
}

export function updateExternalDocsSettings(patch: Partial<ExternalDocsSettings>) {
  useExternalDocsSettings.setState(patch);
  try {
    globalThis.localStorage?.setItem(EXTERNAL_DOCS_SETTINGS_KEY, JSON.stringify(useExternalDocsSettings.getState()));
  } catch {
    // Storage unavailable: the setting lasts for this session.
  }
}

/** Picks up changes saved by another window (the Settings window). */
export function syncExternalDocsSettingsFromStorage(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === EXTERNAL_DOCS_SETTINGS_KEY) useExternalDocsSettings.setState(load(), true);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
