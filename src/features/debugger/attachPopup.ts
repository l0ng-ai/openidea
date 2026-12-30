import { executeAction } from "@/platform/actions";
import { canUseCocosPreview } from "@/platform/cocosPreview";
import { call, commands, isTauri, type AttachableProcess, type CocosGameView, type RunConfig } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { notifications } from "@/workbench/contributions";
import { missingAdapter } from "./missingAdapter";
import { isCocosGameView, isCocosProcess } from "./attach";
import { useOverlays, type AttachPopupState } from "./ui/popoverStore";
import debug from "../../../crates/ide-dap/src/cocos_debug.json";

export function canAttachCocos({ project, opening } = useProject.getState()): boolean {
  return !opening && canUseCocosPreview(project);
}

/** Remember how to discover the target again, never a stale socket or a previous window's selection. */
export function reselectCocosTarget({
  mode,
  session,
  projectRoot,
  editorVersion,
  previewPort,
  runConfig,
}: AttachPopupState) {
  return async () => {
    const { project } = useProject.getState();
    if (
      (mode !== "cocos" && mode !== "cocos-game-view") ||
      session !== projectSession() ||
      projectRoot !== project?.root ||
      editorVersion !== project?.cocos?.editorVersion ||
      useOverlays.getState().attach
    )
      return;
    await openAttachPopup(mode, runConfig, previewPort);
  };
}

/** A preview port can be reassigned while the picker is open. Repeat the original host lookup. */
export async function recheckBrowserPreview(selected: AttachableProcess, previewPort?: number) {
  if (!isCocosProcess(selected) || isCocosGameView(selected)) return false;
  const target = selected.cocos;
  const discovered = await call(commands.debugCocosProcesses(previewPort ?? null));
  return discovered.some((p) => {
    const next = p.cocos;
    return (
      p.kind === selected.kind &&
      p.adapter === selected.adapter &&
      p.pid === selected.pid &&
      p.host === selected.host &&
      p.port === selected.port &&
      p.commandLine === selected.commandLine &&
      next &&
      ipcPath(next.webRoot) === ipcPath(target.webRoot) &&
      next.type === target.type &&
      next.url === target.url &&
      next.urlFilter === target.urlFilter &&
      next.webSocketDebuggerUrl === target.webSocketDebuggerUrl &&
      next.sourceMaps === target.sourceMaps &&
      next.timeout === target.timeout &&
      next.skipFiles.length === target.skipFiles.length &&
      next.skipFiles.every((file, index) => file === target.skipFiles[index])
    );
  });
}

/** Only the current project's verified editor preview belongs in this picker. */
export function gameViewResult(result: CocosGameView, root: string, launched = false, until?: number) {
  const row = result.target;
  const target =
    result.state === "ready" &&
    row &&
    isCocosGameView(row) &&
    row.cocos?.webSocketDebuggerUrl &&
    ipcPath(row.cocos.webRoot) === ipcPath(root)
      ? row
      : null;
  const state = result.state === "ready" && !target ? "unavailable" : result.state;
  const waiting = state === "waiting" || (launched && state === "notRunning");
  const watchUntil = waiting ? (until ?? Date.now() + debug.gameView.startupTimeoutMs) : undefined;
  return {
    processes: target ? [target] : [],
    gameView: { ...result, state, target, watchUntil, launched: waiting && launched },
  };
}

/** Applies only the latest request of the open popup; results for a closed or refreshed one are dropped. */
export async function openAttachPopup(
  mode: AttachPopupState["mode"] = "all",
  runConfig?: RunConfig,
  previewPort?: number,
) {
  const creator = mode === "cocos" || mode === "cocos-game-view";
  if (creator && !canAttachCocos()) return;
  if (!isTauri()) {
    notifications().notify({ group: "run", level: "warning", title: "Attaching needs the desktop app" });
    return;
  }
  const projectRoot = useProject.getState().project?.root ?? null;
  const previous = useOverlays.getState().attach;
  const editorVersion = useProject.getState().project?.cocos?.editorVersion;
  if (
    mode === "cocos-game-view" &&
    previous?.mode === mode &&
    previous.session === projectSession() &&
    previous.projectRoot === projectRoot &&
    previous.editorVersion === editorVersion
  )
    return;
  const pending = {
    ...(creator && { editorVersion, session: projectSession(), previewPort }),
    processes: null,
    error: null,
    mode,
    projectRoot,
    runConfig,
  };
  useOverlays.setState({ attach: pending });
  const current = () => {
    if (useOverlays.getState().attach !== pending) return false;
    if (
      creator &&
      (pending.session !== projectSession() ||
        !canAttachCocos() ||
        editorVersion !== useProject.getState().project?.cocos?.editorVersion)
    ) {
      useOverlays.setState({ attach: null });
      return false;
    }
    return (useProject.getState().project?.root ?? null) === projectRoot;
  };
  try {
    if (mode === "cocos-game-view") {
      const result = await call(commands.debugCocosGameView());
      if (current() && projectRoot)
        useOverlays.setState({ attach: { ...pending, ...gameViewResult(result, projectRoot) } });
      return;
    }
    const discovered = await call(
      mode === "unity"
        ? commands.debugUnityProcesses()
        : mode === "cocos"
          ? commands.debugCocosProcesses(previewPort ?? null)
          : commands.debugAttachableProcesses(),
    );
    if (current()) {
      const processes =
        mode === "cocos"
          ? discovered.filter(
              (p) =>
                isCocosProcess(p) &&
                !isCocosGameView(p) &&
                projectRoot &&
                ipcPath(p.cocos.webRoot) === ipcPath(projectRoot),
            )
          : discovered.filter((p) => (mode === "unity" ? p.kind === "unity" : p.kind !== "cocos"));
      useOverlays.setState({ attach: { ...pending, processes } });
    }
  } catch (e) {
    if (current())
      useOverlays.setState({
        attach: {
          ...pending,
          processes: [],
          error: e instanceof Error ? e.message : String(e),
          installTool: mode === "unity" ? missingAdapter("unity", e)?.tool : undefined,
        },
      });
  }
}

export async function installAttachAdapter() {
  const state = useOverlays.getState().attach;
  if (!state?.installTool) return;
  await executeAction("tools.install", state.installTool);
  if (useOverlays.getState().attach === state && useProject.getState().project?.root === state.projectRoot) {
    await openAttachPopup(state.mode, state.runConfig);
  }
}
