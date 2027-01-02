import type { AgentEntry, AgentTask } from "@/bindings";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useAgents } from "../store";
import { conversationRows } from "./conversationRows";
import { ToolEntry } from "./toolEntries";

type Tool = Extract<AgentEntry, { type: "tool" }>;

const task = {
  id: "t1",
  cwd: "/repo",
  status: "idle",
  isolation: "local",
  config: [],
  queue: [],
} as unknown as AgentTask;

const compaction = (overrides: Partial<Tool> = {}): Tool => ({
  type: "tool",
  id: "compaction:1",
  kind: "other",
  title: "Compact conversation",
  status: "completed",
  locations: [],
  diffs: [],
  output: null,
  startedMs: 1_000,
  endedMs: 15_000,
  compaction: { preTokens: 120_000, postTokens: 32_000, stopped: false },
  ...overrides,
});

const show = (overrides?: Partial<Tool>) =>
  render(<ToolEntry task={task} entry={compaction(overrides)} />).container.textContent;

beforeEach(() => {
  useAgents.setState({ changes: new Map(), providers: [] });
});

describe("compaction row", () => {
  it("shows that it completed, the tokens before and after, and how long it took", () => {
    expect(show()).toBe("Conversation compacted120K → 32K tokens14s");
  });

  it("leaves out a duration without a known start", () => {
    expect(show({ startedMs: null })).toBe("Conversation compacted120K → 32K tokens");
  });

  it("leaves out the token change when only one count is known", () => {
    expect(show({ compaction: { preTokens: 120_000, postTokens: null, stopped: false } })).toBe(
      "Conversation compacted14s",
    );
    expect(show({ compaction: { preTokens: null, postTokens: 32_000, stopped: false } })).toBe(
      "Conversation compacted14s",
    );
  });

  it("spins only while it runs", () => {
    const { container, rerender } = render(
      <ToolEntry task={task} entry={compaction({ status: "running", endedMs: null })} />,
    );
    expect(container.textContent).toBe("Compacting conversation…");
    expect(container.querySelector('[class*="toolSpinner"]')).not.toBeNull();
    rerender(<ToolEntry task={task} entry={compaction()} />);
    expect(container.querySelector('[class*="toolSpinner"]')).toBeNull();
  });

  it("names a failure and a stop, without a token change", () => {
    const counts = { preTokens: 120_000, postTokens: 32_000 };
    expect(show({ status: "failed", compaction: { ...counts, stopped: false } })).toBe("Compaction failed14s");
    expect(show({ status: "failed", endedMs: null, compaction: { ...counts, stopped: true } })).toBe(
      "Compaction stopped",
    );
  });

  it("keeps the agent's summary in a fold", () => {
    const { container } = render(<ToolEntry task={task} entry={compaction({ output: "Fixed the lexer" })} />);
    expect(container.querySelector("details")?.open).toBe(false);
    expect(screen.queryByText("Fixed the lexer")).toBeNull();
    fireEvent.click(container.querySelector("summary")!);
    expect(screen.getByText("Fixed the lexer")).toBeTruthy();
  });

  it("stays out of the folded run of tool calls around it", () => {
    const read = (id: string): Tool => compaction({ id, kind: "read", title: `Read ${id}`, compaction: undefined });
    const rows = conversationRows([read("a"), read("b"), compaction(), read("c"), read("d")], 0);
    expect(rows.map((r) => (r.kind === "entry" ? r.entry : r.entries.length))).toEqual([2, compaction(), 2]);
  });

  it("shows a call saved before compactions were told apart as an ordinary tool call", () => {
    expect(show({ compaction: undefined })).toBe("Compact conversation");
  });
});
