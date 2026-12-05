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
import { Channel } from "@tauri-apps/api/core";
import type { AgentEvent, AgentTask } from "@/bindings";
import { Badge, Icon, Spinner, T } from "@/ui";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { windowLabel } from "@/platform/auxWindow";
import { call, commands, isTauri } from "@/platform/ipc";
import { useWindowGroup } from "@/platform/windowGroups";
import { useToolWindowShown } from "@/workbench/contributions";
import { branchLabel, providerIcon, taskDisplayTitle, taskStatusLabel } from "./model";
import { basename } from "@/platform/project";
import { attentionRank, compareSwitcherTasks, dedupeTasks, type SwitcherTask } from "./taskSwitcher/taskSwitcherModel";
import { useAgents } from "./store";
import { TaskStatusMark } from "./TaskStatusMark";
import { allAgentTasks } from "./taskSwitcher/switcherStore";
import { jumpToTask } from "./taskSwitcher/jump";
import styles from "./Agents.module.css";

/** How often the cross-project snapshot refreshes while the tool window is visible. */
const REFRESH_MS = 5000;

/** Project roots whose `unsubscribed` arrived: their tasks stopped being live. */
const deadRoots = new Set<string>();

/** The cross-project task mirror the live channel fills, shared by this section's rows. */
const crossTasks = new Map<string, AgentTask>();
const listeners = new Set<() => void>();

function notifyCrossTasks() {
  for (const l of listeners) l();
}

/** Test/reset hook: empties the cross-project mirror and plan progress. */
export function clearCrossTasksMirror() {
  crossTasks.clear();
  planProgress.clear();
  deadRoots.clear();
  subscribed = false;
}
/** A plan entry per task, from the live channel (its latest `plan` timeline entry). */
export type PlanProgress = { done: number; total: number };
const planProgress = new Map<string, PlanProgress>();
const planProgressOf = (items: ReadonlyArray<{ status: string }>): PlanProgress => ({
  done: items.filter((i) => i.status === "completed").length,
  total: items.length,
});

/** Subscribes once per window to every project's agent events; defensive while the command lands. */
let subscribed = false;
async function subscribeAll(): Promise<boolean> {
  const subscribeAllCommand = (
    commands as { agentSubscribeAll?: (subscriber: string, onEvent: Channel<AgentEvent>) => Promise<unknown> }
  ).agentSubscribeAll;
  if (typeof subscribeAllCommand !== "function" || !isTauri()) return false;
  const channel = new Channel<AgentEvent>();
  channel.onmessage = (event) => {
    // The two additive variants may be absent from the bindings snapshot; read them loosely.
    const type = (event as { type?: string }).type;
    if (type === "task") {
      const task = (event as { task: AgentTask }).task;
      const root = task.projectRoot ?? task.cwd ?? "";
      if (!deadRoots.has(root)) {
        crossTasks.set(task.id, task);
        notifyCrossTasks();
      }
    } else if (type === "removed") {
      // Removal has no root attached; the next snapshot sweep drops it from the mirror.
    } else if (type === "unsubscribed") {
      const root = (event as { root?: string }).root;
      if (root) deadRoots.add(root);
    } else if (type === "subscribed") {
      const root = (event as { root?: string }).root;
      if (root) deadRoots.delete(root);
    } else if (type === "entry") {
      // The plan entry replaces in place on every update; keep only the progress counts.
      const { task, entry } = event as { task: string; entry: { type?: string; items?: { status: string }[] } };
      if (entry?.type === "plan" && Array.isArray(entry.items)) {
        planProgress.set(task, planProgressOf(entry.items));
        notifyCrossTasks();
      }
    }
  };
  try {
    await call(subscribeAllCommand(windowLabel(), channel) as never);
    return true;
  } catch {
    return false;
  }
}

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
  const shown = useToolWindowShown();
  const root = useProject((s) => s.project?.root) ?? null;
  const tasks = useAgents((s) => s.tasks);
  const unread = useAgents((s) => s.unread);
  const tabs = useWindowGroup((s) => s.tabs);
  const [remote, setRemote] = useState<readonly AgentTask[]>([]);
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const [mirrorVersion, setMirrorVersion] = useState(0);

  // The live channel updates a module-local store; subscribe to its notifications so the
  // rows re-render, whether the task snapshot list changed or only a plan entry did.
  useEffect(() => {
    const notify = () => setMirrorVersion((v) => v + 1);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
    };
  }, []);

  // Live subscription: remote task updates apply in place. One per window; the backend
  // detaches it when the window closes, so no unsubscribe is needed.
  useEffect(() => {
    if (!shown || subscribed) return;
    subscribed = true;
    void subscribeAll()
      .then((ok) => {
        if (!ok) subscribed = false;
      })
      .catch(() => {
        subscribed = false;
      });
  }, [shown]);

  const refresh = () => {
    // The snapshot sweep stays even with the live channel: it catches removals and
    // projects whose manager this window never adopted.
    void allAgentTasks()
      .then((all) => {
        crossTasks.clear();
        for (const t of all) crossTasks.set(t.id, t);
        notifyCrossTasks();
        setRemote(all);
      })
      .catch(() => {});
  };

  // Snapshot on show and on window focus, then every few seconds while visible.
  useEffect(() => {
    if (!shown) return;
    refresh();
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [shown]);

  const windowRoots = useMemo(
    () => new Map(tabs.filter((tab) => tab.root).map((tab) => [tab.root as string, tab.label] as const)),
    [tabs],
  );
  const rows = useMemo(() => {
    void mirrorVersion; // re-renders when the live channel updates the module-local mirror
    const localIds = new Set(tasks.keys());
    const mirrored = [...crossTasks.values()];
    const all = decorateSwitcherTasks(
      [...tasks.values()],
      [...mirrored, ...remote.filter((t) => !crossTasks.has(t.id) && !localIds.has(t.id))],
      root,
      windowRoots,
      unread,
    );
    return all.filter((row) => row.task.status !== "archived").sort(compareSwitcherTasks);
    // `mirrorVersion` re-renders on the live channel's notifications.
  }, [tasks, remote, root, windowRoots, unread, mirrorVersion]);

  // This window's project first, then the others alphabetically; only projects with tasks.
  const groups = useMemo(() => {
    const byRoot = new Map<string, SwitcherTask[]>();
    for (const row of rows) {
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
  }, [rows, root]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setFocusedIndex((i) => {
        if (rows.length === 0) return -1;
        if (i < 0) return 0;
        return (i + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      });
    } else if (e.key === "Enter" || e.key === " ") {
      const row = rows[focusedIndex];
      if (row) {
        e.preventDefault();
        jumpToTask(row);
      }
    }
  };

  const containerRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const hasRows = rows.length > 0;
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

  if (rows.length === 0) return null;

  return (
    <div ref={containerRef} className={styles.allProjects} onKeyDown={onKeyDown} onFocus={onFocus}>
      <div className={styles.allProjectsHeader}>
        <T>All projects</T>
        <span className={styles.count}>{rows.length}</span>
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
                focused={row === rows[focusedIndex]}
                onFocus={() => setFocusedIndex(rows.indexOf(row))}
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
  const plan = planProgress.get(task.id);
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
      <TaskStatusMark task={task.id} />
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
