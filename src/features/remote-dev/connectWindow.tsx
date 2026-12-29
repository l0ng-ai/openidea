/**
 * The Remote Development window (`connect-<parent>`): the connect dialog in its own native
 * window. The connection is its project window's (the remote project may open in it), so the
 * window hands the target over (`connectHandoff.ts`), shows the progress the project window sends
 * back, and closes once the project is open; a failure stays in the window, as in the dialog.
 */
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { RemoteProgress, RemoteTarget } from "@/platform/ipc";
import { useRemoteProgress } from "@/platform/remote";
import { closeDialogWindow, useDialogWindow } from "@/workbench/dialogWindow";
import { OverlayHost } from "@/workbench/OverlayHost";
import { useApplyTheme } from "@/workbench/theme";
import { WindowResizeHandles } from "@/workbench/WindowResizeHandles";
import { ConnectDialog } from "./ConnectDialog";
import { PROGRESS, REQUEST, RESULT, type ConnectRequest, type ConnectResult } from "./connectHandoff";

let nextId = 0;

/** Asks project window `parent` to connect; true once the project is open, false if it was not. */
async function requestConnect(parent: string, target: RemoteTarget, path: string): Promise<boolean> {
  const self = getCurrentWebviewWindow();
  const id = ++nextId;
  const offs: Array<() => void> = [];
  try {
    const result = new Promise<ConnectResult>((resolve) => {
      void self
        .listen<ConnectResult>(RESULT, ({ payload }) => payload.id === id && resolve(payload))
        .then((u) => {
          offs.push(u);
        });
    });
    offs.push(
      await self.listen<RemoteProgress | null>(PROGRESS, ({ payload }) =>
        useRemoteProgress.setState({ progress: payload }),
      ),
    );
    await emitTo(parent, REQUEST, { id, from: self.label, target, path } satisfies ConnectRequest);
    const { opened, error } = await result;
    if (error) throw new Error(error);
    return opened;
  } finally {
    offs.forEach((off) => off());
    useRemoteProgress.setState({ progress: null });
  }
}

export function ConnectWindow() {
  useApplyTheme();
  const parent = useDialogWindow((s) => s.parent);
  const connect = async (target: RemoteTarget, path: string) => {
    if (!parent) return false;
    const opened = await requestConnect(parent, target, path);
    if (opened) closeDialogWindow();
    return opened;
  };
  return (
    <>
      {parent && <ConnectDialog standalone onClose={closeDialogWindow} onConnect={connect} />}
      <OverlayHost />
      <WindowResizeHandles />
    </>
  );
}
