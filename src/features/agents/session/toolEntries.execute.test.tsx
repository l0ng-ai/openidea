import type { AgentEntry, AgentTask } from "@/bindings";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgents } from "../store";
import { ToolEntry } from "./toolEntries";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "t1",
    title: "Test task",
    provider: "codex",
    cwd: "C:\\repo",
    status: "idle",
    isolation: "local",
    branch: "main",
    base: "main",
    error: null,
    createdMs: 1,
    updatedMs: 1,
    config: [],
    queue: [],
    ...overrides,
  } as AgentTask;
}

const RAW = `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command 'git status --short'`;

const executeEntry = (
  overrides: Partial<Extract<AgentEntry, { type: "tool" }>> = {},
): Extract<AgentEntry, { type: "tool" }> => ({
  type: "tool",
  id: "call-1",
  kind: "execute",
  title: "git status --short",
  status: "completed",
  locations: [],
  diffs: [],
  output: null,
  command: "git status --short",
  rawCommand: RAW,
  ...overrides,
});

beforeEach(() => {
  useAgents.setState({ changes: new Map(), providers: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("execute card command", () => {
  it("shows the unwrapped command, and copies and tooltips the raw line", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText }, userAgent: navigator.userAgent });
    render(<ToolEntry task={makeTask()} entry={executeEntry()} />);

    const header = screen.getByTitle(RAW);
    expect(header.textContent).toBe("git status --short");

    fireEvent.click(screen.getByRole("button", { name: "Copy Command" }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(RAW));
  });

  it("falls back to the command for rows saved before rawCommand existed", () => {
    const entry = executeEntry({ rawCommand: null });
    render(<ToolEntry task={makeTask()} entry={entry} />);
    expect(screen.getByTitle("git status --short").textContent).toBe("git status --short");
  });

  it("leaves another kind of tool card titled by the agent", () => {
    const entry = executeEntry({ kind: "read", title: "Read Cargo.toml", command: null, rawCommand: null });
    render(<ToolEntry task={makeTask()} entry={entry} />);
    expect(screen.getByText("Read Cargo.toml")).toBeTruthy();
    expect(screen.queryByTitle(/pwsh\.exe/)).toBeNull();
  });
});
