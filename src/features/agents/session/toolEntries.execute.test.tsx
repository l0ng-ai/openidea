import type { AgentEntry, AgentTask } from "@/bindings";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provideEditorService } from "@/workbench/contributions";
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

describe("Claude Code worktree tool call paths", () => {
  it("opens quiet Read links inside a Claude worktree without doubling the prefix", () => {
    const openFile = vi.fn().mockResolvedValue(undefined);
    provideEditorService({ openFile } as never);
    const wtTask = makeTask({
      provider: "claude",
      cwd: "/repo/.claude/worktrees/agent-ae25bd8706bde6c50",
      projectRoot: "/repo",
      branch: "worktree-agent-ae25bd8706bde6c50",
    });
    const entry = executeEntry({
      kind: "read",
      title: "Read .claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
      locations: [".claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py"],
      command: null,
      rawCommand: null,
    });
    render(<ToolEntry task={wtTask} entry={entry} />);
    const link = screen.getByRole("button", { name: "tests/test_web_x.py" });
    fireEvent.click(link);
    expect(openFile).toHaveBeenCalledWith(
      "/repo/.claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
      expect.objectContaining({ focus: true }),
    );
  });

  it("opens Windows EditCards and SearchOutput paths against the Claude worktree", () => {
    const openFile = vi.fn().mockResolvedValue(undefined);
    provideEditorService({ openFile } as never);
    const winTask = makeTask({ provider: "claude", cwd: "C:\\repo", projectRoot: "C:\\repo" });
    const editEntry = executeEntry({
      kind: "edit",
      title: "Edit .claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py",
      locations: [".claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py"],
      diffs: [
        {
          path: ".claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py",
          added: 2,
          removed: 1,
          preview: null,
        },
      ],
      command: null,
      rawCommand: null,
    });
    const { unmount } = render(<ToolEntry task={winTask} entry={editEntry} />);
    expect(screen.getByText("wt:agent-ae25bd87/tests")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "test_web_x.py" }));
    expect(openFile).toHaveBeenCalledWith(
      "C:\\repo\\.claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py",
      expect.objectContaining({ focus: true }),
    );
    unmount();

    openFile.mockClear();
    const searchEntry = executeEntry({
      kind: "search",
      status: "running",
      title: 'grep "test_a" .claude/worktrees/agent-ae25bd8706bde6c50',
      locations: ["/repo/.claude/worktrees/agent-ae25bd8706bde6c50"],
      output: "tests/test_web_x.py:12:def test_a():\ntests/test_web_x.py:24:    assert True\n",
      command: null,
      rawCommand: null,
    });
    const posixTask = makeTask({ provider: "claude", cwd: "/repo", projectRoot: "/repo" });
    const { unmount: unmountSearch } = render(<ToolEntry task={posixTask} entry={searchEntry} />);
    fireEvent.click(screen.getByRole("button", { name: /test_web_x\.py:12/ }));
    expect(openFile).toHaveBeenCalledWith(
      "/repo/.claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
      expect.objectContaining({ focus: true, selection: { line: 12, col: 0 } }),
    );
    unmountSearch();

    // Windows drive-letter search matches also parse cleanly and open the worktree file.
    openFile.mockClear();
    const winSearch = executeEntry({
      kind: "search",
      status: "running",
      title: 'grep "test_a" .claude\\worktrees\\agent-ae25bd8706bde6c50',
      locations: ["C:\\repo\\.claude\\worktrees\\agent-ae25bd8706bde6c50"],
      output:
        "C:\\repo\\.claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py:19:def test_a():\n" +
        "C:\\repo\\.claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py:25:    assert True\n",
      command: null,
      rawCommand: null,
    });
    const { unmount: unmountWin } = render(<ToolEntry task={winTask} entry={winSearch} />);
    fireEvent.click(screen.getByRole("button", { name: /test_web_x\.py:19/ }));
    expect(openFile).toHaveBeenCalledWith(
      "C:\\repo\\.claude\\worktrees\\agent-ae25bd8706bde6c50\\tests\\test_web_x.py",
      expect.objectContaining({ focus: true, selection: { line: 19, col: 0 } }),
    );
    unmountWin();

    // Subdirectory-scoped Grep inside a Claude worktree resolves matches relative to the searched directory
    // (including nested subdirectories with the same name like `tests/tests/test_web_x.py`).
    openFile.mockClear();
    const subSearch = executeEntry({
      kind: "search",
      status: "running",
      title: 'grep "test_a" .claude/worktrees/agent-ae25bd8706bde6c50/tests',
      locations: ["/repo/.claude/worktrees/agent-ae25bd8706bde6c50/tests"],
      output: "test_web_x.py:31:def test_a():\ntests/nested.py:32:    pass\n",
      command: null,
      rawCommand: null,
    });
    render(<ToolEntry task={posixTask} entry={subSearch} />);
    fireEvent.click(screen.getByRole("button", { name: /test_web_x\.py:31/ }));
    expect(openFile).toHaveBeenCalledWith(
      "/repo/.claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
      expect.objectContaining({ focus: true, selection: { line: 31, col: 0 } }),
    );
    openFile.mockClear();
    fireEvent.click(screen.getByRole("button", { name: /nested\.py:32/ }));
    expect(openFile).toHaveBeenCalledWith(
      "/repo/.claude/worktrees/agent-ae25bd8706bde6c50/tests/tests/nested.py",
      expect.objectContaining({ focus: true, selection: { line: 32, col: 0 } }),
    );
  });
});
