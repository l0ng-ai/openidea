/**
 * Deployment over SFTP: upload / download / sync project files with the
 * servers of Settings › Build, Execution, Deployment › Deployment, and the
 * Remote Host tool window. Transfers, automatic upload and remote deletes run
 * in Rust (`ide-remote`).
 */
import { useContextKeys } from "@/platform/context";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isRemoteWindow, useRemote } from "@/platform/remote";
import { isWebMode } from "@/platform/webBridge";
import { workflowSettings } from "@/platform/workflowSettings";
import { lazyWhen, lazyComponent, type MenuItem } from "@/ui";
import {
  provideRemoteHostService,
  registerMenuGroup,
  registerOverlay,
  registerToolWindow,
  type RevisionFile,
} from "@/workbench/contributions";
import { executeAction } from "@/platform/actions";
import { autoUploadOn, registerDeploymentActions, showConflicts } from "./actions";
import { transferMenuEntries, uploadMenuEntries } from "./model";
import { REMOTE_HOST_WINDOW, refreshIrohHosts, useDeployment } from "./store";
import { installDeploymentEditorHost } from "./windowBridge";

const DeploymentDialogs = lazyWhen(
  () => useDeployment((s) => !!(s.sync || s.secret)),
  () => import("./Dialogs").then((m) => m.DeploymentDialogs),
);

/** Deployed URL of the path the last menu was prepared for. */
let webUrlFor: { path: string; url: string | null } | null = null;

function deployable(paths: string[]): boolean {
  const root = useProject.getState().project?.root;
  if (!root || !workflowSettings().deployment.servers.length || !paths.length) return false;
  return paths.every((p) => p === root || p.startsWith(`${root}/`));
}

/** Git Log changed files: uploads them as they were in the commit. */
function revisionMenu(paths: string[], revisions: readonly RevisionFile[]): MenuItem[] {
  if (!deployable(paths)) return [];
  const arg = { paths, revisions };
  return [
    {
      id: "deployment",
      label: "Deployment",
      icon: "web",
      submenu: [
        ...uploadMenuEntries(workflowSettings().deployment).map(({ action, label }): MenuItem => ({
          kind: "action",
          action,
          arg,
          ...(label ? { label } : {}),
        })),
        { kind: "separator" },
        { kind: "action", action: "deployment.browseRemoteHost" },
        { kind: "action", action: "deployment.configure", label: "Configuration…" },
      ],
    },
  ];
}

function deploymentMenu(paths: string[], dirs?: boolean[]): MenuItem[] {
  if (!deployable(paths)) return [];
  const root = useProject.getState().project?.root;
  const arg = { paths };
  const single = paths.length === 1 ? paths[0]! : null;
  const singleFile = single !== null && single !== root && dirs?.[0] !== true;
  const webUrl = single && webUrlFor?.path === single ? webUrlFor.url : null;
  return [
    {
      id: "deployment",
      label: "Deployment",
      icon: "web",
      submenu: [
        ...transferMenuEntries(workflowSettings().deployment, singleFile).map(({ action, label }): MenuItem => ({
          kind: "action",
          action,
          arg,
          ...(label ? { label } : {}),
        })),
        { kind: "action", action: "deployment.deleteFromServer", arg },
        { kind: "separator" },
        ...(webUrl ? [{ kind: "action", action: "deployment.openInBrowser", arg } as MenuItem] : []),
        { kind: "action", action: "deployment.browseRemoteHost" },
        {
          id: "deployment.toggleAutoUpload",
          label: "Automatic Upload",
          checked: autoUploadOn(),
          run: () => void executeAction("deployment.toggleAutoUpload"),
        },
        { kind: "action", action: "deployment.configure", label: "Configuration…" },
      ],
    },
  ];
}

/** Keeps the Remote Host trees for the next session (`remoteCache.ts`), from the first one shown. */
function saveRemoteHostTrees(): () => void {
  let stop = useDeployment.subscribe((s) => {
    if (!Object.keys(s.trees).length) return;
    stop();
    let stopped = false;
    stop = () => (stopped = true);
    void import("./remoteCache").then((m) => {
      if (!stopped) stop = m.startRemoteHostCache();
    });
  });
  return () => stop();
}

export function activate(): () => void {
  // Actions run from Find Action target what had focus before: the project view or the editor.
  const unsubFocus = useContextKeys.subscribe((ctx, prev) => {
    if (ctx.projectViewFocus && !prev.projectViewFocus) useDeployment.setState({ part: "project" });
    else if ((ctx.editorFocus && !prev.editorFocus) || (ctx.editorTextFocus && !prev.editorTextFocus))
      useDeployment.setState({ part: "editor" });
  });
  // A reopened project starts with a fresh backend: forget the old one's remote trees.
  const unsubProject = useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root) useDeployment.setState({ trees: {}, remoteServer: null, sync: null });
  });
  const syncIrohHosts = () => void refreshIrohHosts(!isRemoteWindow() && !isWebMode());
  const unsubRemote = useRemote.subscribe((s, prev) => {
    if ((s.session !== null) !== (prev.session !== null)) syncIrohHosts();
  });
  const unsubIrohHosts = onIdeEvent("irohHostsChanged", syncIrohHosts);
  syncIrohHosts();
  provideRemoteHostService({
    readRemoteFile: (serverId, remotePath, maxBytes) =>
      import("./remoteHost").then((m) => m.readRemoteFile(serverId, remotePath, maxBytes)),
  });
  const disposers = [
    () => provideRemoteHostService(undefined),
    unsubFocus,
    unsubProject,
    unsubRemote,
    unsubIrohHosts,
    onIdeEvent("deploymentConflicts", (event) => showConflicts(event.conflicts)),
    registerDeploymentActions(),
    saveRemoteHostTrees(),
    installDeploymentEditorHost(),
    registerToolWindow({
      id: REMOTE_HOST_WINDOW,
      title: "Remote Host",
      icon: "web",
      anchor: "right",
      order: 30,
      requiresProject: false,
      stripe: "onUse",
      component: lazyComponent(() => import("./RemoteHostView").then((m) => m.RemoteHostView)),
    }),
    registerOverlay({ id: "deployment.dialogs", component: DeploymentDialogs }),
    registerMenuGroup({
      id: "deployment",
      menus: ["projectView", "editor", "editorTab", "changes", "gitLogChanges"],
      order: 60,
      items: (_menu, { paths, dirs, revisions }) =>
        revisions ? revisionMenu(paths, revisions) : deploymentMenu(paths, dirs),
      prepare: async (_menu, { paths }) => {
        const single = paths.length === 1 ? paths[0]! : null;
        if (!single || !workflowSettings().deployment.servers.length) return;
        const info = await call(commands.deployInfo(single, null)).catch(() => null);
        webUrlFor = { path: single, url: info?.webUrl ?? null };
      },
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
