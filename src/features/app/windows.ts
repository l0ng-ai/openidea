/**
 * Multi-window: one project per window. New windows are created by the
 * backend (`window_open_project` / `window_new`) and told what to open via a
 * pending launch, taken here on startup and on `openidea://launch`.
 *
 * Loose files opened without a project (dropped on the Welcome screen, File ›
 * Open File…, a file path on the command line) open in LightEdit: a window with
 * editor tabs only. One LightEdit window collects them all.
 */
import { executeAction, type Action } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { t, tx } from "@/platform/i18n";
import { call, commands, isCancelled, isTauri, onIdeEvent } from "@/platform/ipc";
import type { OpenOutcome } from "@/bindings";
import { ipcPath } from "@/platform/paths";
import { isWebMode } from "@/platform/webBridge";
import {
  basename,
  confirmLeaveProject,
  dirname,
  markStartupLaunchedProject,
  openLightEdit,
  openLightEditUntitled,
  openProject,
  provideStartupLaunch,
  useProject,
} from "@/platform/project";
import { confirmProjectTrust } from "@/platform/projectTrust";
import { ask, confirm } from "@/workbench/messages";
import { connectRemote, isRemoteWindow, parseRemoteLocation } from "@/platform/remote";
import { holdSplash } from "@/platform/splash";
import { featuresReady } from "@/platform/startupReadiness";
import { releaseStartupSplash, startupLaunchHandlingInstalled } from "@/platform/startupSplash";
import { editorService, maybeEditorService, notifications, useEditorDocuments } from "@/workbench/contributions";
import { chooseProjectWindow, openRemoteProject, type ProjectWindowOverride } from "@/workbench/projectWindow";
import { openTabColorPicker } from "@/workbench/TabColorPicker";
import { cycleWindowTab, useWindowGroup } from "@/platform/windowGroups";
import { editorSwitching, onEditorEvent } from "@/editor/api";
import { hasUnsavedChanges } from "./closeGuard";
import { showWorkspaceDialog } from "./WorkspaceDialog";
import { sharedWindowActions } from "./sharedWindowActions";
import type { NewTaskSpec } from "@/features/agents/store";

export const LAUNCH_EVENT = "openidea://launch";

function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function desktopOnly(): boolean {
  if (isTauri()) return false;
  notifications().notify({
    level: "warning",
    title: t("app.window.desktopOnly"),
  });
  return true;
}

function openFailed(path: string, e: unknown) {
  if (isCancelled(e)) return;
  notifications().notify({
    level: "error",
    title: t("app.window.openFailed", { name: basename(path) }),
    body: errorText(e),
    key: `app.open:${path}`,
  });
}

/** Opens project `path` in this window; true once it is this window's project. */
async function openHere(path: string, failed = openFailed): Promise<boolean> {
  if (!isRemoteWindow() && useProject.getState().project?.root === path) return true;
  // A folder of a WSL distro runs there, not as a network folder; the window then drops untitled buffers.
  const wsl = await commands.wslResolve(path).catch(() => null);
  try {
    // Asked before leaving, so Don't Open keeps the current project and its processes running.
    if (!wsl) await confirmProjectTrust(path, "local");
  } catch (e) {
    failed(path, e);
    return false;
  }
  if (!(await confirmLeaveProject(!wsl))) return false;
  try {
    if (wsl) await connectRemote(wsl.target, wsl.path);
    else await openProject(path);
    return true;
  } catch (e) {
    maybeEditorService()?.cancelClose?.();
    failed(path, e);
    return false;
  }
}

/** Caret positions of files opened from the command line (`--line` / `--column`), 0-based. */
type Positions = ReadonlyArray<{ path: string; line: number; column: number }>;

/** Opens `files` as editor tabs of this window, focusing the last. */
async function openInEditor(files: readonly string[], positions: Positions = []): Promise<void> {
  for (const [i, path] of files.entries()) {
    const at = positions.find((p) => p.path === path);
    // oxlint-disable-next-line no-await-in-loop -- tabs open in argument order so the last file is focused
    await editorService()
      .openFile(path, {
        focus: i === files.length - 1,
        ...(at ? { selection: { line: at.line, col: at.column } } : {}),
      })
      .catch((e) => openFailed(path, e));
  }
}

/** Opens `files` in this window: in its project's editor or, without one, in LightEdit. */
async function openFilesHere(files: readonly string[], positions: Positions = []): Promise<void> {
  const s = useProject.getState();
  if (!s.project && !s.lightEdit) {
    try {
      await openLightEdit(files[0]!);
    } catch (e) {
      return openFailed(files[0]!, e);
    }
  }
  await openInEditor(files, positions);
}

/**
 * Opens loose `files`: in this window's local project; else a file inside a project open in
 * another window opens there and the rest in LightEdit (this window's session, the LightEdit
 * window, or this window turns into one; a remote project window gets a new one).
 */
export async function openFiles(files: readonly string[]): Promise<void> {
  if (!files.length) return;
  const s = useProject.getState();
  if (s.project && !isRemoteWindow()) return openInEditor(files);
  if (desktopOnly()) return;
  try {
    const here = await call(commands.windowOpenFiles([...files]));
    if (here.length) await openFilesHere(here);
  } catch (e) {
    openFailed(files[0]!, e);
  }
}

const pathIsDir = (path: string) => call(commands.fsReadDir(path)).then(() => true);

/** A file that names the project around it: dropping it opens that folder, as a double-click would. */
const projectMarker = /\.uproject$/i;

/** Opens dropped paths: files as loose files ({@link openFiles}), the first folder as a project. */
export async function openPaths(
  paths: readonly string[],
  isDir: (path: string) => Promise<boolean> = pathIsDir,
): Promise<void> {
  const kinds = await Promise.all(paths.map((p) => isDir(p).catch(() => false)));
  // An Unreal project is dragged in as its `.uproject`, which names the folder to open.
  const marker = paths.find((p, i) => !kinds[i] && projectMarker.test(p));
  const files = paths.filter((p, i) => !kinds[i] && p !== marker);
  const dir = paths.find((_, i) => kinds[i]) ?? (marker ? dirname(marker) : undefined);
  await openFiles(files);
  if (dir) await openProjectWithPolicy(dir);
}

/**
 * `window_open_project`, with the task-bound launch field (`agents.openTaskInWorktreeWindow`).
 * When that may create a window, the trust question is asked here first (IntelliJ IDEA asks
 * before the project frame opens): the new window would otherwise show its Welcome screen
 * under the question. A WSL folder opens as a remote project, whose window asks about the
 * distribution's folder itself.
 */
async function openProjectCommand(
  path: string,
  newWindow: boolean,
  files: readonly string[],
  inTab: boolean,
  task: string | null,
  newTask: NewTaskSpec | null = null,
): Promise<OpenOutcome> {
  return call(
    commands.windowOpenProject(path, newWindow, [...files], inTab, task, newTask ? JSON.stringify(newTask) : null),
  );
}

async function openProjectWindow(
  path: string,
  newWindow: boolean,
  files: readonly string[] = [],
  inTab = false,
  task: string | null = null,
  newTask: NewTaskSpec | null = null,
) {
  if (newWindow && !(await commands.wslResolve(path).catch(() => null))) await confirmProjectTrust(path, "local");
  return openProjectCommand(path, newWindow, files, inTab, task, newTask);
}

/** The phone has one window: a project opens in it, as a recent project does there. */
async function openOnPhone(path: string, files: readonly string[]): Promise<void> {
  if (useProject.getState().project?.root === path) return openInEditor(files);
  const { openPhoneProject, switchPhoneProject } = await import("@/phone/project");
  const switching = switchPhoneProject(path);
  if (switching) {
    if (await switching) await openInEditor(files);
    return;
  }
  if (!(await confirmLeaveProject(false))) return;
  try {
    const next = await openPhoneProject(path);
    useProject.setState({ project: next, settings: next.settings, lightEdit: false });
  } catch (e) {
    maybeEditorService()?.cancelClose?.();
    openFailed(path, e);
    return;
  }
  await openInEditor(files);
}

/**
 * Opens `path`, focusing the window that already has it. `newWindow`: always a
 * new window; otherwise this window unless it already has a project or LightEdit
 * session. `files` then open in the project's editor. `task`: the agent task whose
 * conversation the new window should show (agents.openTaskInWorktreeWindow).
 */
export async function openProjectInWindow(
  path: string,
  newWindow: boolean,
  files: readonly string[] = [],
  task: string | null = null,
  newTask: NewTaskSpec | null = null,
  failed = openFailed,
) {
  if (import.meta.env.VITE_OPENIDEA_PHONE) return openOnPhone(path, files);
  if (desktopOnly()) return;
  const s = useProject.getState();
  const inNew = newWindow || s.project !== null || s.lightEdit;
  if (inNew && isWebMode()) {
    const url = new URL(window.location.href);
    url.searchParams.set("project", path);
    url.searchParams.set("newWindow", "1");
    const opened = window.open(url.toString(), "_blank", "noopener");
    if (opened) return;
  }
  try {
    const outcome = await openProjectWindow(path, inNew, files, false, task, newTask);
    if (outcome.kind === "current" && (await openHere(path, failed))) await openInEditor(files);
  } catch (e) {
    failed(path, e);
  }
}

/**
 * Opens `path` following "Open project in" when this window already has a
 * project or LightEdit session, then `files` in its editor. `override` (a
 * modifier key on a recent project) picks the window instead.
 */
export async function openProjectWithPolicy(
  path: string,
  files: readonly string[] = [],
  override?: ProjectWindowOverride | null,
  newTask: NewTaskSpec | null = null,
  failed = openFailed,
): Promise<boolean> {
  if (import.meta.env.VITE_OPENIDEA_PHONE) {
    await openOnPhone(path, files);
    return true;
  }
  if (desktopOnly()) return false;
  const { project: current, lightEdit } = useProject.getState();
  if (!current && !lightEdit) {
    await openProjectInWindow(path, override === "new", files, null, newTask ?? undefined, failed);
    return true;
  }
  if (!isRemoteWindow() && current?.root === path) {
    await openInEditor(files);
    return true;
  }
  if (!isRemoteWindow() && current?.workspace?.projects.includes(path)) {
    await executeAction("project.reveal", path);
    await openInEditor(files);
    return true;
  }
  const mode = override ?? (await chooseProjectWindow(basename(path)));
  if (!mode) return false;
  if (mode === "new") {
    await openProjectInWindow(path, true, files, null, newTask ?? undefined, failed);
    return true;
  }
  if (mode === "attach") {
    await attachProject(path, files, failed);
    return true;
  }
  if (mode === "tab") {
    await openProjectTab(path, files, newTask, failed);
    return true;
  }
  try {
    // A window that already has the project is focused instead.
    const outcome = await openProjectCommand(path, false, files, false, null, newTask ?? undefined);
    if (outcome.kind === "current" && (await openHere(path, failed))) await openInEditor(files);
  } catch {
    if (await openHere(path, failed)) await openInEditor(files);
  }
  return true;
}

/** What the recent lists pass to `file.openRecentProject`: the path, plus the window a modifier key picked. */
function recentProjectArg(arg: unknown): { path: string; window: ProjectWindowOverride | null } | null {
  if (typeof arg === "string") return { path: arg, window: null };
  if (!arg || typeof arg !== "object" || !("path" in arg) || typeof arg.path !== "string") return null;
  const { window } = arg as { window?: unknown };
  return {
    path: arg.path,
    window: window === "new" || window === "same" ? window : null,
  };
}

async function attachProject(path: string, files: readonly string[] = [], failed = openFailed): Promise<void> {
  try {
    await confirmProjectTrust(path, "local");
    if (!(await call(commands.projectTrustStatus(path))).trusted) {
      notifications().notify({
        level: "warning",
        title: tx("Project not attached"),
        body: tx`Cannot attach ${path} because it is restricted. Open it separately and choose Trust Project, then attach it again.`,
      });
      return;
    }
    await call(commands.workspaceAttach(path));
    const project = await commands.projectCurrent();
    if (project) useProject.setState({ project, settings: project.settings });
    await executeAction("project.reveal", path);
    await openInEditor(files);
  } catch (e) {
    failed(path, e);
  }
}

/**
 * Folders dropped from the OS on the Project view's blank area: asks once, then
 * attaches each like File › Attach Project…. Ignored unless every path is a folder.
 * The primary project and folders already attached are skipped with a notice.
 */
async function attachDroppedFolders(paths: readonly string[]): Promise<void> {
  if (!paths.length) return;
  const kinds = await Promise.all(paths.map((p) => call(commands.fsEntryKind(p)).catch(() => null)));
  if (kinds.some((k) => k !== "dir")) return;
  const project = useProject.getState().project;
  if (!project) return;
  const members = project.workspace?.projects ?? [];
  const attach: string[] = [];
  for (const path of paths.map(ipcPath)) {
    if (path === project.root) skipped(path, "app.window.attachSkippedPrimary");
    else if (members.includes(path)) skipped(path, "app.window.attachSkippedMember");
    else if (!attach.includes(path)) attach.push(path);
  }
  if (!attach.length) return;
  const ok = await confirm({
    title: t("app.window.attachDropTitle"),
    message:
      attach.length === 1
        ? t("app.window.attachDropBody", { name: basename(attach[0]!) })
        : t("app.window.attachDropBodyMany", {
            count: attach.length,
            names: attach.map(basename).join("\n"),
          }),
    ok: t("app.window.askAttach"),
  });
  if (!ok) return;
  for (const path of attach)
    // oxlint-disable-next-line no-await-in-loop -- one at a time: each may ask about trust and rewrites the workspace file
    await attachProject(path);
}

function skipped(path: string, key: string) {
  notifications().notify({
    level: "info",
    title: t("app.window.attachSkippedTitle"),
    body: t(key, { name: basename(path) }),
    key: `app.attach:${path}`,
  });
}

/** Opens `path` as a new project tab of this window: a window of its own, joined into this window's group. */
async function openProjectTab(
  path: string,
  files: readonly string[],
  newTask: NewTaskSpec | null = null,
  failed = openFailed,
): Promise<void> {
  try {
    await openProjectWindow(path, true, files, true, null, newTask);
  } catch (e) {
    failed(path, e);
  }
}

/**
 * LightEdit: opens the folder of `file` (default: the current one) as a project ("Open project in"
 * applies) and the file there.
 */
export async function openLightEditFileAsProject(file?: unknown): Promise<void> {
  if (!useProject.getState().lightEdit) return;
  const path = typeof file === "string" ? file : maybeEditorService()?.activePath();
  if (path) await openProjectWithPolicy(dirname(path), [path]);
}

/** System Settings › Project › "Default directory" for folder pickers. */
export function defaultProjectDirectory(): string | undefined {
  return useProject.getState().settings?.general?.defaultProjectDirectory?.trim() || undefined;
}

async function pickFolder(title: string): Promise<string | null> {
  const { open } = await import("@/platform/dialog");
  const picked = await open({
    directory: true,
    multiple: false,
    title,
    defaultPath: defaultProjectDirectory(),
  });
  const path = Array.isArray(picked) ? picked[0] : picked;
  return path ?? null;
}

async function pickFiles(title: string): Promise<string[]> {
  const { open } = await import("@/platform/dialog");
  const picked = await open({
    directory: false,
    multiple: true,
    title,
    defaultPath: defaultProjectDirectory(),
  });
  return picked === null ? [] : Array.isArray(picked) ? picked : [picked];
}

/** Takes this window's pending launch (if any) and opens its project, files or diff pair. */
let launchQueue: Promise<void> = Promise.resolve();
export function consumeLaunch(): Promise<void> {
  const request = launchQueue.then(consumePendingLaunch);
  launchQueue = request.catch(() => {});
  return request;
}

async function consumePendingLaunch(): Promise<void> {
  if (!isTauri()) return;
  // Editor kinds and tool windows register with the deferred features; open the launch once they are in.
  await featuresReady();
  const launch = await commands.windowTakeLaunch().catch(() => null);
  if (!launch) return;
  try {
    // Session restoration may already be opening this window's project.
    if (useProject.getState().opening) {
      await new Promise<void>((resolve) => {
        const off = useProject.subscribe((state) => {
          if (!state.opening) {
            off();
            resolve();
          }
        });
      });
    }
    const files = launch.files ?? [];
    const positions = launch.positions ?? [];
    if (launch.project && !(await openHere(launch.project))) return;
    if (launch.diff && launch.diffBeforeFiles) {
      const diff = launch.diff;
      await openCliDiff(diff).catch((e) => openFailed(diff.right, e));
    }
    if (launch.project) {
      // The launch opened this window's project: an explicit launch wins over the last
      // session's windows (startupLaunchedProject, read by the window-group restore).
      markStartupLaunchedProject();
      await openInEditor(files, positions);
    } else if (files.length) await openFilesHere(files, positions);
    else if (launch.remote) {
      const { target, path } = launch.remote;
      await connectRemote(target, path).catch((e) => openFailed(path, e));
    }
    if (launch.diff && !launch.diffBeforeFiles) await openCliDiff(launch.diff);
    const launchedTask = (launch as { task?: string | null }).task;
    if (launchedTask) await showLaunchedTask(launchedTask);
    const newTaskSpec = (launch as { newTask?: string | null }).newTask;
    if (newTaskSpec) await startTaskFromSpec(newTaskSpec);
  } finally {
    await call(commands.windowCompleteLaunch());
  }
}

/**
 * A New Task draft carried by the launch (`agents.newTask` Where picker): the opened project
 * starts it as a task in this window. A failure (provider missing, not trusted) keeps the
 * composer pre-filled instead of losing the typed prompt.
 */
async function startTaskFromSpec(spec: string): Promise<void> {
  const { openHome, startCarriedTask } = await import("@/features/agents/store");
  let parsed: NewTaskSpec;
  try {
    parsed = JSON.parse(spec) as NewTaskSpec;
  } catch {
    return;
  }
  openHome(parsed.prompt.text);
  try {
    await startCarriedTask(parsed);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: t("app.window.taskStartFailed"),
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * A task-bound launch (`agents.openTaskInWorktreeWindow`): once the window's agents store has
 * the task, its conversation opens as the focused session tab. Until the backend shares the
 * owning project's tasks with a worktree window, the wait times out quietly.
 */
async function showLaunchedTask(task: string): Promise<void> {
  const { openTask, useAgents } = await import("@/features/agents/store");
  await new Promise<void>((resolve) => {
    let opened = false;
    const stop = useAgents.subscribe((state) => {
      if (opened || !state.loaded || state.error) return;
      if (!state.tasks.has(task)) return;
      opened = true;
      stop();
      clearTimeout(timer);
      openTask(task);
      resolve();
    });
    const timer = setTimeout(() => {
      stop();
      resolve();
    }, 30_000);
    const state = useAgents.getState();
    if (state.loaded && !state.error && state.tasks.has(task)) {
      opened = true;
      stop();
      clearTimeout(timer);
      openTask(task);
      resolve();
    }
  });
}

/**
 * `openidea diff a.txt b.txt [base.txt]`: the two files side by side in the diff viewer (both
 * editable); with a base, the three panes left | base | right. Two folders (or archives) open
 * Compare Directories, as `idea diff dir1 dir2` does.
 * Without a project or LightEdit session the right file opens one first, like a launched file does.
 */
async function openCliDiff(diff: { left: string; right: string; base?: string | null }): Promise<void> {
  const s = useProject.getState();
  const { isArchiveComparisonPath, showDirectoryComparison } = await import("@/features/vcs/directoryCompareKind");
  const folder = async (path: string) => {
    const archive = isArchiveComparisonPath(path);
    const kind = await call(commands.fsEntryKind(archive ? path.split("!")[0]! : path)).catch(() => null);
    return kind === (archive ? "file" : "dir");
  };
  if (!diff.base && (await folder(diff.left)) && (await folder(diff.right))) {
    if (!s.project && !s.lightEdit) await openLightEditUntitled().catch(() => {});
    showDirectoryComparison(diff.left, diff.right);
    return;
  }
  if (!s.project && !s.lightEdit) await openLightEdit(diff.right).catch(() => {});
  const [{ openVcsDiff }, { compareFilesData }] = await Promise.all([
    import("@/features/vcs/diffInput"),
    import("@/features/vcs/compareData"),
  ]);
  await openVcsDiff({ ...compareFilesData(diff.left, diff.right, diff.base ?? undefined), swappable: !diff.base });
}

/** Closes the project tabs on `side` of the `arg` tab (default: the current one), keeping that tab. */
function closeProjectTabs(side: "others" | "left" | "right"): Action["run"] {
  return async ({ arg }) => {
    const tabs = useWindowGroup.getState().tabs;
    const keep = typeof arg === "string" ? arg : tabs.find((tab) => tab.current)?.label;
    const index = tabs.findIndex((tab) => tab.label === keep);
    if (!keep || index < 0) return;
    const labels = tabs
      .filter((_, i) => (side === "left" ? i < index : side === "right" ? i > index : i !== index))
      .map((tab) => tab.label);
    if (labels.length) await call(commands.windowGroupCloseTabs(keep, labels));
  };
}

const removeProject: Action["run"] = async ({ arg }) => {
  const current = useProject.getState().project;
  const workspace = current?.workspace;
  if (typeof arg !== "string" || !workspace || !workspace.projects.includes(arg)) return;
  if (workspace.projects[0] === current.root) {
    if (arg === current.root) return;
    const result = await ask({
      title: t("app.window.detachTitle"),
      body: t("app.window.detachBody", { name: basename(arg) }),
      buttons: [
        { id: "cancel", label: t("common.cancel") },
        { id: "detach", label: t("app.window.detach"), primary: true },
      ],
    });
    if (result.button !== "detach") return;
  }
  const project = await call(
    commands.workspaceUpdate(
      workspace.name,
      workspace.projects.filter((p) => p !== arg),
    ),
  );
  useProject.setState({ project, settings: project.settings });
};

export function windowActions(): Action[] {
  return [
    {
      id: "project.attach",
      title: t("app.action.attachProject"),
      category: t("app.category.file"),
      icon: "folder-open",
      when: "projectLocal && !projectOpenAsk",
      run: async () => {
        if (desktopOnly()) return;
        const path = await pickFolder(t("app.action.attachProject"));
        if (path) await attachProject(path);
      },
    },
    {
      // Import Module from Existing Sources for a folder without a build file.
      id: "project.attachFolder",
      title: t("app.action.attachProject"),
      category: t("app.category.file"),
      hidden: true,
      when: "projectLocal",
      run: async ({ arg }) => {
        if (typeof arg === "string" && !desktopOnly()) await attachProject(arg);
      },
    },
    {
      // Folders dropped on the Project view's blank area (an array of paths).
      id: "project.attachDroppedFolders",
      title: t("app.action.attachProject"),
      category: t("app.category.file"),
      hidden: true,
      when: "projectLocal",
      run: async ({ arg }) => {
        if (Array.isArray(arg) && !desktopOnly()) await attachDroppedFolders(arg.filter((p) => typeof p === "string"));
      },
    },
    {
      id: "workspace.removeProject",
      title: "Remove from Workspace",
      category: t("app.category.file"),
      when: "workspaceOpen && !projectAttached",
      run: removeProject,
    },
    {
      id: "project.detach",
      title: "Detach Project",
      category: t("app.category.file"),
      when: "projectAttached",
      run: removeProject,
    },
    {
      id: "workspace.create",
      title: "New Workspace…",
      category: t("app.category.file"),
      icon: "folder",
      run: () => {
        if (!desktopOnly()) showWorkspaceDialog("create");
      },
    },
    {
      id: "workspace.open",
      title: "Open Workspace…",
      category: t("app.category.file"),
      icon: "folder-open",
      run: async () => {
        if (desktopOnly()) return;
        const path = await pickFolder("Open Workspace");
        if (path) await openProjectWithPolicy(path);
      },
    },
    {
      id: "workspace.manage",
      title: "Manage Workspace…",
      category: t("app.category.file"),
      when: "workspaceContainer",
      run: () => showWorkspaceDialog("manage"),
    },
    {
      id: "window.mergeAllWindows",
      title: "Merge All Project Windows",
      category: t("app.category.window"),
      when: "projectOpen",
      run: async () => {
        if (!desktopOnly()) await call(commands.windowGroupMerge());
      },
    },
    {
      id: "window.detachTab",
      title: "Move Tab to New Window",
      category: t("app.category.window"),
      when: "windowGrouped",
      whileProjectOpens: true,
      run: async ({ arg }) => {
        const label = typeof arg === "string" ? arg : useWindowGroup.getState().tabs.find((tab) => tab.current)?.label;
        if (label) await call(commands.windowGroupDetach(label));
      },
    },
    {
      id: "window.setTabColor",
      title: "Change Project Color…",
      category: t("app.category.window"),
      when: "windowGrouped",
      whileProjectOpens: true,
      run: ({ arg }) => {
        const tabs = useWindowGroup.getState().tabs;
        const label = typeof arg === "string" ? arg : tabs.find((tab) => tab.current)?.label;
        const tab = tabs.find((t) => t.label === label);
        if (!tab?.root) return;
        const remote = parseRemoteLocation(tab.root);
        const colorName = remote ? basename(remote.path) || tab.name : tab.name;
        const rect = document.querySelector(`[data-project-tab="${CSS.escape(tab.label)}"]`)?.getBoundingClientRect();
        openTabColorPicker({
          root: tab.root,
          name: colorName,
          x: rect ? rect.left : window.innerWidth / 2 - 110,
          y: rect ? rect.bottom : 64,
        });
      },
    },
    {
      id: "window.selectTab",
      title: "Select Project Tab",
      hidden: true,
      when: "windowGrouped",
      whileProjectOpens: true,
      run: async ({ arg }) => {
        if (typeof arg === "string") await call(commands.windowGroupSelect(arg));
      },
    },
    {
      id: "window.closeTab",
      title: "Close Project Tab",
      hidden: true,
      when: "windowGrouped",
      whileProjectOpens: true,
      run: async ({ arg }) => {
        if (typeof arg === "string") await call(commands.windowGroupClose(arg));
      },
    },
    {
      id: "window.hibernateTab",
      title: "Hibernate Project Tab",
      hidden: true,
      when: "windowGrouped",
      whileProjectOpens: true,
      run: async ({ arg }) => {
        if (typeof arg !== "string") return;
        try {
          await call(commands.windowGroupHibernate(arg));
        } catch (e) {
          notifications().notify({
            level: "error",
            title: tx("Cannot hibernate tab"),
            body: errorText(e),
            userInitiated: true,
          });
        }
      },
    },
    {
      id: "window.closeOtherTabs",
      title: "Close Other Project Tabs",
      category: t("app.category.window"),
      when: "windowGrouped",
      whileProjectOpens: true,
      run: closeProjectTabs("others"),
    },
    {
      id: "window.closeTabsToLeft",
      title: "Close Project Tabs to the Left",
      category: t("app.category.window"),
      when: "windowGrouped",
      whileProjectOpens: true,
      run: closeProjectTabs("left"),
    },
    {
      id: "window.closeTabsToRight",
      title: "Close Project Tabs to the Right",
      category: t("app.category.window"),
      when: "windowGrouped",
      whileProjectOpens: true,
      run: closeProjectTabs("right"),
    },
    {
      id: "window.reorderTabs",
      title: "Reorder Project Tabs",
      hidden: true,
      when: "windowGrouped",
      whileProjectOpens: true,
      run: async ({ arg }) => {
        if (Array.isArray(arg) && arg.every((v) => typeof v === "string")) await call(commands.windowGroupReorder(arg));
      },
    },
    {
      id: "window.nextTab",
      title: "Next Project Tab",
      category: t("app.category.window"),
      when: "windowGrouped",
      whileProjectOpens: true,
      run: () => cycleWindowTab(true),
    },
    {
      id: "window.previousTab",
      title: "Previous Project Tab",
      category: t("app.category.window"),
      when: "windowGrouped",
      whileProjectOpens: true,
      run: () => cycleWindowTab(false),
    },
    {
      id: "file.openInNewWindow",
      title: t("app.action.openInNewWindow"),
      category: t("app.category.file"),
      icon: "folder-open",
      keywords: ["window", "project", "folder"],
      run: async (c) => {
        if (desktopOnly()) return;
        const path = typeof c.arg === "string" ? c.arg : await pickFolder(t("app.window.pickTitle"));
        if (path) await openProjectInWindow(path, true);
      },
    },
    {
      id: "file.openFile",
      title: t("app.action.openFile"),
      category: t("app.category.file"),
      icon: "file",
      keywords: ["file", "light edit"],
      run: async () => {
        if (desktopOnly()) return;
        await openFiles(await pickFiles(t("app.window.pickFileTitle")));
      },
    },
    {
      id: "file.newUntitled",
      title: t("app.action.newFile"),
      category: t("app.category.file"),
      icon: "file-new",
      keywords: ["new", "create", "untitled", "file", "light edit"],
      run: async () => {
        if (desktopOnly()) return;
        const s = useProject.getState();
        // A welcome window becomes a LightEdit one first (its buffers need a backend project).
        if (!s.project && !s.lightEdit) await openLightEditUntitled();
        await editorService().openUntitled?.({ focus: true });
      },
    },
    {
      // Files and folders dropped on the Welcome screen.
      id: "file.openPaths",
      title: "Open Paths",
      category: t("app.category.file"),
      hidden: true,
      run: async (c) => {
        if (Array.isArray(c.arg)) await openPaths(c.arg.filter((p): p is string => typeof p === "string"));
      },
    },
    {
      id: "lightEdit.openProject",
      title: t("app.action.lightEditOpenProject"),
      category: t("app.category.file"),
      icon: "folder-open",
      keywords: ["light edit", "project", "folder"],
      when: "lightEdit",
      run: ({ arg }) => openLightEditFileAsProject(arg),
    },
    {
      // The recent lists pass `{ path, window }` when a modifier key picks the window.
      id: "file.openRecentProject",
      title: t("app.action.openRecentProject"),
      category: t("app.category.file"),
      hidden: true,
      run: async (c) => {
        const recent = recentProjectArg(c.arg);
        if (!recent) return;
        // Open Recent lists Remote Development projects by their location (`ssh://host/path`).
        const remote = parseRemoteLocation(recent.path);
        if (!remote) {
          await openProjectWithPolicy(recent.path, [], recent.window);
          return;
        }
        try {
          await openRemoteProject(remote.target, remote.path, undefined, recent.window);
        } catch (e) {
          openFailed(remote.path, e);
        }
      },
    },
    {
      // Used by File › Open… once a folder is picked.
      id: "file.openProjectPath",
      title: "Open Project Path",
      category: t("app.category.file"),
      hidden: true,
      run: async (c) => {
        if (typeof c.arg === "string") {
          await openProjectWithPolicy(c.arg);
          return;
        }
        const arg = c.arg as { path?: unknown; newWindow?: unknown; onFailed?: (error: unknown) => void } | null;
        if (!arg || typeof arg.path !== "string") return;
        // A caller that reports a failure in its own words ("Cloned, but…") instead of this one's.
        const { onFailed } = arg;
        if (onFailed) {
          await openProjectWithPolicy(arg.path, [], null, null, (_, error) => onFailed(error));
          return;
        }
        if (typeof arg.newWindow !== "boolean") return;
        if (import.meta.env.VITE_OPENIDEA_PHONE) return openOnPhone(arg.path, []);
        try {
          const outcome = await openProjectWindow(arg.path, arg.newWindow);
          if (outcome.kind === "current") await openHere(arg.path);
        } catch (error) {
          openFailed(arg.path, error);
        }
      },
    },
    {
      id: "window.new",
      title: t("app.action.newWindow"),
      category: t("app.category.window"),
      run: async () => {
        if (desktopOnly()) return;
        await call(commands.windowNew()).catch((e) =>
          notifications().notify({
            level: "error",
            title: t("app.action.newWindow"),
            body: errorText(e),
          }),
        );
      },
    },
    ...sharedWindowActions(),
  ];
}

async function closeThisWindow(): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().close();
}

/**
 * LightEdit: closing its last editor tab closes the window, through the close guard.
 * On macOS the last window returns to Welcome unless "Close the window instead of showing the
 * Welcome screen" is on.
 */
export function installLightEditAutoClose(closeWindow: () => Promise<void> = closeThisWindow): () => void {
  const editor = maybeEditorService();
  const off = editor?.onActiveInputChange?.((input) => {
    // A mode switch clears and re-fills the tabs in place: while it runs, the
    // momentarily empty editor must not read as "the user closed everything".
    if (input || !useProject.getState().lightEdit || editor?.openTabs?.().length || editorSwitching()) return;
    void closeWindow().catch((e) => console.warn("could not close the window", e));
  });
  return () => off?.();
}

/**
 * Tells the backend whether this window holds state a hibernated tab could not bring back: an
 * unfinished database session, a pull request draft, unsaved documents (custom ones included), an
 * unsaved Automation prompt, unsent Agent images, or an open dialog. Idle hibernation then leaves
 * its tab awake.
 * `window.hibernateTab` is refused by the backend instead.
 */
const hasOpenDialog = () => document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;

export function installHibernationGuard(): () => void {
  if (!isTauri()) return () => {};
  let reported: boolean | undefined;
  const sync = () => {
    const { databaseSessionState, pullRequestDraft } = useContextKeys.getState();
    const blocked = Boolean(databaseSessionState || pullRequestDraft || hasOpenDialog() || hasUnsavedChanges());
    if (blocked === reported) return;
    reported = blocked;
    void commands.windowGroupSetHibernationBlocked(blocked).catch(() => {});
  };
  const watched = [
    "databaseSessionState",
    "pullRequestDraft",
    "unsavedAutomationPrompt",
    "unsentAgentImages",
    "unsentAgentComments",
    "unsavedReviewDrafts",
    "unsavedGitHubReviewComment",
    "popupOpen",
  ] as const;
  const offKeys = useContextKeys.subscribe((state, previous) => {
    if (watched.some((key) => state[key] !== previous[key])) sync();
  });
  const offDocuments = useEditorDocuments.subscribe(sync);
  const offEditorEvents = onEditorEvent((event) => {
    if (
      event.type === "docChanged" ||
      event.type === "docSaved" ||
      event.type === "docOpened" ||
      event.type === "docClosed"
    )
      sync();
  });
  const offIdeEvents = onIdeEvent("docDirty", sync);
  document.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    offKeys();
    offDocuments();
    offEditorEvents();
    offIdeEvents();
    document.removeEventListener("visibilitychange", sync);
  };
}

export function installLaunchHandling(): () => void {
  if (!isTauri()) return () => {};
  startupLaunchHandlingInstalled();
  let disposed = false;
  let unlisten: (() => void) | undefined;
  const launch = import("@tauri-apps/api/webviewWindow").then(async ({ getCurrentWebviewWindow }) => {
    const off = await getCurrentWebviewWindow().listen(LAUNCH_EVENT, () => {
      if (!disposed) void consumeLaunch().catch(console.warn);
    });
    if (disposed) off();
    else {
      unlisten = off;
      // Subscribe before taking pending files so launches during startup aren't missed.
      await consumeLaunch();
    }
  });
  provideStartupLaunch(launch);
  // Uncover once the launch project starts opening — the opening view shows the title bar and its
  // own progress — rather than holding the splash over it until the project is fully open.
  const shown = new Promise<void>((resolve) => {
    const done = () => {
      off();
      releaseStartupSplash();
      resolve();
    };
    const off = useProject.subscribe((s) => {
      if (s.openingPath !== null) done();
    });
    if (useProject.getState().openingPath !== null) done();
    void launch.then(done, done);
  });
  holdSplash(shown);
  return () => {
    disposed = true;
    releaseStartupSplash();
    unlisten?.();
  };
}
