/** What the Services toolbar, context menu and `docker.*` actions do with a node of a connection. */
import { writeClipboardText } from "@/platform/clipboard";
import { parseArgs } from "@/platform/commandLine";
import { tx, txTemplate } from "@/platform/i18n";
import type { ComposeService, PruneTarget } from "@/platform/ipc";
import { shortcutLabel } from "@/platform/keymap";
import { lazyFunction } from "@/platform/lazyFunction";
import { executeAction } from "@/platform/actions";
import type { MenuItem } from "@/ui";
import { confirm, confirmChecked } from "@/workbench/messages";
import { rememberExec } from "./execHistory";
import { openContainerLogInEditor } from "./logEditor";
import { hasComposeSource, jumpToComposeProjectSource, jumpToContainerComposeSource } from "./composeSource";
import { devContainerConfigOf, devContainerFolderOf } from "./devContainerLabels";
import {
  composeServiceOf,
  imageRemovalRef,
  isDevContainer,
  isRunning,
  nodeContainers,
  nodeLabel,
  serviceReplicas,
  shortId,
  type DockerTarget,
  type ServiceNode,
} from "./model";
import { openDevContainerConfig } from "@/workbench/devcontainerResources";
import {
  busyOp,
  composeOp,
  connectionState,
  containerOp,
  prune,
  pullImage,
  pushImage,
  refresh,
  removeObjects,
  scaleService,
  setDockerFilters,
  useServices,
  type DetailTab,
} from "./store";

const dialogs = () => import("./dialogs");
const promptExec = lazyFunction(dialogs, "promptExec");
const promptText = lazyFunction(dialogs, "promptText");
const openServiceDevContainerLimitsDialog = lazyFunction(
  () => import("./containerResources"),
  "openServiceDevContainerLimitsDialog",
);
const openCreateContainerDialog = lazyFunction(() => import("./createContainer"), "openCreateContainerDialog");
const openCreateObjectDialog = lazyFunction(() => import("./createObject"), "openCreateObjectDialog");

/**
 * The operation in progress on `t`: a start / stop / … of its containers, or for a
 * Compose project a running Docker task. Its actions stay disabled until it ends.
 */
export function targetBusy(t: DockerTarget | null, s = useServices.getState()): string | null {
  if (!t) return null;
  if (t.node.kind === "compose" && s.task) return "task";
  return busyOp(
    t.conn,
    nodeContainers(t.node).map((c) => c.id),
    s,
  );
}

export function canStart(t: DockerTarget | null): boolean {
  return !!t && !targetBusy(t) && nodeContainers(t.node).some((c) => !isRunning(c));
}
export function canStop(t: DockerTarget | null): boolean {
  return !!t && !targetBusy(t) && nodeContainers(t.node).some(isRunning);
}
export function canRestart(t: DockerTarget | null): boolean {
  return !!t && !targetBusy(t) && (t.node.kind === "container" || t.node.kind === "compose");
}
export function canRemove(t: DockerTarget | null): boolean {
  return !!t && !targetBusy(t) && ["container", "compose", "image", "volume", "network"].includes(t.node.kind);
}

export async function start(t: DockerTarget | null) {
  if (!t) return;
  if (t.node.kind === "compose") return composeAction(t.conn, t.node, "start");
  const ids = nodeContainers(t.node)
    .filter((c) => !isRunning(c))
    .map((c) => c.id);
  if (ids.length) await containerOp(t.conn, ids, "start");
}

export async function stop(t: DockerTarget | null) {
  if (!t) return;
  if (t.node.kind === "compose") return composeAction(t.conn, t.node, "stop");
  const ids = nodeContainers(t.node)
    .filter(isRunning)
    .map((c) => c.id);
  if (ids.length) await containerOp(t.conn, ids, "stop");
}

export async function restart(t: DockerTarget | null) {
  if (!t) return;
  if (t.node.kind === "compose") return composeAction(t.conn, t.node, "restart");
  const ids = nodeContainers(t.node).map((c) => c.id);
  if (ids.length) await containerOp(t.conn, ids, "restart");
}

function composeAction(
  conn: string,
  n: Extract<ServiceNode, { kind: "compose" }>,
  op: "start" | "stop" | "restart" | "down",
) {
  const first = n.containers[0];
  return composeOp(conn, n.project, first?.composeFiles ?? [], first?.composeWorkingDir ?? null, op).then(
    () => undefined,
  );
}

function deleteQuestion(kind: "container" | "image" | "volume" | "network", label: string, running: boolean) {
  switch (kind) {
    case "container":
      return {
        title: "Delete Container",
        message: running
          ? tx`Delete container '${label}'? It is running and will be stopped.`
          : tx`Delete container '${label}'?`,
      };
    case "image":
      return { title: "Delete Image", message: tx`Delete image '${label}'?` };
    case "volume":
      return { title: "Delete Volume", message: tx`Delete volume '${label}'?` };
    case "network":
      return { title: "Delete Network", message: tx`Delete network '${label}'?` };
  }
}

export async function remove(t: DockerTarget | null) {
  if (!t || !canRemove(t)) return;
  const n = t.node;
  const label = nodeLabel(n);
  if (n.kind === "compose") {
    const ok = await confirm({
      title: "Compose Down",
      message: tx`Stop and remove the containers and networks of '${label}'?`,
      ok: "Down",
    });
    if (ok) await composeAction(t.conn, n, "down");
    return;
  }
  if (n.kind !== "container" && n.kind !== "image" && n.kind !== "volume" && n.kind !== "network") return;
  const what = n.kind;
  const running = n.kind === "container" && isRunning(n.container);
  const answer = await confirmChecked({
    ...deleteQuestion(what, label, running),
    ok: "Delete",
    checkbox: n.kind === "image" ? "Force (also untag / remove when used by stopped containers)" : undefined,
  });
  if (!answer) return;
  const id =
    n.kind === "container"
      ? n.container.id
      : n.kind === "image"
        ? imageRemovalRef(n.image)
        : n.kind === "volume"
          ? n.volume.name
          : n.network.id;
  await removeObjects(t.conn, what, [id], running || answer.checked);
}

type Removable = Extract<ServiceNode, { kind: "container" | "image" | "volume" | "network" }>["kind"];

function deleteManyQuestion(kinds: Set<Removable>, count: number, running: boolean) {
  const [only] = kinds.size === 1 ? [...kinds] : [];
  switch (only) {
    case "container":
      return {
        title: "Delete Containers",
        message: running
          ? tx`Delete ${count} containers? The running ones will be stopped.`
          : tx`Delete ${count} containers?`,
      };
    case "image":
      return { title: "Delete Images", message: tx`Delete ${count} images?` };
    case "volume":
      return { title: "Delete Volumes", message: tx`Delete ${count} volumes?` };
    case "network":
      return { title: "Delete Networks", message: tx`Delete ${count} networks?` };
    default:
      return {
        title: "Delete Docker Objects",
        message: running
          ? tx`Delete ${count} Docker objects? The running containers will be stopped.`
          : tx`Delete ${count} Docker objects?`,
      };
  }
}

/** Several targets go together: all Compose projects (Compose Down), or none (Delete). */
export function canRemoveAll(ts: (DockerTarget | null)[]): boolean {
  if (!ts.length || !ts.every(canRemove)) return false;
  const compose = ts.filter((t) => t!.node.kind === "compose").length;
  return compose === 0 || compose === ts.length;
}

/** Delete… on several selected nodes: one question for them all, one removal per connection and kind. */
export async function removeAll(ts: (DockerTarget | null)[]) {
  if (!canRemoveAll(ts)) return;
  const targets = ts as DockerTarget[];
  if (targets.length === 1) return remove(targets[0]!);
  if (targets[0]!.node.kind === "compose") {
    const ok = await confirm({
      title: "Compose Down",
      message: tx`Stop and remove the containers and networks of ${targets.length} Compose projects?`,
      ok: "Down",
    });
    // One Docker task runs at a time.
    if (ok) for (const t of targets) if (t.node.kind === "compose") await composeAction(t.conn, t.node, "down");
    return;
  }
  const groups = new Map<string, { conn: string; kind: Removable; ids: string[]; running: boolean }>();
  for (const { conn, node: n } of targets) {
    if (n.kind !== "container" && n.kind !== "image" && n.kind !== "volume" && n.kind !== "network") continue;
    const id =
      n.kind === "container"
        ? n.container.id
        : n.kind === "image"
          ? imageRemovalRef(n.image)
          : n.kind === "volume"
            ? n.volume.name
            : n.network.id;
    const key = `${conn}\n${n.kind}`;
    const group = groups.get(key) ?? { conn, kind: n.kind, ids: [], running: false };
    if (!group.ids.includes(id)) group.ids.push(id);
    group.running ||= n.kind === "container" && isRunning(n.container);
    groups.set(key, group);
  }
  const all = [...groups.values()];
  const kinds = new Set(all.map((g) => g.kind));
  const running = all.some((g) => g.running);
  const answer = await confirmChecked({
    ...deleteManyQuestion(kinds, targets.length, running),
    ok: "Delete",
    checkbox: kinds.has("image") ? "Force (also untag / remove when used by stopped containers)" : undefined,
  });
  if (!answer) return;
  // Containers first: an image they use can go once they are gone.
  const order: Removable[] = ["container", "image", "volume", "network"];
  all.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  for (const g of all)
    // oxlint-disable-next-line no-await-in-loop -- in order: an image goes only once the containers using it have
    await removeObjects(g.conn, g.kind, g.ids, g.running || (g.kind === "image" && answer.checked));
}

/** Opens a terminal tab with a shell in the container (bash when present, else sh), as its own user or as root. */
export function execShell(t: DockerTarget | null, root = false) {
  const c = t?.node.kind === "container" ? t.node.container : null;
  if (!t || !c || !isRunning(c)) return;
  const snap = connectionState(t.conn).snapshot;
  void executeAction("terminal.runCommand", {
    program: snap?.executable ?? "docker",
    args: [
      ...(snap?.globalArgs ?? []),
      "exec",
      "-it",
      // By id: an image without /etc/passwd has no "root" name.
      ...(root ? ["-u", "0"] : []),
      c.id,
      "sh",
      "-c",
      "command -v bash >/dev/null 2>&1 && exec bash || exec sh",
    ],
    name: root ? `${c.name} (root)` : c.name,
  });
}

/**
 * Exec…: asks for a command and runs it in the container, without a shell around it (as
 * `docker exec` does). The terminal tab stays when the command ends, so its output can be read.
 */
export async function execPrompt(t: DockerTarget | null) {
  const c = t?.node.kind === "container" ? t.node.container : null;
  if (!t || !c || !isRunning(c)) return;
  const command = await promptExec(c.name);
  if (!command) return;
  const args = parseArgs(command);
  // As in a shell, a leading space keeps the command (a password in it) out of the history.
  if (!/^\s/.test(command)) rememberExec(command.trim());
  const snap = connectionState(t.conn).snapshot;
  void executeAction("terminal.runCommand", {
    program: snap?.executable ?? "docker",
    args: [...(snap?.globalArgs ?? []), "exec", "-it", c.id, ...args],
    name: `${c.name}: ${args[0]}`,
    keepOpen: true,
  });
}

/** Push Image…: the image under another repository or tag when the name is changed. */
export async function pushPrompt(conn: string, image: string) {
  const target = await promptText("Push Image", "Push as:", "e.g. registry.example.com/team/app:1.0", image);
  if (target) await pushImage(conn, image, target);
}

export async function pullPrompt(conn: string, image = "", platform: string | null = null) {
  const label = platform ? tx`Image to pull for ${platform}:` : "Image to pull:";
  const ref = await promptText("Pull Image", label, "e.g. postgres:16 or ghcr.io/org/app:latest", image);
  if (ref) await pullImage(conn, ref, platform);
}

/** Scale…: runs the service in the number of containers entered. */
export async function scalePrompt(conn: string, service: ComposeService) {
  const now = serviceReplicas(connectionState(conn).snapshot, service);
  // Not 0: a service without containers is gone from the tree, and could not be scaled back.
  const valid = (v: string) => /^[1-9]\d{0,3}$/.test(v);
  const count = await promptText(tx`Scale ${service.service}`, "Number of containers:", "", String(now), valid);
  if (count) await scaleService(conn, service, Number(count));
}

const PRUNE: Array<[PruneTarget, string, string]> = [
  ["containers", "Stopped Containers", "Remove all stopped containers?"],
  ["images", "Dangling Images", "Remove all dangling (untagged) images?"],
  ["allImages", "Unused Images", "Remove all images not used by a container?"],
  ["volumes", "Unused Volumes", "Remove all anonymous volumes not used by a container? Their data is lost."],
  ["networks", "Unused Networks", "Remove all networks not used by a container?"],
  [
    "system",
    "Everything Unused (System Prune)",
    "Remove stopped containers, unused networks, dangling images and the build cache?",
  ],
];

export async function prunePrompt(conn: string, target: PruneTarget) {
  const entry = PRUNE.find(([t]) => t === target);
  if (!entry) return;
  const ok = await confirm({ title: txTemplate(`Prune ${entry[1]}`), message: entry[2], ok: "Prune" });
  if (ok) await prune(conn, target);
}

function pruneLabel(target: PruneTarget): string {
  switch (target) {
    case "containers":
      return tx("Prune Unused Containers…");
    case "images":
      return tx("Prune Dangling Images…");
    case "allImages":
      return tx("Prune Unused Images…");
    case "volumes":
      return tx("Prune Unused Volumes…");
    case "networks":
      return tx("Prune Unused Networks…");
    case "system":
      return tx("Prune Everything Unused…");
  }
}

export function pruneMenu(conn: string): MenuItem[] {
  return PRUNE.map(([target, label]) => ({ label, run: () => void prunePrompt(conn, target) }));
}

const copy = (text: string) => void writeClipboardText(text);

export function showDetail(tab: DetailTab) {
  useServices.setState({ detailTab: tab });
}

export function viewFilterMenu(): MenuItem[] {
  const { filters } = useServices.getState();
  return [
    {
      label: "Stopped Containers",
      checked: filters.showStoppedContainers,
      run: () => setDockerFilters({ showStoppedContainers: !useServices.getState().filters.showStoppedContainers }),
    },
    {
      label: "Untagged Images",
      checked: filters.showUntaggedImages,
      run: () => setDockerFilters({ showUntaggedImages: !useServices.getState().filters.showUntaggedImages }),
    },
  ];
}

/** Context menu of a node of a connection's subtree. */
export function nodeMenu(t: DockerTarget): MenuItem[] {
  const { conn, node: n } = t;
  const items: MenuItem[] = [];
  if (n.kind === "container" || n.kind === "compose") {
    items.push(
      { label: "Start", icon: "run", disabled: !canStart(t), run: () => void start(t) },
      { label: "Stop", icon: "stop", disabled: !canStop(t), run: () => void stop(t) },
      { label: "Restart", icon: "rerun", run: () => void restart(t) },
    );
  }
  if (n.kind === "compose" && n.containers[0] && hasComposeSource(n.containers[0])) {
    items.push(
      { kind: "separator" },
      {
        label: "Jump to Source",
        icon: "edit-source",
        shortcut: shortcutLabel("docker.jumpToSource", "F4"),
        run: () => void jumpToComposeProjectSource(n.project, n.containers),
      },
    );
  }
  if (n.kind === "container") {
    const running = isRunning(n.container);
    const service = composeServiceOf(n.container);
    if (service)
      items.push({
        label: "Scale…",
        disabled: !service.files.length || !!targetBusy(t) || !!useServices.getState().task,
        run: () => void scalePrompt(conn, service),
      });
    items.push(
      n.container.state === "paused"
        ? { label: "Unpause", icon: "resume", run: () => void containerOp(conn, [n.container.id], "unpause") }
        : {
            label: "Pause",
            icon: "pause",
            disabled: !running,
            run: () => void containerOp(conn, [n.container.id], "pause"),
          },
      { kind: "separator" },
      { label: "Dashboard", icon: "layout", run: () => showDetail("dashboard") },
      ...(hasComposeSource(n.container)
        ? [
            {
              label: "Jump to Source",
              icon: "edit-source",
              shortcut: shortcutLabel("docker.jumpToSource", "F4"),
              run: () => void jumpToContainerComposeSource(n.container),
            },
          ]
        : []),
      ...(isDevContainer(n.container) && (devContainerConfigOf(n.container) || devContainerFolderOf(n.container))
        ? [
            ...(devContainerFolderOf(n.container)
              ? [
                  {
                    label: "Change Limits…",
                    icon: "settings" as const,
                    disabled: !running,
                    run: () => void openServiceDevContainerLimitsDialog(conn, n.container),
                  },
                ]
              : []),
            {
              label: "Open Dev Container Configuration",
              icon: "autoscroll-to-source" as const,
              run: () => {
                const folder = devContainerFolderOf(n.container);
                const cfg = devContainerConfigOf(n.container) || `${folder}/.devcontainer/devcontainer.json`;
                void openDevContainerConfig(cfg, folder);
              },
            },
          ]
        : []),
      { label: "Show Log", icon: "file-log", run: () => showDetail("log") },
      {
        label: "Open Log in Editor",
        icon: "edit-source",
        run: () => openContainerLogInEditor(conn, n.container),
      },
      { label: "Show Processes", icon: "list", disabled: !running, run: () => showDetail("processes") },
      { label: "Inspect", icon: "info", run: () => showDetail("inspect") },
      {
        label: "Edit Environment Variables",
        icon: "edit",
        disabled: !!targetBusy(t) || !!useServices.getState().task,
        run: () => void executeAction("docker.editEnvironment", { conn, container: n.container }),
      },
      { label: "Create Terminal", icon: "terminal", disabled: !running, run: () => execShell(t) },
      { label: "Create Terminal as Root", icon: "terminal", disabled: !running, run: () => execShell(t, true) },
      { label: "Exec…", icon: "terminal", disabled: !running, run: () => void execPrompt(t) },
      { kind: "separator" },
      { label: "Copy Container ID", icon: "copy", run: () => copy(n.container.id) },
      { label: "Copy Image Name", run: () => copy(n.container.image) },
    );
  }
  if (n.kind === "image")
    items.push({ label: "Create Container…", icon: "plus", run: () => openCreateContainerDialog(conn, n.image) });
  if (n.kind === "image" || n.kind === "volume" || n.kind === "network") {
    items.push({ label: "Dashboard", icon: "layout", run: () => showDetail("dashboard") });
    if (n.kind === "image") {
      items.push({ label: "Show Layers", icon: "list", run: () => showDetail("layers") });
    }
    items.push({ label: "Inspect", icon: "info", run: () => showDetail("inspect") });
    if (n.kind === "image")
      items.push(
        {
          label: "Pull Again",
          icon: "docker-pull",
          disabled: n.image.repository === "<none>",
          run: () => void pullImage(conn, nodeLabel(n)),
        },
        {
          label: "Push Image…",
          icon: "docker-push",
          disabled: n.image.repository === "<none>",
          run: () => void pushPrompt(conn, nodeLabel(n)),
        },
        { label: "Copy Image ID", icon: "copy", run: () => copy(shortId(n.image.id)) },
      );
  }
  if (n.kind === "group" && n.group === "images")
    items.push({ label: "Pull Image…", icon: "docker-pull", run: () => void pullPrompt(conn) });
  if (n.kind === "group" && n.group === "networks")
    items.push({ label: "Create Network…", icon: "plus", run: () => openCreateObjectDialog(conn, "network") });
  if (n.kind === "group" && n.group === "volumes")
    items.push({ label: "Create Volume…", icon: "plus", run: () => openCreateObjectDialog(conn, "volume") });
  if (n.kind === "group") {
    if (n.group === "containers" || n.group === "devContainers") {
      const { filters } = useServices.getState();
      items.push({
        label: "Stopped Containers",
        checked: filters.showStoppedContainers,
        run: () => setDockerFilters({ showStoppedContainers: !useServices.getState().filters.showStoppedContainers }),
      });
    } else if (n.group === "images") {
      const { filters } = useServices.getState();
      items.push({
        label: "Untagged Images",
        checked: filters.showUntaggedImages,
        run: () => setDockerFilters({ showUntaggedImages: !useServices.getState().filters.showUntaggedImages }),
      });
    }
    const target: PruneTarget =
      n.group === "containers" || n.group === "devContainers"
        ? "containers"
        : n.group === "images"
          ? "images"
          : n.group === "volumes"
            ? "volumes"
            : "networks";
    items.push({
      label: pruneLabel(target),
      run: () => void prunePrompt(conn, target),
    });
  }
  if (n.kind === "docker")
    items.push(
      { label: "Refresh", icon: "refresh", run: () => void refresh(conn) },
      { label: "Pull Image…", icon: "docker-pull", run: () => void pullPrompt(conn) },
      { label: "View Options", icon: "filter", submenu: viewFilterMenu() },
      { label: "Prune", submenu: pruneMenu(conn) },
    );
  if (canRemove(t)) {
    items.push(
      { kind: "separator" },
      {
        id: "delete",
        label: n.kind === "compose" ? "Compose Down" : "Delete…",
        icon: "trash",
        danger: true,
        run: () => void remove(t),
      },
    );
  }
  return items;
}
