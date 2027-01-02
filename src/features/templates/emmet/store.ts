import { create } from "zustand";
import { loadJson, saveJson } from "../storage";

export const EMMET_KEY = "openidea.emmet.settings";
const KEY = EMMET_KEY;

export type EmmetExpandKey = "Tab" | "Enter";

export interface EmmetSettings {
  /** Expand Emmet abbreviations at all. */
  enabled: boolean;
  /** Key that expands the abbreviation before the caret. */
  expandKey: EmmetExpandKey;
  /** Expand CSS properties Emmet does not know as written (`foo-bar` → `foo: bar;`) instead of ignoring them. */
  expandUnknown: boolean;
}

const DEFAULTS: EmmetSettings = {
  enabled: true,
  expandKey: "Tab",
  expandUnknown: true,
};

function load(): EmmetSettings {
  const loaded = loadJson<Partial<EmmetSettings>>(KEY, DEFAULTS);
  return {
    enabled: typeof loaded.enabled === "boolean" ? loaded.enabled : DEFAULTS.enabled,
    expandKey: loaded.expandKey === "Enter" ? "Enter" : "Tab",
    expandUnknown: typeof loaded.expandUnknown === "boolean" ? loaded.expandUnknown : DEFAULTS.expandUnknown,
  };
}

export const useEmmetSettings = create<EmmetSettings>(() => load());

export function updateEmmetSettings(patch: Partial<EmmetSettings>) {
  useEmmetSettings.setState(patch);
  const { enabled, expandKey, expandUnknown } = useEmmetSettings.getState();
  saveJson(KEY, { enabled, expandKey, expandUnknown });
}

/** Re-reads the settings (changed by another window). */
export function reloadEmmetSettings() {
  useEmmetSettings.setState(load());
}

/** Calls `load` when Emmet is switched on, so an already-open editor's next keypress can expand. */
export function watchEmmetSettings(load: () => Promise<unknown>): () => void {
  return useEmmetSettings.subscribe((state, previous) => {
    if (state.enabled && !previous.enabled) void load().catch(() => {});
  });
}
