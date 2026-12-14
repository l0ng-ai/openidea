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
