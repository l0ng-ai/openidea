import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSwarm, AgentTask } from "@/bindings";
import { commands } from "@/platform/ipc";
import { taskGroupStatus } from "./model";
import {
  swarmListTasks,
  loadBoard,
  memberState,
  onSwarmEvent,
  resetSwarms,
  stripSwarmCommand,
  swarmNames,
  swarmNotice,
  swarmProgress,
  useSwarms,
} from "./swarm";

const swarm = (patch: Partial<AgentSwarm> = {}): AgentSwarm => ({
  id: "s1",
  title: "Lexer",
  coordinator: "c",
  projectRoot: null,
  state: "running",
  createdMs: 0,
  head: 0,
  members: [
    { name: "coordinator", task: "c", provider: "claude" },
    { name: "api", task: "a", provider: "codex" },
    { name: "web", task: "w", provider: "claude" },
    { name: "old", task: "o", provider: "claude", removed: true },
  ],
  ...patch,
});

const task = (id: string, status: AgentTask["status"]) => ({ id, status }) as AgentTask;
const post = (seq: number, text = "hi") => ({ seq, author: "api", text, timeMs: 0, mentions: [] });

describe("swarm", () => {
  beforeEach(() => resetSwarms());

  it("reads /swarm only at the start of the message", () => {
    expect(stripSwarmCommand("/swarm build the lexer")).toBe("build the lexer");
    expect(stripSwarmCommand("/swarm\nbuild it")).toBe("build it");
    expect(stripSwarmCommand("/swarm")).toBe("");
    expect(stripSwarmCommand("/swarmy build")).toBeNull();
    expect(stripSwarmCommand("please /swarm")).toBeNull();
  });

  it("knows who a mention can call on", () => {
    const names = swarmNames(
      swarm({
        members: [
          { name: "coordinator", task: "c", provider: "claude" },
          { name: "tester-2", task: "t", provider: "codex" },
        ],
      }),
    );
    expect([...names].sort()).toEqual(["all", "coordinator", "tester", "tester-2"]);
  });

  it("tells a swarm notice from the user's own words", () => {
    expect(swarmNotice("[Swarm] New posts for you")).toBe("New posts for you");
    expect(swarmNotice("Swarm the bugs")).toBeNull();
  });

  it("derives what a member is doing from its task", () => {
    expect(memberState(undefined, false)).toBe("starting");
    expect(memberState(task("a", "running"), false)).toBe("working");
    expect(memberState(task("a", "needsInput"), false)).toBe("needsInput");
    expect(memberState(task("a", "ready"), false)).toBe("waiting");
    expect(memberState(task("a", "ready"), true)).toBe("removed");
  });

  it("counts the workers, not the coordinator or removed members", () => {
    const tasks = new Map([
      ["c", task("c", "running")],
      ["a", task("a", "needsInput")],
      ["w", task("w", "failed")],
    ]);
    expect(swarmProgress(swarm(), tasks)).toEqual({ total: 2, working: 0, queued: 0, needsInput: 1, failed: 1 });
  });

  it("groups a ready coordinator by the team until the swarm finishes", () => {
    const coordinator = task("c", "ready");
    const tasks = new Map([
      ["c", coordinator],
      ["a", task("a", "running")],
      ["o", task("o", "needsInput")],
    ]);
    const group = (state: AgentSwarm["state"]) =>
      taskGroupStatus(swarmListTasks(tasks, new Map([["s1", swarm({ state })]])).get("c")!);
    expect(group("running")).toBe("running");
    tasks.set("a", task("a", "needsInput"));
    expect(group("running")).toBe("needsInput");
    expect(group("done")).toBe("needsInput");
    tasks.set("a", task("a", "ready"));
    expect(group("running")).toBe("running");
    expect(group("stopped")).toBe("stopped");
    expect(group("done")).toBe("ready");
    tasks.set("c", task("c", "archived"));
    expect(group("running")).toBe("archived");
    expect(coordinator.status).toBe("ready");
  });

  it("falls back to the coordinator's own status once all workers are removed", () => {
    const removedOnly: AgentSwarm["members"] = [
      { name: "coordinator", task: "c", provider: "claude" },
      { name: "api", task: "a", provider: "codex", removed: true },
      { name: "web", task: "w", provider: "claude", removed: true },
    ];
    const tasks = new Map([
      ["c", task("c", "ready")],
      ["a", task("a", "needsInput")],
      ["w", task("w", "failed")],
    ]);
    const entry = (members: AgentSwarm["members"], state: AgentSwarm["state"] = "running") =>
      swarmListTasks(tasks, new Map([["s1", swarm({ state, members })]])).get("c")!;

    const idle = entry(removedOnly);
    expect(idle).not.toHaveProperty("swarmStatus");
    expect(taskGroupStatus(idle)).toBe("ready");

    tasks.set("c", task("c", "running"));
    const active = entry(removedOnly);
    expect(active).not.toHaveProperty("swarmStatus");
    expect(taskGroupStatus(active)).toBe("running");

    tasks.set("c", task("c", "ready"));
    const stopped = entry(removedOnly, "stopped");
    expect(stopped).toHaveProperty("swarmStatus", "stopped");
    expect(taskGroupStatus(stopped)).toBe("stopped");

    tasks.set("w", task("w", "ready"));
    const mixed = entry([...removedOnly.slice(0, 2), { name: "web", task: "w", provider: "claude" }]);
    expect(mixed).toHaveProperty("swarmStatus", "running");
    expect(taskGroupStatus(mixed)).toBe("running");
  });

  it("tells a member waiting for a place from one starting", () => {
    expect(memberState(undefined, false, true)).toBe("queued");
    expect(memberState(task("a", "running"), false, true)).toBe("working");
  });

  it("shares the board load between the chat and editor and preserves live updates", async () => {
    using read = vi
      .spyOn(commands, "agentSwarmGet")
      .mockResolvedValue({ status: "ok", data: { swarm: { ...swarm(), members: [] }, posts: [post(1)] } });
    const chat = loadBoard("s1");
    const editor = loadBoard("s1");
    onSwarmEvent({ type: "swarm", swarm: swarm({ state: "done" }) });
    onSwarmEvent({ type: "swarmPost", swarm: "s1", post: post(2) });
    await Promise.all([chat, editor]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(useSwarms.getState().swarms.get("s1")?.state).toBe("done");
    expect(useSwarms.getState().posts.get("s1")).toEqual([post(1), post(2)]);
  });

  it("keeps posts of opened boards in order, once each", () => {
    onSwarmEvent({ type: "swarm", swarm: swarm() });
    onSwarmEvent({ type: "swarmPost", swarm: "s1", post: post(1) });
    expect(useSwarms.getState().posts.has("s1")).toBe(false);
    useSwarms.setState({ posts: new Map([["s1", [post(1)]]]) });
    onSwarmEvent({ type: "swarmPost", swarm: "s1", post: post(3) });
    onSwarmEvent({ type: "swarmPost", swarm: "s1", post: post(2) });
    onSwarmEvent({ type: "swarmPost", swarm: "s1", post: post(2, "again") });
    expect(
      useSwarms
        .getState()
        .posts.get("s1")!
        .map((p) => [p.seq, p.text]),
    ).toEqual([
      [1, "hi"],
      [2, "again"],
      [3, "hi"],
    ]);
    onSwarmEvent({ type: "swarmRemoved", swarm: "s1" });
    expect(useSwarms.getState().swarms.size).toBe(0);
    expect(useSwarms.getState().posts.size).toBe(0);
  });
});
