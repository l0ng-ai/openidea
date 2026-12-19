/**
 * Asks for attention on the taskbar or Dock icon while an agent waits for an answer and no
 * OpenIDEA window is focused (the shell checks that in `window_request_attention`).
 */
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { holdsTaskbarFlash, holdTaskbarFlash, releaseTaskbarFlash } from "@/workbench/taskbarFlash";
import { useAgents } from "./storeState";

const wanted = () => {
  if (useProject.getState().settings?.notifications?.flashTaskbarOnAgentRequest === false) return false;
  const { tasks, quietTasks } = useAgents.getState();
  return [...tasks.values()].some((task) => task.status === "needsInput" && !quietTasks.has(task.id));
};

/** A request arrived. Each one asks again: a request for attention is a single bounce on macOS. */
export function flashTaskbarForRequest() {
  if (!isTauri() || !wanted()) return;
  holdTaskbarFlash("agent", async () => {
    // A breakpoint's flash is the stronger one, and this request would replace it.
    if (!holdsTaskbarFlash("breakpoint")) await call(commands.windowRequestAttention());
  });
}

/** Stops the flash once nothing waits, the setting is turned off or an OpenIDEA window is focused. */
export function watchTaskbarFlash(): () => void {
  const check = () => {
    if (holdsTaskbarFlash("agent") && !wanted()) releaseTaskbarFlash("agent");
  };
  const stops = [useAgents.subscribe(check), useProject.subscribe(check)];
  if (isTauri()) {
    const listener = getCurrentWebviewWindow().listen("ide://application-activated", () =>
      releaseTaskbarFlash("agent"),
    );
    stops.push(() => void listener.then((unlisten) => unlisten()));
  }
  return () => stops.forEach((stop) => stop());
}
