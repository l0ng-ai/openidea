import { auxiliaryWindow } from "./platform/auxWindow";
import { allocateWindowLabel, initWebRuntime, shouldActivateWebRuntime } from "./platform/webBridge";
import { installCommonWindowBoot } from "./windowBoot";

if (window === window.top && shouldActivateWebRuntime() && !import.meta.env.DEV) {
  const { startWebTabs } = await import("./platform/webProjectTabs");
  startWebTabs(allocateWindowLabel());
} else {
  await initWebRuntime();
  await installCommonWindowBoot();

  // Auxiliary windows (`settings-<parent>`, `comparison-<parent>-<n>`, `diff-<parent>-<n>`,
  // `deployment-<parent>`, `new-project-<parent>`, `clone-<parent>`, `connect-<parent>`,
  // `run-configs-<parent>`) load only their own module graph, without Workbench or CodeMirror
  // when not needed.
  const aux = auxiliaryWindow();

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
}
