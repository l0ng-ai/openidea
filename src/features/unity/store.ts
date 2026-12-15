/** The running Unity Editor of this window's project, as the backend last saw it. */
import { create } from "zustand";
import { whenAllSynced } from "@/editor/api";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  nextRequestId,
  isCancelled,
  type RequestId,
  onIdeEvent,
  type UnityCommand,
  type UnityEditorState,
  type UnityPipelineState,
  type UnityRecompileResult,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { removeTask, upsertTask } from "@/workbench/tasks";
import { editorService, notifications } from "@/workbench/contributions";

export const PROJECT = "unity.project";
export const CONNECTED = "unity.connected";
export const PLAYING = "unity.playing";
export const CAN_PLAY = "unity.canPlay";
/** The trusted Unity project lacks the OpenIDEA package or needs a newer one. */
export const PACKAGE = "unity.package";
/** The running Unity Editor's com.unity.pipeline service answers for this project. */
export const PIPELINE_CONNECTED = "unity.pipelineConnected";

type State = UnityEditorState | { kind: "restricted" };
const NONE: UnityEditorState = { kind: "notRunning" };
const NO_PIPELINE: UnityPipelineState = { kind: "notConnected" };

export const useUnity = create<{ state: State }>(() => ({ state: NONE }));
export const useUnityPipeline = create<{ state: UnityPipelineState }>(() => ({ state: NO_PIPELINE }));

function show(state: State) {
  useUnity.setState({ state });
  const connected = state.kind === "connected";
  setContext(CONNECTED, connected);
  setContext(PLAYING, connected && state.playing);
  setContext(CAN_PLAY, connected && (state.playing || !state.compileErrors));
}

let pending: { request: RequestId; started: boolean } | null = null;

function cancelRecompile() {
  if (pending === null) return;
  if (pending.started) void commands.cancelRequest(pending.request);
  pending = null;
  setContext(PIPELINE_CONNECTED, useUnityPipeline.getState().state.kind === "connected");
}

function showPipeline(state: UnityPipelineState) {
  useUnityPipeline.setState({ state });
  setContext(PIPELINE_CONNECTED, state.kind === "connected" && pending === null);
}

/** Follows the Unity Editor of the open project until the returned function is called. */
export function watchUnityEditor(): () => void {
  // A later event, request or the end of watching makes an answer outdated.
  const project = useProject.getState().project;
  let trusted = project?.trusted;
  let current = 0;
  const load = () => {
    const request = ++current;
    if (!trusted) return show({ kind: "restricted" });
    const answer = (state: UnityEditorState) => request === current && show(state);
    call(commands.unityEditorState()).then(answer, () => answer(NONE));
  };
  setContext(PROJECT, true);
  const offState = onIdeEvent("unityEditor", (e) => {
    if (!trusted) return;
    current++;
    show(e.state);
  });
  const offTrust = onIdeEvent("projectTrustChanged", (e) => {
    if (e.root !== project?.root) return;
    trusted = e.trusted;
    load();
  });
  load();
  return () => {
    current++;
    offState();
    offTrust();
    setContext(PROJECT, false);
    show(NONE);
  };
}

/** Follows the project's com.unity.pipeline service until the returned function is called. */
export function watchUnityPipeline(): () => void {
  const project = useProject.getState().project;
  let trusted = project?.trusted;
  let current = 0;
  const load = () => {
    const request = ++current;
    if (!trusted) {
      cancelRecompile();
      return showPipeline(NO_PIPELINE);
    }
    const answer = (state: UnityPipelineState) => request === current && showPipeline(state);
    call(commands.unityPipelineState()).then(answer, () => answer(NO_PIPELINE));
  };
  const offState = onIdeEvent("unityPipeline", (e) => {
    if (!trusted) return;
    current++;
    showPipeline(e.state);
  });
  const offTrust = onIdeEvent("projectTrustChanged", (e) => {
    if (e.root !== project?.root) return;
    trusted = e.trusted;
    load();
  });
  load();
  return () => {
    current++;
    offState();
    offTrust();
    cancelRecompile();
    showPipeline(NO_PIPELINE);
  };
}

/** The Editor state lines the pipeline service reports, for the status menu and tooltip. */
export function pipelineStatusLines(state: UnityPipelineState): string[] {
  if (state.kind === "reconnecting") return [tx("Reconnecting to Unity…")];
  if (state.kind !== "connected") return [];
  const play =
    state.playMode === "playing" ? tx("Playing") : state.playMode === "paused" ? tx("Paused") : tx("Edit mode");
  const lines = [play];
  if (state.compiling) lines.push(tx("Compiling scripts…"));
  if (state.domainReload) lines.push(tx("Reloading scripts…"));
  return lines;
}

/** Why the Unity actions are off, or null while they work. */
export function disconnectedReason(state: State): string | null {
  switch (state.kind) {
    case "connected":
      return null;
    case "restricted":
      return tx("Unity controls are disabled in Restricted Mode.");
    case "reconnecting":
      return tx("Unity is busy or reloading scripts");
    case "notRunning":
      return tx("Open this project in the Unity Editor");
    case "notConnected":
      return tx(
        "Unity does not answer. Install version 1.1.0 or later of the OpenIDEA package and select OpenIDEA as Unity's external script editor.",
      );
  }
}

export async function sendToUnity(command: UnityCommand) {
  try {
    if (command === "refresh") {
      const root = useProject.getState().project?.root;
      await editorService().saveAll({ skipUntitled: true });
      if (useProject.getState().project?.root !== root || useUnity.getState().state.kind !== "connected") return;
    }
    await call(commands.unityEditorCommand(command));
  } catch (err) {
    notifications().notify({
      group: "unity",
      level: "warning",
      key: "unity.command",
      title: tx("Unity did not receive the command"),
      body: tx(err instanceof Error ? err.message : String(err)),
    });
  }
}

/** Saves all files, then asks Unity's pipeline service to recompile scripts. */
export async function recompileScripts() {
  if (pending !== null || useUnityPipeline.getState().state.kind !== "connected") return;
  const session = projectSession();
  const request = nextRequestId();
  const id = `unity.recompile.${request}`;
  const operation = { request, started: false };
  pending = operation;
  setContext(PIPELINE_CONNECTED, false);
  const active = () => pending === operation && session === projectSession();
  try {
    await editorService().saveAll({ skipUntitled: true });
    if (!active() || useUnityPipeline.getState().state.kind !== "connected") return;
    operation.started = true;
    upsertTask({
      id,
      title: tx("Recompile Scripts"),
      fraction: null,
      done: false,
      message: null,
      cancel: () => {
        if (active()) cancelRecompile();
      },
    });
    const result: UnityRecompileResult = await call(commands.unityRecompileScripts(request));
    if (!active() || result.kind !== "failed") return;
    notifications().notify({
      group: "unity",
      level: "warning",
      key: "unity.recompile",
      userInitiated: true,
      title: tx("Unity scripts failed to compile"),
      body: tx("Compiler errors are listed in Problems."),
    });
  } catch (err) {
    if (!active() || isCancelled(err)) return;
    notifications().notify({
      group: "unity",
      level: "warning",
      key: "unity.command",
      title: tx("Unity did not recompile scripts"),
      body: tx(err instanceof Error ? err.message : String(err)),
    });
  } finally {
    removeTask(id);
    if (pending === operation) {
      pending = null;
      setContext(PIPELINE_CONNECTED, useUnityPipeline.getState().state.kind === "connected");
    }
  }
}

/** Adds the OpenIDEA package to the project's manifest, or raises its version. */
export async function addPackage() {
  const session = projectSession();
  try {
    await whenAllSynced();
    if (session !== projectSession()) return;
    const previous = await call(commands.unityAddPackage());
    if (session !== projectSession() || previous === "installed") return;
    const outdated = previous === "outdated";
    notifications().notify({
      group: "unity",
      level: "info",
      key: "unity.package",
      userInitiated: true,
      title: outdated ? "OpenIDEA package updated" : "OpenIDEA package added",
      body: outdated
        ? "Switch to Unity to install the new version."
        : "Switch to Unity to install it. Then select OpenIDEA as the external script editor in Preferences > External Tools and regenerate the project files.",
    });
  } catch (err) {
    if (session !== projectSession()) return;
    notifications().notify({
      group: "unity",
      level: "warning",
      key: "unity.package",
      userInitiated: true,
      title: "Packages/manifest.json was not changed",
      body: tx(err instanceof Error ? err.message : String(err)),
    });
  }
}
