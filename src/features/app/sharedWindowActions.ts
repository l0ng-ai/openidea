import type { Action } from "@/platform/actions";
import { t } from "@/platform/i18n";
import { commands, isTauri } from "@/platform/ipc";

/**
 * Window actions every window registers: project windows and each auxiliary window (diff,
 * comparison, editor, Settings, …), so their menu items and keymap bindings work wherever focus
 * is. Next / Previous Window step through every open window; Toggle Full Screen acts on this one.
 */
export function sharedWindowActions(): Action[] {
  return [
    {
      id: "window.next",
      title: t("app.action.nextWindow"),
      category: t("app.category.window"),
      run: () => (isTauri() ? commands.windowCycle(true) : undefined),
    },
    {
      id: "window.previous",
      title: t("app.action.previousWindow"),
      category: t("app.category.window"),
      run: () => (isTauri() ? commands.windowCycle(false) : undefined),
    },
    {
      id: "window.toggleFullScreen",
      title: t("app.action.toggleFullScreen"),
      category: t("app.category.view"),
      icon: "maximize",
      keywords: ["full screen", "fullscreen"],
      run: async () => {
        if (isTauri()) await commands.windowToggleFullscreen();
        else if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen?.();
      },
    },
  ];
}
