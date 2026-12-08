/** Swarms of the open project: their rosters and boards, mirrored from `ide-agent`. */
import { create } from "zustand";
import type { AgentStatus, AgentSwarm, AgentTask, SwarmMachineInfo, SwarmMember, SwarmPost } from "@/bindings";
import { call, commands, isTauri } from "@/platform/ipc";

interface SwarmsState {
  swarms: Map<string, AgentSwarm>;
  /** Boards read so far, by swarm id. */
  posts: Map<string, SwarmPost[]>;
  /** The machines members may run on, as last read. */
  machines: SwarmMachineInfo[];
}

export const useSwarms = create<SwarmsState>(() => ({ swarms: new Map(), posts: new Map(), machines: [] }));

/** What the Swarm view says a member is doing, from its task. */
export type MemberState =
  | "needsInput"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "removed"
  | "starting"
  | "queued";

export function memberState(task: AgentTask | undefined, removed: boolean, queued = false): MemberState {
  if (removed) return "removed";
  if (queued && !task) return "queued";
  if (!task) return "starting";
  const byStatus: Record<AgentStatus, MemberState> = {
    starting: "working",
    running: "working",
    needsInput: "needsInput",
    ready: "waiting",
    failed: "failed",
    limited: "limited",
    archived: "removed",
  };
  return byStatus[task.status];
}

/** The order the Members list groups them in. */
export const MEMBER_GROUPS: readonly MemberState[] = [
  "needsInput",
  "failed",
  "limited",
  "working",
  "starting",
  "queued",
  "waiting",
  "removed",
];

export function resetSwarms() {
  useSwarms.setState({ swarms: new Map(), posts: new Map(), machines: [] });
}

/** Reads every swarm of the project (after the window subscribed to its agents). */
export async function loadSwarms(): Promise<void> {
  if (!isTauri()) return;
  try {
    const list = await call(commands.agentSwarmList());
    useSwarms.setState({ swarms: new Map(list.map((s) => [s.id, s])) });
  } catch {
    // An older backend has no swarms; the views stay empty.
  }
}

/** Reads a swarm's board once; later posts arrive as events. */
export async function loadBoard(id: string): Promise<void> {
  if (useSwarms.getState().posts.has(id)) return;
  const board = await call(commands.agentSwarmGet(id));
  const s = useSwarms.getState();
  useSwarms.setState({
    swarms: new Map(s.swarms).set(id, board.swarm),
    posts: new Map(s.posts).set(id, mergePosts(s.posts.get(id) ?? [], board.posts)),
  });
}

function mergePosts(current: readonly SwarmPost[], incoming: readonly SwarmPost[]): SwarmPost[] {
  const bySeq = new Map(current.map((p) => [p.seq, p]));
  for (const p of incoming) bySeq.set(p.seq, p);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function onSwarmEvent(
  e:
    | { type: "swarm"; swarm: AgentSwarm }
    | { type: "swarmPost"; swarm: string; post: SwarmPost }
    | { type: "swarmRemoved"; swarm: string },
) {
  const s = useSwarms.getState();
  switch (e.type) {
    case "swarm":
      useSwarms.setState({ swarms: new Map(s.swarms).set(e.swarm.id, e.swarm) });
      break;
    case "swarmPost": {
      // Only boards someone opened are kept; the rest load when shown.
      const current = s.posts.get(e.swarm);
      if (current) useSwarms.setState({ posts: new Map(s.posts).set(e.swarm, mergePosts(current, [e.post])) });
      break;
    }
    case "swarmRemoved": {
      const swarms = new Map(s.swarms);
      swarms.delete(e.swarm);
      const posts = new Map(s.posts);
      posts.delete(e.swarm);
      useSwarms.setState({ swarms, posts });
      break;
    }
  }
}

export const useSwarm = (id: string | null | undefined) => useSwarms((s) => (id ? s.swarms.get(id) : undefined));
export const useBoard = (id: string | null | undefined) => useSwarms((s) => (id ? s.posts.get(id) : undefined));

/** Who `@` can call on in a swarm: its members, their groups (`tester` for `tester-2`) and `all`. */
export function swarmNames(swarm: AgentSwarm): Set<string> {
  const names = new Set(["all"]);
  for (const m of swarm.members) {
    names.add(m.name);
    names.add(m.name.replace(/-\d+$/, ""));
  }
  return names;
}

export const stopSwarm = (swarm: string) => call(commands.agentSwarmStop(swarm));
export const resumeSwarm = (swarm: string) => call(commands.agentSwarmResume(swarm));
export const removeSwarmMember = (swarm: string, member: string) =>
  call(commands.agentSwarmRemoveMember(swarm, member));
export const moveSwarmMember = (swarm: string, member: string, machine: string | null) =>
  call(commands.agentSwarmMoveMember(swarm, member, machine));

/** This computer and the SSH configurations members may run on; empty without a backend. */
export async function swarmMachines(): Promise<SwarmMachineInfo[]> {
  if (!isTauri()) return [];
  try {
    return await call(commands.agentSwarmMachines());
  } catch {
    return [];
  }
}

/** Reads the machines again, for the views that name them. */
export async function loadMachines(): Promise<void> {
  useSwarms.setState({ machines: await swarmMachines() });
}

export const swarmMachineAgents = (machine: string) => call(commands.agentSwarmMachineAgents(machine));

/** The state of a member as the views group it. */
export const stateOfMember = (m: SwarmMember, tasks: ReadonlyMap<string, AgentTask>) =>
  memberState(m.task ? tasks.get(m.task) : undefined, m.removed ?? false, m.queued ?? false);

/** Whether a swarm can start here (its members need the built-in MCP server). */
export async function swarmAvailable(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    return await call(commands.agentSwarmAvailable());
  } catch {
    return false;
  }
}

/** Done members over the workers, for the header: members waiting with no failure count as done. */
export function swarmProgress(swarm: AgentSwarm, tasks: ReadonlyMap<string, AgentTask>) {
  const workers = swarm.members.filter((m) => m.name !== "coordinator" && !m.removed);
  const states = workers.map((m) => stateOfMember(m, tasks));
  return {
    total: workers.length,
    working: states.filter((s) => s === "working" || s === "starting").length,
    queued: states.filter((s) => s === "queued").length,
    needsInput: states.filter((s) => s === "needsInput").length,
    failed: states.filter((s) => s === "failed" || s === "limited").length,
  };
}

/** Text of a swarm notice the agent was sent (`[Swarm] …`), or `null` for an ordinary message. */
export function swarmNotice(text: string): string | null {
  return text.startsWith(NOTICE_PREFIX) ? text.slice(NOTICE_PREFIX.length) : null;
}

const NOTICE_PREFIX = "[Swarm] ";

const SWARM_COMMAND = /^\/swarm(?:\s+|$)/;

/** The message without a leading `/swarm`, or `null` when it doesn't start with one. */
export function stripSwarmCommand(text: string): string | null {
  const match = SWARM_COMMAND.exec(text);
  return match ? text.slice(match[0].length) : null;
}
