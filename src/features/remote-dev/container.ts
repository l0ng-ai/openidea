/** Reopen in Container: the local project's dev container, opened as a remote project. */
import { executeAction } from "@/platform/actions";
import { t, tx } from "@/platform/i18n";
import { call, callDesktop, commands, isCancelled, isTauri, type FileEntry } from "@/platform/ipc";
import { projectFolder, useProject } from "@/platform/project";
import { confirmProjectTrust } from "@/platform/projectTrust";
import { isRemoteWindow, useRemote } from "@/platform/remote";
import { isWebMode } from "@/platform/webBridge";
import { notifications, registerEditorBanner } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { openRemoteProject } from "@/workbench/projectWindow";

const DIRECTORY = ".devcontainer";
const FILE = "devcontainer.json";
const DEFAULT_CONFIG = `${DIRECTORY}/${FILE}`;
const ROOT_CONFIG = ".devcontainer.json";
const REOPEN = "remote.reopenInContainer";

function readLocalDir(path: string): Promise<FileEntry[]> {
  return isTauri() ? callDesktop("fs_read_dir", { path }) : call(commands.fsReadDir(path));
}

export async function findDevContainerConfigs(folder: string): Promise<string[]> {
  const entries = await readLocalDir(folder);
  const dir = entries.find((entry) => entry.name === DIRECTORY && (entry.targetKind ?? entry.kind) === "dir");
  const rootFile = entries.some((entry) => entry.name === ROOT_CONFIG && (entry.targetKind ?? entry.kind) === "file");
  if (!dir) return rootFile ? [ROOT_CONFIG] : [];
  const contents = await readLocalDir(dir.path);
  const configs: string[] = [];
  if (contents.some((entry) => entry.name === FILE && (entry.targetKind ?? entry.kind) === "file")) {
    configs.push(DEFAULT_CONFIG);
  }
  if (rootFile) configs.push(ROOT_CONFIG);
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

export async function openDevContainer(folder: string, config: string): Promise<boolean> {
  await confirmProjectTrust(folder, "local", true);
  if (!(await confirmHostRequirements(folder, config))) return false;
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
  if (!project || isRemoteWindow()) return;
  const folder = fromFile ? projectFolder(project, fromFile)?.root : project.root;
  if (!folder) return;
  const selected = fromFile ? editorConfig(fromFile, folder) : null;
  if (fromFile && !selected) return;
  try {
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
      const remote = useRemote((state) => state.session !== null);
      const folder = projectFolder(project, path)?.root;
      if (remote || isWebMode() || !folder || !editorConfig(path, folder)) return null;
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
