/** Agents tool window: tasks pinned above the user's groups, then by what they need from the user. */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { AgentSearchHit, AgentSearchTaskResult, AgentSubagentSummary, AgentTask } from "@/bindings";
import { isWorktreeSession } from "./worktreePath";
import {
  EDITOR_TAB_MIME,
  ToolWindowShownProvider,
  maybeEditorService,
  usePaneShown,
  type EditorInput,
} from "@/workbench/contributions";
import { ToolWindowContentTabs } from "@/workbench/toolwindows/ToolWindows";
import {
  Badge,
  EmptyState,
  HighlightedText,
  Icon,
  IconButton,
  Popup,
  SearchField,
  Spinner,
  T,
  Tabs,
  Tree,
  registerDropTarget,
  showContextMenu,
  startPointerDrag,
  tooltipAttrs,
  type MenuItem,
  type TreeHandle,
} from "@/ui";
import {
  GROUP_DRAG,
  REGISTRY_PAGE,
  SESSION_KIND,
  TASK_DRAG,
  age,
  backgroundTaskIcon,
  branchLabel,
  hasBackgroundTasks,
  interruptionBannerText,
  isInterrupted,
  isWaitingForNetwork,
  sessionKey,
  listedSubagents,
  subagentSection,
  subagentStatusLabel,
  subagentSummaryTitle,
  subagentWorking,
  taskDisplayTitle,
  taskAttentionTone,
  taskGroupStatus,
  taskStatusLabel,
  type TaskGroup,
  type TaskListState,
} from "./model";
import {
  PINNED_SECTION,
  canReorderTask,
  customSection,
  projectGroups,
  projectSection,
  sectionOfTask,
  statusSection,
  type OrganizeGroup,
} from "./organize";
import { swarmListTasks, useSwarms } from "./swarm";
import { setTaskListOptions, useTaskListOptions } from "./taskListOptions";
import {
  HOME,
  activateDockedTab,
  agentIcon,
  cancelTask,
  closeDockedTab,
  externalKey,
  forkExternalSession,
  importExternalSession,
  ownSessions,
  moveTasksToGroup,
  moveTasksToStatusGroup,
  openComparison,
  openHome,
  openSubagent,
  pinTasks,
  refreshExternalSessions,
  reorderTaskGroup,
  reorderTasks,
  showImportSessions,
  useAgents,
} from "./store";
import { attemptDisplayLabel, comparisonBatchIdFromKey, comparisonRowKey, summarizeBatchCounts } from "./compareModel";
import { automationsGroupMenu, canArchive, groupMenu, taskMenu } from "./taskActions";
import { notifyTaskListSelectionChanged, setFocusedTaskList } from "./taskListFocus";
import { useTaskList } from "./useTaskList";
import { highlightRangesToIndices, hitKindLabel, jumpToHistoryHit, useHistorySearch } from "./historySearch";
import { AllProjectsSection } from "./AllProjectsSection";
import { SessionEditor } from "./SessionEditor";
import { TaskStatusMark } from "./TaskStatusMark";
import { HomeEditor } from "./HomeEditor";
import { AgentsPhone } from "./AgentsPhone";
import { useFormFactor } from "@/platform/formFactor";
import { formatShortTimestamp, openAutomations, useAutomations, useAutomationsSync } from "./automationsModel";
import styles from "./Agents.module.css";
import { basename, useProject } from "@/platform/project";
import { useTx } from "@/platform/i18n";
import { executeAction, registerAction } from "@/platform/actions";
import { sessionTooltip } from "./sessionTooltip";

/** The window's projects when it holds several (a workspace), else none. */
function useWorkspaceProjects(): readonly string[] {
  const projects = useProject((s) => s.project?.workspace?.projects);
  return projects && projects.length > 1 ? projects : NO_PROJECTS;
}
const NO_PROJECTS: readonly string[] = [];

export function AgentsHeaderActions() {
  const several = useWorkspaceProjects().length > 1;
  const byProject = useTaskListOptions((s) => s.groupByProject);
  const inline = useAgents((s) => s.docked !== null || s.homeOpen);
  const phone = useFormFactor((s) => s.formFactor === "phone");
  return (
    <>
      {several && (
        <IconButton
          icon="folder"
          title="Group by Project"
          pressed={byProject}
          onClick={() => setTaskListOptions({ groupByProject: !byProject })}
        />
      )}
      {(!inline || phone) && <IconButton icon="plus" action="agents.newTask" />}
      <IconButton icon="settings" title="Agent Settings" action="file.settings" actionArg={REGISTRY_PAGE} />
    </>
  );
}

type ListedTask = AgentTask & TaskListState;

interface HistoryTaskItem {
  task: ListedTask;
  result: AgentSearchTaskResult;
}

const HISTORY_SECTION_KEY = "h:conversations";
const isHistoryKey = (key: string) => key === HISTORY_SECTION_KEY || key.startsWith("ht:");
const historyTaskKey = (taskId: string) => `ht:${taskId}`;
const historyHitKey = (taskId: string, hit: AgentSearchHit) => `hh:${taskId}:${hit.subagentId ?? ""}:${hit.entryIndex}`;

type Node =
  | { kind: "pinned"; tasks: ListedTask[] }
  | { kind: "custom"; group: OrganizeGroup; tasks: ListedTask[] }
  | { kind: "group"; group: TaskGroup }
  | { kind: "project"; root: string; tasks: ListedTask[] }
  | { kind: "comparison"; key: string; batchId: string; title: string; members: ListedTask[] }
  | { kind: "task"; task: ListedTask; inComparison?: boolean }
  | { kind: "subagent"; task: ListedTask; sub: AgentSubagentSummary }
  | { kind: "historySection"; items: HistoryTaskItem[]; indexing: boolean }
  | { kind: "historyTask"; key: string; task: ListedTask; result: AgentSearchTaskResult }
  | { kind: "historyHit"; key: string; taskId: string; hit: AgentSearchHit };

function nodeKey(n: Node): string {
  switch (n.kind) {
    case "pinned":
      return PINNED_SECTION;
    case "custom":
      return customSection(n.group.id);
    case "group":
      return statusSection(n.group.status);
    case "project":
      return projectSection(n.root);
    case "comparison":
      return n.key;
    case "task":
      return n.task.id;
    case "subagent":
      return subagentSection(n.task.id, n.sub.id);
    case "historySection":
      return HISTORY_SECTION_KEY;
    case "historyTask":
    case "historyHit":
      return n.key;
  }
}

/**
 * A task's subagent rows, in the order they started, each under the subagent that started it (or
 * under the task). Only the ones still working, and the chain that started them, are listed: a
 * finished subagent would otherwise push the other tasks out of view after every restart.
 * Secondary: they list here and nowhere else, never as a root of their own.
 */
function subagentNodes(task: ListedTask): Node[] {
  const subs = listedSubagents(task.subagents ?? []);
  if (!subs.length) return [];
  const ids = new Set(subs.map((s) => s.id));
  // A parent the task no longer lists (rolled back) leaves its child at the top level.
  return subs.filter((sub) => !sub.parent || !ids.has(sub.parent)).map((sub) => ({ kind: "subagent", task, sub }));
}

/** The subagents `parent` started, under it, so a subagent of a subagent indents one more level. */
function subagentChildren(task: ListedTask, parent: string): Node[] {
  return listedSubagents(task.subagents ?? [])
    .filter((sub) => sub.parent === parent)
    .map((sub) => ({ kind: "subagent", task, sub }));
}

function sectionChildren(sectionKey: string, list: readonly ListedTask[]): Node[] {
  const byBatch = new Map<string, ListedTask[]>();
  for (const t of list) {
    if (t.batch?.id) {
      const bucket = byBatch.get(t.batch.id) ?? [];
      bucket.push(t);
      byBatch.set(t.batch.id, bucket);
    }
  }
  const emittedBatches = new Set<string>();
  const out: Node[] = [];
  for (const t of list) {
    const batchId = t.batch?.id;
    const members = batchId ? byBatch.get(batchId) : undefined;
    if (batchId && members && members.length >= 2) {
      if (emittedBatches.has(batchId)) continue;
      emittedBatches.add(batchId);
      const sorted = [...members].sort((a, b) => {
        const ra = a.batch?.role === "judge" ? Number.MAX_SAFE_INTEGER : (a.batch?.index ?? 0);
        const rb = b.batch?.role === "judge" ? Number.MAX_SAFE_INTEGER : (b.batch?.index ?? 0);
        return ra - rb;
      });
      const attemptFirst = sorted.find((m) => m.batch?.role !== "judge") ?? sorted[0]!;
      const comparisonTitle =
        attemptFirst.batch?.role === "judge"
          ? taskDisplayTitle(attemptFirst).replace(/^Judge:\s*/, "")
          : taskDisplayTitle(attemptFirst);
      out.push({
        kind: "comparison",
        key: comparisonRowKey(sectionKey, batchId),
        batchId,
        title: comparisonTitle,
        members: sorted,
      });
    } else {
      out.push({ kind: "task", task: t });
    }
  }
  return out;
}

/** Where a task shows: the pinned section first, else its group, else its status group (or its project's). */
function keysOf(task: AgentTask, rootOf: ((task: AgentTask) => string) | null): string[] {
  const section = sectionOfTask(task, useAgents.getState().organize);
  const kept = section === statusSection("archived") || section === statusSection("automated");
  return [rootOf && section.startsWith("g:") && !kept ? projectSection(rootOf(task)) : section];
}

type DropIndicator = { kind: "section"; key: string } | { kind: "row"; key: string; position: "before" | "after" };

const sameIndicator = (a: DropIndicator | null, b: DropIndicator | null) =>
  a === b ||
  (!!a &&
    !!b &&
    a.kind === b.kind &&
    a.key === b.key &&
    (a.kind !== "row" || b.kind !== "row" || a.position === b.position));

/** A group header row inside the task tree. */
function GroupRow({
  icon,
  label,
  count,
  actions,
  trailing,
}: {
  icon?: string;
  label: ReactNode;
  count: number;
  actions?: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <span className={styles.row}>
      {icon && <Icon name={icon} size={14} className={styles.groupIcon} />}
      <span className={styles.groupLabel}>{label}</span>
      <span className={styles.count}>{count}</span>
      {trailing && <span className={styles.groupTrailing}>{trailing}</span>}
      {actions && <span className={styles.rowActions}>{actions}</span>}
    </span>
  );
}

const sessionTask = (input: EditorInput | null | undefined) =>
  input?.kind === SESSION_KIND ? (input.data as { task?: string } | undefined)?.task : undefined;

/** External sessions render one page at a time in the history popup. */
const EXTERNAL_PAGE = 50;
const SHOW_MORE_SESSIONS = "agents.history.showMore";

/** The task of an editor tab drag payload (session tabs only), null for anything else. */
const sessionPayloadTask = (payload: string): string | null => {
  try {
    const p = JSON.parse(payload) as { paneId?: unknown; tabId?: unknown };
    if (typeof p.paneId !== "string" || typeof p.tabId !== "string") return null;
    const input = maybeEditorService()?.tabInput?.(p.paneId, p.tabId);
    return input?.kind === SESSION_KIND ? ((input.data as { task?: string }).task ?? null) : null;
  } catch {
    return null;
  }
};

/** A subagent's state, in the same status language as its task's. */
function SubagentStatusIcon({ sub }: { sub: AgentSubagentSummary }) {
  const tx = useTx();
  switch (sub.status) {
    case "running":
      return <Spinner size={11} />;
    case "needsInput":
      return <Icon name="warning" size={13} label={tx("Needs input")} />;
    case "done":
      return <Icon name="check" size={13} label={tx("Done")} />;
    case "cancelled":
      return <Icon name="stop" size={13} className={styles.interrupted} label={tx("Stopped")} />;
    case "failed":
      return <Icon name="close" size={13} className={styles.failed} label={tx("Failed")} />;
  }
}

/** A subagent is secondary: open it, stop it, copy its id — never pin, archive or delete it. */
function subagentMenu(task: AgentTask, sub: AgentSubagentSummary): MenuItem[] {
  const items: MenuItem[] = [
    {
      label: "Open Subagent",
      icon: "toolwindow-hierarchy",
      run: () => openSubagent(task.id, sub.id),
    },
  ];
  if (subagentWorking(sub.status) && sub.cancellable) {
    items.push({ label: "Stop Subagent", icon: "stop", run: () => void cancelTask(task.id, sub.id) });
  }
  items.push({ kind: "separator" });
  items.push({
    label: "Copy Session ID",
    icon: "copy",
    run: () => void navigator.clipboard?.writeText(sub.id),
  });
  return items;
}

function TaskStatusIcon({ task }: { task: AgentTask }) {
  const tx = useTx();
  if (isWaitingForNetwork(task)) {
    return <Icon name="clock" size={13} className={styles.interrupted} label="Waiting for network" />;
  }
  if (isInterrupted(task)) {
    return <Icon name="pause" size={13} className={styles.interrupted} label="Interrupted" />;
  }
  switch (task.status) {
    case "needsInput":
      return <Icon name="warning" size={13} label="Needs input" />;
    case "running":
    case "starting":
      return <Spinner size={11} />;
    case "failed":
      return <Icon name="close" size={13} className={styles.failed} label="Failed" />;
    case "limited":
      return <Icon name="clock" size={13} className={styles.failed} label="Usage limit" />;
    case "ready":
      return hasBackgroundTasks(task) ? (
        <Icon
          name={backgroundTaskIcon(task)}
          size={13}
          className={styles.autoCue}
          label={tx("Running in the background")}
        />
      ) : null;
    case "archived":
      return null;
  }
}

/** The tool window's content: on a phone a page layout of its own (`AgentsPhone`). */
export function AgentsView() {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  return phone ? <AgentsPhone /> : <AgentsDesktopView />;
}

function AgentsDesktopView() {
  useAutomationsSync();
  const project = useProject((s) => s.project);
  const tx = useTx();
  const loaded = useAgents((s) => s.loaded);
  const error = useAgents((s) => s.error);
  const [query, setQuery] = useState("");
  const { tasks, unread, organize, matches, pinned, custom, groups, swarmMembers } = useTaskList(query);
  const history = useHistorySearch(query, loaded && tasks.size > 0);
  const historyItems = useMemo<HistoryTaskItem[]>(() => {
    if (!matches) return [];
    const out: HistoryTaskItem[] = [];
    for (const result of history.results) {
      const task = tasks.get(result.taskId);
      if (task) out.push({ task, result });
    }
    return out;
  }, [matches, history.results, tasks]);
  const historyTargets = useMemo(() => {
    const map = new Map<string, { taskId: string; hit: AgentSearchHit }>();
    for (const item of historyItems) {
      const first = item.result.topHits[0];
      if (first) map.set(historyTaskKey(item.task.id), { taskId: item.task.id, hit: first });
      for (const hit of item.result.topHits) {
        map.set(historyHitKey(item.task.id, hit), { taskId: item.task.id, hit });
      }
    }
    return map;
  }, [historyItems]);
  const providers = useAgents((s) => s.providers);
  const docked = useAgents((s) => s.docked);
  const dockedTabs = useAgents((s) => s.dockedTabs);
  const homeOpen = useAgents((s) => s.homeOpen);
  const automationsLoaded = useAutomations((s) => s.loaded);
  const automationsList = useAutomations((s) => s.snapshot.automations);
  const automationsById = useMemo(() => new Map(automationsList.map((a) => [a.id, a])), [automationsList]);
  const activeTab = homeOpen ? HOME : docked;
  const inline = activeTab !== null;
  const shown = usePaneShown();
  const historyRef = useRef<HTMLButtonElement>(null);
  const tabBarRef = useRef<HTMLDivElement>(null);
  const focusAfterClose = useRef(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // The popup renders the first sessions and grows on demand; `external` may hold hundreds.
  const [externalShown, setExternalShown] = useState(EXTERNAL_PAGE);
  const listedExternal = useAgents((s) => s.external);
  const external = useMemo(() => ownSessions(listedExternal), [listedExternal]);
  const externalError = useAgents((s) => s.externalError);
  const importing = useAgents((s) => s.importing);
  const firstNewRow = useRef<HTMLDivElement>(null);
  if ((!inline || !shown) && historyOpen) setHistoryOpen(false);
  useEffect(() => {
    if (!inline || !historyOpen || externalError || external.length <= externalShown) return;
    return registerAction({
      id: SHOW_MORE_SESSIONS,
      title: "Show More Agent Sessions",
      category: "Agents",
      run: () => setExternalShown(externalShown + EXTERNAL_PAGE),
    });
  }, [inline, historyOpen, externalError, external.length, externalShown]);
  useLayoutEffect(() => {
    if (externalShown === EXTERNAL_PAGE) return;
    const row = firstNewRow.current;
    const target = row?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? row;
    target?.focus();
  }, [externalShown]);
  // Sessions started elsewhere (a terminal, another editor) list on demand (#312), always of this
  // project: the popup has no scope switch, unlike Import Sessions.
  useEffect(() => {
    if (historyOpen) void refreshExternalSessions("project");
  }, [historyOpen]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(["g:archived"]));
  const [selected, setSelected] = useState<Set<string>>(() => {
    const task = sessionTask(maybeEditorService()?.activeInput?.());
    return new Set(task ? [task] : []);
  });
  const selectedRef = useRef(selected);
  useEffect(() => {
    if (!inline || !shown) return;
    return registerAction({
      id: "agents.sessionHistory",
      title: "Agent Session History",
      category: "Agents",
      run: () => {
        const current = useAgents.getState().docked;
        setSelected(new Set(current ? [current] : []));
        setExternalShown(EXTERNAL_PAGE);
        setHistoryOpen((open) => !open);
      },
    });
  }, [inline, shown]);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  const workspaceProjects = useWorkspaceProjects();
  const groupByProject = useTaskListOptions((s) => s.groupByProject);
  // Tasks list under their project only while the window holds several.
  const rootOf = useMemo(
    () =>
      groupByProject && workspaceProjects.length > 1 && project
        ? (task: AgentTask) => task.projectRoot ?? project.root
        : null,
    [groupByProject, workspaceProjects, project],
  );
  const rootOfRef = useRef(rootOf);
  useEffect(() => {
    rootOfRef.current = rootOf;
  }, [rootOf]);
  const treeRef = useRef<TreeHandle>(null);
  useLayoutEffect(() => {
    if (!focusAfterClose.current) return;
    focusAfterClose.current = false;
    if (inline) tabBarRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    else treeRef.current?.focus();
  }, [dockedTabs, inline]);
  // Follow the active session tab.
  useEffect(
    () =>
      maybeEditorService()?.onActiveInputChange?.((input) => {
        const task = sessionTask(input);
        if (!task) return;
        setSelected((current) => (current.has(task) ? current : new Set([task])));
        const known = swarmListTasks(useAgents.getState().tasks, useSwarms.getState().swarms).get(task);
        const keys = known ? keysOf(known, rootOfRef.current) : [];
        if (keys.length)
          setCollapsed((c) => (keys.some((k) => c.has(k)) ? new Set([...c].filter((k) => !keys.includes(k))) : c));
      }),
    [],
  );
  const ageColumnWidth = useMemo(() => {
    let oldest = Infinity;
    for (const task of tasks.values()) {
      if (task.updatedMs != null) oldest = Math.min(oldest, task.updatedMs);
    }
    return `${Math.max(3, age(oldest).length) + 0.5}ch`;
  }, [tasks]);
  const roots = useMemo<Node[]>(() => {
    const top: Node[] = [
      ...(pinned.length ? [{ kind: "pinned", tasks: pinned } as const] : []),
      ...custom.map(({ group, tasks }) => ({ kind: "custom", group, tasks }) as const),
    ];
    const historyNode: Node[] =
      matches !== null && (historyItems.length > 0 || history.indexing)
        ? [{ kind: "historySection", items: historyItems, indexing: history.indexing }]
        : [];
    if (!rootOf) return [...top, ...groups.map((group) => ({ kind: "group", group }) as const), ...historyNode];
    const split = projectGroups(groups, workspaceProjects, rootOf);
    return [
      ...top,
      ...split.projects.map((p) => ({ kind: "project", ...p }) as const),
      ...split.rest.map((group) => ({ kind: "group", group }) as const),
      ...historyNode,
    ];
  }, [pinned, custom, groups, rootOf, workspaceProjects, matches, historyItems, history.indexing]);
  const expanded = useMemo(() => {
    const keys = roots.flatMap((r) => {
      const rk = nodeKey(r);
      if (r.kind === "historySection") {
        return [rk, ...r.items.map((item) => historyTaskKey(item.task.id))];
      }
      const children =
        r.kind === "task" ||
        r.kind === "comparison" ||
        r.kind === "subagent" ||
        r.kind === "historyTask" ||
        r.kind === "historyHit"
          ? []
          : sectionChildren(rk, r.kind === "group" ? r.group.tasks : r.tasks);
      return [rk, ...children.filter((c) => c.kind === "comparison").map(nodeKey)];
    });
    // A task with subagents starts expanded (task rows are open unless the user collapsed them),
    // and so does a subagent that started subagents of its own.
    const withSubagents = [...tasks.values()].flatMap((t) => {
      const listed = listedSubagents(t.subagents ?? []);
      return [...(listed.length ? [t.id] : []), ...listed.map((sub) => subagentSection(t.id, sub.id))];
    });
    const withMembers = [...swarmMembers.byCoordinator.keys()];
    return new Set(
      [...keys, ...withMembers, ...withSubagents].filter((k) => (matches && !isHistoryKey(k)) || !collapsed.has(k)),
    );
  }, [roots, collapsed, matches, swarmMembers, tasks]);
  const searchingRef = useRef(false);
  useEffect(() => {
    searchingRef.current = matches !== null;
  }, [matches]);
  const cancelDragRef = useRef<(() => void) | undefined>(undefined);
  /** Every task the current drag carries, in list order; set when it starts. */
  const draggedIdsRef = useRef<string[]>([]);
  const [tasksEl, setTasksEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!tasksEl) return;
    // A focused element that React removes gets no blur: a row's button, or the list behind a docked session.
    const onFocusIn = (e: FocusEvent) => {
      if (!(e.target instanceof Element && tasksEl.contains(e.target))) setFocusedTaskList(null);
    };
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      setFocusedTaskList(null);
    };
  }, [tasksEl]);
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null);
  useEffect(() => {
    if (!tasksEl) return;
    let frame = 0;
    let pointer: { data: { type: string; payload: string }; x: number; y: number } | null = null;
    const resolveDrop = (data: { type: string; payload: string }, x: number, y: number) => {
      const rowEl = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-tree-key]");
      if (!rowEl || !tasksEl.contains(rowEl)) return null;
      const targetKey = rowEl.dataset.treeKey;
      if (!targetKey) return null;
      const rect = rowEl.getBoundingClientRect();
      const position: "before" | "after" = y < rect.top + rect.height / 2 ? "before" : "after";

      if (data.type === GROUP_DRAG) {
        if (searchingRef.current || !targetKey.startsWith("ug:")) return null;
        const targetGroup = targetKey.slice(3);
        if (targetGroup === data.payload) return null;
        return {
          indicator: { kind: "row", key: targetKey, position } as DropIndicator,
          apply: () => reorderTaskGroup(data.payload, targetGroup, position),
        };
      }

      if (data.type !== TASK_DRAG) return null;
      const { tasks: records, organize } = useAgents.getState();
      const tasks = swarmListTasks(records, useSwarms.getState().swarms);
      const source = tasks.get(data.payload);
      if (!source) return null;
      // Dragging a selected task moves the whole selection.
      const ids = draggedIdsRef.current.includes(source.id) ? draggedIdsRef.current : [source.id];
      const sources = ids.flatMap((id) => {
        const task = tasks.get(id);
        return task ? [task] : [];
      });
      const sourceIds = sources.map((t) => t.id);

      if (targetKey === PINNED_SECTION) {
        return {
          indicator: { kind: "section", key: targetKey } as DropIndicator,
          apply: () => pinTasks(sourceIds, true),
        };
      }
      if (targetKey.startsWith("ug:")) {
        const groupId = targetKey.slice(3);
        if (!organize.groups.some((g) => g.id === groupId)) return null;
        return {
          indicator: { kind: "section", key: targetKey } as DropIndicator,
          apply: () => moveTasksToGroup(sourceIds, groupId),
        };
      }
      if (targetKey.startsWith("g:")) {
        // A status group takes the tasks of its status that are elsewhere.
        const movable = sources.filter(
          (t) => sectionOfTask(t, organize) !== targetKey && statusSection(taskGroupStatus(t)) === targetKey,
        );
        if (!movable.length) return null;
        return {
          indicator: { kind: "section", key: targetKey } as DropIndicator,
          apply: () => moveTasksToStatusGroup(movable.map((t) => t.id)),
        };
      }
      // Manual order is per status group; rows under a project keep its attention order.
      if (searchingRef.current || rootOfRef.current) return null;
      const target = tasks.get(targetKey);
      if (!target || sourceIds.includes(target.id)) return null;
      const movable = sources.filter((t) => canReorderTask(t, target, organize));
      if (!movable.length) return null;
      return {
        indicator: { kind: "row", key: targetKey, position } as DropIndicator,
        apply: () =>
          reorderTasks(
            movable.map((t) => t.id),
            target.id,
            position,
          ),
      };
    };
    const update = () => {
      const next = pointer ? (resolveDrop(pointer.data, pointer.x, pointer.y)?.indicator ?? null) : null;
      setDropIndicator((cur) => (sameIndicator(cur, next) ? cur : next));
    };
    const scroll = () => {
      frame = 0;
      if (!pointer) return;
      const scroller = tasksEl.querySelector<HTMLElement>('[role="tree"]');
      if (!scroller) return;
      const rect = scroller.getBoundingClientRect();
      const delta = pointer.y < rect.top + 24 ? -8 : pointer.y > rect.bottom - 24 ? 8 : 0;
      if (!delta) return;
      const before = scroller.scrollTop;
      scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, before + delta));
      if (scroller.scrollTop !== before) {
        update();
        frame = requestAnimationFrame(scroll);
      }
    };
    const leave = () => {
      pointer = null;
      cancelAnimationFrame(frame);
      frame = 0;
      setDropIndicator(null);
    };
    const unregister = registerDropTarget(tasksEl, {
      accepts: (type) => type === TASK_DRAG || type === GROUP_DRAG,
      over: (data, x, y) => {
        pointer = { data, x, y };
        update();
        if (!frame) frame = requestAnimationFrame(scroll);
      },
      leave,
      drop: (data, x, y) => {
        const hit = resolveDrop(data, x, y);
        leave();
        hit?.apply();
      },
    });
    return () => {
      cancelDragRef.current?.();
      leave();
      unregister();
    };
  }, [tasksEl]);
  const suppressClickRef = useRef(false);
  const mouseSelectingRef = useRef(false);
  const mouseSelectTimerRef = useRef<number | undefined>(undefined);
  const resetMouseSelecting = () => {
    mouseSelectingRef.current = false;
    if (mouseSelectTimerRef.current !== undefined) {
      window.clearTimeout(mouseSelectTimerRef.current);
      mouseSelectTimerRef.current = undefined;
    }
  };
  useEffect(() => resetMouseSelecting, []);
  // Dropping a session editor tab anywhere on the tool window docks it.
  const viewRef = useRef<HTMLDivElement>(null);
  const [tabOver, setTabOver] = useState(false);
  useEffect(() => {
    const el = viewRef.current;
    if (!el) return;
    return registerDropTarget(el, {
      accepts: (type) => type === EDITOR_TAB_MIME,
      over: (data) => setTabOver(sessionPayloadTask(data.payload) != null),
      leave: () => setTabOver(false),
      drop: (data) => {
        setTabOver(false);
        const task = sessionPayloadTask(data.payload);
        if (task) void executeAction("agents.dockTask", task);
      },
    });
  }, [loaded, error]);
  if (!loaded)
    return (
      <div className={styles.loading}>
        <Spinner />
      </div>
    );
  if (error) return <EmptyState title="Cannot load agent tasks">{error}</EmptyState>;
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
  // Opening any session follows the global placement preference.
  const showTask = (task: string) => {
    setHistoryOpen(false);
    void executeAction("agents.openTask", task);
  };
  const showSubagent = (task: string, subagent: string, focus = true) => {
    setHistoryOpen(false);
    openSubagent(task, subagent, { focus });
  };
  // A click or arrow key in the list opens the session but keeps focus in the list, so its
  // shortcuts (Delete) still act on the selection; Enter and double-click focus the session.
  const previewTask = (task: string) => {
    if (inline) showTask(task);
    else void executeAction("agents.openTask", { task, focus: false });
  };
  const openHistoryKey = (key: string, focus: boolean): boolean => {
    const target = historyTargets.get(key);
    if (!target) return false;
    setHistoryOpen(false);
    jumpToHistoryHit(target.taskId, target.hit, query, { focus: inline ? true : focus });
    return true;
  };
  const dragTask = (e: ReactPointerEvent<HTMLElement>, task: string, source: HTMLElement = e.currentTarget) => {
    suppressClickRef.current = false;
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    cancelDragRef.current?.();
    // A selected row drags the whole selection, in list order.
    const current = selectedRef.current;
    draggedIdsRef.current =
      current.size > 1 && current.has(task)
        ? roots
            .flatMap((n) =>
              n.kind === "group"
                ? n.group.tasks
                : n.kind === "task"
                  ? [n.task]
                  : n.kind === "comparison"
                    ? n.members
                    : n.kind === "pinned" || n.kind === "custom" || n.kind === "project"
                      ? n.tasks
                      : [],
            )
            .map((t) => t.id)
            .filter((id, i, all) => current.has(id) && all.indexOf(id) === i)
        : [task];
    cancelDragRef.current = startPointerDrag(
      e,
      source,
      { type: TASK_DRAG, payload: task },
      {
        onEnd: (dragged) => {
          suppressClickRef.current = dragged;
          cancelDragRef.current = undefined;
        },
      },
    );
  };
  const dragGroup = (e: ReactPointerEvent<HTMLElement>, group: string, source: HTMLElement = e.currentTarget) => {
    if (matches || organize.groups.length < 2 || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    cancelDragRef.current?.();
    cancelDragRef.current = startPointerDrag(
      e,
      source,
      { type: GROUP_DRAG, payload: group },
      {
        onEnd: () => {
          cancelDragRef.current = undefined;
        },
      },
    );
  };

  // The tasks under `task` in its section, for Archive All Below.
  const tasksBelow = (task: string): AgentTask[] => {
    for (const root of roots) {
      const members =
        root.kind === "group"
          ? root.group.tasks
          : root.kind === "comparison"
            ? root.members
            : root.kind === "pinned" || root.kind === "custom" || root.kind === "project"
              ? root.tasks
              : [];
      const at = members.findIndex((t) => t.id === task);
      if (at >= 0) return members.slice(at + 1);
    }
    return [];
  };
  const rowButton = (label: string, icon: "archive" | "agent-resume" | "clock" | "scale", run: () => void) => (
    <button
      type="button"
      className={styles.rowAction}
      aria-label={tx(label)}
      title={tx(label)}
      // The row selects on mouse down and opens on double click; these buttons do neither.
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        run();
      }}
    >
      <Icon name={icon} size={14} />
    </button>
  );

  const taskList = (
    <div
      ref={setTasksEl}
      style={{ "--task-age-width": ageColumnWidth } as CSSProperties}
      className={styles.tasks}
      onPointerDownCapture={() => {
        suppressClickRef.current = false;
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if ((e.target as Element).closest("button, input, textarea, [data-tree-toggle]")) return;
        const rowEl = (e.target as Element).closest<HTMLElement>("[data-tree-key]");
        const key = rowEl?.dataset.treeKey;
        if (!rowEl || !key) return;
        const ghostSource = rowEl.querySelector<HTMLElement>(`.${styles.row}`) ?? rowEl;
        if (tasks.has(key)) dragTask(e, key, ghostSource);
        else if (key.startsWith("ug:")) dragGroup(e, key.slice(3), ghostSource);
      }}
      onMouseDownCapture={(e) => {
        if (e.button !== 0 || (e.target as Element).closest("button, input, textarea, [data-tree-toggle]")) return;
        // Macrotask fallback (not microtask): browsers flush microtasks between React's capture
        // and bubble root listeners on real user clicks, which would clear this flag too early.
        mouseSelectingRef.current = true;
        if (mouseSelectTimerRef.current !== undefined) window.clearTimeout(mouseSelectTimerRef.current);
        mouseSelectTimerRef.current = window.setTimeout(resetMouseSelecting, 0);
      }}
      onMouseDown={resetMouseSelecting}
      onKeyDownCapture={resetMouseSelecting}
      // The context-menu key / Shift+F10 opens the menu of the row the tree is on.
      onKeyDown={(e) => {
        if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
        // The search field and the row buttons keep their own menu.
        if ((e.target as Element).closest("button, input, textarea")) return;
        const lead = treeRef.current?.leadKey();
        const row = lead && e.currentTarget.querySelector(`[data-tree-key="${CSS.escape(lead)}"]`);
        if (!row) return;
        e.preventDefault();
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 24, clientY: r.bottom }));
      }}
      onClick={(e) => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          return;
        }
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
        if ((e.target as Element).closest("button, input, textarea, [data-tree-toggle]")) return;
        const key = (e.target as Element).closest<HTMLElement>("[data-tree-key]")?.dataset.treeKey;
        if (key && tasks.has(key)) previewTask(key);
        else if (key && openHistoryKey(key, false)) return;
        else if (key?.startsWith("agent-sub:")) {
          // A subagent row opens its page; it never stands in for a task. The task id is a UUID,
          // so the first colon after the prefix is its end, and the session id may hold more.
          const rest = key.slice("agent-sub:".length);
          const end = rest.indexOf(":");
          const task = end > 0 ? rest.slice(0, end) : null;
          const sub = end > 0 ? rest.slice(end + 1) : null;
          if (task && sub) void executeAction("agents.openSubagent", { task, subagent: sub, focus: false });
        } else if (key) {
          const cmpBatch = comparisonBatchIdFromKey(key);
          if (cmpBatch) openComparison(cmpBatch, { focus: false });
        }
      }}
      onFocus={() => setFocusedTaskList(() => [...selectedRef.current])}
      onBlur={(e) => {
        if (!(e.relatedTarget instanceof Element && e.currentTarget.contains(e.relatedTarget)))
          setFocusedTaskList(null);
      }}
    >
      {tasks.size > 0 && (
        <SearchField
          className={styles.taskSearch}
          variant="bare"
          value={query}
          onChange={setQuery}
          clearable
          placeholder={tx("Search tasks")}
          aria-label={tx("Search tasks")}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              treeRef.current?.moveSelection(e.key === "ArrowDown" ? 1 : -1);
            } else if (e.key === "Enter") {
              const lead = treeRef.current?.leadKey();
              if (lead && tasks.has(lead)) {
                e.preventDefault();
                showTask(lead);
              } else if (lead && openHistoryKey(lead, true)) {
                e.preventDefault();
              }
            } else if (e.key === "Escape" && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery("");
            }
          }}
        />
      )}
      <Tree<Node>
        aria-label="Agent tasks"
        handleRef={treeRef}
        roots={roots}
        getKey={nodeKey}
        getLabel={(n) =>
          n.kind === "task"
            ? n.inComparison
              ? n.task.batch?.role === "judge"
                ? n.task.batch.label
                  ? `${tx("Judge")} · ${n.task.batch.label}`
                  : tx("Judge")
                : attemptDisplayLabel(n.task)
              : taskDisplayTitle(n.task)
            : n.kind === "historyTask"
              ? taskDisplayTitle(n.task)
              : n.kind === "historyHit"
                ? n.hit.snippet
                : n.kind === "historySection"
                  ? tx("In Conversations")
                  : n.kind === "comparison"
                    ? n.title
                    : n.kind === "subagent"
                      ? `${subagentSummaryTitle(n.sub)} · ${tx(subagentStatusLabel(n.sub.status))}`
                      : n.kind === "pinned"
                        ? "Pinned"
                        : n.kind === "custom"
                          ? n.group.name
                          : n.kind === "project"
                            ? basename(n.root)
                            : n.group.label
        }
        getChildren={(n) =>
          n.kind === "task"
            ? matches
              ? undefined
              : [
                  ...(swarmMembers.byCoordinator.get(n.task.id)?.map((task) => ({ kind: "task", task }) as Node) ?? []),
                  ...subagentNodes(n.task),
                ]
            : n.kind === "historySection"
              ? n.items.map((item) => ({ kind: "historyTask", key: historyTaskKey(item.task.id), ...item }) as Node)
              : n.kind === "historyTask"
                ? n.result.topHits.map(
                    (hit) =>
                      ({ kind: "historyHit", key: historyHitKey(n.task.id, hit), taskId: n.task.id, hit }) as Node,
                  )
                : n.kind === "historyHit"
                  ? undefined
                  : n.kind === "comparison"
                    ? n.members.map((task) => ({ kind: "task", task, inComparison: true }) as Node)
                    : n.kind === "subagent"
                      ? subagentChildren(n.task, n.sub.id)
                      : sectionChildren(nodeKey(n), n.kind === "group" ? n.group.tasks : n.tasks)
        }
        isExpandable={(n) =>
          n.kind === "task"
            ? !matches &&
              (swarmMembers.byCoordinator.has(n.task.id) || listedSubagents(n.task.subagents ?? []).length > 0)
            : n.kind === "subagent"
              ? listedSubagents(n.task.subagents ?? []).some((sub) => sub.parent === n.sub.id)
              : n.kind !== "historyHit"
        }
        expanded={expanded}
        // A click opens a task, a comparison or a subagent; only sections open and close on click.
        activateExpandable={(n) => n.kind === "task" || n.kind === "comparison" || n.kind === "subagent"}
        onExpandedChange={(_next, node, open) =>
          setCollapsed((c) => {
            const s = new Set(c);
            if (open) s.delete(nodeKey(node));
            else s.add(nodeKey(node));
            return s;
          })
        }
        selected={selected}
        onSelectionChange={(sel, lead, reason) => {
          setSelected(sel);
          selectedRef.current = sel;
          notifyTaskListSelectionChanged();
          // Mouse clicks open on release (`onClick`) so starting a drag never opens the task.
          if (reason !== "contextMenu" && !mouseSelectingRef.current && sel.size === 1) {
            if (!inline && lead?.kind === "task" && sel.has(lead.task.id)) previewTask(lead.task.id);
            // A subagent has no task row of its own: showing it is what selecting it means.
            else if (lead?.kind === "subagent") showSubagent(lead.task.id, lead.sub.id, false);
            else if (!inline && lead?.kind === "historyHit")
              jumpToHistoryHit(lead.taskId, lead.hit, query, { focus: false });
            else if (!inline && lead?.kind === "historyTask") openHistoryKey(lead.key, false);
          }
        }}
        onActivate={(n) => {
          if (n.kind === "task") showTask(n.task.id);
          else if (n.kind === "comparison") openComparison(n.batchId);
          else if (n.kind === "subagent") showSubagent(n.task.id, n.sub.id);
          else if (n.kind === "historyHit" || n.kind === "historyTask") openHistoryKey(n.key, true);
        }}
        onContextMenu={(n, sel, e) => {
          if (!n) return;
          if (n.kind === "custom") {
            const key = nodeKey(n);
            showContextMenu(
              e,
              groupMenu(n.group, n.tasks, () =>
                setCollapsed((c) => (c.has(key) ? new Set([...c].filter((k) => k !== key)) : c)),
              ),
            );
            return;
          }
          if (n.kind === "group" && n.group.status === "automated") {
            showContextMenu(e, automationsGroupMenu());
            return;
          }
          if (n.kind === "comparison") {
            showContextMenu(e, taskMenu(n.members));
            return;
          }
          if (n.kind === "historyTask") {
            showContextMenu(e, taskMenu([n.task]));
            return;
          }
          if (n.kind === "subagent") {
            showContextMenu(e, subagentMenu(n.task, n.sub));
            return;
          }
          if (n.kind !== "task") return;
          const selection = [...sel].flatMap((id) => {
            const task = tasks.get(id);
            return task ? [task] : [];
          });
          showContextMenu(e, taskMenu(selection, selection.length === 1 ? tasksBelow(n.task.id) : []));
        }}
        rowClassName={(n) => {
          if (!dropIndicator || dropIndicator.key !== nodeKey(n)) return undefined;
          if (dropIndicator.kind === "section") return styles.dropOver;
          return dropIndicator.position === "before" ? styles.dropBefore : styles.dropAfter;
        }}
        renderNode={(n) => {
          switch (n.kind) {
            case "historySection":
              return (
                <GroupRow
                  icon="search"
                  label={<T>In Conversations</T>}
                  count={n.items.length}
                  trailing={
                    n.indexing ? (
                      <span className={styles.indexingStatus} title={tx("Indexing conversations…")}>
                        <Spinner size={11} />
                        <T>Indexing…</T>
                      </span>
                    ) : undefined
                  }
                />
              );
            case "historyTask": {
              const displayTitle = taskDisplayTitle(n.task);
              const extraMatches = n.result.matchCount - n.result.topHits.length;
              return (
                <span className={styles.row} title={displayTitle}>
                  <Icon name={agentIcon(n.task.provider, providers)} size={16} label={providerName(n.task.provider)} />
                  <span className={styles.title}>{displayTitle}</span>
                  {n.task.status === "archived" && (
                    <span className={styles.autoTag}>
                      <T>Archived</T>
                    </span>
                  )}
                  {extraMatches > 0 ? (
                    <span className={styles.hitCount}>{tx`+${extraMatches} more`}</span>
                  ) : n.result.matchCount > 1 ? (
                    <span className={styles.hitCount}>{n.result.matchCount}</span>
                  ) : null}
                  <span className={styles.age}>{n.task.updatedMs != null ? age(n.task.updatedMs) : null}</span>
                </span>
              );
            }
            case "historyHit": {
              const kindText = tx(hitKindLabel(n.hit.kind));
              return (
                <span className={styles.row} title={`${kindText}: ${n.hit.snippet}`}>
                  <span className={styles.hitKind}>{kindText}</span>
                  <span className={styles.hitSnippet}>
                    <HighlightedText text={n.hit.snippet} indices={highlightRangesToIndices(n.hit.highlights)} />
                  </span>
                </span>
              );
            }
            case "pinned":
              return <GroupRow label={<T>Pinned</T>} count={n.tasks.length} />;
            case "custom":
              return <GroupRow label={n.group.name} count={n.tasks.length} />;
            case "project":
              return <GroupRow icon="folder" label={basename(n.root)} count={n.tasks.length} />;
            case "group":
              return (
                <GroupRow
                  icon={n.group.status === "automated" ? "clock" : undefined}
                  label={<T>{n.group.label}</T>}
                  count={n.group.tasks.length}
                  actions={
                    n.group.status === "automated"
                      ? rowButton("Open Automations", "clock", () => openAutomations())
                      : undefined
                  }
                />
              );
            case "comparison": {
              const attemptsOnly = n.members.filter((m) => m.batch?.role !== "judge");
              const judgeMember = n.members.find((m) => m.batch?.role === "judge") ?? null;
              const summary = summarizeBatchCounts(attemptsOnly, judgeMember);
              const detailText =
                summary.needsInput > 0
                  ? tx`${summary.needsInput} needs input`
                  : summary.working > 0
                    ? tx`${summary.working} running`
                    : summary.judgeBusy
                      ? tx("Judging attempts…")
                      : tx("Review ready");
              return (
                <span className={styles.row} title={`${n.title} · ${detailText}`}>
                  <Icon name="scale" size={15} label={tx("Model Comparison")} />
                  <span className={styles.title}>{n.title}</span>
                  <span className={styles.detail}>{detailText}</span>
                  <span className={styles.rowTail}>
                    <span className={styles.rowActions}>
                      {rowButton("Open Model Comparison", "scale", () => openComparison(n.batchId))}
                    </span>
                  </span>
                </span>
              );
            }
            case "task": {
              const interrupted = isInterrupted(n.task);
              const { swarmStatus } = n.task;
              const shown = swarmStatus && swarmStatus !== "stopped" ? { ...n.task, status: swarmStatus } : n.task;
              const unreadTone =
                unread.has(n.task.id) && swarmStatus !== "stopped" ? taskAttentionTone(shown, true) : null;
              const autoMeta = n.task.automation;
              const parentAuto = autoMeta ? automationsById.get(autoMeta.automationId) : undefined;
              const detached = Boolean(autoMeta && automationsLoaded && !parentAuto);
              const inAutomatedGroup = sectionOfTask(n.task, organize) === statusSection("automated");
              const seat = n.task.swarm;
              const coordinator = seat?.member === "coordinator";
              const displayTitle = n.inComparison
                ? n.task.batch?.role === "judge"
                  ? n.task.batch.label
                    ? `${tx("Judge")} · ${n.task.batch.label}`
                    : tx("Judge")
                  : attemptDisplayLabel(n.task)
                : seat && seat.member !== "coordinator" && !matches
                  ? seat.member
                  : taskDisplayTitle(n.task);
              const tooltipParts: string[] = [];
              if (interrupted) {
                tooltipParts.push(
                  tx(interruptionBannerText(n.task.interrupted!.reason, n.task.interrupted!.wasWaitingForInput)),
                );
              } else if (n.task.error) {
                tooltipParts.push(n.task.error);
              } else {
                tooltipParts.push(autoMeta ? `${displayTitle} #${autoMeta.runNumber}` : displayTitle);
              }
              if (autoMeta) {
                if (detached) {
                  tooltipParts.push(tx("Parent automation was deleted"));
                } else if (parentAuto) {
                  if (parentAuto.enabled && parentAuto.nextRunMs) {
                    const nextLabel = parentAuto.nextRunOverrideMs != null ? tx("Next (by agent):") : tx("Next:");
                    tooltipParts.push(`${nextLabel} ${formatShortTimestamp(parentAuto.nextRunMs)}`);
                  } else if (!parentAuto.enabled) {
                    tooltipParts.push(tx("Schedule paused"));
                  }
                }
              }
              if (swarmStatus === "needsInput") tooltipParts.push(tx("A member needs input"));
              else if (swarmStatus)
                tooltipParts.push(tx(swarmStatus === "stopped" ? "Stopped" : taskStatusLabel(shown)));
              if (coordinator) tooltipParts.push(providerName(n.task.provider));
              const tooltip = tooltipParts.join(" · ");
              return (
                <span className={styles.row} title={tooltip}>
                  <Icon
                    name={coordinator ? "swarm" : agentIcon(n.task.provider, providers)}
                    size={16}
                    label={coordinator ? tx("Swarm") : providerName(n.task.provider)}
                  />
                  <span className={styles.title} data-unread={unread.has(n.task.id) || undefined}>
                    {matches?.get(n.task.id)?.length ? (
                      <HighlightedText text={displayTitle} indices={matches.get(n.task.id)!} />
                    ) : (
                      displayTitle
                    )}
                  </span>

                  {autoMeta && <span className={styles.runNumber}>#{autoMeta.runNumber}</span>}
                  {autoMeta && !inAutomatedGroup && (
                    <Icon name="clock" size={12} className={styles.autoCue} label={tx("Automated")} />
                  )}
                  {detached && (
                    <span className={styles.autoTag}>
                      <T>Detached</T>
                    </span>
                  )}
                  {unreadTone && (
                    <span title={tx(taskStatusLabel(shown))}>
                      <Badge dot tone={unreadTone}>
                        {tx(taskStatusLabel(shown))}
                      </Badge>
                    </span>
                  )}
                  {project?.workspace && !rootOf && (
                    <span className={styles.taskProject} title={n.task.projectRoot ?? project.root}>
                      {basename(n.task.projectRoot ?? project.root)}
                    </span>
                  )}
                  {!n.inComparison && n.task.batch?.label && (
                    <span className={styles.detail}>{n.task.batch.label}</span>
                  )}
                  {isWorktreeSession(n.task, project?.root) && n.task.branch && (
                    <span className={styles.detail}>{branchLabel(n.task.branch)}</span>
                  )}
                  <span className={styles.rowTail}>
                    <span className={styles.rowActions}>
                      {!n.inComparison &&
                        n.task.batch &&
                        rowButton("Open Model Comparison", "scale", () => openComparison(n.task.batch!.id))}
                      {(interrupted || isWaitingForNetwork(n.task)) &&
                        rowButton(
                          "Resume",
                          "agent-resume",
                          () => void executeAction("agents.resumeTasks", [n.task.id]),
                        )}
                    </span>
                    <span className={styles.status}>
                      {swarmStatus === "stopped" ? (
                        <Icon name="stop" size={13} label="Stopped" />
                      ) : (
                        <TaskStatusIcon task={shown} />
                      )}
                    </span>
                    <span className={styles.rowEnd}>
                      {canArchive(n.task) && (
                        <span className={styles.rowActions}>
                          {rowButton(
                            "Archive",
                            "archive",
                            () => void executeAction("agents.archiveTasks", [n.task.id]),
                          )}
                        </span>
                      )}
                      <span className={styles.age}>{n.task.updatedMs != null ? age(n.task.updatedMs) : null}</span>
                    </span>
                  </span>
                </span>
              );
            }
            case "subagent": {
              // The same one line a task row shows: its title, its status marker and its time.
              const title = subagentSummaryTitle(n.sub);
              const status = tx(subagentStatusLabel(n.sub.status));
              const at = n.sub.endedMs ?? n.sub.startedMs;
              return (
                <span
                  className={styles.row}
                  title={[title, status, n.sub.activity].filter(Boolean).join(" · ")}
                  data-subagent={n.sub.id}
                >
                  <span className={styles.subagentLabel}>
                    <Icon
                      name="toolwindow-hierarchy"
                      size={14}
                      className={styles.subagentIcon}
                      label={tx("Subagent")}
                    />
                    <span className={styles.title}>{title}</span>
                  </span>
                  <span className={styles.rowTail}>
                    <span className={styles.status}>
                      <SubagentStatusIcon sub={n.sub} />
                    </span>
                    <span className={styles.rowEnd}>
                      <span className={styles.age}>{at != null ? age(at) : null}</span>
                    </span>
                  </span>
                </span>
              );
            }
          }
        }}
        empty={
          matches ? (
            <div className={styles.empty}>
              <T>No matching tasks</T>
            </div>
          ) : (
            <div className={styles.empty}>
              <T>No agent tasks yet</T>
              <button type="button" className={styles.link} onClick={() => openHome()}>
                <T>New Task…</T>
              </button>
              {/* Docked, the list shows in the history popup, which lists the sessions itself. */}
              {!inline && (
                <button type="button" className={styles.link} onClick={showImportSessions}>
                  <T>Import Sessions…</T>
                </button>
              )}
            </div>
          )
        }
      />
    </div>
  );

  return (
    <div ref={viewRef} className={clsx(styles.view, tabOver && styles.dropTarget)}>
      <div className={styles.content}>
        {!inline && (
          <div className={styles.allProjectsWrap}>
            <AllProjectsSection />
          </div>
        )}
        {inline && (
          <div className={styles.docked}>
            <div ref={tabBarRef} className={styles.dockedBar} data-agent-tabs>
              <ToolWindowContentTabs>
                <Tabs
                  variant="compact"
                  layout="squeeze"
                  aria-label="Agent sessions"
                  activeId={activeTab}
                  onSelect={(id) => activateDockedTab(id)}
                  onClose={(id) => {
                    focusAfterClose.current = true;
                    closeDockedTab(id);
                  }}
                  items={(dockedTabs.length ? dockedTabs : [activeTab]).map((id) => {
                    if (id === HOME) return { id, label: "New Agent Task" };
                    const title = tasks.get(id)?.title ?? id;
                    return {
                      id,
                      label: (
                        <span title={title} onPointerDown={(e) => dragTask(e, id)}>
                          {title}
                        </span>
                      ),
                      text: title,
                      verbatim: true,
                      trailing: <TaskStatusMark task={id} />,
                    };
                  })}
                  trailing={
                    <>
                      <IconButton icon="plus" action="agents.newTask" />
                      <IconButton
                        ref={historyRef}
                        icon="history"
                        action="agents.sessionHistory"
                        title="Agent Session History"
                        aria-label="Agent sessions"
                        aria-haspopup="dialog"
                        aria-expanded={historyOpen}
                      />
                    </>
                  }
                />
              </ToolWindowContentTabs>
            </div>
            {/* Keep the draft's project picker and any pending start alive while browsing sessions. */}
            {(homeOpen || dockedTabs.includes(HOME)) && (
              <div className={styles.dockedSession} hidden={!homeOpen}>
                <ToolWindowShownProvider value={homeOpen}>
                  <HomeEditor docked />
                </ToolWindowShownProvider>
              </div>
            )}
            {docked && (
              <div className={styles.dockedSession}>
                <SessionEditor
                  docked
                  input={{
                    kind: SESSION_KIND,
                    key: sessionKey(docked),
                    data: { task: docked, title: tasks.get(docked)?.title },
                  }}
                />
              </div>
            )}
          </div>
        )}
        {!inline && taskList}
        {inline && (
          <Popup
            open={historyOpen}
            anchor={historyRef}
            onClose={() => setHistoryOpen(false)}
            aria-label={tx("Agent sessions")}
            className={styles.history}
          >
            <div className={styles.historyTitle}>
              <T>Agent sessions</T>
            </div>
            {taskList}
            {(external.length > 0 || externalError) && (
              <>
                <div className={styles.historyTitle}>
                  <T>Sessions from other apps</T>
                </div>
                {externalError ? (
                  <div className={styles.empty}>{externalError}</div>
                ) : (
                  <div className={styles.external}>
                    {external.slice(0, externalShown).map((s, index) => {
                      const key = externalKey(s.provider, s.sessionId);
                      return (
                        <div
                          key={key}
                          ref={index === externalShown - EXTERNAL_PAGE ? firstNewRow : undefined}
                          tabIndex={-1}
                          className={styles.row}
                          {...tooltipAttrs(sessionTooltip(s, tx), undefined, true)}
                        >
                          <Icon name={agentIcon(s.provider, providers)} size={16} label={providerName(s.provider)} />
                          <span className={styles.title}>{s.title}</span>
                          {s.inUse && (
                            <span className={styles.inUse} title={tx("Open in another app")}>
                              <T>In use</T>
                            </span>
                          )}
                          <span className={styles.age}>{s.updatedMs != null ? age(s.updatedMs) : null}</span>
                          <button
                            type="button"
                            className={styles.link}
                            disabled={importing.has(key)}
                            onClick={() => void importExternalSession(s.provider, s.sessionId).catch(() => {})}
                          >
                            <T>Import</T>
                          </button>
                          {s.forkable && (
                            <button
                              type="button"
                              className={styles.link}
                              disabled={importing.has(key)}
                              title={tx("Fork into a new task")}
                              onClick={() =>
                                void forkExternalSession(
                                  s.provider,
                                  s.sessionId,
                                  s.cwd ?? useProject.getState().project?.root ?? "",
                                ).catch(() => {})
                              }
                            >
                              <T>Fork</T>
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {external.length > externalShown && (
                      <button
                        type="button"
                        className={styles.link}
                        onClick={() => void executeAction(SHOW_MORE_SESSIONS)}
                      >
                        <T>Show more</T>
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </Popup>
        )}
      </div>
    </div>
  );
}
