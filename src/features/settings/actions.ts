import type { Action } from "@/platform/actions";
import { call, commands, isTauri } from "@/platform/ipc";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { useSettingsPages } from "@/workbench/contributions";
import { breadcrumb, buildPageTree } from "./model/pages";
import { useSettingsDialog } from "./model/staging";
import { slideshow } from "./backgroundSlideshow";
import { nativeToAsciiAction } from "./nativeToAscii";

/** Java's page first: JDK, Maven and the language server are what new projects most often need. */
export const NEW_PROJECTS_PAGE = "languages.java";

export async function copySettingsPath(pageId?: string): Promise<boolean> {
  const state = useSettingsDialog.getState();
  if (!state.open) return false;
  const tree = buildPageTree(useSettingsPages.getState().pages.values());
  const names = breadcrumb(tree, pageId ?? state.pageId);
  if (!names.length) return false;
  await writeClipboardText([tx("Settings"), ...names.map((name) => tx(name))].join(" | "));
  return true;
}

export function settingsActions(open: (page?: string, newProjects?: boolean) => void | Promise<void>): Action[] {
  return [
    nativeToAsciiAction(),
    {
      id: "view.nextBackgroundImage",
      title: "Next Background Image",
      category: "View",
      enabled: slideshow.active,
      run: slideshow.next,
    },
    {
      id: "file.settings",
      title: "Settings…",
      category: "File",
      icon: "settings",
      keywords: ["preferences", "options", "configure"],
      run: ({ arg }) => open(typeof arg === "string" ? arg : undefined),
    },
    {
      id: "settings.copyPath",
      title: "Copy Settings Path",
      description: "Copy the relative path to the selected configurable option",
      category: "Settings",
      keywords: ["copy option path", "settings path", "breadcrumb"],
      when: "settingsOpen",
      enabled: () => useSettingsDialog.getState().open,
      run: async ({ arg }) => {
        await copySettingsPath(typeof arg === "string" ? arg : undefined);
      },
    },
    {
      id: "file.newProjectsSettings",
      title: "Settings for New Projects…",
      category: "File",
      icon: "settings",
      keywords: ["new projects setup", "default settings", "default project", "default jdk", "global settings"],
      run: ({ arg }) => open(typeof arg === "string" ? arg : NEW_PROJECTS_PAGE, true),
    },
    {
      id: "settings.keymap",
      title: "Keymap…",
      category: "File",
      icon: "keyboard",
      keywords: ["shortcuts", "keyboard", "bindings"],
      run: () => open("keymap"),
    },
    {
      id: "settings.appearance",
      title: "Appearance…",
      category: "View",
      icon: "sun",
      keywords: ["theme", "accent", "font size"],
      run: () => open("appearance"),
    },
    // Settings › Tools › Web Server's Start/Stop buttons run these. The browser workbench
    // of `openidea-server --web` has no server of its own to start.
    {
      id: "webServer.start",
      title: "Start Web Server",
      category: "Tools",
      keywords: ["web ide", "browser", "server"],
      hidden: !isTauri(),
      run: async () => {
        await call(commands.webServerStart());
      },
    },
    {
      id: "webServer.stop",
      title: "Stop Web Server",
      category: "Tools",
      keywords: ["web ide", "browser", "server"],
      hidden: !isTauri(),
      run: async () => {
        await call(commands.webServerStop());
      },
    },
  ];
}
