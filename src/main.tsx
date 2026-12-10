import { auxiliaryWindow } from "./platform/auxWindow";
import { call, commands, isTauri } from "./platform/ipc";
import { initWebRuntime, isWebMode } from "./platform/webBridge";
import { installCommonWindowBoot } from "./windowBoot";

await initWebRuntime();

// Auxiliary windows (`settings-<parent>`, `comparison-<parent>-<n>`, `diff-<parent>-<n>`,
// `deployment-<parent>`, `new-project-<parent>`, `clone-<parent>`, `connect-<parent>`) load only their own module graph, without Workbench or CodeMirror
// when not needed.
const aux = auxiliaryWindow();

if (!import.meta.env.VITE_OPENIDEA_PHONE) {
  if (aux?.kind === "settings") {
    void import("./features/plugins/earlyProgressSkin")
      .then(({ mountEarlyProgress }) => mountEarlyProgress("settings-loading"))
      .catch((e) => console.warn("Cannot mount Settings splash skin", e));
  } else if (!aux && isTauri() && !isWebMode()) {
    void call(commands.windowHasTrustedProjectLaunch())
      .then(async (trusted) => {
        if (trusted !== true) return;
        const { mountEarlyProgress } = await import("./features/plugins/earlyProgressSkin");
        mountEarlyProgress("project-opening");
      })
      .catch(() => {});
  }
}
await installCommonWindowBoot();

if (import.meta.env.VITE_OPENIDEA_PHONE) {
  // The phone app (`mobile/`): a client of a paired desktop.
  const { bootPhone } = await import("./phone/boot");
  bootPhone();
} else if (aux) {
  const { bootAuxiliaryWindow } = await import("./auxiliaryBoot");
  await bootAuxiliaryWindow(aux);
} else {
  const { bootWorkbenchWindow } = await import("./workbenchBoot");
  await bootWorkbenchWindow();
}
