/** Says that agents work without an external MCP server because the sign-in to it expired. */
import { executeAction } from "@/platform/actions";
import { auxiliaryWindow } from "@/platform/auxWindow";
import { tx } from "@/platform/i18n";
import { isTauri, onIdeEvent } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { MCP_PAGE } from "./model";

export function watchMcpSignIns(): () => void {
  // An auxiliary window would repeat what its project window says.
  if (!isTauri() || auxiliaryWindow()) return () => {};
  return onIdeEvent("mcpSignInExpired", ({ id, name }) => {
    notifications().notify({
      key: `agents.mcpSignIn.${id}`,
      muteId: "agents.mcpSignIn",
      group: "tools",
      level: "warning",
      title: tx`Sign-in to ${name} expired`,
      body: tx("Agents work without the tools of this MCP server until you sign in again."),
      // The page names the server and its address before anything opens in the browser.
      actions: [{ label: tx("Sign In…"), run: () => void executeAction("file.settings", `${MCP_PAGE}#${id}`) }],
    });
  });
}
