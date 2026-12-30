import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChange, AgentChanges, AgentCommit, AgentRecordedChange, AgentTask } from "@/bindings";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { ContextMenuHost } from "@/ui";
import { provideEditorService } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  writeText: vi.fn(async () => undefined),
  openFile: vi.fn(async () => undefined),
  openInput: vi.fn(async () => undefined),
  closeInput: vi.fn(),
  reveal: vi.fn(),
  confirmAnswer: true,
  confirmed: [] as string[],
  lastConfirm: null as { title: string; focusCancel?: boolean; message?: unknown } | null,
  rolledBack: [] as Array<[string, string[] | null, string | null]>,
  accepted: [] as Array<[string, string[] | null]>,
  changes: [] as AgentChange[],
  changesByTask: new Map<string, AgentChange[]>(),
  grouped: { uncommitted: [], commits: [] } as AgentChanges,
  recorded: [] as AgentRecordedChange[],
}));

vi.mock("@/features/vcs/CombinedDiff", async () => {
  const React = await import("react");
  return {
    CombinedDiffView: ({
      files,
      toolbarEnd,
      handle,
      tabKey,
    }: {
      files?: { content: React.ReactNode };
      toolbarEnd?: React.ReactNode;
      handle?: React.Ref<{ reveal(key: string): void }>;
      tabKey: string;
    }) => {
      React.useImperativeHandle(handle, () => ({ reveal: mocks.reveal }));
      return (
        <div data-testid="combined-diff-mock" data-tab-key={tabKey}>
          {toolbarEnd}
          {files?.content}
        </div>
      );
    },
  };
});

vi.mock("@/platform/clipboard", () => ({
  writeClipboardText: mocks.writeText,
}));

vi.mock("@/workbench/messages", () => ({
  confirm: vi.fn(async (opts: { title: string; focusCancel?: boolean; message?: unknown }) => {
    mocks.confirmed.push(opts.title);
    mocks.lastConfirm = opts;
    return mocks.confirmAnswer;
  }),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: vi.fn(async (promise: unknown) => {
      const res = await (promise as Promise<{ status: "ok"; data: unknown }>);
      return res.data;
    }),
    onIdeEvent: vi.fn(() => () => {}),
    commands: {
      ...real.commands,
      agentChanges: vi.fn(async (taskId: string) => ({
        status: "ok",
        data: mocks.changesByTask.get(taskId) ?? mocks.changes,
      })),
      agentGroupedChanges: vi.fn(async () => ({ status: "ok", data: mocks.grouped })),
      agentRecordedChanges: vi.fn(async () => ({ status: "ok", data: mocks.recorded })),
      agentRollbackChanges: vi.fn(async (task: string, paths: string[] | null, view: string | null) => {
        mocks.rolledBack.push([task, paths, view]);
        return { status: "ok", data: null };
      }),
      agentAcceptChanges: vi.fn(async (task: string, paths: string[] | null) => {
        mocks.accepted.push([task, paths]);
        return { status: "ok", data: { applied: [], skipped: [] } };
      }),
      agentBaseText: vi.fn(async () => ({ status: "ok", data: "" })),
      vcsBranchInfo: vi.fn(async () => ({ status: "ok", data: { head: "main" } })),
      vcsOpenExternalLog: vi.fn(async () => ({ status: "ok", data: null })),
    },
  };
});

import { setChangesOptions } from "./changesOptions";
import { loadSide } from "@/features/vcs/diffInput";
import { focusedDiffSource } from "@/features/vcs/diffSource";
import { commands } from "@/platform/ipc";
import { addAgentDiffComment, resetAgentDiffComments, taskDiffComments } from "./diffReviewComments";
import { CHANGES_KIND, changesKey } from "./model";
import { ChangesTab, ComparisonChangesView } from "./session/ChangesTab";
import { SessionHeader } from "./session/SessionHeader";
import { composerDraft, useAgents } from "./store";
import { confirm } from "@/workbench/messages";

const makeTask = (overrides: Partial<AgentTask> = {}): AgentTask => ({
  id: "task-1",
  projectRoot: "/repo",
  title: "Review task",
  provider: "claude",
  model: "claude-sonnet-4",
  status: "ready",
  isolation: "local",
  cwd: "/repo",
  branch: null,
  base: "main",
  baseCommit: "1111111",
  error: null,
  createdMs: 1,
  updatedMs: 2,
  expiredCheckpoints: null,
  config: [],
  commands: [],
  usage: null,
  queue: [],
  capabilities: {},
  resetsMs: null,
  retry: null,
  background: [],
  mcpOverrides: {},
  skillOverrides: {},
  stats: { compressions: 0 },
  interrupted: null,
  unread: false,
  recoveryWindowMins: null,
  applied: false,
  remote: null,
  ...overrides,
});

const makeChange = (relPath: string, kind: AgentChange["kind"] = "modified"): AgentChange => ({
  path: `/repo/${relPath}`,
  relPath,
  kind,
  added: 3,
  removed: 1,
  oldPath: null,
  repo: null,
});

beforeEach(() => {
  provideEditorService({
    openFile: mocks.openFile,
    openInput: mocks.openInput,
    closeInput: mocks.closeInput,
  } as never);
  useProject.setState({ project: { name: "repo", root: "/repo", trusted: true, isGit: true, settings: {} } as never });
  usePlatform.setState({ os: "linux" });
  setChangesOptions({ scope: "task", groupByCommit: false });
  mocks.writeText.mockClear();
  mocks.openFile.mockClear();
  mocks.openInput.mockClear();
  mocks.reveal.mockClear();
  mocks.confirmed = [];
  mocks.lastConfirm = null;
  mocks.confirmAnswer = true;
  mocks.rolledBack = [];
  mocks.accepted = [];
  mocks.changes = [makeChange("src/service.ts", "modified"), makeChange("src/legacy.ts", "deleted")];
  mocks.changesByTask.clear();
  mocks.grouped = { uncommitted: [], commits: [] };
  resetAgentDiffComments();
  mocks.recorded = [];
  useAgents.setState({
    loaded: true,
    tasks: new Map([["task-1", makeTask()]]),
    changes: new Map([["task-1", mocks.changes]]),
    groupedChanges: new Map(),
    recordedChanges: new Map(),
    turnChanges: new Map(),
    entries: new Map(),
  });
});

describe("ChangesTab file tree context menu and copy/jump shortcuts (#10708)", () => {
  const renderTab = () =>
    render(
      <>
        <ChangesTab input={{ kind: CHANGES_KIND, key: changesKey("task-1"), data: { task: "task-1" } }} />
        <ContextMenuHost />
      </>,
    );

  it("opens a context menu on changed files with Show Diff, Jump to Source, Copy Path, Copy File Name, and Rollback", async () => {
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const row = within(tree).getByText("service.ts").closest('[role="treeitem"]')!;

    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Show Diff/ })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: /Jump to Source/ })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Copy Path" })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Copy File Name" })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Rollback…" })).toBeEnabled();
    expect(within(menu).queryByRole("menuitem", { name: "Accept Changes…" })).toBeNull();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy File Name" }));
    expect(mocks.writeText).toHaveBeenCalledWith("service.ts");

    fireEvent.contextMenu(row);
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Copy Path" }));
    expect(mocks.writeText).toHaveBeenCalledWith("/repo/src/service.ts");

    fireEvent.contextMenu(row);
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /Jump to Source/ }));
    expect(mocks.openFile).toHaveBeenCalledWith("/repo/src/service.ts", { focus: true });

    fireEvent.contextMenu(row);
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Rollback…" }));
    await waitFor(() => expect(mocks.rolledBack).toEqual([["task-1", ["src/service.ts"], "sinceStart"]]));
  });

  it("disables Jump to Source for deleted files and offers Accept Changes for worktree tasks", async () => {
    useAgents.setState({
      tasks: new Map([["task-1", makeTask({ isolation: "worktree", branch: "agent/task-1" })]]),
    });
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const deletedRow = within(tree).getByText("legacy.ts").closest('[role="treeitem"]')!;

    fireEvent.contextMenu(deletedRow);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Jump to Source/ })).toHaveAttribute("aria-disabled", "true");
    expect(within(menu).getByRole("menuitem", { name: "Accept Changes…" })).toBeEnabled();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Accept Changes…" }));
    await waitFor(() => expect(mocks.accepted).toEqual([["task-1", ["src/legacy.ts"]]]));
  });

  it.each(["linux", "windows", "macos"] as const)(
    "copies file name on Ctrl/Cmd+C and absolute path on Ctrl/Cmd+Shift+C on %s",
    async (os) => {
      usePlatform.setState({ os });
      const modifier = os === "macos" ? { metaKey: true } : { ctrlKey: true };
      renderTab();
      const tree = await screen.findByRole("tree", { name: "Changed files" });
      const row = within(tree).getByText("service.ts").closest('[role="treeitem"]')!;

      act(() => fireEvent.mouseDown(row));
      act(() => fireEvent.keyDown(row, { key: "c", code: "KeyC", ...modifier }));
      expect(mocks.writeText).toHaveBeenCalledWith("service.ts");

      act(() => fireEvent.keyDown(row, { key: "C", code: "KeyC", ...modifier, shiftKey: true }));
      expect(mocks.writeText).toHaveBeenCalledWith("/repo/src/service.ts");
    },
  );

  it("opens source on F4 for non-deleted files and ignores F4 on deleted files", async () => {
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const modRow = within(tree).getByText("service.ts").closest('[role="treeitem"]')!;
    const delRow = within(tree).getByText("legacy.ts").closest('[role="treeitem"]')!;

    act(() => fireEvent.mouseDown(modRow));
    act(() => fireEvent.keyDown(modRow, { key: "F4", code: "F4" }));
    expect(mocks.openFile).toHaveBeenCalledWith("/repo/src/service.ts", { focus: true });

    mocks.openFile.mockClear();
    act(() => fireEvent.mouseDown(delRow));
    act(() => fireEvent.keyDown(delRow, { key: "F4", code: "F4" }));
    expect(mocks.openFile).not.toHaveBeenCalled();
  });

  it("supports Copy Path/Name and Ctrl+C on committed files without offering Rollback", async () => {
    setChangesOptions({ scope: "task", groupByCommit: true });
    const commit: AgentCommit = {
      id: "a".repeat(40),
      shortId: "aaaaaaa",
      summary: "feat: commit change",
      message: "feat: commit change",
      timeMs: 1,
      parent: "b".repeat(40),
      files: [makeChange("src/committed.ts")],
    };
    mocks.grouped = { uncommitted: [makeChange("src/service.ts")], commits: [commit] };
    useAgents.setState({
      tasks: new Map([["task-1", makeTask({ isolation: "worktree", branch: "agent/task-1" })]]),
      groupedChanges: new Map([["task-1", mocks.grouped]]),
    });
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const commitRow = (await within(tree).findByText("feat: commit change")).closest("[data-row]")!;
    fireEvent.mouseDown(commitRow.querySelector("[data-tree-toggle]")!);
    const fileRow = (await within(tree).findByText("committed.ts")).closest('[role="treeitem"]')!;

    act(() => fireEvent.mouseDown(fileRow));
    act(() => fireEvent.keyDown(fileRow, { key: "c", code: "KeyC", ctrlKey: true }));
    expect(mocks.writeText).toHaveBeenCalledWith("committed.ts");

    fireEvent.contextMenu(fileRow);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Show Diff/ })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Copy File Name" })).toBeEnabled();
    expect(within(menu).queryByRole("menuitem", { name: "Rollback…" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Accept Changes…" })).toBeNull();
  });

  it("keeps View Before Task and Open File while adding Copy Path/Name on recorded edits", async () => {
    mocks.changes = [];
    mocks.recorded = [{ path: "/repo/src/auth.py", relPath: "src/auth.py", added: 5, removed: 1, hasBefore: true }];
    useAgents.setState({
      changes: new Map([["task-1", []]]),
      recordedChanges: new Map([["task-1", mocks.recorded]]),
    });
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const row = (await within(tree).findByText("auth.py")).closest('[role="treeitem"]')!;

    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "View Before Task" })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Open File" })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Copy Path" })).toBeEnabled();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy File Name" }));
    expect(mocks.writeText).toHaveBeenCalledWith("auth.py");
  });

  it("supports context menu and Ctrl+C in ComparisonChangesView matrix rows", async () => {
    const attempt = makeTask({ id: "att-1", isolation: "worktree", branch: "agent/att-1" });
    mocks.changes = [makeChange("src/compare.ts")];
    useAgents.setState({
      tasks: new Map([[attempt.id, attempt]]),
      changes: new Map([[attempt.id, mocks.changes]]),
    });
    render(
      <>
        <ComparisonChangesView batchId="b1" attempts={[attempt]} onAcceptOrSwap={vi.fn()} onUnaccept={vi.fn()} />
        <ContextMenuHost />
      </>,
    );
    const rowBtn = await screen.findByRole("button", { name: /compare\.ts/ });
    fireEvent.click(rowBtn);
    fireEvent.keyDown(rowBtn, { key: "c", code: "KeyC", ctrlKey: true });
    expect(mocks.writeText).toHaveBeenCalledWith("compare.ts");

    fireEvent.contextMenu(rowBtn);
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy Path" }));
    expect(mocks.writeText).toHaveBeenCalledWith("/repo/src/compare.ts");

    // F4 opens the selected matrix row's file
    fireEvent.keyDown(rowBtn, { key: "F4", code: "F4" });
    expect(mocks.openFile).toHaveBeenCalledWith("/repo/src/compare.ts", { focus: true });
  });

  it("does not jump the diff pane when right-clicking an unselected row in the tree", async () => {
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const row = within(tree).getByText("legacy.ts").closest('[role="treeitem"]')!;
    fireEvent.contextMenu(row);
    await screen.findByRole("menu");
    expect(mocks.reveal).not.toHaveBeenCalled();
  });

  it("copies all files in a multi-selection and on a group row, and honors expired/busy/turn rollback states", async () => {
    setChangesOptions({ scope: "turn", groupByCommit: false });
    const turnFiles = [makeChange("src/a.ts"), makeChange("src/b.ts")];
    mocks.changes = turnFiles;
    useAgents.setState({
      tasks: new Map([["task-1", makeTask()]]),
      changes: new Map([["task-1", turnFiles]]),
      turnChanges: new Map([["task-1", turnFiles]]),
    });
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const rowA = within(tree).getByText("a.ts").closest('[role="treeitem"]')!;
    const rowB = within(tree).getByText("b.ts").closest('[role="treeitem"]')!;

    act(() => fireEvent.mouseDown(rowA));
    act(() => fireEvent.mouseDown(rowB, { shiftKey: true }));
    act(() => fireEvent.keyDown(rowB, { key: "c", code: "KeyC", ctrlKey: true }));
    expect(mocks.writeText).toHaveBeenCalledWith("a.ts\nb.ts");

    act(() => fireEvent.keyDown(rowB, { key: "C", code: "KeyC", ctrlKey: true, shiftKey: true }));
    expect(mocks.writeText).toHaveBeenCalledWith("/repo/src/a.ts\n/repo/src/b.ts");

    fireEvent.contextMenu(rowB);
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Rollback…" }));
    await waitFor(() => expect(mocks.rolledBack).toEqual([["task-1", ["src/a.ts", "src/b.ts"], "lastTurn"]]));

    // When task is running, Rollback in context menu is disabled
    act(() =>
      useAgents.setState({
        tasks: new Map([["task-1", makeTask({ status: "running" })]]),
      }),
    );
    fireEvent.contextMenu(rowA);
    expect(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Rollback…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("disables Jump to Source and ignores F4 in ComparisonChangesView when the resolved fallback attempt deleted the file", async () => {
    const att1 = makeTask({ id: "att-1", isolation: "worktree", branch: "agent/att-1", cwd: "/wt/1" });
    const att2 = makeTask({ id: "att-2", isolation: "worktree", branch: "agent/att-2", cwd: "/wt/2" });
    const deletedInAtt1: AgentChange = {
      path: "/wt/1/src/gone.ts",
      relPath: "src/gone.ts",
      kind: "deleted",
      added: 0,
      removed: 5,
      oldPath: null,
      repo: null,
    };
    mocks.changesByTask.set(att1.id, [deletedInAtt1]);
    mocks.changesByTask.set(att2.id, []);
    useAgents.setState({
      tasks: new Map([
        [att1.id, att1],
        [att2.id, att2],
      ]),
      changes: new Map([
        [att1.id, [deletedInAtt1]],
        [att2.id, []],
      ]),
    });
    render(
      <>
        <ComparisonChangesView
          batchId="b2"
          attempts={[att1, att2]}
          focusTaskId="att-2"
          onAcceptOrSwap={vi.fn()}
          onUnaccept={vi.fn()}
        />
        <ContextMenuHost />
      </>,
    );
    const rowBtn = await screen.findByRole("button", { name: /gone\.ts/ });
    fireEvent.click(rowBtn);
    fireEvent.keyDown(rowBtn, { key: "F4", code: "F4" });
    expect(mocks.openFile).not.toHaveBeenCalled();

    fireEvent.contextMenu(rowBtn);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Jump to Source/ })).toHaveAttribute("aria-disabled", "true");
  });

  it("registers a DiffSource on the Changed files tree for vcs.showDiff / Show Diff in New Window", async () => {
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const row = within(tree).getByText("service.ts").closest<HTMLElement>('[role="treeitem"]')!;
    act(() => {
      fireEvent.mouseDown(row);
      row.focus();
    });
    const source = focusedDiffSource(row);
    expect(source).not.toBeNull();
    const diffData = await source!.diff?.();
    expect(diffData?.path).toBe("/repo/src/service.ts");
  });

  const groupedTask = (grouped: AgentChanges) => {
    setChangesOptions({ scope: "task", groupByCommit: true });
    mocks.grouped = grouped;
    useAgents.setState({
      tasks: new Map([["task-1", makeTask({ isolation: "worktree", branch: "agent/task-1" })]]),
      groupedChanges: new Map([["task-1", grouped]]),
    });
  };

  it("groups files changed before the task against what the backend rolls them back to", async () => {
    const moved = { ...makeChange("src/moved.ts", "renamed"), oldPath: "src/old.ts" };
    groupedTask({
      uncommitted: [makeChange("src/clean.ts"), moved, makeChange("src/service.ts")],
      commits: [],
      fromStart: ["src/moved.ts", "src/service.ts"],
    });
    const base = vi.mocked(commands.agentBaseText);
    base.mockImplementation(async (_task, path) => ({ status: "ok", data: `start of ${path}` }));
    try {
      renderTab();
      const tree = await screen.findByRole("tree", { name: "Changed files" });
      const row = (await within(tree).findByText("service.ts")).closest<HTMLElement>('[role="treeitem"]')!;
      act(() => {
        fireEvent.mouseDown(row);
        row.focus();
      });
      const diff = (await focusedDiffSource(row)!.diff!())!;
      expect(await loadSide(diff.path, diff.left)).toBe("start of /repo/src/service.ts");
      expect(base).toHaveBeenLastCalledWith("task-1", "/repo/src/service.ts", "group");
      const [clean, renamed] = diff.chain!;
      expect(clean!.left).toMatchObject({ type: "rev", rev: "HEAD" });
      expect(await loadSide(renamed!.path, renamed!.left)).toBe("start of /repo/src/moved.ts");
    } finally {
      base.mockImplementation(async () => ({ status: "ok", data: "" }));
    }
  });

  it("names another same-checkout task on rollback and focuses Cancel; not a different worktree", async () => {
    const peer = makeTask({ id: "task-2", title: "Peer task", cwd: "/repo" });
    const worktreePeer = makeTask({
      id: "task-wt",
      title: "Separate worktree",
      cwd: "/repo/.openidea/worktrees/wt",
      isolation: "worktree",
    });
    mocks.changesByTask.set("task-2", [makeChange("src/service.ts")]);
    mocks.changesByTask.set("task-wt", [makeChange("src/service.ts")]);
    useAgents.setState({
      tasks: new Map([
        ["task-1", makeTask()],
        ["task-2", peer],
        ["task-wt", worktreePeer],
      ]),
      changes: new Map([["task-1", mocks.changes]]),
      groupedChanges: new Map(),
      recordedChanges: new Map(),
      turnChanges: new Map(),
      entries: new Map(),
    });
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const row = within(tree).getByText("service.ts").closest('[role="treeitem"]')!;
    fireEvent.contextMenu(row);
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Rollback…" }));
    await waitFor(() => expect(vi.mocked(confirm)).toHaveBeenCalled());
    const opts = vi.mocked(confirm).mock.lastCall![0];
    expect(opts.focusCancel).toBe(true);
    const { container, unmount } = render(<>{opts.message}</>);
    expect(container.textContent).toContain("Peer task");
    expect(container.textContent).not.toContain("Separate worktree");
    unmount();
  });

  it("warns before a grouped rollback that drops edits from before the task", async () => {
    groupedTask({
      uncommitted: [makeChange("src/legacy.ts"), makeChange("src/service.ts")],
      commits: [],
      dropsEarlierEdits: ["src/service.ts"],
    });
    renderTab();
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const rollBack = async (name: string) => {
      const row = (await within(tree).findByText(name)).closest('[role="treeitem"]')!;
      fireEvent.contextMenu(row);
      fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Rollback…" }));
      await waitFor(() => expect(mocks.rolledBack).toHaveLength(1));
      mocks.rolledBack = [];
      const { container, unmount } = render(<>{vi.mocked(confirm).mock.lastCall![0].message}</>);
      const text = container.textContent;
      unmount();
      return text;
    };
    const kept = "Uncommitted edits from before the task are kept.";
    const lost = "Edits from before the task that the last commit doesn't have are lost too: src/service.ts.";
    const dropping = await rollBack("service.ts");
    expect(dropping).toContain(lost);
    expect(dropping).not.toContain(kept);
    const keeping = await rollBack("legacy.ts");
    expect(keeping).toContain(kept);
    expect(keeping).not.toContain("are lost too");
  });

  it("shows comment count badges on tree rows and sends or discards queued comments from the toolbar (#8979)", async () => {
    renderTab();
    expect(screen.queryByRole("button", { name: /Send .* comment/ })).toBeNull();

    act(() => {
      addAgentDiffComment({
        taskId: "task-1",
        path: "/repo/src/service.ts",
        side: "right",
        start: 3,
        end: 5,
        body: "Handle empty response",
        onBase: false,
        commit: null,
      });
      addAgentDiffComment({
        taskId: "task-1",
        path: "/repo/src/legacy.ts",
        side: "right",
        start: 0,
        end: 0,
        body: "Confirm no callers remain",
        onBase: true,
        commit: null,
      });
    });

    const sendBtn = await screen.findByRole("button", { name: "Send 2 comments" });
    const tree = screen.getByRole("tree", { name: "Changed files" });
    expect(within(tree).getAllByTitle("1 comment")).toHaveLength(2);

    fireEvent.click(sendBtn);
    await waitFor(() => expect(taskDiffComments("task-1")).toHaveLength(0));
    expect(screen.queryByRole("button", { name: /Send .* comment/ })).toBeNull();
    const draft = composerDraft("task-1");
    expect(draft.text).toContain("@src/service.ts:4-6 Handle empty response");
    expect(draft.text).toContain("@src/legacy.ts:1 (before) Confirm no callers remain");
    expect(draft.files.map((f) => f.rel)).toEqual(["src/service.ts", "src/legacy.ts"]);

    // Queue one more comment and test Discard Comments confirmation.
    act(() => {
      addAgentDiffComment({
        taskId: "task-1",
        path: "/repo/src/service.ts",
        side: "right",
        start: 1,
        end: 1,
        body: "Temporary note",
        onBase: false,
        commit: null,
      });
    });
    const discardBtn = await screen.findByRole("button", { name: "Discard Comments" });
    fireEvent.click(discardBtn);
    await waitFor(() => expect(taskDiffComments("task-1")).toHaveLength(0));
    expect(mocks.confirmed).toContain("Discard Comments");
  });

  it("shows an imported Claude worktree's own read-only branch, Worktree chip, commit grouping, and external log registration without write actions", async () => {
    const wtRoot = "/repo/.claude/worktrees/agent-ae25bd8706bde6c50";
    const wtTask = makeTask({
      id: "claude-wt",
      isolation: "local",
      cwd: wtRoot,
      projectRoot: "/repo",
      branch: "worktree-agent-ae25bd8706bde6c50",
      base: "main",
    });
    const wtChange: AgentChange = {
      path: `${wtRoot}/tests/test_web_x.py`,
      relPath: "tests/test_web_x.py",
      kind: "modified",
      added: 4,
      removed: 1,
      oldPath: null,
      repo: null,
      readOnly: true,
    };
    mocks.grouped = { uncommitted: [wtChange], commits: [] };
    setChangesOptions({ scope: "task", groupByCommit: true });
    useAgents.setState({
      tasks: new Map([[wtTask.id, wtTask]]),
      groupedChanges: new Map([[wtTask.id, mocks.grouped]]),
      changes: new Map([[wtTask.id, [wtChange]]]),
    });

    const openLog = vi.mocked(commands.vcsOpenExternalLog);
    openLog.mockClear();

    render(
      <>
        <SessionHeader task={wtTask} entries={[]} head="main" onFocusComposer={vi.fn()} />
        <ChangesTab input={{ kind: CHANGES_KIND, key: changesKey(wtTask.id), data: { task: wtTask.id } }} />
      </>,
    );

    const header = screen.getByTestId("session-header");
    expect(within(header).getByText("worktree-agent-ae25bd8706bde6c50")).toBeTruthy();
    expect(within(header).getByRole("button", { name: "Worktree" })).toBeTruthy();
    expect(within(header).queryByText("main")).toBeNull();
    // External worktree branch is read-only (no interactive checkout picker in the header).
    expect(within(header).queryByRole("combobox", { name: "Branch" })).toBeNull();

    // Imported external worktrees register their own repo for diffs and omit Accept / Rollback when all rows are read-only.
    await waitFor(() => expect(openLog).toHaveBeenCalledWith(wtRoot));
    expect(screen.queryByRole("button", { name: /Accept/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Rollback/i })).toBeNull();
  });

  it("shows Rollback only for turn-edited changes on an external worktree task while keeping pre-existing changes read-only", async () => {
    const wtRoot = "/repo/.claude/worktrees/agent-ae25bd8706bde6c50";
    const wtTask = makeTask({
      id: "claude-wt-mixed",
      isolation: "local",
      cwd: wtRoot,
      projectRoot: "/repo",
      branch: "worktree-agent-ae25bd8706bde6c50",
      base: "main",
    });
    const preexisting: AgentChange = {
      path: `${wtRoot}/tests/already.py`,
      relPath: "tests/already.py",
      kind: "modified",
      added: 3,
      removed: 0,
      oldPath: null,
      repo: null,
      readOnly: true,
    };
    const turnEdited: AgentChange = {
      path: `${wtRoot}/tests/turn_edit.py`,
      relPath: "tests/turn_edit.py",
      kind: "modified",
      added: 1,
      removed: 1,
      oldPath: null,
      repo: null,
      readOnly: false,
    };
    mocks.changes = [preexisting, turnEdited];
    mocks.rolledBack = [];
    setChangesOptions({ scope: "task", groupByCommit: false });
    useAgents.setState({
      tasks: new Map([[wtTask.id, wtTask]]),
      changes: new Map([[wtTask.id, [preexisting, turnEdited]]]),
    });

    render(
      <>
        <ChangesTab input={{ kind: CHANGES_KIND, key: changesKey(wtTask.id), data: { task: wtTask.id } }} />
        <ContextMenuHost />
      </>,
    );
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const preexistingRow = within(tree).getByText("already.py").closest('[role="treeitem"]')!;
    const turnEditedRow = within(tree).getByText("turn_edit.py").closest('[role="treeitem"]')!;

    fireEvent.contextMenu(preexistingRow);
    const readOnlyMenu = await screen.findByRole("menu");
    expect(within(readOnlyMenu).queryByRole("menuitem", { name: "Rollback…" })).toBeNull();

    fireEvent.contextMenu(turnEditedRow);
    const editableMenu = await screen.findByRole("menu");
    const rowRollback = within(editableMenu).getByRole("menuitem", { name: "Rollback…" });
    expect(rowRollback).toBeEnabled();
    fireEvent.click(rowRollback);
    await waitFor(() => expect(mocks.rolledBack).toEqual([[wtTask.id, ["tests/turn_edit.py"], "sinceStart"]]));

    mocks.rolledBack = [];
    const toolbarRollback = screen.getByRole("button", { name: "Rollback All Changes…" });
    fireEvent.click(toolbarRollback);
    await waitFor(() => expect(mocks.rolledBack).toEqual([[wtTask.id, ["tests/turn_edit.py"], "sinceStart"]]));
  });

  it("groups a local session's nested Claude worktree changes under the compact worktree label without exposing rollback on them", async () => {
    const wtRoot = "/repo/.claude/worktrees/agent-ae25bd8706bde6c50";
    const nestedChange: AgentChange = {
      path: `${wtRoot}/tests/test_web_x.py`,
      relPath: ".claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
      kind: "modified",
      added: 2,
      removed: 0,
      oldPath: null,
      repo: wtRoot,
    };
    mocks.changes = [nestedChange];
    const localTask = makeTask({ id: "task-nested", isolation: "local", cwd: "/repo", projectRoot: "/repo" });
    useAgents.setState({
      tasks: new Map([[localTask.id, localTask]]),
      changes: new Map([[localTask.id, [nestedChange]]]),
    });

    render(<ChangesTab input={{ kind: CHANGES_KIND, key: changesKey(localTask.id), data: { task: localTask.id } }} />);
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    expect(within(tree).getByText("wt:agent-ae25bd87")).toBeTruthy();
    expect(within(tree).getByText("test_web_x.py")).toBeTruthy();
    expect(within(tree).getByText("tests")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Rollback/i })).toBeNull();
  });

  it("limits Rollback All on mixed local and nested Claude worktree changes to main-checkout files only", async () => {
    const wtRoot = "/repo/.claude/worktrees/agent-ae25bd8706bde6c50";
    const mainChange: AgentChange = {
      path: "/repo/src/app.ts",
      relPath: "src/app.ts",
      kind: "modified",
      added: 1,
      removed: 0,
      oldPath: null,
      repo: "/repo",
    };
    const nestedChange: AgentChange = {
      path: `${wtRoot}/tests/test_web_x.py`,
      relPath: ".claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
      kind: "modified",
      added: 2,
      removed: 0,
      oldPath: null,
      repo: wtRoot,
    };
    mocks.changes = [mainChange, nestedChange];
    mocks.rolledBack = [];
    const localTask = makeTask({ id: "task-mixed", isolation: "local", cwd: "/repo", projectRoot: "/repo" });
    useAgents.setState({
      tasks: new Map([[localTask.id, localTask]]),
      changes: new Map([[localTask.id, [mainChange, nestedChange]]]),
    });

    render(<ChangesTab input={{ kind: CHANGES_KIND, key: changesKey(localTask.id), data: { task: localTask.id } }} />);
    await screen.findByRole("tree", { name: "Changed files" });
    const rollbackBtn = screen.getByRole("button", { name: "Rollback All Changes…" });
    fireEvent.click(rollbackBtn);
    await waitFor(() => expect(mocks.rolledBack).toEqual([["task-mixed", ["src/app.ts"], "sinceStart"]]));
  });

  it("keeps single-repo changes inside a multi-repo workspace flat while grouping legacy null-projectRoot worktree tasks", async () => {
    // Multi-repo parent folder editing only one nested repo stays flat (not wrapped in a repo row).
    const apiChange: AgentChange = {
      path: "/workspace/api/src/a.ts",
      relPath: "api/src/a.ts",
      kind: "modified",
      added: 1,
      removed: 0,
      oldPath: null,
      repo: "/workspace/api",
    };
    const wsTask = makeTask({ id: "ws-1", isolation: "local", cwd: "/workspace", projectRoot: "/workspace" });
    mocks.changes = [apiChange];
    useAgents.setState({
      tasks: new Map([[wsTask.id, wsTask]]),
      changes: new Map([[wsTask.id, [apiChange]]]),
    });
    const { unmount } = render(
      <ChangesTab input={{ kind: CHANGES_KIND, key: changesKey(wsTask.id), data: { task: wsTask.id } }} />,
    );
    const flatTree = await screen.findByRole("tree", { name: "Changed files" });
    expect(within(flatTree).queryByTitle("/workspace/api")).toBeNull();
    expect(within(flatTree).getByText("a.ts")).toBeTruthy();
    unmount();

    // Legacy persisted worktree task with projectRoot: null still falls back to window project.root.
    const wtRoot = "/repo/.claude/worktrees/agent-ae25bd8706bde6c50";
    const legacyTask = makeTask({
      id: "legacy-wt",
      isolation: "local",
      cwd: wtRoot,
      projectRoot: null,
      branch: "worktree-agent-ae25bd8706bde6c50",
    });
    const wtChange: AgentChange = {
      path: `${wtRoot}/tests/test_web_x.py`,
      relPath: "tests/test_web_x.py",
      kind: "modified",
      added: 1,
      removed: 0,
      oldPath: null,
      repo: null,
    };
    mocks.grouped = { uncommitted: [wtChange], commits: [] };
    setChangesOptions({ scope: "task", groupByCommit: true });
    useAgents.setState({
      loaded: true,
      tasks: new Map([[legacyTask.id, legacyTask]]),
      groupedChanges: new Map(),
      changes: new Map(),
    });
    const groupedSpy = vi.mocked(commands.agentGroupedChanges);
    groupedSpy.mockClear();
    const openLog = vi.mocked(commands.vcsOpenExternalLog);
    openLog.mockClear();

    render(
      <ChangesTab input={{ kind: CHANGES_KIND, key: changesKey(legacyTask.id), data: { task: legacyTask.id } }} />,
    );
    await waitFor(() => expect(groupedSpy).toHaveBeenCalledWith(legacyTask.id));
    await waitFor(() => expect(openLog).toHaveBeenCalledWith(wtRoot));
    expect(await screen.findByText("test_web_x.py")).toBeTruthy();
  });

  it("refetches grouped changes when backfilled task.branch flips a legacy external worktree into worktree mode", async () => {
    const wtRoot = "/worktrees/sibling-wt";
    const wtChange: AgentChange = {
      path: `${wtRoot}/src/app.ts`,
      relPath: "src/app.ts",
      kind: "modified",
      added: 3,
      removed: 1,
      oldPath: null,
      repo: null,
    };
    const siblingTask = makeTask({
      id: "sibling-wt-task",
      isolation: "local",
      cwd: wtRoot,
      projectRoot: "/repo",
      branch: null,
    });
    mocks.changes = [wtChange];
    mocks.grouped = { uncommitted: [wtChange], commits: [] };
    setChangesOptions({ scope: "task", groupByCommit: true });
    useAgents.setState({
      loaded: true,
      tasks: new Map([[siblingTask.id, siblingTask]]),
      changes: new Map(),
      groupedChanges: new Map(),
    });
    const groupedSpy = vi.mocked(commands.agentGroupedChanges);
    groupedSpy.mockClear();

    render(
      <ChangesTab input={{ kind: CHANGES_KIND, key: changesKey(siblingTask.id), data: { task: siblingTask.id } }} />,
    );
    expect(await screen.findByText("app.ts")).toBeTruthy();
    expect(groupedSpy).not.toHaveBeenCalled();

    // Simulate `backfill_external_worktree` emitting `task.branch` with the same status.
    act(() => {
      useAgents.setState((s) => ({
        tasks: new Map(s.tasks).set(siblingTask.id, { ...siblingTask, branch: "feature-sibling" }),
      }));
    });
    await waitFor(() => expect(groupedSpy).toHaveBeenCalledWith(siblingTask.id));
    expect(await screen.findByText("app.ts")).toBeTruthy();
  });
});
