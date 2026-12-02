/** Reopen in Container: the local project's dev container, opened as a remote project. */
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { openRemoteProject } from "@/workbench/projectWindow";

/**
 * Checks `hostRequirements` (`cpus`, `memory`, `storage`) in `devcontainer.json` against
 * this machine and the Docker VM before building. Returns `false` when the user cancels.
 */
async function confirmHostRequirements(folder: string, config = ""): Promise<boolean> {
  if (!isTauri() || typeof commands.remoteDevcontainerCheckRequirements !== "function") return true;
  let check;
  try {
    check = await call(commands.remoteDevcontainerCheckRequirements(folder, config));
  } catch {
    return true;
  }
  if (check.met || !check.shortfalls.length) return true;
  const details = check.shortfalls.map((s) => `• ${s.message}`).join("\n");
  return confirm({
    title: tx("Host Requirements Not Met"),
    message: tx`This dev container declares host requirements that exceed available resources:\n\n${details}\n\nBuild and open anyway?`,
    ok: tx("Continue Anyway"),
    icon: "warning",
  });
}

/**
 * Builds or starts the dev container of this window's local project (its `devcontainer.json`)
 * and opens the project there. The folder must be trusted: building it runs the project's commands.
 */
export async function reopenInContainer(): Promise<void> {
  const project = useProject.getState().project;
  if (!project || isRemoteWindow()) return;
  try {
    if (!(await confirmHostRequirements(project.root))) return;
    await openRemoteProject({ kind: "devContainer", folder: project.root, config: "" }, project.root);
  } catch (e) {
    if (isCancelled(e)) return;
    notifications().notify({
      group: "remote",
      level: "error",
      title: tx("Could not reopen the project in a container"),
      body: e instanceof Error ? e.message : String(e),
    });
  }
}
