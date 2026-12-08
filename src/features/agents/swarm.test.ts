import { beforeEach, describe, expect, it } from "vitest";
import type { AgentSwarm, AgentTask, SwarmPost } from "@/bindings";
import {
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
const post = (seq: number, text = "hi"): SwarmPost => ({ seq, author: "api", text, timeMs: 0, mentions: [] });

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

  it("tells a member waiting for a place from one starting", () => {
    expect(memberState(undefined, false, true)).toBe("queued");
    expect(memberState(task("a", "running"), false, true)).toBe("working");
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
