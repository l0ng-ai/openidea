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
  type DebugSessionId,
  type LaunchConfig,
  type RunConfig,
} from "@/platform/ipc";
import { isRemoteWindow } from "@/platform/remote";
import { LOCAL_ADB_SOURCE } from "@/platform/android";
import { notifications } from "@/workbench/contributions";
import { jvmAttachDebuggerReady, KOTLIN_ADAPTER } from "./java";
import { startPreparedSession, useDebug } from "./state";

export interface AndroidDebugRequest {
  /** adb serial of an online device. */
  serial: string;
  applicationId: string;
  /** Fully qualified activity to start waiting for a debugger; null attaches to the running app. */
  activity: string | null;
  /** The process to attach to (Attach to Android Process); else the one named `applicationId`. */
  pid?: number | null;
  /** Force-stop the app when the session ends, though this didn't start it (a run started it for debugging). */
  stopApp?: boolean;
  /** The app's module, for its folder. */
  module: AndroidModule;
  /** Source folders the debugger shows: the selected variants' of the app and its libraries. */
  sourceRoots: string[];
  /** The adb source of the device (`local`, or `remote:<id>`); local when omitted. */
  source?: string;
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
    id: `android-debug:${r.module.path}`,
    name: r.module.path === ":" ? r.applicationId : r.module.path.replace(/^:/, ""),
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

/** Why an Android app needs the Kotlin debugger, whatever its sources are. */
export const androidDebuggerReason = () =>
  tx("Debugging an Android app needs the Kotlin debugger (kotlin-debug-adapter).");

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
export async function debugAndroidApp(
  r: AndroidDebugRequest,
  config: RunConfig = androidRunConfig(r),
  options: {
    show?: boolean;
    /** Debugs again once a missing debugger is installed; else this same request is repeated. */
    retry?: () => void;
  } = {},
): Promise<void> {
  if (isRemoteWindow()) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: tx`“${config.name}” can't be debugged`,
      body: tx("Android debugging needs a local project: adb and the device are on this computer."),
    });
    return;
  }
  const retry = options.retry ?? (() => void debugAndroidApp(r, config, options));
  // A run checked this before it started the app, which waits for the debugger by now.
  if (!r.stopApp && !(await jvmAttachDebuggerReady("", r.module.dir, retry, androidDebuggerReason()))) return;
  const source = r.source ?? LOCAL_ADB_SOURCE;
  let target: AndroidDebugTarget | null = null;
  const stop = () => {
    const t = target;
    target = null;
    if (t) void call(commands.androidDebugStop(r.serial, r.applicationId, t.port, source)).catch(() => undefined);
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
            : tx`Attaching to ${r.applicationId} on ${r.serial}…` + "\n",
        );
        const t = await call(
          commands.androidDebugStart(
            request,
            r.serial,
            r.applicationId,
            r.activity,
            r.pid ?? null,
            !!r.stopApp,
            source,
          ),
        );
        target = t;
        signal.throwIfAborted();
        report(
          (t.pid > 0
            ? tx`Connected to process ${t.pid} through localhost:${t.port}`
            : tx`Connected through localhost:${t.port}`) + "\n",
        );
        return androidLaunchConfig(config.name, r, t.port);
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    };
    id = await startPreparedSession(config, prepare, { show: options.show, retry });
  } catch (e) {
    stop();
    throw e;
  }
  if (id == null) stop();
  else onEnded(id, stop);
}
