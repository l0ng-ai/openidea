import { useEffect, useState } from "react";
import { onIdeEvent } from "./ipc";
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
