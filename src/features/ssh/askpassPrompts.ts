/** The backend's credential prompts, shown in this window (a project window or Settings). */
import { onIdeEvent } from "@/platform/ipc";
import { registerOverlay } from "@/workbench/contributions";
import { dropAskpass, enqueueAskpass } from "./askpass";
import { AskpassHost } from "./AskpassDialog";

export function activateAskpassPrompts(): () => void {
  const disposers = [
    registerOverlay({ id: "ssh.askpass", component: AskpassHost }),
    onIdeEvent("askpass", (e) => enqueueAskpass({ id: e.id, prompt: e.prompt, kind: e.kind, remember: e.remember })),
    onIdeEvent("askpassDone", (e) => dropAskpass(e.id)),
  ];
  return () => disposers.forEach((d) => d());
}
