import { Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChange, AgentTask } from "@/bindings";
import { DiffEditor } from "@/features/vcs/DiffEditor";
import { createDiffViewerContributions } from "@/features/vcs/diffViewerProviders";
import type { DiffData } from "@/features/vcs/diffInput";
import { getContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { ContextMenuHost } from "@/ui";
import { provideEditorService, type EditorInput } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  openedInputs: [] as EditorInput[],
  baseTexts: new Map<string, string>(),
  fileTexts: new Map<string, string>(),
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
      agentBaseText: vi.fn(async (_task: string, path: string) => ({
        status: "ok",
        data: mocks.baseTexts.get(path) ?? "",
      })),
      fsReadText: vi.fn(async (path: string) => ({
        status: "ok",
        data: mocks.fileTexts.get(path) ?? "",
      })),
      fsProbe: vi.fn(async (path: string) => ({
        status: "ok",
        data: { size: (mocks.fileTexts.get(path) ?? "").length, binary: false, tooLarge: false },
      })),
    },
  };
});

import { activateAgentDiffReview, AgentDiffReview } from "./AgentDiffReview";
import {
  addAgentDiffComment,
  agentChangeReviewContextData,
  clearAgentDiffComments,
  fileDiffComments,
  findLines,
  formatAgentDiffComments,
  mapLineRange,
  openAgentDiffDraft,
  removeAgentDiffComment,
  removeAgentDiffDraft,
  resetAgentDiffComments,
  startEditingAgentDiffComment,
  taskDiffComments,
  updateAgentDiffComment,
  useAgentDiffComments,
} from "./diffReviewComments";
import { combinedDiffToolbars, type DiffViewerHost } from "@/features/vcs/diffViewerProviders";
import { openChangeDiff } from "./session/ChangesTab";
import { composerDraft, disconnect, sendAgentDiffComments, updateComposer, useAgents } from "./store";

const makeTask = (overrides: Partial<AgentTask> = {}): AgentTask => ({
  id: "task-review-1",
  projectRoot: "/repo",
  title: "Review diff comments",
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
  added: 1,
  removed: 1,
  oldPath: null,
  repo: null,
});

let disposeProvider: (() => void) | null = null;

beforeEach(() => {
  resetAgentDiffComments();
  disposeProvider = activateAgentDiffReview();
  mocks.openedInputs = [];
  mocks.baseTexts.clear();
  mocks.fileTexts.clear();
  provideEditorService({
    openInput: vi.fn(async (input: EditorInput) => {
      mocks.openedInputs.push(input);
    }),
    openFile: vi.fn(async () => undefined),
    closeInput: vi.fn(),
  } as never);
  useProject.setState({ project: { name: "repo", root: "/repo", trusted: true, isGit: true, settings: {} } as never });
});

afterEach(() => {
  disposeProvider?.();
  disposeProvider = null;
  resetAgentDiffComments();
  vi.restoreAllMocks();
});

describe("Agent diff review comments (#8979)", () => {
  it("attaches inline review commenting to agent change diffs and preserves comments across remounts", async () => {
    const task = makeTask();
    const change = makeChange("src/service.ts");
    mocks.baseTexts.set(change.path, "const timeout = 1000;\nexport const retry = 1;\n");
    mocks.fileTexts.set(change.path, "const timeout = 5000;\nexport const retry = 3;\n");
    useAgents.setState({
      tasks: new Map([[task.id, task]]),
      changes: new Map([[task.id, [change]]]),
      composers: new Map(),
    });

    await openChangeDiff(task, change.path);
    expect(mocks.openedInputs).toHaveLength(1);
    const input = mocks.openedInputs[0]!;
    const data = input.data as DiffData;
    expect(data.context?.kind).toBe("agents.changeReview");
    expect(createDiffViewerContributions(data).length).toBeGreaterThan(0);

    const { unmount } = render(
      <>
        <DiffEditor input={input} />
        <ContextMenuHost />
      </>,
    );
    await waitFor(() => expect(document.querySelector(".cm-merge-b .cm-reviewControls")).not.toBeNull());

    const added = addAgentDiffComment({
      taskId: task.id,
      path: change.path,
      side: "right",
      start: 1,
      end: 1,
      body: "Use exponential backoff here",
      onBase: false,
      commit: null,
    });
    expect(added).not.toBeNull();
    expect(await screen.findByText("Use exponential backoff here")).toBeTruthy();
    expect(screen.getByText("Line 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send 1 comment" })).toBeTruthy();

    updateAgentDiffComment(task.id, added!.id, "Cap retries at 5 attempts");
    expect(await screen.findByText("Cap retries at 5 attempts")).toBeTruthy();

    // Unmounting and remounting (e.g. virtualized CombinedDiff scroll or separate tab) keeps the comment.
    unmount();
    const { unmount: unmount2 } = render(<DiffEditor input={input} />);
    expect(await screen.findByText("Cap retries at 5 attempts")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(taskDiffComments(task.id)).toHaveLength(0));
    expect(screen.queryByText("Cap retries at 5 attempts")).toBeNull();
    unmount2();
  });

  it("formats single-line, multiline, base-side, and commit-scoped comments in Send to Agent syntax", () => {
    const roots = { root: "/repo", projectRoot: "/repo" };
    const comments = [
      addAgentDiffComment({
        taskId: "t1",
        path: "/repo/src/config.ts",
        side: "right",
        start: 4,
        end: 6,
        body: "First line\nSecond line",
        onBase: false,
        commit: null,
      })!,
      addAgentDiffComment({
        taskId: "t1",
        path: "/repo/src/service.ts",
        side: "right",
        start: 9,
        end: 9,
        body: "Check timeout fallback",
        onBase: false,
        commit: null,
      })!,
      addAgentDiffComment({
        taskId: "t1",
        path: "/repo/src/legacy.ts",
        side: "right",
        start: 2,
        end: 2,
        body: "Keep this validation guard",
        onBase: true,
        commit: null,
      })!,
      addAgentDiffComment({
        taskId: "t1",
        path: "/repo/src/service.ts",
        side: "right",
        start: 1,
        end: 2,
        body: "Explain retry constant",
        onBase: false,
        commit: "abcdef1234567890",
      })!,
    ];

    const formatted = formatAgentDiffComments(comments, roots, [
      "/repo/src/service.ts",
      "/repo/src/config.ts",
      "/repo/src/legacy.ts",
    ]);
    expect(formatted.count).toBe(4);
    expect(formatted.files.map((f) => f.rel)).toEqual(["src/service.ts", "src/config.ts", "src/legacy.ts"]);
    expect(formatted.text).toBe(
      [
        "@src/service.ts:2-3 (commit abcdef1) Explain retry constant",
        "@src/service.ts:10 Check timeout fallback",
        "@src/config.ts:5-7\nFirst line\nSecond line",
        "@src/legacy.ts:3 (before) Keep this validation guard",
      ].join("\n\n"),
    );
  });

  it("sends queued comments to the owning task's composer even when another task is active", () => {
    const taskA = makeTask({ id: "task-a", cwd: "/repo", projectRoot: "/repo" });
    const taskB = makeTask({ id: "task-b", cwd: "/repo", projectRoot: "/repo" });
    useAgents.setState({
      tasks: new Map([
        [taskA.id, taskA],
        [taskB.id, taskB],
      ]),
      changes: new Map([[taskA.id, [makeChange("src/service.ts"), makeChange("src/config.ts")]]]),
      composers: new Map(),
      lastComposer: taskB.id,
      lastTask: taskB.id,
    });
    updateComposer(taskA.id, { text: "Please address these review notes:" });

    addAgentDiffComment({
      taskId: taskA.id,
      path: "/repo/src/service.ts",
      side: "right",
      start: 0,
      end: 0,
      body: "Use named constant",
      onBase: false,
      commit: null,
    });
    addAgentDiffComment({
      taskId: taskA.id,
      path: "/repo/src/config.ts",
      side: "right",
      start: 3,
      end: 5,
      body: "Validate negative values",
      onBase: false,
      commit: null,
    });
    const { draft } = openAgentDiffDraft({
      taskId: taskA.id,
      path: "/repo/src/service.ts",
      side: "right",
      range: { start: 1, end: 1 },
      onBase: false,
      commit: null,
    });
    draft.field.setState({ text: "still typing" });

    expect(sendAgentDiffComments(taskA.id)).toBe(2);

    const draftA = composerDraft(taskA.id);
    expect(draftA.text).toBe(
      "Please address these review notes:\n\n@src/service.ts:1 Use named constant\n\n@src/config.ts:4-6 Validate negative values\n",
    );
    expect(draftA.files.map((f) => f.rel)).toEqual(["src/service.ts", "src/config.ts"]);
    expect(composerDraft(taskB.id).text).toBe("");

    expect(taskDiffComments(taskA.id)).toHaveLength(0);
    expect(useAgentDiffComments.getState().drafts.get(taskA.id)?.get(draft.key)?.field.getState().text).toBe(
      "still typing",
    );

    const archived = makeTask({ id: "task-arch", status: "archived" });
    useAgents.setState((s) => ({ tasks: new Map(s.tasks).set(archived.id, archived) }));
    addAgentDiffComment({
      taskId: archived.id,
      path: "/repo/src/service.ts",
      side: "right",
      start: 0,
      end: 0,
      body: "noop",
      onBase: false,
      commit: null,
    });
    expect(sendAgentDiffComments(archived.id)).toBe(0);

    disconnect();
    expect(useAgentDiffComments.getState().comments.size).toBe(0);
    expect(useAgentDiffComments.getState().drafts.size).toBe(0);
  });

  it("maps anchored line ranges cleanly across insertions and deletions", () => {
    const oldDoc = Text.of(["line 1", "line 2", "line 3", "line 4", "line 5"]);

    const docAfterAbove = oldDoc.replace(0, 0, Text.of(["new a", "new b", ""]));
    const csAbove = { mapPos: (pos: number) => pos + 12 };
    expect(mapLineRange(oldDoc, docAfterAbove, csAbove as never, { start: 2, end: 3 })).toEqual({ start: 4, end: 5 });

    const docAfterDel = Text.of(["line 2", "line 3", "line 4", "line 5"]);
    const csDel = { mapPos: (pos: number) => Math.max(0, pos - 7) };
    expect(mapLineRange(oldDoc, docAfterDel, csDel as never, { start: 2, end: 3 })).toEqual({ start: 1, end: 2 });

    const docCollapsed = Text.of(["line 1", "line 5"]);
    const csCollapse = { mapPos: (pos: number, assoc = 1) => (pos < 7 ? pos : assoc > 0 ? 7 : 6) };
    expect(mapLineRange(oldDoc, docCollapsed, csCollapse as never, { start: 2, end: 2 })).toEqual({
      start: 1,
      end: 1,
    });
    removeAgentDiffComment("nonexistent", "none");
  });

  it("finds the lines of a comment in a changed file", () => {
    const doc = Text.of(["a", "b", "x", "c", "x", "y"]);
    expect(findLines(doc, { start: 1, end: 1 }, "b")).toEqual({ start: 1, end: 1 });
    expect(findLines(doc, { start: 5, end: 5 }, "x")).toEqual({ start: 4, end: 4 });
    expect(findLines(doc, { start: 0, end: 1 }, "x\ny")).toEqual({ start: 4, end: 5 });
    expect(findLines(doc, { start: 2, end: 3 }, "gone\ngone")).toEqual({ start: 2, end: 3 });
  });

  it("keeps comments on their lines when the file changes while its diff is closed", async () => {
    const task = makeTask();
    const change = makeChange("src/service.ts");
    mocks.baseTexts.set(change.path, "one\ntwo\nthree\n");
    mocks.fileTexts.set(change.path, "one\nTWO\nthree\n");
    useAgents.setState({ tasks: new Map([[task.id, task]]), changes: new Map([[task.id, [change]]]) });
    const at = { taskId: task.id, path: change.path, side: "right", onBase: false, commit: null } as const;
    addAgentDiffComment({ ...at, start: 1, end: 1, code: "TWO", body: "louder" });
    const { draft } = openAgentDiffDraft({ ...at, range: { start: 2, end: 2 }, code: "three" });

    await openChangeDiff(task, change.path);
    const showDiff = () => render(<DiffEditor input={mocks.openedInputs[0]!} />);
    const lines = () => {
      const comment = taskDiffComments(task.id)[0]!;
      return [comment.start, useAgentDiffComments.getState().drafts.get(task.id)!.get(draft.key)!.range.start];
    };
    const { unmount } = showDiff();
    expect(await screen.findByText("louder")).toBeTruthy();
    expect(lines()).toEqual([1, 2]);

    // Edited while open: the comment remembers the line as it reads now.
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-merge-b")!)!;
    act(() => view.dispatch({ changes: { from: 4, to: 7, insert: "2" } }));
    expect(taskDiffComments(task.id)[0]!.code).toBe("2");
    unmount();

    mocks.fileTexts.set(change.path, "zero\nhalf\none\n2\nthree\n");
    showDiff();
    expect(await screen.findByText("Line 4")).toBeTruthy();
    expect(lines()).toEqual([3, 4]);
  });

  it("counts as unsent until sent or discarded", () => {
    const at = { taskId: "one", path: "/repo/a.ts", side: "right", onBase: false, commit: null } as const;
    const { draft } = openAgentDiffDraft({ ...at, range: { start: 0, end: 0 } });
    expect(getContext().unsentAgentComments).toBe(false);
    draft.field.setState({ text: "why" });
    expect(getContext().unsentAgentComments).toBe(true);
    addAgentDiffComment({ ...at, start: 0, end: 0, body: "why" });
    removeAgentDiffDraft("one", draft.key);
    expect(getContext().unsentAgentComments).toBe(true);
    clearAgentDiffComments("one", { keepDrafts: true });
    expect(getContext().unsentAgentComments).toBe(false);
  });

  it("commits unsaved inline edits on Send, deduplicates fileOrder, avoids focus steal on remount, and navigates unified left comments without double-mapping", async () => {
    const task = makeTask({ id: "task-r1", cwd: "/repo", projectRoot: "/repo" });
    useAgents.setState({
      tasks: new Map([[task.id, task]]),
      changes: new Map([[task.id, [makeChange("src/a.ts"), makeChange("src/b.ts")]]]),
      groupedChanges: new Map([[task.id, { uncommitted: [makeChange("src/a.ts")], commits: [] }]]),
      composers: new Map(),
    });

    // Duplicate fileOrder entries must keep first-occurrence order (a.ts before b.ts).
    const cB = addAgentDiffComment({
      taskId: task.id,
      path: "/repo/src/b.ts",
      side: "right",
      start: 0,
      end: 0,
      body: "Second file",
      onBase: false,
      commit: null,
    })!;
    const cA = addAgentDiffComment({
      taskId: task.id,
      path: "/repo/src/a.ts",
      side: "right",
      start: 0,
      end: 0,
      body: "Original A",
      onBase: false,
      commit: null,
    })!;
    expect(cB.id).toBeTruthy();

    // Unsaved inline edit is committed automatically when Send is clicked.
    const editField = startEditingAgentDiffComment(task.id, cA.id)!;
    editField.setState({ text: "Revised A before send" });
    expect(sendAgentDiffComments(task.id)).toBe(2);
    expect(composerDraft(task.id).text).toBe("@src/a.ts:1 Revised A before send\n\n@src/b.ts:1 Second file\n");

    // CombinedDiffTab provider toolbar renders Send/Discard when items share a taskId.
    const toolbars = combinedDiffToolbars();
    expect(toolbars.length).toBeGreaterThan(0);
    const { Toolbar } = toolbars.find((t) => t.id === "agents.changeReview")!;
    addAgentDiffComment({
      taskId: task.id,
      path: "/repo/src/a.ts",
      side: "right",
      start: 0,
      end: 0,
      body: "Combined tab comment",
      onBase: false,
      commit: null,
    });
    const combinedItems: DiffData[] = [
      {
        path: "/repo/src/a.ts",
        left: { type: "text", text: "a", label: "Base" },
        right: { type: "text", text: "b", label: "Working" },
        context: agentChangeReviewContextData(task.id),
      },
    ];
    const { unmount: unmountBar } = render(<Toolbar items={combinedItems} />);
    expect(screen.getByRole("button", { name: "Send 1 comment" })).toBeTruthy();
    unmountBar();

    // Unified mode navigate reveals the mapped pane side directly (no double-mapping of left lines).
    const leftComment = addAgentDiffComment({
      taskId: task.id,
      path: "/repo/src/unified.ts",
      side: "left",
      start: 10,
      end: 10,
      body: "Unified left comment",
      onBase: true,
      commit: null,
    })!;
    expect(leftComment.id).toBeTruthy();
    const reveal = vi.fn();
    const fakeView = { state: { doc: Text.of(Array.from({ length: 80 }, (_, i) => `l${i}`)) }, dispatch: vi.fn() };
    const rightPane = { side: "right" as const, view: fakeView as never };
    const host: DiffViewerHost = {
      data: combinedItems[0]!,
      mode: "unified",
      panes: () => [rightPane],
      doc: () => fakeView.state.doc,
      mapLine: (_from, line) => line + 30,
      locate: (side, line) => ({ pane: rightPane, line: side === "left" ? line + 30 : line }),
      reveal,
      focusedPane: () => rightPane,
    };
    const contrib = new AgentDiffReview(agentChangeReviewContextData(task.id), "/repo/src/unified.ts");
    const detach = contrib.attach(host);
    const { unmount: unmountNav } = render(<contrib.Toolbar />);
    fireEvent.click(screen.getByRole("button", { name: "Next Comment" }));
    expect(reveal).toHaveBeenCalledWith("right", 40);
    unmountNav();
    detach();

    // Remounting an open draft does NOT steal focus from another focused control.
    const change = makeChange("src/a.ts");
    mocks.baseTexts.set(change.path, "one\ntwo\n");
    mocks.fileTexts.set(change.path, "one\ntwo-edited\n");
    await openChangeDiff(task, change.path);
    const input = mocks.openedInputs.at(-1)!;
    openAgentDiffDraft({
      taskId: task.id,
      path: change.path,
      side: "right",
      range: { start: 0, end: 0 },
      onBase: false,
      commit: null,
    });
    const first = render(<DiffEditor input={input} />);
    await waitFor(() => expect(document.querySelector("[data-agent-new-comment]")).not.toBeNull());
    first.unmount();

    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    const second = render(<DiffEditor input={input} />);
    await waitFor(() => expect(document.querySelector("[data-agent-new-comment]")).not.toBeNull());
    expect(document.activeElement).toBe(outside);
    second.unmount();
    outside.remove();

    // Base-side comments are isolated by baseScope while right-side comments stay visible across base scopes.
    addAgentDiffComment({
      taskId: task.id,
      path: "/repo/src/scoped.ts",
      side: "left",
      start: 2,
      end: 2,
      body: "SinceStart base comment",
      onBase: true,
      commit: null,
      baseScope: "sinceStart",
    });
    addAgentDiffComment({
      taskId: task.id,
      path: "/repo/src/scoped.ts",
      side: "right",
      start: 2,
      end: 2,
      body: "Working file comment",
      onBase: false,
      commit: null,
      baseScope: "sinceStart",
    });
    expect(fileDiffComments(task.id, "/repo/src/scoped.ts", null, "sinceStart").map((c) => c.body)).toEqual([
      "SinceStart base comment",
      "Working file comment",
    ]);
    expect(fileDiffComments(task.id, "/repo/src/scoped.ts", null, "lastTurn").map((c) => c.body)).toEqual([
      "Working file comment",
    ]);
  });
});
