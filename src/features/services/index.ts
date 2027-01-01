/**
 * Services tool window (⌘8): a tree of the services providers contribute
 * (IDEA's Services view), with "Add Service" (+, ⌘N). Docker is one provider:
 * connections (local socket, TCP / SSH host with TLS, a docker context) with
 * containers grouped by Compose project, images, volumes and networks, kept live
 * by `docker events`; lifecycle, logs, inspect, a shell in a terminal tab, pull
 * (logging in to saved registries) and prune. Dockerfile, Docker Image and Docker
 * Compose run configuration types; Dockerfiles and Compose files get gutter run
 * icons that start them.
 */
import { executeAction, registerActions, type Action } from "@/platform/actions";
import { lazyFunction } from "@/platform/lazyFunction";
import { activeEditor, registerEditorContribution } from "@/editor/api";
import {
  SERVICES_WINDOW,
  notifications,
  provideServicesActionService,
  registerEditorBanner,
  registerEditorKind,
  registerOverlay,
  registerServiceProvider,
  registerServiceView,
  registerToolWindow,
  serviceProviders,
  showServiceView,
  useServicesRunningCount,
} from "@/workbench/contributions";
import { useProject } from "@/platform/project";
import { lazyWhen, lazyComponent, addFileIconProvider } from "@/ui";
import {
  activateComposeFiles,
  composeAutoDetectBanner,
  composeFileIcon,
  composeTargetAtLine,
  isComposeFile,
  setComposeFileOverride,
} from "./compose";
import { composeEditorExtension } from "./composeEditor";
import { dockerGutter } from "./dockerGutter";
import { pullImageIntention, type ImageReference } from "./imageReference";
import { gutterActions, registerDockerRunTypes } from "./runTypes";
import { dockerProvider, selectedTarget } from "./docker";
import { DOCKER_LOG_EDITOR_KIND, dockerLogEditorTitle, openContainerLogInEditor } from "./logEditor";
import { hasComposeSource, jumpToComposeProjectSource, jumpToContainerComposeSource } from "./composeSource";
import {
  canRemove,
  canStart,
  canStop,
  execPrompt,
  execShell,
  pullPrompt,
  prunePrompt,
  remove,
  restart,
  showDetail,
  start,
  stop,
} from "./ops";
import { SERVICES_VIEW_FOCUS, showAddServiceMenu } from "./ServicesTree";
import {
  connectConnection,
  connectionState,
  connections,
  offerRestart,
  disconnectConnection,
  loadSettings,
  pullImage,
  refresh,
  setDockerFilters,
  useServices,
} from "./store";
import { SERVICES_TREE_VIEW, indexTree, useServicesTree } from "./tree";
import { selectedServices, selectionActions } from "./selection";
import { isRunning, parseTreeKey } from "./model";
import type { DockerContainer, PruneTarget, RunConfig } from "@/platform/ipc";
import { useDialogs } from "./dialogStack";

const ServicesDialogHost = lazyWhen(
  () => useDialogs((s) => s.stack.length > 0),
  () => import("./dialogs").then((m) => m.ServicesDialogHost),
);

const ServicesHeaderActions = lazyComponent(() => import("./ServicesHost").then((m) => m.ServicesHeaderActions));
const ServicesHost = lazyComponent(() => import("./ServicesHost").then((m) => m.ServicesHost));
const ServicesTabs = lazyComponent(() => import("./ServicesHost").then((m) => m.ServicesTabs));

const DockerLogEditor = lazyComponent(() => import("./logEditor").then((m) => m.DockerLogEditor));

const ServicesTreeView = lazyComponent(() => import("./ServicesTree").then((m) => m.ServicesTreeView));

const openCreateContainerDialog = lazyFunction(() => import("./createContainer"), "openCreateContainerDialog");
const openCreateObjectDialog = lazyFunction(() => import("./createObject"), "openCreateObjectDialog");
const openContainerEnvEditor = lazyFunction(() => import("./containerEnvDialog"), "openContainerEnvEditor");
const applyRunConfigEnvironment = lazyFunction(() => import("./containerEnvDialog"), "applyRunConfigEnvironment");

const PROJECT = "projectOpen";

/** The window badge: how many of the listed services are running (the run provider tracks them). */
const useServicesBadge = () => useServicesRunningCount((s) => s.count);

/** The connection of the selection, else the first one. */
const currentConnection = () => selectedTarget()?.conn ?? connections()[0]?.id ?? null;

export function activate(): () => void {
  const disposers = [
    activateComposeFiles(),
    registerToolWindow({
      id: SERVICES_WINDOW,
      title: "Services",
      icon: "toolwindow-services",
      anchor: "bottom",
      order: 8,
      stripe: "onUse",
      useBadge: useServicesBadge,
      component: ServicesHost,
      headerContent: ServicesTabs,
      headerActions: ServicesHeaderActions,
    }),
    registerServiceView({
      id: SERVICES_TREE_VIEW,
      title: "Services",
      icon: "toolwindow-services",
      order: 0,
      component: ServicesTreeView,
    }),
    registerServiceProvider(dockerProvider),
    registerEditorKind({
      kind: DOCKER_LOG_EDITOR_KIND,
      component: DockerLogEditor,
      title: dockerLogEditorTitle,
      icon: () => "file-log",
      keepAlive: true,
    }),
    registerOverlay({ id: "services.dialogs", component: ServicesDialogHost }),
    addFileIconProvider(composeFileIcon),
    registerEditorBanner(composeAutoDetectBanner),
    registerEditorContribution({ id: "services.dockerGutter", order: 56, extensions: dockerGutter }),
    registerEditorContribution({ id: "services.composeEditor", order: 57, extensions: composeEditorExtension }),
    registerEditorContribution({ id: "services.pullImage", order: 58, extensions: pullImageIntention }),
    registerDockerRunTypes(),
    () => provideServicesActionService(undefined),
    registerActions([
      { id: "docker.offerRestart", title: "Restart to Apply the Container Engine", hidden: true, run: offerRestart },
      {
        id: "docker.editEnvironment",
        title: "Edit Environment Variables",
        description: "Edit a container's environment, preview the result, and rebuild it safely",
        category: "Docker",
        icon: "edit",
        when: PROJECT,
        run: ({ arg }) => {
          const explicit = (arg ?? {}) as { conn?: string; container?: DockerContainer };
          const selected = selectedTarget();
          const conn = explicit.conn ?? selected?.conn;
          const container =
            explicit.container ?? (selected?.node.kind === "container" ? selected.node.container : undefined);
          if (conn && container) return openContainerEnvEditor(conn, container);
        },
      },
      {
        id: "docker.applyRunConfig",
        title: "Apply & Rebuild Container…",
        category: "Docker",
        icon: "rerun",
        when: PROJECT,
        hidden: true,
        run: ({ arg }) => {
          const config = arg as RunConfig | undefined;
          if (config?.params) return applyRunConfigEnvironment(config);
        },
      },
      {
        id: "docker.setComposeFileOverride",
        title: "Set Docker Compose File Detection",
        category: "Docker",
        hidden: true,
        run: ({ arg }) => {
          const { path, status } = (arg ?? {}) as { path?: string; status?: string };
          if (path && (status === "kept" || status === "excluded")) return setComposeFileOverride(path, status);
        },
      },
      {
        id: "services.show",
        title: "Services",
        category: "Docker",
        icon: "toolwindow-services",
        when: PROJECT,
        hidden: true,
        run: () => showServiceView(SERVICES_TREE_VIEW, true),
      },
      {
        id: "services.selectItem",
        title: "Select Service Item",
        category: "Services",
        when: PROJECT,
        hidden: true,
        run: ({ arg }) => {
          const item =
            typeof arg === "string"
              ? { key: arg }
              : (arg as { key?: string; expandKeys?: string[]; focus?: boolean } | undefined);
          if (!item?.key) return;
          useServicesTree.setState((s) => {
            const expanded = item.expandKeys?.length ? new Set([...s.expanded, ...item.expandKeys]) : s.expanded;
            return {
              selectedKey: item.key!,
              selectedKeys: new Set([item.key!]),
              expanded,
            };
          });
          showServiceView(SERVICES_TREE_VIEW, !!item.focus);
        },
      },
      {
        id: "services.addService",
        title: "Add Service",
        description: "Add a run configuration type, Docker connection or registry to the Services tool window",
        category: "Services",
        icon: "plus",
        when: PROJECT,
        keyWhen: SERVICES_VIEW_FOCUS,
        keywords: ["docker connection", "docker registry", "run configuration type"],
        run: () => {
          showServiceView(SERVICES_TREE_VIEW, true);
          requestAnimationFrame(() => showAddServiceMenu());
        },
      },
      {
        id: "docker.refresh",
        title: "Refresh Docker",
        category: "Docker",
        icon: "refresh",
        when: PROJECT,
        run: () => refresh(),
      },
      {
        id: "docker.connect",
        title: "Connect to Docker",
        category: "Docker",
        when: PROJECT,
        run: () => {
          const id = currentConnection();
          if (id && connectionState(id).disconnected) void connectConnection(id);
        },
      },
      {
        id: "docker.disconnect",
        title: "Disconnect from Docker",
        category: "Docker",
        when: PROJECT,
        run: () => {
          const id = currentConnection();
          if (id && !connectionState(id).disconnected) void disconnectConnection(id);
        },
      },
      {
        id: "docker.start",
        title: "Start Container",
        category: "Docker",
        icon: "run",
        when: PROJECT,
        run: () => (canStart(selectedTarget()) ? start(selectedTarget()) : undefined),
      },
      {
        id: "docker.stop",
        title: "Stop Container",
        category: "Docker",
        icon: "stop",
        when: PROJECT,
        run: () => (canStop(selectedTarget()) ? stop(selectedTarget()) : undefined),
      },
      {
        id: "docker.restart",
        title: "Restart Container",
        category: "Docker",
        icon: "rerun",
        when: PROJECT,
        run: () => restart(selectedTarget()),
      },
      {
        id: "docker.remove",
        title: "Delete Docker Object…",
        category: "Docker",
        icon: "trash",
        when: PROJECT,
        run: () => (canRemove(selectedTarget()) ? remove(selectedTarget()) : undefined),
      },
      {
        id: "docker.showDashboard",
        title: "Show Docker Dashboard",
        category: "Docker",
        icon: "layout",
        when: PROJECT,
        run: () => {
          showDetail("dashboard");
          showServiceView(SERVICES_TREE_VIEW, true);
        },
      },
      {
        id: "docker.showLog",
        title: "Show Container Log",
        category: "Docker",
        when: PROJECT,
        run: () => {
          showDetail("log");
          showServiceView(SERVICES_TREE_VIEW, true);
        },
      },
      {
        id: "docker.openLogInEditor",
        title: "Open Container Log in Editor",
        category: "Docker",
        icon: "file-log",
        when: PROJECT,
        run: () => {
          const t = selectedTarget();
          if (t?.node.kind === "container") openContainerLogInEditor(t.conn, t.node.container);
        },
      },
      {
        id: "docker.jumpToSource",
        title: "Jump to Source",
        category: "Docker",
        icon: "edit-source",
        when: PROJECT,
        sharedKeyWhen: SERVICES_VIEW_FOCUS,
        enabled: () => {
          const node = selectedTarget()?.node;
          const container =
            node?.kind === "container" ? node.container : node?.kind === "compose" ? node.containers[0] : null;
          return !!container && hasComposeSource(container);
        },
        run: () => {
          const t = selectedTarget();
          if (t?.node.kind === "container" && hasComposeSource(t.node.container)) {
            return jumpToContainerComposeSource(t.node.container);
          }
          if (t?.node.kind === "compose" && t.node.containers[0] && hasComposeSource(t.node.containers[0])) {
            return jumpToComposeProjectSource(t.node.project, t.node.containers);
          }
        },
      },
      {
        id: "docker.showProcesses",
        title: "Show Container Processes",
        category: "Docker",
        icon: "list",
        when: PROJECT,
        run: () => {
          showDetail("processes");
          showServiceView(SERVICES_TREE_VIEW, true);
        },
      },
      {
        id: "docker.showLayers",
        title: "Show Image Layers",
        category: "Docker",
        icon: "list",
        when: PROJECT,
        run: () => {
          showDetail("layers");
          showServiceView(SERVICES_TREE_VIEW, true);
        },
      },
      {
        id: "docker.inspect",
        title: "Inspect Docker Object",
        category: "Docker",
        icon: "info",
        when: PROJECT,
        run: () => {
          showDetail("inspect");
          showServiceView(SERVICES_TREE_VIEW, true);
        },
      },
      {
        id: "docker.toggleStoppedContainers",
        title: "Toggle Stopped Containers",
        category: "Docker",
        icon: "filter",
        when: PROJECT,
        run: () => setDockerFilters({ showStoppedContainers: !useServices.getState().filters.showStoppedContainers }),
      },
      {
        id: "docker.toggleUntaggedImages",
        title: "Toggle Untagged Images",
        category: "Docker",
        icon: "filter",
        when: PROJECT,
        run: () => setDockerFilters({ showUntaggedImages: !useServices.getState().filters.showUntaggedImages }),
      },
      {
        id: "docker.execShell",
        title: "Create Terminal in Container",
        category: "Docker",
        icon: "terminal",
        keywords: ["exec", "shell", "attach"],
        when: PROJECT,
        run: () => {
          const t = selectedTarget();
          if (t?.node.kind === "container" && isRunning(t.node.container)) execShell(t);
        },
      },
      {
        id: "docker.execRootShell",
        title: "Create Terminal in Container as Root",
        category: "Docker",
        icon: "terminal",
        keywords: ["exec", "shell", "attach", "sudo"],
        when: PROJECT,
        run: () => execShell(selectedTarget(), true),
      },
      {
        id: "docker.exec",
        title: "Run Command in Container…",
        category: "Docker",
        icon: "terminal",
        keywords: ["exec"],
        when: PROJECT,
        run: () => execPrompt(selectedTarget()),
      },
      {
        id: "docker.createContainer",
        title: "Create Container…",
        description: "Run a container from the image selected in the Services tool window",
        category: "Docker",
        icon: "plus",
        keywords: ["docker run", "run image"],
        when: PROJECT,
        enabled: () => selectedTarget()?.node.kind === "image",
        run: () => {
          const t = selectedTarget();
          if (t?.node.kind === "image") openCreateContainerDialog(t.conn, t.node.image);
        },
      },
      ...(["network", "volume"] as const).map((object): Action => ({
        id: object === "network" ? "docker.createNetwork" : "docker.createVolume",
        title: object === "network" ? "Create Network…" : "Create Volume…",
        category: "Docker",
        icon: "plus",
        keywords: [`docker ${object} create`],
        when: PROJECT,
        run: async () => {
          // From an editor, the Services tool window may not have been opened yet.
          await loadSettings();
          // The selection's own connection, also when the object selected in it is gone.
          const key = useServicesTree.getState().selectedKey;
          const selected = connections().find((c) => key && c.id === parseTreeKey(key)?.conn);
          const conn = (selected ? [selected] : connections()).find((c) => !connectionState(c.id).disconnected);
          if (conn) openCreateObjectDialog(conn.id, object);
          else
            notifications().notify({
              group: "run",
              level: "warning",
              title:
                object === "network" ? "Connect to Docker to create a network" : "Connect to Docker to create a volume",
              key: "docker-op",
            });
        },
      })),
      {
        id: "docker.pullImage",
        title: "Pull Docker Image…",
        category: "Docker",
        icon: "docker-pull",
        when: PROJECT,
        run: async ({ arg }) => {
          // From an editor, the Services tool window may not have been opened yet.
          await loadSettings();
          const image = typeof arg === "object" ? (arg as ImageReference | null) : null;
          if (!image) {
            const conn = currentConnection();
            return conn ? pullPrompt(conn) : undefined;
          }
          // The progress and its Cancel button are there, and the way to connect.
          showServiceView(SERVICES_TREE_VIEW);
          const selected = connections().find((c) => c.id === selectedTarget()?.conn);
          const conn = (selected ? [selected] : connections()).find((c) => !connectionState(c.id).disconnected)?.id;
          if (!conn) {
            notifications().notify({
              group: "run",
              level: "warning",
              title: "Connect to Docker to pull the image",
              key: "docker-op",
            });
          } else if (image.resolved) await pullImage(conn, image.reference, image.platform);
          else await pullPrompt(conn, image.reference, image.platform);
        },
      },
      {
        id: "docker.prune",
        title: "Prune Docker…",
        description: "Argument: `containers`, `images`, `allImages`, `volumes`, `networks` or `system` (default).",
        category: "Docker",
        icon: "trash",
        keywords: ["clean", "system prune"],
        when: PROJECT,
        run: ({ arg }) => {
          const conn = currentConnection();
          return conn ? prunePrompt(conn, typeof arg === "string" ? (arg as PruneTarget) : "system") : undefined;
        },
      },
      {
        id: "docker.composeUp",
        title: "Compose Up",
        description: "Start the service at the caret, or all services in the active Docker Compose file",
        category: "Docker",
        icon: "run",
        keywords: ["docker compose up", "start stack", "start service"],
        when: PROJECT,
        run: () => {
          const ed = activeEditor();
          if (!ed) return;
          const text = ed.view.state.doc.toString();
          if (!isComposeFile(ed.ctx.path, text)) return;
          const line = ed.view.state.doc.lineAt(ed.view.state.selection.main.head).number - 1;
          const target = composeTargetAtLine(text, line) ?? { kind: "composeAll" as const, line: 0 };
          const root = useProject.getState().project?.root ?? null;
          const [action] = gutterActions(target, ed.ctx.path, root);
          if (action) void executeAction("run.runConfig", { config: action.config, temporary: true });
        },
      },
    ]),
  ];
  provideServicesActionService({
    trigger: (ids, options) => {
      const { roots, selectedKeys } = useServicesTree.getState();
      if (!selectedKeys.size) return false;
      const selection = selectedServices(selectedKeys, indexTree(roots));
      if (!selection.length) return false;
      const actions = selectionActions(selection, serviceProviders());
      const match = ids.map((id) => actions.find((a) => a.id === id)).find((a) => !!a);
      if (!match || match.disabled) return !options?.onlyEnabled;
      match.run();
      return true;
    },
  });
  return () => disposers.reverse().forEach((d) => d());
}
