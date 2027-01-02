import { confirmProjectTrust } from "./projectTrust";
/**
 * Remote development: in a window whose project lives on another machine, the
 * commands that machine's `openidea-server` answers are routed to it (through
 * the `remote_invoke` command) instead of running locally. Routing happens below
 * the generated bindings, so features call `commands.*` as usual.
 */
import { Channel, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { invokeLocal, setInvokeRoute, type InvokeRoute } from "./tauriCore";
import { create } from "zustand";
import {
  call,
  commands,
  IpcError,
  isCancelled,
  isErrorKind,
  isTauri,
  type ChannelFrame,
  type IrohLinkInfo,
  type RemoteProgress,
  type RemoteProject,
  type RemoteSession,
  type RemoteStage,
  type RemoteTarget,
  type RemoteUpgradeResult,
} from "./ipc";
import { isClientSetting, overlayClientSettings } from "./clientSettings";
import type { Settings } from "./ipc";
import { usePlatform } from "./platformInfo";
import { basename, useProject } from "./project";
import { useActiveWorkspace } from "./phoneWorkspace";

interface RemoteState {
  session: RemoteSession | null;
  /** The host the connection was lost to (the window's project is unreachable), else null. */
  lost: string | null;
  takenOver: boolean;
  /** A reconnection to the lost host is in progress. */
  reconnecting: boolean;
  /** Live iroh P2P transport diagnostics for this window's active connection (null when non-iroh or unknown). */
  irohLink: IrohLinkInfo | null;
}

export const useRemote = create<RemoteState>(() => ({
  session: null,
  lost: null,
  takenOver: false,
  reconnecting: false,
  irohLink: null,
}));

let routed = new Set<string>();
let nextChannel = 1;
const BUILD_MODEL_COMMANDS = new Set(["build_model", "build_sync", "gradle_link_projects", "gradle_unlink_projects"]);

/**
 * The arguments with each `Channel` replaced by `{ $channel: id }`, and the
 * channels by id (their values come back tagged with the id). The channels'
 * own Tauri callbacks are released: their values arrive through `remote_invoke`'s
 * channel instead.
 */
export function encodeArgs(args: unknown): { json: string; channels: Map<number, Channel<unknown>> } {
  const channels = new Map<number, Channel<unknown>>();
  const runtime = "__TAURI_INTERNALS__" in window ? window.__TAURI_INTERNALS__ : undefined;
  const release = (id: number) => {
    if (
      runtime &&
      typeof runtime === "object" &&
      "unregisterCallback" in runtime &&
      typeof runtime.unregisterCallback === "function"
    )
      runtime.unregisterCallback(id);
  };
  const plain: Record<string, unknown> = {};
  if (args && typeof args === "object") {
    for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
      if (v instanceof Channel) {
        const id = nextChannel++;
        channels.set(id, v as Channel<unknown>);
        release(v.id);
        plain[k] = { $channel: id };
      } else {
        plain[k] = v;
      }
    }
  }
  return { json: JSON.stringify(plain), channels };
}

/** Runs `cmd` on a server through the desktop command `via`, which takes `target` too. */
async function invokeVia(
  via: string,
  target: Record<string, unknown>,
  cmd: string,
  args?: InvokeArgs,
  options?: InvokeOptions,
) {
  const { json, channels } = encodeArgs(args);
  const onChannel = new Channel<ChannelFrame>();
  onChannel.onmessage = (frame) => channels.get(frame.id)?.onmessage(JSON.parse(frame.data));
  return JSON.parse(await invokeLocal<string>(via, { ...target, cmd, args: json, onChannel }, options));
}

/** Keep in step with `NEW_PROJECT_COMMANDS` in `remote_dev.rs`. */
const NEW_PROJECT_COMMANDS = new Set([
  "cancel_request",
  "scaffold_catalog",
  "scaffold_create",
  "scaffold_free_name",
  "scaffold_options",
  "scaffold_requirements",
  "scaffold_target_taken",
  "sdk_detect",
]);

/**
 * Runs the New Project window's commands on its SSH or WSL host, or on this machine again
 * (`null`). Only for that window: it has no remote session whose route this would replace.
 */
export function routeNewProject(target: RemoteTarget | null) {
  setInvokeRoute(
    target === null
      ? null
      : (cmd, args, options) =>
          NEW_PROJECT_COMMANDS.has(cmd) ? invokeVia("remote_new_project_invoke", { target }, cmd, args, options) : null,
  );
}

export async function remoteInvoke<T = unknown>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  const value = await invokeVia("remote_invoke", {}, cmd, args, options);
  // Released servers predating independent Gradle builds return a single build.
  if (BUILD_MODEL_COMMANDS.has(cmd) && value?.gradle && !Array.isArray(value.gradle)) {
    value.gradle = [value.gradle];
  }
  return value;
}

function isMcpServerSetting(key: string): boolean {
  return key === "mcpServer" || key.startsWith("mcpServer.");
}

/**
 * Where a command of a remote window runs. Local always: opening a project (a
 * local folder; leaving the remote one) and closing it (that drops the
 * connection, not the backend). Client UI settings stay local.
 * Host-specific service settings apply to the remote host only;
 * other global tooling settings apply on both sides.
 */
export function remoteRouting(cmd: string, args: InvokeArgs | undefined, served: ReadonlySet<string>) {
  const key = (args as { key?: string } | undefined)?.key ?? "";
  // Remote Development, the container engine and the host's own SSH configurations belong to the host. So do
  // deployment servers, which refer to its paths and saved credentials: its lists cannot replace the client's.
  if (
    cmd === "settings_set" &&
    (["deployment.servers", "deployment.groups", "deployment.defaultServer", "deployment.defaultScope"].includes(key) ||
      ["remoteDevelopment", "docker", "ssh"].some((k) => key === k || key.startsWith(k + ".")))
  )
    return "remote";
  if (cmd === "system_font_families") return "local";
  if (cmd === "settings_set" && isClientSetting(key)) return "local";
  if (!served.has(cmd) || cmd === "open_project" || cmd === "close_project") return "local";
  if (cmd === "settings_set" && isMcpServerSetting(key)) {
    return served.has("mcp_server_status") ? "remote" : "local";
  }
  if (cmd === "settings_set" && (args as { scope?: string } | undefined)?.scope === "global") return "both";
  return "remote";
}

/** This machine's own global settings (for desktop SSH configurations even in a remote window). */
export function localGlobalSettings(): Promise<Settings> {
  return isTauri() ? invokeLocal<Settings>("settings_get_global") : commands.settingsGetGlobal();
}

/** All effective settings responses use the same client overlay, including writes and project snapshots. */
async function clientSettings<T extends Settings>(settings: T): Promise<T> {
  return overlayClientSettings(settings, await invokeLocal<Settings>("settings_get_global"));
}

/** Commands that answer with the project and its effective settings. */
const PROJECT_INFO_COMMANDS = new Set(["project_current", "project_rename", "workspace_update"]);

const route: InvokeRoute = (cmd, args, options) => {
  if (cmd === "open_project" || cmd === "light_edit_open") {
    return invokeLocal(cmd, args, options).then((result) => {
      disableRemote();
      return result;
    });
  }
  const destination = remoteRouting(cmd, args, routed);
  if (cmd === "settings_set") {
    const setting = args as { scope: string; key: string; value: string };
    return (async () => {
      if (isClientSetting(setting.key)) {
        await invokeLocal(cmd, { ...setting, scope: "global" }, options);
        return clientSettings((await remoteInvoke("settings_get")) as Settings);
      }
      if (destination === "local") return invokeLocal(cmd, args, options);
      if (destination === "both") await invokeLocal(cmd, args, options);
      return clientSettings((await remoteInvoke(cmd, args, options)) as Settings);
    })();
  }
  if (destination === "local") return null;
  return remoteInvoke(cmd, args, options).then(async (result) => {
    if (cmd === "settings_get" || cmd === "settings_get_global") return clientSettings(result as Settings);
    if (PROJECT_INFO_COMMANDS.has(cmd) && result) {
      const project = result as { settings: Settings };
      return { ...project, settings: await clientSettings(project.settings) };
    }
    return result;
  });
};

function routeRemote(served: string[]) {
  routed = new Set(served);
  setInvokeRoute(route);
}

/**
 * Routes `session.commands` to the server from now on: the commands this build's
 * server answers, as the desktop backend knows them (not as the server reports them).
 */
export function enableRemote(session: RemoteSession) {
  routeRemote(session.commands);
  const takenOver = session.takenOver === true;
  const prevLink = useRemote.getState().irohLink;
  const irohLink =
    !takenOver && session.target.kind === "iroh" && prevLink?.hostId === session.target.host ? prevLink : null;
  useRemote.setState({ session, lost: takenOver ? session.host : null, takenOver, reconnecting: false, irohLink });
}

export function disableRemote() {
  routed = new Set();
  setInvokeRoute(null);
  useRemote.setState({ session: null, lost: null, takenOver: false, reconnecting: false, irohLink: null });
}

export function isRemoteWindow(): boolean {
  return useRemote.getState().session !== null;
}

/** Whether `path` is the project folder of this window's remote session. */
export function isRemoteRoot(path: string): boolean {
  return useRemote.getState().session?.root === path;
}

/** The OS this window's commands run on: the remote server's, else this desktop's (`usePlatform`). */
export function hostOs(): string {
  return useRemote.getState().session?.os ?? usePlatform.getState().os;
}

/** Re-attaches after a reload (the backend keeps the connection per window). */
export async function restoreRemote(): Promise<RemoteSession | null> {
  if (!isTauri()) return null;
  const session = await commands.remoteCurrent().catch(() => null);
  if (session) enableRemote(session);
  return session;
}

/** Where the connection in progress is, and to which location (`null`: none). */
export const useRemoteProgress = create<{ progress: RemoteProgress | null; location: string | null }>(() => ({
  progress: null,
  location: null,
}));

/** What the window is waiting for at each stage of connecting to a remote host. */
export function remoteStageLabel(stage: RemoteStage): string {
  switch (stage) {
    case "connecting":
      return "Connecting to the host…";
    case "container":
      return "Starting the dev container…";
    case "checking":
      return "Checking the IDE backend on the host…";
    case "downloading":
      return "Downloading the IDE backend…";
    case "uploading":
      return "Installing the IDE backend on the host…";
    case "starting":
      return "Starting the IDE backend…";
    case "opening":
      return "Opening the project…";
  }
}

const cancelListeners = new Set<() => void>();

/** Runs `listener` whenever an in-flight remote connection is cancelled via {@link cancelRemoteConnect}. */
export function onRemoteConnectCancel(listener: () => void): () => void {
  cancelListeners.add(listener);
  return () => {
    cancelListeners.delete(listener);
  };
}

/** Cancels any in-flight remote connection in this window. */
export function cancelRemoteConnect(): void {
  const { location } = useRemoteProgress.getState();
  if (!location) return;
  // When replacing an already-open remote project in This Window, keep its active session alive
  // and only invalidate the in-flight connect attempt on the backend.
  const keepExisting = !!useProject.getState().project && isRemoteWindow() && !attachingRemote;
  if (!keepExisting && isRemoteWindow()) disableRemote();
  useRemoteProgress.setState({ progress: null, location: null });
  useProject.setState((s) => (s.openingPath === location || s.opening ? { opening: false, openingPath: null } : s));
  for (const listener of cancelListeners) listener();
  if (isTauri()) {
    const stop = keepExisting ? commands.remoteCancelConnect() : commands.remoteDisconnect();
    void stop.catch(() => {});
  }
}

/** Routes this window to the server `remoteConnect` answered with and shows its project. */
async function attachRemote(
  r: RemoteProject,
  path: string,
  guard?: {
    isCurrent: () => boolean;
    isSuperseded: () => boolean;
    previousSession: RemoteSession | null;
    /** The session being reattached: a failure leaves the window on it, lost, to be tried again. */
    reattaching?: RemoteSession;
  },
): Promise<void> {
  const checkCurrent = () => {
    if (!guard || guard.isCurrent()) return;
    throw new IpcError({ kind: "cancelled", message: "Remote connection cancelled" });
  };
  checkCurrent();
  attachingRemote = true;
  const session: RemoteSession = {
    target: r.target,
    root: r.root,
    host: r.host,
    os: r.os,
    commands: r.commands,
    idlePolicy: r.idlePolicy,
    serverMismatch: r.serverMismatch,
  };
  // The window keeps its state (lost, with its project shown) until the project is there again.
  const reopening = guard?.reattaching !== undefined && !switchingTransport;
  try {
    if (reopening) routeRemote(session.commands);
    else enableRemote(session);
    if (takeLegacyRemoteTrust(r.target, path, r.host)) {
      const status = await call(commands.projectTrustStatus(r.root));
      checkCurrent();
      if (!status.decided) await call(commands.projectTrustSet(r.root, true, false));
      checkCurrent();
      if (!(await call(commands.remoteTrustStatus())).decided) await call(commands.remoteTrustSet(true, false));
      checkCurrent();
    }
    await confirmProjectTrust(r.root, "current", false, guard?.isCurrent);
    checkCurrent();
    const current = await commands.projectCurrent();
    checkCurrent();
    if (current) r.project = current;
    r.project.settings = await clientSettings(r.project.settings);
    checkCurrent();
    if (reopening) {
      useProject.setState({ project: null });
      enableRemote(session);
    }
    useProject.setState({ project: r.project, settings: r.project.settings });
    rememberRemote({
      target: r.target,
      path: r.root,
      name: r.project.displayName || r.project.name,
      host: r.host,
      openedAtMs: Date.now(),
    });
  } catch (error) {
    // Once published, a failed trust or project snapshot request must not leave
    // the window routing commands (including close checks) to this server.
    if (guard?.reattaching && guard.isCurrent() && isRemoteWindow() && !isCancelled(error)) {
      useRemote.setState({ session: guard.reattaching, lost: guard.reattaching.host, irohLink: null });
      if (isErrorKind(error, "timedOut") && isTauri()) await commands.remoteDisconnect().catch(() => {});
    } else if (!guard?.isSuperseded()) {
      disableRemote();
      if (guard?.previousSession) {
        useRemote.setState({ session: guard.previousSession, lost: guard.previousSession.host, irohLink: null });
      }
      if (guard && (!guard.isCurrent() || isErrorKind(error, "timedOut"))) {
        if (isTauri()) await commands.remoteDisconnect().catch(() => {});
      } else {
        await commands.closeProject();
      }
    }
    throw error;
  } finally {
    attachingRemote = false;
  }
}

let connectAttempt = 0;
let attachingRemote = false;

let retryOpenPrompt: (() => Promise<boolean>) | null = null;

export function provideRemoteRetryPrompt(value: () => Promise<boolean>): () => void {
  retryOpenPrompt = value;
  return () => {
    if (retryOpenPrompt === value) retryOpenPrompt = null;
  };
}

let backendBusyPrompt: ((target: RemoteTarget) => Promise<boolean>) | null = null;

/** Asks whether to stop another build's backend that still holds the project (#6119). */
export function provideBackendBusyPrompt(value: (target: RemoteTarget) => Promise<boolean>): () => void {
  backendBusyPrompt = value;
  return () => {
    if (backendBusyPrompt === value) backendBusyPrompt = null;
  };
}

type DevContainerTarget = Extract<RemoteTarget, { kind: "devContainer" }>;
/** What to do right before connecting to a dev container: remove the one to rebuild, or nothing. */
export type DevContainerOpening = () => Promise<void>;
type DevContainerPrompt = (target: DevContainerTarget, signal?: AbortSignal) => Promise<DevContainerOpening | null>;

const openAsIs: DevContainerOpening = async () => {};
let devContainerPrompt: DevContainerPrompt | null = null;

/** Asks about a dev container whose configuration changed; `signal` closes the question. */
export function provideDevContainerPrompt(value: DevContainerPrompt): () => void {
  devContainerPrompt = value;
  return () => {
    if (devContainerPrompt === value) devContainerPrompt = null;
  };
}

/** How to open dev container `target`, once the user has answered; `null`: cancelled. */
export async function askDevContainer(
  target: DevContainerTarget,
  signal?: AbortSignal,
): Promise<DevContainerOpening | null> {
  return devContainerPrompt ? devContainerPrompt(target, signal) : openAsIs;
}

/** Connects; when another build's backend still holds the project, stops it once the user agrees. */
async function connectOrReplace(target: RemoteTarget, path: string, onProgress: Channel<RemoteProgress>) {
  try {
    return await call(commands.remoteConnect(target, path, false, false, onProgress));
  } catch (e) {
    const busy = e instanceof IpcError && e.data?.type === "remoteBackendBusy";
    if (!busy || !backendBusyPrompt || !(await backendBusyPrompt(target))) throw e;
    return await call(commands.remoteConnect(target, path, true, false, onProgress));
  }
}

/**
 * Opens `path` of `target` (an SSH host or a WSL distribution) in this window. A dev container's
 * project folder is the one in the container: `path` is then only a label, and `opening` the
 * answer of `askDevContainer` when the caller has asked already.
 */
export async function connectRemote(
  target: RemoteTarget,
  path: string,
  opening?: DevContainerOpening,
): Promise<RemoteProject> {
  const location = remoteLocation(target, path);
  const previousSession = useRemote.getState().session;
  useProject.setState({ opening: true, openingPath: location });
  // Two connects to one location (a double click) share `location`; only the latest attaches.
  const attempt = ++connectAttempt;
  const current = () => attempt === connectAttempt && useRemoteProgress.getState().location === location;
  const isSuperseded = () => attempt !== connectAttempt;
  const onProgress = new Channel<RemoteProgress>();
  onProgress.onmessage = (progress) => {
    if (current()) useRemoteProgress.setState({ progress });
  };
  useRemoteProgress.setState({
    progress: { stage: "connecting", fraction: null },
    location,
  });
  try {
    if (target.kind === "devContainer") {
      const abandoned = new AbortController();
      const off = useRemoteProgress.subscribe(() => !current() && abandoned.abort());
      const prepare = opening ?? (await askDevContainer(target, abandoned.signal).finally(off));
      off();
      if (!prepare || !current()) throw new IpcError({ kind: "cancelled", message: "Remote connection cancelled" });
      await prepare();
      if (!current()) throw new IpcError({ kind: "cancelled", message: "Remote connection cancelled" });
    }
    const r = await connectOrReplace(target, path, onProgress);
    // Another connect replaced this one, or the user cancelled. Disconnecting here
    // would drop the connection that replacement published.
    if (!current()) {
      // If the user cancelled right after the backend published `r` over an existing remote
      // session, `remoteCancelConnect` only bumped the attempt counter — drop `r` and mark the
      // displaced session lost instead of routing the old project's IPC to `r`'s server.
      if (!isSuperseded() && previousSession) {
        if (isTauri()) void commands.remoteDisconnect().catch(() => {});
        routed = new Set();
        setInvokeRoute(null);
        useRemote.setState({
          session: previousSession,
          lost: previousSession.host,
          takenOver: false,
          reconnecting: false,
          irohLink: null,
        });
      }
      throw new IpcError({ kind: "cancelled", message: "Remote connection cancelled" });
    }
    await attachRemote(r, path, { isCurrent: current, isSuperseded, previousSession });
    return r;
  } catch (error) {
    if (!current()) throw new IpcError({ kind: "cancelled", message: "Remote connection cancelled" });
    if (!isErrorKind(error, "timedOut") || !retryOpenPrompt) throw error;
    if ((await retryOpenPrompt()) && current()) return connectRemote(target, path, openAsIs);
    throw new IpcError({ kind: "cancelled", message: "Remote connection cancelled" });
  } finally {
    if (current()) {
      useProject.setState({ opening: false, openingPath: null });
      useRemoteProgress.setState({ progress: null, location: null });
    }
  }
}

const noop = () => {};

type SessionReconnect = { key: string; attempt: number; promise: Promise<void> };

/** The in-flight reconnect, transport switch, or server upgrade for one remote session. */
let sessionReconnect: SessionReconnect | null = null;
let sessionReconnectSerial = 0;

function sessionReconnectKey(session: RemoteSession): string {
  return remoteLocation(session.target, session.root);
}

function sessionReconnectCurrent(attempt: number): boolean {
  return sessionReconnect?.attempt === attempt;
}

function sessionReconnectGuard(attempt: number, session: RemoteSession) {
  return {
    isCurrent: () => sessionReconnectCurrent(attempt),
    isSuperseded: () => !sessionReconnectCurrent(attempt),
    previousSession: null,
    reattaching: session,
  };
}

function abandonIfStale(attempt: number): void {
  if (sessionReconnectCurrent(attempt)) return;
  throw new IpcError({ kind: "cancelled", message: "Remote connection cancelled" });
}

/**
 * One connect at a time per session. A reconnect joins the attempt in flight; an explicit transport
 * switch or upgrade (`join` false) supersedes it and starts once it has settled. A newer session
 * does not let the old attempt finish.
 */
function beginSessionReconnect(
  session: RemoteSession,
  run: (attempt: number) => Promise<void>,
  join = true,
): Promise<void> {
  const key = sessionReconnectKey(session);
  const previous = sessionReconnect?.key === key ? sessionReconnect : null;
  if (previous && join) return previous.promise;
  const attempt = ++sessionReconnectSerial;
  const flight: SessionReconnect = { key, attempt, promise: Promise.resolve() };
  sessionReconnect = flight;
  // The superseded attempt stops at its next check; never connect alongside it.
  const settled = previous ? previous.promise.then(noop, noop) : Promise.resolve();
  flight.promise = settled
    .then(() => run(attempt))
    .finally(() => {
      if (!sessionReconnectCurrent(attempt)) return;
      sessionReconnect = null;
      useRemote.setState({ reconnecting: false });
    });
  useRemote.setState({ reconnecting: true });
  return flight.promise;
}

/**
 * Opens the project again, reattaching to its existing backend if it is still running.
 * Overlapping callers, including a background retry, join this attempt.
 */
export function reconnectRemote(): Promise<void> {
  const session = useRemote.getState().session;
  if (!session) return Promise.resolve();
  return beginSessionReconnect(session, async (attempt) => {
    const r = await connectOrReplace(session.target, session.root, new Channel<RemoteProgress>());
    abandonIfStale(attempt);
    await attachRemote(r, session.root, sessionReconnectGuard(attempt, session));
  });
}

let transportSwitchSource: string | null = null;
let switchingTransport = false;

/** Consumes the previous project location when an SSH ↔ P2P transport switch is carrying editor layout across scopes. */
export function takeTransportSwitchSource(): string | null {
  const from = transportSwitchSource;
  transportSwitchSource = null;
  return from;
}

/** Whether the project is being attached over another transport: the same host, though its location changes. */
export const isSwitchingTransport = () => switchingTransport;

/**
 * Switches this remote window live between transports (SSH ↔ P2P iroh) on the same remote host
 * and project root, preserving the running host daemon, terminals, LSPs, agent sessions, and open editor layout.
 */
export function switchRemoteTransport(nextTarget: RemoteTarget): Promise<void> {
  const session = useRemote.getState().session;
  if (!session) return Promise.resolve();
  return beginSessionReconnect(
    session,
    async (attempt) => {
      const previousLocation = remoteLocation(session.target, session.root);
      const r = await call(
        commands.remoteConnect(nextTarget, session.root, false, true, new Channel<RemoteProgress>()),
      );
      abandonIfStale(attempt);
      transportSwitchSource = previousLocation;
      switchingTransport = true;
      try {
        await attachRemote(r, session.root, sessionReconnectGuard(attempt, session));
      } finally {
        switchingTransport = false;
        transportSwitchSource = null;
      }
    },
    false,
  );
}

/**
 * Updates `openidea-server` on the active P2P remote host (via host-side signed release fetch,
 * direct P2P binary upload, or linked SSH fallback) and reconnects this window over P2P.
 */
export async function upgradeRemoteServer(
  onProgress?: (progress: RemoteProgress) => void,
): Promise<RemoteUpgradeResult | null> {
  const session = useRemote.getState().session;
  if (!session || session.target.kind !== "iroh") return null;
  let upgraded: RemoteUpgradeResult | null = null;
  await beginSessionReconnect(
    session,
    async (attempt) => {
      const channel = new Channel<RemoteProgress>();
      if (onProgress) channel.onmessage = onProgress;
      upgraded = await call(commands.remoteUpgradeServer(channel));
      abandonIfStale(attempt);
      const r = await connectOrReplace(session.target, session.root, new Channel<RemoteProgress>());
      abandonIfStale(attempt);
      await attachRemote(r, session.root, sessionReconnectGuard(attempt, session));
    },
    false,
  );
  return upgraded;
}

export async function disconnectRemote() {
  if (!isRemoteWindow()) return;
  await commands.closeProject();
  disableRemote();
  useProject.setState({ project: null });
}

/** Shuts down the remote `openidea-server` daemon and its processes, then closes the window's project. */
export async function stopRemoteBackend() {
  if (!isRemoteWindow()) return;
  await shutdownRemoteBackend();
  await disconnectRemote();
}

/** Stops the backend without deciding what to do with the desktop window. */
export async function shutdownRemoteBackend() {
  await call(commands.remoteStopBackend());
}

// ---------------------------------------------------------------------------
// Remote project locations: `ssh://<configuration id>/<absolute path>`,
// `wsl://<distribution>/<absolute path>`, `devcontainer://<local folder>[:<config>]/<container path>`,
// or `ssh-devcontainer://<ssh>:<source folder>:<config>/<container path>`,
// what the session and the recent projects remember for a remote window.

const SCHEMES = {
  ssh: "ssh://",
  wsl: "wsl://",
  devContainer: "devcontainer://",
  sshDevContainer: "ssh-devcontainer://",
  iroh: "iroh://",
} as const;

const REMOTE_KIND_LABEL: Record<RemoteTarget["kind"], string> = {
  ssh: "SSH",
  wsl: "WSL",
  devContainer: "Dev Container",
  sshDevContainer: "Dev Container",
  iroh: "P2P",
};

/** Project name for a local path or remote location (`ssh://…`, `wsl://…`, `devcontainer://…`, `iroh://…`). */
export function openingDisplayName(path: string): string {
  const parsed = parseRemoteLocation(path);
  const raw = (parsed ? parsed.path : path).replace(/\/+$/, "");
  return basename(raw) || raw || path;
}

/** Human-readable path for a local folder or remote location. */
export function openingDisplayPath(path: string): string {
  const parsed = parseRemoteLocation(path);
  if (!parsed) return path;
  const host =
    recentRemotes().find((x) => sameTarget(x.target, parsed.target) && x.path === parsed.path)?.host ||
    targetName(parsed.target);
  return `${REMOTE_KIND_LABEL[parsed.target.kind]}: ${host} — ${parsed.path}`;
}

/** The SSH configuration id, WSL distribution name, dev container folder, or P2P host id. */
export function targetName(target: RemoteTarget): string {
  switch (target.kind) {
    case "ssh":
      return target.config;
    case "wsl":
      return target.distro;
    case "devContainer":
      return target.folder;
    case "sshDevContainer":
      return target.ssh;
    case "iroh":
      return target.host;
  }
}

function targetAuthority(target: RemoteTarget): string {
  if (target.kind === "sshDevContainer")
    return [target.ssh, target.folder, target.config].map(encodeURIComponent).join(":");
  const config = target.kind === "devContainer" && target.config ? `:${encodeURIComponent(target.config)}` : "";
  return encodeURIComponent(targetName(target)) + config;
}

export function sameTarget(a: RemoteTarget, b: RemoteTarget): boolean {
  return a.kind === b.kind && targetAuthority(a) === targetAuthority(b);
}

export function remoteLocation(target: RemoteTarget, path: string): string {
  return `${SCHEMES[target.kind]}${targetAuthority(target)}${path.startsWith("/") ? "" : "/"}${path}`;
}

export function parseRemoteLocation(location: string): { target: RemoteTarget; path: string } | null {
  const kind = (Object.keys(SCHEMES) as (keyof typeof SCHEMES)[]).find((k) => location.startsWith(SCHEMES[k]));
  if (!kind) return null;
  const rest = location.slice(SCHEMES[kind].length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const authority = rest.slice(0, slash);
  if (kind === "sshDevContainer") {
    try {
      const [ssh, folder, config, extra] = authority.split(":", 4).map(decodeURIComponent);
      if (!ssh || !folder?.startsWith("/") || config === undefined || extra !== undefined) return null;
      return { target: { kind, ssh, folder, config }, path: rest.slice(slash) };
    } catch {
      return null;
    }
  }
  const colon = kind === "devContainer" ? authority.indexOf(":") : -1;
  const name = decodeURIComponent(colon < 0 ? authority : authority.slice(0, colon));
  const config = colon < 0 ? "" : decodeURIComponent(authority.slice(colon + 1));
  const target: RemoteTarget =
    kind === "ssh"
      ? { kind, config: name }
      : kind === "wsl"
        ? { kind, distro: name }
        : kind === "iroh"
          ? { kind, host: name }
          : { kind, folder: name, config };
  const path = rest.slice(slash);
  // A Windows host's folder (`C:/src/app`) has no leading slash.
  return { target, path: (kind === "ssh" || kind === "iroh") && /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path };
}

/**
 * The remote project a saved location stands for: a `ssh://` / `wsl://` location, or a
 * `\\wsl.localhost\<distro>\…` folder remembered before WSL projects existed (it is a WSL
 * project, not a network folder). `null` for a plain local path.
 */
export async function resolveRemoteLocation(location: string): Promise<{ target: RemoteTarget; path: string } | null> {
  return parseRemoteLocation(location) ?? (await commands.wslResolve(location).catch(() => null));
}

/** The location of this window's project: remote, else its local root. */
export function projectLocation(root: string | null | undefined): string | null {
  if (!root) return null;
  // Editor tabs, terminal attachments and draft storage must not collide across machines.
  const workspace = useActiveWorkspace.getState().current;
  if (workspace) return `phone:${JSON.stringify([workspace.key, root])}`;
  const session = useRemote.getState().session;
  return session && session.root === root ? remoteLocation(session.target, root) : root;
}

export interface RecentRemote {
  target: RemoteTarget;
  path: string;
  name: string;
  /** `user@host:port` when it was opened. */
  host: string;
  openedAtMs: number;
}

const RECENT_KEY = "openidea.remote.recent";
const RECENT_MAX = 20;
const TRUST_MIGRATION_KEY = "openidea.remote.trustMigration";

/** Snapshot existing user-owned recents before any new connection is remembered. */
export function initializeRemoteTrustMigration() {
  try {
    if (localStorage.getItem(TRUST_MIGRATION_KEY) === null) {
      localStorage.setItem(TRUST_MIGRATION_KEY, JSON.stringify(recentRemotes()));
    }
  } catch {
    /* Unavailable storage never grants trust. */
  }
}

/** An entry as stored: before WSL it carried `sshConfig` instead of `target`. */
function normalize(entry: RecentRemote & { sshConfig?: string }): RecentRemote | null {
  if (!entry || !entry.path) return null;
  const target = entry.target ?? (entry.sshConfig ? { kind: "ssh" as const, config: entry.sshConfig } : null);
  return target ? { ...entry, target } : null;
}

/** Whether `path` on SSH `target` was remembered before the trust prompt existed (WSL never was). */
export function takeLegacyRemoteTrust(target: RemoteTarget, path: string, host: string): boolean {
  if (target.kind !== "ssh") return false;
  try {
    const value: unknown = JSON.parse(localStorage.getItem(TRUST_MIGRATION_KEY) ?? "[]");
    if (!Array.isArray(value)) return false;
    const matches = (stored: RecentRemote) => {
      const entry = normalize(stored);
      return entry !== null && sameTarget(entry.target, target) && entry.path === path && entry.host === host;
    };
    const found = value.some(matches);
    localStorage.setItem(TRUST_MIGRATION_KEY, JSON.stringify(value.filter((entry) => !matches(entry))));
    return found;
  } catch {
    return false;
  }
}

export function recentRemotes(): RecentRemote[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as unknown;
    return Array.isArray(list) ? list.map(normalize).filter((r): r is RecentRemote => r !== null) : [];
  } catch {
    return [];
  }
}

/** Where the last seen icon of the remote project at `location` is kept while it is a recent project. */
export const remoteIconKey = (location: string) => `openidea.projectIcon.seen:${location}`;

function saveRemotes(list: RecentRemote[]) {
  try {
    const before = recentRemotes();
    const kept = list.slice(0, RECENT_MAX);
    localStorage.setItem(RECENT_KEY, JSON.stringify(kept));
    for (const r of before)
      if (!kept.some((k) => sameRemote(k, r))) localStorage.removeItem(remoteIconKey(remoteLocation(r.target, r.path)));
  } catch {
    /* storage unavailable */
  }
  syncRemoteRecentMenu();
}

/** What tells a remote project from others: containers of different projects may share a path. */
export function shownPath(target: RemoteTarget, path: string): string {
  if (target.kind !== "sshDevContainer") return path;
  return target.config ? `${target.folder} (${target.config})` : target.folder;
}

/** Hands the recent remote projects to File › Open Recent, which lists them among the local ones. */
export function syncRemoteRecentMenu() {
  if (!isTauri()) return;
  const projects = recentRemotes().map((r) => ({
    location: remoteLocation(r.target, r.path),
    name: r.name,
    detail: `${r.host || targetName(r.target)}:${shownPath(r.target, r.path)}`,
    openedAtMs: r.openedAtMs,
  }));
  void Promise.resolve()
    .then(() => commands.menuSetRemoteRecent(projects))
    .catch(() => {});
}

const sameRemote = (a: Pick<RecentRemote, "target" | "path">, b: Pick<RecentRemote, "target" | "path">) =>
  sameTarget(a.target, b.target) && (a.target.kind === "sshDevContainer" || a.path === b.path);

export function rememberRemote(entry: RecentRemote) {
  saveRemotes([entry, ...recentRemotes().filter((r) => !sameRemote(r, entry))]);
}

export function forgetRemote(target: RemoteTarget, path: string) {
  saveRemotes(recentRemotes().filter((r) => !sameRemote(r, { target, path })));
  forgetRemoteTrees([remoteLocation(target, path)]);
}

/** Removes the desktop's cached Project views of `locations` (#8677). */
function forgetRemoteTrees(locations: readonly string[]) {
  if (!isTauri() || locations.length === 0) return;
  void call(commands.remoteTreeCacheDelete([...locations])).catch(() => {});
}

/** The SSH configurations `ids` were deleted: drop the cached Project views of their recent projects. */
export function forgetSshConfigurations(ids: readonly string[]) {
  if (ids.length === 0) return;
  const gone = new Set(ids);
  forgetRemoteTrees(
    recentRemotes()
      .filter((r) => r.target.kind === "ssh" && gone.has(r.target.config))
      .map((r) => remoteLocation(r.target, r.path)),
  );
}

// Any way of leaving the remote project (Close Project, opening a local one) ends remote routing.
useProject.subscribe((s, prev) => {
  const session = useRemote.getState().session;
  if (!session || s.opening) return;
  // Only a window whose project was the session's root can leave it. Auxiliary windows
  // (comparison, deployment) hold no project of their own — they ride their parent's
  // session, and a settings-only update (the comparison window keeps just the settings)
  // must not drop the routing: its next commands would run here instead of on the host,
  // where no project is open (`open_project` / `light_edit_open` / `close_project` end
  // the session themselves, see `route`).
  if (prev.project?.root !== session.root || s.project?.root === session.root) return;
  disableRemote();
});
