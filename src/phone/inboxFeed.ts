import { Channel } from "@tauri-apps/api/core";
import type { AgentEntry, AgentEvent, AgentInboxEvent, AgentInboxRequest, AgentInboxTask, AgentTask } from "@/bindings";
import type { InboxItem } from "./inbox";
import { phoneError } from "./route";
import type { TaskTarget, Workspace } from "@/platform/phoneWorkspace";

export type InboxInvoke = <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;
type Request = NonNullable<TaskTarget["request"]>;
type Pending = { index: number; request: Request; question: boolean };

export interface InboxTask {
  id: string;
  title: string;
  provider: string;
  remote?: string;
  status: AgentTask["status"];
  updated: number;
  unread: boolean;
  result?: "failed" | "finished";
  pending: Pending[];
}

interface Listener {
  snapshot(tasks: InboxTask[]): void;
  change(task: InboxTask): void;
  remove(id: string): void;
  synced(success: boolean, checked: ReadonlyMap<string, number>): void;
}

/** Older hosts send the full stream. Reduce it to the same metadata before buffering anything. */
function legacyRequest(entry: AgentEntry): AgentInboxRequest | null {
  if (entry.type === "question")
    return {
      request: { type: entry.type, id: entry.id },
      question: true,
      open: entry.chosen === null && !entry.id.startsWith("openidea-history/"),
    };
  if (entry.type === "permission")
    return {
      request: { type: entry.type, id: entry.id },
      question: !!entry.questions?.length || !!entry.form,
      open: entry.chosen === null,
    };
  return null;
}

function taskInfo(workspace: Workspace, task: AgentTask | AgentInboxTask): InboxTask | undefined {
  // Trusted project subscriptions can also carry host-wide chat automations.
  if (
    "automation" in task &&
    task.automation &&
    task.projectRoot !== workspace.path &&
    task.projectRoot !== workspace.displayPath
  )
    return undefined;
  const failed = task.status === "failed" || task.status === "limited" || !!task.interrupted;
  return {
    id: task.id,
    title: task.title.slice(0, 160),
    provider: task.provider,
    remote: typeof task.remote === "string" ? task.remote : task.remote?.label,
    status: task.status,
    updated: task.updatedMs ?? 0,
    unread: !!task.unread,
    result: failed ? "failed" : task.status === "ready" && task.unread ? "finished" : undefined,
    pending: [],
  };
}

// Never buffer messages, command output, task queues or images while the subscription starts.
function projectEvent(workspace: Workspace, event: AgentEvent | AgentInboxEvent) {
  switch (event.type) {
    case "task": {
      const info = taskInfo(workspace, event.task);
      if (info) return { type: event.type, info } as const;
      break;
    }
    case "entry": {
      if ("subagent" in event && event.subagent != null) break;
      const { task, index } = event;
      const decision = "decision" in event ? event.decision : legacyRequest(event.entry);
      if (!decision) return { type: "replace", task, index } as const;
      const { open, ...value } = decision;
      return { type: event.type, task, value: { ...value, index }, open } as const;
    }
    case "removed":
    case "truncated":
    case "attention":
      return event;
  }
}

type Update = NonNullable<ReturnType<typeof projectEvent>>;
type Read = { task: string; touched: Set<number>; cut: number };

/** A feed belongs to one open project, not to whatever project currently owns the workbench. */
export function subscribeInbox(
  workspace: Workspace,
  invoke: InboxInvoke,
  cached: InboxItem[],
  previousChecks: ReadonlyMap<string, number> | undefined,
  listener: Listener,
  compact: boolean,
) {
  const subscriber = `phone-inbox:${crypto.randomUUID()}`;
  const onEvent = new Channel<AgentEvent | AgentInboxEvent>();
  const tasks = new Map<string, InboxTask>();
  const reads = new Map<string, Read>();
  const jobs: Read[] = [];
  const checked = new Map<string, number>();
  const answered = new Map<string, number>();
  const attention = new Set<string>();
  const removed = new Set<string>();
  let early: Update[] | undefined = [];
  let active = true;
  let failed = false;
  let busy = 0;

  const key = (task: string, request: Request) => JSON.stringify([task, request.type, request.id]);
  // A restarted agent can reuse a permission ID further down the conversation.
  const closed = (identity: string, index: number) => (answered.get(identity) ?? -1) >= index;
  function remove(id: string) {
    removed.add(id);
    tasks.delete(id);
    reads.delete(id);
    if (!early) listener.remove(id);
  }

  function read(task: string) {
    if (reads.has(task)) return;
    const job = { task, touched: new Set<number>(), cut: Infinity };
    reads.set(task, job);
    jobs.push(job);
    if (!early) drain();
  }

  async function requests(task: string): Promise<[number, AgentInboxRequest][]> {
    if (compact) return invoke("agent_inbox_requests", { task });
    const entries = await invoke<AgentEntry[]>("agent_entries", { task, subagent: null });
    return entries.flatMap((entry, index) => {
      const decision = legacyRequest(entry);
      return decision ? [[index, decision]] : [];
    });
  }

  async function catchUp(job: Read) {
    const id = job.task;
    try {
      const decisions = await requests(id);
      const task = tasks.get(id);
      if (!active || !task || reads.get(id) !== job) return;
      // Live replacements, answers and rollbacks win over a slow history response.
      const pending = task.pending.filter((p) => job.touched.has(p.index));
      const seen = new Set(pending.map((p) => key(id, p.request)));
      for (const [index, { request, question, open }] of decisions.reverse()) {
        if (index >= job.cut || job.touched.has(index)) continue;
        if (request.type === "permission" && task.status !== "needsInput") continue;
        const identity = key(id, request);
        if (seen.has(identity)) continue;
        seen.add(identity);
        if (open && !closed(identity, index)) pending.push({ index, request, question });
      }
      task.pending = pending;
      listener.change(task);
    } catch (error) {
      if (!active || reads.get(id) !== job) return;
      if ((error as { kind?: string } | null)?.kind === "notFound") remove(id);
      else failed = true;
    } finally {
      if (reads.get(id) === job) reads.delete(id);
      busy--;
      if (active) drain();
    }
  }

  function drain() {
    // A conversation can be large. Prioritize blocking requests and bound simultaneous reads.
    while (busy < 2 && jobs.length) {
      const job = jobs.shift()!;
      if (reads.get(job.task) !== job) continue;
      busy++;
      void catchUp(job);
    }
    if (!busy) listener.synced(!failed, checked);
  }

  function update(event: Update) {
    if (event.type === "removed") return remove(event.id);
    if (event.type === "task") {
      const task = event.info;
      const previous = tasks.get(task.id);
      if (removed.has(task.id) || (previous && task.updated && task.updated < previous.updated)) return;
      if (task.status === "archived") {
        tasks.delete(task.id);
        reads.delete(task.id);
        if (!early) listener.remove(task.id);
        return;
      }
      task.pending = previous?.pending ?? [];
      if (task.status !== "needsInput") task.pending = task.pending.filter((p) => p.request.type === "question");
      if (task.status === "ready" && !task.result && previous?.result === "finished") task.result = "finished";
      tasks.set(task.id, task);
      if (task.status === "needsInput" && previous?.status !== task.status) {
        // The previous turn's history can arrive after the next turn has asked for permission.
        const superseded = !early && reads.delete(task.id);
        if (superseded || !task.pending.some((p) => p.request.type === "permission")) read(task.id);
      }
      if (!early) listener.change(task);
      return;
    }
    const task = tasks.get(event.task);
    if (!task) return;
    const job = reads.get(task.id);
    if (event.type === "entry") {
      const { index, request } = event.value;
      const identity = key(task.id, request);
      if (closed(identity, index)) return;
      if (!event.open) answered.set(identity, index);
      job?.touched.add(index);
      if (task.pending.some((p) => p.index > index && key(task.id, p.request) === identity)) return;
      task.pending = task.pending.filter((p) => p.index !== index && key(task.id, p.request) !== identity);
      if (event.open) task.pending.push(event.value);
    } else if (event.type === "replace") {
      job?.touched.add(event.index);
      if (!task.pending.some((p) => p.index === event.index)) return;
      task.pending = task.pending.filter((p) => p.index !== event.index);
    } else if (event.type === "truncated") {
      if (job) job.cut = Math.min(job.cut, event.length);
      task.pending = task.pending.filter((p) => p.index < event.length);
    } else {
      if (attention.has(event.eventId)) return;
      attention.add(event.eventId);
      if (event.reason === "input") {
        if (!task.pending.length) read(task.id);
        return;
      }
      // A queued attention event may belong to the turn before the snapshot.
      if (early && task.result !== event.reason) return;
      task.result = event.reason;
    }
    if (!early) listener.change(task);
  }

  onEvent.onmessage = (event) => {
    if (!active) return;
    const change = projectEvent(workspace, event);
    if (!change) return;
    if (early) early.push(change);
    else update(change);
  };

  async function subscribeTasks() {
    if (compact) {
      try {
        return await invoke<AgentInboxTask[]>("agent_inbox_subscribe", { onEvent, subscriber });
      } catch (error) {
        // A current desktop can forward to an older server with a smaller command set.
        if (!phoneError(error).includes("command agent_inbox_subscribe is not available remotely")) throw error;
        compact = false;
      }
    }
    return invoke<AgentTask[]>("agent_subscribe", { onEvent, subscriber });
  }

  async function subscribe() {
    try {
      const snapshot = await subscribeTasks();
      if (!active) return;
      for (const raw of snapshot) {
        const task = taskInfo(workspace, raw);
        if (task && task.status !== "archived") tasks.set(task.id, task);
      }
      for (const item of cached) {
        const task = tasks.get(item.task);
        if (!task) continue;
        if (item.request && item.index !== undefined) {
          if (closed(key(task.id, item.request), item.index)) continue;
          if (item.request.type === "question" || task.status === "needsInput")
            task.pending.push({ index: item.index, request: item.request, question: !!item.question });
        } else if (
          item.kind === "finished" &&
          task.status === "ready" &&
          !task.result &&
          item.updated === task.updated
        ) {
          task.result = "finished";
        }
      }
      for (const task of tasks.values()) if (task.status === "needsInput" || task.pending.length) read(task.id);
      // Codex's asynchronous questions can outlive a turn without changing status or unread.
      // A reconnect can skip a known, unchanged, settled history, but never a cached request.
      for (const task of tasks.values()) {
        if (task.status === "running" || task.status === "starting") {
          read(task.id);
        } else if (task.unread || task.provider === "codex" || task.provider === "codex-acp") {
          if (!task.updated || previousChecks?.get(task.id) !== task.updated) read(task.id);
          if (task.updated && checked.size < 128) checked.set(task.id, task.updated);
        }
      }
      for (const event of early!) update(event);
      early = undefined;
      listener.snapshot([...tasks.values()]);
      drain();
    } catch {
      if (active) {
        onEvent.onmessage = () => {};
        listener.synced(false, checked);
      }
    }
  }
  const attached = subscribe();
  return {
    resolve({ task, request }: TaskTarget, index?: number) {
      if (!request) return;
      const identity = key(task, request);
      const current = tasks.get(task);
      const pending = current?.pending.find((p) => key(task, p.request) === identity);
      // A foreground reply can land before the reattached subscription has its task list.
      const at = index ?? pending?.index ?? cached.find((i) => i.request && key(i.task, i.request) === identity)?.index;
      if (at !== undefined) answered.set(identity, Math.max(at, answered.get(identity) ?? -1));
      if (current && pending?.index === at) current.pending = current.pending.filter((p) => p !== pending);
    },
    close() {
      active = false;
      onEvent.onmessage = () => {};
      // The relay invokes onmessage directly. No native end frame reaches this synthetic channel.
      const runtime = "__TAURI_INTERNALS__" in window ? window.__TAURI_INTERNALS__ : undefined;
      if (
        runtime &&
        typeof runtime === "object" &&
        "unregisterCallback" in runtime &&
        typeof runtime.unregisterCallback === "function"
      )
        runtime.unregisterCallback(onEvent.id);
      // Don't unsubscribe ahead of a registration still in flight.
      void attached.then(() => invoke("agent_unsubscribe", { subscriber })).catch(() => {});
    },
  };
}
