/** Reopen in Container: the project's dev container, opened as a remote project. */
import { executeAction } from "@/platform/actions";
import { t, tx } from "@/platform/i18n";
import {
  call,
  callDesktop,
  commands,
  isCancelled,
  isTauri,
  type DevContainerConfigChange,
  type FileEntry,
} from "@/platform/ipc";
import { projectFolder, useProject } from "@/platform/project";
import { confirmProjectTrust } from "@/platform/projectTrust";
import { isRemoteWindow, useRemote, type DevContainerOpening } from "@/platform/remote";
import { isWebMode } from "@/platform/webBridge";
import { notifications, registerEditorBanner } from "@/workbench/contributions";
import { ask, confirm } from "@/workbench/messages";
import { openRemoteProject } from "@/workbench/projectWindow";

const DIRECTORY = ".devcontainer";
const FILE = "devcontainer.json";
const DEFAULT_CONFIG = `${DIRECTORY}/${FILE}`;
const ROOT_CONFIG = ".devcontainer.json";
const REOPEN = "remote.reopenInContainer";

function readLocalDir(path: string): Promise<FileEntry[]> {
  return isTauri() ? callDesktop("fs_read_dir", { path }) : call(commands.fsReadDir(path));
}

async function defaultConfigs(folder: string, readDir: typeof readLocalDir) {
  const entries = await readDir(folder);
  const dir = entries.find((entry) => entry.name === DIRECTORY && (entry.targetKind ?? entry.kind) === "dir");
  const rootFile = entries.some((entry) => entry.name === ROOT_CONFIG && (entry.targetKind ?? entry.kind) === "file");
  const contents = dir ? await readDir(dir.path) : [];
  const configs: string[] = [];
  if (contents.some((entry) => entry.name === FILE && (entry.targetKind ?? entry.kind) === "file")) {
    configs.push(DEFAULT_CONFIG);
  }
  if (rootFile) configs.push(ROOT_CONFIG);
  return { configs, contents };
}

export async function findDevContainerConfigs(folder: string): Promise<string[]> {
  const { configs, contents } = await defaultConfigs(folder, readLocalDir);
  const groups = await Promise.all(
    contents
      .filter((entry) => (entry.targetKind ?? entry.kind) === "dir")
      .map(async (entry) => {
        const files = await readLocalDir(entry.path).catch(() => []);
        return files.some((file) => file.name === FILE && (file.targetKind ?? file.kind) === "file")
          ? `${DIRECTORY}/${entry.name}/${FILE}`
          : null;
      }),
  );
  return configs.concat(groups.filter((config) => config !== null).sort());
}

// Keep the existing target identity for the default configuration.
export function devContainerTargetConfig(configs: readonly string[], selected: string): string {
  return configs[0] === selected && (selected === DEFAULT_CONFIG || selected === ROOT_CONFIG) ? "" : selected;
}

/**
 * Checks `hostRequirements` (`cpus`, `memory`, `storage`) in `devcontainer.json` against
 * this machine and the Docker VM before building. Returns `false` when the user cancels.
 */
async function confirmHostRequirements(folder: string, config = ""): Promise<boolean> {
  if (!isTauri() || typeof commands.remoteDevcontainerCheckRequirements !== "function") return true;
  let check;
  try {
    check = await call(commands.remoteDevcontainerCheckRequirements(folder, config));
  } catch {
    return true;
  }
  if (check.met || !check.shortfalls.length) return true;
  const details = check.shortfalls.map((s) => `• ${s.message}`).join("\n");
  return confirm({
    title: tx("Host Requirements Not Met"),
    message: tx`This dev container declares host requirements that exceed available resources:\n\n${details}\n\nBuild and open anyway?`,
    ok: tx("Continue Anyway"),
    icon: "warning",
  });
}

const openAsIs: DevContainerOpening = async () => {};

/**
 * Offers to rebuild the dev container when its configuration changed since the IDE built it:
 * `devcontainer up` starts an existing container as it is. Resolves to what to do right before
 * connecting, or to `null` when the user cancels or `signal` aborts.
 */
export async function askDevContainerRebuild(
  folder: string,
  config: string,
  signal?: AbortSignal,
): Promise<DevContainerOpening | null> {
  if (!isTauri()) return openAsIs;
  let change: DevContainerConfigChange | null;
  try {
    change = await call(commands.remoteDevcontainerConfigChange(folder, config));
  } catch {
    return openAsIs; // Opening it reports what is wrong with Docker.
  }
  if (!change) return openAsIs;
  const { container } = change;
  const files = change.files.map((file) => `• ${file}`).join("\n");
  const { button } = await ask({
    title: tx("Dev Container Configuration Changed"),
    body: tx`These files changed since the dev container was built:\n\n${files}\n\nRebuild the container to apply the changes? Files in the container outside the project folder and volumes will be lost.`,
    icon: "warning",
    buttons: [
      { id: "rebuild", label: tx("Rebuild"), primary: true },
      { id: "open", label: tx("Open Existing Container") },
    ],
    signal,
  });
  if (button === "rebuild")
    return async () => {
      await call(commands.remoteDevcontainerRemove(folder, config, container));
    };
  return button === "open" ? openAsIs : null;
}

/** devcontainer-rs stands in for the official CLI, or for its Node.js. */
async function nativeCliInstalled(): Promise<boolean> {
  const [tool] = await call(commands.toolsList(["devcontainer-rs"]));
  return tool?.status === "installed";
}

export async function openDevContainer(folder: string, config: string): Promise<boolean> {
  await confirmProjectTrust(folder, "local", true);
  if (!(await confirmHostRequirements(folder, config))) return false;
  if (isTauri() && !isRemoteWindow()) {
    const cli = async () => (await call(commands.toolsList(["devcontainer"])))[0];
    // Listing tools needs trust in this window's own project. Opening the container reports what is missing.
    const tool = await cli().catch(() => undefined);
    const runtimeOnly = tool?.status === "installed" && tool.nodeDownload?.reason === "missing";
    if ((tool?.status === "missing" || runtimeOnly) && !(await nativeCliInstalled())) {
      if (!tool.canInstall) throw new Error(tx(tool.unavailableReason ?? tool.displayName));
      if (
        !tool.nodeDownload &&
        !(await confirm({
          title: tx("Install Dev Containers CLI"),
          message: tx("OpenIDEA needs the Dev Containers CLI to open this project in a container."),
          ok: tx("Install"),
        }))
      )
        return false;
      if (
        runtimeOnly &&
        !(await confirm({
          title: tx("Download Node.js (30–60 MB)"),
          message: tx("Only IDE tools on this computer will use this copy."),
          ok: tx("Download and Install"),
        }))
      )
        return false;
      await executeAction("tools.install", runtimeOnly ? "node-runtime" : tool.name);
      const installed = await cli();
      if (!installed?.path || installed.nodeDownload?.reason === "missing") return false;
    }
  }
  return openRemoteProject({ kind: "devContainer", folder, config }, folder);
}

function editorConfig(path: string, folder: string): string | null {
  const prefix = folder.endsWith("/") ? folder : folder + "/";
  if (!path.startsWith(prefix)) return null;
  const relative = path.slice(prefix.length);
  if (relative === ROOT_CONFIG || relative === DEFAULT_CONFIG) return relative;
  const [dir, group, file, ...rest] = relative.split("/");
  return dir === DIRECTORY && group && group !== "." && group !== ".." && file === FILE && !rest.length
    ? relative
    : null;
}

export async function reopenInContainer(fromFile?: string): Promise<void> {
  const project = useProject.getState().project;
  const { session } = useRemote.getState();
  if (
    !project ||
    (session && (session.target.kind !== "ssh" || session.os !== "linux" || session.root !== project.root))
  )
    return;
  const folder = fromFile ? projectFolder(project, fromFile)?.root : project.root;
  if (!folder) return;
  const selected = fromFile ? editorConfig(fromFile, folder) : null;
  if (fromFile && !selected) return;
  try {
    if (session?.target.kind === "ssh") {
      if (folder !== session.root) return;
      const current = () => {
        const state = useRemote.getState();
        return state.session === session && !state.lost && !state.reconnecting && !state.takenOver;
      };
      await confirmProjectTrust(folder, "current", true, current);
      if (!current()) return;
      // The root file is the default only when .devcontainer/devcontainer.json is absent.
      const configs =
        selected === ROOT_CONFIG
          ? (await defaultConfigs(folder, async (path) => (current() ? call(commands.fsReadDir(path)) : []))).configs
          : [DEFAULT_CONFIG];
      if (!current()) return;
      const config = selected ? devContainerTargetConfig(configs, selected) : "";
      await openRemoteProject({ kind: "sshDevContainer", ssh: session.target.config, folder, config }, folder);
      return;
    }
    const configs = selected ? await findDevContainerConfigs(folder) : [];
    await openDevContainer(folder, selected ? devContainerTargetConfig(configs, selected) : "");
  } catch (e) {
    if (isCancelled(e)) return;
    notifications().notify({
      group: "remote",
      level: "error",
      title: tx("Could not reopen the project in a container"),
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

export function registerDevContainerBanner(): () => void {
  return registerEditorBanner({
    id: "remote.devContainer",
    useBanner(path) {
      const project = useProject((state) => state.project);
      const remote = useRemote((state) => state.session);
      const folder = projectFolder(project, path)?.root;
      if (remote && (remote.target.kind !== "ssh" || remote.os !== "linux" || remote.root !== folder)) return null;
      if (isWebMode() || !folder || !editorConfig(path, folder)) return null;
      return {
        text: "This file configures a dev container.",
        actions: [{ label: "Reopen in Container", run: () => void executeAction(REOPEN, path) }],
      };
    },
  });
}

export function installDevContainerNotifications(): () => void {
  if (isWebMode()) return () => {};
  const shown = new Set<string>();
  let current: string | null = null;
  const sync = () => {
    const project = useProject.getState().project;
    const root = !isRemoteWindow() && project?.trusted ? project.root : null;
    if (root === current) return;
    current = root;
    notifications().expire?.("remote.devContainer");
    if (!root || shown.has(root)) return;
    const preference = `openidea.devContainer.ignore:${root}`;
    if (localStorage.getItem(preference)) return;
    void findDevContainerConfigs(root)
      .then(([config]) => {
        if (!config || root !== current || shown.has(root)) return;
        shown.add(root);
        const reopen = `${root.endsWith("/") ? root : root + "/"}${config}`;
        const dismiss = () => notifications().expire?.("remote.devContainer");
        notifications().notify({
          group: "remote",
          key: "remote.devContainer",
          level: "info",
          suppressGroupAction: false,
          title: "Dev container configuration detected",
          actions: [
            {
              label: "Reopen in Container",
              run: () => {
                dismiss();
                void executeAction(REOPEN, reopen);
              },
            },
            {
              label: t("app.window.askRemember"),
              run: () => {
                localStorage.setItem(preference, "1");
                dismiss();
              },
            },
          ],
        });
      })
      .catch(() => {});
  };
  const unproject = useProject.subscribe(sync);
  const unremote = useRemote.subscribe(sync);
  sync();
  return () => {
    current = null;
    unproject();
    unremote();
  };
}
