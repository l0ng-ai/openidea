/** Background task progress (from `task` / `indexState` backend events). */
import type { IndexScan } from "@/bindings";
import { create } from "zustand";
import { commands, IpcError, isTauri, onIdeEvent } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { progressFraction, type ProgressSnapshot } from "./contributions/tasks";

export interface BackgroundTask {
  id: number | string;
  title: string;
  message: string | null;
  /** 0..1, or null when indeterminate. */
  fraction: number | null;
  done: boolean;
  startedAt: number;
  scan?: IndexScan;
  /** Stops the task (shown as a cancel button in the Background Tasks popup). Call it through `cancelTask`. */
  cancel?: () => void;
  /** Why the task can't be stopped (a disabled cancel button with this tooltip), when it has no `cancel`. */
  uncancellable?: string;
  /** Cancel was requested: shown as "Cancelling…" until the task ends, then removed at once. */
  cancelling?: boolean;
  /** Waiting for the tasks ahead of it in its queue (`queueTask`); cancelling drops it. */
  queued?: boolean;
}

interface TaskState {
  tasks: BackgroundTask[];
  indexing: { files: number; symbols: number } | null;
}

export const useTasks = create<TaskState>(() => ({ tasks: [], indexing: null }));

const DONE_LINGER_MS = 600;
/** Backend tasks that finish sooner (a language server's per-keystroke work) never reach the status bar. */
const SHOW_DELAY_MS = 500;
export const INDEX_TASK_ID = "indexing";

/** Active backend indexing progress task (`title === "Indexing"`), merged into {@link INDEX_TASK_ID}. */
let indexBackendTask: { id: number; message: string | null; fraction: number | null } | null = null;

function isBackendIndexTask(t: { id: number; title: string; cancellable: boolean; done?: boolean }): boolean {
  if (indexBackendTask?.id === t.id) return true;
  const state = useTasks.getState();
  // Language servers also report "Indexing", and may change cancellability mid-task.
  if (latest.has(t.id) || state.tasks.some((task) => task.id === t.id)) return false;
  return !t.done && !t.cancellable && t.title === "Indexing" && state.indexing !== null && !indexBackendTask;
}

function indexCountsMessage(files: number, symbols: number): string {
  return tx`${files.toLocaleString()} files · ${symbols.toLocaleString()} symbols`;
}

function indexUncancellable(): string {
  return tx("Code insight needs the index; it can't be stopped");
}

export type TaskUpdate = Omit<BackgroundTask, "startedAt" | "cancelling" | "queued">;

export function upsertTask(t: TaskUpdate) {
  let cancelled = false;
  useTasks.setState((s) => {
    const i = s.tasks.findIndex((x) => x.id === t.id);
    const tasks = [...s.tasks];
    if (i >= 0) {
      cancelled = !!tasks[i]!.cancelling;
      // Progress that arrives after Cancel keeps saying "Cancelling…".
      tasks[i] = { ...tasks[i]!, ...t, queued: false, message: cancelled ? tasks[i]!.message : t.message };
    } else if (!t.done) tasks.push({ ...t, startedAt: Date.now() });
    else return s;
    return { tasks };
  });
  // A cancelled task leaves without the finished (full) progress bar.
  if (t.done) {
    if (cancelled) removeTask(t.id);
    else {
      const finished = useTasks.getState().tasks.find((x) => x.id === t.id && x.done);
      if (finished) {
        setTimeout(() => {
          if (useTasks.getState().tasks.includes(finished)) removeTask(t.id);
        }, DONE_LINGER_MS);
      }
    }
  }
}

export function removeTask(id: BackgroundTask["id"]) {
  useTasks.setState((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) }));
}

/** Whether `t` offers a working Cancel now. */
export function canCancel(t: BackgroundTask): boolean {
  return !!t.cancel && !t.done && !t.cancelling;
}

/** The task the status bar shows: a working one wins over the queued ones waiting behind it. */
export function currentTask(tasks: readonly BackgroundTask[]): BackgroundTask | undefined {
  const running = tasks.filter((t) => !t.done);
  return running.findLast((t) => !t.queued) ?? running[running.length - 1] ?? tasks[tasks.length - 1];
}

export function taskProgressSnapshot(task: BackgroundTask): ProgressSnapshot {
  const { title, message, fraction, done, scan } = task;
  return { title, message, fraction: progressFraction(fraction ?? (scan?.paused ? 0 : null), done), done };
}

/** Cancels task `id`: it shows "Cancelling…" until its producer ends it. */
export function cancelTask(id: BackgroundTask["id"]) {
  const t = useTasks.getState().tasks.find((x) => x.id === id);
  if (!t || !canCancel(t)) return;
  useTasks.setState((s) => ({
    tasks: s.tasks.map((x) => (x.id === id ? { ...x, cancelling: true, message: tx("Cancelling…") } : x)),
  }));
  t.cancel!();
}

/** A task of another window (the standalone Settings window), as it crosses the window boundary. */
export interface MirroredTask {
  id: string;
  title: string;
  message: string | null;
  fraction: number | null;
  done: boolean;
  /** Whether the other window offers Cancel; Cancel here asks it to cancel. */
  cancellable: boolean;
  uncancellable?: string;
  cancelling?: boolean;
  queued?: boolean;
}

/** What {@link mirrorTasks} needs of `t`, to show it in another window. */
export function describeMirroredTask(t: BackgroundTask): MirroredTask {
  return {
    id: String(t.id),
    title: t.title,
    message: t.message,
    fraction: t.fraction,
    done: t.done,
    cancellable: canCancel(t),
    uncancellable: t.uncancellable,
    cancelling: t.cancelling,
    queued: t.queued,
  };
}

/**
 * Shows another window's tasks here (ids `prefix` + its id), replacing what it showed before:
 * the list is that window's whole list, so a task missing from it has ended. Cancel calls `cancel`
 * with the other window's id.
 */
export function mirrorTasks(prefix: string, mirrored: readonly MirroredTask[], cancel: (id: string) => void) {
  useTasks.setState((s) => {
    const mine = (t: BackgroundTask) => typeof t.id === "string" && t.id.startsWith(prefix);
    if (!mirrored.length && !s.tasks.some(mine)) return s;
    const before = new Map(s.tasks.filter(mine).map((t) => [t.id, t]));
    const shown = mirrored.map((m): BackgroundTask => {
      const id = prefix + m.id;
      return {
        id,
        title: m.title,
        message: m.message,
        fraction: m.fraction,
        done: m.done,
        startedAt: before.get(id)?.startedAt ?? Date.now(),
        cancel: m.cancellable ? () => cancel(m.id) : undefined,
        uncancellable: m.uncancellable,
        cancelling: m.cancelling,
        queued: m.queued,
      };
    });
    return { tasks: [...s.tasks.filter((t) => !mine(t)), ...shown] };
  });
}

export function setIndexing(indexing: boolean, files: number, symbols: number, scan?: IndexScan) {
  if (!indexing) indexBackendTask = null;
  else if (scan && scan.id !== indexBackendTask?.id) {
    indexBackendTask = { id: scan.id, message: null, fraction: null };
  }
  useTasks.setState({ indexing: indexing ? { files, symbols } : null });
  if (!indexing && useTasks.getState().tasks.some((t) => t.id === INDEX_TASK_ID && t.done)) return;
  upsertTask({
    id: INDEX_TASK_ID,
    title: "Indexing",
    message: indexing ? (indexBackendTask?.message ?? indexCountsMessage(files, symbols)) : null,
    fraction: indexing ? (indexBackendTask?.fraction ?? null) : null,
    done: !indexing,
    scan,
    uncancellable: indexUncancellable(),
  });
}

function applyBackendIndexTask(e: { id: number; message: string | null; fraction: number | null; done: boolean }) {
  if (e.done) {
    if (indexBackendTask && indexBackendTask.id !== e.id) return;
    indexBackendTask = null;
    upsertTask({
      id: INDEX_TASK_ID,
      title: "Indexing",
      message: null,
      fraction: e.fraction,
      done: true,
      scan: undefined,
      uncancellable: indexUncancellable(),
    });
    return;
  }
  indexBackendTask = { id: e.id, message: e.message, fraction: e.fraction };
  const counts = useTasks.getState().indexing;
  upsertTask({
    id: INDEX_TASK_ID,
    title: "Indexing",
    message: e.message ?? (counts ? indexCountsMessage(counts.files, counts.symbols) : null),
    fraction: e.fraction,
    done: false,
    uncancellable: indexUncancellable(),
  });
}

// ---------------------------------------------------------------------------
// Queues: tasks that run one at a time, the rest waiting (listed, cancellable).

/** The error a task cancelled while queued rejects with (`isCancelled` is true for it). */
export function queuedCancelled(): IpcError {
  return new IpcError({ kind: "cancelled", message: "Cancelled" });
}

interface Waiter {
  id: BackgroundTask["id"];
  start: () => void;
}

interface Queue {
  limit: number;
  running: number;
  waiting: Waiter[];
}

const queues = new Map<string, Queue>();

function startNext(q: Queue) {
  while (q.running < q.limit && q.waiting.length) {
    const w = q.waiting.shift()!;
    // The queue's Cancel is spent; the work sets its own (or says why it has none).
    useTasks.setState((s) => ({
      tasks: s.tasks.map((t) => (t.id === w.id ? { ...t, queued: false, cancel: undefined } : t)),
    }));
    w.start();
  }
}

/**
 * Runs `work` once the tasks queued before it in `queue` are done (`limit` run at a time).
 * Until then task `task.id` is listed as queued, and its Cancel drops it: `work` never
 * starts and the promise rejects with a cancellation (`isCancelled`). Once started,
 * `work` reports its own progress with `upsertTask` under `task.id` and ends the task.
 */
export function queueTask<T>(
  queue: string,
  task: { id: BackgroundTask["id"]; title: string },
  work: () => Promise<T>,
  limit = 1,
): Promise<T> {
  let q = queues.get(queue);
  if (!q) queues.set(queue, (q = { limit, running: 0, waiting: [] }));
  const slot = q;
  const run = async () => {
    slot.running++;
    try {
      return await work();
    } finally {
      slot.running--;
      startNext(slot);
    }
  };
  if (slot.running < slot.limit && !slot.waiting.length) return run();
  return new Promise<T>((resolve, reject) => {
    const waiter: Waiter = { id: task.id, start: () => void run().then(resolve, reject) };
    slot.waiting.push(waiter);
    const cancel = () => {
      const i = slot.waiting.indexOf(waiter);
      if (i < 0) return;
      slot.waiting.splice(i, 1);
      removeTask(task.id);
      reject(queuedCancelled());
    };
    const queued: BackgroundTask = {
      id: task.id,
      title: task.title,
      message: tx("Waiting for other tasks"),
      fraction: null,
      done: false,
      startedAt: Date.now(),
      queued: true,
      cancel,
    };
    useTasks.setState((s) => ({ tasks: [...s.tasks.filter((t) => t.id !== task.id), queued] }));
  });
}

// ---------------------------------------------------------------------------
// Tasks that often finish at once

const pending = new Map<BackgroundTask["id"], ReturnType<typeof setTimeout>>();
const latest = new Map<BackgroundTask["id"], TaskUpdate>();

/** A language server reports up to a hundred steps a second while indexing; each redraws the status bar. */
const PROGRESS_INTERVAL_MS = 150;

/** Applies the last of the updates that arrive within `delay`. */
function applyLatest(t: TaskUpdate, delay: number) {
  latest.set(t.id, t);
  if (pending.has(t.id)) return;
  pending.set(
    t.id,
    setTimeout(() => {
      pending.delete(t.id);
      const last = latest.get(t.id);
      latest.delete(t.id);
      if (last) upsertTask(last);
    }, delay),
  );
}

/**
 * `upsertTask`, except that a task ending within `SHOW_DELAY_MS` of its start is never shown, and
 * that the progress of a shown one is drawn at most every `PROGRESS_INTERVAL_MS`. Its end shows at once.
 */
export function upsertTaskSoon(t: TaskUpdate) {
  const shown = useTasks.getState().tasks.some((x) => x.id === t.id);
  if (!t.done) return applyLatest(t, shown ? PROGRESS_INTERVAL_MS : SHOW_DELAY_MS);
  clearTimeout(pending.get(t.id));
  pending.delete(t.id);
  latest.delete(t.id);
  if (shown) upsertTask(t);
}

export function installTaskEvents(): () => void {
  let disposed = false;
  const notCancellable = tx("This task can't be cancelled");
  const a = onIdeEvent("task", (e) => {
    if (isBackendIndexTask(e)) {
      applyBackendIndexTask(e);
      return;
    }
    upsertTaskSoon({
      id: e.id,
      title: e.title,
      message: e.message,
      fraction: e.fraction,
      done: e.done,
      cancel: e.cancellable ? () => void commands.cancelTask(e.id).catch(() => {}) : undefined,
      uncancellable: e.cancellable ? undefined : notCancellable,
    });
  });
  const b = onIdeEvent("indexState", (e) => setIndexing(e.indexing, e.files, e.symbols, e.scan ?? undefined));
  if (isTauri()) {
    void commands
      .activeTasks()
      .then((active) => {
        if (disposed) return;
        for (const t of active) {
          if (isBackendIndexTask(t)) {
            applyBackendIndexTask({ ...t, done: false });
            continue;
          }
          upsertTask({
            id: t.id,
            title: t.title,
            message: t.message,
            fraction: t.fraction,
            done: false,
            cancel: t.cancellable ? () => void commands.cancelTask(t.id).catch(() => {}) : undefined,
            uncancellable: t.cancellable ? undefined : notCancellable,
          });
        }
      })
      .catch(() => {});
  }
  const offProject = useProject.subscribe((state, previous) => {
    // Closing a project (Welcome / LightEdit) leaves no project index behind, even if the
    // backend did not emit a trailing `indexState: false` event.
    if (!previous.project || state.project) return;
    indexBackendTask = null;
    useTasks.setState((s) => ({
      tasks: s.tasks.filter((t) => t.id !== INDEX_TASK_ID),
      indexing: null,
    }));
  });
  const offRemote = useRemote.subscribe((state, previous) => {
    const changedSession = state.session !== previous.session;
    const lostConnection = state.lost !== null && previous.lost === null;
    if (!previous.session || (!changedSession && !lostConnection)) return;

    // The previous backend can no longer send completion events for its numeric or plugin task IDs.
    indexBackendTask = null;
    for (const [id, timer] of pending) {
      if (typeof id !== "number") continue;
      clearTimeout(timer);
      pending.delete(id);
      latest.delete(id);
    }
    useTasks.setState((s) => ({
      tasks: s.tasks.filter(
        (t) =>
          typeof t.id !== "number" &&
          t.id !== INDEX_TASK_ID &&
          !(typeof t.id === "string" && t.id.startsWith("plugin:")),
      ),
      indexing: null,
    }));
  });
  return () => {
    disposed = true;
    indexBackendTask = null;
    pending.forEach(clearTimeout);
    pending.clear();
    latest.clear();
    a();
    b();
    offProject();
    offRemote();
  };
}
