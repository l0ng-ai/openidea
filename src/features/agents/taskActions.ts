import { commands, type AgentTask } from "@/bindings";
import { writeClipboardText } from "@/platform/clipboard";
import { call } from "@/platform/ipc";
import { useFormFactor } from "@/platform/formFactor";
import { executeActionFrom, type Action } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import type { MenuItem } from "@/ui";
import { confirm, showError } from "@/workbench/messages";
import { pickItems, promptInput } from "@/workbench/inputDialogs";
import {
  canForkTask,
  CHANGES_KIND,
  changesKey,
  COMPARE_KIND,
  isBusy,
  isInterrupted,
  isWaitingForNetwork,
  SESSION_KIND,
} from "./model";
import { groupNameError, type OrganizeGroup } from "./organize";
import {
  archiveTask,
  deleteTaskGroup,
  dismissInterruptedTask,
  moveTasksToGroup,
  newTaskGroup,
  pinTasks,
  refreshSession,
  renameComparison,
  renameTaskGroup,
  resumeAllInterrupted,
  resumeTask,
  taskGroups,
  unarchiveTask,
  deleteTask,
  dockTask,
  forkTask,
  loadEntries,
  openComparison,
  openSubagent,
  openTask,
  openTaskInEditorLocation,
  renameTask,
  setSessionLocation,
  setTasksUnread,
  showImportSessions,
  stopTask,
  undockTask,
  useAgents,
  updateComposer,
  focusComposer,
} from "./store";
import { focusedSession, inputSession, onSessionFocusChange } from "./sessionFocus";
import { confirmDeleteTasks } from "./deleteTasksDialog";
import { focusedTaskListSelection, lastFocusedTaskListSelection, onTaskListSelectionChange } from "./taskListFocus";
import { clearContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { collectBatchTasks, comparisonBatchIdFromKey } from "./compareModel";
import {
  defaultAutomationsBackend,
  openAutomationDialog,
  openAutomations,
  refreshAutomations,
  useAutomations,
} from "./automationsModel";
import { useTaskListOptions } from "./taskListOptions";

/** The Agents tool window's options menu: where conversations open, sorting, a new list group, importing sessions. */
export function useAgentsHeaderMenu(): MenuItem[] {
  const location = useAgents((s) => s.sessionLocation);
  const runFilter = useAutomations((s) => s.automatedRunFilter);
  const sortBy = useTaskListOptions((s) => s.sortBy);
  // A phone shows conversations on its Agents page only (`sessionLocation()`).
  const phone = useFormFactor((s) => s.formFactor === "phone");
  return [
    // A radio pair: check marks only, no action icons beside them.
    ...(phone
      ? []
      : ([
          { kind: "action", action: "agents.useToolWindow", icon: "", checked: location === "toolWindow" },
          { kind: "action", action: "agents.useEditor", icon: "", checked: location === "editor" },
          { kind: "separator" },
        ] satisfies MenuItem[])),
    { kind: "action", action: "agents.automations", label: "Automations…", icon: "clock" },
    { kind: "action", action: "agents.openObservability", label: "Observability…", icon: "toolwindow-profiler" },
    {
      kind: "item",
      id: "automated-runs-filter",
      label: "Automated Runs",
      submenu: [
        {
          kind: "action",
          action: "agents.automatedRunsAttention",
          label: "Latest & Active",
          icon: "",
          checked: runFilter === "attention",
        },
        {
          kind: "action",
          action: "agents.automatedRunsAll",
          label: "Show All",
          icon: "",
          checked: runFilter === "all",
        },
        {
          kind: "action",
          action: "agents.automatedRunsHidden",
          label: "Hide All",
          icon: "",
          checked: runFilter === "hidden",
        },
      ],
    },
    {
      kind: "item",
      id: "sort-tasks",
      label: "Sort By",
      submenu: [
        {
          kind: "action",
          action: "agents.sortByCreated",
          label: "Created",
          icon: "",
          checked: sortBy === "created",
        },
        {
          kind: "action",
          action: "agents.sortByUpdated",
          label: "Updated",
          icon: "",
          checked: sortBy === "updated",
        },
      ],
    },
    { kind: "separator" },
    { kind: "action", action: "agents.newTaskGroup", label: "New Group…", icon: "plus" },
    { kind: "action", action: "agents.importSessions", icon: "download" },
  ];
}

export const canArchive = (task: AgentTask) => !isBusy(task.status) && task.status !== "archived";

function resolveTasks(arg: unknown): AgentTask[] {
  if (arg == null) arg = focusedTaskListSelection();
  if (!Array.isArray(arg)) return [];
  return [...new Set(arg)].flatMap((id: unknown) => {
    const task = typeof id === "string" ? useAgents.getState().tasks.get(id) : undefined;
    return task ? [task] : [];
  });
}

async function runTasks(tasks: AgentTask[], run: (task: AgentTask) => Promise<unknown>, title: string) {
  const errors: string[] = [];
  for (const task of tasks) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- archive/unarchive/delete mutate shared task and worktree state one task at a time
      await run(task);
    } catch (error) {
      errors.push(`${task.title}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length) await showError(title, errors.join("\n"));
}

async function confirmDelete(tasks: AgentTask[]) {
  if (!tasks.length) return;
  // `ask` is the shipped default: without settings (before they load) the dialog still asks.
  const policy = useProject.getState().settings?.agents?.deleteAgentSessions ?? "ask";
  // Without the question nothing removes a worktree: only the dialog offers that.
  const r =
    policy === "ask"
      ? await confirmDeleteTasks(tasks)
      : { removeWorktree: false, deleteSession: policy === "recordAndHistory" };
  if (!r) return;
  const errors: string[] = [];
  const left: string[] = [];
  for (const t of tasks) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- records go one at a time, in selection order
      const outcome = await deleteTask(t.id, t.isolation === "worktree" && r.removeWorktree, r.deleteSession);
      // A host of an earlier version answers without one.
      const history = (outcome as typeof outcome | null)?.history;
      // One notice for the whole selection: what the agent kept, and why, is the same reason often.
      if (history?.kind === "left") {
        left.push(
          history.sessions > 0
            ? tx`${t.title}: ${history.sessions} session records were kept — ${history.reason}`
            : tx`${t.title}: the agent's session records were kept — ${history.reason}`,
        );
      }
    } catch (error) {
      errors.push(`${t.title}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length) await showError(tx("Cannot delete agent tasks"), errors.join("\n"));
  if (left.length) {
    notifications().notify({
      level: "warning",
      title: tx("Some session records were kept"),
      body: left.join("\n"),
    });
  }
}

/** Asks for a name, then adds a group with `tasks` in it. */
async function promptNewGroup(tasks: readonly string[]) {
  const name = await promptInput({
    title: "New Group",
    label: "Group name:",
    okLabel: "Create",
    validate: (v) => groupNameError(v, taskGroups()),
  });
  if (name !== null) newTaskGroup(name.trim(), tasks);
}

async function promptRenameGroup(group: string) {
  const current = useAgents.getState().organize.groups.find((g) => g.id === group);
  if (!current) return;
  const name = await promptInput({
    title: "Rename Group",
    label: "Group name:",
    initial: current.name,
    okLabel: "Rename",
    validate: (v) => groupNameError(v, taskGroups(), current.name),
  });
  if (name !== null) renameTaskGroup(group, name.trim());
}

/** Persists a session's name. A blank name restores the automatic title. */
export async function commitSessionTitle(taskId: string, title: string): Promise<void> {
  try {
    await renameTask(taskId, title);
  } catch (e: unknown) {
    await showError(tx("Couldn't rename the task"), String(e));
  }
}

/** Persists a model comparison's name across its attempts and judge. A blank name restores the automatic title. */
export async function commitComparisonTitle(batchId: string, title: string): Promise<void> {
  try {
    await renameComparison(batchId, title);
  } catch (e: unknown) {
    await showError(tx("Couldn't rename the model comparison"), String(e));
  }
}

async function confirmRemoveGroup(group: string) {
  const current = useAgents.getState().organize.groups.find((g) => g.id === group);
  if (!current) return;
  if (
    await confirm({
      title: tx("Remove Group"),
      message: tx`Remove “${current.name}”? Its tasks move back to their status groups.`,
      ok: tx("Remove"),
      icon: "warning",
    })
  )
    deleteTaskGroup(group);
}

/** Pins and unpins of the selected tasks. */
function pinMenu(tasks: AgentTask[]): MenuItem[] {
  const isPinned = new Set(useAgents.getState().organize.pinned);
  const toPin = tasks.filter((t) => !isPinned.has(t.id));
  const toUnpin = tasks.filter((t) => isPinned.has(t.id));
  return [
    ...(toPin.length
      ? ([
          {
            kind: "action",
            action: "agents.pinTasks",
            label: toPin.length > 1 ? tx`Pin (${toPin.length})` : "Pin",
            icon: "pin",
            arg: toPin.map((t) => t.id),
          },
        ] satisfies MenuItem[])
      : []),
    ...(toUnpin.length
      ? ([
          {
            kind: "action",
            action: "agents.unpinTasks",
            label: toUnpin.length > 1 ? tx`Unpin (${toUnpin.length})` : "Unpin",
            icon: "pin",
            arg: toUnpin.map((t) => t.id),
          },
        ] satisfies MenuItem[])
      : []),
  ];
}

/** Marks the tasks unread, or read when they all are unread already. */
function unreadMenu(ids: string[]): MenuItem[] {
  const unread = useAgents.getState().unread;
  const allUnread = ids.every((id) => unread.has(id));
  return [
    {
      kind: "action",
      action: allUnread ? "agents.markTasksRead" : "agents.markTasksUnread",
      label: allUnread ? "Mark as Read" : "Mark as Unread",
      icon: "",
      arg: ids,
    },
  ];
}

/** Where the selected tasks go. */
function groupMenuItem(ids: string[]): MenuItem {
  const { groups, groupOf } = useAgents.getState().organize;
  return {
    kind: "item",
    id: "move-to-group",
    label: "Group",
    icon: "folder",
    submenu: groupSubmenu(
      ids,
      groups,
      ids.map((id) => groupOf[id]),
    ),
  };
}

/** The groups to move the tasks into; the one they all belong to is checked. */
function groupSubmenu(ids: string[], groups: OrganizeGroup[], current: Array<string | undefined>): MenuItem[] {
  return [
    ...groups.map((group): MenuItem => ({
      kind: "item",
      id: `group:${group.id}`,
      label: group.name,
      verbatim: true,
      checked: current.every((g) => g === group.id),
      run: () => moveTasksToGroup(ids, group.id),
    })),
    ...(groups.length ? ([{ kind: "separator" }] satisfies MenuItem[]) : []),
    { kind: "item", id: "group:new", label: "New Group…", icon: "plus", run: () => void promptNewGroup(ids) },
    ...(current.some(Boolean)
      ? ([
          {
            kind: "item",
            id: "group:none",
            label: "No Group",
            run: () => moveTasksToGroup(ids, null),
          },
        ] satisfies MenuItem[])
      : []),
  ];
}

/** A user group's row menu. `tasks` are the ones its row counts; `expand` opens the row. */
export function groupMenu(group: OrganizeGroup, tasks: readonly AgentTask[], expand: () => void): MenuItem[] {
  const archivable = tasks.filter(canArchive);
  // Items, not actions: their shortcuts don't act on a group.
  return [
    {
      kind: "item",
      id: "group:new-task",
      label: "New Task",
      icon: "plus",
      run: () => {
        expand();
        void executeActionFrom("menu", "agents.newTask", { group: group.id });
      },
    },
    {
      kind: "item",
      id: "group:archive",
      label: archivable.length > 1 ? tx`Archive (${archivable.length})` : "Archive",
      icon: "archive",
      disabled: !archivable.length,
      run: () =>
        void executeActionFrom(
          "menu",
          "agents.archiveTasks",
          archivable.map((t) => t.id),
        ),
    },
    { kind: "separator" },
    { kind: "action", action: "agents.renameTaskGroup", label: "Rename Group…", icon: "edit", arg: group.id },
    { kind: "action", action: "agents.removeTaskGroup", label: "Remove Group", icon: "close", arg: group.id },
  ];
}

/** The `Automations` status group header's context menu. */
export function automationsGroupMenu(): MenuItem[] {
  return [
    { kind: "item", id: "automations:open", label: "Open Automations", icon: "clock", run: () => openAutomations() },
    {
      kind: "item",
      id: "automations:new",
      label: "New Automation",
      icon: "plus",
      run: () => openAutomationDialog(),
    },
  ];
}

export const taskActions: Action[] = [
  {
    id: "agents.stopThisTurn",
    title: "Stop This Turn",
    category: "Agents",
    hidden: true,
    run: async ({ arg }) => {
      if (typeof arg !== "string" || !useAgents.getState().tasks.has(arg)) return;
      try {
        await stopTask(arg);
      } catch (error) {
        showError(tx("Couldn't stop the turn"), String(error));
      }
    },
  },
  {
    id: "agents.chooseReplyAgent",
    title: "Choose Agent for Next Message",
    category: "Agents",
    when: "agentInputAvailable",
    run: async ({ arg }) => {
      const state = useAgents.getState();
      const selection = arg as { task?: string; provider?: string } | undefined;
      const task = state.tasks.get(selection?.task ?? inputSession()?.taskId ?? "");
      if (!task || task.status === "archived") return;
      const available = state.providers.filter(
        (p) => p.installed && (p.id === task.provider || !state.hiddenProviders.includes(p.id)),
      );
      const provider =
        selection?.provider ??
        (
          await pickItems({
            title: "Choose Agent for Next Message",
            multiple: false,
            items: available.map((p) => ({ key: p.id, label: p.name })),
          })
        )?.[0];
      if (!available.some((p) => p.id === provider)) return;
      if (state.composers.get(task.id)?.targetProvider !== provider)
        updateComposer(task.id, { targetProvider: provider, targetConfig: undefined });
      focusComposer(task.id);
    },
  },
  {
    id: "agents.importSessions",
    title: "Import Sessions…",
    category: "Agents",
    icon: "download",
    when: "projectOpen",
    keywords: ["import", "other apps", "claude", "codex", "history", "transcript"],
    run: showImportSessions,
  },
  {
    id: "agents.retryConversation",
    title: "Retry Loading Conversation",
    category: "Agents",
    hidden: true,
    run: ({ arg }) => {
      const request = arg as { task?: unknown; subagent?: unknown } | null;
      if (typeof request?.task === "string" && (request.subagent == null || typeof request.subagent === "string"))
        return loadEntries(request.task, request.subagent ?? null);
    },
  },
  {
    id: "agents.useToolWindow",
    when: "formFactor != 'phone'",
    title: "Chat in Tool Window",
    category: "Agents",
    icon: "open-in-tool-window",
    run: () => setSessionLocation("toolWindow"),
  },
  {
    id: "agents.useEditor",
    when: "formFactor != 'phone'",
    title: "Chat in Editor",
    category: "Agents",
    icon: "editor-only",
    run: () => setSessionLocation("editor"),
  },
  {
    id: "agents.openTaskInEditor",
    title: "Open Agent Task in Editor",
    category: "Agents",
    hidden: true,
    run: ({ arg }) => {
      if (typeof arg === "string") openTaskInEditorLocation(arg);
    },
  },
  {
    id: "agents.openTask",
    title: "Open Agent Task",
    category: "Agents",
    hidden: true,
    run: ({ arg }) => {
      if (typeof arg === "string") openTask(arg);
      // `{ task, focus: false }`: a click in the task list opens the session and keeps focus there.
      else if (arg && typeof arg === "object" && typeof (arg as { task?: unknown }).task === "string") {
        const { task, focus } = arg as { task: string; focus?: unknown };
        openTask(task, { focus: focus !== false });
      }
    },
  },
  {
    id: "agents.dockTask",
    title: "Open Agent Task in Tool Window",
    category: "Agents",
    hidden: true,
    run: ({ arg }) => {
      if (typeof arg === "string") dockTask(arg);
    },
  },
  {
    id: "agents.undockTask",
    title: "Open Agent Task in Editor",
    category: "Agents",
    hidden: true,
    run: () => undockTask(),
  },
  {
    id: "agents.refreshSession",
    title: "Refresh Session",
    category: "Agents",
    icon: "refresh",
    enabled: ({ ctx, arg }) => canRefreshSession(resolveSingleTask(arg, ctx)),
    run: async ({ ctx, arg }) => {
      const task = resolveSingleTask(arg, ctx);
      if (!canRefreshSession(task)) return;
      await refreshSession(task.id);
    },
  },
  {
    id: "agents.exportMarkdown",
    title: "Export Conversation as Markdown…",
    description: "Saves the conversation's prompts, replies and tool calls to a Markdown file on this machine.",
    category: "Agents",
    icon: "export",
    when: "formFactor != 'phone'",
    keywords: ["export", "markdown", "save", "transcript", "chat", "md"],
    enabled: ({ ctx, arg }) => resolveSingleTask(arg, ctx) !== null,
    run: async ({ ctx, arg }) => {
      const task = resolveSingleTask(arg, ctx);
      if (task) await (await import("./exportMarkdown")).exportTaskAsMarkdown(task);
    },
  },
  {
    id: "agents.copySessionId",
    title: "Copy Agent Session ID",
    description: "Copies the agent's own id for the session, for resuming it in the agent's CLI.",
    category: "Agents",
    hidden: true,
    run: async ({ arg }) => {
      const task = resolveTasks([arg])[0];
      if (!task) return;
      try {
        const text = await call(commands.agentSessionId(task.id));
        if (!text) {
          notifications().notify({ level: "info", title: tx("The agent has not started this session yet") });
          return;
        }
        await writeClipboardText(text);
        void executeActionFrom("menu", "editor.showHint", { text: tx`Copied ${text}` });
      } catch (e) {
        notifications().notify({ level: "error", title: tx("Cannot copy the session ID"), body: String(e) });
      }
    },
  },
  {
    id: "agents.renameTask",
    title: "Rename Agent Task",
    category: "Agents",
    hidden: true,
    run: async ({ arg }) => {
      const task = resolveTasks([arg])[0];
      if (!task) return;
      const title = await promptInput({
        title: "Rename Agent Task",
        label: "Name",
        initial: task.title,
        okLabel: "Rename",
      });
      if (title !== null) await commitSessionTitle(task.id, title);
    },
  },
  {
    id: "agents.openSubagent",
    title: "Open Subagent",
    category: "Agents",
    when: "projectOpen && aiEnabled",
    run: async ({ arg }) => {
      const { task, subagent, focus } = (arg ?? {}) as { task?: string; subagent?: string; focus?: boolean };
      if (task && subagent) openSubagent(task, subagent, { focus: focus ?? true });
    },
  },
  {
    id: "agents.backToTask",
    title: "Back to Task",
    category: "Agents",
    icon: "arrow-left",
    enabled: () => {
      const input = maybeEditorService()?.activeInput?.();
      return input?.kind === SESSION_KIND && !!(input.data as { subagent?: string }).subagent;
    },
    run: async () => {
      const input = maybeEditorService()?.activeInput?.();
      if (input?.kind !== SESSION_KIND) return;
      const { task, subagent } = input.data as { task: string; subagent?: string };
      if (!subagent) return;
      await maybeEditorService()?.closeInput?.(input.key);
      openTask(task);
    },
  },
  {
    id: "agents.forkTask",
    title: "Fork Agent Task",
    category: "Agents",
    hidden: true,
    run: ({ arg }) => {
      const task = resolveTasks([arg])[0];
      if (task && canForkTask(task))
        return forkTask(task.id, null).catch((e: unknown) => showError(tx("Couldn't fork the task"), String(e)));
    },
  },
  {
    id: "agents.resumeTasks",
    title: "Resume Interrupted Agent Tasks",
    category: "Agents",
    hidden: true,
    run: ({ arg }) =>
      runTasks(
        resolveTasks(arg).filter((task) => isInterrupted(task) || isWaitingForNetwork(task)),
        (task) => resumeTask(task.id),
        tx("Couldn't resume agent tasks"),
      ),
  },
  {
    id: "agents.resumeAllInterrupted",
    title: "Resume All Interrupted Tasks",
    category: "Agents",
    icon: "agent-resume",
    when: "projectOpen",
    keywords: ["resume", "continue", "interrupted", "recover"],
    run: async () => {
      await resumeAllInterrupted().catch((e: unknown) =>
        showError(tx("Couldn't resume agent tasks"), e instanceof Error ? e.message : String(e)),
      );
    },
  },
  {
    id: "agents.dismissInterrupted",
    title: "Dismiss Interrupted State",
    category: "Agents",
    hidden: true,
    run: ({ arg }) =>
      runTasks(
        resolveTasks(arg).filter(isInterrupted),
        (task) => dismissInterruptedTask(task.id),
        tx("Couldn't update agent tasks"),
      ),
  },
  {
    id: "agents.archiveTasks",
    title: "Archive Agent Tasks",
    category: "Agents",
    hidden: true,
    // Without an argument the shortcut archives the task list's selection.
    keyWhen: "agentTaskListFocus",
    run: ({ arg }) =>
      runTasks(resolveTasks(arg).filter(canArchive), (task) => archiveTask(task.id), tx("Cannot archive agent tasks")),
  },
  {
    id: "agents.unarchiveTasks",
    title: "Unarchive Agent Tasks",
    category: "Agents",
    hidden: true,
    run: ({ arg }) =>
      runTasks(
        resolveTasks(arg).filter((task) => task.status === "archived"),
        (task) => unarchiveTask(task.id),
        tx("Cannot unarchive agent tasks"),
      ),
  },
  {
    id: "agents.deleteTasks",
    title: "Delete Agent Tasks",
    category: "Agents",
    hidden: true,
    // Without an argument the shortcut deletes the task list's selection.
    keyWhen: "agentTaskListFocus",
    run: ({ arg }) => confirmDelete(resolveTasks(arg)),
  },
  {
    id: "agents.pinTasks",
    title: "Pin Agent Tasks",
    category: "Agents",
    hidden: true,
    run: ({ arg }) =>
      pinTasks(
        resolveTasks(arg).map((task) => task.id),
        true,
      ),
  },
  {
    id: "agents.unpinTasks",
    title: "Unpin Agent Tasks",
    category: "Agents",
    hidden: true,
    run: ({ arg }) =>
      pinTasks(
        resolveTasks(arg).map((task) => task.id),
        false,
      ),
  },
  {
    id: "agents.markTasksUnread",
    title: "Mark Agent Tasks as Unread",
    category: "Agents",
    hidden: true,
    run: ({ arg }) =>
      setTasksUnread(
        resolveTasks(arg).map((task) => task.id),
        true,
      ),
  },
  {
    id: "agents.markTasksRead",
    title: "Mark Agent Tasks as Read",
    category: "Agents",
    hidden: true,
    run: ({ arg }) =>
      setTasksUnread(
        resolveTasks(arg).map((task) => task.id),
        false,
      ),
  },
  {
    id: "agents.newTaskGroup",
    title: "New Agent Task Group",
    category: "Agents",
    hidden: true,
    run: ({ arg }) =>
      promptNewGroup(Array.isArray(arg) ? arg.filter((id): id is string => typeof id === "string") : []),
  },
  {
    id: "agents.renameTaskGroup",
    title: "Rename Agent Task Group",
    category: "Agents",
    hidden: true,
    run: ({ arg }) => {
      if (typeof arg === "string") return promptRenameGroup(arg);
    },
  },
  {
    id: "agents.removeTaskGroup",
    title: "Remove Agent Task Group",
    category: "Agents",
    hidden: true,
    run: ({ arg }) => {
      if (typeof arg === "string") return confirmRemoveGroup(arg);
    },
  },
  {
    id: "agents.openComparison",
    title: "Open Model Comparison",
    category: "Agents",
    icon: "scale",
    when: "projectOpen && agentComparisonAvailable",
    run: ({ arg }) => {
      const batchId = typeof arg === "string" && arg ? arg : activeComparisonBatchId();
      if (batchId) openComparison(batchId);
    },
  },
  {
    id: "agents.renameComparison",
    title: "Rename Model Comparison",
    category: "Agents",
    icon: "edit",
    enabled: ({ ctx, arg }) =>
      (typeof arg === "string" && arg.length > 0) || (Boolean(ctx.projectOpen) && activeComparisonBatchId() !== null),
    run: async ({ arg }) => {
      const batchId = typeof arg === "string" && arg ? arg : activeComparisonBatchId();
      if (!batchId) return;
      const {
        attempts,
        judge,
        title: currentTitle,
      } = collectBatchTasks(useAgents.getState().tasks.values(), batchId, true);
      if (attempts.length === 0 && !judge) return;
      // Matches `agents.renameTask`: dialog requires a non-blank name, while inline tab rename accepts blank to restore.
      const title = await promptInput({
        title: "Rename Model Comparison",
        label: "Name",
        initial: currentTitle,
        okLabel: "Rename",
      });
      if (title !== null) await commitComparisonTitle(batchId, title);
    },
  },
];

function canRefreshSession(task: AgentTask | null): task is AgentTask {
  if (!task || task.status !== "ready") return false;
  const imported = !!task.imported;
  const base = useAgents.getState().providers.find((p) => p.id === task.provider)?.base ?? task.provider;
  if (!imported && base !== "opencode") return false;
  if (!imported) return true;
  // The local prompt can reach the transcript before the task update.
  return !useAgents
    .getState()
    .entries.get(task.id)
    ?.some((e) => e.type === "user" && e.sentMs != null);
}

/** Resolves the single task, from an explicit argument, the focused task list, or the active session. */
function resolveSingleTask(arg: unknown, ctx?: Record<string, unknown>): AgentTask | null {
  const tasks = useAgents.getState().tasks;
  if (typeof arg === "string") return tasks.get(arg) ?? null;
  if (Array.isArray(arg)) {
    return arg.length === 1 && typeof arg[0] === "string" ? (tasks.get(arg[0]) ?? null) : null;
  }
  if (arg != null) return null;
  const listKeys = ctx?.agentTaskListFocus ? lastFocusedTaskListSelection() : focusedTaskListSelection();
  if (listKeys.length > 0) return listKeys.length === 1 ? (tasks.get(listKeys[0]!) ?? null) : null;
  const focusedId = focusedSession()?.taskId;
  if (focusedId) return tasks.get(focusedId) ?? null;
  const activeInput = maybeEditorService()?.activeInput?.();
  if (activeInput?.kind === SESSION_KIND) {
    const taskId = (activeInput.data as { task?: string } | undefined)?.task;
    if (taskId) return tasks.get(taskId) ?? null;
  }
  const fallbackId = inputSession()?.taskId ?? useAgents.getState().docked;
  return fallbackId ? (tasks.get(fallbackId) ?? null) : null;
}

/** Resolves the comparison `batchId` associated with the focused task list selection or active task view. */
export function activeComparisonBatchId(): string | null {
  const tasks = useAgents.getState().tasks;
  const listKeys = focusedTaskListSelection();
  if (listKeys.length > 0) {
    const batchIds = new Set<string>();
    for (const key of listKeys) {
      const rowBatch = comparisonBatchIdFromKey(key);
      if (rowBatch) {
        batchIds.add(rowBatch);
      } else {
        const bid = tasks.get(key)?.batch?.id;
        if (bid) batchIds.add(bid);
      }
    }
    if (batchIds.size === 1) return [...batchIds][0]!;
  }
  const activeInput = maybeEditorService()?.activeInput?.();
  if (activeInput?.kind === COMPARE_KIND) {
    const bid = (activeInput.data as { batchId?: string } | undefined)?.batchId;
    if (bid) return bid;
  }
  if (activeInput?.kind === SESSION_KIND || activeInput?.kind === CHANGES_KIND) {
    const taskId = (activeInput.data as { task?: string } | undefined)?.task;
    const bid = taskId ? tasks.get(taskId)?.batch?.id : undefined;
    if (bid) return bid;
  }
  const focusedId = focusedSession()?.taskId ?? inputSession()?.taskId ?? useAgents.getState().docked;
  if (focusedId) {
    const bid = tasks.get(focusedId)?.batch?.id;
    if (bid) return bid;
  }
  return null;
}

/** Keeps the `agentComparisonAvailable` context key synchronized with the active task / selection. */
export function trackComparisonAvailability(): () => void {
  const update = () => setContext("agentComparisonAvailable", activeComparisonBatchId() !== null);
  update();
  const unsubStore = useAgents.subscribe((s, prev) => {
    if (s.tasks !== prev.tasks || s.docked !== prev.docked) update();
  });
  const unsubEditor = maybeEditorService()?.onActiveInputChange?.(update) ?? (() => {});
  const unsubFocus = onSessionFocusChange(update);
  const unsubList = onTaskListSelectionChange(update);
  return () => {
    unsubStore();
    unsubEditor();
    unsubFocus();
    unsubList();
    clearContext("agentComparisonAvailable");
  };
}

/**
 * The task rows' menu. `below` lists the tasks under a single selected one in its section,
 * for Archive All Below.
 */
export function taskMenu(
  tasks: AgentTask[],
  below: AgentTask[] = [],
  options?: { comparisonBatchId?: string; phoneActions?: MenuItem[] },
): MenuItem[] {
  if (!tasks.length) return [];
  const ids = tasks.map((task) => task.id);
  const task = tasks[0]!;
  const multiple = tasks.length > 1;
  const archived = tasks.filter((task) => task.status === "archived").length;
  const interrupted = tasks.filter(isInterrupted);
  const archivable = tasks.filter(canArchive).length;
  const archivableBelow = multiple ? [] : below.filter(canArchive);
  const parentAutomation =
    !multiple && task.automation
      ? useAutomations.getState().snapshot.automations.find((a) => a.id === task.automation!.automationId)
      : undefined;
  const firstBatchId = task.batch?.id;
  const sharedBatchId = firstBatchId && tasks.every((t) => t.batch?.id === firstBatchId) ? firstBatchId : undefined;
  const comparisonBatchId = options?.comparisonBatchId;
  const renameBatchId = comparisonBatchId ?? (multiple ? sharedBatchId : undefined);
  return [
    ...(!comparisonBatchId && sharedBatchId
      ? ([
          {
            kind: "item",
            id: "comparison:open",
            label: "Open Model Comparison",
            icon: "scale",
            run: () => openComparison(sharedBatchId),
          },
          { kind: "separator" },
        ] satisfies MenuItem[])
      : []),
    ...(interrupted.length
      ? ([
          {
            kind: "action",
            action: "agents.resumeTasks",
            label: multiple ? tx`Resume (${interrupted.length})` : "Resume",
            icon: "agent-resume",
            arg: interrupted.map((t) => t.id),
          },
          {
            kind: "action",
            action: "agents.dismissInterrupted",
            label: "Dismiss Interrupted State",
            icon: "close",
            arg: interrupted.map((t) => t.id),
          },
          { kind: "separator" },
        ] satisfies MenuItem[])
      : []),
    ...(parentAutomation
      ? ([
          {
            kind: "item",
            id: "automation:open",
            label: "Open Automation",
            icon: "clock",
            run: () => openAutomations({ automationId: parentAutomation.id }),
          },
          {
            kind: "item",
            id: "automation:toggle",
            label: parentAutomation.enabled ? "Pause Schedule" : "Resume Schedule",
            icon: parentAutomation.enabled ? "pause" : "resume",
            run: () =>
              void defaultAutomationsBackend
                .setEnabled(parentAutomation.id, !parentAutomation.enabled)
                .then(() => refreshAutomations())
                .catch((e: unknown) => showError(tx("Couldn't update automation"), String(e))),
          },
          { kind: "separator" },
        ] satisfies MenuItem[])
      : []),
    ...pinMenu(tasks),
    ...(renameBatchId
      ? ([
          {
            kind: "action",
            action: "agents.renameComparison",
            label: "Rename…",
            icon: "edit",
            arg: renameBatchId,
          },
        ] satisfies MenuItem[])
      : !multiple
        ? ([
            { kind: "action", action: "agents.renameTask", label: "Rename…", icon: "edit", arg: task.id },
            { kind: "action", action: "agents.copySessionId", label: "Copy Session ID", icon: "copy", arg: task.id },
          ] satisfies MenuItem[])
        : []),
    ...(!multiple && canRefreshSession(task)
      ? ([{ kind: "action", action: "agents.refreshSession", icon: "refresh", arg: task.id }] satisfies MenuItem[])
      : []),
    ...unreadMenu(ids),
    { kind: "separator" },
    ...(!multiple && task.capabilities?.fork && task.status !== "archived"
      ? ([
          {
            kind: "action",
            action: "agents.forkTask",
            label: "Fork",
            icon: "branch",
            arg: task.id,
            disabled: !canForkTask(task),
          },
        ] satisfies MenuItem[])
      : []),
    ...(!multiple && !options?.phoneActions
      ? ([
          {
            kind: "item",
            id: "changes:open",
            label: "Show Changes",
            icon: "diff",
            run: () =>
              void maybeEditorService()?.openInput(
                { kind: CHANGES_KIND, key: changesKey(task.id), data: { task: task.id } },
                { focus: true },
              ),
          },
          ...(!comparisonBatchId
            ? ([
                {
                  kind: "action",
                  action: "agents.exportMarkdown",
                  label: "Export as Markdown…",
                  icon: "export",
                  arg: task.id,
                },
              ] satisfies MenuItem[])
            : []),
        ] satisfies MenuItem[])
      : []),
    groupMenuItem(ids),
    ...(options?.phoneActions ?? []),
    { kind: "separator" },
    ...(archived
      ? ([
          {
            kind: "action",
            action: "agents.unarchiveTasks",
            label: multiple ? tx`Unarchive (${archived})` : "Unarchive",
            arg: ids,
          },
        ] satisfies MenuItem[])
      : []),
    ...(!options?.phoneActions || archivable
      ? ([
          {
            kind: "action",
            action: "agents.archiveTasks",
            label: multiple ? tx`Archive (${archivable})` : "Archive",
            icon: "archive",
            arg: ids,
            disabled: !archivable,
          },
        ] satisfies MenuItem[])
      : []),
    ...(archivableBelow.length
      ? ([
          {
            kind: "item",
            id: "archive-below",
            label: "Archive All Below",
            icon: "archive",
            run: () =>
              void executeActionFrom(
                "menu",
                "agents.archiveTasks",
                archivableBelow.map((t) => t.id),
              ),
          },
        ] satisfies MenuItem[])
      : []),
    {
      kind: "action",
      action: "agents.deleteTasks",
      label: multiple ? tx`Delete (${tasks.length})…` : "Delete…",
      arg: ids,
    },
  ];
}
