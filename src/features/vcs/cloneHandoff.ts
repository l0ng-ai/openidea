/** Opens what Get from VCS cloned, in its own window or in the background, here in the project window. */
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { commands, isCancelled, isTauri, onIdeEvent } from "@/platform/ipc";
import { openProject, useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { notifications } from "@/workbench/contributions";
import { openRemoteProject } from "@/workbench/projectWindow";
import { baseName } from "./model";
import { parentOf, writeParent } from "./cloneParent";

/** Sent by the Get from VCS window to its project window with the cloned folder. */
export const CLONED = "openidea://clone/cloned";

/**
 * Opens a cloned folder as File › Open does, following "Open project in". `remote`: the host it
 * was cloned on, from a remote window.
 */
export async function openCloned(dir: string, remote = useRemote.getState().session?.target) {
  const failed = (e: unknown) => {
    if (isCancelled(e)) return;
    notifications().notify({
      group: "vcs",
      level: "error",
      title: "Cloned, but the project could not be opened",
      body: e instanceof Error ? e.message : String(e),
    });
  };
  try {
    // A folder in a WSL distro's share is that distro's project: the remote host knows it by its Linux path.
    const wsl = remote ? await commands.wslResolve(dir).catch(() => null) : null;
    // The phone has one window: the clone opens in it.
    if (import.meta.env.VITE_OPENIDEA_PHONE) await openProject(dir);
    else if (wsl) await openRemoteProject(wsl.target, wsl.path);
    else if (remote) await openRemoteProject(remote, dir);
    else await executeAction("file.openProjectPath", { path: dir, onFailed: failed });
  } catch (e) {
    failed(e);
  }
}

/** Notifies once a clone/checkout that was moved to background finishes. */
export function installCloneFinishedEvents(): () => void {
  return onIdeEvent("cloneFinished", ({ dest, vcs, error, cancelled }) => {
    if (cancelled) return;
    const name = baseName(dest) || dest;
    if (error) {
      notifications().notify({
        group: "vcs",
        level: "error",
        title: vcs === "subversion" ? tx("Checkout failed") : tx("Clone failed"),
        body: error,
      });
      return;
    }
    writeParent(parentOf(dest));
    // Where it was cloned, however the window has changed by the time Open is picked.
    const remote = useRemote.getState().session?.target;
    notifications().notify({
      group: "vcs",
      level: "info",
      title: vcs === "subversion" ? tx`Checked out ${name}` : tx`Cloned ${name}`,
      body: dest,
      actions: [
        {
          label: tx("Open"),
          run: () => {
            const { project, lightEdit } = useProject.getState();
            // On a phone, as a recent project opens there.
            if (import.meta.env.VITE_OPENIDEA_PHONE && (project || lightEdit))
              void executeAction("file.openRecentProject", { path: dest, window: "new" });
            else void openCloned(dest, remote);
          },
        },
      ],
    });
  });
}

/** Opens what the Get from VCS window cloned, here in its project window. */
export function installCloneHandoff(): () => void {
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
    .listen<{ dir: string }>(CLONED, ({ payload }) => {
      void self.setFocus().catch(() => {});
      void openCloned(payload.dir);
    })
    .then((u) => (disposed ? u() : (off = u)));
  return () => {
    disposed = true;
    off?.();
  };
}
