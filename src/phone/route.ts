/**
 * On the phone every command runs on the paired desktop: the phone's own backend only
 * pairs and forwards (`mobile/src/lib.rs`). Routing happens below the generated
 * bindings, so features call `commands.*` as usual.
 */
import { Channel, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { invokeRuntime, setInvokeRoute, setMachineRoute, type InvokeRoute } from "@/platform/tauriCore";
import type { ChannelFrame, ProjectInfo } from "@/platform/ipc";
import { resetPairedProject, usePairedHost } from "@/platform/hostCommands";
import { encodeArgs } from "@/platform/remote";
import { setRemoteUserFonts, uiIconFaces } from "@/platform/fonts";
import { loadSystemFonts, resetSystemFonts, useSystemFontStore } from "@/platform/systemFonts";
import { tx } from "@/platform/i18n";

/** A connection to the desktop, or to a host directly (`PhoneSession` of `mobile/src/lib.rs`). */
export interface PhoneSession {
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
}

export interface PhoneStatus {
  /** The paired desktops, the one used last first. */
  desktops: PairedDesktop[];
  /** The hosts this phone reaches directly, by name. */
  hosts: string[];
  connected: boolean;
}

export function phoneError(error: unknown): string {
  return error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
}

/** The phone backend's own commands and Tauri's (`plugin:…`) run on the phone. */
function runsOnPhone(cmd: string): boolean {
  return cmd.startsWith("plugin:") || cmd.startsWith("phone_") || cmd === "remote_invoke";
}

let served = new Set<string>();
let lastFontSession: { id: string; userFonts: boolean } | undefined;
let closing = new Set<Promise<unknown>>();

async function trackClose(request: Promise<unknown>) {
  const pending = closing;
  pending.add(request);
  try {
    return await request;
  } finally {
    pending.delete(request);
  }
}

/** Stop routing immediately. Never wait for a round trip to leave an offline project. */
export function phoneDisconnect() {
  served.clear();
  usePairedHost.setState(null, true);
  setRemoteUserFonts(false);
  return invokeRuntime<null>("phone_disconnect");
}

/** Open on the new connection before installing it as the workbench route. */
export async function reopenOnPhone(session: PhoneSession, path: string) {
  const args = session.commands.includes("mobile_close_project") ? { path, keepOpen: true } : { path };
  return (await desktopInvoke("open_project", args)) as ProjectInfo;
}

export function phoneServes(command: string): boolean {
  return served.has(command);
}

async function desktopInvoke(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<unknown> {
  const session = usePairedHost.getState();
  const { json, channels } = encodeArgs(args);
  const onChannel = new Channel<ChannelFrame>();
  onChannel.onmessage = (frame) => {
    if (session === usePairedHost.getState()) channels.get(frame.id)?.onmessage(JSON.parse(frame.data));
  };
  const result = await invokeRuntime<string>("remote_invoke", { cmd, args: json, onChannel }, options);
  if (session !== usePairedHost.getState()) throw { kind: "cancelled", message: tx("Server disconnected"), data: null };
  return JSON.parse(result);
}

// Discovery can return megabytes on the same connection as the visible task list.
const discoveryCommands = new Set(["find_files", "find_files_named", "run_configs", "vcs_branches", "vcs_remotes"]);

/** Sends this window's commands to the desktop of `session` from now on. */
export function routeToDesktop(session: PhoneSession) {
  closing = new Set();
  served = new Set(session.commands);
  const userFonts = served.has("user_font_data");
  setRemoteUserFonts(userFonts, session.id);
  const switched = lastFontSession && (lastFontSession.id !== session.id || lastFontSession.userFonts !== userFonts);
  lastFontSession = { id: session.id, userFonts };
  let subscription: Promise<void> | undefined;
  let projectVersion = 0;
  const route: InvokeRoute = (cmd, args, options) => {
    if (runsOnPhone(cmd)) return null;
    if (!served.has(cmd)) {
      return Promise.reject({ kind: "unavailable", message: tx`${cmd} is not available on the phone`, data: null });
    }
    if (cmd === "open_project" || cmd === "close_project") {
      projectVersion++;
      resetPairedProject(session);
      subscription = undefined;
    }
    if (discoveryCommands.has(cmd)) {
      const version = projectVersion;
      // Project listeners all run synchronously. Let the subscription start even if its listener runs last.
      return Promise.resolve().then(async () => {
        await subscription;
        if (version !== projectVersion || usePairedHost.getState() !== session)
          throw { kind: "cancelled", message: "Project changed", data: null };
        return desktopInvoke(cmd, args, options);
      });
    }
    if (cmd === "open_project") {
      // A tap in the picker can race a phone detach or an explicit desktop close.
      const input = served.has("mobile_close_project") ? { ...args, keepOpen: true } : args;
      const open = () => desktopInvoke(cmd, input, options);
      if (!closing.size) return open();
      const version = projectVersion;
      return Promise.allSettled(closing).then(() => {
        if (version !== projectVersion || usePairedHost.getState() !== session)
          throw { kind: "cancelled", message: "Project changed", data: null };
        return open();
      });
    }
    const request = desktopInvoke(cmd, args, options);
    if (cmd === "close_project") return trackClose(request);
    if (cmd === "agent_subscribe" || cmd === "agent_subscribe_mobile")
      subscription = request.then(
        () => {},
        () => {},
      );
    return request;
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

export const phoneLink = () => invokeRuntime<PhoneLink | null>("phone_link");
export const phoneStatus = () => invokeRuntime<PhoneStatus>("phone_status");
export const phonePair = (code: string) => invokeRuntime<PhoneSession>("phone_pair", { code });
export const phoneConnect = (desktop: string) => invokeRuntime<PhoneSession>("phone_connect", { desktop });
export const phoneForget = (desktop: string) => invokeRuntime<null>("phone_forget", { desktop });
export const phoneHostConnect = (name: string) => invokeRuntime<PhoneSession>("phone_host_connect", { name });
export const phoneHostForget = (name: string) => invokeRuntime<null>("phone_host_forget", { name });

/**
 * Asks the desktop to let this phone reach the host of remote project `location` directly, and
 * saves the host. Gives the host's name.
 */
export async function allowHost(location: string): Promise<string> {
  const host = (await desktopInvoke("mobile_host_allow", { location })) as { name: string; addr: unknown };
  await invokeRuntime<null>("phone_host_save", { name: host.name, addr: host.addr });
  return host.name;
}

/** Closes project `location` in every desktop window that shows it, once the phone has confirmed. */
export async function closeOnDesktop(location: string): Promise<void> {
  await trackClose(desktopInvoke("mobile_close_project", { location }));
}
