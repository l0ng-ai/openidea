import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AgentChange, AgentEntry, AgentRecordedChange, AgentTask } from "@/bindings";
import { commands } from "@/platform/ipc";
import { readDiffSide } from "@/features/vcs/diffInput";
import { deriveRecordedChangesFromEntries } from "./recordedChanges";
import { ChangesTab } from "./session/ChangesTab";
import { SessionComposer } from "./session/SessionComposer";
import { useAgents } from "./store";
import { taskMenu } from "./taskActions";

vi.mock("@/features/vcs/CombinedDiff", () => ({
  CombinedDiffView: ({
    items,
    empty,
    toolbarStart,
    toolbarEnd,
    files,
  }: {
    items: Array<{ key: string; data: { path: string; left: { label: string } } }>;
    empty?: React.ReactNode;
    toolbarStart?: React.ReactNode;
    toolbarEnd?: React.ReactNode;
    files?: { content: React.ReactNode };
  }) => (
    <div data-testid="combined-diff">
      <div data-testid="toolbar-start">{toolbarStart}</div>
      <div data-testid="toolbar-end">{toolbarEnd}</div>
      <div data-testid="files-pane">{files?.content}</div>
      <div data-testid="diffs-pane">
        {items.length ? (
          items.map((item) => (
            <div key={item.key} data-testid={`diff-item:${item.data.path}`}>
              {item.data.left.label}
            </div>
          ))
        ) : (
          <div data-testid="empty-pane">{empty}</div>
        )}
      </div>
    </div>
  ),
}));

const openFileMock = vi.fn(async () => {});
const openInputMock = vi.fn(async () => {});

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    openFile: openFileMock,
    openInput: openInputMock,
    openTabs: () => [],
  }),
  maybeEditorService: () => ({
    openFile: openFileMock,
    openInput: openInputMock,
    openTabs: () => [],
  }),
  usePaneShown: () => true,
}));

function makeTask(patch: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "t1",
    projectRoot: "/repo",
    title: "Refactor auth",
    provider: "claude",
    model: null,
    status: "ready",
    isolation: "local",
    cwd: "/repo",
    branch: null,
    base: "main",
    baseCommit: "abc1234",
    error: null,
    createdMs: 100,
    updatedMs: 200,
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
    ...patch,
  };
}

afterEach(() => {
  cleanup();
  openFileMock.mockClear();
  openInputMock.mockClear();
  useAgents.setState({
    loaded: false,
    tasks: new Map(),
    entries: new Map(),
    changes: new Map(),
    recordedChanges: new Map(),
    groupedChanges: new Map(),
    turnChanges: new Map(),
  });
});

describe("deriveRecordedChangesFromEntries", () => {
  it("merges tool diffs, turn diffs, and edit locations while ignoring read tools and failed edits", () => {
    const entries: AgentEntry[] = [
      {
        type: "user",
        text: "update code",
        attachments: [],
        turnDiffs: [{ path: "/repo/script_out.py", added: 4, removed: 2 }],
      },
      {
        type: "tool",
        id: "r1",
        title: "Read",
        kind: "read",
        status: "completed",
        locations: ["/repo/readonly.py"],
        images: [],
        output: null,
        diffs: [],
      },
      {
        type: "tool",
        id: "e1",
        title: "Edit",
        kind: "edit",
        status: "completed",
        locations: ["/repo/src/a.py"],
        images: [],
        output: null,
        diffs: [{ path: "./src/a.py", added: 5, removed: 1 }],
      },
      {
        type: "tool",
        id: "e2",
        title: "Edit again",
        kind: "edit",
        status: "completed",
        locations: [],
        images: [],
        output: null,
        diffs: [{ path: "/repo/src/../src/a.py", added: 2, removed: 3 }],
      },
      {
        type: "tool",
        id: "e3",
        title: "Failed edit",
        kind: "edit",
        status: "failed",
        locations: ["/repo/readonly.py"],
        images: [],
        output: null,
        diffs: [{ path: "readonly.py", added: 9, removed: 9 }],
      },
      {
        type: "tool",
        id: "c1",
        title: "Create binary",
        kind: "create",
        status: "completed",
        locations: ["assets/logo.bin"],
        images: [],
        output: null,
        diffs: [],
      },
    ];

    expect(deriveRecordedChangesFromEntries(entries, "/repo")).toEqual([
      { path: "/repo/assets/logo.bin", relPath: "assets/logo.bin", added: 0, removed: 0, hasBefore: false },
      { path: "/repo/script_out.py", relPath: "script_out.py", added: 4, removed: 2, hasBefore: false },
      { path: "/repo/src/a.py", relPath: "src/a.py", added: 7, removed: 4, hasBefore: false },
    ]);
  });

  it("handles Windows drive casing, UNC paths, outside-cwd deduplication, and same-turn turnDiffs dedup", () => {
    const winEntries: AgentEntry[] = [
      {
        type: "user",
        text: "win",
        attachments: [],
        turnDiffs: [{ path: "c:\\repo\\src\\a.ts", added: 2, removed: 1 }],
      },
      {
        type: "tool",
        id: "t1",
        title: "Edit",
        kind: "edit",
        status: "completed",
        locations: [],
        images: [],
        output: null,
        diffs: [
          { path: "C:/repo/src/a.ts", added: 2, removed: 1 },
          { path: "../shared/util.ts", added: 3, removed: 0 },
          { path: "c:\\shared\\util.ts", added: 1, removed: 0 },
        ],
      },
    ];
    expect(deriveRecordedChangesFromEntries(winEntries, "C:\\repo")).toEqual([
      { path: "C:/shared/util.ts", relPath: "C:/shared/util.ts", added: 4, removed: 0, hasBefore: false },
      { path: "C:/repo/src/a.ts", relPath: "src/a.ts", added: 2, removed: 1, hasBefore: false },
    ]);

    const uncEntries: AgentEntry[] = [
      {
        type: "tool",
        id: "u1",
        title: "Edit UNC",
        kind: "edit",
        status: "completed",
        locations: [],
        images: [],
        output: null,
        diffs: [{ path: "src/app.ts", added: 1, removed: 0 }],
      },
    ];
    expect(deriveRecordedChangesFromEntries(uncEntries, "\\\\server\\share\\repo")).toEqual([
      { path: "//server/share/repo/src/app.ts", relPath: "src/app.ts", added: 1, removed: 0, hasBefore: false },
    ]);
  });
});

describe("recorded edits UI for committed and expired local tasks", () => {
  const recorded: AgentRecordedChange[] = [
    { path: "/repo/src/a.py", relPath: "src/a.py", added: 5, removed: 2, hasBefore: true },
    { path: "/repo/new.py", relPath: "new.py", added: 3, removed: 0, hasBefore: false },
  ];

  it("shows recorded edited files in ActivityBar when live changes are empty and disables rollback when checkpoints expired", () => {
    const task = makeTask({ expiredCheckpoints: { baseline: true, turns: 1 } });
    const onOpenChanges = vi.fn();
    useAgents.setState({
      tasks: new Map([[task.id, task]]),
      changes: new Map([[task.id, []]]),
      recordedChanges: new Map([[task.id, recorded]]),
    });

    render(
      <SessionComposer
        task={task}
        focusRequest={0}
        focusRoot={{ current: null }}
        entries={[]}
        changes={[]}
        recordedChanges={recorded}
        commits={[]}
        onOpenChanges={onOpenChanges}
        onOpenSubagent={() => {}}
      />,
    );

    const chip = screen.getByRole("button", { name: /2 edited files/ });
    expect(chip).toHaveTextContent("+8");
    expect(chip).toHaveTextContent("−2");
    expect(
      screen.getByRole("button", { name: "File rollback is unavailable because this checkpoint expired." }),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(onOpenChanges).toHaveBeenCalledOnce();

    // Expanding the drawer lists each file, exposes "View Before Task" only where available, and keeps rollback disabled.
    fireEvent.click(chip);
    expect(screen.getByRole("button", { name: /a\.py/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /new\.py/ })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "View Before Task" })).toHaveLength(1);

    // Clicking a file without a pre-task snapshot opens the file directly in the editor.
    fireEvent.click(screen.getByRole("button", { name: /new\.py/ }));
    expect(openFileMock).toHaveBeenCalledWith("/repo/new.py", { focus: true });
  });

  it("hides the edits of a local task until its next message", () => {
    const strip = (task: AgentTask, entries: AgentEntry[] | null, live: AgentChange[] = []) => (
      <SessionComposer
        task={task}
        focusRequest={0}
        focusRoot={{ current: null }}
        entries={entries}
        changes={live}
        recordedChanges={recorded}
        commits={[]}
        onOpenChanges={() => {}}
        onOpenSubagent={() => {}}
      />
    );
    const message = (text: string): AgentEntry => ({ type: "user", text, attachments: [] });
    const hide = () => screen.queryByRole("button", { name: "Hide Until the Next Message" });
    const task = makeTask({ id: "hide-edits" });
    const view = render(strip(makeTask({ id: "hide-edits", status: "running" }), [message("one")]));
    expect(hide()).toBeNull();

    view.rerender(strip(task, [message("one")]));
    fireEvent.click(hide()!);
    expect(screen.queryByRole("button", { name: /edited files/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();

    // Committing or editing the files, and opening the task again, keeps them hidden.
    view.rerender(strip(task, [message("one")], [{ ...recorded[0]!, status: "modified" } as unknown as AgentChange]));
    expect(screen.queryByRole("button", { name: /changed file/ })).toBeNull();
    view.unmount();
    const reopened = render(strip(task, null));
    expect(screen.queryByRole("button", { name: /edited files/ })).toBeNull();

    reopened.rerender(strip(task, [message("one"), message("two")]));
    expect(screen.getByRole("button", { name: /2 edited files/ })).toBeInTheDocument();

    // A worktree task's changes are accepted instead.
    reopened.rerender(strip(makeTask({ id: "hide-edits", isolation: "worktree" }), [message("one")]));
    expect(screen.getByRole("button", { name: /2 edited files/ })).toBeInTheDocument();
    expect(hide()).toBeNull();
  });

  it("renders recorded edits in ChangesTab with Before Task diffs and disabled rollback when live changes are empty", async () => {
    const task = makeTask({ expiredCheckpoints: { baseline: true, turns: 1 } });
    useAgents.setState({
      loaded: false,
      tasks: new Map([[task.id, task]]),
      changes: new Map([[task.id, []]]),
      recordedChanges: new Map([[task.id, recorded]]),
    });

    render(<ChangesTab input={{ kind: "agent-changes", key: "agent-changes:t1", data: { task: task.id } }} />);

    expect(screen.getByTestId("toolbar-start")).toHaveTextContent("Recorded edits");
    expect(screen.getByTestId("toolbar-start")).toHaveTextContent("+8");
    expect(screen.getByTestId("toolbar-start")).toHaveTextContent("−2");
    expect(screen.getByTestId("files-pane")).toHaveTextContent("a.py");
    expect(screen.getByTestId("files-pane")).toHaveTextContent("new.py");
    expect(await screen.findByTestId("diff-item:/repo/src/a.py")).toHaveTextContent("Before Task");
    expect(screen.queryByTestId("diff-item:/repo/new.py")).toBeNull();
    expect(
      screen.getByRole("button", { name: "File rollback is unavailable because this checkpoint expired." }),
    ).toBeDisabled();
  });

  it("keeps the file list visible in ChangesTab when all checkpoints expired and no pre-task snapshots remain", async () => {
    const task = makeTask({ expiredCheckpoints: { baseline: true, turns: 1 } });
    const expiredRecorded: AgentRecordedChange[] = [
      { path: "/repo/dirty.py", relPath: "dirty.py", added: 4, removed: 1, hasBefore: false },
    ];
    useAgents.setState({
      loaded: false,
      tasks: new Map([[task.id, task]]),
      changes: new Map([[task.id, []]]),
      recordedChanges: new Map([[task.id, expiredRecorded]]),
    });

    render(<ChangesTab input={{ kind: "agent-changes", key: "agent-changes:t1", data: { task: task.id } }} />);

    expect(screen.getByTestId("files-pane")).toHaveTextContent("dirty.py");
    expect(
      await screen.findByText("File rollback is unavailable because this checkpoint expired."),
    ).toBeInTheDocument();
  });

  it("routes agentBase with beforeTask through agentBeforeText and exposes Show Changes in desktop taskMenu", async () => {
    const spy = vi.spyOn(commands, "agentBeforeText").mockResolvedValue({ status: "ok", data: "before-content" });
    try {
      const text = await readDiffSide("/repo/src/a.py", {
        type: "agentBase",
        task: "t1",
        label: "Before Task",
        beforeTask: true,
      });
      expect(text).toBe("before-content");
      expect(spy).toHaveBeenCalledWith("t1", "/repo/src/a.py");
    } finally {
      spy.mockRestore();
    }

    const task = makeTask();
    const items = taskMenu([task]);
    const showChanges = items.find((i) => "id" in i && i.id === "changes:open");
    expect(showChanges).toMatchObject({ label: "Show Changes", icon: "diff" });
    if (showChanges && "run" in showChanges && showChanges.run) showChanges.run();
    expect(openInputMock).toHaveBeenCalledWith(
      { kind: "agent-changes", key: "agent-changes:t1", data: { task: "t1" } },
      { focus: true },
    );
  });

  it("shows only live files in the composer after a partial commit and keeps recorded edits in Review", async () => {
    const task = makeTask();
    const partialLive = [
      {
        path: "/repo/src/live.py",
        relPath: "src/live.py",
        kind: "modified" as const,
        added: 2,
        removed: 1,
        oldPath: null,
        repo: null,
      },
    ];
    const allRecorded: AgentRecordedChange[] = [
      { path: "/repo/src/a.py", relPath: "src/a.py", added: 5, removed: 2, hasBefore: true },
      { path: "/repo/src/live.py", relPath: "src/live.py", added: 2, removed: 1, hasBefore: true },
    ];

    const composer = (changes: AgentChange[] | null) => (
      <SessionComposer
        task={task}
        focusRequest={0}
        focusRoot={{ current: null }}
        entries={[]}
        changes={changes}
        recordedChanges={allRecorded}
        commits={[]}
        onOpenChanges={() => {}}
        onOpenSubagent={() => {}}
      />
    );
    const { rerender } = render(composer(null));
    expect(screen.queryByRole("button", { name: /edited file/ })).toBeNull();

    rerender(composer(partialLive));
    const live = screen.getByRole("button", { name: /1 changed file/ });
    expect(live).toHaveTextContent("+2");
    expect(live).toHaveTextContent("−1");
    expect(screen.queryByRole("button", { name: /edited file/ })).toBeNull();
    fireEvent.click(live);
    expect(screen.getByTestId("activity-bar")).toHaveTextContent("live.py");
    expect(screen.getByTestId("activity-bar")).not.toHaveTextContent("a.py");

    rerender(composer([]));
    expect(screen.queryByRole("button", { name: /changed file/ })).toBeNull();
    const history = screen.getByRole("button", { name: /2 edited files/ });
    expect(history).toHaveTextContent("+7");
    expect(history).toHaveTextContent("−3");
    expect(history).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(history);
    expect(screen.getByTestId("activity-bar")).toHaveTextContent("a.py");
    cleanup();

    // ChangesTab shows BOTH Uncommitted (live.py) and Recorded edits (a.py) groups simultaneously.
    useAgents.setState({
      loaded: false,
      tasks: new Map([[task.id, task]]),
      changes: new Map([[task.id, partialLive]]),
      recordedChanges: new Map([[task.id, allRecorded]]),
    });
    render(<ChangesTab input={{ kind: "agent-changes", key: "agent-changes:t1", data: { task: task.id } }} />);
    expect(screen.getByTestId("files-pane")).toHaveTextContent("Uncommitted");
    expect(screen.getByTestId("files-pane")).toHaveTextContent("live.py");
    expect(screen.getByTestId("files-pane")).toHaveTextContent("Recorded edits");
    expect(screen.getByTestId("files-pane")).toHaveTextContent("a.py");
    expect(await screen.findByTestId("diff-item:/repo/src/a.py")).toHaveTextContent("Before Task");
  });
});
