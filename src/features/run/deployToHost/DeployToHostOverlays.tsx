/** Global overlays for standalone Host Management and Command Management dialogs. */
import { CommandManagementDialog } from "./CommandManagementDialog";
import { HostManagementDialog } from "./HostManagementDialog";
import { closeCommandsManager, closeHostsManager, useDeployOverlays } from "./store";

export function DeployToHostOverlays() {
  const hostsOpen = useDeployOverlays((s) => s.hostsOpen);
  const commandsOpen = useDeployOverlays((s) => s.commandsOpen);
  return (
    <>
      <HostManagementDialog open={hostsOpen} onClose={closeHostsManager} />
      <CommandManagementDialog open={commandsOpen} onClose={closeCommandsManager} />
    </>
  );
}
