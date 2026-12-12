/** The running Unity Editor of this window's project, as the backend last saw it. */
import { create } from "zustand";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { call, commands, onIdeEvent, type UnityCommand, type UnityEditorState } from "@/platform/ipc";
import { editorService, notifications } from "@/workbench/contributions";

export const PROJECT = "unity.project";
export const CONNECTED = "unity.connected";
export const PLAYING = "unity.playing";
export const CAN_PLAY = "unity.canPlay";

const NONE: UnityEditorState = { kind: "notRunning" };

export const useUnity = create<{ state: UnityEditorState }>(() => ({ state: NONE }));

function show(state: UnityEditorState) {
  useUnity.setState({ state });
  const connected = state.kind === "connected";
  setContext(CONNECTED, connected);
  setContext(PLAYING, connected && state.playing);
  setContext(CAN_PLAY, connected && (state.playing || !state.compileErrors));
}

/** Follows the Unity Editor of the open project until the returned function is called. */
export function watchUnityEditor(): () => void {
  // A later event, request or the end of watching makes an answer outdated.
  let current = 0;
  const load = () => {
    const request = ++current;
    const answer = (state: UnityEditorState) => request === current && show(state);
    // Restricted Mode: not followed until the project is trusted.
    call(commands.unityEditorState()).then(answer, () => answer(NONE));
  };
  setContext(PROJECT, true);
  const offState = onIdeEvent("unityEditor", (e) => {
    current++;
    show(e.state);
  });
  const offTrust = onIdeEvent("projectTrustChanged", load);
  load();
  return () => {
    current++;
    offState();
    offTrust();
    setContext(PROJECT, false);
    show(NONE);
  };
}

/** Why the Unity actions are off, or null while they work. */
export function disconnectedReason(state: UnityEditorState): string | null {
  switch (state.kind) {
    case "connected":
      return null;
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
    if (command === "refresh") await editorService().saveAll({ skipUntitled: true });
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
