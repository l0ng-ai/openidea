import { useEffect, useState } from "react";
import { call, callDesktop, commands, onIdeEvent } from "./ipc";
import { isRemoteWindow, localGlobalSettings } from "./remote";
import { sshLabel, validateRemote, type SshConfigValid } from "./remoteSettings";
import { workflowSettings } from "./workflowSettings";

/** SSH terminal sessions use the desktop's configurations even in a remote project. */
export async function sshSessionConfigs() {
  return isRemoteWindow() ? validateRemote(await localGlobalSettings()).ssh.configs : workflowSettings().ssh.configs;
}

export function sshSessionName(config: SshConfigValid) {
  return config.name.trim() || sshLabel(config) || config.id;
}

/** Adds `config` to this machine's SSH configurations as they are saved now, not as a window last saw them. */
export async function addLocalSshConfig(config: SshConfigValid) {
  const saved = validateRemote(await localGlobalSettings()).ssh.configs;
  const setting = { scope: "global", key: "ssh.configs", value: JSON.stringify([...saved, config]) } as const;
  if (isRemoteWindow()) await callDesktop("settings_set", setting);
  else await call(commands.settingsSet(setting.scope, setting.key, setting.value));
}

/**
 * This machine's SSH configurations: the connection is made from here. A remote project's
 * window has the remote host's settings, which don't list them.
 */
export function useLocalSshConfigs(enabled = true): SshConfigValid[] {
  const [configs, setConfigs] = useState<SshConfigValid[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const load = () =>
      void localGlobalSettings().then(
        (s) => live && setConfigs(validateRemote(s).ssh.configs),
        () => {},
      );
    load();
    const off = onIdeEvent("settingsChanged", load);
    return () => {
      live = false;
      off();
    };
  }, [enabled]);
  return configs;
}
