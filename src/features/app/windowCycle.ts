import type { Action } from "@/platform/actions";
import { t } from "@/platform/i18n";
import { commands, isTauri } from "@/platform/ipc";

/**
 * Next / Previous Window, for every window: project windows and each auxiliary window (diff,
 * comparison, editor, Settings, …), so the keymap's binding works wherever focus is. The backend
 * steps through every open window.
 */
export function windowCycleActions(): Action[] {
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
  ];
}
