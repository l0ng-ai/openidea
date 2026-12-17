import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { executeAction, registerActions } from "@/platform/actions";
import { emitLocalIdeEvent, onIdeEvent, type IdeEvent, type ProjectInfo } from "@/platform/ipc";
import { confirmLeaveProject, useProject } from "@/platform/project";
import { tx, useTx } from "@/platform/i18n";
import { Button, Icon, IconButton, Spinner, T } from "@/ui";
import { backFromPopup, isPopupOpen } from "@/ui/popupState";
import { installSwipe, isIOSDevice } from "@/ui/swipe";
import { ask, confirm, MessagesHost, showError } from "@/workbench/messages";
import { maybeEditorService } from "@/workbench/contributions";
import { ProjectBadge } from "@/workbench/ProjectBadge";
import { PhoneControls, setMobilePage, useMobileShell } from "@/workbench/mobile/store";
import {
  emptyCatalog,
  forgetHost,
  listProjects,
  loadCatalog,
  projectAt,
  refreshProjects,
  rememberOpen,
  renameHost,
  saveCatalog,
  visibleProjects,
  withHosts,
  type Catalog,
} from "./catalog";
import { AddConnection, FolderBrowser, PhoneBrand, ThroughDesktop } from "./connections";
import { HostProjects } from "./HostProjects";
import { forgetInboxHost, forgetInboxWorkspace, moveInboxWorkspace, pendingCount, usePhoneInbox } from "./inbox";
import { PhoneInbox, PhoneInboxBanner } from "./PhoneInbox";
import { forgetPhoneProject, onPhoneProjectsChanged, registerPhoneOpener, rememberPhoneProject } from "./project";
import { recoverPhone } from "./recovery";
import {
  allowHost,
  cancelPhoneConnect,
  closeOnDesktop,
  detachPhoneRoute,
  invokeOn,
  phoneConnect,
  phoneError,
  phoneForget,
  phoneStatus,
  routeToDesktop,
  serverStopped,
  type PhoneSession,
  type PhoneStatus,
} from "./route";
import { usePhoneRecovery } from "./session";
import { detachView, isWindow, PhoneWindows, sameRoute, type PhoneWindow } from "./windows";
import {
  isPairedDesktop,
  useActiveWorkspace,
  type PhoneHost,
  type TaskTarget,
  type Workspace,
} from "@/platform/phoneWorkspace";
import {
  badgeLocation,
  transportName,
  transportOf,
  WorkspaceHome,
  workspaceLabel,
  WorkspacePicker,
} from "./WorkspaceViews";
import styles from "./PhoneGate.module.css";

type HostScreen = {
  kind: "projects" | "via" | "folder";
  host: PhoneHost;
  session: PhoneSession;
  offline?: boolean;
  paths?: string[];
};
type Screen =
  | { kind: "loading" }
  | { kind: "home"; tab?: "workspaces" | "hosts" | "inbox" }
  | { kind: "add"; through?: boolean }
  | { kind: "alerts"; host: PhoneHost }
  | HostScreen;

type Target = TaskTarget | "pending";
type Operation = { message: string; retry: () => void; host?: PhoneHost; error?: string; initializing?: boolean };
type PhoneEvent = { connection: number; view: number | null; event: IdeEvent };

export function PhoneGate({
  visible,
  onOpened,
  children,
}: {
  visible: boolean;
  onOpened: (project: ProjectInfo) => Promise<void>;
  children?: ReactNode;
}) {
  const t = useTx();
  const [windows] = useState(() => new PhoneWindows());
  const [catalog, setCatalog] = useState<Catalog>(emptyCatalog);
  const history = useRef(catalog);
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [covered, setCovered] = useState(false);
  const [picker, setPicker] = useState(false);
  const [operation, setOperation] = useState<Operation>();
  const [warning, setWarning] = useState("");
  const attempt = useRef(0);
  const refreshId = useRef(0);
  const statusId = useRef(0);
  const staging = useRef<{ id: number; connection: number } | null>(null);
  const recovery = useRef<ReturnType<typeof recoverPhone> | null>(null);
  const gate = useRef<HTMLDivElement>(null);
  const current = useActiveWorkspace((s) => s.current);
  const previous = useActiveWorkspace((s) => s.previous);
  const items = usePhoneInbox((s) => s.items);
  const pending = (key?: string) => pendingCount(items, key);
  const workspaces = useMemo(() => visibleProjects(catalog), [catalog]);
  const resume = workspaces.find((w) => w.used && !w.missing);
  const showing = visible || covered;

  function update(next: Catalog) {
    history.current = next;
    setCatalog(next);
    try {
      saveCatalog(next);
    } catch (e) {
      setWarning(tx`Could not save workspace history: ${phoneError(e)}`);
    }
    return next;
  }
  const syncStatus = async () => {
    const id = ++statusId.current;
    const status = await phoneStatus();
    if (id === statusId.current) update(withHosts(history.current, status));
    return status;
  };
  const home = (tab?: "workspaces" | "hosts" | "inbox") => {
    setPicker(false);
    setOperation(undefined);
    setCovered(true);
    setScreen({ kind: "home", tab });
  };
  const workbench = () => {
    setCovered(false);
    setPicker(false);
    setOperation(undefined);
  };
  const cancel = () => {
    attempt.current++;
    setOperation(undefined);
    void cancelPhoneConnect().catch((e: unknown) => setWarning(phoneError(e)));
  };
  const report = (error: unknown) => setWarning(phoneError(error));
  function updateNames(catalog: Catalog) {
    const next = update(catalog);
    const updated = (w: Workspace | null) => {
      if (!w) return null;
      const entry = next.entries.find((e) => sameRoute(e, w));
      if (!entry || (entry.hostName === w.hostName && entry.via === w.via)) return w;
      return { ...w, hostName: entry.hostName, via: entry.via };
    };
    for (const view of windows.live.values()) view.workspace = updated(view.workspace) ?? view.workspace;
    useActiveWorkspace.setState((s) => ({ current: updated(s.current), previous: updated(s.previous) }));
  }
  const refresh = async (session: PhoneSession, host: PhoneHost) => {
    const id = ++refreshId.current;
    const projects = await listProjects(host, session);
    if (id === refreshId.current && history.current.hosts.some((h) => h.id === session.id)) {
      updateNames(refreshProjects(history.current, session, projects, new Set(windows.live.keys())));
    }
  };
  const hostFor = (id: string) => history.current.hosts.find((host) => host.id === id);
  async function connectSaved(hostId: string, id: number) {
    try {
      return await phoneConnect(hostId);
    } catch (error) {
      const host = hostFor(hostId);
      if (id !== attempt.current || !host?.host || host.transport !== "ssh" || !serverStopped(error)) throw error;
      const start = await confirm({
        title: host.name,
        message: tx("The server is stopped. Start the installed OpenIDEA server for this user?"),
        ok: tx("Start Server and Connect"),
      });
      if (id !== attempt.current) return;
      if (!start) {
        setOperation(undefined);
        return;
      }
      return phoneConnect(hostId, true);
    }
  }
  const selectHost = async (host: PhoneHost, kind: HostScreen["kind"] = "projects", connected?: PhoneSession) => {
    const id = ++attempt.current;
    const request = { message: tx`Connecting to ${host.name}…`, host, retry: () => void selectHost(host, kind) };
    setOperation(request);
    try {
      if (!navigator.onLine) throw new Error(tx("Server disconnected"));
      const session = connected ?? (await connectSaved(host.id, id));
      if (!session || id !== attempt.current) return;
      if (session.id !== host.id) throw new Error(tx("The host identity changed."));
      if (kind === "via" && !isPairedDesktop(session))
        throw new Error(tx("Pair a desktop over P2P to open its remote projects."));
      await syncStatus();
      if (id !== attempt.current) return;
      const target = hostFor(session.id);
      if (!target) throw new Error(tx("This connection is no longer saved."));
      if (kind === "folder" && !session.commands.includes("host_list_dir"))
        throw new Error(tx("Update OpenIDEA on this host to browse folders."));
      if (kind !== "folder") await refresh(session, target);
      if (id !== attempt.current) return;
      setScreen({ kind, host: { ...target, home: session.home }, session });
      setOperation(undefined);
      setCovered(true);
    } catch (e) {
      if (id === attempt.current) setOperation({ ...request, error: phoneError(e) });
    }
  };
  const paired = (session: PhoneSession) => {
    void selectHost(
      { id: session.id, name: session.desktop, host: session.host, transport: session.transport },
      "projects",
      session,
    );
  };
  const grant = async (w: Workspace) => {
    const id = ++attempt.current;
    const request = { message: tx`Connecting to ${w.hostName}…`, retry: () => void grant(w) };
    setOperation(request);
    try {
      const via = await phoneConnect(w.hostId);
      if (id !== attempt.current) return;
      if (via.id !== w.hostId || !isPairedDesktop(via) || !via.commands.includes("mobile_host_allow"))
        throw new Error(tx("Update the desktop to authorize a direct connection."));
      const key = await allowHost(via, w.path, w.hostName);
      if (id !== attempt.current) return;
      await syncStatus();
      if (id !== attempt.current) return;
      const host = hostFor(key);
      if (!host) throw new Error(tx("This connection is no longer saved."));
      await selectHost(host);
    } catch (e) {
      if (id === attempt.current) setOperation({ ...request, error: phoneError(e) });
    }
  };

  function focus(target?: Target) {
    if (target) {
      useActiveWorkspace.setState({ target });
      setMobilePage("agents");
    }
    workbench();
  }

  /** The old workbench remains mounted and routed until a distinct backend window has opened successfully. */
  async function open(w: Workspace, target?: Target): Promise<boolean> {
    const old = windows.current;
    if (old && sameRoute(w, old.workspace) && !usePhoneRecovery.getState().current) {
      focus(target);
      return true;
    }
    const id = ++attempt.current;
    const request = {
      message: tx`Opening ${w.name} on ${w.hostName}…`,
      retry: () => void open(w, target),
      host: hostFor(w.hostId),
    };
    setPicker(false);
    if (old) setCovered(false);
    setOperation(request);
    let candidate: PhoneWindow | undefined;
    let prepared = false;
    let committed = false;
    const before = useActiveWorkspace.getState();
    try {
      if (!navigator.onLine || usePhoneRecovery.getState().current) throw new Error(tx("Server disconnected"));
      const session =
        screen.kind === "projects" && !screen.offline && screen.session.id === w.hostId
          ? screen.session
          : await connectSaved(w.hostId, id);
      if (!session || id !== attempt.current) return false;
      if (session.id !== w.hostId || !hostFor(w.hostId)) throw new Error(tx("The host identity changed."));
      staging.current = { id, connection: session.connection };
      candidate = await windows.stage(history.current, session, w);
      if (id !== attempt.current || windows.current !== old) return false;
      const { workspace, project, session: next, identity } = candidate;
      const split =
        w.key !== workspace.key &&
        history.current.entries.some((entry) => entry.key === w.key && entry.identity && entry.identity !== identity);
      if (split && target)
        throw new Error(tx("This route reaches a different backend. The current project is still open."));
      if (old) {
        prepared = await confirmLeaveProject(false);
        if (!prepared || id !== attempt.current || windows.current !== old) return false;
      }
      if (!workspace.via && next.commands.includes("mobile_retain_project"))
        await invokeOn(next, "mobile_retain_project");
      if (id !== attempt.current || windows.current !== old) return false;
      staging.current = null;
      if (old) {
        setOperation(undefined);
        windows.park();
        useProject.setState({ project: null, lightEdit: false });
      } else {
        // Keep the picker visible but inert once the handoff can no longer be cancelled.
        setOperation({ ...request, initializing: true });
      }
      // Route initial workbench calls to the candidate. Don't retire an alternate route
      // or persist the new Resume target until workbench initialization has succeeded.
      windows.current = candidate;
      const prev = before.current?.key === workspace.key ? before.previous : before.current;
      useActiveWorkspace.setState({ current: workspace, previous: prev, viewingTask: null, target: null });
      rememberPhoneProject(workspace.path);
      routeToDesktop(next);
      const navigation = windows.live.get(workspace.key)?.navigation ?? candidate.navigation;
      const page = target ? "agents" : navigation.page;
      useMobileShell.setState(target ? { ...navigation, page, returnTo: null, pushed: null } : navigation, true);
      await onOpened(project);
      if (id !== attempt.current || windows.current !== candidate) return false;
      if (w.key !== workspace.key && !split) moveInboxWorkspace(w.key, workspace);
      windows.activate(candidate);
      committed = true;
      let saved = history.current;
      if (old)
        saved = {
          ...saved,
          entries: saved.entries.map((entry) =>
            sameRoute(entry, old.workspace) ? { ...entry, page: old.navigation.page } : entry,
          ),
        };
      const nextCatalog = update(rememberOpen(saved, workspace, page));
      if (split && !nextCatalog.entries.some((entry) => entry.key === w.key)) forgetInboxWorkspace(w.key);
      setScreen({ kind: "home" });
      focus(target ?? (page === "agents" && candidate.task ? { task: candidate.task } : undefined));
      // Resume skips the host picker, so cached names may predate the desktop's name lookup.
      const host = hostFor(session.id);
      if (host && !host.connected && session.commands.includes("mobile_host_names"))
        void refresh(session, host).catch(report);
      void syncStatus().catch(report);
      return true;
    } catch (e) {
      if (!committed && candidate && windows.current === candidate) {
        clearCurrent();
        windows.current = old;
        if (old) {
          useActiveWorkspace.setState(before, true);
          rememberPhoneProject(old.workspace.path);
          routeToDesktop(old.session);
          useMobileShell.setState(old.navigation, true);
          useProject.setState({ project: old.project, settings: old.project.settings });
        } else setScreen({ kind: "home" });
      }
      if (id === attempt.current) setOperation({ ...request, error: phoneError(e) });
      return false;
    } finally {
      if (staging.current?.id === id) staging.current = null;
      if (!committed) {
        if (candidate && windows.live.get(candidate.workspace.key) !== candidate) windows.discard(candidate.session);
        if (prepared) maybeEditorService()?.cancelClose?.();
        if (id === attempt.current) setOperation((state) => (state?.error ? state : undefined));
      }
    }
  }

  const clearCurrent = () => {
    useProject.setState({ project: null, lightEdit: false });
    useActiveWorkspace.setState({ current: null, viewingTask: null, target: null, previous: null });
    forgetPhoneProject();
    detachPhoneRoute();
  };
  const close = async (workspace: Workspace, session: PhoneSession) => {
    const active = windows.current;
    const live = windows.live.get(workspace.key);
    const view = live && sameRoute(live.workspace, workspace) ? live : undefined;
    const desktop = session.commands.includes("mobile_close_project");
    const name = workspace.name;
    const result = await ask({
      title: tx`Close Project '${name}'?`,
      icon: "warning",
      presentation: "message",
      body: desktop
        ? tx(
            "This also closes the project on the computer and saves changes. Processes stop and agent tasks pause when the last view closes.",
          )
        : tx("Close this phone’s project view? Work may stop if this is the last view."),
      buttons: [{ id: "close", label: tx("Close Project"), primary: true }],
    });
    if (result.button !== "close" || windows.current !== active) return;
    try {
      if (view && active === view && !(await confirmLeaveProject(false, desktop))) return;
      if (windows.current !== active) return;
      if (desktop) await closeOnDesktop(workspace.path, session);
      if (view) {
        await detachView(view.session);
        windows.remove(view);
        if (active === view) clearCurrent();
      }
      const c = history.current;
      update({ ...c, entries: c.entries.map((e) => (e.key === workspace.key ? { ...e, open: false } : e)) });
      if (view && active === view) home();
    } catch (e) {
      maybeEditorService()?.cancelClose?.();
      await showError(tx("Close Project"), phoneError(e));
    }
  };
  const forget = async (host: PhoneHost) => {
    const current = windows.current;
    const revoke = host.host && host.transport === "iroh" && host.connected && navigator.onLine;
    const how =
      host.transport === "ssh"
        ? tx("Remove the phone’s public key on the host to revoke SSH access.")
        : host.host
          ? tx("To revoke access separately, run openidea-server devices revoke on the server.")
          : tx("Remove this phone in Mobile Pairing on the desktop to revoke access.");
    const result = await ask({
      title: tx`Forget ${host.name} on this phone?`,
      presentation: "message",
      icon: "warning",
      body: (
        <>
          {tx(
            "Remove the saved connection, projects, pins and Inbox items from this phone. Files on the host won’t be deleted.",
          )}
          <br />
          <br />
          {how}
        </>
      ),
      checkbox: revoke ? tx("Also ask the server to revoke this phone") : undefined,
      buttons: [
        { id: "cancel", label: tx("Cancel"), primary: true },
        { id: "forget", label: tx("Forget") },
      ],
    });
    if (result.button !== "forget" || windows.current !== current) return;
    const active = current?.workspace.hostId === host.id;
    const id = ++attempt.current;
    try {
      if (active && !(await confirmLeaveProject(false))) return;
      if (id !== attempt.current || windows.current !== current) return;
      const acknowledged = await phoneForget(host.id, !!revoke && result.checked);
      if (active) clearCurrent();
      for (const view of windows.live.values()) if (view.workspace.hostId === host.id) windows.remove(view);
      if (useActiveWorkspace.getState().previous?.hostId === host.id) useActiveWorkspace.setState({ previous: null });
      forgetInboxHost(host.id);
      const next = update(forgetHost(history.current, host.id));
      if (result.checked && !acknowledged) setWarning(tx`Access revocation was not confirmed. ${how}`);
      if (next.hosts.length) home("hosts");
      else {
        setScreen({ kind: "add" });
        setOperation(undefined);
      }
    } catch (error) {
      maybeEditorService()?.cancelClose?.();
      report(error);
      await syncStatus().catch(report);
    }
  };
  const changeEntry = (w: Workspace, remove = false) => {
    const c = history.current;
    update({
      ...c,
      entries: c.entries.map((e) => (e.key !== w.key ? e : { ...e, pinned: !remove && !w.pinned, hidden: remove })),
    });
    if (remove && !windows.live.has(w.key)) forgetInboxWorkspace(w.key);
  };
  const rename = (host: PhoneHost, name: string) => {
    updateNames(renameHost(history.current, host, name));
  };

  const disconnected = useEffectEvent((connection?: number, takenOver = false, view?: number) => {
    const active = windows.current;
    if (connection !== undefined) {
      if (view === undefined) {
        void syncStatus().catch(report);
        if (staging.current?.id === attempt.current && staging.current.connection === connection) {
          staging.current = null;
          attempt.current++;
          setOperation((request) => request && { ...request, error: tx("Server disconnected") });
        }
      }
      for (const w of windows.live.values()) {
        if (w !== active && isWindow(w, connection, view ?? null)) windows.remove(w);
      }
      if (
        (screen.kind === "projects" || screen.kind === "folder" || screen.kind === "via") &&
        screen.session.connection === connection &&
        view === undefined
      )
        setScreen({ ...screen, kind: "projects", offline: true });
      if (!active || !isWindow(active, connection, view ?? null)) return;
    }
    if (usePhoneRecovery.getState().current) {
      recovery.current?.lost(takenOver);
      return;
    }
    attempt.current++;
    setOperation(undefined);
    if (!active) {
      if (screen.kind === "projects") setScreen({ ...screen, offline: true });
      return;
    }
    for (const parked of windows.live.values()) {
      if (parked !== active && parked.session.connection === active.session.connection) windows.remove(parked);
    }
    active.stop?.();
    recovery.current = recoverPhone(
      active.session,
      active.workspace.path,
      (restored) => {
        windows.live.delete(active.workspace.key);
        windows.activate({ ...active, session: restored, stop: undefined });
        void syncStatus().catch(report);
      },
      () => {
        windows.remove(active);
        clearCurrent();
        home();
      },
      takenOver,
    );
  });
  const resumeConnection = useEffectEvent(async () => {
    if (document.hidden || usePhoneRecovery.getState().current) return;
    if (!navigator.onLine) return disconnected();
    const id = attempt.current;
    const status = await syncStatus();
    if (id !== attempt.current) return;
    const connections = new Set([...status.desktops, ...status.hosts].map((h) => h.connection));
    for (const view of windows.live.values()) {
      if (!connections.has(view.session.connection)) disconnected(view.session.connection);
    }
  });
  const changed = useEffectEvent((connection: number) => {
    if (screen.kind === "projects" && !screen.offline && screen.session.connection === connection)
      void refresh(screen.session, screen.host).catch(report);
    else if ((covered || picker) && windows.current?.session.connection === connection) {
      const host = hostFor(windows.current.session.id);
      if (host) void refresh(windows.current.session, host).catch(report);
    }
  });
  const dispatch = useEffectEvent(({ connection, view, event }: PhoneEvent) => {
    if (windows.current && isWindow(windows.current, connection, view)) emitLocalIdeEvent(event);
    else if (event.type === "remoteConnectionLost" && view !== null) disconnected(connection, event.takenOver, view);
  });
  const initialize = useEffectEvent((status: PhoneStatus) => {
    let initial = emptyCatalog();
    try {
      initial = loadCatalog();
    } catch (e) {
      report(e);
    }
    const { hosts, entries } = update(withHosts(initial, status));
    if (entries.length < initial.entries.length) {
      // A retired route may share an Inbox with a still-supported route to the same project.
      const retained = new Set(entries.map((entry) => entry.key));
      for (const entry of initial.entries) if (!retained.has(entry.key)) forgetInboxWorkspace(entry.key);
    }
    forgetPhoneProject();
    setScreen(hosts.length ? { kind: "home" } : { kind: "add" });
  });
  useEffect(() => {
    let live = true;
    const invalidate = () => {
      attempt.current++;
      statusId.current++;
      refreshId.current++;
      recovery.current?.stop();
    };
    void phoneStatus().then(
      (status) => {
        if (live) initialize(status);
      },
      (error: unknown) => {
        if (live) {
          report(error);
          setScreen({ kind: "home" });
        }
      },
    );
    const loss = listen<number>("phone://disconnected", ({ payload }) => {
      if (live) disconnected(payload);
    });
    const events = listen<PhoneEvent>("phone://event", ({ payload }) => {
      if (live) dispatch(payload);
    });
    const offRemote = onIdeEvent("remoteConnectionLost", (e) =>
      disconnected(windows.current?.session.connection, e.takenOver, windows.current?.session.view),
    );
    const changes = onPhoneProjectsChanged(changed);
    const offline = () => disconnected();
    const check = () => void resumeConnection().catch(report);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", check);
    return () => {
      live = false;
      invalidate();
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", check);
      changes();
      offRemote();
      void loss.then((stop) => stop());
      void events.then((stop) => stop());
      windows.clear();
    };
  }, [windows]);

  const showPicker = useEffectEvent(async () => {
    const recovering = usePhoneRecovery.getState().current;
    if (recovering) {
      if (
        maybeEditorService()?.dirtyDocumentIds?.().length &&
        !(await confirm({
          title: tx("Switch Project…"),
          message: tx("Changes made while offline may be lost if you switch projects."),
          ok: tx("Switch Project…"),
          icon: "warning",
        }))
      )
        return;
      recovering.leave();
      return;
    }
    if (windows.current) {
      setPicker(true);
      const { session } = windows.current;
      const host = hostFor(session.id);
      if (host) void refresh(session, host).catch(report);
    } else home();
  });
  const closeActive = useEffectEvent(async (arg?: unknown) => {
    const active = windows.current;
    if (!active) return;
    const w =
      arg && typeof arg === "object" && "path" in arg
        ? history.current.entries.find((e) => e.hostId === active.session.id && e.path === arg.path)
        : active.workspace;
    if (w) {
      setPicker(false);
      await close(w, active.session);
    }
  });
  const previousProject = useEffectEvent(() => {
    if (previous) void open(previous);
  });
  const openPath = useEffectEvent(async (path: string) => {
    const active = windows.current;
    const host = active && hostFor(active.session.id);
    if (!host) return false;
    return open(
      history.current.entries.find((entry) => entry.hostId === host.id && entry.path === path) ?? projectAt(host, path),
    );
  });
  useEffect(() => {
    const actions = registerActions([
      {
        id: "phone.reconnect",
        title: "Reconnect",
        category: "File",
        hidden: true,
        run: () => usePhoneRecovery.getState().current?.retry(),
      },
      {
        id: "phone.projectsAndConnections",
        title: "Switch Project…",
        category: "File",
        icon: "remote",
        run: () => showPicker(),
      },
      { id: "phone.previousWorkspace", title: "Previous Workspace", category: "File", run: () => previousProject() },
      { id: "phone.inbox", title: "Inbox", category: "File", icon: "bell", run: () => home("inbox") },
      {
        id: "phone.closeProject",
        title: "Close Project",
        category: "File",
        icon: "close",
        hidden: true,
        run: ({ arg }) => closeActive(arg),
      },
    ]);
    const off = registerPhoneOpener(openPath);
    return () => {
      off();
      actions();
    };
  }, []);

  function back() {
    if (operation) {
      cancel();
      return;
    }
    if (screen.kind === "folder" || (screen.kind === "projects" && screen.paths)) {
      setScreen({ ...screen, kind: screen.paths ? "via" : "projects", paths: undefined });
    } else if (screen.kind === "via") setScreen({ kind: "add", through: true });
    else if (screen.kind === "home" && current) workbench();
    else home("hosts");
  }
  const onBack = useEffectEvent(() => {
    if (!showing) return false;
    if (isPopupOpen()) return backFromPopup();
    if (operation?.initializing) return true;
    if (screen.kind === "add") {
      const up = gate.current?.querySelector<HTMLButtonElement>("[data-back]");
      if (!up) return false;
      up.click();
    } else back();
    return true;
  });
  useEffect(() => {
    if (!showing) return;
    const android = (e: Event) => {
      if (!e.defaultPrevented && onBack()) e.preventDefault();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && onBack()) e.preventDefault();
    };
    window.addEventListener("openidea:android-back", android);
    window.addEventListener("keydown", key);
    const swipe =
      isIOSDevice() && !operation?.initializing && gate.current
        ? installSwipe(gate.current, {
            axis: "x",
            accept: (touch, event) =>
              touch.clientX <= 24 && !isPopupOpen() && !(event.target as Element).closest("input,textarea,select,nav"),
            target: () => gate.current,
            complete: onBack,
          })
        : undefined;
    return () => {
      swipe?.();
      window.removeEventListener("openidea:android-back", android);
      window.removeEventListener("keydown", key);
    };
  }, [showing, operation?.initializing]);

  const entries = catalog.entries.filter((e) => !e.hidden || windows.live.has(e.key));
  const alerts = <PhoneInbox workspaces={entries} onOpen={open} />;
  const picking =
    screen.kind === "projects" || screen.kind === "via"
      ? catalog.entries.filter((e) => e.hostId === screen.host.id)
      : [];
  const count = pending();
  const notice = operation ? (
    <div className={styles.notice} role={operation.error ? "alert" : "status"}>
      {!operation.error && <Spinner />}
      <span>{operation.error ?? operation.message}</span>
      {operation.error ? (
        <div className={styles.actions}>
          {operation.host && showing && (
            <Button variant="ghost" onClick={() => operation.host && void forget(operation.host)}>
              <T>Forget on This Phone…</T>
            </Button>
          )}
          <Button onClick={visible ? () => setOperation(undefined) : workbench}>
            {visible ? <T>Back</T> : <T>Keep Working</T>}
          </Button>
          <Button variant="primary" onClick={operation.retry}>
            <T>Retry</T>
          </Button>
        </div>
      ) : (
        <Button onClick={cancel} disabled={operation.initializing}>
          <T>Cancel</T>
        </Button>
      )}
    </div>
  ) : warning ? (
    <div className={styles.notice} role="alert">
      {warning}
      <IconButton icon="close" title="Close" onClick={() => setWarning("")} />
    </div>
  ) : null;
  const relayed = catalog.hosts.find((h) => h.id === current?.hostId)?.relayed;
  const widget = useMemo(() => {
    if (!current) return null;
    const kind = transportOf(current);
    const transport =
      kind === "iroh" && !current.via && relayed !== undefined
        ? relayed
          ? t("P2P (Relay)")
          : t("P2P (Direct)")
        : transportName(kind);
    const detail = `${current.hostName} · ${transport}${current.via ? t` via ${current.via}` : ""}`;
    return (
      <button
        className={styles.widget}
        aria-haspopup="dialog"
        aria-expanded={picker}
        aria-label={`${current.name} · ${detail}`}
        aria-description={t("Switch Project…")}
        title={detail}
        onClick={() => void executeAction("phone.projectsAndConnections")}
      >
        <ProjectBadge name={current.name} path={badgeLocation(current)} />
        <span data-phone-project-text="">
          <strong>
            <span>{current.name}</span>
            <Icon name="chevron-down" size={14} />
          </strong>
          <small>{workspaceLabel(current)}</small>
        </span>
      </button>
    );
  }, [current, picker, relayed, t]);
  const bell = useMemo(
    () => (
      <button
        className={styles.bell}
        title={t("Inbox")}
        aria-label={count === 1 ? t("Inbox, 1 needs input") : t`Inbox, ${count} need input`}
        onClick={() => void executeAction("phone.inbox")}
      >
        <Icon name="bell" size={20} />
        {count > 0 && <span>{count}</span>}
      </button>
    ),
    [t, count],
  );
  const notices = !showing && (notice ?? <PhoneInboxBanner workspaces={entries} onOpen={open} />);
  return (
    <>
      {showing && (
        <div ref={gate} className={styles.gate} data-phone-bar-surface="">
          {visible && <MessagesHost />}
          {notice}
          <div className={styles.screen} inert={operation?.initializing}>
            {screen.kind === "loading" && <PhoneBrand loading />}
            {screen.kind === "home" && (
              <WorkspaceHome
                key={screen.tab}
                hosts={catalog.hosts}
                workspaces={workspaces}
                resume={resume}
                onConnect={(host) => void selectHost(host)}
                onFolder={(host) => void selectHost(host, "folder")}
                onForget={forget}
                onOpen={open}
                onPin={(w) => changeEntry(w)}
                onRemove={(w) => changeEntry(w, true)}
                onAllow={grant}
                onAdd={() => setScreen({ kind: "add" })}
                onRename={rename}
                onAlerts={(host) => setScreen({ kind: "alerts", host })}
                initialTab={screen.tab}
                onBack={current && !visible ? workbench : undefined}
                inbox={alerts}
                pending={pending}
              />
            )}
            {screen.kind === "alerts" && (
              <PhoneInbox workspaces={entries} onOpen={open} onBack={() => home("hosts")} settingsHost={screen.host} />
            )}
            {screen.kind === "add" && (
              <AddConnection
                hosts={catalog.hosts}
                initial={screen.through ? "via" : undefined}
                onCancel={catalog.hosts.length ? () => home("hosts") : undefined}
                onConnected={paired}
                onThrough={(host) => void selectHost(host, "via")}
              />
            )}
            {screen.kind === "projects" && (
              <HostProjects
                host={screen.host}
                session={screen.session}
                offline={!!screen.offline}
                projects={picking.filter((w) => !screen.paths || screen.paths.includes(w.path))}
                via={screen.paths ? picking.find((w) => screen.paths?.includes(w.path))?.hostName : undefined}
                onBack={back}
                onOpen={open}
                onAllow={grant}
                onRefresh={() => void selectHost(screen.host)}
                onFolder={() => setScreen({ ...screen, kind: "folder" })}
                onForget={() => void forget(screen.host)}
                onPin={(w) => changeEntry(w)}
                onRemove={(w) => changeEntry(w, true)}
                onClose={(w) => void close(w, screen.session)}
                pending={pending}
              />
            )}
            {screen.kind === "via" && (
              <ThroughDesktop
                host={screen.host}
                projects={picking}
                onSelect={(paths) => setScreen({ ...screen, kind: "projects", paths })}
                onBack={back}
              />
            )}
            {screen.kind === "folder" && (
              <FolderBrowser
                host={screen.host}
                session={screen.session}
                onBack={back}
                onSelect={(path) => void open(projectAt(screen.host, path))}
              />
            )}
          </div>
        </div>
      )}
      {picker && current && (
        <WorkspacePicker
          workspaces={workspaces}
          current={current}
          previous={previous ?? undefined}
          inboxCount={count}
          onSelect={open}
          onHome={home}
          onCloseProject={() => void executeAction("phone.closeProject")}
          onDismiss={() => setPicker(false)}
        />
      )}
      {children && (
        <PhoneFrame covered={showing} project={widget} inbox={bell} notices={notices}>
          {children}
        </PhoneFrame>
      )}
    </>
  );
}

function PhoneFrame({
  covered,
  project,
  inbox,
  notices,
  children,
}: {
  covered: boolean;
  project: ReactNode;
  inbox: ReactNode;
  notices: ReactNode;
  children: ReactNode;
}) {
  const controls = useMemo(() => ({ covered, project, inbox, notices }), [covered, project, inbox, notices]);
  return (
    <PhoneControls.Provider value={controls}>
      <div className={styles.workbench} inert={covered}>
        {children}
      </div>
    </PhoneControls.Provider>
  );
}
