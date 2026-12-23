/**
 * The app icon shown inside the app (welcome screen, About, alerts): the user's own icon from
 * Settings › Appearance › App icon, or the bundled logo. Every window follows a change at once.
 */
import { emit, listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import bundledLogo from "@/assets/openidea-logo.svg";
import { commands, isTauri } from "./ipc";

const APP_ICON_EVENT = "ide://app-icon";

/** `custom` is a PNG data URL, `null` while the bundled logo is used. */
const useCustom = create<{ custom: string | null }>(() => ({ custom: null }));
let loaded = false;
/** Set once a change arrives, so a late `appIconPreview` reply can't undo it. */
let changed = false;

function load() {
  // The phone app has no app icon setting of its own and no `app_icon_preview` command.
  if (loaded || !isTauri() || import.meta.env.VITE_OPENIDEA_PHONE) return;
  loaded = true;
  void listen<string | null>(APP_ICON_EVENT, ({ payload }) => {
    changed = true;
    useCustom.setState({ custom: payload });
  }).catch((e: unknown) => console.warn("cannot follow app icon changes", e));
  // `async` turns a missing command (a partial test mock) into a rejection, not a render error.
  void (async () => commands.appIconPreview())().then(
    (png) => changed || useCustom.setState({ custom: png && `data:image/png;base64,${png}` }),
    (e: unknown) => console.warn("cannot read the app icon", e),
  );
}

/** The user's own icon as a PNG data URL, or `null` while the bundled logo is used. */
export function useCustomAppIcon(): string | null {
  load();
  return useCustom((s) => s.custom);
}

/** The icon to show for the app: the user's own, else the bundled logo. */
export const useAppIcon = (): string => useCustomAppIcon() ?? bundledLogo;

export { bundledLogo };

/** Shows `custom` (a PNG data URL, or `null` for the bundled logo) in every window. */
export function appIconChanged(custom: string | null) {
  changed = true;
  useCustom.setState({ custom });
  if (isTauri()) void emit(APP_ICON_EVENT, custom);
}
