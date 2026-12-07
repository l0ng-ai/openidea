/**
 * Debug for an Xcode scheme: the run builds and installs the app as Run does, but launches it
 * suspended (`simctl launch --wait-for-debugger`); lldb-dap then attaches to the pid simctl
 * prints, and the app's console output stays in the run's console.
 */
import { executeAction } from "@/platform/actions";
import type { AttachableProcess, RunConfig } from "@/platform/ipc";
import { startRun } from "./store";

/** `simctl launch`'s first line, `<bundle id>: <pid>`. */
const LAUNCHED = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+: (\d+)$/;

export function launchedPid(line: string): number | null {
  const m = LAUNCHED.exec(line.trim());
  return m ? Number(m[1]) : null;
}

/**
 * Xcode writes the paths of a project under `/private/tmp` into its debug info as `/tmp/…` (it
 * drops `/private`, as Foundation's path standardizing does), while the IDE has the real path:
 * LLDB maps them back, so breakpoints set on `/private/tmp/…` bind (#6665 E1b).
 */
export const XCODE_SOURCE_MAP = ["tmp", "var", "etc"].map((dir) => [`/${dir}`, `/private/${dir}`]);

export async function debugXcodeApp(config: RunConfig, show?: boolean): Promise<void> {
  let runId: number | null = null;
  let pending: number | null = null;
  let attached = false;
  const attach = (pid: number) => {
    attached = true;
    const attachable: AttachableProcess = {
      pid,
      name: config.params?.scheme || config.name,
      commandLine: "",
      kind: "native",
      adapter: "lldb-dap",
      host: null,
      port: null,
    };
    void executeAction("debug.attach", {
      attachable,
      process: runId,
      runConfig: config,
      show,
      extra: { sourceMap: XCODE_SOURCE_MAP, __openideaXcodeAttach: true },
    });
  };
  const session = await startRun(config, undefined, undefined, {
    launch: { ...config, params: { ...config.params, waitForDebugger: "1" } },
    show,
    onLine: (line) => {
      const pid = attached || pending !== null ? null : launchedPid(line);
      if (pid === null) return;
      if (runId === null) pending = pid;
      else attach(pid);
    },
  });
  runId = session?.runId ?? null;
  if (runId !== null && pending !== null && !attached) attach(pending);
}
