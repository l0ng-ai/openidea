/**
 * Debugging an Android app on a device (Android Studio's Debug button): `ide-android` starts the
 * app waiting for a debugger (or finds its running process), waits for it in `adb jdwp` and
 * forwards a local port to its VM; the Kotlin debug adapter then attaches to that port with the
 * selected variant's source folders. Ending the session removes the forward, and force-stops
 * the app when the IDE started it.
 */
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  nextRequestId,
  type AndroidDebugTarget,
  type AndroidModule,
  type AndroidProcess,
  type DebugSessionId,
  type LaunchConfig,
  type RunConfig,
} from "@/platform/ipc";
import { isRemoteWindow } from "@/platform/remote";
import { notifications } from "@/workbench/contributions";
import { jvmAttachDebuggerReady, KOTLIN_ADAPTER } from "./java";
import { startPreparedSession, useDebug } from "./state";

export interface AndroidDebugRequest {
  /** adb serial of an online device. */
  serial: string;
  applicationId: string;
  /** Fully qualified activity to start waiting for a debugger; null attaches to the running app. */
  activity: string | null;
  /** The process to attach to (Attach Debugger to Android Process), which Stop leaves running. */
  process?: AndroidProcess;
  /** Force-stop the app when the session ends, though this didn't start it (a run started it for debugging). */
  stopApp?: boolean;
  /** The app's module, for its folder. */
  module: AndroidModule;
  /** Source folders the debugger shows: the selected variants' of the app and its libraries. */
  sourceRoots: string[];
}

/** The Kotlin adapter (it debugs Java too) attached to the forwarded port. */
export function androidLaunchConfig(name: string, r: AndroidDebugRequest, port: number): LaunchConfig {
  return {
    name,
    adapter: KOTLIN_ADAPTER,
    request: "attach",
    program: null,
    args: [],
    cwd: r.module.dir,
    env: {},
    extraJson: JSON.stringify({
      projectRoot: r.module.dir,
      sourceRoots: r.sourceRoots,
      hostName: "127.0.0.1",
      port,
      timeout: 30_000,
    }),
  };
}

/** A configuration for the debug tab when the caller has none (the hidden action). */
export function androidRunConfig(r: AndroidDebugRequest): RunConfig {
  return {
    id: r.process ? `android-debug:${r.serial}:${r.process.name}` : `android-debug:${r.module.path}`,
    name: r.process
      ? `${r.process.name} (${r.process.pid})`
      : r.module.path === ":"
        ? r.applicationId
        : r.module.path.replace(/^:/, ""),
    kind: "android-debug",
    command: "",
    args: [],
    cwd: r.module.dir,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: KOTLIN_ADAPTER,
  };
}

/** Called once when the session (or its preparation) has ended. */
function onEnded(id: DebugSessionId, run: () => void) {
  const check = () => {
    const s = useDebug.getState().sessions[id];
    if (s && s.status !== "terminated") return;
    off();
    run();
  };
  const off = useDebug.subscribe(check);
  check();
}

/**
 * Debugs `r` on its device. Stop while it waits for the app cancels the wait (the backend
 * force-stops an app it started); a refused or failed start shows in the debug tab's console.
 */
export async function debugAndroidApp(r: AndroidDebugRequest, config: RunConfig = androidRunConfig(r)): Promise<void> {
  if (isRemoteWindow()) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: tx`“${config.name}” can't be debugged`,
      body: tx("Android debugging needs a local project: adb and the device are on this computer."),
    });
    return;
  }
  if (!(await jvmAttachDebuggerReady("", r.module.dir, () => void debugAndroidApp(r, config)))) return;
  let target: AndroidDebugTarget | null = null;
  const stop = () => {
    const t = target;
    target = null;
    if (t) void call(commands.androidDebugStop(r.serial, r.applicationId, t.port)).catch(() => undefined);
  };
  let id: DebugSessionId | null = null;
  try {
    const prepare = async (signal: AbortSignal, report: (text: string) => void) => {
      const request = nextRequestId();
      const cancel = () => void commands.cancelRequest(request).catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        report(
          r.activity
            ? tx`Starting ${r.applicationId} on ${r.serial}, waiting for the debugger…` + "\n"
            : tx`Attaching to ${r.process?.name ?? r.applicationId} on ${r.serial}…` + "\n",
        );
        const t = await call(
          r.process
            ? commands.androidDebugAttach(request, r.serial, r.process)
            : commands.androidDebugStart(request, r.serial, r.applicationId, r.activity, !!r.stopApp),
        );
        target = t;
        signal.throwIfAborted();
        report(tx`Connected to process ${t.pid} through localhost:${t.port}` + "\n");
        return androidLaunchConfig(config.name, r, t.port);
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    };
    // Rerun would look for a process that may be gone: it is picked again instead.
    id = await startPreparedSession(config, prepare, { rerunnable: !r.process });
  } catch (e) {
    stop();
    throw e;
  }
  if (id == null) stop();
  else onEnded(id, stop);
}
