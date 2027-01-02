/** Tool list + running installs. Installs show in the status-bar task list too. */
import { create } from "zustand";
import type { InstallEvent, RequestId, ToolInfo, ToolUpdate } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { isCancelled, nextRequestId } from "@/platform/ipc";
import { notifications, useToolInstalls, useToolUpdates } from "@/workbench/contributions";
import { cancelTask, queueTask, upsertTask, useTasks } from "@/workbench/tasks";
import { ask, confirm } from "@/workbench/messages";
import { isRemoteWindow } from "@/platform/remote";
import { toolsBackend } from "./backend";
import { tx } from "@/platform/i18n";

export const SETTINGS_PAGE_ID = "languages.servers";
/** Tool installs and JDK downloads take turns (one network download / package manager at a time). */
export const DOWNLOAD_QUEUE = "downloads";
const MAX_LOG_LINES = 400;

export interface InstallJob {
  request: RequestId;
  lines: string[];
  fraction: number | null;
  message: string | null;
}

interface ToolsState {
  tools: ToolInfo[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  jobs: Readonly<Record<string, InstallJob>>;
  /** Output of the last finished install per tool (kept for the log view). */
  logs: Readonly<Record<string, { lines: string[]; error: string | null }>>;
  /** Newer versions of the tools the IDE installed, from the last check. */
  updates: Readonly<Record<string, ToolUpdate>>;
  checkingUpdates: boolean;
  /** Whether updates were looked for in this session (the Language Servers page looks once). */
  updatesChecked: boolean;
}

export const useTools = create<ToolsState>(() => ({
  tools: [],
  loaded: false,
  loading: false,
  error: null,
  jobs: {},
  logs: {},
  updates: {},
  checkingUpdates: false,
  updatesChecked: false,
}));

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

let refreshing: Promise<void> | null = null;

export function refreshTools(): Promise<void> {
  refreshing ??= (async () => {
    useTools.setState({ loading: true });
    try {
      const tools = await toolsBackend().list();
      useTools.setState({ tools, loaded: true, error: null });
    } catch (e) {
      useTools.setState({ error: errorText(e), loaded: true });
    } finally {
      useTools.setState({ loading: false });
      refreshing = null;
    }
  })();
  return refreshing;
}

let checkingUpdates: Promise<boolean> | null = null;

/** The last lookup's result, shared by the windows: `{ at, updates }`. */
const UPDATES_KEY = "openidea.tools.updates.v1";
/** How long a lookup stands before the next window start looks again (#7365). */
export const UPDATES_EVERY_MS = 24 * 60 * 60 * 1000;

interface CachedUpdates {
  at: number;
  updates: ToolUpdate[];
}

function cachedUpdates(): CachedUpdates | null {
  try {
    const cached = JSON.parse(localStorage.getItem(UPDATES_KEY) ?? "null") as CachedUpdates | null;
    return cached && typeof cached.at === "number" && Array.isArray(cached.updates) ? cached : null;
  } catch {
    return null;
  }
}

function forgetCachedUpdates() {
  try {
    localStorage.removeItem(UPDATES_KEY);
  } catch {
    // Storage unavailable: nothing was stored either.
  }
}

function saveUpdates(cached: CachedUpdates) {
  try {
    localStorage.setItem(UPDATES_KEY, JSON.stringify(cached));
  } catch {
    // Storage full or unavailable: the next start looks again.
  }
}

/**
 * Shows the updates the last lookup found, and looks again when it is older than a day: the
 * status bar's Language Servers says which servers have one without opening Settings. Resolves
 * with what a new lookup found, or null when the last one still stands (here or in another window).
 */
export async function loadToolUpdates(now = Date.now()): Promise<ToolUpdate[] | null> {
  const cached = cachedUpdates();
  if (cached) useTools.setState({ updates: Object.fromEntries(cached.updates.map((u) => [u.name, u])) });
  if (cached && now - cached.at < UPDATES_EVERY_MS) return null;
  // Claimed at once, so the other windows looking at the same moment leave this lookup to this one.
  saveUpdates({ at: now, updates: cached?.updates ?? [] });
  if (await checkToolUpdates()) return Object.values(useTools.getState().updates);
  // Failed (offline): the claim is given back, so the next hourly look tries again.
  if (cached) saveUpdates(cached);
  else forgetCachedUpdates();
  return null;
}

/** Drops `names` from the updates shown here and in the cache the other windows read: they are installed. */
function forgetToolUpdates(names: readonly string[]) {
  const cached = cachedUpdates();
  if (cached) saveUpdates({ at: cached.at, updates: cached.updates.filter((u) => !names.includes(u.name)) });
  useTools.setState((s) => ({
    updates: Object.fromEntries(Object.entries(s.updates).filter(([name]) => !names.includes(name))),
  }));
}

/** Publishes the found updates and installability to this window's status bar. */
export function publishToolUpdates(): () => void {
  const publish = (s: Pick<ToolsState, "updates" | "tools">) =>
    useToolUpdates.setState({
      latest: Object.fromEntries(Object.values(s.updates).map((u) => [u.name, u.latest])),
      canInstall: Object.fromEntries(s.tools.map((t) => [t.name, t.canInstall])),
    });
  publish(useTools.getState());
  return useTools.subscribe((s, prev) => {
    if (s.updates !== prev.updates || s.tools !== prev.tools) publish(s);
  });
}

/** Publishes the installs in progress to this window's status bar. */
export function publishToolInstalls(): () => void {
  const publish = (jobs: Readonly<Record<string, InstallJob>>) =>
    useToolInstalls.setState({
      installing: Object.fromEntries(
        Object.entries(jobs).map(([name, j]) => [name, { fraction: j.fraction, message: j.message }]),
      ),
    });
  publish(useTools.getState().jobs);
  return useTools.subscribe((s, prev) => {
    if (s.jobs !== prev.jobs) publish(s.jobs);
  });
}

/** Written after an install or uninstall, so the other windows read the tools again. */
const CHANGED_KEY = "openidea.tools.changed.v1";

function announceToolsChanged() {
  try {
    localStorage.setItem(CHANGED_KEY, String(Date.now()));
  } catch {
    // Storage unavailable: other windows catch up on their next refresh.
  }
}

/** Takes in what another window installed, uninstalled or found: its tools and updates. */
export function syncToolsAcrossWindows(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === CHANGED_KEY) void refreshTools();
    if (e.key !== UPDATES_KEY) return;
    const updates = Object.fromEntries((cachedUpdates()?.updates ?? []).map((u) => [u.name, u]));
    if (JSON.stringify(updates) !== JSON.stringify(useTools.getState().updates)) useTools.setState({ updates });
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/**
 * Looks for newer versions of the tools the IDE installed. Resolves with whether the lookup
 * succeeded; a failed one (offline) leaves the last result.
 */
export function checkToolUpdates(): Promise<boolean> {
  checkingUpdates ??= (async () => {
    useTools.setState({ checkingUpdates: true });
    try {
      const found = await toolsBackend().updates(nextRequestId());
      const updates = Object.fromEntries(found.map((u) => [u.name, u]));
      saveUpdates({ at: Date.now(), updates: found });
      useTools.setState({ updates });
      return true;
    } catch {
      return false;
    } finally {
      useTools.setState({ checkingUpdates: false, updatesChecked: true });
      checkingUpdates = null;
    }
  })();
  return checkingUpdates;
}

function upsertTool(info: ToolInfo) {
  useTools.setState((s) => {
    const i = s.tools.findIndex((t) => t.name === info.name);
    const tools = [...s.tools];
    if (i >= 0) tools[i] = info;
    else tools.push(info);
    return { tools };
  });
}

function patchJob(name: string, f: (j: InstallJob) => InstallJob) {
  useTools.setState((s) => {
    const j = s.jobs[name];
    return j ? { jobs: { ...s.jobs, [name]: f(j) } } : s;
  });
}

function endJob(name: string, error: string | null) {
  useTools.setState((s) => {
    const { [name]: job, ...jobs } = s.jobs;
    return { jobs, logs: { ...s.logs, [name]: { lines: job?.lines ?? [], error } } };
  });
}

const running = new Map<string, Promise<ToolInfo | null>>();

export function toolByName(name: string): ToolInfo | undefined {
  return useTools.getState().tools.find((t) => t.name === name);
}

async function offerNode(download: NonNullable<ToolInfo["nodeDownload"]>, display: string) {
  const title = tx("Download Node.js (30–60 MB)");
  const ok = tx("Download and Install");
  const scope = isRemoteWindow()
    ? tx("Only IDE tools on the remote machine will use this copy.")
    : tx("Only IDE tools on this computer will use this copy.");
  if (download.reason === "upgrade") {
    const { found } = download;
    const required = download.required.replace(/^>=([0-9.]+)$/, "$1+");
    const { button } = await ask({
      title,
      width: 540,
      body: tx`${display} needs Node.js ${required}. Found ${found}.` + " " + scope,
      buttons: [
        { id: "download", label: ok, primary: true },
        { id: "current", label: tx("Try Current Version") },
      ],
    });
    return button;
  }
  const message =
    download.reason === "packageManager"
      ? tx`OpenIDEA needs npm or pnpm to install ${display}.`
      : tx`OpenIDEA needs Node.js to install ${display}.`;
  return (await confirm({ title, message: message + " " + scope, ok })) ? "download" : "cancel";
}

/**
 * Installs `name` (or reinstalls it). Resolves with the new info, or null on
 * failure / cancellation (already reported). Restarts language servers of that
 * name afterwards so open files get code insight right away.
 */
export function installTool(name: string, opts: { notificationKey?: string } = {}): Promise<ToolInfo | null> {
  const existing = running.get(name);
  if (existing) return existing;
  const tool = toolByName(name);
  const display = tx(tool?.displayName ?? name);
  const request = nextRequestId();
  const taskId = `tools:${name}`;
  const key = opts.notificationKey ?? `tools-install-${name}`;
  useTools.setState((s) => ({ jobs: { ...s.jobs, [name]: { request, lines: [], fraction: null, message: null } } }));
  const title = tx`Installing ${display}`;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    toolsBackend().cancel(request);
  };
  const task = (message: string | null, fraction: number | null) =>
    upsertTask({ id: taskId, title, message, fraction, done: false, cancel });

  const p = (async () => {
    try {
      // Downloads and package managers run one at a time; the rest wait, cancellable.
      const info = await queueTask(DOWNLOAD_QUEUE, { id: taskId, title }, async () => {
        const onEvent = (e: InstallEvent) => {
          if (e.type === "line") {
            patchJob(name, (j) => ({ ...j, lines: [...j.lines, e.text].slice(-MAX_LOG_LINES), message: e.text }));
            task(e.text, null);
          } else {
            patchJob(name, (j) => ({ ...j, fraction: e.fraction, message: e.message }));
            task(e.message, e.fraction);
          }
        };
        task(null, null);
        // An earlier job may already have installed the runtime for another tool.
        if (!tool || tool.installMethod === "npm" || tool.nodeDownload) {
          const [current] = await toolsBackend().list([name]);
          if (cancelled) return null;
          if (current?.nodeDownload && current.canInstall) {
            const choice = await offerNode(current.nodeDownload, display);
            if (cancelled || (choice !== "download" && choice !== "current")) return null;
            // Another window may have downloaded it while this one was asking.
            const download = choice === "download" && (await toolsBackend().list([name]))[0]?.nodeDownload;
            if (download && !cancelled) {
              const runtime = await toolsBackend().install("node-runtime", request, (e) =>
                onEvent(e.type === "progress" ? { ...e, message: tx`Node.js · ${e.message}` } : e),
              );
              upsertTool(runtime);
              announceToolsChanged();
            }
          }
        }
        if (cancelled) return null;
        return toolsBackend().install(name, request, onEvent);
      });
      if (!info) {
        endJob(name, "Cancelled");
        return null;
      }
      upsertTool(info);
      endJob(name, null);
      // Standalone Settings has no status bar. Remove the update from the cache other windows read.
      forgetToolUpdates([name]);
      void toolsBackend()
        .restartServers(name)
        .catch(() => {});
      notifications().notify({
        group: "tools",
        level: "info",
        title: `${info.displayName} installed`,
        body: info.version ? tx`Version ${info.version}` : undefined,
        key,
      });
      // Shared packages (e.g. vscode-langservers-extracted) change sibling rows too.
      void refreshTools();
      announceToolsChanged();
      return info;
    } catch (e) {
      if (isCancelled(e)) {
        endJob(name, "Cancelled");
        return null;
      }
      const message = errorText(e);
      endJob(name, message);
      notifications().notify({
        group: "tools",
        level: "error",
        title: `Failed to install ${display}`,
        body: message,
        key,
        actions: [{ label: "Show details", run: () => void executeAction("file.settings", SETTINGS_PAGE_ID) }],
      });
      return null;
    } finally {
      upsertTask({ id: taskId, title, message: null, fraction: 1, done: true });
      running.delete(name);
    }
  })();
  running.set(name, p);
  return p;
}

/**
 * Downloads the newer version of `name` without installing it, in the download queue with a
 * status-bar task. Resolves with the update downloaded, or null (up to date, failed, cancelled).
 */
export async function downloadToolUpdate(name: string): Promise<ToolUpdate | null> {
  const tool = toolByName(name);
  if (tool?.installMethod === "npm") return null;
  const display = tool?.displayName ?? name;
  const request = nextRequestId();
  const taskId = `tools:download:${name}`;
  const title = tx`Downloading the ${display} update`;
  const cancel = () => toolsBackend().cancel(request);
  try {
    return await queueTask(DOWNLOAD_QUEUE, { id: taskId, title }, () => {
      upsertTask({ id: taskId, title, message: null, fraction: null, done: false, cancel });
      return toolsBackend().downloadUpdate(name, request, (e) =>
        e.type === "line"
          ? upsertTask({ id: taskId, title, message: e.text, fraction: null, done: false, cancel })
          : upsertTask({ id: taskId, title, message: e.message, fraction: e.fraction, done: false, cancel }),
      );
    });
  } catch {
    // Not downloaded: the update is offered for installing instead.
    return null;
  } finally {
    upsertTask({ id: taskId, title, message: null, fraction: 1, done: true });
  }
}

/**
 * Installs the updates downloaded ahead, at the start of the IDE (the backend does it once per
 * start), and says which language servers were updated.
 */
export async function installDownloadedToolUpdates(): Promise<ToolUpdate[]> {
  // Even an empty first start must claim the backend's once-per-process check.
  // Otherwise another window could install updates downloaded mid-session.
  const request = nextRequestId();
  const taskId = "tools:downloaded-updates";
  const title = tx("Installing language server updates");
  const cancel = () => toolsBackend().cancel(request);
  let installed: ToolUpdate[];
  let started = false;
  try {
    installed = await queueTask(DOWNLOAD_QUEUE, { id: taskId, title }, () => {
      return toolsBackend().installDownloadedUpdates(request, (e) => {
        if (e.type !== "line") return;
        started = true;
        upsertTask({ id: taskId, title, message: e.text, fraction: null, done: false, cancel });
      });
    });
  } catch {
    return [];
  } finally {
    if (started) upsertTask({ id: taskId, title, message: null, fraction: 1, done: true });
  }
  if (!installed.length) return [];
  await refreshTools();
  forgetToolUpdates(installed.map((u) => u.name));
  for (const u of installed) {
    void toolsBackend()
      .restartServers(u.name)
      .catch(() => {});
  }
  notifications().notify({
    group: "tools",
    level: "info",
    title: "Language servers updated",
    body: describeUpdates(installed, "installed"),
    key: "tools-updates-installed",
  });
  announceToolsChanged();
  return installed;
}

/** `vtsls 0.2.9 → 0.3.0, Marksman 2024-12-18`: what an update notification lists. */
export function describeUpdates(updates: readonly ToolUpdate[], shown: "available" | "installed"): string {
  return updates
    .map((u) => {
      const display = toolByName(u.name)?.displayName ?? u.name;
      return shown === "installed" ? `${display} ${u.latest}` : `${display} ${u.current} → ${u.latest}`;
    })
    .join(", ");
}

/** Cancels the install of `name`, queued or running (as the task's Cancel does). */
export function cancelInstall(name: string) {
  const taskId = `tools:${name}`;
  if (useTasks.getState().tasks.some((t) => t.id === taskId)) return cancelTask(taskId);
  const job = useTools.getState().jobs[name];
  if (job) toolsBackend().cancel(job.request);
}

export async function uninstallTool(name: string): Promise<boolean> {
  try {
    upsertTool(await toolsBackend().uninstall(name));
    void refreshTools();
    announceToolsChanged();
    return true;
  } catch (e) {
    notifications().notify({
      group: "tools",
      level: "error",
      title: `Failed to uninstall ${toolByName(name)?.displayName ?? name}`,
      body: errorText(e),
    });
    return false;
  }
}

export const STATUS_LABEL: Record<ToolInfo["status"], string> = {
  installed: "Installed",
  onPath: "On PATH",
  custom: "Custom",
  missing: "Missing",
};
