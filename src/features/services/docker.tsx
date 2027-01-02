/**
 * Docker as a Services tree provider: one root per connection (containers
 * grouped by Compose project, images, volumes, networks) and one per registry;
 * log / inspect of the selection in the detail pane.
 */
import { useMemo } from "react";
import type { DockerConnection, DockerRegistry } from "@/platform/ipc";
import { tx, txTemplate, useTxTemplate } from "@/platform/i18n";
import { lazyComponent, IconButton, Spinner } from "@/ui";
import type { MenuItem } from "@/ui";
import {
  notifications,
  type ServiceItemAction,
  type ServiceProviderContribution,
  type ServiceTreeItem,
} from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import {
  DEFAULT_DOCKER_FILTERS,
  DOCKER_KEY,
  childrenOf,
  connectionKey,
  findNode,
  isRunning,
  nodeDetail,
  nodeIcon,
  nodeLabel,
  parseTreeKey,
  registryKey,
  rootNodes,
  treeKey,
  type DockerFilters,
  type DockerTarget,
  type ServiceNode,
} from "./model";
import { hasComposeSource, jumpToComposeProjectSource, jumpToContainerComposeSource } from "./composeSource";
import {
  canRemove,
  canRemoveAll,
  canRestart,
  canStart,
  canStop,
  execShell,
  nodeMenu,
  pullPrompt,
  remove,
  removeAll,
  restart,
  start,
  stop,
} from "./ops";
import {
  cancelTask,
  connectConnection,
  connectionState,
  disconnectConnection,
  errorMessage,
  machineOff,
  refresh,
  removeConnection,
  removeRegistry,
  testRegistryLogin,
  useServices,
  watch,
  type ConnectionState,
} from "./store";
import { useServicesTree } from "./tree";
import styles from "./Services.module.css";
import { lazyFunction } from "@/platform/lazyFunction";

const dialogs = () => import("./dialogs");
const openConnectionDialog = lazyFunction(dialogs, "openConnectionDialog");
const openRegistryDialog = lazyFunction(dialogs, "openRegistryDialog");

export const DOCKER_PROVIDER = "docker";
const REGISTRY_PREFIX = "docker-registry:";

function connectionDetail(state: ConnectionState): string | undefined {
  if (state.disconnected) return "disconnected";
  const a = state.snapshot?.availability;
  if (!a) return state.error ?? (state.loading ? "connecting…" : undefined);
  if (a.kind === "notInstalled") return tx("Docker or Podman not found");
  if (a.kind === "unusable") {
    const machine = machineOff(a.message);
    return machine ? tx(machine.starting ? "starting" : "not running") : tx("cannot be used");
  }
  if (a.kind === "daemonDown") return "not running";
  return a.context ?? undefined;
}

/** The Docker part of the Services tree. */
export function dockerItems(
  connections: readonly DockerConnection[],
  registries: readonly DockerRegistry[],
  conns: Record<string, ConnectionState>,
  filters: DockerFilters = DEFAULT_DOCKER_FILTERS,
): ServiceTreeItem[] {
  const items: ServiceTreeItem[] = connections.map((c) => {
    const state = conns[c.id] ?? { snapshot: null, loading: false, error: null };
    const snap = state.snapshot;
    const children = childrenOf(snap, filters);
    const convert = (n: ServiceNode): ServiceTreeItem => {
      const kids = children(n);
      return {
        key: treeKey(c.id, n),
        label: nodeLabel(n),
        icon: nodeIcon(n),
        detail: nodeDetail(n),
        dim: n.kind === "container" && !isRunning(n.container),
        children: kids?.map(convert),
      };
    };
    const root = rootNodes()[0]!;
    return {
      key: connectionKey(c.id),
      label: c.name,
      icon: snap?.availability.kind === "ready" ? "docker-connected" : "file-docker",
      detail: connectionDetail(state),
      dim: snap?.availability.kind !== "ready",
      // A connection the user just added opens once, so its groups are in sight.
      expanded: true,
      children: children(root)?.map(convert) ?? [],
    };
  });
  for (const r of registries)
    items.push({ key: registryKey(r.id), label: r.name, icon: "docker-registry", detail: r.address });
  return items;
}

/** The connection node a tree key stands for. */
export function resolveTarget(key: string | null): DockerTarget | null {
  const parsed = key ? parseTreeKey(key) : null;
  if (!parsed) return null;
  if (parsed.local === DOCKER_KEY) return { conn: parsed.conn, node: rootNodes()[0]! };
  const node = findNode(connectionState(parsed.conn).snapshot, parsed.local);
  return node ? { conn: parsed.conn, node } : null;
}

const registryOf = (key: string | null) =>
  key?.startsWith(REGISTRY_PREFIX)
    ? (useServices.getState().settings?.registries.find((r) => registryKey(r.id) === key) ?? null)
    : null;

export const connectionOf = (id: string) =>
  useServices.getState().settings?.connections.find((c) => c.id === id) ?? null;

/** The selected Docker node (for the `docker.*` actions). */
export const selectedTarget = () => resolveTarget(useServicesTree.getState().selectedKey);

export async function testLogin(r: DockerRegistry) {
  try {
    const answer = await testRegistryLogin(r, null);
    notifications().notify({
      group: "run",
      level: "info",
      title: `${r.name}: ${txTemplate(answer)}`,
      key: "docker-login",
    });
  } catch (e) {
    notifications().notify({
      group: "run",
      level: "error",
      title: `Cannot log in to ${r.name}`,
      body: txTemplate(errorMessage(e)),
      key: "docker-login",
    });
  }
}

async function removeConnectionPrompt(c: DockerConnection) {
  if (
    await confirm({
      title: "Remove Docker Connection",
      message: tx`Remove the connection '${c.name}' from Services?`,
      ok: "Remove",
    })
  )
    await removeConnection(c.id);
}

async function removeRegistryPrompt(r: DockerRegistry) {
  if (
    await confirm({
      title: "Remove Docker Registry",
      message: tx`Remove the registry '${r.name}' and its saved password?`,
      ok: "Remove",
    })
  )
    await removeRegistry(r.id);
}

function actions(item: ServiceTreeItem): ServiceItemAction[] {
  if (item.key.startsWith(REGISTRY_PREFIX)) return [];
  const t = resolveTarget(item.key);
  if (!t) return [];
  const container = t.node.kind === "container" ? t.node.container : null;
  return [
    { id: "refresh", title: "Refresh", icon: "refresh", run: () => void refresh(t.conn) },
    { id: "start", title: "Start", icon: "run", disabled: !canStart(t), run: () => void start(t) },
    { id: "stop", title: "Stop", icon: "stop", disabled: !canStop(t), run: () => void stop(t) },
    { id: "restart", title: "Restart", icon: "rerun", disabled: !canRestart(t), run: () => void restart(t) },
    { id: "delete", title: "Delete", icon: "trash", disabled: !canRemove(t), run: () => void remove(t) },
    {
      id: "terminal",
      title: "Create Terminal",
      icon: "terminal",
      disabled: !container || !isRunning(container),
      run: () => execShell(t),
    },
    { id: "pull", title: "Pull Image…", icon: "docker-pull", run: () => void pullPrompt(t.conn) },
  ];
}

/** Delete on several selected nodes: one question for them all. */
function batchTargets(items: ServiceTreeItem[]) {
  return items.map((item) => resolveTarget(item.key));
}

function batchActions(items: ServiceTreeItem[]): ServiceItemAction[] {
  const ts = batchTargets(items);
  return [{ id: "delete", title: "Delete", icon: "trash", disabled: !canRemoveAll(ts), run: () => void removeAll(ts) }];
}

function batchMenu(items: ServiceTreeItem[]): MenuItem[] {
  const ts = batchTargets(items);
  return [
    {
      id: "delete",
      label: ts.every((t) => t?.node.kind === "compose") ? "Compose Down" : "Delete…",
      icon: "trash",
      danger: true,
      disabled: !canRemoveAll(ts),
      run: () => void removeAll(ts),
    },
  ];
}

function menu(item: ServiceTreeItem): MenuItem[] {
  const r = registryOf(item.key);
  if (r)
    return [
      { label: "Edit Registry…", icon: "edit", run: () => openRegistryDialog(r) },
      { label: "Test Login", run: () => void testLogin(r) },
      { kind: "separator" },
      { label: "Remove Registry", icon: "trash", danger: true, run: () => void removeRegistryPrompt(r) },
    ];
  const t = resolveTarget(item.key);
  if (!t) return [];
  const items = nodeMenu(t);
  const c = t.node.kind === "docker" ? connectionOf(t.conn) : null;
  if (c)
    items.push(
      { kind: "separator" },
      connectionState(c.id).disconnected
        ? { label: "Connect", run: () => void connectConnection(c.id) }
        : { label: "Disconnect", run: () => void disconnectConnection(c.id) },
      { label: "Edit Connection…", icon: "edit", run: () => openConnectionDialog(c) },
      { label: "Remove Connection", icon: "trash", danger: true, run: () => void removeConnectionPrompt(c) },
    );
  return items;
}

export function DockerTaskBanner() {
  const task = useServices((s) => s.task);
  const txTemplate = useTxTemplate();
  if (!task) return null;
  return (
    <div className={styles.banner} role="status">
      <Spinner size={12} />
      <span className={styles.bannerTitle}>{txTemplate(task.title)}</span>
      <span className={styles.bannerText}>{task.line}</span>
      <IconButton icon="close" size="small" title="Cancel" onClick={cancelTask} />
    </div>
  );
}

const DockerDetail = lazyComponent<{ item: ServiceTreeItem }>(() =>
  import("./DockerDetail").then((m) => m.DockerDetail),
);

function useRoots(): ServiceTreeItem[] {
  const settings = useServices((s) => s.settings);
  const conns = useServices((s) => s.conns);
  const filters = useServices((s) => s.filters);
  return useMemo(
    () => dockerItems(settings?.connections ?? [], settings?.registries ?? [], conns, filters),
    [settings, conns, filters],
  );
}

export const dockerProvider: ServiceProviderContribution = {
  id: DOCKER_PROVIDER,
  order: 10,
  useRoots,
  watch,
  actions,
  menu,
  batchActions,
  batchMenu,
  context: (item) => {
    const t = resolveTarget(item.key);
    if (t?.node.kind !== "container") return null;
    const c = t.node.container;
    return {
      provider: DOCKER_PROVIDER,
      id: c.id,
      kind: "docker-container",
      name: c.name,
      running: c.state === "running",
    };
  },
  activate: (item) => {
    const t = resolveTarget(item.key);
    if (t?.node.kind === "container") useServices.setState({ detailTab: "log" });
    const r = registryOf(item.key);
    if (r) openRegistryDialog(r);
  },
  jumpToSource: (item) => {
    const t = resolveTarget(item.key);
    if (t?.node.kind === "container" && hasComposeSource(t.node.container)) {
      void jumpToContainerComposeSource(t.node.container);
      return;
    }
    if (t?.node.kind === "compose" && t.node.containers[0] && hasComposeSource(t.node.containers[0])) {
      void jumpToComposeProjectSource(t.node.project, t.node.containers);
      return;
    }
    dockerProvider.activate?.(item);
  },
  detail: DockerDetail,
  banner: DockerTaskBanner,
  addMenu: () => [
    { label: "Docker Registry…", icon: "docker-registry", run: () => openRegistryDialog() },
    { label: "Docker Connection…", icon: "file-docker", run: () => openConnectionDialog() },
  ],
};
