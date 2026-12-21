import { create } from "zustand";
import type { CustomPostfixTemplate } from "./model";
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
}

const DEFAULTS: PostfixSettings = {
  enabled: true,
  expandWithTab: true,
  showInCompletion: true,
  disabled: [],
  custom: [],
};

function load(): PostfixSettings {
  const loaded = loadJson(KEY, DEFAULTS);
  return { ...loaded, custom: Array.isArray(loaded.custom) ? loaded.custom : [] };
}

export const usePostfixSettings = create<PostfixSettings>(() => load());

export function updatePostfixSettings(patch: Partial<PostfixSettings>) {
  usePostfixSettings.setState(patch);
  const { enabled, expandWithTab, showInCompletion, disabled, custom } = usePostfixSettings.getState();
  saveJson(KEY, { enabled, expandWithTab, showInCompletion, disabled, custom });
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
