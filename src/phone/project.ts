import { listen } from "@tauri-apps/api/event";
import { parseRemoteLocation } from "@/platform/remote";
import { call, commands } from "@/platform/ipc";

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
