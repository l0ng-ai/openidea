/**
 * Debug (🐞) of an Android App configuration: the run builds, installs and starts the app as ▶
 * does, but with `am start -D` (`waitForDebugger`), so the app waits; once the run follows it,
 * the debugger attaches to the waiting app (`debug.androidApp`). Ending the debug session
 * force-stops the app, which ends the run; stopping the run ends the debug session.
 */
import { executeAction } from "@/platform/actions";
import { ADB_SOURCE_ENV, LOCAL_ADB_SOURCE, androidSourceOf, useAndroidModules } from "@/platform/android";
import { tx } from "@/platform/i18n";
import type { AndroidModule, RunConfig } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { androidType } from "./androidType";
import { chosenDevice } from "./devices";
import { startRun } from "./store";

/** The run's `Installing <applicationId> on <serial>: adb install …` line. */
const INSTALLING = /^Installing (\S+) on \S+: adb install /;
/** The run's `Launching on <serial>: adb shell am start …` line: the app was started on that device. */
const LAUNCHING = /^Launching on (\S+): adb shell am start /;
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

/** Debugs `config` from the start, as the Debug button does. */
const debugAgain = (config: RunConfig, show?: boolean) =>
  void executeAction("run.debugConfig", show === false ? { config, show: false } : config);

/** Whether the debugger is installed; when not, the debugger offers the install, then debugs again. */
function debuggerReady(config: RunConfig, show?: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    executeAction("debug.jvmAttachReady", {
      module: "",
      android: true,
      retry: () => debugAgain(config, show),
      done: resolve,
    }).then(
      (ran) => {
        if (!ran) resolve(true);
      },
      () => resolve(true),
    );
  });
}

/**
 * Whether Debug of Android App `config` is refused (in remote development, or without a debugger),
 * told to the user; checked before the run prepares the device and starts the app, which would
 * wait for a debugger that never comes.
 */
export async function androidDebugRefused(config: RunConfig, show?: boolean): Promise<boolean> {
  try {
    await androidType.prepareLaunch?.(config, { mode: "debug" });
    return !(await debuggerReady(config, show));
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
  if (!module || !(chosenDevice(config) || config.env?.ANDROID_SERIAL)) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: tx`Cannot debug '${config.name}'`,
      body: tx("Choose an Android device and app module first"),
    });
    return;
  }
  let applicationId = module.applicationId;
  const selected = chosenDevice(config)?.device.id;
  const source = config.env?.[ADB_SOURCE_ENV] || (selected ? androidSourceOf(selected) : LOCAL_ADB_SOURCE);
  // Settles once the run printed its launch (the device's serial), or ended or launched nothing (null).
  let launched = false;
  let settle: (serial: string | null) => void = () => undefined;
  const launch = new Promise<string | null>((resolve) => (settle = resolve));
  const settleLaunch = (serial: string | null) => {
    if (launched) return;
    launched = true;
    settle(serial);
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let runFailed = false;
  // The debug run waits in the backend launch gate for the adapter to connect, so start the
  // adapter from the launch line while `startRun` is still pending: awaiting `startRun` first
  // would wait for the adapter that this function has not started yet.
  const running = startRun(config, undefined, undefined, {
    launch: { ...config, params: { ...config.params, waitForDebugger: "1" } },
    show,
    typePrepared: true,
    prepareDevice: true,
    onSystemLine: (line) => {
      applicationId = installedApplicationId(line) ?? applicationId;
      const launching = LAUNCHING.exec(line.trim());
      if (launching) settleLaunch(launching[1]!);
      else if (line.includes("the configuration launches nothing")) settleLaunch(null);
    },
    onExit: () => settleLaunch(null),
  }).then((session) => {
    if (!session || session.runId == null) {
      runFailed = true;
      settleLaunch(null);
    } else if (!launched) timer = setTimeout(() => settleLaunch(null), LAUNCH_LINE_MS);
    return session;
  });
  const serial = await launch;
  if (timer) clearTimeout(timer);
  if (runFailed) {
    await running.catch(() => null);
    return;
  }
  if (!serial || !applicationId) {
    await running.catch(() => null);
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
  await Promise.all([
    executeAction("debug.androidApp", {
      request: {
        serial,
        applicationId,
        // Started already, waiting for the debugger.
        activity: null,
        stopApp: true,
        module,
        sourceRoots: debugSourceRoots(module, modules),
        source,
      },
      config,
      show,
      retry: () => debugAgain(config, show),
    }),
    running.catch(() => null),
  ]);
}
