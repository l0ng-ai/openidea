/**
 * The Task Switcher overlay (D1): every agent task across the open windows, jumped to from
 * any window. Rows show the task's status, provider, title, branch and which window holds
 * it; Enter opens the conversation in this window, focuses the window that has it, or
 * offers opening the task's worktree as one. Escape closes and restores focus.
 */
import { useEffect, useId, useMemo, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isWebMode } from "@/platform/webBridge";
import { useWindowGroup } from "@/platform/windowGroups";
import { Badge, Icon, Kbd, List, Popup, SearchField, T } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { branchLabel, providerIcon, taskDisplayTitle } from "../model";
import { TaskStatusMark } from "../TaskStatusMark";
import { useAgents } from "../store";
import { dedupeTasks, moveSelection, switcherRows, type SwitcherTask } from "./taskSwitcherModel";
import { allAgentTasks, closeTaskSwitcher, useTaskSwitcher } from "./switcherStore";
import styles from "./TaskSwitcher.module.css";

const switcherAnchor = {
  getBoundingClientRect: () => new DOMRect(window.innerWidth / 2, 72, 0, 0),
};

export function TaskSwitcherOverlay() {
  const open = useTaskSwitcher((s) => s.open);
  if (!open) return null;
  return <TaskSwitcherPopup />;
}

function TaskSwitcherPopup() {
  const tx = useTx();
  const root = useProject((s) => s.project?.root) ?? null;
  const tasks = useAgents((s) => s.tasks);
  const unread = useAgents((s) => s.unread);
  const tabs = useWindowGroup((s) => s.tabs);
  const [query, setQuery] = useState("");
  const [all, setAll] = useState<readonly SwitcherTask[]>([]);
  const [active, setActive] = useState(-1);
  const rowHeight = useRowHeight(28);
  const listId = useId();

  useEffect(() => {
    let disposed = false;
    void allAgentTasks()
      .then((remote) => {
        if (disposed) return;
        // `agentAllTasks` covers every project; this window's store carries its live state.
        const localIds = new Set(tasks.keys());
        const merged = dedupeTasks([...tasks.values(), ...remote.filter((t) => !localIds.has(t.id))]);
        const roots = new Map(tabs.filter((tab) => tab.root).map((tab) => [tab.root as string, tab.label] as const));
        setAll(
          merged.map((task) => {
            const local = tasks.has(task.id);
            return {
              task,
              local,
              remote: !local && !!root && task.cwd !== root,
              windowLabel: task.cwd ? (roots.get(task.cwd) ?? null) : null,
              unread: unread.has(task.id) || !!task.unread,
            } satisfies SwitcherTask;
          }),
        );
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
    // `tasks`/`unread` are read at collect time; every store change rebuilds the snapshot.
  }, [tasks, unread, tabs, root]);

  const rows = useMemo(() => switcherRows(all, query), [all, query]);
  const selected = rows[active];
  const close = () => closeTaskSwitcher();

  const jump = (row: SwitcherTask | undefined) => {
    if (!row) return;
    close();
    if (row.local) {
      void executeAction("agents.openTask", row.task.id);
      return;
    }
    // Another window's task: focus that window, or offer opening the worktree as one.
    const target = row.windowLabel;
    if (target && isTauri() && !isWebMode()) {
      void focusProjectWindow(target).catch(console.warn);
      return;
    }
    if (row.task.isolation === "worktree" && !isWebMode()) {
      void executeAction("agents.openTaskInWorktreeWindow", row.task.id);
    }
    // Web mode: a task of another session has no window to raise; the row shows the hint.
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => moveSelection(a, rows.length, e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      jump(selected ?? (rows.length === 1 ? rows[0] : undefined));
    }
  };

  const remoteUnopenable = rows.some((r) => !r.local && !r.windowLabel && isWebMode());

  return (
    <Popup
      open
      anchor={switcherAnchor}
      placement="bottom"
      onClose={close}
      role="dialog"
      aria-label={tx("Task Switcher")}
      className={styles.popup}
      trapFocus
      restoreFocus
    >
      <div className={styles.body}>
        <SearchField
          data-autofocus
          variant="bare"
          className={styles.query}
          leadingIcon="toolwindow-agents"
          value={query}
          onChange={(value) => {
            setQuery(value);
            setActive(-1);
          }}
          onKeyDown={onKeyDown}
          placeholder={tx("Type to filter tasks")}
          aria-label={tx("Task Switcher")}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={rows.length > 0}
          aria-controls={rows.length ? listId : undefined}
          aria-activedescendant={selected ? `${listId}-${active}` : undefined}
        />
        {rows.length ? (
          <List
            id={listId}
            items={rows}
            getKey={(r) => r.task.id}
            activeIndex={active}
            onActiveChange={setActive}
            onActivate={jump}
            focusable={false}
            hoverSelects={false}
            rowHeight={rowHeight}
            className={styles.rows}
            aria-label={tx("Task Switcher")}
            renderItem={(r, state) => <SwitcherRow row={r} active={state.active} />}
          />
        ) : (
          <div className={styles.empty}>{all.length ? tx("No matching tasks") : tx("No tasks yet")}</div>
        )}
        <div className={styles.footer}>
          <span className={styles.hint}>
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            <T>Navigate</T>
          </span>
          <span className={styles.hint}>
            <Kbd>↵</Kbd>
            <T>Open in This Window</T>
          </span>
          {remoteUnopenable && <span className={styles.hint}>{tx("Open this task in its project window")}</span>}
        </div>
      </div>
    </Popup>
  );
}

function SwitcherRow({ row, active }: { row: SwitcherTask; active: boolean }) {
  const tx = useTx();
  const { task } = row;
  return (
    <div className={clsx(styles.row, active && styles.activeRow)}>
      <TaskStatusMark task={task.id} />
      <Icon name={providerIcon(task.provider)} size={16} className={styles.icon} />
      <span className={styles.title} title={taskDisplayTitle(task)}>
        {taskDisplayTitle(task)}
      </span>
      {task.branch && (
        <span className={styles.branch} title={task.branch}>
          <Icon name="branch" size={12} className={styles.branchIcon} />
          {branchLabel(task.branch)}
        </span>
      )}
      {row.unread && (
        <Badge dot tone="accent" className={styles.dot}>
          {tx("Unread")}
        </Badge>
      )}
      {row.remote && <span className={styles.window}>{tx("Another project")}</span>}
      {!row.remote && row.windowLabel && <span className={styles.window}>{tx("Open in another window")}</span>}
      {!row.local && !row.windowLabel && task.isolation === "worktree" && (
        <span className={styles.window}>{tx("Open Worktree in New Window")}</span>
      )}
      {row.remote && isWebMode() && <span className={styles.window}>{tx("Open this task in its project window")}</span>}
    </div>
  );
}

/** Raises the window-group tab or project window whose label `label` names. */
async function focusProjectWindow(label: string): Promise<void> {
  const tab = useWindowGroup.getState().tabs.find((t) => t.label === label && t.root);
  // A grouped window is brought forward by selecting its tab; the label is not
  // necessarily an OS window label, so `Window.getByLabel` only runs without one.
  if (tab) {
    await call(commands.windowGroupSelect(tab.label));
    return;
  }
  const { Window } = await import("@tauri-apps/api/window");
  const window = await Window.getByLabel(label);
  if (!window) return;
  await window.unminimize();
  await window.show();
  await window.setFocus();
}
