/**
 * Coding agents (Claude Code, Codex, Gemini CLI over ACP, run by `ide-agent`): the
 * Agents tool window lists tasks by what they need from the user, a task opens as an
 * editor tab (its changed files in a Changes tab beside it), and New Task is an editor page.
 */
import { createElement } from "react";
import { onPhoneReconnect } from "@/phone/session";
import { phoneServes } from "@/phone/route";
import { registerActions, executeAction } from "@/platform/actions";
import { lazyFunction } from "@/platform/lazyFunction";
import { useProject } from "@/platform/project";
import { registerEditorContribution } from "@/editor/api";
import { projectLocation, useRemote } from "@/platform/remote";
import { resolveAgentSettings } from "@/platform/agentSettings";
import { tx } from "@/platform/i18n";
import { clearContext, setContext } from "@/platform/context";
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { Badge, lazyComponent, lazyWhen } from "@/ui";
import { isVirtualUri } from "@/platform/virtualDocs";
import { call, commands } from "@/platform/ipc";
import {
  type CommitMessageTarget,
  maybeEditorService,
  notifyTabTitlesChanged,
  provideAgentsService,
  registerAgentContextSource,
  registerEditorDropHandler,
  registerEditorKind,
  registerMenuGroup,
  registerMenuSlotItem,
  registerOverlay,
  registerRunningAgentTasksProvider,
  registerStatusItem,
  registerTitleItem,
  registerToolWindow,
  toolWindowService,
  useWorkbenchSlots,
} from "@/workbench/contributions";
import { aiFeaturesEnabled, useAiPolicy } from "@/platform/aiPolicy";
import { NewTaskTitleItem } from "./NewTaskTitleItem";
import { activateSettingsPages } from "./settingsPages";
import {
  AUTOMATIONS_KIND,
  CHANGES_KIND,
  USAGE_KIND,
  COMPARE_KIND,
  HOME_KIND,
  MCP_PAGE,
  OBSERVABILITY_KIND,
  OBSERVABILITY_PAGE,
  REGISTRY_PAGE,
  SESSION_KIND,
  SWARM_KIND,
  TASK_DRAG,
  TOOL_WINDOW,
  waitingTasks,
  swarmKey,
} from "./model";
import { collectBatchTasks } from "./compareModel";
import {
  AUTOMATION_PROMPT_KIND,
  backToAutomation,
  closeAutomationDialog,
  confirmDiscardAutomationPrompt,
  hasUnsavedAutomationPrompt,
  openAutomationDialog,
  openAutomationPrompt,
  openAutomations,
  refreshAutomations,
  setAutomatedRunFilter,
  useAutomations,
} from "./automationsModel";
import type { TurnUsageTarget } from "./observabilityModel";
import { hasSelection, trackEditorCopies } from "./references";
import { activateAgentDiffReview } from "./AgentDiffReview";
import { registerSelectionButton } from "./selectionButton";
import { registerReviewActions } from "./review/actions";
import { reviewExtension } from "./review/editor";
import { ReviewStatus } from "./review/ReviewStatus";
import { sendToAgent } from "./terminalAgent";
import { copyAgentReferenceActions, registerCopyAgentReference } from "./copyReference";
import { diagnoseTestFailure, isTestFailure } from "./testFailure";
import {
  cancelOptimization,
  canOptimizePrompt,
  canUndoOptimization,
  composerKeyOf,
  isOptimizing,
  optimizePrompt,
  undoOptimization,
} from "./optimizePrompt";
import { focusedSession, inputSession } from "./sessionFocus";
import { cycleFocusedEffort } from "./effortFocus";
import { clearAgentTabFontZoom } from "./fontZoom";
import {
  activeAgentTasks,
  agentIcon,
  closeActiveTask,
  closeAndNewTask,
  connect,
  disconnect,
  draftAgentIcon,
  hasUnsentImages,
  openTaskWithPrompt,
  refreshModels,
  refreshProviders,
  refreshTaskModels,
  releaseClosedTaskCache,
  setAutoResumeOnce,
  startNewTask,
  trackNetworkOnline,
  trackAgentPreferences,
  trackRemovedElsewhere,
  useAgents,
} from "./store";
import { TaskStatusMark } from "./TaskStatusMark";
import { useSwarms } from "./swarm";
import {
  commitComparisonTitle,
  commitSessionTitle,
  taskActions,
  taskMenu,
  trackComparisonAvailability,
  useAgentsHeaderMenu,
} from "./taskActions";
import { useTaskListOptions } from "./taskListOptions";
import { sortTasksBy } from "./storeOrganize";
import { installReadAloud } from "./readAloud";
import { useTaskSwitcher } from "./taskSwitcher/switcherStore";
import { replyActions } from "./replyActions";
import { copyImageAction } from "./imageActions";
import { watchAppBadge } from "./appBadge";
import { watchTaskbarFlash } from "./taskbarFlash";
import { activateTaskWindows, moveTaskToWindow, prepareTaskWindowInput, taskTabClosed } from "./taskWindows";
import { activateWorkspaceFollow } from "./workspaceFollow";
import { auxiliaryWindow } from "@/platform/auxWindow";

export { activateSettingsPages } from "./settingsPages";

function AutomationPromptMark() {
  const changed = useAutomations((s) => s.draftPrompt !== (s.dialog.editing?.prompt.text ?? ""));
  return changed ? createElement(Badge, { dot: true, tone: "accent", children: tx("Unsaved prompt changes") }) : null;
}

function isCommitMessageTarget(arg: unknown): arg is CommitMessageTarget {
  const target = arg as Partial<CommitMessageTarget> | undefined;
  return (
    typeof target?.changes === "function" &&
    typeof target.revision === "function" &&
    typeof target.setMessage === "function"
  );
}

function trackAgentButtonSetting(): () => void {
  const sync = () => setContext("commitAgentButton", workflowSettings().vcs.commit.agentButton && aiFeaturesEnabled());
  sync();
  const stop = onWorkflowSettingsChange(
    (s) => s.vcs.commit.agentButton,
    () => sync(),
  );
  const offPolicy = useAiPolicy.subscribe(sync);
  return () => {
    stop();
    offPolicy();
    clearContext("commitAgentButton");
  };
}

function trackAutomationPromptDirty(): () => void {
  const sync = () => setContext("unsavedAutomationPrompt", hasUnsavedAutomationPrompt());
  sync();
  const off = useAutomations.subscribe(sync);
  return () => {
    off();
    clearContext("unsavedAutomationPrompt");
  };
}

function trackUnsentImages(): () => void {
  const sync = () => setContext("unsentAgentImages", hasUnsentImages());
  sync();
  const off = useAgents.subscribe((s, prev) => {
    if (s.composers !== prev.composers || s.stashes !== prev.stashes || s.queuedEdits !== prev.queuedEdits) sync();
  });
  return () => {
    off();
    clearContext("unsentAgentImages");
  };
}

function trackTabIcons(): () => void {
  return useAgents.subscribe((s, prev) => {
    if (s.providers === prev.providers && s.draft.provider === prev.draft.provider) return;
    if (draftAgentIcon(s.providers, s.draft.provider) !== draftAgentIcon(prev.providers, prev.draft.provider))
      notifyTabTitlesChanged();
  });
}

/** A lightweight editor window has agents only once it shows a conversation. */
const agentsHere = () => !auxiliaryWindow() || useAgents.getState().loaded;

const observability = () => import("./observabilityModel");
const openSessionUsage = lazyFunction(observability, "openSessionUsage");
const openWorkspaceObservability = lazyFunction(observability, "openWorkspaceObservability");

export function activate(): () => void {
  const sync = (root: string | null | undefined) => {
    disconnect();
    if (root) void connect().catch((e: unknown) => console.warn("agents unavailable", e));
    void refreshAutomations();
  };
  let prevLocation = projectLocation(useProject.getState().project?.root);
  let prevSession = useRemote.getState().session;
  sync(useProject.getState().project?.root);
  const disposers = [
    activateTaskWindows(),
    trackAutomationPromptDirty(),
    trackUnsentImages(),
    trackTabIcons(),
    trackAgentPreferences(),
    activateWorkspaceFollow(),
    trackRemovedElsewhere(),
    trackNetworkOnline(),
    onPhoneReconnect({
      async resume(signal) {
        if (phoneServes("agent_subscribe") || phoneServes("agent_subscribe_mobile")) await connect(signal);
      },
    }),
    registerRunningAgentTasksProvider({
      running: activeAgentTasks,
      setAutoResumeOnce,
    }),
    activateSettingsPages(),
    activateAgentDiffReview(),
    trackEditorCopies(),
    trackComparisonAvailability(),
    registerActions(copyAgentReferenceActions),
    registerCopyAgentReference(),
    watchTaskbarFlash(),
    watchAppBadge(),
    registerAgentContextSource({
      id: "changes",
      title: "Changes",
      description: "Files with uncommitted changes",
      icon: "diff",
      resolve: async () => {
        const changed = await call(commands.vcsStatus());
        return changed.length ? { kind: "files", paths: changed.map((f) => f.path) } : null;
      },
    }),
    // The performance harness (`perf/`): long conversations to switch between and scroll.
    import.meta.env.DEV || import.meta.env.MODE === "perf"
      ? registerActions([
          {
            id: "agents.openSampleConversations",
            title: "Open Sample Conversations",
            category: "Agents",
            hidden: true,
            run: async ({ arg }) => {
              const { tasks = 2, turns = 150 } = (arg ?? {}) as {
                tasks?: number;
                turns?: number;
              };
              const { openSampleConversations } = await import("./sampleConversation");
              openSampleConversations(tasks, turns);
            },
          },
        ])
      : () => {},
    useProject.subscribe((s, prev) => {
      if (s.project !== prev.project) {
        const nextLocation = projectLocation(s.project?.root);
        const nextSession = useRemote.getState().session;
        const locationChanged = nextLocation !== prevLocation;
        const sessionChanged = nextSession !== prevSession;
        prevLocation = nextLocation;
        prevSession = nextSession;
        if (locationChanged && useAutomations.getState().promptEditor !== "inline") {
          closeAutomationDialog();
        }
        if (locationChanged || sessionChanged || s.project?.trusted !== prev.project?.trusted) {
          sync(s.project?.root);
          return;
        }
      }
      // What new tasks start with comes from the agents' list.
      if (
        (s.settings?.agents?.newTaskApprovals !== prev.settings?.agents?.newTaskApprovals ||
          s.settings?.agents?.defaultAgent !== prev.settings?.agents?.defaultAgent) &&
        s.project?.root
      )
        void refreshProviders();
    }),
    // Placement settings only change the registered defaults: a saved toolbar layout or a
    // persisted panel placement always wins, so re-registering moves nothing the user set.
    (() => {
      const settings = () => resolveAgentSettings(useProject.getState().settings?.agents);
      const retitle = () =>
        registerTitleItem({
          id: "agents.newTask",
          title: "New Agent Task",
          align: settings().placement.topMenu === "left-before-project" ? "left" : "right",
          priority: 10,
          component: NewTaskTitleItem,
        });
      const retool = () =>
        registerToolWindow({
          id: TOOL_WINDOW,
          title: "Agents",
          icon: "toolwindow-agents",
          anchor: settings().placement.panel === "left" ? "left" : "right",
          order: 0.5,
          component: lazyComponent(() => import("./AgentsView").then((m) => m.AgentsView), { prefetch: true }),
          headerMenu: useAgentsHeaderMenu,
          plainTitle: true,
          headerActions: lazyComponent(() => import("./AgentsView").then((m) => m.AgentsHeaderActions)),
          useBadge: () => {
            const n = useAgents((s) => waitingTasks(s.tasks.values(), s.unread).length);
            return n || null;
          },
        });
      let stopTitle = retitle();
      let stopTool = retool();
      // Resolved placement on both sides: a partial settings object reads the same here
      // as at registration.
      const stopTrack = useProject.subscribe((_s, prev) => {
        const next = settings().placement;
        const before = resolveAgentSettings(prev.settings?.agents).placement;
        if (next.topMenu !== before.topMenu) {
          stopTitle();
          stopTitle = retitle();
        }
        if (next.panel !== before.panel) {
          stopTool();
          stopTool = retool();
        }
      });
      // Re-registration replaces the stops; cleanup must stop the live contributions, not the first.
      return () => {
        stopTrack();
        stopTool();
        stopTitle();
      };
    })(),
    registerOverlay({
      id: "agents.importSessions",
      component: lazyWhen(
        () => useAgents((s) => s.importOpen),
        () => import("./ImportSessionsDialog").then((m) => m.ImportSessionsOverlay),
      ),
    }),
    registerOverlay({
      id: "agents.taskSwitcher",
      component: lazyWhen(
        () => useTaskSwitcher((s) => s.open),
        () => import("./taskSwitcher/TaskSwitcher").then((m) => m.TaskSwitcherOverlay),
      ),
    }),
    registerOverlay({
      id: "agents.automationDialog",
      component: lazyWhen(
        () => useAutomations((s) => s.dialog.open),
        () => import("./AutomationDialog").then((m) => m.AutomationDialog),
      ),
    }),
    registerEditorKind({
      kind: AUTOMATIONS_KIND,
      component: lazyComponent(() => import("./AutomationsEditor").then((m) => m.AutomationsEditor)),
      title: () => "Agent Automations",
      icon: () => "clock",
      restorable: true,
      keepAlive: true,
    }),
    registerEditorKind({
      kind: AUTOMATION_PROMPT_KIND,
      component: lazyComponent(() => import("./AutomationDialog").then((m) => m.AutomationPromptEditor)),
      title: ({ data }) => (typeof data === "string" && data ? `${data} · ${tx("Prompt")}` : tx("Automation Prompt")),
      icon: () => "clock",
      trailing: () => createElement(AutomationPromptMark),
      standalone: true,
      singleton: true,
      keepAlive: true,
      canNavigate: (_input, open) => open,
      onClose: () => {
        if (useAutomations.getState().dialog.open) useAutomations.setState({ promptEditor: "returned" });
      },
    }),
    registerEditorKind({
      kind: OBSERVABILITY_KIND,
      component: lazyComponent(() =>
        import("./WorkspaceObservabilityEditor").then((m) => m.WorkspaceObservabilityEditor),
      ),
      title: () => "Agent Observability",
      icon: () => "toolwindow-profiler",
      restorable: true,
      keepAlive: true,
    }),
    registerEditorKind({
      kind: SESSION_KIND,
      component: lazyComponent(() => import("./SessionEditor").then((m) => m.SessionEditor)),
      title: (input) => {
        const data = input.data as { task: string; subagent?: string; subTitle?: string; title?: string };
        const task = useAgents.getState().tasks.get(data.task)?.title ?? data.title ?? "Agent Task";
        // A subagent's own tab says which subagent it is; the parent's title stays the anchor.
        return data.subagent ? `${task} · ${data.subTitle ?? data.subagent}` : task;
      },
      rename: (input, title) => {
        const data = input.data as { task?: string; subagent?: string } | undefined;
        // A subagent's page has no title of its own to rename.
        if (data?.task && !data.subagent) return commitSessionTitle(data.task, title);
      },
      icon: (input) => {
        const task = useAgents.getState().tasks.get((input.data as { task: string }).task);
        return task ? agentIcon(task.provider) : "toolwindow-agents";
      },
      // Busy / done marker in the tab's trailing slot (#2233).
      trailing: (input) => createElement(TaskStatusMark, { task: (input.data as { task: string }).task }),
      // Tabs of tasks deleted meanwhile are closed when the tasks load (`connect`).
      restorable: true,
      listedInRecent: true,
      canNavigate: (input, open) => {
        if (open) return true;
        const data = input.data as { task?: string; subagent?: string } | undefined;
        if (!data?.task) return false;
        const s = useAgents.getState();
        if (!s.loaded) return true;
        const task = s.tasks.get(data.task);
        if (!task) return false;
        // The subagent may be gone (rolled back or forgotten) while its parent lives on.
        return !data.subagent || (task.subagents ?? []).some((sub) => sub.id === data.subagent);
      },
      onTabClose: (tabId) => clearAgentTabFontZoom(tabId),
      prepareWindowInput: prepareTaskWindowInput,
      onClose: (input) => {
        const data = input.data as { task?: string; subagent?: string } | undefined;
        if (!data?.task) return;
        // Closing a subagent's page leaves the parent exactly as it was.
        if (data.subagent) return;
        releaseClosedTaskCache(data.task);
        taskTabClosed(data.task);
      },
      ...(auxiliaryWindow()
        ? {}
        : {
            openInWindow: (input) => moveTaskToWindow((input.data as { task: string }).task),
          }),
      // Rebuilding a long conversation on every switch back is slow.
      keepAlive: true,
    }),
    registerMenuGroup({
      id: "agents.editorTab",
      menus: ["editorTab"],
      order: 10,
      items: (_, { input }) => {
        if (input?.kind !== SESSION_KIND) return [];
        const data = input.data as { task: string; subagent?: string };
        // A subagent is not a task: its page offers the way back, not the task's menu.
        if (data.subagent) return [{ label: "Back to Task", icon: "arrow-left", action: "agents.backToTask" }];
        const task = useAgents.getState().tasks.get(data.task);
        // A submenu: the task and the tab each have their own Pin and Rename….
        return task ? [{ label: "Task", icon: "toolwindow-agents", submenu: taskMenu([task]) }] : [];
      },
    }),
    registerEditorKind({
      kind: SWARM_KIND,
      component: lazyComponent(() => import("./SwarmPanel").then((m) => m.SwarmEditor)),
      title: (input) => {
        const data = input.data as { swarmId: string; title?: string };
        const title = useSwarms.getState().swarms.get(data.swarmId)?.title ?? data.title;
        return title ? `${tx("Swarm")} · ${title}` : tx("Swarm");
      },
      icon: () => "swarm",
      restorable: true,
      canNavigate: (input, open) => {
        const { swarmId } = input.data as { swarmId: string };
        return open || !useAgents.getState().loaded || useSwarms.getState().swarms.has(swarmId);
      },
    }),
    registerEditorKind({
      kind: COMPARE_KIND,
      component: lazyComponent(() => import("./ParallelComparisonEditor").then((m) => m.ParallelComparisonEditor)),
      title: (input) => {
        const data = input.data as { batchId: string; title?: string };
        const { title } = collectBatchTasks(useAgents.getState().tasks.values(), data.batchId, true);
        const resolved = title || data.title;
        return resolved ? tx("Compare: {task}").replace("{task}", resolved) : tx("Model Comparison");
      },
      renameInitial: (input) => {
        const data = input.data as { batchId?: string; title?: string } | undefined;
        if (!data?.batchId) return data?.title ?? "";
        const { title } = collectBatchTasks(useAgents.getState().tasks.values(), data.batchId, true);
        return title || data.title || "";
      },
      rename: (input, title) => {
        const batchId = (input.data as { batchId?: string } | undefined)?.batchId;
        if (batchId) return commitComparisonTitle(batchId, title);
      },
      icon: () => "scale",
      restorable: true,
      canNavigate: (input, open) => {
        if (open) return true;
        const batchId = (input.data as { batchId?: string } | undefined)?.batchId;
        if (!batchId) return false;
        const s = useAgents.getState();
        if (!s.loaded) return true;
        const { attempts, judge } = collectBatchTasks(s.tasks.values(), batchId);
        return attempts.length > 0 || judge !== null;
      },
      onTabClose: (tabId) => clearAgentTabFontZoom(tabId),
      onClose: (input) => {
        const batchId = (input.data as { batchId?: string } | undefined)?.batchId;
        if (!batchId) return;
        const { attempts, judge } = collectBatchTasks(useAgents.getState().tasks.values(), batchId, true);
        for (const t of attempts) releaseClosedTaskCache(t.id);
        if (judge) releaseClosedTaskCache(judge.id);
      },
      keepAlive: true,
    }),
    registerEditorKind({
      kind: USAGE_KIND,
      component: lazyComponent(() => import("./SessionUsageInspector").then((m) => m.SessionUsageEditor)),
      title: (input) => {
        const title = useAgents.getState().tasks.get((input.data as { task: string }).task)?.title;
        return title ? tx("Usage: {task}").replace("{task}", title) : tx("Session Usage & Trace");
      },
      icon: () => "toolwindow-profiler",
      canNavigate: (input, open) => open || useAgents.getState().tasks.has((input.data as { task: string }).task),
      onClose: (input) => releaseClosedTaskCache((input.data as { task: string }).task),
    }),
    registerEditorKind({
      kind: CHANGES_KIND,
      component: lazyComponent(() => import("./session/ChangesTab").then((m) => m.ChangesTab)),
      title: (input) => {
        const title = useAgents.getState().tasks.get((input.data as { task: string }).task)?.title;
        return title ? tx("Changes: {task}").replace("{task}", title) : tx("Changes");
      },
      icon: () => "diff",
      restorable: true,
      canNavigate: (input, open) => {
        if (open) return true;
        const task = (input.data as { task?: string } | undefined)?.task;
        if (!task) return false;
        const s = useAgents.getState();
        return !s.loaded || s.tasks.has(task);
      },
      onClose: (input) => {
        const { task } = input.data as { task: string };
        void import("./review/answers").then((m) => m.closeAnswers(task));
        releaseClosedTaskCache(task);
      },
    }),
    registerEditorKind({
      kind: HOME_KIND,
      component: lazyComponent(() => import("./HomeEditor").then((m) => m.HomeEditor)),
      title: () => "New Agent Task",
      icon: () => draftAgentIcon(),
      onTabClose: (tabId) => clearAgentTabFontZoom(tabId),
      restorable: true,
      // Mounting it again on every switch rebuilds the composer and refetches the agent, models and branches.
      keepAlive: true,
    }),
    // An explicit editor drop sets the placement for subsequent sessions too.
    registerEditorDropHandler({
      accepts: (type) => type === TASK_DRAG,
      drop: ({ payload }) => void executeAction("agents.openTaskInEditor", payload),
    }),
    // The button above the commit message (the Commit tool window and dialog), unless turned off.
    trackAgentButtonSetting(),
    registerMenuSlotItem("commitMessage", {
      action: "agents.generateCommitMessage",
      label: "Generate Commit Message with Agent",
      icon: "toolwindow-agents",
      when: "projectOpen && vcsAvailable && commitAgentButton",
    }),
    registerStatusItem({
      id: "agents.status",
      align: "right",
      priority: 3,
      title: "Agents",
      component: lazyComponent(() => import("./AgentsStatus").then((m) => m.AgentsStatus)),
    }),
    registerStatusItem({
      id: "agents.review",
      align: "right",
      priority: 4,
      title: "Agent Changes to Review",
      component: ReviewStatus,
    }),
    registerSelectionButton(),
    registerEditorContribution({ id: "agents.review", extensions: reviewExtension }),
    registerReviewActions(),
    registerMenuGroup({
      id: "agents.send",
      menus: ["editor", "editorTab", "projectView"],
      order: 80,
      top: true,
      items: (menu, { paths, dirs }) =>
        paths.length &&
        agentsHere() &&
        aiFeaturesEnabled() &&
        (!paths.some(isVirtualUri) || (menu === "editor" && hasSelection()))
          ? [
              {
                kind: "action",
                action: "agents.sendToAgent",
                // The editor sends its selection; a tab or the Project view sends the files.
                arg: menu === "editor" ? undefined : paths.map((p, i) => (dirs?.[i] ? `${p}/` : p)),
              },
            ]
          : [],
    }),
    registerActions([
      {
        id: "agents.moveToNewWindow",
        title: "Open in New Window",
        category: "Agents",
        when: "projectOpen",
        enabled: ({ arg }) =>
          !auxiliaryWindow() &&
          (typeof arg === "string" ||
            maybeEditorService()?.activeInput?.()?.kind === SESSION_KIND ||
            !!useAgents.getState().docked),
        run: async ({ arg }) => {
          const input = maybeEditorService()?.activeInput?.();
          const task =
            typeof arg === "string"
              ? arg
              : input?.kind === SESSION_KIND
                ? (input.data as { task: string }).task
                : useAgents.getState().docked;
          if (task) await moveTaskToWindow(task);
        },
      },
      {
        id: "agents.openSwarm",
        title: "Open Swarm",
        category: "Agents",
        icon: "swarm",
        when: "aiEnabled",
        enabled: ({ arg }) => !!swarmTarget(arg),
        run: async ({ arg }) => {
          const target = swarmTarget(arg);
          if (!target) return;
          const { swarmId, member } = target;
          const swarm = useSwarms.getState().swarms.get(swarmId);
          await maybeEditorService()?.openInput(
            {
              kind: SWARM_KIND,
              key: swarmKey(swarmId),
              data: { swarmId, member, task: swarm?.coordinator, title: swarm?.title },
            },
            { focus: true },
          );
        },
      },
      ...taskActions,
      ...replyActions,
      copyImageAction,
      {
        id: "agents.findInConversation",
        title: "Find in Conversation",
        category: "Agents",
        icon: "search",
        when: "agentSessionFocus",
        run: () => focusedSession()?.openFind(),
      },
      {
        id: "agents.jumpToTurn",
        title: "Go to Turn…",
        description: "Opens the conversation turn outline to filter and jump to any user message.",
        category: "Agents",
        icon: "list",
        when: "agentSessionFocus",
        keywords: ["turn", "outline", "jump", "navigate", "history", "conversation"],
        run: () => focusedSession()?.openTurns?.(),
      },
      {
        id: "agents.focusInput",
        title: "Focus Agent Input",
        description:
          "Focuses the message input of the current agent task, or of the one on screen when focus is elsewhere and no panel claims the shortcut, without moving the caret.",
        category: "Agents",
        when: "agentInputAvailable",
        // In a task view it wins over the editor's Go to Line; elsewhere it yields wherever that applies.
        keyWhen:
          "!popupOpen && (agentSessionFocus || (!diffEditorFocus && !(textEditorActive && (editorFocus || !toolWindowFocus))))",
        run: () => inputSession()?.focusInput?.(),
      },
      {
        id: "agents.cycleEffort",
        title: "Cycle Agent Effort",
        description: "Cycles the current model's supported effort levels without changing the message.",
        category: "Agents",
        when: "agentEffortAvailable",
        keyWhen: "agentEffortAvailable && !popupOpen",
        run: cycleFocusedEffort,
      },
      {
        id: "agents.showUsage",
        title: "Show Agent Session Usage",
        description: "Open session usage and trace in an editor tab.",
        category: "Agents",
        icon: "toolwindow-profiler",
        when: "projectOpen",
        keywords: ["observability", "usage", "trace", "waterfall", "mcp", "skills", "memory", "plugins"],
        enabled: ({ arg }) =>
          typeof arg === "string" ||
          isTurnUsageTarget(arg) ||
          maybeEditorService()?.activeInput?.()?.kind === SESSION_KIND ||
          !!useAgents.getState().docked,
        run: ({ arg }) => {
          if (isTurnUsageTarget(arg)) {
            void openSessionUsage(arg.task, arg.facet, { kind: "turn", turn: arg.turn }, arg.focusEntry);
            return;
          }
          const input = maybeEditorService()?.activeInput?.();
          const task =
            typeof arg === "string"
              ? arg
              : input?.kind === SESSION_KIND
                ? (input.data as { task: string }).task
                : useAgents.getState().docked;
          if (task) void openSessionUsage(task);
        },
      },
      {
        id: "agents.openObservability",
        title: "Open Agent Observability",
        description:
          "Opens the Workspace Agent Observability tab (Dead-Weight Report, Hotspots, Plugin Impact, OTel Export).",
        category: "Agents",
        icon: "toolwindow-profiler",
        when: "projectOpen",
        keywords: ["observability", "analytics", "telemetry", "otel", "mcp", "skills", "memory", "plugins"],
        run: () => openWorkspaceObservability(),
      },
      {
        id: "agents.newTask",
        title: "New Agent Task",
        description: "Opens the New Task page; a string `arg` pre-fills the task description.",
        category: "Agents",
        icon: "plus",
        when: "projectOpen && aiEnabled",
        keywords: ["agent", "claude", "codex", "gemini", "ai"],
        run: ({ arg }) => {
          const group = typeof arg === "object" && arg && "group" in arg ? arg.group : undefined;
          startNewTask(typeof arg === "string" ? arg : undefined, typeof group === "string" ? group : undefined);
        },
      },
      {
        id: "agents.refreshModels",
        title: "Refresh models",
        category: "Agents",
        when: "projectOpen",
        run: ({ arg }) => {
          if (typeof arg === "string") return refreshTaskModels(arg);
          if (arg === null) return refreshModels(); // Explicitly invoked by the New Task picker.
          const { sessionLocation, docked, homeOpen } = useAgents.getState();
          if (sessionLocation === "toolWindow" && (homeOpen || docked) && toolWindowService().isVisible(TOOL_WINDOW)) {
            return !homeOpen && docked ? refreshTaskModels(docked) : refreshModels();
          }
          const active = maybeEditorService()?.activeInput?.();
          if (active?.kind === SESSION_KIND) {
            const data = active.data;
            if (data && typeof data === "object" && "task" in data && typeof data.task === "string")
              return refreshTaskModels(data.task);
            return;
          }
          return refreshModels();
        },
      },
      {
        id: "agents.closeTask",
        title: "Close Agent Task",
        description: "Closes the agent task tab in the editor; the task keeps running in the Agents tool window.",
        category: "Agents",
        when: "projectOpen",
        keywords: ["agent", "tab"],
        run: async () => {
          await closeActiveTask();
        },
      },
      {
        id: "agents.closeAndNewTask",
        title: "Close and New Agent Task",
        description: "Closes the agent task tab in the editor, then opens the New Task page.",
        category: "Agents",
        when: "projectOpen",
        keywords: ["agent", "tab"],
        run: () => closeAndNewTask(),
      },
      {
        id: "agents.addAgent",
        title: "More Agents…",
        description: "Install, update, or remove agents from the ACP Registry.",
        category: "Agents",
        icon: "plugin",
        keywords: ["agent", "acp", "registry", "install", "update"],
        run: () => void executeAction("file.settings", REGISTRY_PAGE),
      },
      {
        id: "agents.mcpServers",
        title: "MCP Connections…",
        description: "Configure the MCP servers that agents can use.",
        category: "Agents",
        icon: "settings",
        keywords: ["mcp", "model context protocol", "servers", "tools", "agent", "External MCP Servers"],
        run: () => void executeAction("file.settings", MCP_PAGE),
      },
      {
        id: "agents.openOtlpSettings",
        title: "OTLP Settings…",
        description: "Open the Agent Observability settings for OpenTelemetry export.",
        category: "Agents",
        icon: "settings",
        keywords: ["otel", "opentelemetry", "telemetry", "export", "traces", "endpoint"],
        run: () => void executeAction("file.settings", OBSERVABILITY_PAGE),
      },
      {
        id: "agents.automations",
        title: "Agent Automations",
        description: "Open the Agent Automations dashboard to manage recurring local and remote schedules.",
        category: "Agents",
        when: "aiEnabled",
        icon: "clock",
        keywords: ["automations", "cron", "schedule", "loop", "send later", "background"],
        run: () => openAutomations(),
      },
      {
        id: "agents.newAutomation",
        title: "New Agent Automation…",
        description: "Create a new scheduled or manual agent automation.",
        category: "Agents",
        when: "aiEnabled",
        icon: "plus",
        keywords: ["automation", "cron", "schedule", "agent"],
        run: () => openAutomationDialog(),
      },
      {
        id: "agents.openAutomationPrompt",
        title: "Open Automation Prompt in Editor",
        category: "Agents",
        icon: "edit-source",
        enabled: () => {
          const { dialog, promptEditor } = useAutomations.getState();
          return dialog.open && promptEditor !== "tab" && !!useWorkbenchSlots.getState().markdownDraftEditor;
        },
        run: openAutomationPrompt,
      },
      {
        id: "agents.backToAutomation",
        title: "Back to Automation",
        category: "Agents",
        icon: "arrow-left",
        enabled: () => useAutomations.getState().promptEditor === "tab",
        run: backToAutomation,
      },
      {
        id: "agents.automatedRunsAttention",
        title: "Show Latest & Active Automated Runs",
        category: "Agents",
        hidden: true,
        run: () => setAutomatedRunFilter("attention"),
      },
      {
        id: "agents.automatedRunsAll",
        title: "Show All Automated Runs",
        category: "Agents",
        hidden: true,
        run: () => setAutomatedRunFilter("all"),
      },
      {
        id: "agents.automatedRunsHidden",
        title: "Hide Automated Runs",
        category: "Agents",
        hidden: true,
        run: () => setAutomatedRunFilter("hidden"),
      },
      {
        id: "agents.sortByCreated",
        title: "Sort Agent Tasks by Creation Time",
        category: "Agents",
        keywords: ["agent", "tasks", "sort", "order", "created"],
        toggled: () => useTaskListOptions.getState().sortBy === "created",
        run: () => sortTasksBy("created"),
      },
      {
        id: "agents.sortByUpdated",
        title: "Sort Agent Tasks by Last Updated",
        category: "Agents",
        keywords: ["agent", "tasks", "sort", "order", "updated", "recent"],
        toggled: () => useTaskListOptions.getState().sortBy === "updated",
        run: () => sortTasksBy("updated"),
      },
      {
        id: "agents.sendToAgent",
        title: "Send to Agent",
        description:
          "Adds the editor selection (or the file) as an @ reference to the agent message typed last, or types it into an agent running in a terminal; a string[] `arg` sends those paths.",
        category: "Agents",
        icon: "toolwindow-agents",
        when: "projectOpen && aiEnabled",
        keywords: ["agent", "chat", "context", "reference", "selection"],
        enabled: agentsHere,
        run: ({ arg }) =>
          sendToAgent(Array.isArray(arg) ? arg.filter((p): p is string => typeof p === "string") : undefined),
      },
      {
        id: "agents.diagnoseTestFailure",
        title: "Diagnose with Agent",
        description:
          "Adds a failed test's name, source location, expected and actual values and output to the agent message typed last, to review and send.",
        category: "Agents",
        icon: "toolwindow-agents",
        when: "projectOpen",
        keywords: ["agent", "test", "failure", "diagnose", "explain", "fix"],
        // Run from the test tree, which passes the failure.
        hidden: true,
        enabled: ({ arg }) => isTestFailure(arg),
        run: ({ arg }) => {
          if (isTestFailure(arg)) diagnoseTestFailure(arg);
        },
      },
      {
        id: "agents.generateCommitMessage",
        title: "Generate Commit Message with Agent",
        description:
          "Has the coding agent you work with review the changes about to be committed and write the commit message.",
        category: "Agents",
        icon: "toolwindow-agents",
        when: "aiEnabled && projectOpen && vcsAvailable",
        keywords: ["agent", "commit", "message", "ai", "copilot", "generate"],
        indicatesRunning: true,
        run: async ({ arg }) => {
          const { generateCommitMessage } = await import("./commitMessage");
          await generateCommitMessage(isCommitMessageTarget(arg) ? arg : undefined);
        },
      },
      {
        id: "agents.optimizePrompt",
        title: "Optimize Prompt",
        description:
          "Has the coding agent rewrite the prompt in the message box so it is clearer and more actionable, without changing what it asks for.",
        category: "Agents",
        icon: "optimize-prompt",
        keywords: ["agent", "prompt", "optimize", "improve", "rewrite", "ai"],
        enabled: ({ arg }) => canOptimizePrompt(arg),
        run: async ({ arg }) => {
          await optimizePrompt(composerKeyOf(arg));
        },
      },
      {
        id: "agents.cancelOptimizePrompt",
        title: "Cancel Prompt Optimization",
        category: "Agents",
        icon: "stop",
        enabled: ({ arg }) => isOptimizing(composerKeyOf(arg)),
        run: ({ arg }) => cancelOptimization(composerKeyOf(arg)),
      },
      {
        id: "agents.undoOptimizePrompt",
        title: "Undo Prompt Optimization",
        category: "Agents",
        icon: "undo",
        enabled: ({ arg }) => canUndoOptimization(composerKeyOf(arg)),
        run: ({ arg }) => undoOptimization(composerKeyOf(arg)),
      },
      {
        id: "agents.showToolWindow",
        title: "Agents",
        category: "Agents",
        icon: "toolwindow-agents",
        when: "projectOpen && aiEnabled",
        keywords: ["agent", "tasks"],
        run: () => toolWindowService().show(TOOL_WINDOW, true),
      },
    ]),
  ];
  try {
    disposers.push(installReadAloud());
  } catch (error) {
    console.warn("Read Aloud unavailable", error);
  }
  provideAgentsService({ openTaskWithPrompt, confirmDiscardAutomationPrompt });
  return () => {
    provideAgentsService(undefined);
    disposers.reverse().forEach((d) => d());
    disconnect();
  };
}

function isTurnUsageTarget(arg: unknown): arg is TurnUsageTarget {
  if (!arg || typeof arg !== "object") return false;
  const target = arg as Partial<TurnUsageTarget>;
  return (
    typeof target.task === "string" &&
    typeof target.turn === "number" &&
    ["trace", "mcp", "skills", "memory", "plugins"].includes(target.facet ?? "") &&
    (target.focusEntry == null || typeof target.focusEntry === "number")
  );
}

function swarmTarget(arg: unknown) {
  if (typeof arg === "string") return { swarmId: arg, member: "coordinator" };
  if (
    arg &&
    typeof arg === "object" &&
    "swarmId" in arg &&
    typeof arg.swarmId === "string" &&
    "member" in arg &&
    typeof arg.member === "string"
  )
    return { swarmId: arg.swarmId, member: arg.member };
  return useAgents.getState().tasks.get(inputSession()?.taskId ?? "")?.swarm;
}
