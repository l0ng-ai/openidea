/**
 * Tells the shell which agent tasks of this window's project wait for the user. It shows their
 * number, over all windows, on the app's icon (`src-tauri/src/app_badge.rs`).
 */
import { auxiliaryWindow } from "@/platform/auxWindow";
import { call, commands, isTauri } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { waitingTasks } from "./model";
import { useAgents } from "./storeState";

function waiting(): string[] {
  const { project, settings } = useProject.getState();
  if (!project || settings?.notifications?.showAgentTasksOnAppIcon === false) return [];
  const { tasks, unread } = useAgents.getState();
  return waitingTasks(tasks.values(), unread).map((task) => task.id);
}

const send = async (tasks: string[]) => call(commands.windowSetWaitingAgentTasks(tasks));

export function watchAppBadge(): () => void {
  // An auxiliary window lists the tasks of its project window, which reports them.
  if (!isTauri() || auxiliaryWindow()) return () => {};
  let reported: string | null = null;
  const report = () => {
    if (!usePlatform.getState().appBadge) return;
    const tasks = waiting();
    const key = tasks.join("\n");
    if (key === reported) return;
    reported = key;
    void send(tasks).catch(() => {
      reported = null;
    });
  };
  // Also when nothing waits: a reloaded page replaces what it reported before.
  report();
  const stops = [
    useAgents.subscribe((s, prev) => {
      if (s.tasks !== prev.tasks || s.unread !== prev.unread) report();
    }),
    useProject.subscribe(report),
    usePlatform.subscribe(report),
  ];
  return () => stops.forEach((stop) => stop());
}
