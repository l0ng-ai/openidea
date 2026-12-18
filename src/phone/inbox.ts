import { create } from "zustand";
import { subscribeInbox, type InboxInvoke, type InboxTask } from "./inboxFeed";
import { useActiveWorkspace, type TaskTarget, type Workspace } from "@/platform/phoneWorkspace";

export type InboxItem = TaskTarget & {
  workspaceKey: string;
  title: string;
  provider?: string;
  remote?: string;
  kind: "input" | "failed" | "finished";
  index?: number;
  question?: boolean;
  updated: number;
  read: boolean;
};

export type BannerRule = "default" | "input" | "failed" | "all" | "muted";
interface Source {
  hostId: string;
  rule?: BannerRule;
  synced?: number;
  status?: "syncing" | "live" | "failed";
  checked?: ReadonlyMap<string, number>;
}

interface Preferences {
  input: boolean;
  failed: boolean;
  finished: boolean;
  quiet: boolean;
  from: string;
  to: string;
  snoozedUntil: number;
  hosts: Record<string, BannerRule>;
}

interface InboxState {
  items: InboxItem[];
  mutedTasks: string[];
  preferences: Preferences;
  sources: Record<string, Source>;
  banner?: string;
}

const storage = "openidea.phone.inbox.v1";
const defaults: Preferences = {
  input: true,
  failed: true,
  finished: false,
  quiet: false,
  from: "22:00",
  to: "07:00",
  snoozedUntil: 0,
  hosts: {},
};

export const inboxItemKey = (item: InboxItem) =>
  JSON.stringify([item.workspaceKey, item.task, item.kind, item.request?.type, item.request?.id]);
export const muteKey = (key: string, task: string) => JSON.stringify([key, task]);

function savedSources(sources: InboxState["sources"]) {
  return Object.fromEntries(
    Object.entries(sources)
      .filter(([, source]) => typeof source?.hostId === "string")
      .map(([key, { hostId, synced, rule }]) => [key, { hostId, synced, rule }]),
  );
}

function validItem(item: InboxItem) {
  if (!item || typeof item.task !== "string" || !Number.isFinite(item.updated)) return false;
  if (item.kind !== "input") return (item.kind === "failed" || item.kind === "finished") && !item.request;
  const request = item.request;
  return (
    Number.isInteger(item.index) &&
    (request?.type === "question"
      ? typeof request.id === "string"
      : request?.type === "permission" && Number.isSafeInteger(request.id))
  );
}

function mutedTask(value: unknown) {
  try {
    const [key, task] = JSON.parse(value as string) as [unknown, unknown];
    return typeof key === "string" && typeof task === "string";
  } catch {
    return false;
  }
}

/** One unreadable field or record is dropped on its own; the rest of the Inbox is kept. */
function restore(): InboxState {
  let saved: Partial<InboxState> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(storage) ?? "null") as Partial<InboxState> | null;
  } catch {
    // Storage can be disabled or left incomplete.
  }
  if (!saved || typeof saved !== "object") return { items: [], sources: {}, preferences: defaults, mutedTasks: [] };
  const list = <T>(value: T[] | undefined): unknown[] => (Array.isArray(value) ? value : []);
  const sources = saved.sources && typeof saved.sources === "object" ? savedSources(saved.sources) : {};
  const mutedTasks = list(saved.mutedTasks).filter(mutedTask) as string[];
  const items = (list(saved.items) as InboxItem[])
    .filter((i) => i && typeof i === "object" && validItem(i) && Object.hasOwn(sources, i.workspaceKey))
    .map((i) => ({ ...i, title: "" }));
  const preferences = saved.preferences && typeof saved.preferences === "object" ? saved.preferences : undefined;
  const hosts = preferences?.hosts && typeof preferences.hosts === "object" ? preferences.hosts : {};
  return { sources, items, mutedTasks, preferences: { ...defaults, ...preferences, hosts } };
}

export const usePhoneInbox = create<InboxState>(restore);
usePhoneInbox.subscribe(({ items, mutedTasks, preferences, sources }, before) => {
  if (
    items === before.items &&
    mutedTasks === before.mutedTasks &&
    preferences === before.preferences &&
    sources === before.sources
  )
    return;
  try {
    // Even a task title can be the opening prompt. Only persist routing and decision metadata.
    const saved = items.slice(0, 256).map(({ workspaceKey, task, request, index, question, kind, updated, read }) => ({
      workspaceKey,
      task,
      request: request && { type: request.type, id: request.id },
      index,
      question,
      kind,
      updated,
      read,
    }));
    localStorage.setItem(
      storage,
      JSON.stringify({ items: saved, mutedTasks, preferences, sources: savedSources(sources) }),
    );
  } catch {
    // The live Inbox still works without storage.
  }
});

export function pendingCount(items: readonly InboxItem[], workspaceKey?: string): number {
  let count = 0;
  for (const item of items) {
    if (item.kind === "input" && (workspaceKey === undefined || item.workspaceKey === workspaceKey)) count++;
  }
  return count;
}

function allows(item: InboxItem, state: InboxState) {
  const { preferences: prefs, sources, mutedTasks } = state;
  const now = new Date();
  if (now.getTime() < prefs.snoozedUntil || mutedTasks.includes(muteKey(item.workspaceKey, item.task))) return false;
  if (prefs.quiet) {
    const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    if (prefs.from < prefs.to ? time >= prefs.from && time < prefs.to : time >= prefs.from || time < prefs.to)
      return false;
  }
  const source = sources[item.workspaceKey];
  const rule = source?.rule ?? (source && prefs.hosts[source.hostId]) ?? "default";
  return rule === "default" ? prefs[item.kind] : rule === "all" || rule === item.kind;
}

export function allowsInboxBanner(item: InboxItem): boolean {
  return allows(item, usePhoneInbox.getState());
}

function viewing(item: InboxItem, inline = false) {
  const { current, viewingTask } = useActiveWorkspace.getState();
  return (
    current?.key === item.workspaceKey &&
    !!viewingTask &&
    (viewingTask === item.task || (inline && item.kind === "input"))
  );
}

const newestDecisionsFirst = (a: InboxItem, b: InboxItem) =>
  Number(b.kind === "input") - Number(a.kind === "input") || b.updated - a.updated;
function update(patch: Partial<InboxState>, alerts: InboxItem[] = []) {
  const state = { ...usePhoneInbox.getState(), ...patch };
  const visible = state.items.find(
    (i) =>
      (alerts.includes(i) || (state.banner && inboxItemKey(i) === state.banner)) &&
      !i.read &&
      !viewing(i, true) &&
      allows(i, state),
  );
  state.banner = visible && inboxItemKey(visible);
  usePhoneInbox.setState(state);
}

export function dismissInboxBanner() {
  update({ banner: undefined });
}

export function markInboxRead(item: InboxItem) {
  update({ items: usePhoneInbox.getState().items.map((i) => (i === item ? { ...i, read: true } : i)) });
}

useActiveWorkspace.subscribe(({ current, viewingTask }, previous) => {
  if (!viewingTask || (current?.key === previous.current?.key && viewingTask === previous.viewingTask)) return;
  const { items, banner } = usePhoneInbox.getState();
  if (items.some((i) => !i.read && viewing(i)))
    update({ items: items.map((i) => (viewing(i) ? { ...i, read: true } : i)) });
  else if (banner) update({});
});

export function setBannerPreferences(patch: Partial<Preferences>) {
  update({ preferences: { ...usePhoneInbox.getState().preferences, ...patch } });
}

function setSource(key: string, source: Source) {
  update({ sources: { ...usePhoneInbox.getState().sources, [key]: source } });
}

export function setBannerRule(scope: string | Workspace, rule: BannerRule) {
  const { preferences, sources } = usePhoneInbox.getState();
  if (typeof scope === "string") {
    const hosts = { ...preferences.hosts };
    if (rule === "default") delete hosts[scope];
    else hosts[scope] = rule;
    setBannerPreferences({ hosts });
  } else {
    setSource(scope.key, { hostId: scope.hostId, ...sources[scope.key], rule: rule === "default" ? undefined : rule });
  }
}

export function toggleTaskMute(workspaceKey: string, task: string): void {
  const { mutedTasks, sources } = usePhoneInbox.getState();
  const { current } = useActiveWorkspace.getState();
  if (!sources[workspaceKey] && current?.key === workspaceKey) setSource(workspaceKey, { hostId: current.hostId });
  const key = muteKey(workspaceKey, task);
  update({ mutedTasks: mutedTasks.includes(key) ? mutedTasks.filter((k) => k !== key) : [...mutedTasks, key] });
}

/** Replace one task (event) or one workspace (subscription snapshot), keeping local read state. */
function reconcile(workspaceKey: string, tasks: InboxTask[], onlyTask?: string) {
  const previous = new Map<string, InboxItem>();
  const items = usePhoneInbox.getState().items.filter((item) => {
    if (item.workspaceKey !== workspaceKey || (onlyTask && item.task !== onlyTask)) return true;
    previous.set(inboxItemKey(item), item);
    return false;
  });
  const alerts: InboxItem[] = [];
  let changed = false;
  for (const task of tasks) {
    const add = (kind: InboxItem["kind"], request?: InboxTask["pending"][number]) => {
      const next: InboxItem = {
        workspaceKey,
        task: task.id,
        title: task.title,
        provider: task.provider,
        remote: task.remote,
        kind,
        ...request,
        updated: task.updated || Date.now(),
        read: false,
      };
      const key = inboxItemKey(next);
      const old = previous.get(key);
      previous.delete(key);
      const same =
        old && (request ? old.index === request.index : !!onlyTask || !task.updated || old.updated === task.updated);
      if (same) {
        if (request || !task.updated) next.updated = old.updated;
        if (
          old.title === next.title &&
          old.remote === next.remote &&
          old.provider === next.provider &&
          old.question === next.question &&
          old.updated === next.updated
        ) {
          items.push(old);
          return;
        }
        next.read = old.read;
      } else {
        next.read = viewing(next) || (!onlyTask && !request && !task.unread);
        if (!next.read) alerts.push(next);
      }
      changed = true;
      items.push(next);
    };
    for (const pending of task.pending) {
      if (pending.request.type === "question" || task.status === "needsInput") add("input", pending);
    }
    if (task.result) add(task.result);
  }
  if (!changed && !previous.size) return;
  items.sort(newestDecisionsFirst);
  update({ items: items.slice(0, pendingCount(items) + 64) }, alerts);
}

const feeds = new Map<string, ReturnType<typeof subscribeInbox>>();

export function followWorkspace(
  workspace: Workspace,
  invoke: InboxInvoke,
  commands: readonly string[] = [],
): () => void {
  if (!workspace.open) return () => {};
  const { key, hostId } = workspace;
  feeds.get(key)?.close();
  const source = () => usePhoneInbox.getState().sources[key];
  setSource(key, { ...source(), hostId, status: "syncing" });
  const feed = subscribeInbox(
    workspace,
    invoke,
    usePhoneInbox.getState().items.filter((i) => i.workspaceKey === key),
    source()?.checked,
    {
      snapshot: (tasks) => reconcile(key, tasks),
      change: (task) => reconcile(key, [task], task.id),
      remove: (id) => reconcile(key, [], id),
      synced: (success, checked) =>
        setSource(key, {
          hostId,
          ...source(),
          status: success ? "live" : "failed",
          checked: success ? checked : undefined,
          ...(success && { synced: Date.now() }),
        }),
    },
    commands.includes("agent_inbox_subscribe") && commands.includes("agent_inbox_requests"),
  );
  feeds.set(key, feed);
  return () => {
    if (feeds.get(key) !== feed) return;
    feeds.delete(key);
    feed.close();
    const { banner, items, sources } = usePhoneInbox.getState();
    update({
      sources: { ...sources, [key]: { hostId, ...source(), status: undefined } },
      banner: items.some((i) => i.workspaceKey === key && inboxItemKey(i) === banner) ? undefined : banner,
    });
  };
}

/** Called only after the task view has verified the host's response, never on submission. */
export function resolveInboxRequest(workspaceKey: string, target: TaskTarget, index?: number): void {
  const { task, request } = target;
  if (!request) return;
  feeds.get(workspaceKey)?.resolve(target, index);
  const items = usePhoneInbox
    .getState()
    .items.filter(
      (i) =>
        i.workspaceKey !== workspaceKey ||
        i.task !== task ||
        (index !== undefined && i.index !== index) ||
        i.request?.type !== request.type ||
        i.request.id !== request.id,
    );
  update({ items });
}

export function forgetInboxWorkspace(key: string): void {
  feeds.get(key)?.close();
  feeds.delete(key);
  const { sources, items, mutedTasks } = usePhoneInbox.getState();
  const remaining = { ...sources };
  delete remaining[key];
  update({
    sources: remaining,
    items: items.filter((i) => i.workspaceKey !== key),
    mutedTasks: mutedTasks.filter((k) => JSON.parse(k)[0] !== key),
  });
}

export function forgetInboxHost(hostId: string): void {
  for (const [key, source] of Object.entries(usePhoneInbox.getState().sources))
    if (source.hostId === hostId) forgetInboxWorkspace(key);
  setBannerRule(hostId, "default");
}

/** Only the connection layer can establish that two routes reach the very same checkout. */
export function moveInboxWorkspace(from: string, to: Workspace): void {
  const state = usePhoneInbox.getState();
  const before = state.sources[from];
  if (from === to.key) {
    if (before && before.hostId !== to.hostId) setSource(from, { ...before, hostId: to.hostId });
    return;
  }
  feeds.get(from)?.close();
  feeds.delete(from);
  const sources = { ...state.sources };
  delete sources[from];
  const destination = sources[to.key];
  sources[to.key] = {
    ...destination,
    hostId: to.hostId,
    synced: destination?.synced ?? before?.synced,
    rule: destination?.rule ?? before?.rule,
  };
  const items = state.items.filter((i) => i.workspaceKey !== from);
  const known = new Set(items.map(inboxItemKey));
  if (destination?.status !== "live") {
    for (const item of state.items) {
      if (item.workspaceKey !== from) continue;
      const moved = { ...item, workspaceKey: to.key };
      if (!known.has(inboxItemKey(moved))) items.push(moved);
    }
  }
  const mutedTasks = state.mutedTasks.map((k) => {
    const [key, task] = JSON.parse(k) as [string, string];
    return key === from ? muteKey(to.key, task) : k;
  });
  update({ sources, items: items.sort(newestDecisionsFirst), mutedTasks: [...new Set(mutedTasks)] });
}
