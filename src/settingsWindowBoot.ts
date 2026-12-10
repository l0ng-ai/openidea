import { createElement, type ComponentType } from "react";
import { activateSettingsPages as agentsPages } from "./features/agents/settingsPages";
import { installLocaleSync } from "./features/app/locale";
import { activateSettingsPages as databasePages } from "./features/database/settingsPages";
import { activateSettingsPages as githubPages } from "./features/github/settingsPages";
import { SettingsLoadingProgress } from "./features/plugins/earlyProgressSkin";
import { activateSettingsPages as pluginsPages } from "./features/plugins/settingsPages";
import { activate as projectTrust } from "./features/project-trust";
import { activateSettingsWindow } from "./features/settings/settingsWindow";
import { SettingsWindow } from "./features/settings/window/SettingsWindow";
import { activateSettingsPages as templatesPages } from "./features/templates/settingsPages";
import { activateSettingsPages as todoPages } from "./features/todo/settingsPages";
import { activateAskpassPrompts } from "./features/ssh/askpassPrompts";
import { activateSettingsPages as toolsPages } from "./features/tools/settingsPages";
import { activateSettingsPages as vcsPages } from "./features/vcs/settingsPages";
import { activateSettingsPages as vimPages } from "./features/vim/settingsPages";
import { activateList } from "./windowBoot";
import { provideEmbeddedTerminal } from "./workbench/contributions";

/** The embedded terminal of the agents' Sign In dialog, loaded on first use. */
function embeddedTerminal(): () => void {
  provideEmbeddedTerminal(async (host, options) =>
    (await import("./features/terminal/loader"))
      .loadTerminalRuntime()
      .then((rt) => rt.createEmbeddedTerminal(host, options)),
  );
  return () => provideEmbeddedTerminal(undefined);
}

/**
 * Native Settings window of project window `parent`: only the settings pages
 * (no workbench, project services, CodeMirror editors or tool windows).
 */
export function bootSettingsWindow(parent: string): ComponentType {
  activateList("settings pages", [
    ["project-trust", projectTrust],
    ["locale", installLocaleSync],
    ["settings", () => activateSettingsWindow(parent)],
    ["templates", templatesPages],
    ["todo", todoPages],
    ["plugins", pluginsPages],
    ["tools", toolsPages],
    ["agents", agentsPages],
    ["terminal", embeddedTerminal],
    ["vim", vimPages],
    ["vcs", vcsPages],
    ["github", githubPages],
    ["database", databasePages],
    // Test Connection may ask for an SSH key's passphrase here.
    ["askpass", activateAskpassPrompts],
  ]);
  return () => createElement(SettingsWindow, { LoadingProgress: SettingsLoadingProgress });
}
