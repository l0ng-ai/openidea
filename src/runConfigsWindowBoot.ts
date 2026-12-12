import type { ComponentType } from "react";
import { installLocaleSync } from "./features/app/locale";
import { jsBrowserType } from "./features/debugger/browser";
import { REMOTE_TYPES } from "./features/debugger/remote";
import { activateRunConfigPlugins } from "./features/plugins/runConfigWindow";
import { junitType } from "./features/run/junitType";
import { activateRunConfigsWindow, RunConfigsWindow } from "./features/run/runConfigsWindow";
import { registerBuiltinTypes } from "./features/run/types";
import { DOCKER_RUN_TYPES } from "./features/services/runTypes";
import { trackRuntimeSettings } from "./features/settings/runtime";
import { activateList } from "./windowBoot";
import { registerRunConfigType } from "./workbench/contributions";

function registerRunConfigWindowTypes(): () => void {
  const disposers = [
    registerBuiltinTypes(),
    registerRunConfigType(junitType),
    ...REMOTE_TYPES.map(registerRunConfigType),
    registerRunConfigType(jsBrowserType),
    ...DOCKER_RUN_TYPES.map(registerRunConfigType),
  ];
  return () => disposers.reverse().forEach((d) => d());
}

/** Run/Debug Configurations window of project window `parent`: no workbench or editors. */
export function bootRunConfigsWindow(parent: string): ComponentType {
  activateList("run configs window", [
    ["locale", installLocaleSync],
    ["settings", trackRuntimeSettings],
    ["run-types", registerRunConfigWindowTypes],
    ["plugins", activateRunConfigPlugins],
    ["run-configs", () => activateRunConfigsWindow(parent)],
  ]);
  return RunConfigsWindow;
}
