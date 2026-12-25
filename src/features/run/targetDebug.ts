/**
 * Debugging Python, Node.js and Go on run targets: the run starts the program under debugpy (the
 * bootstrap of `ide_remote::docker`), Node.js with `--inspect-brk`, or Go under a Delve headless
 * server, in a new container, or on the SSH host with an SSH forward of the port. Once debugpy
 * listens the bootstrap prints the port; Node and Delve print their own line once they listen,
 * after the IDE's line naming the project folder there. The debugger then attaches like Python
 * Remote Debug, Attach to Node.js or Go Remote, with the project folder mapped. Output stays in
 * the Run tab; stopping the debugger stops the program.
 */
import { executeAction } from "@/platform/actions";
import { call, commands, type RunConfig, type RunId } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";
import { inContainer } from "@/platform/remoteSettings";
import { targetOf } from "./remote";
import { isLive, startRun, stopSession, useRun } from "./store";
import { withRunTarget } from "@/platform/runTargetSelection";
import { useDebugRunSessions } from "@/workbench/contributions";

/** The bootstrap's first line, once the program has started. */
const STARTING = "debugpy is starting";

/** The bootstrap's line (`ide_remote::docker::DEBUG_READY`). */
const READY = /^debugpy is waiting for the debugger on port (\d+), project folder (.+)$/;

/** The IDE's line before a Node.js debug run starts (`ide_remote::docker::NODE_DEBUG_FOLDER`). */
const NODE_FOLDER = "Starting Node.js for the debugger, project folder ";

/** Node's line once the inspector listens (`Debugger listening on ws://0.0.0.0:9229/<id>`). */
const INSPECTOR = /^Debugger listening on ws:\/\/(?:\[[^\]]*\]|[^/:]+):(\d+)\//;

/** The IDE's line before a Go debug run starts (`ide_remote::delve::GO_DEBUG_FOLDER`). */
const GO_FOLDER = "Starting Delve for the debugger, project folder ";

/** Delve's line once its headless server listens (`API server listening at: [::]:40000`). */
const DELVE = /^API server listening at: .*:(\d+)$/;

interface Ready {
  port: number;
  remoteRoot: string;
}

/** Where the debugger attaches, from an output line of a container debug run. */
export function debugpyReady(line: string): Ready | null {
  const m = READY.exec(line.trim());
  return m ? { port: Number(m[1]), remoteRoot: m[2]! } : null;
}

/** The project folder on the target, from the IDE's line before a Node.js debug run. */
export function nodeDebugFolder(line: string): string | null {
  const text = line.trim();
  return text.startsWith(NODE_FOLDER) ? text.slice(NODE_FOLDER.length) : null;
}

/** The inspector's port, from Node's line once it listens. */
export function inspectorPort(line: string): number | null {
  const m = INSPECTOR.exec(line.trim());
  return m ? Number(m[1]) : null;
}

/** The project folder on the target, from the IDE's line before a Go debug run. */
export function goDebugFolder(line: string): string | null {
  const text = line.trim();
  return text.startsWith(GO_FOLDER) ? text.slice(GO_FOLDER.length) : null;
}

/** Delve's port, from its line once the headless server listens. */
export function delvePort(line: string): number | null {
  const m = DELVE.exec(line.trim());
  return m ? Number(m[1]) : null;
}

/** `config` as the backend runs it for debugging: under debugpy or with Node's inspector, waiting for the debugger. */
export function targetDebugLaunch(config: RunConfig): RunConfig {
  return { ...config, params: { ...config.params, targetDebug: "true" } };
}

/**
 * Debugs the PHP configuration `config` in a container of its Docker or Compose run target. Xdebug
 * is the side that connects, and gives up at once when nobody listens: the debugger listens first,
 * on a free port, with the container's mounts mapped onto their folders here; then the run starts
 * with that port for Xdebug. The debugger keeps listening for the PHP processes the program
 * starts, so it is stopped when the run ends.
 */
async function debugPhpInContainer(config: RunConfig, target: string): Promise<void> {
  let info;
  try {
    info = await call(commands.runContainerXdebug(target));
  } catch (e) {
    notifications().notify({
      group: "run",
      level: "error",
      title: tx("Cannot start container debugging"),
      body: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  const startProcess = async (): Promise<RunId | null> => {
    const launch = targetDebugLaunch(config);
    const session = await startRun(config, undefined, undefined, {
      launch: { ...launch, params: { ...launch.params, targetDebugPort: String(info.port) } },
      debuggerWaiting: true,
    });
    if (!session) return null;
    const current = () => useRun.getState().sessions.find((s) => s.id === session.id);
    // The run's id comes with its start; a run that failed to start never gets one.
    const runId = await new Promise<RunId | null>((resolve) => {
      const check = () => {
        const s = current();
        if (s?.runId != null) resolve(s.runId);
        else if (!s || !isLive(s)) resolve(null);
        else return false;
        return true;
      };
      if (check()) return;
      const unsubscribe = useRun.subscribe(() => check() && unsubscribe());
    });
    if (runId === null) return null;
    const stopDebugger = () => {
      for (const d of useDebugRunSessions.getState().serviceSessions)
        if (d.processId === runId && d.status !== "terminated") void d.stop({ stopProcess: false });
    };
    const unsubscribe = useRun.subscribe(() => {
      const s = current();
      if (s && isLive(s)) return;
      unsubscribe();
      stopDebugger();
    });
    return runId;
  };
  await executeAction("debug.attach", {
    name: config.name,
    adapter: "php-debug",
    port: info.port,
    mounts: info.mounts,
    runConfig: config,
    startProcess,
  });
}

/** Runs `config` on its run target under debugpy (Node.js: with its inspector; Go: under Delve) and attaches the debugger. */
export async function debugOnTarget(config: RunConfig): Promise<void> {
  config = withRunTarget(config);
  const target = targetOf(config);
  if (config.debugAdapter === "php-debug" && target) return debugPhpInContainer(config, target.id);
  const container = !target || inContainer(target);
  const node = config.debugAdapter === "js-debug";
  const go = config.debugAdapter === "delve";
  // Node.js and Delve: the IDE names the project folder first, then the program says it listens.
  const announced = node || go;
  let sessionId: string | null = null;
  let ready: Ready | null = null;
  let nodeFolder: string | null = null;
  let done = false;
  const pending: { timer?: ReturnType<typeof setTimeout>; unsubscribe?: () => void } = {};
  const finish = () => {
    done = true;
    clearTimeout(pending.timer);
    pending.unsubscribe?.();
  };
  const fail = (body: string) => {
    finish();
    notifications().notify({
      group: "run",
      level: "error",
      title: container ? tx("Cannot start container debugging") : tx("Cannot start debugging on the SSH host"),
      body,
    });
  };
  const attach = ({ port, remoteRoot }: Ready) => {
    if (done) return;
    finish();
    const runId = useRun.getState().sessions.find((s) => s.id === sessionId)?.runId ?? null;
    void executeAction("debug.attach", {
      name: config.name,
      adapter: node ? "js-debug" : go ? "delve" : "debugpy",
      hostName: "127.0.0.1",
      port,
      remoteRoot,
      process: runId,
      runConfig: config,
    });
  };
  const startTimer = () => {
    if (done || pending.timer) return;
    pending.timer = setTimeout(() => {
      fail(
        node
          ? tx("The Node.js inspector did not become ready within 120 seconds. Check the Run console.")
          : go
            ? tx("Delve did not become ready within 120 seconds. Check the Run console.")
            : container
              ? tx(
                  "debugpy did not become ready within 120 seconds. Check the Run console and the container's Python interpreter.",
                )
              : tx(
                  "debugpy did not become ready within 120 seconds. Check the Run console and the SSH host's Python interpreter.",
                ),
      );
      if (sessionId) void stopSession(sessionId);
    }, 120_000);
  };
  const session = await startRun(config, undefined, undefined, {
    launch: targetDebugLaunch(config),
    onLine: (line) => {
      if (done) return;
      // Over SSH the project and debugpy may be uploaded first, for as long as the link needs:
      // the wait starts with the program.
      if (!announced && line.trim() === STARTING) startTimer();
      const port = nodeFolder === null ? null : node ? inspectorPort(line) : go ? delvePort(line) : null;
      const parsed = announced ? (port === null ? null : { port, remoteRoot: nodeFolder! }) : debugpyReady(line);
      if (!parsed) return;
      ready = parsed;
      if (sessionId) attach(ready);
    },
    onSystemLine: (line) => {
      const folder = done ? null : node ? nodeDebugFolder(line) : go ? goDebugFolder(line) : null;
      if (folder === null) return;
      nodeFolder = folder;
      startTimer();
    },
  });
  if (!session) return;
  sessionId = session.id;
  const check = () => {
    const current = useRun.getState().sessions.find((s) => s.id === sessionId);
    if (!current || current.stopped || current.status === "failed") finish();
    else if (!isLive(current))
      fail(
        node
          ? container
            ? tx("The container exited before the Node.js inspector was ready. Check the Run console for errors.")
            : tx("The program exited before the Node.js inspector was ready. Check the Run console for errors.")
          : go
            ? container
              ? tx("The container exited before Delve was ready. Check the Run console for errors.")
              : tx("The program exited before Delve was ready. Check the Run console for errors.")
            : container
              ? tx("The container exited before debugpy was ready. Check the Run console for errors.")
              : tx("The program exited before debugpy was ready. Check the Run console for errors."),
      );
  };
  pending.unsubscribe = useRun.subscribe(check);
  check();
  if (done) return;
  if (ready) return attach(ready);
  if (container) startTimer();
}
