import type { ComponentType } from "react";
import { activateDiffLsp } from "./editor/lsp";
import { installLocaleSync } from "./features/app/locale";
import { installMenuBridge } from "./features/app/menuBridge";
import { activateDeploymentWindow, DeploymentWindow } from "./features/deployment/window";
import { trackRuntimeSettings } from "./features/settings/runtime";
import { activateDiffViewer } from "./features/vcs/diffViewer";
import { activate as vim } from "./features/vim";
import { activateList } from "./windowBoot";

/**
 * Sync with Deployed window of project window `parent`: local files next to
 * their copies on a deployment server, with the diff viewer but no workbench.
 */
export function bootDeploymentWindow(parent: string): ComponentType {
  activateList("deployment window", [
    ["locale", installLocaleSync],
    ["settings", trackRuntimeSettings],
    ["vim", vim],
    // Without it, menu items chosen here did nothing: they run in this window, as in the diff window.
    ["menu", installMenuBridge],
    ["lsp", activateDiffLsp],
    ["diff", activateDiffViewer],
    ["deployment", () => activateDeploymentWindow(parent)],
  ]);
  return DeploymentWindow;
}
