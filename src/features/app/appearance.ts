/** Keeps the light/dark appearance plugin code reads with `ui.appearance()` in sync with the window's theme. */
import { commands, isTauri, type Appearance } from "@/platform/ipc";
import { subscribeTheme } from "@/platform/themeWatch";

/** The theme kind on the root, as HTML plugin views get it in `data-theme` (`dark-hc` is dark). */
export function currentAppearance(root: HTMLElement = document.documentElement): Appearance {
  return root.dataset.theme === "light" ? "light" : "dark";
}

export function installAppearanceSync(): () => void {
  if (!isTauri()) return () => {};
  let sent: Appearance | undefined;
  const sync = () => {
    const value = currentAppearance();
    if (value === sent) return;
    sent = value;
    void commands.pluginSetUiAppearance(value).catch(() => {});
  };
  sync();
  return subscribeTheme(sync);
}
