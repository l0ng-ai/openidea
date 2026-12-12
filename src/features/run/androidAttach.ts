/**
 * Attach Debugger to Android Process: the devices of the device chooser for the debugger's Attach
 * dialog, and the project's side of attaching to the process picked there (`debug.androidApp`).
 */
import { executeAction } from "@/platform/actions";
import { mainAndroidModule, useAndroidModules, type AndroidAttachSource } from "@/platform/android";
import { tx } from "@/platform/i18n";
import { isRemoteWindow } from "@/platform/remote";
import { notifications } from "@/workbench/contributions";
import { onlineAndroidDevices } from "./androidDevices";
import { debugSourceRoots } from "./androidDebug";

/** The application module whose selected variant is installed as `applicationId`. */
const moduleOf = (applicationId: string) =>
  useAndroidModules.getState().modules.find((m) => m.kind === "application" && m.applicationId === applicationId);

const source: AndroidAttachSource = {
  devices: onlineAndroidDevices,
  ofProject: (process) => !!moduleOf(process.package),
  attach: async (serial, process) => {
    const { modules } = useAndroidModules.getState();
    // Another variant of the app, or an app that isn't the project's: the main module's sources.
    const module = moduleOf(process.package) ?? mainAndroidModule(modules);
    if (!module) return;
    await executeAction("debug.androidApp", {
      request: {
        serial,
        applicationId: process.package,
        activity: null,
        process,
        module,
        sourceRoots: debugSourceRoots(module, modules),
      },
    });
  },
};

export async function attachAndroidProcess(): Promise<void> {
  if (isRemoteWindow()) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: "Attach Debugger to Android Process",
      body: tx("Android debugging needs a local project: adb and the device are on this computer."),
    });
    return;
  }
  await executeAction("debug.attachAndroid", source);
}
