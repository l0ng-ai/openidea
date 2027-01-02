/**
 * Plugin configurations whose debugger attaches to a process the run starts (plugin API 1.9
 * `attach-child`, e.g. an Azure Functions worker started by `func start`): Debug runs the
 * configuration as Run does, waits for that process and attaches the debugger to it.
 */
import { executeAction, executeActionOrThrow, getAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { startRun, useRun, type RunSession } from "./store";

export function attachesToChild(config: RunConfig): boolean {
  return config.kind === "plugin" && !!config.params?.debugAttach;
}

/** Starts the run, then attaches; resolves with the run's session once it started (null when it didn't). */
export async function debugAttachingToChild(
  config: RunConfig,
  options: {
    show?: boolean;
    prepared?: boolean;
    typePrepared?: boolean;
    onExit?: (code: number | null, stopped: boolean) => void;
  } = {},
): Promise<RunSession | null> {
  const session = await startRun(config, undefined, undefined, options);
  const runId = session?.runId ?? null;
  if (runId === null) return session;
  void call(commands.pluginDebugAttachTarget(config.id, runId)).then(
    (attachable) =>
      executeAction("debug.attach", { attachable, process: runId, runConfig: config, show: options.show }),
    (e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      notifications().notify({
        group: "run",
        level: "warning",
        title: tx("Cannot attach the debugger"),
        body: tx`'${config.name}' keeps running without the debugger: ${message}`,
      });
    },
  );
  return session;
}

/** `run.attach-debugger`'s window request: attaches the debugger of `kind` to the loopback `port` the run opened. */
export async function attachDebuggerToRun(a: {
  run?: string;
  kind?: string;
  port?: number;
  timeoutMs?: number | null;
  module?: string | null;
}): Promise<void> {
  if (!a.run) throw new Error("Missing run id");
  const kind = a.kind;
  if (kind !== "java" && kind !== "python" && kind !== "go") throw new Error(`Unknown debugger '${kind}'`);
  if (!a.port) throw new Error("Missing debug port");
  const runSession = useRun
    .getState()
    .sessions.find((s) => String(s.runId) === a.run || s.config.params?.["plugin.operation"] === a.run);
  if (!runSession || runSession.status === "finished" || runSession.status === "failed")
    throw new Error(`No active run '${a.run}'`);
  const root = useProject.getState().project?.root;
  if (!root) throw new Error("No project");
  if (!getAction("debug.attach")) throw new Error("Debugger unavailable");
  const process = runSession.runId;
  if (kind !== "java" && a.timeoutMs != null) {
    const open = await call(commands.debugWaitPort(a.port, a.timeoutMs));
    if (!open) throw new Error(`Nothing is listening on 127.0.0.1:${a.port}`);
  }
  let attachError: string | null = null;
  const onAttachError = (message: string) => {
    attachError ??= message;
  };
  await executeActionOrThrow(
    "debug.attach",
    kind === "java"
      ? {
          name: runSession.config.name,
          module: a.module ?? runSession.config.module ?? runSession.config.cwd ?? "",
          hostName: "127.0.0.1",
          port: a.port,
          timeout: a.timeoutMs ?? undefined,
          process,
          runConfig: runSession.config,
          show: true,
          keepProcessOnFailure: true,
          onAttachError,
        }
      : {
          name: runSession.config.name,
          adapter: kind === "python" ? "debugpy" : "delve",
          hostName: "127.0.0.1",
          port: a.port,
          remoteRoot: root,
          process,
          runConfig: runSession.config,
          show: true,
          keepProcessOnFailure: true,
          onAttachError,
        },
  );
  if (attachError !== null) throw new Error(attachError);
}
