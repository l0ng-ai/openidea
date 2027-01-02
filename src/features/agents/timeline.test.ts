import { describe, expect, it } from "vitest";
import type { AgentEntry } from "@/bindings";
import { conversationRows } from "./session/conversationRows";
import {
  computeTimeDividers,
  lastTurnActivityMs,
  runTimeRange,
  summarizeWork,
  thoughtDurations,
  toolDuration,
  toolRun,
  workParts,
} from "./timeline";

const user = (text: string, extra: Partial<Extract<AgentEntry, { type: "user" }>> = {}): AgentEntry => ({
  type: "user",
  text,
  attachments: [],
  sentMs: 1000,
  doneMs: 5000,
  ...extra,
});
const tool = (kind: string, extra: Partial<Extract<AgentEntry, { type: "tool" }>> = {}): AgentEntry => ({
  type: "tool",
  id: kind,
  title: kind,
  kind,
  status: "completed",
  locations: [],
  output: null,
  diffs: [],
  ...extra,
});

describe("summarizeWork", () => {
  it("counts tool calls by what they did and edits by file", () => {
    const s = summarizeWork([
      { type: "thought", text: "hmm" },
      tool("read"),
      tool("read"),
      tool("search"),
      tool("edit", { diffs: [{ path: "/a.ts", added: 3, removed: 1 }] }),
      tool("edit", { diffs: [{ path: "/a.ts", added: 2, removed: 0 }] }),
      tool("edit", { locations: ["/b.ts"] }),
      tool("execute", { title: "git status" }),
      tool("execute", { title: "pnpm test" }),
      tool("mcp_custom"),
    ]);
    expect(s).toMatchObject({ thoughts: 1, read: 2, search: 1, edited: 2, run: 2, other: 1, added: 5, removed: 1 });
    expect(workParts(s)).toEqual([
      { text: "Edited {count} files", count: 2 },
      { text: "Ran {count} commands", count: 2 },
      { text: "Read {count} files", count: 2 },
      { text: "Searched once", count: 1 },
      { text: "1 other tool call", count: 1 },
    ]);
  });
});

// Fragments of a real Hermes 0.22.2 ACP stream (`hermes acp`), as the timeline folds them.
describe("Hermes tool calls", () => {
  type Tool = Extract<AgentEntry, { type: "tool" }>;
  const call = (kind: string, extra: Partial<Tool> = {}) => tool(kind, extra) as Tool;
  const terminal = call("execute", {
    title: "terminal: echo ok + 2 commands",
    output:
      "$ echo ok >> notes.txt && wc -l notes.txt && cat notes.txt\n" +
      "terminal result\n- **output:** 3 notes.txt\nline1\nline2\nok\n- **exit_code:** 0",
    startedMs: 1000,
    endedMs: 2400,
  });

  it("splits a terminal call into its command, output and exit code", () => {
    expect(toolRun(terminal)).toEqual({
      command: "echo ok >> notes.txt && wc -l notes.txt && cat notes.txt",
      output: "3 notes.txt\nline1\nline2\nok",
      exitCode: 0,
    });
    expect(toolRun({ ...terminal, output: "$ false\nterminal result\n- **output:**\n- **exit_code:** 1" })).toEqual({
      command: "false",
      output: "",
      exitCode: 1,
    });
  });

  it("keeps plain output of other agents as it is", () => {
    expect(toolRun(call("execute", { output: "ok" }))).toEqual({ command: null, output: "ok", exitCode: null });
  });

  it("times a call once it ended", () => {
    expect(toolDuration(terminal)).toBe(1400);
    expect(toolDuration({ ...terminal, endedMs: null })).toBeNull();
    expect(toolDuration(call("read"))).toBeNull();
  });

  it("times each thought until what came next or the end of its turn", () => {
    const entries: AgentEntry[] = [
      user("go", { doneMs: 9000 }),
      { type: "thought", text: "plan", startedMs: 1000 },
      tool("search", { startedMs: 2500 }),
      { type: "thought", text: "done", startedMs: 6000 },
      { type: "agent", text: "ok" },
      { type: "thought", text: "old" },
    ];
    expect([...thoughtDurations(entries)]).toEqual([
      [1, 1500],
      [3, 3000],
    ]);
  });
});

describe("long-run timing helpers", () => {
  const local = (day: number, h: number, m: number, s = 0) => new Date(2026, 11, day, h, m, s).getTime();

  it("extracts earliest start and latest end across a process run", () => {
    expect(
      runTimeRange([
        { type: "thought", text: "plan", startedMs: 1000 },
        tool("read", { startedMs: 1500, endedMs: 2200 }),
        tool("execute", { startedMs: 2300, endedMs: 5000 }),
      ]),
    ).toEqual({ startMs: 1000, endMs: 5000 });
    expect(runTimeRange([tool("read")])).toBeNull();
    expect(runTimeRange([tool("read", { endedMs: 3000 })])).toEqual({ startMs: 3000, endMs: 3000 });
  });

  it("emits mid-turn time-gap and midnight dividers and stays stable across partial history windows", () => {
    const entries: AgentEntry[] = [
      user("migrate", { sentMs: local(22, 23, 24), doneMs: local(23, 2, 40) }),
      tool("read", { id: "t1", startedMs: local(22, 23, 24, 5), endedMs: local(22, 23, 24, 20) }),
      tool("execute", { id: "t2", startedMs: local(22, 23, 24, 21), endedMs: local(22, 23, 24, 25) }),
      { type: "agent", text: "early update", sentMs: local(22, 23, 24, 30) },
      tool("execute", { id: "t3", startedMs: local(22, 23, 25, 0), endedMs: local(22, 23, 44, 0) }),
      tool("read", { id: "t4", startedMs: local(22, 23, 44, 2), endedMs: local(22, 23, 44, 10) }),
      { type: "agent", text: "after 20m gap", sentMs: local(22, 23, 44, 15) },
      tool("execute", { id: "t5", startedMs: local(22, 23, 55, 0), endedMs: local(23, 0, 2, 0) }),
      { type: "agent", text: "crossed midnight (short gap)", sentMs: local(23, 0, 2, 5) },
      user("follow up", { sentMs: local(23, 9, 0), doneMs: local(23, 9, 1) }),
      { type: "agent", text: "quick answer", sentMs: local(23, 9, 0, 30) },
    ];
    const fullRows = conversationRows(entries, 0, true);
    const full = computeTimeDividers(entries, fullRows, true);
    expect([...full.entries()]).toEqual([
      [6, { atMs: local(22, 23, 44, 15), prevMs: local(22, 23, 24) }],
      [8, { atMs: local(23, 0, 2, 5), prevMs: local(22, 23, 44, 15) }],
    ]);

    // Prepending earlier history must not shift dividers for tail rows.
    const tailRows = conversationRows(entries, 6, true);
    const tail = computeTimeDividers(entries, tailRows, true);
    expect([...tail.entries()]).toEqual([...full.entries()]);
  });

  it("still emits dividers on legacy conversations whose agent entries lack sentMs", () => {
    const entries: AgentEntry[] = [
      user("legacy", { sentMs: local(22, 10, 0), doneMs: local(22, 10, 30) }),
      tool("read", { id: "t1", startedMs: local(22, 10, 0, 5), endedMs: local(22, 10, 1, 0) }),
      { type: "agent", text: "no timestamp saved" },
      tool("execute", { id: "t2", startedMs: local(22, 10, 22, 0), endedMs: local(22, 10, 25, 0) }),
    ];
    const rows = conversationRows(entries, 0, true);
    const dividers = computeTimeDividers(entries, rows, true);
    expect([...dividers.keys()]).toEqual([3]);
  });

  it("finds the latest activity timestamp within the current turn", () => {
    const entries: AgentEntry[] = [
      user("turn 1", { sentMs: 100, doneMs: 500 }),
      { type: "agent", text: "old", sentMs: 450 },
      user("turn 2", { sentMs: 1000, doneMs: null }),
      tool("execute", { startedMs: 1200, endedMs: 1800 }),
      { type: "agent", text: "progress", sentMs: 2500 },
      tool("execute", { startedMs: 3100, endedMs: null }),
    ];
    expect(lastTurnActivityMs(entries, 2)).toBe(3100);
    expect(lastTurnActivityMs(entries.slice(0, 3), 2)).toBeNull();
  });
});
