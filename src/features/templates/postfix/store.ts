import { create } from "zustand";
import type { CustomPostfixTemplate, PostfixTemplateOverride } from "./model";
import { loadJson, saveJson } from "../storage";

export const POSTFIX_KEY = "openidea.postfix.v1";
const KEY = POSTFIX_KEY;

export interface PostfixSettings {
  enabled: boolean;
  /** Expand `expr.key` with Tab (IDEA's default "Expand templates with Tab"). */
  expandWithTab: boolean;
  /** Offer postfix templates in the completion list. */
  showInCompletion: boolean;
  /** Disabled template ids. */
  disabled: string[];
  /** Templates the user added. */
  custom: CustomPostfixTemplate[];
  /** Edited built-in templates, by id. */
  overrides: Record<string, PostfixTemplateOverride>;
}

const DEFAULTS: PostfixSettings = {
  enabled: true,
  expandWithTab: true,
  showInCompletion: true,
  disabled: [],
  custom: [],
  overrides: {},
};

function load(): PostfixSettings {
  const loaded = loadJson(KEY, DEFAULTS);
  return {
    ...loaded,
    custom: Array.isArray(loaded.custom) ? loaded.custom : [],
    overrides:
      loaded.overrides && typeof loaded.overrides === "object" && !Array.isArray(loaded.overrides)
        ? loaded.overrides
        : {},
  };
}

export const usePostfixSettings = create<PostfixSettings>(() => load());

export function updatePostfixSettings(patch: Partial<PostfixSettings>) {
  usePostfixSettings.setState(patch);
  const { enabled, expandWithTab, showInCompletion, disabled, custom, overrides } = usePostfixSettings.getState();
  saveJson(KEY, { enabled, expandWithTab, showInCompletion, disabled, custom, overrides });
}

export function setPostfixTemplateEnabled(id: string, on: boolean) {
  const disabled = new Set(usePostfixSettings.getState().disabled);
  if (on) disabled.delete(id);
  else disabled.add(id);
  updatePostfixSettings({ disabled: [...disabled] });
}

/** Re-reads the settings (changed by another window). */
export function reloadPostfixSettings() {
  usePostfixSettings.setState(load());
}

/** Adds `template`, or replaces the user's template with its id. */
export function saveCustomPostfixTemplate(template: CustomPostfixTemplate) {
  const custom = usePostfixSettings.getState().custom;
  const at = custom.findIndex((t) => t.id === template.id);
  updatePostfixSettings({
    custom: at < 0 ? [...custom, template] : custom.map((t, i) => (i === at ? template : t)),
  });
}

export function removeCustomPostfixTemplate(id: string) {
  const { custom, disabled } = usePostfixSettings.getState();
  updatePostfixSettings({ custom: custom.filter((t) => t.id !== id), disabled: disabled.filter((d) => d !== id) });
}

/** Adds or replaces the user's edits of the built-in template with `id`. */
export function savePostfixOverride(id: string, override: PostfixTemplateOverride) {
  updatePostfixSettings({ overrides: { ...usePostfixSettings.getState().overrides, [id]: override } });
}

export function resetPostfixOverride(id: string) {
  const overrides = { ...usePostfixSettings.getState().overrides };
  delete overrides[id];
  updatePostfixSettings({ overrides });
}

export function isModifiedPostfixTemplate(id: string): boolean {
  return id in usePostfixSettings.getState().overrides;
}
