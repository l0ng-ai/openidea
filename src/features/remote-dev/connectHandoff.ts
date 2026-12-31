/**
 * The project window's side of the Remote Development window (`connectWindow.tsx`): opens it, and
 * connects for it. Apart from the window's view, which a project window never loads.
 */
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { Window } from "@tauri-apps/api/window";
import { logError } from "@/platform/errorLog";
import { call, commands, isCancelled, isTauri, type RemoteTarget } from "@/platform/ipc";
import { isRemoteWindow, useRemoteProgress } from "@/platform/remote";
import { showError } from "@/workbench/messages";
import { openRemoteProject } from "@/workbench/projectWindow";
import { windowBackgroundHex } from "@/workbench/theme";
import { openDevContainer } from "./container";
import { openConnectDialog, useConnectDialog } from "./model";

export const REQUEST = "openidea://connect/request";
export const PROGRESS = "openidea://connect/progress";
export const RESULT = "openidea://connect/result";

export interface ConnectRequest {
  id: number;
  from: string;
  target: RemoteTarget;
  path: string;
}
export interface ConnectResult {
  id: number;
  opened: boolean;
  error?: string;
}

/** File › Remote Development…: its own window in the desktop app, else a dialog in this page. */
export function showConnect() {
  if (!isTauri() || isRemoteWindow()) return openConnectDialog();
  void call(commands.windowOpenConnect(windowBackgroundHex())).catch((e: unknown) => {
    logError("cannot open the Remote Development window", e);
    openConnectDialog();
  });
}

/** Connects for the Remote Development window, here in its project window. */
export function installConnectHandoff(): () => void {
  if (!isTauri()) return () => {};
  let self: ReturnType<typeof getCurrentWebviewWindow>;
  try {
    self = getCurrentWebviewWindow();
  } catch {
    return () => {}; // Not a desktop window (tests).
  }
  let disposed = false;
  let off: (() => void) | undefined;
  void self
    .listen<ConnectRequest>(REQUEST, ({ payload: { id, from, target, path } }) => {
      void self.setFocus().catch(() => {});
      const relay = useRemoteProgress.subscribe((s) => void emitTo(from, PROGRESS, s.progress).catch(() => {}));
      useConnectDialog.setState({ inWindow: true });
      const reply = async (result: ConnectResult) => {
        const dialog = await Window.getByLabel(from);
        if (dialog) {
          if (!result.opened) await dialog.setFocus().catch(() => {});
          return emitTo(from, RESULT, result);
        }
        // The window is gone (closed, or with this window's old project): tell it here.
        if (result.error) await showError("Cannot connect to the remote host", result.error);
      };
      void (
        target.kind === "devContainer"
          ? openDevContainer(target.folder, target.config)
          : openRemoteProject(target, path)
      )
        .then(
          (opened) => reply({ id, opened }),
          (e: unknown) => reply(isCancelled(e) ? { id, opened: false } : { id, opened: false, error: errorText(e) }),
        )
        .finally(() => {
          relay();
          useConnectDialog.setState({ inWindow: false });
        });
    })
    .then((u) => (disposed ? u() : (off = u)));
  return () => {
    disposed = true;
    off?.();
  };
}

function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}
