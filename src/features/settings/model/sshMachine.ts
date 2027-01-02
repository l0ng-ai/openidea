import { createContext, useContext } from "react";
import { call, callDesktop, commands, type RemoteEntry } from "@/platform/ipc";
import type { SettingsLayer } from "./staging";

/** The machine a list of SSH configurations is saved on. It also connects with them and keeps their passwords. */
export interface SshMachine {
  layer: Extract<SettingsLayer, "global" | "desktop">;
  test: (...args: Parameters<typeof commands.sshTest>) => Promise<string>;
  trustHost(id: string): Promise<unknown>;
  needsSecret(id: string): Promise<boolean>;
  passwordSaved(key: string): Promise<boolean>;
  setSecret(id: string, secret: string | null, save: boolean): Promise<void>;
  list(id: string, path: string): Promise<RemoteEntry[]>;
}

/** Where the window's project is: this computer, or a remote window's host. */
export const PROJECT_MACHINE: SshMachine = {
  layer: "global",
  test: (config, secret, proxyPassword) => call(commands.sshTest(config, secret, proxyPassword)),
  trustHost: (id) => call(commands.sshTrustHost(id)),
  needsSecret: (id) => call(commands.sshNeedsSecret(id)),
  passwordSaved: (key) => commands.sshPasswordSaved(key),
  setSecret: (id, secret, save) => commands.sshSetSecret(id, secret, save),
  list: (id, path) => call(commands.remoteList({ kind: "sftp", ssh: id }, path)),
};

/** This computer, in a remote window. */
export const DESKTOP_MACHINE: SshMachine = {
  layer: "desktop",
  test: (config, secret, proxyPassword) => callDesktop("ssh_test", { config, secret, proxyPassword }),
  trustHost: (id) => callDesktop("ssh_trust_host", { id }),
  needsSecret: (id) => callDesktop("ssh_needs_secret", { id }),
  passwordSaved: (key) => callDesktop("ssh_password_saved", { key }),
  setSecret: (id, secret, save) => callDesktop("ssh_set_secret", { id, secret, save }),
  list: (id, path) => callDesktop("remote_list", { connection: { kind: "sftp", ssh: id }, path }),
};

export const sshMachine = (layer: SettingsLayer) => (layer === "desktop" ? DESKTOP_MACHINE : PROJECT_MACHINE);

export const SshMachineContext = createContext(PROJECT_MACHINE);
/** The machine whose SSH configuration a form or folder dialog is about. */
export const useSshMachine = () => useContext(SshMachineContext);
