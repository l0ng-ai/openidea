/**
 * The cross-project agent task mirror: a module-local store fed by `agentSubscribeAll`
 * (with an `agentAllTasks` snapshot sweep as fallback), shared by the "All projects"
 * section and the status bar item. Subscriptions are owned by whoever needs the data;
 * the mirror itself lives for the window.
 */
import { useEffect, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import type { AgentEvent, AgentTask } from "@/bindings";
import { windowLabel } from "@/platform/auxWindow";
import { call, commands, isTauri } from "@/platform/ipc";
import { allAgentTasks } from "./taskSwitcher/switcherStore";

/** How often the cross-project snapshot refreshes while a consumer is mounted. */
export const REFRESH_MS = 5000;

/** Project roots whose `unsubscribed` arrived: their tasks stopped being live. */
const deadRoots = new Set<string>();

/** The cross-project task mirror the live channel fills. */
const crossTasks = new Map<string, AgentTask>();
const listeners = new Set<() => void>();

function notifyCrossTasks() {
  for (const l of listeners) l();
}

/** A plan entry per task, from the live channel (its latest `plan` timeline entry). */
export type PlanProgress = { done: number; total: number };
const planProgress = new Map<string, PlanProgress>();
const planProgressOf = (items: ReadonlyArray<{ status: string }>): PlanProgress => ({
  done: items.filter((i) => i.status === "completed").length,
  total: items.length,
});

/** Test/reset hook: empties the cross-project mirror and plan progress. */
export function clearCrossTasksMirror() {
  crossTasks.clear();
  planProgress.clear();
  deadRoots.clear();
  subscribed = false;
}

/** Subscribes once per window to every project's agent events; defensive while the command lands. */
let subscribed = false;
/** Live `useCrossTasksSubscription` consumers; the channel lives while at least one is enabled. */
let consumers = 0;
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

/** Detaches the window's cross-project channel; defensive while the command lands. */
function unsubscribeAll() {
  const unsubscribe = (commands as { agentUnsubscribeAll?: (subscriber: string) => Promise<unknown> })
    .agentUnsubscribeAll;
  if (typeof unsubscribe !== "function" || !isTauri()) return;
  void call(unsubscribe(windowLabel()) as never).catch(() => {});
}

/**
 * Keeps the cross-project mirror live while `enabled`: the channel subscription while any
 * consumer is live, a snapshot on enable/focus and every `REFRESH_MS`. When the last
 * consumer goes away the channel is detached, so nothing polls or receives in the background.
 */
export function useCrossTasksSubscription(enabled = true) {
  const version = useMirrorVersion();
  useEffect(() => {
    if (!enabled) return;
    consumers++;
    if (!subscribed) {
      subscribed = true;
      void subscribeAll()
        .then((ok) => {
          if (!ok) {
            subscribed = false;
            return;
          }
          // The subscribe resolved after the last consumer left (cleanup already detached
          // the previous handle only when it had one): guard with `subscribed` so a
          // takeover by a new consumer or a completed cleanup is not detached twice.
          if (consumers === 0 && subscribed) {
            subscribed = false;
            unsubscribeAll();
          }
        })
        .catch(() => {
          subscribed = false;
        });
    }
    return () => {
      consumers--;
      if (consumers === 0 && subscribed) {
        subscribed = false;
        unsubscribeAll();
      }
    };
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      void allAgentTasks()
        .then((all) => {
          crossTasks.clear();
          for (const t of all) crossTasks.set(t.id, t);
          notifyCrossTasks();
        })
        .catch(() => {});
    };
    refresh();
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [enabled]);
  return version;
}

/** Re-renders the caller when the mirror changes; returns the mirror's tasks. */
export function useMirrorVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const notify = () => setVersion((v) => v + 1);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
    };
  }, []);
  return version;
}

/** The mirror's current tasks, plus the snapshot's, deduped by id. */
export function mirrorTasks(): AgentTask[] {
  return [...crossTasks.values()];
}

/** Plan progress by task id, when the live channel has carried a plan entry. */
export function planProgressById(id: string): PlanProgress | undefined {
  return planProgress.get(id);
}
