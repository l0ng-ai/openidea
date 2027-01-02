import { showBackgroundTasks } from "./StatusBar";
import { executeAction, getAction, registerActions } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled, isTauri, type RemoteTarget } from "@/platform/ipc";
import { projectLocation, useRemote } from "@/platform/remote";
import { choosePath } from "@/platform/choosePath";
import { canPhoneDownload } from "@/platform/phoneDownload";
import { isVirtualUri } from "@/platform/virtualDocs";
import { confirmProjectTrust } from "@/platform/projectTrust";
import { closeProject, confirmLeaveProject, dirname, openProject, useProject } from "@/platform/project";
import { runSearchFieldCommand, showContextMenu } from "@/ui";
import { showCustomizeToolbar } from "./customizeToolbar";
import { showQuickSwitch } from "./quickSwitch";
import { notify } from "./notificationStore";
import { NOTIFICATIONS_TOOL_WINDOW } from "./Notifications";
import { activateToolWindow } from "./toolwindows/store";
import { toggleTheme } from "./theme";
import { INDEX_TASK_ID, cancelTask, canCancel, useTasks } from "./tasks";
import { maybeEditorService, showStatusInfo } from "./contributions";
import { downloadFileToPhone } from "./phoneDownload";
import { toggleStatusWidget } from "./statusBarWidgets";
import { openRemoteProject } from "./projectWindow";

export async function openProjectDialog() {
  if (!isTauri()) {
    notify({
      level: "warning",
      title: "Opening folders requires the desktop app",
      body: "Run `pnpm tauri dev` to use the file system.",
    });
    return;
  }
  const target = useRemote.getState().session?.target;
  // A dev container's window stays with the folder its container was built for.
  if (target && target.kind !== "devContainer" && target.kind !== "sshDevContainer")
    return openRemoteFolderDialog(target);
  const { open } = await import("@/platform/dialog");
  const defaultPath = useProject.getState().settings?.general?.defaultProjectDirectory?.trim() || undefined;
  const openPath = getAction("file.openProjectPath");
  const multiple = !!openPath && !import.meta.env.VITE_OPENIDEA_PHONE;
  const picked = await open({ directory: true, multiple, title: "Open Folder", defaultPath });
  const path = Array.isArray(picked) ? picked[0] : picked;
  if (!path) return;
  if (openPath) {
    // A single folder still follows "Open project in".
    await executeAction(openPath.id, Array.isArray(picked) && picked.length > 1 ? picked : path);
    return;
  }
  try {
    await confirmProjectTrust(path, "local");
    if (!(await confirmLeaveProject())) return;
    await openProject(path);
  } catch (e) {
    if (isCancelled(e)) return;
    notify({ level: "error", title: "Could not open project", body: e instanceof Error ? e.message : String(e) });
  }
}

/** Open… in a Remote Development window browses its host, starting beside the current project. */
async function openRemoteFolderDialog(target: RemoteTarget) {
  const root = useProject.getState().project?.root;
  const path = await choosePath({
    directory: true,
    title: tx("Open Folder"),
    defaultPath: root && dirname(root),
  });
  if (!path) return;
  try {
    await openRemoteProject(target, path);
  } catch (e) {
    if (isCancelled(e)) return;
    notify({ level: "error", title: "Could not open project", body: e instanceof Error ? e.message : String(e) });
  }
}

/** Stop Background Processes (⇧⌘F2): the one running cancellable task, else a choice of them. */
export function stopBackgroundProcesses() {
  const running = useTasks.getState().tasks.filter(canCancel);
  if (!running.length) return showStatusInfo(tx("No background processes to stop"));
  if (running.length === 1) return cancelTask(running[0]!.id);
  showContextMenu({ x: window.innerWidth / 2 - 160, y: 96 }, [
    ...running.map((t) => ({ id: String(t.id), label: t.title, icon: "stop", run: () => cancelTask(t.id) })),
    { kind: "separator" as const },
    { id: "all", label: "Stop All", run: () => running.forEach((t) => cancelTask(t.id)) },
  ]);
}

/** Generic actions owned by the shell. */
export function registerShellActions(): () => void {
  return registerActions([
    {
      id: "file.openProject",
      title: "Open…",
      category: "File",
      icon: "open",
      keywords: ["folder", "project"],
      run: openProjectDialog,
    },
    {
      id: "file.downloadToPhone",
      title: "Download",
      category: "File",
      icon: "download",
      when: "projectOpen",
      enabled: ({ arg }) => {
        if (!canPhoneDownload()) return false;
        const path = typeof arg === "string" ? arg : maybeEditorService()?.activeInput?.()?.path;
        return !!path && !isVirtualUri(path);
      },
      description: "Download the file to Downloads on this phone",
      keywords: ["save to phone", "downloads", "export"],
      run: async ({ arg }) => {
        const path = typeof arg === "string" ? arg : maybeEditorService()?.activeInput?.()?.path;
        if (path && !isVirtualUri(path)) await downloadFileToPhone(path);
      },
    },
    {
      id: "file.closeProject",
      title: "Close Project",
      category: "File",
      when: "projectOpen",
      run: async ({ arg }) => {
        if (import.meta.env.VITE_OPENIDEA_PHONE) {
          await executeAction("phone.closeProject");
          return;
        }
        // A paired phone confirms one location. The window may have switched since then.
        const current = () => projectLocation(useProject.getState().project?.root);
        const target = current();
        if (!target || (typeof arg === "string" && arg !== target)) return;
        if (!(await confirmLeaveProject(false, arg === target))) return;
        if (current() !== target) {
          maybeEditorService()?.cancelClose?.();
          return;
        }
        // IDEA shows Welcome only when no other project is open (as `returnsToWelcome` does for the
        // close button); otherwise the now empty window closes.
        const closes = isTauri() && ((await commands.windowCloseContext().catch(() => null))?.windows ?? 1) > 1;
        try {
          if (closes) await commands.windowGroupKeepUntilClose();
          await closeProject();
        } catch (e) {
          if (closes) await commands.windowGroupCancelClose();
          maybeEditorService()?.cancelClose?.();
          throw e;
        }
        if (closes) {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          await getCurrentWindow().close();
        }
      },
    },
    ...([false, true] as const).map((paused) => ({
      id: paused ? "workbench.pauseIndexing" : "workbench.resumeIndexing",
      title: paused ? "Pause Indexing" : "Resume Indexing",
      category: "Window",
      enabled: () =>
        useTasks.getState().tasks.some((t) => t.id === INDEX_TASK_ID && !t.done && t.scan?.paused === !paused),
      run: async () => {
        const scan = useTasks.getState().tasks.find((t) => t.id === INDEX_TASK_ID)?.scan;
        if (scan) await call(commands.indexSetPaused(scan.id, paused));
      },
    })),
    {
      id: "workbench.stopBackgroundProcesses",
      title: "Stop Background Processes…",
      category: "Window",
      keywords: ["cancel task", "background tasks", "progress"],
      run: stopBackgroundProcesses,
    },
    {
      id: "view.toggleTheme",
      title: "Toggle Light/Dark Theme",
      category: "View",
      icon: "sun",
      keywords: ["appearance", "theme"],
      run: toggleTheme,
    },
    {
      id: "view.quickSwitchScheme",
      title: "Quick Switch Scheme…",
      category: "View",
      keywords: ["theme", "color scheme", "keymap", "view mode"],
      run: showQuickSwitch,
    },
    {
      id: "toolbar.customize",
      title: "Customize Main Toolbar…",
      category: "View",
      keywords: ["toolbar", "widgets", "title bar"],
      run: showCustomizeToolbar,
    },
    {
      // View › Appearance › Status Bar Widgets: the argument is the widget id.
      id: "view.toggleStatusBarWidget",
      title: "Status Bar Widget",
      category: "View",
      hidden: true,
      run: ({ arg }) => (typeof arg === "string" ? toggleStatusWidget(arg) : undefined),
    },
    {
      id: "view.backgroundTasks",
      title: "Background Tasks",
      category: "View",
      keywords: ["progress", "running", "processes"],
      run: showBackgroundTasks,
    },
    {
      id: "view.notifications",
      title: "Notifications",
      category: "View",
      icon: "bell",
      run: () => activateToolWindow(NOTIFICATIONS_TOOL_WINDOW),
    },
    // Keys of search fields (find bar, Find in Files) that are editor shortcuts elsewhere.
    {
      id: "find.field.newLine",
      title: "New Line in Search Field",
      category: "Find",
      hidden: true,
      when: "searchFieldNewLine",
      run: () => void runSearchFieldCommand("newLine"),
    },
    {
      id: "find.field.recentSearches",
      title: "Recent Searches",
      category: "Find",
      hidden: true,
      when: "searchFieldHistory",
      run: () => void runSearchFieldCommand("history"),
    },
  ]);
}
