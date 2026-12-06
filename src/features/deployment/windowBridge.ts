import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { call, commands, isTauri, type SyncDirection } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { txTemplate } from "@/platform/i18n";
import { editorService, notifications, type OpenOptions } from "@/workbench/contributions";
import { windowBackgroundHex } from "@/workbench/theme";

const OPEN_SOURCE = "openidea://deployment/open-source";
const IN_SYNC = "openidea://deployment/in-sync";

export function showDeploymentComparison(server: string, paths: string[], direction?: SyncDirection, tracked = false) {
  return call(commands.windowOpenDeployment(server, paths, direction ?? null, tracked, windowBackgroundHex()));
}

/** A Remote Host sync found nothing to do. */
export function notifyInSync(server: string, direction: SyncDirection) {
  const titles = {
    both: txTemplate(`${server} is already in sync with the local files`),
    download: txTemplate(`Local files already match ${server}`),
    upload: txTemplate(`${server} already matches the local files`),
  };
  notifications().notify({ level: "info", title: titles[direction], group: "tools", key: "deployment.inSync" });
}

/** The comparison window found nothing to do: the project window says so. */
export function reportInSync(parent: string, server: string, direction: SyncDirection) {
  return emitTo(parent, IN_SYNC, { server, direction });
}

export function openDeploymentSource(parent: string, path: string, options?: OpenOptions) {
  return emitTo(parent, OPEN_SOURCE, { path, options });
}

/** Jump to Source from the comparison opens the local file in its project's editor. */
export function installDeploymentEditorHost(): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | undefined;
  let unlistenInSync: (() => void) | undefined;
  void getCurrentWebviewWindow()
    .listen<{ server: string; direction: SyncDirection }>(IN_SYNC, ({ payload }) =>
      notifyInSync(payload.server, payload.direction),
    )
    .then((off) => {
      if (disposed) off();
      else unlistenInSync = off;
    });
  void getCurrentWebviewWindow()
    .listen<{ path: string; options?: OpenOptions }>(OPEN_SOURCE, ({ payload }) => {
      const root = useProject.getState().project?.root;
      if (root && payload.path.startsWith(`${root}/`)) {
        void editorService()
          .openFile(payload.path, payload.options)
          .then(() => getCurrentWebviewWindow().setFocus());
      }
    })
    .then((off) => {
      if (disposed) off();
      else unlisten = off;
    });
  return () => {
    disposed = true;
    unlisten?.();
    unlistenInSync?.();
  };
}
