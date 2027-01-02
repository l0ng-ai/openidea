/**
 * Remote development: a window whose project lives on an SSH host, in a WSL distribution or in a
 * dev container. The backend (`openidea-server`) runs there and this window routes its commands
 * to it (platform/remote.ts).
 */
import { executeAction, registerActions } from "@/platform/actions";
import { openPopup, type ListPopupItem } from "@/editor/lsp/popupStore";
import { call, commands, type RemoteTarget } from "@/platform/ipc";
import {
  connectRemote,
  disconnectRemote,
  provideBackendBusyPrompt,
  provideDevContainerPrompt,
  provideRemoteRetryPrompt,
  stopRemoteBackend,
  switchRemoteTransport,
  upgradeRemoteServer,
  useRemote,
} from "@/platform/remote";
import { lazyWhen, lazyComponent } from "@/ui";
import {
  maybeEditorService,
  notifications,
  registerOverlay,
  registerStatusItem,
  registerToolWindow,
  registerWorkbenchBanner,
} from "@/workbench/contributions";
import { isStatusItemVisible, setStatusWidgetAvailable, setStatusWidgetVisible } from "@/workbench/statusBarWidgets";
import { ask, confirm } from "@/workbench/messages";
import { tx } from "@/platform/i18n";
import { confirmLeaveProject, useProject } from "@/platform/project";
import { closeChangeLimitsDialog, DevContainerLimitsDialogHost } from "./ChangeLimitsDialog";
import { installConnectHandoff, showConnect } from "./connectHandoff";
import {
  askDevContainerRebuild,
  installDevContainerNotifications,
  registerDevContainerBanner,
  reopenInContainer,
} from "./container";
import { installDirenvNotifications, reloadEnvironment } from "./environment";
import { REMOTE_RESOURCES_WIDGET, canMonitorRemoteHost, refreshRemoteResources, useRemoteResources } from "./resources";
import { RemoteStatus } from "./RemoteStatus";
import { ServerMismatchBanner } from "./ServerMismatchBanner";
import { closeConnectDialog, useConnectDialog } from "./model";
import { restorePorts, usePorts } from "./ports";
import { installReconnect, reconnectNow } from "./reconnect";

const RemoteResources = lazyWhen(
  () => useRemote((s) => s.session !== null),
  () => import("./RemoteResources").then((m) => m.RemoteResources),
);

const ConnectHost = lazyWhen(
  () => useConnectDialog((s) => s.open),
  () => import("./ConnectDialog").then((m) => m.ConnectHost),
);

/** Polls active iroh P2P transport diagnostics into `useRemote.irohLink` while connected. */
function trackIrohLinkStatus(): () => void {
  let activeHost: string | null = null;
  let generation = 0;
  let earlyTimers: ReturnType<typeof setTimeout>[] = [];
  let interval: ReturnType<typeof setInterval> | null = null;

  const stop = () => {
    generation++;
    for (const t of earlyTimers) clearTimeout(t);
    earlyTimers = [];
    if (interval !== null) {
      clearInterval(interval);
      interval = null;
    }
    activeHost = null;
  };

  const sync = () => {
    const { session, lost } = useRemote.getState();
    const host = session?.target.kind === "iroh" && lost === null ? session.target.host : null;
    if (host === activeHost) return;
    stop();
    if (!host) {
      if (useRemote.getState().irohLink !== null) useRemote.setState({ irohLink: null });
      return;
    }
    activeHost = host;
    const run = generation;
    const poll = () => {
      void commands
        .irohLinkStatus()
        .then((info) => {
          const cur = useRemote.getState();
          if (
            run !== generation ||
            cur.lost !== null ||
            cur.session?.target.kind !== "iroh" ||
            cur.session.target.host !== host
          )
            return;
          useRemote.setState({ irohLink: info });
        })
        .catch(() => {});
    };
    poll();
    // Poll quickly right after connect to catch asynchronous UDP hole-punching upgrades (Relay -> Direct).
    earlyTimers = [1_000, 3_000, 6_000].map((ms) => setTimeout(poll, ms));
    interval = setInterval(poll, 15_000);
  };

  sync();
  const unsubscribe = useRemote.subscribe(sync);
  return () => {
    unsubscribe();
    stop();
  };
}

/** Forwarded ports are available while this window is connected to an SSH host, a WSL distribution or a dev container. */
function trackPortsWindow(): () => void {
  let off: (() => void) | null = null;
  let session = useRemote.getState().session;
  const sync = () => {
    const next = useRemote.getState().session;
    const connected =
      next?.target.kind === "ssh" ||
      next?.target.kind === "wsl" ||
      next?.target.kind === "devContainer" ||
      next?.target.kind === "sshDevContainer" ||
      next?.target.kind === "iroh";
    if (connected && (next !== session || !off)) {
      usePorts.setState({ ports: [] });
      void restorePorts();
    }
    session = next;
    if (connected && !off) {
      off = registerToolWindow({
        id: "remote.ports",
        title: "Ports",
        icon: "toolwindow-ports",
        anchor: "bottom",
        order: 40,
        stripe: "onUse",
        component: lazyComponent(() => import("./PortsView").then((m) => m.PortsView)),
      });
    } else if (!connected && off) {
      off();
      off = null;
      usePorts.setState({ ports: [] });
    }
  };
  sync();
  const unsubscribe = useRemote.subscribe(sync);
  return () => {
    unsubscribe();
    off?.();
  };
}

async function switchTransport(target: RemoteTarget) {
  const { session, reconnecting } = useRemote.getState();
  if (!session || reconnecting || !(await confirmLeaveProject(false))) return;
  try {
    if (session !== useRemote.getState().session) {
      maybeEditorService()?.cancelClose?.();
      return;
    }
    await switchRemoteTransport(target);
  } catch (error) {
    maybeEditorService()?.cancelClose?.();
    throw error;
  }
  if (session.target.kind === "iroh" && target.kind === "ssh") {
    await call(commands.irohLinkSsh(session.target.host, target.config));
  }
}

export function activate(): () => void {
  const syncResourcesWidget = () => {
    const { session, lost } = useRemote.getState();
    setStatusWidgetAvailable(
      REMOTE_RESOURCES_WIDGET.id,
      Boolean(session && lost === null && canMonitorRemoteHost(session)),
    );
  };
  syncResourcesWidget();
  const offResourcesAvailability = useRemote.subscribe(syncResourcesWidget);

  const disposers = [
    () => {
      offResourcesAvailability();
      setStatusWidgetAvailable(REMOTE_RESOURCES_WIDGET.id, false);
    },
    provideRemoteRetryPrompt(() =>
      confirm({
        title: tx("Opening the remote project timed out"),
        message: tx("The remote host did not respond. Check your connection and try again."),
        ok: tx("Retry"),
        icon: "error",
      }),
    ),
    provideBackendBusyPrompt(() =>
      confirm({
        title: tx("Stop Remote Backend"),
        message: tx(
          "The backend of another OpenIDEA build, for example the one from before an upgrade, still has this project open, so this build can't open it. Stop that backend and open the project? Its terminals, runs and agent sessions end, and changes it hasn't saved are lost.",
        ),
        ok: tx("Stop Backend and Open"),
        icon: "warning",
      }),
    ),
    provideDevContainerPrompt((target, signal) => askDevContainerRebuild(target.folder, target.config, signal)),
    trackPortsWindow(),
    trackIrohLinkStatus(),
    installReconnect(),
    installDirenvNotifications(),
    installDevContainerNotifications(),
    registerDevContainerBanner(),
    registerWorkbenchBanner({ id: "remote.serverMismatch", component: ServerMismatchBanner }),
    registerOverlay({ id: "remote.connect", component: ConnectHost }),
    registerOverlay({ id: "remote.devcontainerLimits", component: DevContainerLimitsDialogHost }),
    installConnectHandoff(),
    registerStatusItem({
      id: "remote.location",
      title: "Remote Host",
      align: "left",
      priority: 100,
      component: RemoteStatus,
    }),
    registerStatusItem({
      ...REMOTE_RESOURCES_WIDGET,
      align: "left",
      priority: 99,
      component: RemoteResources,
    }),
    registerActions([
      {
        id: "remote.showResources",
        title: "Show Remote Host Resources",
        description: "Shows CPU, memory, network, disk and running processes of the remote host.",
        category: "View",
        icon: "info",
        keywords: ["ssh", "remote", "cpu", "memory", "ram", "network", "disk", "processes", "metrics", "resources"],
        when: "projectRemote && !remoteConnectionLost",
        run: async () => {
          const overrides = useProject.getState().settings?.appearance?.statusBarWidgets;
          if (!isStatusItemVisible(REMOTE_RESOURCES_WIDGET, overrides)) {
            await setStatusWidgetVisible(REMOTE_RESOURCES_WIDGET.id, true);
          }
          await refreshRemoteResources(true);
          useRemoteResources.setState({ popupOpen: true });
        },
      },
      {
        id: "remote.settings",
        title: "Remote Development Settings…",
        description: "Configure idle timeout and P2P pairing.",
        category: "File",
        keywords: ["remote", "settings", "p2p", "iroh", "pairing", "ssh"],
        when: "projectRemote",
        run: () => void executeAction("file.settings", "tools.remoteDevelopment"),
      },
      {
        id: "remote.pairP2p",
        title: "Pair Remote Host for P2P",
        description: "Pairs the active SSH remote host for encrypted P2P (iroh) access in one click.",
        category: "File",
        keywords: ["remote", "p2p", "iroh", "pair", "ssh"],
        when: "projectRemote && !remoteConnectionLost",
        run: async () => {
          const paired = await call(commands.irohPairCurrentSsh());
          notifications().notify({
            level: "info",
            title: tx("P2P Host Paired"),
            body: tx`Paired ${paired.name}. You can now switch to P2P from the status bar.`,
          });
        },
      },
      {
        id: "remote.unpairP2p",
        title: "Unpair Remote Host from P2P",
        description: "Forgets the paired P2P (iroh) entry for the current remote host.",
        category: "File",
        keywords: ["remote", "p2p", "iroh", "unpair", "forget"],
        when: "projectRemote",
        run: async ({ arg }) => {
          let hostId = typeof arg === "string" && arg ? arg : null;
          if (!hostId) {
            const session = useRemote.getState().session;
            if (session?.target.kind === "ssh") {
              const sshConfig = session.target.config;
              const hosts = await commands.irohHosts();
              hostId = hosts.find((h) => h.sshConfig === sshConfig)?.id ?? null;
            } else if (session?.target.kind === "iroh") {
              hostId = session.target.host;
            }
          }
          if (hostId) await call(commands.irohForgetHost(hostId));
        },
      },
      {
        id: "remote.switchToP2p",
        title: "Switch Remote Connection to P2P",
        description: "Switches this remote window from SSH to iroh P2P on the same running host daemon.",
        category: "File",
        keywords: ["remote", "p2p", "iroh", "switch", "transport"],
        when: "projectRemote && !remoteConnectionLost",
        run: async ({ arg }) => {
          const session = useRemote.getState().session;
          let hostId = typeof arg === "string" && arg ? arg : null;
          if (!hostId && session?.target.kind === "ssh") {
            const sshConfig = session.target.config;
            const hosts = await commands.irohHosts();
            hostId = hosts.find((h) => h.sshConfig === sshConfig)?.id ?? null;
          }
          if (!hostId) {
            notifications().notify({
              level: "warning",
              title: tx("Switch to P2P"),
              body: tx("Pair this SSH host for P2P first before switching transports."),
            });
            return;
          }
          if (session?.target.kind === "ssh") {
            useRemote.setState({ reconnecting: true });
            let probe;
            try {
              probe = await call(commands.irohProbeHost(hostId));
            } finally {
              useRemote.setState({ reconnecting: false });
            }
            if (!probe.direct) {
              const choice = await ask({
                title: tx("Switch to Relayed P2P?"),
                body: probe.customRelay
                  ? tx(
                      "Direct UDP P2P could not be established. Traffic will route through your configured custom iroh relay. Keep SSH or continue over the relay?",
                    )
                  : tx(
                      "Direct UDP P2P could not be established (NAT or firewall blocked hole-punching). Switching will route traffic through the public iroh relay, which may throttle bulk transfers and increase latency. Keep SSH or continue over the relay?",
                    ),
                icon: "warning",
                cancel: false,
                buttons: [
                  { id: "ssh", label: tx("Keep SSH"), primary: true },
                  { id: "relay", label: tx("Continue over Relay") },
                ],
              });
              if (choice.button !== "relay") return;
            }
          }
          await switchTransport({ kind: "iroh", host: hostId });
        },
      },
      {
        id: "remote.switchToSsh",
        title: "Switch Remote Connection to SSH",
        description: "Switches this remote window from iroh P2P back to SSH on the same running host daemon.",
        category: "File",
        keywords: ["remote", "ssh", "p2p", "iroh", "switch", "transport"],
        when: "projectRemote && !remoteConnectionLost",
        run: async ({ arg }) => {
          const session = useRemote.getState().session;
          let sshId = typeof arg === "string" && arg ? arg : null;
          if (!sshId && session?.target.kind === "iroh") {
            const hostId = session.target.host;
            const hosts = await commands.irohHosts();
            sshId = hosts.find((h) => h.id === hostId)?.sshConfig ?? null;
          }
          if (!sshId) {
            notifications().notify({
              level: "warning",
              title: tx("Switch to SSH"),
              body: tx("Link an SSH configuration in Remote Development Settings before switching to SSH."),
            });
            return;
          }
          await switchTransport({ kind: "ssh", config: sshId });
        },
      },
      {
        id: "remote.reconnectViaSsh",
        title: "Reconnect via SSH to Update Server",
        description: "Reconnects this P2P remote project over SSH so the matching openidea-server build is installed.",
        category: "File",
        keywords: ["remote", "ssh", "p2p", "iroh", "update", "upgrade", "server", "mismatch", "reconnect"],
        when: "projectRemote && !remoteConnectionLost",
        enabled: () => useRemote.getState().session?.target.kind === "iroh",
        run: async ({ arg }) => {
          const { session, reconnecting } = useRemote.getState();
          if (!session || session.target.kind !== "iroh" || reconnecting) return;
          let sshId = typeof arg === "string" && arg ? arg : null;
          if (!sshId) {
            const hostId = session.target.host;
            const hosts = await commands.irohHosts();
            sshId = hosts.find((h) => h.id === hostId)?.sshConfig ?? null;
          }
          if (!sshId) {
            notifications().notify({
              level: "warning",
              title: tx("Reconnect via SSH"),
              body: tx("Link an SSH configuration in Remote Development Settings before reconnecting via SSH."),
            });
            return;
          }
          if (!(await confirmLeaveProject(false))) return;
          try {
            if (session !== useRemote.getState().session) {
              maybeEditorService()?.cancelClose?.();
              return;
            }
            await connectRemote({ kind: "ssh", config: sshId }, session.root);
          } catch (error) {
            maybeEditorService()?.cancelClose?.();
            throw error;
          }
        },
      },
      {
        id: "remote.upgradeServer",
        title: "Update Remote Server…",
        description: "Updates openidea-server on the active P2P remote host and reconnects.",
        category: "File",
        icon: "refresh",
        keywords: ["remote", "p2p", "iroh", "server", "update", "upgrade", "backend", "restart"],
        when: "projectRemote && !remoteConnectionLost",
        enabled: () => useRemote.getState().session?.target.kind === "iroh",
        run: async () => {
          const { session, reconnecting } = useRemote.getState();
          if (!session || session.target.kind !== "iroh" || reconnecting) return;
          if (!(await confirmLeaveProject(false))) return;
          const ok = await confirm({
            title: tx("Update Remote Server"),
            message: tx`Update openidea-server on ${session.host} to match this OpenIDEA build? The remote backend will restart, ending its running terminals, runs, and agent sessions, and this window will reconnect automatically.`,
            ok: tx("Update and Restart"),
            icon: "warning",
          });
          if (!ok) {
            maybeEditorService()?.cancelClose?.();
            return;
          }
          try {
            const result = await upgradeRemoteServer();
            if (!result) return;
            notifications().notify({
              group: "remote",
              level: "info",
              title: tx("Remote Server Updated"),
              body: tx`Updated openidea-server on ${session.host} to ${result.version} and reconnected.`,
            });
          } catch (error) {
            maybeEditorService()?.cancelClose?.();
            notifications().notify({
              group: "remote",
              level: "error",
              title: tx("Could not update remote server"),
              body: error instanceof Error ? error.message : String(error),
            });
          }
        },
      },
      {
        id: "remote.connect",
        title: "Remote Development…",
        description: "Opens a project on an SSH host, in WSL, or in a dev container.",
        category: "File",
        icon: "remote",
        keywords: ["ssh", "remote", "server", "gateway", "connect", "host", "p2p", "iroh"],
        run: () => showConnect(),
      },
      {
        id: "remote.browseP2pHost",
        title: "Browse P2P Host…",
        description: "Opens the Remote Host file browser for a paired P2P host (`arg`: its id; otherwise a chooser).",
        category: "Tools",
        icon: "folder",
        when: "!projectRemote",
        keywords: ["p2p", "iroh", "remote", "files", "browser", "host", "finder"],
        run: async ({ arg }) => {
          if (typeof arg === "string" && arg) {
            void executeAction("deployment.browseRemoteHost", `p2p:${arg}`);
            return;
          }
          const hosts = await commands.irohHosts().catch(() => []);
          const items: ListPopupItem[] = hosts.map((host) => ({
            id: host.id,
            label: host.name.trim() || host.id.slice(0, 12),
            detail: `${host.id.slice(0, 12)}…`,
            icon: "folder",
            run: () => void executeAction("deployment.browseRemoteHost", `p2p:${host.id}`),
          }));
          items.push({
            id: "<manage>",
            label: tx(hosts.length ? "Manage P2P Hosts…" : "No paired P2P hosts. Pair one…"),
            icon: "settings",
            run: () => showConnect(),
          });
          openPopup({
            kind: "list",
            anchor: { x: window.innerWidth / 2 - 200, y: 96 },
            title: tx("Browse P2P Host"),
            items,
          });
        },
      },
      {
        id: "remote.reconnect",
        title: "Reconnect to Remote Host",
        description: "Connects this window to its remote project again after the connection was lost.",
        category: "File",
        keywords: ["ssh", "remote", "reconnect", "connection", "lost"],
        when: "remoteConnectionLost",
        run: () => reconnectNow(),
      },
      {
        id: "remote.disconnect",
        title: "Disconnect from Remote Host",
        category: "File",
        keywords: ["ssh", "remote", "close"],
        when: "projectOpen",
        run: async () => {
          if (!(await confirmLeaveProject(false))) return;
          try {
            await disconnectRemote();
          } catch (e) {
            maybeEditorService()?.cancelClose?.();
            throw e;
          }
        },
      },
      {
        id: "remote.stopBackend",
        title: "Stop Project",
        description:
          "Stops this project on the remote host with its terminals, runs and agent sessions, then closes it. The IDE backend exits once it serves nothing else.",
        category: "File",
        keywords: ["ssh", "remote", "stop", "shutdown", "backend", "server"],
        when: "projectRemote && !remoteConnectionLost",
        run: async () => {
          const host = useRemote.getState().session?.host;
          if (!host) return;
          const question = tx`Stop this project on ${host} and terminate its running terminals, runs and agent sessions?`;
          const shared = await commands.projectShared().catch(() => false);
          if (
            !(await confirm({
              title: tx("Stop Project"),
              message: shared
                ? `${question}\n\n${tx("This project is also open in another window or on another device. Stopping it ends it there too.")}`
                : question,
              ok: tx("Stop Project"),
              icon: "warning",
            }))
          )
            return;
          if (!(await confirmLeaveProject(false))) return;
          try {
            await stopRemoteBackend();
          } catch (e) {
            maybeEditorService()?.cancelClose?.();
            throw e;
          }
        },
      },
      {
        id: "remote.reopenInContainer",
        title: "Reopen in Container",
        description:
          "Builds or starts the project's dev container (devcontainer.json) with the Dev Containers CLI and opens the project in it.",
        category: "File",
        icon: "folder",
        keywords: ["devcontainer", "dev container", "docker", "container", "remote"],
        when: "projectOpen",
        run: ({ arg }) => reopenInContainer(typeof arg === "string" ? arg : undefined),
      },
      {
        id: "remote.reloadEnvironment",
        title: "Reload Environment",
        description:
          "Reads the login shell's environment (and devcontainer.json remoteEnv on a remote host) again for new terminals and processes.",
        category: "File",
        keywords: [
          "env",
          "environment",
          "variables",
          "path",
          "shell",
          "remoteEnv",
          "devcontainer",
          "direnv",
          "envrc",
          "nix",
          "flake",
          "reload",
        ],
        when: "projectOpen",
        run: () => reloadEnvironment(),
      },
    ]),
  ];
  return () => {
    disposers.reverse().forEach((d) => d());
    closeConnectDialog();
    closeChangeLimitsDialog();
  };
}
