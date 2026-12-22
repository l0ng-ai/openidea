import { expect, it } from "vitest";
import { finishedSubagents, type SubagentEntry } from "./model";

function entry(id: string, status: SubagentEntry["status"], endedMs: number | null): SubagentEntry {
  return {
    type: "subagent",
    id,
    status,
    endedMs,
    title: null,
    description: null,
    prompt: null,
    reply: null,
    activity: null,
    startedMs: null,
    tools: 0,
    error: null,
    cancellable: false,
  };
}

it("orders finished subagents by latest finish and then reverse feed position", () => {
  const first = entry("first", "done", 20);
  const entries = [
    first,
    entry("unknown", "done", null),
    entry("error", "failed", 20),
    entry("stopped", "cancelled", null),
    entry("busy", "running", null),
    entry("waiting", "needsInput", null),
  ];
  expect(finishedSubagents(entries).map((e) => e.id)).toEqual(["error", "first", "stopped", "unknown"]);
  first.endedMs = 30;
  expect(finishedSubagents(entries)[0]).toBe(first);
});
