import { lazyPage } from "./lazyPage";
import type { PageSpec, SectionSpec } from "./spec";

const UpdateVersionRow = lazyPage("general.updates", () => import("./UpdatesBody").then((m) => m.UpdateVersionRow));
const UpdateCheckRow = lazyPage("general.updates", () => import("./UpdatesBody").then((m) => m.UpdateCheckRow));

/** OpenIDEA's own updates; only in builds with an update endpoint. */
const IDE_UPDATES: SectionSpec = {
  options: [
    {
      kind: "custom",
      label: "Current version",
      component: UpdateVersionRow,
    },
    {
      kind: "toggle",
      key: "general.autoCheckUpdates",
      background: true,
      label: "Check for updates automatically",
      hint: "At startup and every 4 hours while OpenIDEA runs. Each new version is announced once per session.",
      children: [
        {
          kind: "toggle",
          key: "general.autoDownloadUpdates",
          label: "Download updates automatically",
        },
      ],
    },
    {
      kind: "select",
      key: "general.updateChannel",
      label: "Update channel",
      hint: "Nightly builds are less tested and come from GitHub only. Switching back to Stable keeps the nightly until the next stable release. Settings are shared, and an older stable may not read ones a nightly changed.",
      options: [
        { value: "stable", label: "Stable" },
        { value: "nightly", label: "Nightly" },
      ],
    },
    {
      kind: "select",
      key: "general.updateSource",
      label: "Update source",
      hint: "Where updates are downloaded from. If it can't be reached, the other source is tried.",
      options: [
        { value: "auto", label: "Automatic" },
        { value: "github", label: "GitHub" },
        { value: "cnb", label: "CNB (China mirror)" },
      ],
    },
    {
      kind: "custom",
      label: "Last checked",
      keywords: ["Check Now"],
      component: UpdateCheckRow,
    },
    {
      kind: "toggle",
      key: "general.showWhatsNewAfterUpdate",
      background: true,
      label: "Show What's New after an update",
      hint: "Opens a page with the release notes when a new version starts. Help › What's New opens it any time.",
    },
  ],
};

/** The language servers and debuggers the IDE installed (`toolDownloads`, host settings). */
const LANGUAGE_SERVER_UPDATES: SectionSpec = {
  title: "Language Servers",
  options: [
    {
      kind: "toggle",
      key: "toolDownloads.autoCheckUpdates",
      background: true,
      label: "Check for language server updates",
      hint: "Once a day, for the language servers and debuggers OpenIDEA installed. Each new version is announced once.",
      children: [
        {
          kind: "toggle",
          key: "toolDownloads.autoDownloadUpdates",
          label: "Download updates automatically",
          hint: "OpenIDEA downloads release archives and installs them at the next startup. Update npm packages manually. java-analyzer updates are downloaded even when this is off.",
        },
      ],
    },
  ],
};

/** Installed plugins' newer versions in the marketplace (client settings, like the IDE's own updates). */
const PLUGIN_UPDATES: SectionSpec = {
  title: "Plugins",
  options: [
    {
      kind: "toggle",
      key: "general.autoCheckPluginUpdates",
      background: true,
      label: "Check for plugin updates",
      hint: "Once a day, when OpenIDEA reads the marketplace. Revoked plugins are disabled either way.",
      children: [
        {
          kind: "toggle",
          key: "general.autoDownloadPluginUpdates",
          label: "Download plugin updates automatically",
          hint: "Downloaded updates are installed the next time OpenIDEA starts. Updates that ask for new permissions wait for your confirmation.",
        },
      ],
    },
  ],
};

const IDE_KEYWORDS = ["upgrade", "version", "GitHub", "CNB", "channel", "nightly", "stable"];
const LANGUAGE_SERVER_KEYWORDS = ["language server", "LSP", "debugger", "download"];
const PLUGIN_KEYWORDS = ["plugin", "marketplace"];

/** System Settings › Updates; without OpenIDEA's own updates (`ide` false) only the plugins' and language servers' sections. */
export function updatesPage(ide: boolean): PageSpec {
  return {
    id: "general.updates",
    title: "Updates",
    order: 3,
    keywords: ["update", "automatic", ...(ide ? IDE_KEYWORDS : []), ...PLUGIN_KEYWORDS, ...LANGUAGE_SERVER_KEYWORDS],
    sections: ide ? [IDE_UPDATES, PLUGIN_UPDATES, LANGUAGE_SERVER_UPDATES] : [PLUGIN_UPDATES, LANGUAGE_SERVER_UPDATES],
  };
}

export const UPDATES_PAGE: PageSpec = updatesPage(true);
