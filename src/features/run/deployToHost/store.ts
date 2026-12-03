/** Overlay state and native settings persistence helpers for Deploy to Host managers. */
import { create } from "zustand";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import type { DeploymentCommandValid, SshConfigValid } from "@/platform/remoteSettings";

interface DeployOverlayState {
  hostsOpen: boolean;
  commandsOpen: boolean;
}

export const useDeployOverlays = create<DeployOverlayState>(() => ({
  hostsOpen: false,
  commandsOpen: false,
}));

export function openHostsManager(): void {
  useDeployOverlays.setState({ hostsOpen: true });
}

export function closeHostsManager(): void {
  useDeployOverlays.setState({ hostsOpen: false });
}

export function openCommandsManager(): void {
  useDeployOverlays.setState({ commandsOpen: true });
}

export function closeCommandsManager(): void {
  useDeployOverlays.setState({ commandsOpen: false });
}

export async function saveSshConfigs(configs: SshConfigValid[]): Promise<void> {
  const settings = await call(commands.settingsSet("global", "ssh.configs", JSON.stringify(configs)));
  useProject.setState({ settings });
}

export async function saveDeploymentCommands(cmds: DeploymentCommandValid[]): Promise<void> {
  const scope = useProject.getState().project ? "project" : "global";
  const settings = await call(commands.settingsSet(scope, "deployment.commands", JSON.stringify(cmds)));
  useProject.setState({ settings });
}
