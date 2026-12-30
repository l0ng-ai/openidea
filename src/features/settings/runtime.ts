/**
 * Applies settings that no other feature owns: keymap preset + overrides,
 * the Appearance options (UI font, zoom, compact mode… see
 * `appearanceRuntime`) and the document language. (Theme / accent are applied
 * by the workbench, editor options by the editor.) Runs on startup and
 * whenever `useProject.settings` changes.
 *
 * Settings written by any window (e.g. the Settings window) reach every window
 * through `settingsChanged`, which re-reads the effective settings.
 */
import { slideshow, slideshowKey } from "./backgroundSlideshow";
import { LOCALES } from "@/platform/i18n";
import { applyActionAbbreviations } from "@/platform/actionAbbreviations";
import { registerActions } from "@/platform/actions";
import { installMonoStack } from "@/platform/fonts";
import { isTauri, onIdeEvent } from "@/platform/ipc";
import { applyKeymapSettings } from "@/platform/keymap";
import { loadSettings, useProject } from "@/platform/project";
import { quickListToAction, type QuickListValid } from "./quickLists";
import { contributedThemeAppearance, useContributedThemes } from "@/platform/themes";
import { currentThemeChoice, useThemeOverride } from "@/workbench/theme";
import {
  applyAppearanceOptions,
  applyThemeAppearance,
  applyLigatures,
  installAltDragGuard,
  installIconFont,
  installIdleSave,
} from "./appearanceRuntime";
import { maybeWarnSystemHotkeys } from "./keymap/systemHotkeys";
import { validateSettings } from "./model/schema";

export function applyRuntimeSettings(
  raw: unknown,
  root: HTMLElement = document.documentElement,
  opts: { probeSystemHotkeys?: boolean } = {},
): void {
  const s = validateSettings(raw);
  applyKeymapSettings(s.keymap, s.keymapOverrides, s.customKeymaps);
  applyActionAbbreviations(s.actionAbbreviations);
  // The keymap just took effect: probe it once for OS-grabbed shortcuts.
  if (opts.probeSystemHotkeys) void maybeWarnSystemHotkeys();

  applyAppearanceOptions(s, root, contributedThemeAppearance(currentThemeChoice()));
  applyLigatures(raw, root);

  root.lang = LOCALES[s.appearance.locale].tag;
}

let validated: { raw: unknown; valid: ReturnType<typeof validateSettings> } | null = null;

/** The settings in effect, validated once per change. */
export function currentSettings(): ReturnType<typeof validateSettings> {
  const raw = useProject.getState().settings;
  if (validated?.raw !== raw) validated = { raw, valid: validateSettings(raw) };
  return validated.valid;
}

/** Subscribes to settings changes; returns the unsubscribe function. */
export function trackRuntimeSettings(
  opts: { probeSystemHotkeys?: boolean; registerQuickLists?: boolean } = {},
): () => void {
  let last: unknown = undefined;
  let disposeQuickLists = () => {};
  let lastQuickListsKey = "";
  const shouldRegisterQuickLists = opts.registerQuickLists !== false;
  const syncQuickLists = (lists: readonly QuickListValid[]) => {
    if (!shouldRegisterQuickLists) return;
    const key = JSON.stringify(lists);
    if (key === lastQuickListsKey) return;
    lastQuickListsKey = key;
    disposeQuickLists();
    disposeQuickLists = lists.length ? registerActions(lists.map(quickListToAction)) : () => {};
  };
  const run = (settings: unknown) => {
    if (!settings || settings === last) return;
    last = settings;
    try {
      applyRuntimeSettings(settings, document.documentElement, opts);
      syncQuickLists(validateSettings(settings).quickLists);
    } catch (e) {
      console.error("applying settings failed", e);
    }
  };
  run(useProject.getState().settings);
  const current = currentSettings;
  let reload: ReturnType<typeof setTimeout> | undefined;
  const refreshSlideshow = (event: Event) => {
    if (event instanceof StorageEvent && event.key !== slideshowKey) return;
    applyThemeAppearance(current(), contributedThemeAppearance(currentThemeChoice()));
  };
  window.addEventListener("storage", refreshSlideshow);
  window.addEventListener(slideshowKey, refreshSlideshow);
  const unsubs = [
    () => {
      window.removeEventListener("storage", refreshSlideshow);
      window.removeEventListener(slideshowKey, refreshSlideshow);
      slideshow.stop();
    },
    useProject.subscribe((s) => run(s.settings)),
    // A theme's glass and image apply while the user keeps them: follow the theme in effect and its plugin.
    ...[useContributedThemes, useThemeOverride].map((store) =>
      store.subscribe(() => {
        if (useProject.getState().settings)
          applyThemeAppearance(current(), contributedThemeAppearance(currentThemeChoice()));
      }),
    ),
    // One Apply writes several keys: re-read once.
    onIdeEvent("settingsChanged", () => {
      clearTimeout(reload);
      reload = setTimeout(() => void loadSettings().catch((e) => console.warn("cannot reload settings", e)), 30);
    }),
    () => clearTimeout(reload),
    installAltDragGuard(() => current().appearance.dndWithAltOnly),
    installIdleSave(() => ({ enabled: current().general.saveOnIdle, seconds: current().general.idleSeconds })),
    installIconFont(),
  ];
  installMonoStack();
  // Without a project nothing loads the global settings; do it so theme / keymap apply on the welcome screen.
  if (isTauri() && !useProject.getState().settings) {
    loadSettings().catch((e) => console.warn("cannot load settings", e));
  }
  return () => {
    disposeQuickLists();
    unsubs.forEach((u) => u());
  };
}
