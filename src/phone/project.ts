import { listen } from "@tauri-apps/api/event";
import { parseRemoteLocation, remoteLocation } from "@/platform/remote";
import { call, commands, type OpenProject } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { closeOnDesktop } from "./route";

const key = "openidea.phone.project";

export const lastPhoneProject = () => sessionStorage.getItem(key);
export const forgetPhoneProject = () => sessionStorage.removeItem(key);

type OpenHostProject = (host: string, path: string) => Promise<boolean>;
let hostOpener: { hosts: readonly string[]; open: OpenHostProject } | undefined;

/** Both project pickers use the grants and connection state of the mounted phone gate. */
export function registerPhoneHostOpener(hosts: readonly string[], open: OpenHostProject) {
  const entry = { hosts, open };
  hostOpener = entry;
  return () => {
    if (hostOpener === entry) hostOpener = undefined;
  };
}

export function directPhoneProject(path: string) {
  const remote = parseRemoteLocation(path);
  const opener = hostOpener;
  if (remote?.target.kind !== "ssh" || !opener?.hosts.includes(remote.target.config)) return null;
  const host = remote.target.config;
  return () => opener.open(host, remote.path);
}

const hostKey = "openidea.phone.host";
export const lastPhoneHost = () => sessionStorage.getItem(hostKey);
export function rememberPhoneHost(host: string | null) {
  if (host) sessionStorage.setItem(hostKey, host);
  else sessionStorage.removeItem(hostKey);
}

export const phoneHostLabel = (id: string) => sessionStorage.getItem("openidea.phone.hostLabel." + id) || id;
export const rememberPhoneHostLabel = (id: string, label: string) =>
  sessionStorage.setItem("openidea.phone.hostLabel." + id, label);

/** Keep the selected location, including its host, so a reconnect can reopen it. */
let closing: Promise<unknown> = Promise.resolve();

/** A close still running on the desktop; the next open waits for it. */
export function closingPhoneProject(close: Promise<unknown>) {
  closing = close.catch(() => undefined);
}

export async function openPhoneProject(path: string) {
  await closing;
  const project = await call(commands.openProject(path));
  sessionStorage.setItem(key, path);
  return project;
}

/** Refresh an open picker when the desktop adds or removes a remote recent. */
export function onPhoneProjectsChanged(refresh: () => void) {
  const off = listen("phone://recent-projects-changed", refresh);
  return () => void off.then((unlisten) => unlisten());
}

/** A project open on the desktop or a phone (`window_open_projects`): its recent-list location. */
export const openLocation = (p: OpenProject) => (p.remote ? remoteLocation(p.remote, p.root) : p.root);

/**
 * Closes project `location` everywhere it is open on the desktop, after asking: the phone leaves
 * it first when it shows it, so the desktop's close is the last and stops its processes and agents.
 * Resolves true once it is closed.
 */
export async function closeEverywhere(location: string, name: string): Promise<boolean> {
  const { ask } = await import("@/workbench/messages");
  const r = await ask({
    title: tx`Close Project '${name}'?`,
    body: tx`It closes on the computer too: its run and debug processes stop, running agent tasks pause, and unsaved changes are saved.`,
    buttons: [{ id: "close", label: tx`Close Project`, primary: true }],
    icon: "warning",
  });
  if (r.button !== "close") return false;
  if (lastPhoneProject() === location) {
    const { executeAction } = await import("@/platform/actions");
    await executeAction("phone.projectsAndConnections");
    if (lastPhoneProject() === location) return false;
  }
  await closeOnDesktop(location);
  return true;
}

/** The locations of the projects open on the desktop and the phones; none from a desktop that can't tell. */
export async function openPhoneLocations(): Promise<ReadonlySet<string>> {
  const list = await call(commands.windowOpenProjects()).catch(() => [] as OpenProject[]);
  return new Set(list.map(openLocation));
}
