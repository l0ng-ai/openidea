/**
 * A phone routes commands to a paired desktop or directly to a server. Routing happens
 * below the generated bindings, so features call `commands.*` as usual.
 */
import { Channel, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { invokeRuntime, setInvokeRoute, setMachineRoute, type InvokeRoute } from "@/platform/tauriCore";
import type { ChannelFrame, ProjectInfo } from "@/platform/ipc";
import { isPairedDesktop, type PhoneHost } from "@/platform/phoneWorkspace";
import { resetPairedProject, usePairedHost } from "@/platform/hostCommands";
import { encodeArgs, parseRemoteLocation } from "@/platform/remote";
import { setRemoteUserFonts, uiIconFaces } from "@/platform/fonts";
import { loadSystemFonts, resetSystemFonts, useSystemFontStore } from "@/platform/systemFonts";
import { tx } from "@/platform/i18n";

/** A connection to the desktop, or to a host directly (`PhoneSession` of `mobile/src/lib.rs`). */
export interface PhoneSession {
  /** Native connection generation and the backend window within it. Zero is the host picker. */
  connection: number;
  view?: number;
  transport: PhoneHost["transport"];
  /** The desktop's (or host's) endpoint id. */
  id: string;
  desktop: string;
  /** Connected to a host directly, not to the desktop. */
  host: boolean;
  commands: string[];
  os: string;
  home: string;
}

/** A desktop this phone is paired with. */
export interface PairedDesktop {
  id: string;
  name: string;
  transport: PhoneHost["transport"];
  connection: number | null;
  link: PhoneLink | null;
}

export interface PhoneStatus {
  /** The paired desktops, the one used last first. */
  desktops: PairedDesktop[];
  hosts: PairedDesktop[];
  connected: boolean;
}

export function phoneError(error: unknown): string {
  return error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
}

export function serverStopped(error: unknown) {
  return !!error && typeof error === "object" && "kind" in error && error.kind === "sshNotRunning";
}

/** The phone backend's own commands and Tauri's (`plugin:…`) run on the phone. */
function runsOnPhone(cmd: string): boolean {
  return cmd.startsWith("plugin:") || cmd.startsWith("phone_") || cmd === "remote_invoke";
}

let served = new Set<string>();
let foreground: PhoneSession | null = null;
let lastFontSession: { id: string; userFonts: boolean } | undefined;
let closing = new Set<Promise<unknown>>();
const workbenchFeeds = new WeakMap<PhoneSession, { subscriber: string; ready: Promise<void> }>();

async function trackClose(request: Promise<unknown>) {
  const pending = closing;
  pending.add(request);
  try {
    return await request;
  } finally {
    pending.delete(request);
  }
}

export function detachPhoneRoute() {
  foreground = null;
  served.clear();
  usePairedHost.setState(null, true);
  setRemoteUserFonts(false);
}

/** Never tear down a different host's connection when one session goes offline. */
export function phoneDisconnect(session: PhoneSession | null = foreground) {
  if (foreground === session) detachPhoneRoute();
  if (!session) return cancelPhoneConnect();
  return invokeRuntime<null>("phone_disconnect", { connection: session.connection, desktop: session.id });
}

/** Open on the new connection before installing it as the workbench route. */
export function reopenOnPhone(session: PhoneSession, path: string) {
  const keep = session.commands.includes("mobile_close_project") && !session.commands.includes("mobile_retain_project");
  return invokeOn<ProjectInfo>(session, "open_project", keep ? { path, keepOpen: true } : { path });
}

export function phoneServes(command: string): boolean {
  return served.has(command);
}

/** Background monitors and staged opens use a captured destination, never the global route. */
export async function invokeOn<T>(
  session: PhoneSession,
  cmd: string,
  args?: InvokeArgs,
  options?: InvokeOptions,
): Promise<T> {
  if (!isPairedDesktop(session)) {
    const path = cmd === "open_project" && args && "path" in args ? args.path : undefined;
    if (cmd === "mobile_host_allow" || (typeof path === "string" && parseRemoteLocation(path))) {
      throw new Error(tx("Pair a desktop over P2P to open its remote projects."));
    }
  }
  const { json, channels } = encodeArgs(args);
  const onChannel = new Channel<ChannelFrame>();
  onChannel.onmessage = (frame) => {
    if (session === usePairedHost.getState()) channels.get(frame.id)?.onmessage(JSON.parse(frame.data));
  };
  const result = await invokeRuntime<string>(
    "remote_invoke",
    { connection: session.connection, view: session.view ?? 0, cmd, args: json, onChannel },
    options,
  );
  return JSON.parse(result);
}

async function desktopInvoke(session: PhoneSession, cmd: string, args?: InvokeArgs, options?: InvokeOptions) {
  if (session !== usePairedHost.getState()) throw { kind: "cancelled", message: tx("Server disconnected"), data: null };
  const result = await invokeOn(session, cmd, args, options);
  if (session !== usePairedHost.getState()) throw { kind: "cancelled", message: tx("Server disconnected"), data: null };
  return result;
}

// Discovery can return megabytes on the same connection as the visible task list.
const discoveryCommands = new Set(["find_files", "find_files_named", "run_configs", "vcs_branches", "vcs_remotes"]);
// Read-only commands frequently requested concurrently by multiple views on project open.
const coalescedCommands = new Set([
  "languages",
  "agent_skills_list",
  "vcs_remotes",
  "vcs_branch_info",
  "agent_commands",
  "agent_automation_snapshot",
  "agent_swarm_available",
]);

/** Sends this window's commands to the desktop of `session` from now on. */
export function routeToDesktop(session: PhoneSession, options?: { relayed?: boolean }) {
  foreground = session;
  closing = new Set();
  served = new Set(session.commands);
  const relayed = options?.relayed === true;
  // Downloading multi-megabyte desktop fonts over a relayed single QUIC stream stalls every RPC.
  const userFonts = served.has("user_font_data") && !relayed;
  setRemoteUserFonts(userFonts, session.id);
  const switched = lastFontSession && (lastFontSession.id !== session.id || lastFontSession.userFonts !== userFonts);
  lastFontSession = { id: session.id, userFonts };
  let subscription: Promise<void> | undefined;
  // A fast A -> B -> A switch may overtake the first registration or its unsubscribe.
  const subscriber = session.view && served.has("agent_unsubscribe") ? `phone-view:${crypto.randomUUID()}` : null;
  let projectVersion = 0;
  const inFlight = new Map<string, Promise<unknown>>();
  let languagesCache: Promise<unknown> | undefined;
  const route: InvokeRoute = (cmd, args, invokeOptions) => {
    if (runsOnPhone(cmd)) return null;
    if (!served.has(cmd)) {
      return Promise.reject({ kind: "unavailable", message: tx`${cmd} is not available on the phone`, data: null });
    }
    if (cmd === "user_font_data") {
      if (relayed) {
        return Promise.reject({ kind: "unavailable", message: "Remote fonts disabled over relay", data: null });
      }
      if (options?.relayed === undefined && session.transport === "iroh") {
        return invokeRuntime<PhoneLink | null>("phone_link", { connection: session.connection })
          .catch(() => null)
          .then((link) => {
            if (link?.relayed) {
              throw { kind: "unavailable", message: "Remote fonts disabled over relay", data: null };
            }
            return desktopInvoke(session, cmd, args, invokeOptions);
          });
      }
    }
    if (cmd === "open_project" || cmd === "close_project") {
      projectVersion++;
      inFlight.clear();
      resetPairedProject(session);
      subscription = undefined;
    }
    if (cmd === "languages" && !args) {
      if (!languagesCache) {
        const request = desktopInvoke(session, cmd, args, invokeOptions).catch((error) => {
          if (languagesCache === request) languagesCache = undefined;
          throw error;
        });
        languagesCache = request;
      }
      return languagesCache;
    }
    if (discoveryCommands.has(cmd)) {
      const version = projectVersion;
      const run = () => {
        // Project listeners all run synchronously. Let the subscription start even if its listener runs last.
        return Promise.resolve().then(async () => {
          await subscription;
          if (version !== projectVersion || usePairedHost.getState() !== session)
            throw { kind: "cancelled", message: "Project changed", data: null };
          return desktopInvoke(session, cmd, args, invokeOptions);
        });
      };
      if (coalescedCommands.has(cmd)) {
        const key = `${version}:${cmd}:${JSON.stringify(args ?? null)}`;
        const existing = inFlight.get(key);
        if (existing) return existing;
        const request = run().finally(() => {
          if (inFlight.get(key) === request) inFlight.delete(key);
        });
        inFlight.set(key, request);
        return request;
      }
      return run();
    }
    if (cmd === "open_project") {
      // A tap in the picker can race a phone detach or an explicit desktop close.
      const input = served.has("mobile_close_project") ? { ...args, keepOpen: true } : args;
      const open = () => desktopInvoke(session, cmd, input, invokeOptions);
      if (!closing.size) return open();
      const version = projectVersion;
      return Promise.allSettled(closing).then(() => {
        if (version !== projectVersion || usePairedHost.getState() !== session)
          throw { kind: "cancelled", message: "Project changed", data: null };
        return open();
      });
    }
    if (cmd === "agent_subscribe" || cmd === "agent_subscribe_mobile") {
      const request = desktopInvoke(session, cmd, subscriber ? { ...args, subscriber } : args, invokeOptions);
      subscription = request.then(
        () => {},
        () => {},
      );
      if (subscriber) workbenchFeeds.set(session, { subscriber, ready: subscription });
      return request;
    }
    if (coalescedCommands.has(cmd)) {
      const key = `${projectVersion}:${cmd}:${JSON.stringify(args ?? null)}`;
      const existing = inFlight.get(key);
      if (existing) return existing;
      const request = desktopInvoke(session, cmd, args, invokeOptions).finally(() => {
        if (inFlight.get(key) === request) inFlight.delete(key);
      });
      inFlight.set(key, request);
      return request;
    }
    const request = desktopInvoke(session, cmd, args, invokeOptions);
    return cmd === "close_project" ? trackClose(request) : request;
  };
  // The phone's own backend only pairs and forwards: "this machine" is the desktop too.
  setInvokeRoute(route);
  setMachineRoute(route);
  usePairedHost.setState(session, true);
  // The phone reuses its workbench, so startup font discovery only runs on the first desktop.
  if (switched || useSystemFontStore.getState().status === "error") {
    resetSystemFonts();
    document.documentElement.style.removeProperty("--font-icons");
    if (served.has("system_font_families")) {
      void loadSystemFonts().then(() => {
        if (usePairedHost.getState() !== session || !userFonts) return;
        const faces = uiIconFaces();
        if (faces.length) document.documentElement.style.setProperty("--font-icons", faces.join(", "));
      });
    }
  }
}

export interface PhoneLink {
  peer: string;
  relayed: boolean;
  rttMs: number;
}

export const phoneLink = () =>
  foreground
    ? invokeRuntime<PhoneLink | null>("phone_link", { connection: foreground.connection })
    : Promise.resolve(null);
export const phoneStatus = () => invokeRuntime<PhoneStatus>("phone_status");
export const previewPairing = (code: string) =>
  invokeRuntime<{ name: string; id: string; deviceName: string }>("phone_pair_preview", { code });
export const phonePair = (code: string, deviceName: string) =>
  invokeRuntime<PhoneSession>("phone_pair", { code, deviceName });
export const phoneConnect = (desktop: string, start = false) =>
  invokeRuntime<PhoneSession>("phone_connect", { desktop, start });
export const cancelPhoneConnect = () => invokeRuntime<null>("phone_cancel_connect");
export const phoneForget = (desktop: string) => invokeRuntime<null>("phone_forget", { desktop });
export function releaseChannels(session: PhoneSession) {
  const feed = workbenchFeeds.get(session);
  if (feed) {
    workbenchFeeds.delete(session);
    void feed.ready
      .then(() => invokeOn(session, "agent_unsubscribe", { subscriber: feed.subscriber }))
      .catch((error: unknown) => console.warn("Cannot detach phone task stream", error));
  }
  return invokeRuntime<null>("phone_release_channels", {
    connection: session.connection,
    view: session.view ?? 0,
  });
}

/**
 * Asks the desktop to let this phone reach the host of remote project `location` directly, and
 * saves the host. Grants from identically named desktop configurations stay separate.
 */
export async function allowHost(session: PhoneSession, location: string, label: string): Promise<string> {
  const host = await invokeOn<{ name: string; addr: unknown; pairingId?: string }>(session, "mobile_host_allow", {
    location,
  });
  return invokeRuntime<string>("phone_host_save", {
    name: label || host.name,
    addr: host.addr,
    pairingId: host.pairingId,
  });
}

/** Closes project `location` in every desktop window that shows it, once the phone has confirmed. */
export async function closeOnDesktop(location: string, session = foreground): Promise<void> {
  if (!session) throw new Error(tx("Server disconnected"));
  await trackClose(invokeOn(session, "mobile_close_project", { location }));
}
