import { listen } from "@tauri-apps/api/event";
import { call, commands } from "@/platform/ipc";

const key = "openidea.phone.project";

export const lastPhoneProject = () => sessionStorage.getItem(key);
let generation = 0;
export function forgetPhoneProject() {
  generation++;
  sessionStorage.removeItem(key);
}

type OpenLocation = (path: string) => Promise<boolean>;
let openLocation: OpenLocation | undefined;

/** File > Open and Open Recent must go through the same staged switch as the picker. */
export function registerPhoneOpener(open: OpenLocation) {
  openLocation = open;
  return () => {
    if (openLocation === open) openLocation = undefined;
  };
}

export function switchPhoneProject(path: string) {
  return openLocation?.(path);
}

export function rememberPhoneProject(path: string) {
  generation++;
  sessionStorage.setItem(key, path);
}

/** Keep the selected location, including its host, so a reconnect can reopen it. */
export async function openPhoneProject(path: string) {
  const id = generation;
  const project = await call(commands.openProject(path));
  if (id !== generation) throw { kind: "cancelled", message: "Project changed" };
  rememberPhoneProject(path);
  return project;
}

/** Refresh an open picker when the open or recent projects change. */
export function onPhoneProjectsChanged(refresh: (connection: number) => void) {
  const off = listen<number>("phone://recent-projects-changed", ({ payload }) => refresh(payload));
  return () => void off.then((unlisten) => unlisten());
}
