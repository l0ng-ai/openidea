import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Channel } from "@tauri-apps/api/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEntry, AgentEvent, AgentInboxEvent, AgentInboxRequest, AgentTask } from "@/bindings";
import { useFormFactor } from "@/platform/formFactor";
import { PhoneInbox, PhoneInboxBanner } from "./PhoneInbox";
import {
  allowsInboxBanner,
  dismissInboxBanner,
  followWorkspace,
  forgetInboxHost,
  forgetInboxWorkspace,
  markInboxRead,
  moveInboxWorkspace,
  muteKey,
  pendingCount,
  resolveInboxRequest,
  setBannerPreferences,
  setBannerRule,
  toggleTaskMute,
  usePhoneInbox,
} from "./inbox";
import { useActiveWorkspace, type Workspace } from "@/platform/phoneWorkspace";

const orbit: Workspace = {
  key: "orbit/app",
  hostId: "vm",
  hostName: "Orbit",
  transport: "ssh",
  path: "/app",
  displayPath: "/app",
  name: "app",
  open: true,
  pinned: false,
  branch: null,
  openedAtMs: null,
  synced: 0,
};
const studio: Workspace = { ...orbit, key: "studio/app", hostId: "mac", hostName: "Studio" };
const task = (id: string, status: AgentTask["status"], extras: Partial<AgentTask> = {}): AgentTask => ({
  id,
  title: `Task ${id}`,
  status,
  provider: "claude",
  cwd: "/app",
  model: null,
  isolation: "local",
  branch: null,
  base: null,
  baseCommit: null,
  createdMs: null,
  updatedMs: null,
  config: [],
  commands: [],
  usage: null,
  error: null,
  queue: [],
  ...extras,
});
const permission = (chosen: string | null = null, id = 1): AgentEntry => ({
  type: "permission",
  id,
  chosen,
  options: [],
  title: "private title",
  command: "private command",
});
const question = (chosen: string | null = null): AgentEntry => ({
  type: "question",
  id: "q",
  chosen,
  title: "private question",
  questions: [],
});
const entry = (task: string, entry: AgentEntry, index = 0): AgentEvent => ({
  type: "entry",
  task,
  entry,
  index,
  subagent: null,
});
const state = usePhoneInbox.getState;
const stops: (() => void)[] = [];

function follow(
  workspace: Workspace,
  snapshot: AgentTask[] | Promise<AgentTask[]>,
  history: Record<string, AgentEntry[] | Promise<AgentEntry[]>> = {},
) {
  let channel!: Channel<AgentEvent>;
  const calls = vi.fn();
  const stop = followWorkspace(workspace, async <T,>(cmd: string, args: Record<string, unknown>) => {
    calls(cmd, args);
    if (cmd === "agent_subscribe") {
      channel = args.onEvent as Channel<AgentEvent>;
      return (await snapshot) as T;
    }
    if (cmd === "agent_entries") return (await (history[String(args.task)] ?? [])) as T;
    return null as T;
  });
  stops.push(stop);
  return {
    calls,
    stop,
    emit: (event: AgentEvent) => channel.onmessage(event),
    ready: () => waitFor(() => expect(state().sources[workspace.key]?.status).toBe("live")),
  };
}

beforeEach(() => {
  vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: vi.fn(() => 1) });
  useFormFactor.setState({ formFactor: "phone", touch: true });
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useActiveWorkspace.setState(useActiveWorkspace.getInitialState(), true);
  usePhoneInbox.setState(usePhoneInbox.getInitialState(), true);
  useFormFactor.setState({ formFactor: "desktop", touch: false });
  localStorage.removeItem("openidea.phone.inbox.v1");
});

it("counts real requests, not swarm or attention events, and resolves 3 to 1 across machines", async () => {
  const vm = follow(
    orbit,
    [
      task("coordinator", "running", { swarm: { swarmId: "s", member: "coordinator" } }),
      task("retry", "needsInput", {
        swarm: { swarmId: "s", member: "tests" },
        remote: { label: "Lab", cwd: "/app", machine: "lab" },
      }),
      task("wording", "ready", { provider: "codex", unread: false }),
      task("done", "ready", { unread: true }),
      task("archived", "archived"),
    ],
    { retry: [permission()], wording: [question()], archived: [question()] },
  );
  const mac = follow(studio, [task("retry", "needsInput")], { retry: [permission()] });
  await Promise.all([vm.ready(), mac.ready()]);
  vm.emit({ type: "attention", task: "coordinator", eventId: "team", reason: "input" });
  vm.emit({ type: "attention", task: "retry", eventId: "member", reason: "input" });
  vm.emit(entry("retry", permission()));
  const item = state().items.find((i) => i.remote === "Lab")!;
  expect(item).toMatchObject({ task: "retry", request: { type: "permission", id: 1 } });
  toggleTaskMute(orbit.key, item.task);
  markInboxRead(item);
  expect(pendingCount(state().items)).toBe(3);
  expect(pendingCount(state().items, orbit.key)).toBe(2);
  expect(state().items.filter((i) => i.kind === "finished")).toHaveLength(1);
  expect(localStorage.getItem("openidea.phone.inbox.v1")).not.toMatch(/private|Task retry|Lab/);
  vm.emit(entry("retry", permission("Allow once")));
  vm.emit(entry("retry", permission()));
  resolveInboxRequest(orbit.key, { task: "wording", request: { type: "question", id: "q" } });
  expect(pendingCount(state().items)).toBe(1);
  expect(pendingCount(state().items, orbit.key)).toBe(0);
  expect(pendingCount(state().items, studio.key)).toBe(1);
});

it("uses the lightweight host feed and lets a live resolution overtake its sparse snapshot", async () => {
  const pending: AgentInboxRequest = { request: { type: "permission", id: 3 }, question: false, open: true };
  let channel!: Channel<AgentInboxEvent>;
  const calls: string[] = [];
  const stop = followWorkspace(
    orbit,
    async <T,>(cmd: string, args: Record<string, unknown>) => {
      calls.push(cmd);
      if (cmd === "agent_inbox_subscribe") {
        channel = args.onEvent as Channel<AgentInboxEvent>;
        return [{ id: "retry", title: "Retry", status: "needsInput", remote: "Lab", provider: "codex" }] as T;
      }
      if (cmd === "agent_inbox_requests") {
        channel.onmessage({ type: "entry", task: "retry", index: 130, decision: { ...pending, open: false } });
        return [
          [130, pending],
          [545, { request: { type: "question", id: "q" }, question: true, open: true }],
        ] as T;
      }
      return null as T;
    },
    ["agent_inbox_subscribe", "agent_inbox_requests"],
  );
  stops.push(stop);
  await waitFor(() => expect(state().sources[orbit.key]?.status).toBe("live"));
  expect(calls).toEqual(["agent_inbox_subscribe", "agent_inbox_requests"]);
  expect(state().items).toMatchObject([{ index: 545, remote: "Lab", request: { id: "q" } }]);
  channel.onmessage({ type: "entry", task: "retry", index: 545, decision: null });
  expect(state().items).toEqual([]);
});

it("preserves answers, rollbacks and new questions overtaking both subscription and history", async () => {
  let subscribe!: (tasks: AgentTask[]) => void;
  let reply!: (items: AgentEntry[]) => void;
  const feed = follow(
    orbit,
    new Promise((resolve) => {
      subscribe = resolve;
    }),
    {
      task: new Promise((resolve) => {
        reply = resolve;
      }),
    },
  );
  feed.emit({ type: "removed", id: "gone" });
  feed.emit(entry("task", permission("Decline")));
  subscribe([task("task", "needsInput"), task("gone", "needsInput")]);
  await waitFor(() => expect(feed.calls).toHaveBeenCalledWith("agent_entries", { task: "task", subagent: null }));
  feed.emit({ type: "truncated", task: "task", length: 1 });
  feed.emit(entry("task", question(), 1));
  reply([permission(), permission(null, 2), permission(null, 3)]);
  await feed.ready();
  expect(state().items).toMatchObject([{ task: "task", request: { type: "question", id: "q" } }]);
  feed.emit({ type: "task", task: task("task", "running") });
  expect(pendingCount(state().items)).toBe(1);
  feed.emit(entry("task", question("Skipped"), 1));
  expect(state().items).toEqual([]);
});

it("distinguishes concurrent permissions even when one reuses an old numeric ID", async () => {
  const feed = follow(orbit, [task("retry", "needsInput")], {
    retry: [permission("Cancelled"), permission(), permission(null, 2)],
  });
  await feed.ready();
  resolveInboxRequest(orbit.key, { task: "retry", request: { type: "permission", id: 1 } }, 0);
  feed.emit(entry("retry", permission("Cancelled"), 0));
  const onOpen = vi.fn();
  render(<PhoneInbox workspaces={[orbit]} onOpen={onOpen} />);
  fireEvent.click(screen.getByRole("button", { name: /Approval · 1 of 2/ }));
  fireEvent.click(screen.getByRole("button", { name: /Approval · 2 of 2/ }));
  expect(onOpen.mock.calls.map(([, target]) => target.request.id).sort()).toEqual([1, 2]);
  act(() => feed.emit(entry("retry", permission("Decline"), 1)));
  expect(state().items).toMatchObject([{ task: "retry", index: 2 }]);
});

it("supersedes a slow permission read if the task resumes and asks again before the read returns", async () => {
  let old!: (items: AgentEntry[]) => void;
  const history: Record<string, AgentEntry[] | Promise<AgentEntry[]>> = {
    retry: new Promise((resolve) => {
      old = resolve;
    }),
  };
  const feed = follow(orbit, [task("retry", "needsInput")], history);
  await waitFor(() => expect(feed.calls).toHaveBeenCalledTimes(2));
  feed.emit({ type: "task", task: task("retry", "running") });
  history.retry = [permission("Allowed"), permission(null, 2)];
  feed.emit({ type: "task", task: task("retry", "needsInput") });
  old([permission()]);
  await feed.ready();
  expect(state().items).toMatchObject([{ request: { type: "permission", id: 2 } }]);
  feed.emit(entry("retry", { type: "agent", text: "entry replaced" }, 1));
  expect(pendingCount(state().items)).toBe(0);
});

it("doesn't restore a verified answer from cache when the reconnect history read fails", async () => {
  const tasks = [task("retry", "needsInput")];
  await follow(orbit, tasks, { retry: [permission()] }).ready();
  let reject!: (reason: unknown) => void;
  const reattached = follow(orbit, tasks, {
    retry: new Promise((_, fail) => {
      reject = fail;
    }),
  });
  resolveInboxRequest(orbit.key, { task: "retry", request: { type: "permission", id: 1 } });
  await waitFor(() => expect(reattached.calls).toHaveBeenCalledTimes(2));
  reject(new Error("host went offline"));
  await waitFor(() => expect(state().sources[orbit.key]?.status).toBe("failed"));
  expect(state().items).toEqual([]);
});

it("skips global chat automations and avoids rereading unchanged settled histories on reconnect", async () => {
  const tasks = [
    task("global", "needsInput", {
      projectRoot: "/automations/chat-workspace",
      automation: { automationId: "global", automationName: "Daily", runId: "g", runNumber: 1, triggerSummary: "Once" },
    }),
    task("done", "ready", { provider: "codex", updatedMs: 50 }),
    task("reply", "ready", { provider: "codex", updatedMs: 50 }),
    task("idle", "ready"),
  ];
  const first = follow(orbit, tasks, { reply: [question()] });
  await first.ready();
  expect(first.calls.mock.calls.filter(([cmd]) => cmd === "agent_entries").map(([, args]) => args.task)).toEqual([
    "done",
    "reply",
  ]);
  const second = follow(orbit, tasks, { reply: [question("Answered")] });
  await second.ready();
  expect(second.calls.mock.calls.filter(([cmd]) => cmd === "agent_entries").map(([, args]) => args.task)).toEqual([
    "reply",
  ]);
  expect(state().items).toEqual([]);
});

it("uses distinct subscribers, keeps cached decisions on transient errors and drops late responses after reconnect", async () => {
  const skipped = follow({ ...studio, open: false }, []);
  expect(skipped.calls).not.toHaveBeenCalled();
  const tasks = [task("retry", "needsInput")];
  const first = follow(orbit, tasks, { retry: [permission()] });
  await first.ready();
  const second = follow(orbit, Promise.reject(new Error("offline")));
  await waitFor(() => expect(state().sources[orbit.key]?.status).toBe("failed"));
  expect(first.calls).toHaveBeenCalledWith("agent_unsubscribe", {
    subscriber: first.calls.mock.calls[0]![1].subscriber,
  });
  expect(first.calls.mock.calls[0]![1].subscriber).not.toBe(second.calls.mock.calls[0]![1].subscriber);
  first.emit({ type: "removed", id: "retry" });
  expect(pendingCount(state().items)).toBe(1);
  let late!: (items: AgentEntry[]) => void;
  const stale = follow(orbit, tasks, {
    retry: new Promise((resolve) => {
      late = resolve;
    }),
  });
  await waitFor(() => expect(stale.calls).toHaveBeenCalledTimes(2));
  await follow(orbit, tasks, { retry: [permission("Answered on desktop")] }).ready();
  stale.stop();
  late([permission()]);
  await Promise.resolve();
  expect(state().items).toEqual([]);
  expect(state().sources[orbit.key]?.status).toBe("live");
});

it("groups completions, alerts once per failure, and never notifies for streaming", async () => {
  const feed = follow(orbit, [task("run", "running")]);
  await feed.ready();
  const calls = feed.calls.mock.calls.length;
  feed.emit({ type: "append", task: "run", subagent: null, index: 0, text: "token", from: 0 });
  feed.emit(entry("run", { type: "error", message: "partial" }));
  expect(feed.calls).toHaveBeenCalledTimes(calls);
  expect(state().items).toHaveLength(0);
  const failure: AgentEvent = { type: "attention", task: "run", reason: "failed", eventId: "f:1" };
  feed.emit(failure);
  expect(state().banner).toBeTruthy();
  dismissInboxBanner();
  feed.emit({ type: "task", task: task("run", "failed") });
  feed.emit(failure);
  feed.emit({ type: "task", task: task("run", "failed", { title: "Renamed" }) });
  expect(state().items).toMatchObject([{ kind: "failed", title: "Renamed" }]);
  expect(state().banner).toBeUndefined();
  feed.emit({ type: "task", task: task("run", "running") });
  feed.emit({ type: "task", task: task("run", "limited") });
  expect(state().banner).toBeTruthy();
  feed.emit({ type: "task", task: task("run", "ready", { unread: true }) });
  feed.emit({ type: "attention", task: "run", reason: "finished", eventId: "done" });
  expect(state().banner).toBeUndefined();
  expect(state().items).toMatchObject([{ kind: "finished" }]);
  expect(pendingCount(state().items)).toBe(0);
  feed.emit({ type: "removed", id: "run" });
  expect(state().items).toEqual([]);
});

it("honors host, project and task precedence, overnight quiet hours, snooze and verified route changes", async () => {
  await follow(orbit, [task("q", "running")], { q: [question()] }).ready();
  const item = state().items[0]!;
  setBannerRule(orbit.hostId, "failed");
  expect(allowsInboxBanner(item)).toBe(false);
  setBannerRule(orbit, "input");
  expect(allowsInboxBanner(item)).toBe(true);
  vi.useFakeTimers();
  setBannerPreferences({ quiet: true, from: "22:00", to: "07:00" });
  for (const hour of [22, 1, 7, 13]) {
    vi.setSystemTime(new Date(2026, 4, 1, hour));
    expect(allowsInboxBanner(item)).toBe(hour >= 7 && hour < 22);
  }
  setBannerPreferences({ snoozedUntil: Date.now() + 3_600_000 });
  expect(allowsInboxBanner(item)).toBe(false);
  vi.advanceTimersByTime(3_600_000);
  expect(allowsInboxBanner(item)).toBe(true);
  toggleTaskMute(orbit.key, "q");
  expect(allowsInboxBanner(item)).toBe(false);
  moveInboxWorkspace(orbit.key, studio);
  expect(pendingCount(state().items, studio.key)).toBe(1);
  expect(state().mutedTasks).toEqual([muteKey(studio.key, "q")]);
  forgetInboxHost(orbit.hostId);
  expect(state().sources[studio.key]?.rule).toBe("input");
  expect(state().preferences.hosts).toEqual({});
  forgetInboxWorkspace(studio.key);
  expect(state().items).toEqual([]);
  expect(state().mutedTasks).toEqual([]);
});

it("deep-links to the exact host and request, filters unread independently of the badge and restores focus", async () => {
  const user = userEvent.setup();
  const onOpen = vi.fn();
  await follow(orbit, [task("retry", "needsInput")], { retry: [permission()] }).ready();
  await follow(studio, [task("retry", "running")], { retry: [question()] }).ready();
  render(<PhoneInbox workspaces={[orbit, studio]} onOpen={onOpen} />);
  await user.click(screen.getByRole("button", { name: "All Hosts" }));
  await user.click(screen.getByRole("menuitemcheckbox", { name: "Orbit" }));
  expect(screen.queryByRole("button", { name: /Review.*Studio/ })).toBeNull();
  const row = screen.getByRole("button", { name: /Review.*app · Orbit.*Approval/ });
  row.focus();
  await user.keyboard("{Enter}");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(orbit, { task: "retry", request: { type: "permission", id: 1 } });
  screen.getByRole("radio", { name: "All" }).focus();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByRole("radio", { name: "Unread" })).toHaveFocus();
  expect(screen.getByText("No matching tasks")).toBeVisible();
  expect(pendingCount(state().items)).toBe(2);
  await user.click(screen.getByRole("button", { name: "Notification Settings" }));
  await user.click(screen.getByRole("checkbox", { name: "Silence banners during quiet hours" }));
  fireEvent.change(screen.getByLabelText("Start of quiet hours"), { target: { value: "19:30" } });
  expect(state().preferences.from).toBe("19:30");
  await user.keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "Notification Settings" })).toHaveFocus();
});

it("shows a single in-app banner for a different workspace, not the visible conversation", async () => {
  const onOpen = vi.fn();
  const first = follow(orbit, [task("q", "running")]);
  const second = follow(studio, [task("q", "running")]);
  await Promise.all([first.ready(), second.ready()]);
  useActiveWorkspace.setState({ current: orbit, viewingTask: "q" });
  render(<PhoneInboxBanner workspaces={[orbit, studio]} onOpen={onOpen} />);
  act(() => first.emit(entry("q", question())));
  expect(screen.queryByRole("status")).toBeNull();
  act(() => second.emit(entry("q", question())));
  expect(screen.getByRole("status")).toHaveTextContent("Studio");
  fireEvent.click(screen.getByRole("button", { name: /Review/ }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(studio, { task: "q", request: { type: "question", id: "q" } });
  expect(screen.queryByRole("status")).toBeNull();
  expect(pendingCount(state().items)).toBe(2);
});

it("uses the live verified route and configures a project exception without clearing a muted request", async () => {
  const user = userEvent.setup();
  const onOpen = vi.fn();
  await follow(orbit, [task("retry", "needsInput")], { retry: [permission()] }).ready();
  render(<PhoneInbox workspaces={[orbit, { ...studio, key: orbit.key }]} onOpen={onOpen} />);
  await user.click(screen.getByRole("button", { name: /Review.*Orbit/ }));
  expect(onOpen).toHaveBeenCalledWith(orbit, { task: "retry", request: { type: "permission", id: 1 } });
  await user.click(screen.getByRole("button", { name: "Notification Settings" }));
  await user.click(screen.getByRole("button", { name: "Add exception" }));
  await user.click(screen.getByRole("menuitem", { name: "app · Orbit" }));
  await user.click(screen.getByText("Default"));
  await user.click(screen.getByRole("menuitemcheckbox", { name: "Input only" }));
  expect(state().sources[orbit.key]?.rule).toBe("input");
  await user.click(screen.getByRole("button", { name: "Add exception" }));
  await user.click(screen.getByRole("menuitem", { name: /Task retry.*Orbit/ }));
  expect(state().mutedTasks).toEqual([muteKey(orbit.key, "retry")]);
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.getByRole("button", { name: /Review.*Muted/ })).toBeVisible();
  expect(pendingCount(state().items)).toBe(1);
});

it("restores only offline routing metadata and honors the first hop's settings until forgotten", async () => {
  const user = userEvent.setup();
  const via = { ...orbit, via: "Studio", hostId: studio.hostId };
  const feed = follow(via, [task("retry", "needsInput")], { retry: [permission()] });
  await feed.ready();
  const { unmount } = render(
    <PhoneInbox
      workspaces={[via]}
      onOpen={vi.fn()}
      settingsHost={{ id: studio.hostId, name: "Studio", host: false, transport: "iroh" }}
    />,
  );
  await user.click(screen.getByText("Default"));
  await user.click(screen.getByRole("menuitemcheckbox", { name: "Muted" }));
  unmount();
  feed.stop();
  vi.resetModules();
  const offline = await import("./inbox");
  const restored = offline.usePhoneInbox.getState();
  expect(restored.items).toMatchObject([{ task: "retry", request: { type: "permission", id: 1 }, title: "" }]);
  expect(restored.sources[via.key]?.status).toBeUndefined();
  expect(restored.banner).toBeUndefined();
  expect(offline.allowsInboxBanner(restored.items[0]!)).toBe(false);
  offline.forgetInboxHost(studio.hostId);
  expect(offline.usePhoneInbox.getState().items).toEqual([]);
  expect(offline.usePhoneInbox.getState().preferences.hosts).toEqual({});
});
