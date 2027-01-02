import { registerLocalizedActions } from "./features/app/locale";
import { sharedWindowActions } from "./features/app/sharedWindowActions";
import type { AuxKind } from "./platform/auxWindow";
import { installInitialFocus } from "./platform/initialFocus";
import { mountWindowRoot } from "./windowBoot";
import { activateSecondaryWindow } from "./workbench/activateSecondary";

export async function bootAuxiliaryWindow(aux: { kind: AuxKind; parent: string }): Promise<void> {
  activateSecondaryWindow();
  // Every auxiliary window, whatever its kind, can reach the other windows, go full screen,
  // and opens with keyboard focus in its content.
  registerLocalizedActions(sharedWindowActions);
  installInitialFocus();
  switch (aux.kind) {
    case "settings": {
      const { bootSettingsWindow } = await import("./settingsWindowBoot");
      mountWindowRoot(bootSettingsWindow(aux.parent));
      return;
    }
    case "comparison": {
      const { bootComparisonWindow } = await import("./comparisonWindowBoot");
      mountWindowRoot(bootComparisonWindow(aux.parent));
      return;
    }
    case "diff": {
      const { bootDiffWindow } = await import("./diffWindowBoot");
      mountWindowRoot(bootDiffWindow(aux.parent));
      return;
    }
    case "editor": {
      const { bootEditorWindow } = await import("./editorWindowBoot");
      mountWindowRoot(bootEditorWindow(aux.parent));
      return;
    }
    case "deployment": {
      const { bootDeploymentWindow } = await import("./deploymentWindowBoot");
      mountWindowRoot(bootDeploymentWindow(aux.parent));
      return;
    }
    case "new-project": {
      const { bootNewProjectWindow } = await import("./newProjectWindowBoot");
      mountWindowRoot(bootNewProjectWindow(aux.parent));
      return;
    }
    case "connect": {
      const { bootConnectWindow } = await import("./connectWindowBoot");
      mountWindowRoot(bootConnectWindow(aux.parent));
      return;
    }
    case "clone": {
      const { bootCloneWindow } = await import("./cloneWindowBoot");
      mountWindowRoot(bootCloneWindow(aux.parent));
      return;
    }
    case "run-configs": {
      const { bootRunConfigsWindow } = await import("./runConfigsWindowBoot");
      mountWindowRoot(bootRunConfigsWindow(aux.parent));
      return;
    }
  }
}
