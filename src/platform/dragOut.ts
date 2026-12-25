/**
 * Files dragged out of the window become an OS file drag, so the app they are dropped
 * on (Explorer, Finder, an SFTP client) copies them, as from IDEA's Project view (#2867).
 * Local projects drag file URLs on every OS, and so do WSL projects on Windows through their
 * `\\wsl.localhost` share; remote files on macOS use `NSFilePromiseProvider`
 * to stream downloads directly to the drop destination over SFTP.
 */
import type { RemoteDragItem, RemoteDragSource } from "@/bindings";
import { fileManagerPath } from "./fileManager";
import { call, commands, isTauri } from "./ipc";
import { usePlatform } from "./platformInfo";
import { isRemoteWindow, useRemote } from "./remote";
import { isWebMode } from "./webBridge";

export type { RemoteDragItem, RemoteDragSource };

/** The running drag, until it ends or the next press shows none is live. */
let running: object | null = null;
const pressed = () => {
  running = null;
};

/** Whether local files can be dragged out of this window: a local project's, or a WSL project's on Windows. */
export function canDragOut(): boolean {
  if (!isTauri() || isWebMode()) return false;
  if (!isRemoteWindow()) return true;
  return useRemote.getState().session?.target.kind === "wsl" && usePlatform.getState().os === "windows";
}

/** Whether remote files can be dragged out of this window as OS file promises (macOS). */
export function canDragOutRemote(kind: RemoteDragSource["kind"]): boolean {
  if (!isTauri() || isWebMode() || usePlatform.getState().os !== "macos") return false;
  if (kind === "remoteProject") {
    const target = useRemote.getState().session?.target.kind;
    return target === "ssh" || target === "iroh";
  }
  return true;
}

export function pointerOverOtherWindow(): Promise<boolean> {
  return call(commands.windowPointerOverOther());
}

async function runOsDrag(start: () => Promise<boolean>): Promise<boolean> {
  const drag = {};
  running = drag;
  // A backend that loses the drag never resolves; a fresh press means it is over anyway.
  window.addEventListener("pointerdown", pressed, true);
  try {
    return await start();
  } catch (e) {
    console.warn("could not drag files out", e);
    return false;
  } finally {
    if (running === drag) running = null;
    window.removeEventListener("pointerdown", pressed, true);
  }
}

/**
 * Hands `paths` to an OS drag; call while the primary button is held, once the pointer
 * left the window. Resolves when the drag ends: true when another app took the files.
 */
export function dragOut(paths: readonly string[]): Promise<boolean> {
  // A WSL window's paths are inside the distro (`/home/…`); Windows reaches them as `\\wsl.localhost\<distro>\…`.
  const local = isRemoteWindow() ? paths.map((path) => fileManagerPath(path)) : [...paths];
  return runOsDrag(() => call(commands.windowDragFiles(local)));
}

/**
 * Hands remote `items` to an OS file-promise drag on macOS; resolves once the drag
 * gesture ends while downloads continue in the background.
 */
export function dragOutRemote(source: RemoteDragSource, items: readonly RemoteDragItem[]): Promise<boolean> {
  return runOsDrag(() => call(commands.windowDragRemoteFiles(source, [...items])));
}

/**
 * Whether a drag out of this window is running. An OS file drop meanwhile is the
 * dragged files coming back, which the window ignores instead of importing or
 * opening its own files.
 */
export function isDraggingOut(): boolean {
  return running !== null;
}
