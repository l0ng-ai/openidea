/**
 * Debug (🐞) of an Android App configuration: the run builds, installs and starts the app as ▶
 * does, but with `am start -D` (`waitForDebugger`), so the app waits; once the run follows it,
 * the debugger attaches to the waiting app (`debug.androidApp`). Ending the debug session
 * force-stops the app, which ends the run; stopping the run ends the debug session.
 */
import { executeAction } from "@/platform/actions";
import { useAndroidModules } from "@/platform/android";
import { tx } from "@/platform/i18n";
import type { AndroidModule, RunConfig } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { androidType } from "./androidType";
import { startRun } from "./store";

/** The run's `Installing <applicationId> on <serial>: adb install …` line. */
const INSTALLING = /^Installing (\S+) on \S+: adb install /;
/** The run's `Launching on <serial>: adb shell am start …` line: the app was started. */
const LAUNCHING = /^Launching on \S+: adb shell am start /;
/**
 * How long the `Launching on …` line gets once the run's process started: the console hands its
 * lines over in batches (each animation frame, or 100 ms in a background window), after `startRun`.
 */
const LAUNCH_LINE_MS = 5_000;

/**
 * Source folders the debugger shows: the app module's, and those of the library modules it can
 * depend on. The Gradle sync model doesn't report module dependencies, so every library module
 * counts; other application modules (and their duplicate packages) stay out.
 */
export function debugSourceRoots(app: AndroidModule, modules: readonly AndroidModule[]): string[] {
  const libraries = modules.filter((m) => m !== app && m.kind.endsWith("library"));
  return [...app.sourceRoots, ...libraries.flatMap((m) => m.sourceRoots)];
}

/** The applicationId the run installed (the APK's, which can differ from the module's). */
export function installedApplicationId(line: string): string | null {
  return INSTALLING.exec(line.trim())?.[1] ?? null;
}

/**
 * Whether Debug of Android App `config` is refused (in remote development), told to the user;
 * checked before the device chooser prepares the device, as the run checks it.
 */
export async function androidDebugRefused(config: RunConfig): Promise<boolean> {
  try {
    await androidType.prepareLaunch?.(config, { mode: "debug" });
    return false;
  } catch (e) {
    notifications().notify({
      group: "run",
      level: "error",
      title: tx`Cannot debug '${config.name}'`,
      body: e instanceof Error ? e.message : String(e),
    });
    return true;
  }
}

export async function debugAndroidRun(config: RunConfig, show?: boolean): Promise<void> {
  const modules = useAndroidModules.getState().modules;
  const path = config.params?.module?.trim() || ":app";
  const module = modules.find((m) => m.path === path);
  const serial = config.env?.ANDROID_SERIAL;
  if (!module || !serial) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: tx`Cannot debug '${config.name}'`,
      body: tx("Choose an Android device and app module first"),
    });
    return;
  }
  let applicationId = module.applicationId;
  // Settles once the run printed its launch (true), or ended or launched nothing (false).
  let settle: (launched: boolean) => void = () => undefined;
  const launch = new Promise<boolean>((resolve) => (settle = resolve));
  const session = await startRun(config, undefined, undefined, {
    launch: { ...config, params: { ...config.params, waitForDebugger: "1" } },
    show,
    typePrepared: true,
    onSystemLine: (line) => {
      applicationId = installedApplicationId(line) ?? applicationId;
      if (LAUNCHING.test(line.trim())) settle(true);
      else if (line.includes("the configuration launches nothing")) settle(false);
    },
    onExit: () => settle(false),
  });
  if (session?.runId == null) return;
  const timer = setTimeout(() => settle(false), LAUNCH_LINE_MS);
  const launched = await launch;
  clearTimeout(timer);
  if (!launched || !applicationId) {
    notifications().notify({
      group: "run",
      level: "info",
      title: tx`'${config.name}' started nothing to debug`,
      body:
        config.params?.launch === "nothing"
          ? tx("Its Launch option is Nothing: attach the debugger once the app runs.")
          : tx("The run didn't start the app: see its console."),
    });
    return;
  }
  await executeAction("debug.androidApp", {
    request: {
      serial,
      applicationId,
      // Started already, waiting for the debugger.
      activity: null,
      stopApp: true,
      module,
      sourceRoots: debugSourceRoots(module, modules),
    },
    config,
  });
}
