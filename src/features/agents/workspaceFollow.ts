/**
 * Workspace follow: while the active editor tab is a session of a task that runs in a worktree
 * outside the project, the Projects explorer lists that worktree as a contributed root and
 * reveals it, the Commit tool window selects its repository, and the Git log opens a read-only
 * tab for it. Task switch away / end, gate off or project change undoes all of it.
 */
import type { AgentTask } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { auxiliaryWindow } from "@/platform/auxWindow";
import { tx, txPart } from "@/platform/i18n";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
import {
  maybeEditorService,
  notifications,
  registerProjectViewRoot,
  type EditorInput,
} from "@/workbench/contributions";
import { resolveAgentSettings } from "@/platform/agentSettings";
import { SESSION_KIND } from "./model";
import { useAgents } from "./store";

/** Only the first follow of a window says what is happening; the user knows afterwards. */
let notified = false;
/** Task id and its cwd currently followed, with what has to be undone. */
let followed: { id: string; cwd: string; root?: () => void } | null = null;

const activeTaskId = (input: EditorInput | null | undefined) =>
  input?.kind === SESSION_KIND ? ((input.data as { task?: string } | undefined)?.task ?? null) : null;

/** Whether the active task should be followed: a worktree outside the project's root. */
function followTarget(id: string | null): AgentTask | null {
  if (auxiliaryWindow()) return null;
  if (resolveAgentSettings(useProject.getState().settings?.agents).navigation.followWorktree === false) return null;
  const project = useProject.getState().project;
  if (!project || !id) return null;
  const task = useAgents.getState().tasks.get(id);
  if (!task || task.isolation !== "worktree" || !task.cwd) return null;
  return isSameOrInside(task.cwd, project.root) ? null : task;
}

/** Explains the move once, with the way to turn it off at hand. */
function notifyFollowed(task: AgentTask) {
  if (notified) return;
  notified = true;
  notifications().notify({
    group: "vcs",
    level: "info",
    key: "agents.worktree-follow",
    title: tx`Following ${txPart(task.title)}'s worktree`,
    actions: [
      {
        label: "Turn off",
        run: () => void turnOff(),
      },
    ],
  });
}

/** The notification's "Turn off": writes the setting, whose `settingsChanged` re-read flips the gate. */
async function turnOff() {
  try {
    const settings = await call(commands.settingsSet("project", "agents.navigation.followWorktree", "false"));
    useProject.setState({ settings });
  } catch (e) {
    console.warn("cannot turn off workspace follow", e);
  }
}

/** Undoes the current follow. The Git side (repo save/restore, log tab, reset guard) is the
 * vcs feature's own: the first follow of a chain saves the pre-follow repo and the final
 * unfollow restores it; a mid-chain one (switching worktrees) keeps it saved. */
function unfollow(restore = true) {
  if (!followed) return;
  followed.root?.();
  followed.root = undefined;
  void executeAction("vcs.unfollowExternalRoot", restore ? followed.cwd : { root: followed.cwd, restore: false });
  followed = null;
}

function cleanup() {
  unfollow();
}

/** Re-points the follow at `task`; the same task and cwd is a no-op. */
async function follow(task: AgentTask) {
  if (followed?.id === task.id && followed.cwd === task.cwd) return;
  unfollow(false);
  followed = { id: task.id, cwd: task.cwd };
  // The folder is real even when its Git registration fails: the explorer root stays.
  followed.root = registerProjectViewRoot({
    id: `agents.worktree:${task.id}`,
    label: task.title,
    icon: "folder-github",
    detail: task.cwd.split("/").filter(Boolean).pop(),
    path: task.cwd,
  });
  void executeAction("project.reveal", task.cwd);
  notifyFollowed(task);
  // Not a Git repository (or registration refused): no Changes selection, no log tab.
  // vcs.followExternalRoot registers, waits for the refresh the registration must reach, then
  // selects, so the store's reset (a selected repo missing from vcs_roots falls back to the
  // first root) cannot fight us; a mid-follow reset is re-asserted there.
  await executeAction("vcs.followExternalRoot", task.cwd);
}

/** Called from activate(): returns the disposer that stops following and undoes everything. */
export function activateWorkspaceFollow(): () => void {
  const update = () => {
    if (!offInput) offInput = maybeEditorService()?.onActiveInputChange?.(() => update());
    const target = followTarget(activeTaskId(maybeEditorService()?.activeInput?.()));
    if (!target) {
      cleanup();
      return;
    }
    void follow(target);
  };
  let offInput = maybeEditorService()?.onActiveInputChange?.(() => update());
  const offTasks = useAgents.subscribe((s) => {
    if (followed && !s.tasks.has(followed.id)) {
      // The task ended: its worktree's rows and log tab go with it.
      cleanup();
      return;
    }
    const current = followed ? s.tasks.get(followed.id) : undefined;
    if (followed && current && current.cwd !== followed.cwd) void follow(current);
  });
  let projectRoot = useProject.getState().project?.root;
  const offProject = useProject.subscribe((s) => {
    if (s.project?.root !== projectRoot) {
      // Another project: its tasks and repositories are not ours to touch.
      projectRoot = s.project?.root;
      cleanup();
      update();
      return;
    }
    if (s.settings?.agents?.navigation) update();
  });
  const offEvents = onIdeEvent("settingsChanged", (e) => {
    if (!e.key || e.key.startsWith("agents.navigation")) update();
  });
  return () => {
    offInput?.();
    offTasks();
    offProject();
    offEvents();
    cleanup();
    notified = false;
  };
}
