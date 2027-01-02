import { create } from "zustand";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { useProject } from "@/platform/project";
import { BarButton, IconButton, Popup, ProgressBar, showContextMenu, T, tooltipAttrs } from "@/ui";
import {
  ProgressSlot,
  TASK_LIST_SKIN_LIMIT,
  useContributions,
  useStatusInfo,
  type StatusItemContribution,
} from "./contributions";
import { ErrorBoundary } from "./ErrorBoundary";
import {
  isStatusItemVisible,
  statusBarMenu,
  useStatusWidgetOverrides,
  useUnavailableStatusWidgets,
} from "./statusBarWidgets";
import { cancelTask, canCancel, currentTask, taskProgressSnapshot, useTasks, type BackgroundTask } from "./tasks";
import styles from "./StatusBar.module.css";
import { tx, txPart } from "@/platform/i18n";

/**
 * Orders status items: on both sides a higher priority sits closer to the
 * window edge, so left items sort descending and right items ascending.
 */
export function orderStatusItems(items: Iterable<StatusItemContribution>) {
  const all = [...items];
  const left = all
    .filter((i) => i.align === "left")
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  const right = all
    .filter((i) => i.align === "right")
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  return { left, right };
}

export interface MeasuredStatusItem {
  id: string;
  priority: number;
  width: number;
}

/**
 * Right items that don't fit in `available` px: the lowest priorities move into the overflow
 * button (`moreWidth` wide) first. Each item also takes one `gap`; empty items take nothing.
 */
export function overflowingStatusItems(
  items: readonly MeasuredStatusItem[],
  available: number,
  gap: number,
  moreWidth: number,
): Set<string> {
  const shown = items.filter((i) => i.width > 0);
  let total = shown.reduce((sum, i) => sum + i.width + gap, 0);
  const out = new Set<string>();
  if (total <= available) return out;
  const budget = available - moreWidth - gap;
  for (const i of [...shown].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))) {
    if (total <= budget) break;
    out.add(i.id);
    total -= i.width + gap;
  }
  return out;
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x));
const StatusItemInPopup = createContext(false);

/** `lightEdit`: a LightEdit window's bar, with the items that apply there only. */
export function StatusBar({ lightEdit = false }: { lightEdit?: boolean }) {
  const map = useContributions((s) => s.statusItems);
  const overrides = useStatusWidgetOverrides();
  const { left, right } = useMemo(
    () => orderStatusItems([...map.values()].filter((i) => !lightEdit || i.lightEdit)),
    [map, lightEdit],
  );
  const unavailable = useUnavailableStatusWidgets();
  const shownLeft = useMemo(
    () => left.filter((i) => !unavailable.has(i.id) && isStatusItemVisible(i, overrides)),
    [left, unavailable, overrides],
  );
  const shownRight = useMemo(
    () => right.filter((i) => !unavailable.has(i.id) && isStatusItemVisible(i, overrides)),
    [right, unavailable, overrides],
  );
  const [overflow, setOverflow] = useState<ReadonlySet<string>>(() => new Set());
  const [moreOpen, setMoreOpen] = useState(false);
  const barRef = useRef<HTMLElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  // Each right item renders into its own element for good; it moves between the bar and the
  // overflow popup, so a widget never remounts (its state and open popups survive).
  const [dom] = useState(() => ({
    hosts: new Map<string, HTMLDivElement>(),
    barSlots: new Map<string, HTMLElement>(),
    popupSlots: new Map<string, HTMLElement>(),
  }));
  const { hosts, barSlots, popupSlots } = dom;
  const host = useCallback(
    (id: string) => {
      let el = hosts.get(id);
      if (!el) {
        el = document.createElement("div");
        el.className = styles.item!;
        el.dataset.statusItem = id;
        hosts.set(id, el);
      }
      return el;
    },
    [hosts],
  );
  const slot = (slots: Map<string, HTMLElement>, id: string) => (el: HTMLElement | null) => {
    if (el) slots.set(id, el);
  };
  const anyHidden = shownRight.some((i) => overflow.has(i.id));
  // Everything fits again: the popup doesn't reopen by itself the next time something overflows.
  if (moreOpen && !anyHidden) setMoreOpen(false);
  const showMore = moreOpen && anyHidden;

  const measure = useRef(() => {});
  const observer = useRef<ResizeObserver | null>(null);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure.current());
    observer.current = ro;
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const leftHosts = [...(barRef.current?.querySelectorAll<HTMLElement>(":scope > [data-status-item]") ?? [])];
    measure.current = () => {
      const bar = barRef.current;
      if (!bar) return;
      const css = getComputedStyle(bar);
      const gap = parseFloat(css.columnGap) || 0;
      const spacer = spacerRef.current;
      const leftWidth = leftHosts.reduce(
        (width, el) =>
          el.getClientRects().length ? width + (parseFloat(getComputedStyle(el).minWidth) || 0) + gap : width,
        0,
      );
      const available =
        bar.clientWidth -
        (parseFloat(css.paddingLeft) || 0) -
        (parseFloat(css.paddingRight) || 0) -
        (spacer ? parseFloat(getComputedStyle(spacer).minWidth) || 0 : 0) -
        leftWidth;
      const items = shownRight.map((i) => ({
        id: i.id,
        priority: i.priority,
        width: Math.ceil(hosts.get(i.id)?.getBoundingClientRect().width ?? 0),
      }));
      const more = moreRef.current?.getBoundingClientRect().width || 24;
      const next = overflowingStatusItems(items, available, gap, more);
      setOverflow((prev) => (sameSet(prev, next) ? prev : next));
    };
    const ro = observer.current;
    for (const i of shownRight) {
      const el = host(i.id);
      const target = (showMore && overflow.has(i.id) && popupSlots.get(i.id)) || barSlots.get(i.id);
      if (target?.isConnected && el.parentElement !== target) target.appendChild(el);
      ro?.observe(el);
    }
    // The spacer changes width whenever an item comes or goes; the bar, when the window resizes.
    for (const el of [spacerRef.current, barRef.current, moreRef.current]) if (el) ro?.observe(el);
    for (const el of leftHosts) ro?.observe(el);
  }, [shownLeft, shownRight, overflow, showMore, hosts, barSlots, popupSlots, host]);

  const renderLeft = (item: StatusItemContribution) => {
    const C = item.component;
    return (
      <div key={item.id} className={clsx(styles.item, styles.shrink)} data-status-item={item.id}>
        <ErrorBoundary name={`status item ${item.id}`}>
          <C />
        </ErrorBoundary>
      </div>
    );
  };
  const hidden = shownRight.filter((i) => overflow.has(i.id));
  return (
    <footer
      ref={barRef}
      className={styles.bar}
      data-status-bar=""
      aria-label={tx("Status bar")}
      onContextMenu={(e) => {
        if (e.defaultPrevented) return;
        e.preventDefault();
        showContextMenu(e, statusBarMenu([...left, ...right], overrides));
      }}
    >
      {shownLeft.map(renderLeft)}
      <div ref={spacerRef} className={styles.spacer} />
      {shownRight.map((i) => (
        // A hidden item waits out of the flow at the bar's end, so a popup it opens anchors there.
        <div key={i.id} ref={slot(barSlots, i.id)} className={overflow.has(i.id) ? styles.overflowed : styles.slot} />
      ))}
      {hidden.length > 0 && (
        <IconButton
          ref={moreRef}
          icon="more-horizontal"
          size="small"
          title="Show more"
          aria-haspopup="dialog"
          aria-expanded={showMore}
          className={styles.more}
          onClick={() => setMoreOpen(!showMore)}
        />
      )}
      <Popup
        open={showMore}
        anchor={moreRef}
        placement="top-end"
        offset={6}
        trapFocus
        onClose={() => setMoreOpen(false)}
        aria-label={tx("Show more")}
      >
        <div className={styles.moreList}>
          {hidden.map((i) => (
            <div key={i.id} className={styles.moreRow}>
              <span className={styles.moreLabel}>
                {i.title && (i.id.startsWith("plugin.") ? i.title : <T>{i.title}</T>)}
              </span>
              <div ref={slot(popupSlots, i.id)} className={styles.slot} />
            </div>
          ))}
        </div>
      </Popup>
      {shownRight.map((i) => {
        const C = i.component;
        const inPopup = showMore && overflow.has(i.id);
        return createPortal(
          <StatusItemInPopup.Provider value={inPopup}>
            <ErrorBoundary name={`status item ${i.id}`}>
              <C />
            </ErrorBoundary>
          </StatusItemInPopup.Provider>,
          host(i.id),
          i.id,
        );
      })}
    </footer>
  );
}

/** Built-in: the transient status message (`showStatusInfo`). */
export function StatusInfo() {
  const text = useStatusInfo((s) => s.text);
  if (!text) return null;
  return (
    <span className={styles.info} role="status" title={text}>
      {text}
    </span>
  );
}

function TaskControl({ task: t }: { task: BackgroundTask }) {
  if (t.done) return null;
  const scan = t.scan;
  if (scan)
    return (
      <IconButton
        icon={scan.paused ? "resume" : "pause"}
        size="small"
        title={scan.paused ? "Resume Indexing" : "Pause Indexing"}
        action={scan.paused ? "workbench.resumeIndexing" : "workbench.pauseIndexing"}
      />
    );
  if (canCancel(t))
    return (
      <IconButton icon="stop" size="small" title={tx`Cancel ${txPart(t.title)}`} onClick={() => cancelTask(t.id)} />
    );
  const reason = t.cancelling ? tx("Cancelling…") : t.uncancellable;
  if (!reason) return null;
  // A disabled button gets no pointer events; the wrapper shows why.
  return (
    <span className={styles.taskCancelOff} {...tooltipAttrs(reason)}>
      <IconButton icon="stop" size="small" title={reason} disabled />
    </span>
  );
}

const TASK_POPUP_SIZE = "openidea.backgroundTasks.popupSize";
const TASK_POPUP_MIN_WIDTH = 300;
const TASK_POPUP_MIN_HEIGHT = 120;
type TaskPopupSize = { w: number; h: number };

function loadTaskPopupSize(): TaskPopupSize | null {
  try {
    const saved = JSON.parse(localStorage.getItem(TASK_POPUP_SIZE) ?? "null") as Partial<TaskPopupSize> | null;
    if (
      typeof saved?.w === "number" &&
      typeof saved.h === "number" &&
      Number.isFinite(saved.w) &&
      Number.isFinite(saved.h)
    ) {
      return { w: Math.max(TASK_POPUP_MIN_WIDTH, saved.w), h: Math.max(TASK_POPUP_MIN_HEIGHT, saved.h) };
    }
  } catch {
    // Without storage the popup uses its default size.
  }
  return null;
}

const useTaskPopup = create<{ open: boolean; size: TaskPopupSize | null }>(() => ({
  open: false,
  size: loadTaskPopupSize(),
}));

function saveTaskPopupSize(size: TaskPopupSize) {
  useTaskPopup.setState({ size });
  try {
    localStorage.setItem(TASK_POPUP_SIZE, JSON.stringify(size));
  } catch {
    // The current session still remembers the size.
  }
}

function closeBackgroundTasks() {
  useTaskPopup.setState({ open: false });
}

export function showBackgroundTasks() {
  useTaskPopup.setState({ open: true });
}

const taskProgressSource = {
  get() {
    const task = currentTask(useTasks.getState().tasks);
    return task ? taskProgressSnapshot(task) : null;
  },
  subscribe: (listener: () => void) =>
    useTasks.subscribe((s, prev) => {
      if (s.tasks !== prev.tasks) listener();
    }),
};

/** Built-in: background task progress; click lists all running tasks. */
export function TaskStatus() {
  const tasks = useTasks((s) => s.tasks);
  const open = useTaskPopup((s) => s.open);
  const openingProject = useProject((s) => s.openingPath !== null);
  const inOverflowPopup = useContext(StatusItemInPopup);
  const current = currentTask(tasks);
  if (!current) return null;
  const more = tasks.filter((t) => !t.done).length - 1;
  const task = taskProgressSnapshot(current);
  const bar = <ProgressBar value={task.fraction} className={styles.taskBar} aria-label={task.title} />;
  return (
    <>
      <BarButton
        data-background-tasks
        aria-expanded={open}
        aria-label={tx`Background tasks: ${txPart(current.title)}`}
        tooltip={current.message ?? current.title}
        onClick={() => useTaskPopup.setState({ open: !open })}
        className={styles.task}
      >
        <span className={styles.taskTitle}>
          <T>{current.scan?.paused ? "Indexing Paused" : current.title}</T>
        </span>
        {openingProject ? (
          bar
        ) : (
          // Moving an iframe between slots reloads its document.
          <ProgressSlot
            key={inOverflowPopup ? "popup" : "bar"}
            snapshot={task}
            source={taskProgressSource}
            fallback={bar}
          />
        )}
        {more > 0 && <span className={styles.taskMore}>+{more}</span>}
      </BarButton>
    </>
  );
}

function TaskRowProgressSlot({ task, fallback }: { task: BackgroundTask; fallback: ReactNode }) {
  const id = task.id;
  const source = useMemo(
    () => ({
      get() {
        const current = useTasks.getState().tasks.find((x) => x.id === id);
        return current ? taskProgressSnapshot(current) : null;
      },
      subscribe: (listener: () => void) =>
        useTasks.subscribe((s, prev) => {
          if (s.tasks !== prev.tasks) listener();
        }),
    }),
    [id],
  );
  return <ProgressSlot surface="task-list" snapshot={taskProgressSnapshot(task)} source={source} fallback={fallback} />;
}

export function BackgroundTasksHost() {
  const open = useTaskPopup((s) => s.open);
  const size = useTaskPopup((s) => s.size);
  const tasks = useTasks((s) => s.tasks);
  const openingProject = useProject((s) => s.openingPath !== null);
  // The last task ending (or cancelled from here) closes the popup: its status bar anchor goes away.
  const hadTasks = useRef(tasks.length > 0);
  useLayoutEffect(() => {
    if (hadTasks.current && !tasks.length) closeBackgroundTasks();
    hadTasks.current = tasks.length > 0;
  }, [tasks.length]);
  const anchor = (tasks.length ? document.querySelector("[data-background-tasks]") : null) ?? {
    x: window.innerWidth - 16,
    y: window.innerHeight - 16,
  };
  return (
    <Popup
      open={open}
      anchor={anchor}
      placement="top-end"
      offset={6}
      onClose={closeBackgroundTasks}
      aria-label={tx("Background tasks")}
      className={styles.taskPopup}
      resizable="both"
      minWidth={TASK_POPUP_MIN_WIDTH}
      minHeight={TASK_POPUP_MIN_HEIGHT}
      initialSize={size}
      onResized={saveTaskPopupSize}
    >
      <div className={styles.taskListHeader}>
        <h2 id="background-task-list">
          <T>Background Tasks</T>
        </h2>
        <IconButton icon="close" size="small" title="Close" onClick={closeBackgroundTasks} />
      </div>
      {tasks.length ? (
        <ul
          className={styles.taskList}
          role="list"
          aria-labelledby="background-task-list"
          tabIndex={-1}
          data-autofocus=""
        >
          {tasks.map((t, index) => {
            const progress = t.done ? 1 : t.fraction;
            const bar = <ProgressBar value={progress ?? (t.scan?.paused ? 0 : null)} aria-label={t.title} />;
            return (
              <li key={t.id} className={styles.taskRow}>
                <div className={styles.taskRowTitle}>
                  <T>{t.scan?.paused ? "Indexing Paused" : t.title}</T>
                </div>
                {t.message && <div className={styles.taskMessage}>{t.message}</div>}
                <div className={styles.taskRowProgress}>
                  {openingProject || index >= TASK_LIST_SKIN_LIMIT ? (
                    bar
                  ) : (
                    <TaskRowProgressSlot task={t} fallback={bar} />
                  )}
                  {progress != null && <span className={styles.taskPct}>{Math.round(progress * 100)}%</span>}
                  <div className={styles.taskRowAction}>
                    <TaskControl task={t} />
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className={styles.taskEmpty}>
          <T>No background tasks</T>
        </div>
      )}
    </Popup>
  );
}
