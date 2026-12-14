import type { ComponentType } from "react";
import { activateSettingsPages as agentsPages } from "./features/agents/settingsPages";
import { installLocaleSync } from "./features/app/locale";
import { activateSettingsPages as databasePages } from "./features/database/settingsPages";
import { deferredSettingsPages } from "./features/deferredSettingsPages";
import { activateSettingsPages as pluginsPages } from "./features/plugins/settingsPages";
import { activate as projectTrust } from "./features/project-trust";
import { activateSettingsWindow } from "./features/settings/settingsWindow";
import { SettingsWindow } from "./features/settings/window/SettingsWindow";
import { activateAskpassPrompts } from "./features/ssh/askpassPrompts";
import { activateSettingsPages as vcsPages } from "./features/vcs/settingsPages";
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
    ...deferredSettingsPages,
    ["plugins", pluginsPages],
    ["agents", agentsPages],
    ["terminal", embeddedTerminal],
    ["vcs", vcsPages],
    ["database", databasePages],
    // Test Connection may ask for an SSH key's passphrase here.
    ["askpass", activateAskpassPrompts],
  ]);
  return SettingsWindow;
}
