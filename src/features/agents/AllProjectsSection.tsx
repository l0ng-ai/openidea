/**
 * The "All projects" section of the Agents tool window: every agent task across the open
 * project windows, with live status, in the switcher's visual language. Rows jump like
 * the switcher: open here, focus the window that has the task, or open its worktree.
 * Live state comes from `agentSubscribeAll` when the backend has it, with an
 * `agentAllTasks` snapshot refresh as the fallback while it is missing.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { AgentTask } from "@/bindings";
import { Badge, Icon, Spinner, T } from "@/ui";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { useWindowGroup } from "@/platform/windowGroups";
import { usePaneShown } from "@/workbench/contributions";
import { branchLabel, providerIcon, taskDisplayTitle, taskStatusLabel } from "./model";
import { basename } from "@/platform/project";
import { attentionRank, compareSwitcherTasks, dedupeTasks, type SwitcherTask } from "./taskSwitcher/taskSwitcherModel";
import { useAgents } from "./store";
import { TaskStatusMark } from "./TaskStatusMark";
import { mirrorTasks, planProgressById, useCrossTasksSubscription } from "./crossTasks";
import { jumpToTask } from "./taskSwitcher/jump";
import { useAgentSettings } from "@/platform/agentSettings";
import styles from "./Agents.module.css";

/**
 * Decorates the merged task list with where each task lives, like the switcher: the local
 * live store first, then the cross-project mirror/snapshot, deduped by id.
 */
export function decorateSwitcherTasks(
  local: readonly AgentTask[],
  remote: readonly AgentTask[],
  root: string | null,
  windowRoots: ReadonlyMap<string, string>,
  unread: ReadonlySet<string>,
): SwitcherTask[] {
  const localIds = new Set(local.map((t) => t.id));
  const merged = dedupeTasks([...local, ...remote.filter((t) => !localIds.has(t.id))]);
  return merged.map((task) => {
    const isLocal = localIds.has(task.id);
    return {
      task,
      local: isLocal,
      remote: !isLocal && !!root && task.cwd !== root,
      windowLabel: task.cwd ? (windowRoots.get(task.cwd) ?? null) : null,
      unread: unread.has(task.id) || !!task.unread,
    } satisfies SwitcherTask;
  });
}

export function AllProjectsSection() {
  const tx = useTx();
  const shown = usePaneShown();
  const root = useProject((s) => s.project?.root) ?? null;
  const tasks = useAgents((s) => s.tasks);
  const unread = useAgents((s) => s.unread);
  const tabs = useWindowGroup((s) => s.tabs);
  const panel = useAgentSettings().panel;
  const [focusedIndex, setFocusedIndex] = useState(-1);
  // The mirror stays live (channel + snapshot sweep) only while the panel is shown; when
  // the panel counts only this project, the cross-project stream is not needed at all.
  const mirrorVersion = useCrossTasksSubscription(shown && panel.scope === "all");

  const windowRoots = useMemo(
    () => new Map(tabs.filter((tab) => tab.root).map((tab) => [tab.root as string, tab.label] as const)),
    [tabs],
  );
  const rows = useMemo(() => {
    void mirrorVersion; // re-renders when the live channel updates the module-local mirror
    const mirrored = mirrorTasks();
    const localIds = new Set(tasks.keys());
    const all = decorateSwitcherTasks(
      [...tasks.values()],
      mirrored.filter((t) => !localIds.has(t.id)),
      root,
      windowRoots,
      unread,
    );
    return all.filter((row) => row.task.status !== "archived").sort(compareSwitcherTasks);
    // `mirrorVersion` re-renders on the live channel's notifications.
  }, [tasks, root, windowRoots, unread, mirrorVersion]);

  // scope=current: only this window's project keeps its rows; the hidden-when-empty rule
  // then collapses the whole section, as it already does for a project without tasks.
  const visible = useMemo(
    () => (panel.scope === "all" ? rows : rows.filter((r) => (r.task.projectRoot ?? r.task.cwd) === root)),
    [rows, panel.scope, root],
  );

  // This window's project first, then the others alphabetically; only projects with tasks.
  const groups = useMemo(() => {
    const byRoot = new Map<string, SwitcherTask[]>();
    for (const row of visible) {
      const rowRoot = row.task.projectRoot ?? row.task.cwd ?? "";
      const list = byRoot.get(rowRoot);
      if (list) list.push(row);
      else byRoot.set(rowRoot, [row]);
    }
    const entries = [...byRoot.entries()].map(([projectRoot, groupRows]) => ({
      projectRoot,
      name: basename(projectRoot) || projectRoot,
      rows: groupRows,
      own: projectRoot === root,
    }));
    entries.sort((a, b) => Number(b.own) - Number(a.own) || a.name.localeCompare(b.name));
    return entries;
  }, [visible, root]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setFocusedIndex((i) => {
        if (visible.length === 0) return -1;
        if (i < 0) return 0;
        return (i + (e.key === "ArrowDown" ? 1 : -1) + visible.length) % visible.length;
      });
    } else if (e.key === "Enter" || e.key === " ") {
      const row = visible[focusedIndex];
      if (row) {
        e.preventDefault();
        jumpToTask(row);
      }
    }
  };

  const containerRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const hasRows = visible.length > 0;
  // When the section disappears (all tasks gone or hidden), focus would drop to <body>;
  // restore the element focused before the rows instead.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    return () => {
      const prev = restoreFocusRef.current;
      if (prev && document.contains(prev)) prev.focus();
    };
  }, [hasRows]);

  const onFocus = (e: ReactFocusEvent<HTMLDivElement>) => {
    const prev = e.relatedTarget as HTMLElement | null;
    if (prev && !containerRef.current?.contains(prev)) restoreFocusRef.current = prev;
  };

  if (visible.length === 0) return null;

  return (
    <div ref={containerRef} className={styles.allProjects} onKeyDown={onKeyDown} onFocus={onFocus}>
      <div className={styles.allProjectsHeader}>
        <T>All projects</T>
        <span className={styles.count}>{visible.length}</span>
      </div>
      <ul className={styles.allProjectsList} aria-label={tx("All projects")}>
        {groups.flatMap((group) => [
          <li key={`h:${group.projectRoot}`} className={styles.allProjectsGroup}>
            {group.name || tx("Another project")}
          </li>,
          ...group.rows.map((row) => (
            <li key={row.task.id}>
              <PanelRow
                row={row}
                focused={row === visible[focusedIndex]}
                onFocus={() => setFocusedIndex(visible.indexOf(row))}
              />
            </li>
          )),
        ])}
      </ul>
    </div>
  );
}

/** Whether a task waits for the human: the rank the status word carries a warning tone. */
const attentionBlocked = (task: AgentTask): boolean => attentionRank(task) === 0;

function PanelRow({ row, focused, onFocus }: { row: SwitcherTask; focused: boolean; onFocus: () => void }) {
  const tx = useTx();
  const { task } = row;
  // The local store's copy stays live through agentSubscribe; the mirrored copy carries
  // its own last-known state from the cross-project events.
  const localStatus = useAgents((s) => s.tasks.get(task.id));
  const current = localStatus ?? task;
  const title = taskDisplayTitle(task);
  const usage = current.usage;
  const usagePercent = usage && usage.size > 0 ? Math.min(100, Math.round((usage.used / usage.size) * 100)) : null;
  const subagents = workingSubagentCount(current.background ?? []);
  const plan = planProgressById(task.id);
  const planShown = plan && plan.total > 0 && plan.done < plan.total;
  return (
    <button
      type="button"
      className={styles.allProjectsRow}
      data-focused={focused || undefined}
      onFocus={onFocus}
      onClick={() => jumpToTask(row)}
      title={title}
    >
      <TaskStatusMark task={task.id} decorative />
      {!localStatus && current.status === "running" && !attentionBlocked(current) && (
        <Spinner size={10} label={tx("Running")} />
      )}
      {!localStatus && (current.status !== "running" || attentionBlocked(current)) && current.status !== "ready" && (
        <span className={styles.allProjectsStatus} data-tone={attentionBlocked(current) ? "warning" : undefined}>
          {tx(taskStatusLabel(current))}
        </span>
      )}
      {!localStatus && current.status === "ready" && attentionBlocked(current) && (
        <span className={styles.allProjectsStatus} data-tone="warning">
          {tx(taskStatusLabel(current))}
        </span>
      )}
      <Icon name={providerIcon(task.provider)} size={16} className={styles.allProjectsIcon} />
      <span className={styles.allProjectsTitle}>{title}</span>
      {usagePercent != null && (
        <span
          className={styles.allProjectsUsage}
          data-tone={usagePercent >= 90 ? "danger" : usagePercent >= 75 ? "warning" : undefined}
        >
          {usagePercent}%
        </span>
      )}
      {planShown && (
        <span className={styles.allProjectsMeta} title={tx`Plan ${plan.done}/${plan.total}`}>
          <T>Plan</T>
          <span>
            {plan.done}/{plan.total}
          </span>
        </span>
      )}
      {subagents > 0 && (
        <span className={styles.allProjectsMeta}>
          <T>Workers</T>
          <span>{subagents}</span>
        </span>
      )}
      {task.branch && (
        <span className={styles.allProjectsBranch} title={task.branch}>
          <Icon name="branch" size={12} className={styles.allProjectsBranchIcon} aria-hidden="true" />
          {branchLabel(task.branch)}
        </span>
      )}
      {row.unread && (
        <Badge dot tone="accent">
          <T>Unread</T>
        </Badge>
      )}
      {row.remote && <span className={styles.allProjectsWindow}>{tx("Another project")}</span>}
      {!row.remote && row.windowLabel && (
        <span className={styles.allProjectsWindow}>{tx("Open in another window")}</span>
      )}
      {!row.local && !row.windowLabel && task.isolation === "worktree" && (
        <span className={styles.allProjectsWindow}>{tx("Open Worktree in New Window")}</span>
      )}
    </button>
  );
}

/** The task's background workers still running (v2 subagent sessions and shells). */
function workingSubagentCount(background: ReadonlyArray<{ kind: string }>): number {
  return background.filter((b) => b.kind === "subagent").length;
}
