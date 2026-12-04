import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  worktree: vi.fn(),
  revisions: vi.fn(),
  editorRevisions: vi.fn(),
  cancel: vi.fn(),
  presentations: vi.fn(),
  openDiff: vi.fn(),
  openFile: vi.fn(),
  activeInput: vi.fn(),
  openTabs: vi.fn(),
  closeInput: vi.fn(),
  diffWindow: vi.fn(),
  comparisonWindow: vi.fn(),
}));
vi.mock("../DiffWindow", () => ({ showDiffWindow: mocks.diffWindow }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      vcsDiffWithWorktree: mocks.worktree,
      vcsDiffRevisions: mocks.revisions,
      vcsCompareRevisions: mocks.editorRevisions,
      windowOpenComparison: mocks.comparisonWindow,
      cancelRequest: mocks.cancel,
      jvmFilePresentations: mocks.presentations,
    },
  };
});
vi.mock("@/ui", async (original) => ({
  ...(await original<typeof import("@/ui")>()),
  Icon: ({ name }: { name: string }) => <span data-testid={`icon-${name}`} />,
}));
vi.mock("../diffInput", async (original) => {
  const real = await original<typeof import("../diffInput")>();
  return { ...real, openVcsDiff: mocks.openDiff };
});
vi.mock("../DiffEditor", () => ({
  DiffEditor: ({ input }: { input: unknown }) => <div data-testid="diff">{JSON.stringify(input)}</div>,
}));
vi.mock("@/workbench/contributions", async (original) => {
  const real = await original<typeof import("@/workbench/contributions")>();
  return {
    ...real,
    maybeEditorService: () => ({
      openFile: mocks.openFile,
      activeInput: mocks.activeInput,
      openTabs: mocks.openTabs,
      closeInput: mocks.closeInput,
    }),
  };
});
import { executeAction } from "@/platform/actions";
import { createMemoryBackend } from "@/editor/core/backend";
import { EditorController, useTabs } from "@/editor/core/controller";
import { initialTabsState } from "@/editor/core/model/tabs";
import { setContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { provideEditorService, useContributions } from "@/workbench/contributions";
import { isToolWindowVisible } from "@/workbench/toolwindows/store";
import {
  ChangesBetweenDialog,
  RevisionComparisonEditor,
  comparisonDiffData,
  openGitRevisionComparison,
  type ComparisonFile,
} from "../operations";
import { CompareToolWindow, useCompareTool } from "../compareTool";
import { registerVcsActions } from "../actions";
import { combinedDiffInput, diffInput, type DiffData } from "../diffInput";
import { activateDiffViewer } from "../diffViewer";
import { useVcs } from "../store";

const modified: ComparisonFile = {
  path: "src/app.ts",
  kind: "modified",
  oldPath: null,
  root: "/workspace/client",
  revision: "aaa",
  added: 3,
  removed: 1,
};
const from = { rev: "main", label: "main" };

describe("plugin revision comparison sidebar", () => {
  const comparison = {
    repository: modified.root,
    left: "a".repeat(40),
    right: "b".repeat(40),
    leftLabel: "Base",
    rightLabel: "Feature",
  };
  const project = { root: "/workspace", name: "workspace" } as never;
  let controller: EditorController;
  let stopDiffViewer: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    useProject.setState({ project, opening: false });
    useVcs.setState({
      available: true,
      root: "/workspace",
      roots: [modified.root, "/workspace/server"],
      repo: "/workspace/server",
    });
    mocks.comparisonWindow.mockResolvedValue({ status: "ok", data: null });
    mocks.editorRevisions.mockResolvedValue({
      status: "ok",
      data: [
        { ...modified, path: "src/a.ts", kind: "renamed", oldPath: "src/old-a.ts" },
        { ...modified, path: "src/b.ts", kind: "deleted" },
        { ...modified, path: "src/c.ts", kind: "added" },
      ],
    });
    controller = new EditorController(createMemoryBackend({}));
    controller.start();
    mocks.activeInput.mockImplementation((options) => controller.activeInput(options));
    mocks.openTabs.mockImplementation(() => controller.openTabs());
    provideEditorService({
      openInput: (input, options) => controller.openInput(input, options),
      openFile: (path, options) => controller.openFile(path, options),
      activePath: () => null,
      activeCursor: () => null,
      saveAll: async () => {},
    });
    stopDiffViewer = activateDiffViewer();
  });

  afterEach(() => {
    cleanup();
    mocks.editorRevisions.mockReset();
    mocks.activeInput.mockReset();
    mocks.openTabs.mockReset();
    useProject.setState({ project: null });
    provideEditorService(undefined);
    stopDiffViewer();
    controller.stop();
    useTabs.setState(initialTabsState(), true);
  });

  it("uses the requested repository and previews changed files in the same editor tab", async () => {
    await openGitRevisionComparison(comparison, "sidebar");
    expect(isToolWindowVisible("compare")).toBe(true);
    expect(mocks.comparisonWindow).not.toHaveBeenCalled();
    render(<CompareToolWindow />);
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    expect(mocks.editorRevisions).toHaveBeenCalledExactlyOnceWith(
      comparison.repository,
      comparison.left,
      comparison.right,
      expect.any(Number),
    );
    expect(mocks.revisions).not.toHaveBeenCalled();
    expect(mocks.worktree).not.toHaveBeenCalled();
    expect(controller.activeInput()).toBeNull();

    tree.focus();
    fireEvent.mouseDown(within(tree).getByText("a.ts"), { button: 0 });
    await waitFor(() =>
      expect(controller.activeInput({ previewOnly: true })?.data).toMatchObject({
        path: `${modified.root}/src/a.ts`,
        left: { path: `${modified.root}/src/old-a.ts`, repo: modified.root, rev: comparison.left },
        right: { repo: modified.root, rev: comparison.right },
      }),
    );
    fireEvent.keyDown(tree, { key: "ArrowDown" });
    fireEvent.keyDown(tree, { key: "ArrowDown" });
    await waitFor(() =>
      expect(controller.activeInput({ previewOnly: true })?.data).toMatchObject({
        path: `${modified.root}/src/c.ts`,
        left: { absent: true },
        right: { repo: modified.root, rev: comparison.right },
      }),
    );
    expect(controller.openTabs()).toHaveLength(1);
    expect(tree).toHaveFocus();
    expect(screen.queryByTestId("diff")).not.toBeInTheDocument();
    expect(mocks.openDiff).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    await waitFor(() =>
      expect(controller.activeInput({ previewOnly: true })?.data).toMatchObject({
        left: { repo: modified.root, rev: comparison.right },
        right: { absent: true },
      }),
    );
    expect(controller.openTabs()).toHaveLength(1);
    expect(mocks.openDiff).not.toHaveBeenCalled();
    expect(mocks.closeInput).not.toHaveBeenCalled();
  });

  it("opens a revision diff for a compiled Java file", async () => {
    mocks.editorRevisions.mockResolvedValueOnce({ status: "ok", data: [{ ...modified, path: "Main.class" }] });
    await openGitRevisionComparison(comparison, "sidebar");
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("Main.class"), { button: 0 });
    await waitFor(() =>
      expect(controller.activeInput({ previewOnly: true })).toMatchObject({
        kind: "diff",
        data: { path: `${modified.root}/Main.class` },
      }),
    );
  });

  it.each([{ key: "F4" }, { key: "ArrowDown", metaKey: true }])(
    "jumps to the lead file with $key",
    async (shortcut) => {
      await openGitRevisionComparison(comparison, "sidebar");
      render(<CompareToolWindow />);
      const tree = await screen.findByRole("tree", { name: "Changed files" });
      tree.focus();
      fireEvent.mouseDown(within(tree).getByText("b.ts"), { button: 0 });
      fireEvent.keyDown(tree, shortcut);
      expect(mocks.openFile).not.toHaveBeenCalled();

      fireEvent.keyDown(tree, { key: "ArrowDown" });
      fireEvent.keyDown(tree, shortcut);
      expect(mocks.openFile).toHaveBeenCalledExactlyOnceWith(`${modified.root}/src/c.ts`, { focus: true });
      expect(mocks.openDiff).not.toHaveBeenCalled();
    },
  );

  it("cancels pending changes and removes the comparison when its project switches", async () => {
    let finish!: () => void;
    mocks.editorRevisions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: "ok", data: [modified] });
        }),
    );
    await openGitRevisionComparison(comparison, "sidebar");
    render(<CompareToolWindow />);
    expect(screen.getByRole("status", { name: "Loading…" })).toBeVisible();
    const request = mocks.editorRevisions.mock.calls[0]?.[3];
    act(() => useProject.setState({ project: { root: "/other", name: "other" } as never }));
    expect(useContributions.getState().toolWindows.has("compare")).toBe(false);
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(request);
    await act(async () => finish());
    expect(screen.queryByRole("tree", { name: "Changed files" })).not.toBeInTheDocument();
  });
});

describe("RevisionComparisonEditor", () => {
  const left = { rev: "a".repeat(40), label: "main" };
  const to = { rev: "b".repeat(40), label: "HEAD" };
  const input = {
    kind: "revisionComparison",
    key: "comparison",
    data: { repo: modified.root, from: left, to },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it("previews the selected file and changes the preview with keyboard navigation", async () => {
    mocks.editorRevisions.mockResolvedValue({
      status: "ok",
      data: [
        { ...modified, path: "src/a.ts", kind: "renamed", oldPath: "src/old-a.ts" },
        { ...modified, path: "src/b.ts", kind: "deleted" },
        { ...modified, path: "src/c.ts", kind: "added" },
      ],
    });
    render(<RevisionComparisonEditor input={input} />);
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    expect(screen.getByText("Select a file to preview its changes")).toBeVisible();
    fireEvent.mouseDown(within(tree).getByText("a.ts"), { button: 0 });
    const preview = await screen.findByTestId("diff");
    expect(JSON.parse(preview.textContent!).data).toMatchObject({
      left: { path: "/workspace/client/src/old-a.ts", repo: modified.root, rev: left.rev },
      right: { repo: modified.root, rev: to.rev },
    });
    fireEvent.keyDown(tree, { key: "ArrowDown" });
    expect(await screen.findByTestId("diff")).toHaveTextContent("/workspace/client/src/b.ts");
    expect(JSON.parse(screen.getByTestId("diff").textContent!).data.right).toMatchObject({
      label: "(deleted)",
      absent: true,
    });
    fireEvent.keyDown(tree, { key: "ArrowDown" });
    expect(JSON.parse(screen.getByTestId("diff").textContent!).data.left).toMatchObject({
      label: "(does not exist)",
      absent: true,
    });
    expect(mocks.editorRevisions).toHaveBeenCalledExactlyOnceWith(modified.root, left.rev, to.rev, expect.any(Number));
    expect(mocks.revisions).not.toHaveBeenCalled();
    expect(mocks.openDiff).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows a zero-change result in the editor", async () => {
    mocks.editorRevisions.mockResolvedValue({ status: "ok", data: [] });
    render(<RevisionComparisonEditor input={input} />);
    expect(await screen.findByText("No changes against main in 1 repository")).toBeVisible();
  });

  it("shows a comparison read error in the editor", async () => {
    mocks.editorRevisions.mockRejectedValue(new Error("Could not read the commit tree"));
    render(<RevisionComparisonEditor input={input} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not read the commit tree");
  });

  it("cancels the editor's pending comparison when it unmounts", async () => {
    let finish!: () => void;
    mocks.editorRevisions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: "ok", data: [] });
        }),
    );
    const editor = render(<RevisionComparisonEditor input={input} />);
    expect(screen.getByRole("status", { name: "Loading…" })).toBeVisible();
    const request = mocks.editorRevisions.mock.calls[0]?.[3];
    expect(request).toEqual(expect.any(Number));
    editor.unmount();
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(request);
    await act(async () => finish());
  });
});

describe("comparisonDiffData", () => {
  it("puts the revision on the left and the working tree on the right", () => {
    const data = comparisonDiffData(modified, from, null, false);
    expect(data.path).toBe("/workspace/client/src/app.ts");
    expect(data.left).toEqual({ type: "rev", rev: "aaa", label: "main", path: undefined });
    expect(data.right).toEqual({ type: "worktree" });
  });

  it("swaps both sides, for worktree and revision diffs alike", () => {
    const worktree = comparisonDiffData(modified, from, null, true);
    expect(worktree.left).toEqual({ type: "worktree" });
    expect(worktree.right).toEqual({ type: "rev", rev: "aaa", label: "main", path: undefined });
    const revisions = comparisonDiffData(modified, from, { rev: "feature", label: "feature" }, true);
    expect(revisions.left).toEqual({ type: "rev", rev: "feature", label: "feature" });
    expect(revisions.right).toEqual({ type: "rev", rev: "aaa", label: "main", path: undefined });
  });

  it("keeps the one-sided markers on their file after a swap", () => {
    const added: ComparisonFile = { ...modified, kind: "added", path: "src/new.ts" };
    expect(comparisonDiffData(added, from, null, false).left).toEqual({
      type: "text",
      text: "",
      label: "(does not exist)",
    });
    expect(comparisonDiffData(added, from, null, true).right).toEqual({
      type: "text",
      text: "",
      label: "(does not exist)",
    });
    const deleted: ComparisonFile = { ...modified, kind: "deleted", path: "src/old.ts" };
    expect(comparisonDiffData(deleted, from, null, false).right).toEqual({
      type: "text",
      text: "",
      label: "(deleted)",
    });
    expect(comparisonDiffData(deleted, from, null, true).left).toEqual({
      type: "text",
      text: "",
      label: "(deleted)",
    });
  });
});

describe("CompareToolWindow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openTabs.mockReturnValue([]);
    mocks.closeInput.mockResolvedValue(true);
    useProject.setState({ project: { root: "/workspace", name: "workspace" } as never });
    useVcs.setState({ available: true, root: "/workspace", roots: ["/workspace/client"], repo: "/workspace/client" });
    mocks.worktree.mockResolvedValue({
      status: "ok",
      data: [
        { ...modified, added: 3, removed: 1 },
        { path: "src/new.ts", kind: "added", oldPath: null, root: "/workspace/client", revision: "aaa" },
        { path: "src/old.ts", kind: "deleted", oldPath: null, root: "/workspace/client", revision: "aaa" },
      ],
    });
    useCompareTool.getState().show({ from, to: null });
  });
  afterEach(() => {
    cleanup();
    useCompareTool.getState().close();
    useProject.setState({ project: null });
  });

  it("lists the worktree diff and jumps to the selected source file", async () => {
    render(<CompareToolWindow />);
    const jump = screen.getByRole("button", { name: "Jump to Source" });
    expect(jump).toBeDisabled();
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    expect(jump).toBeEnabled();
    fireEvent.click(jump);
    expect(mocks.openFile).toHaveBeenCalledWith("/workspace/client/src/app.ts", { focus: true });
  });

  it("opens a file's diff with the listed files as its chain, so F7 goes on to the next file (IDEA)", async () => {
    mocks.openDiff.mockResolvedValue(undefined);
    render(<CompareToolWindow />);
    fireEvent.doubleClick(await screen.findByText("new.ts"));
    const data = mocks.openDiff.mock.calls[0]![0] as DiffData;
    expect(data.path).toBe("/workspace/client/src/new.ts");
    expect(data.chain?.map((d) => d.path)).toEqual([
      "/workspace/client/src/app.ts",
      "/workspace/client/src/new.ts",
      "/workspace/client/src/old.ts",
    ]);
  });

  it("groups working-tree diffs by the requested repositories and opens the selected copy of a common path", async () => {
    const roots = ["/workspace/client", "/workspace/server"];
    useVcs.setState({ roots: [...roots, "/workspace/tools"], repo: "/workspace/tools" });
    const ref = { rev: "refs/heads/main", label: "main" };
    useCompareTool.getState().show({ from: ref, to: null, repositories: roots });
    mocks.worktree.mockResolvedValue({ status: "ok", data: [modified] });
    mocks.openDiff.mockResolvedValue(undefined);
    render(<CompareToolWindow />);

    const files = await screen.findAllByText("app.ts");
    expect(files).toHaveLength(2);
    expect(screen.getByText("client")).toBeInTheDocument();
    expect(screen.getByText("server")).toBeInTheDocument();
    expect(mocks.worktree.mock.calls).toEqual(roots.map((root) => [root, ref.rev]));
    fireEvent.doubleClick(files[1]!);
    expect(mocks.openDiff).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/workspace/server/src/app.ts",
        left: expect.objectContaining({ rev: ref.rev }),
      }),
    );

    act(() => useCompareTool.getState().show({ from: ref, to: null, repositories: [roots[0]!] }));
    expect(await screen.findAllByText("app.ts")).toHaveLength(1);
    expect(mocks.worktree).toHaveBeenLastCalledWith(roots[0], ref.rev);

    act(() => useCompareTool.getState().show({ from: ref, to: null, repositories: [roots[0]!] }));
    expect(await screen.findAllByText("app.ts")).toHaveLength(1);
    expect(mocks.worktree).toHaveBeenCalledTimes(4);
  });

  it("keeps results from repositories it can compare and names the repository that failed", async () => {
    useCompareTool.getState().show({ from, to: null, repositories: ["/workspace/client", "/workspace/server"] });
    mocks.worktree
      .mockResolvedValueOnce({ status: "ok", data: [modified] })
      .mockRejectedValueOnce(new Error("revision unavailable"));
    render(<CompareToolWindow />);
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Cannot compare server against main: revision unavailable");
  });

  it("shows Java and Kotlin declarations from the compared repository and skips deleted files", async () => {
    const base = "/workspace/client/src/";
    mocks.worktree.mockResolvedValue({
      status: "ok",
      data: [
        { ...modified, path: "src/PricingRule.java", kind: "renamed", oldPath: "src/Rule.java" },
        { ...modified, path: "src/Order.java" },
        { ...modified, path: "src/OrderTest.java", kind: "added" },
        { ...modified, path: "src/Removed.java", kind: "deleted" },
        { ...modified, path: "src/Pricing.kt" },
        modified,
      ],
    });
    mocks.presentations.mockResolvedValue({
      status: "ok",
      data: [
        { path: base + "PricingRule.java", presentation: { kind: "interface" } },
        { path: base + "Order.java", presentation: { kind: "class" } },
        { path: base + "OrderTest.java", presentation: { kind: "class" } },
        { path: base + "Pricing.kt", presentation: { kind: "object" } },
      ],
    });
    render(<CompareToolWindow />);
    expect(await screen.findByTestId("icon-interface")).toBeInTheDocument();
    expect(screen.getByText("PricingRule.java").previousElementSibling).toBe(screen.getByTestId("icon-interface"));
    expect(screen.getByText("Order.java").previousElementSibling).toBe(screen.getByTestId("icon-class"));
    expect(screen.getByText("OrderTest.java").previousElementSibling).toBe(screen.getByTestId("icon-jvm-test"));
    expect(screen.getByText("Removed.java").previousElementSibling).toBe(screen.getByTestId("icon-file-java"));
    expect(screen.getByText("Pricing.kt").previousElementSibling).toBe(screen.getByTestId("icon-kotlin-object"));
    expect(mocks.presentations.mock.calls.flatMap(([paths]) => paths).sort()).toEqual(
      ["Order.java", "OrderTest.java", "Pricing.kt", "PricingRule.java"].map((name) => base + name),
    );
  });

  it("keeps the file-type icon for a comparison of two revisions", async () => {
    mocks.revisions.mockResolvedValue({ status: "ok", data: [{ ...modified, path: "src/PricingRule.java" }] });
    render(<ChangesBetweenDialog from={from} to={{ rev: "next", label: "next" }} onClose={() => {}} />);
    expect(await screen.findByTestId("icon-file-java")).toBeInTheDocument();
    expect(mocks.presentations).not.toHaveBeenCalled();
  });

  it("opens the selected revision diff from the native comparison toolbar", async () => {
    mocks.revisions.mockResolvedValue({ status: "ok", data: [modified] });
    const onShowDiff = vi.fn();
    const onClose = vi.fn();
    render(
      <ChangesBetweenDialog
        from={from}
        to={{ rev: "next", label: "next" }}
        onClose={onClose}
        onShowDiff={onShowDiff}
        native
      />,
    );

    const toolbar = screen.getByRole("toolbar", { name: "Comparison actions" });
    const showDiff = within(toolbar).getByRole("button", { name: "Show Diff" });
    expect(showDiff).toBeDisabled();
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    expect(await screen.findByTestId("diff")).toBeInTheDocument();
    expect(showDiff).toBeEnabled();
    fireEvent.click(showDiff);
    expect(onShowDiff).toHaveBeenCalledWith({
      path: "/workspace/client/src/app.ts",
      left: { type: "rev", rev: "main", label: "main", path: undefined },
      right: { type: "rev", rev: "next", label: "next" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("lists files without an inline diff and opens a file's diff in the editor", async () => {
    mocks.openDiff.mockResolvedValue(undefined);
    render(<CompareToolWindow />);
    const file = await screen.findByText("app.ts");
    fireEvent.mouseDown(file, { button: 0 });
    expect(screen.queryByTestId("diff")).toBeNull();
    fireEvent.doubleClick(file);
    expect(mocks.openDiff).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/workspace/client/src/app.ts" }));
  });

  it("has no Jump to Source for a file deleted from the working tree", async () => {
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("old.ts"), { button: 0 });
    expect(screen.getByRole("button", { name: "Jump to Source" })).toBeDisabled();
  });

  it("swaps the sides of the shown diff", async () => {
    mocks.openDiff.mockResolvedValue(undefined);
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "Show Diff" }));
    expect(mocks.openDiff).toHaveBeenLastCalledWith(expect.objectContaining({ right: { type: "worktree" } }));
    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    fireEvent.click(screen.getByRole("button", { name: "Show Diff" }));
    expect(mocks.openDiff).toHaveBeenLastCalledWith(
      expect.objectContaining({
        left: { type: "worktree" },
        right: expect.objectContaining({ type: "rev", label: "main" }),
      }),
    );
  });

  it("flips an already-open diff tab in place when Swap Sides is toggled and toggled back", async () => {
    mocks.openDiff.mockResolvedValue(undefined);
    render(<CompareToolWindow />);
    fireEvent.doubleClick(await screen.findByText("app.ts"));
    const first = mocks.openDiff.mock.calls[0]![0] as DiffData;
    const firstInput = diffInput(first);
    mocks.openTabs.mockReturnValue([{ input: firstInput, title: "", icon: "diff", lastActive: 1 }]);
    mocks.openDiff.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    await waitFor(() => expect(mocks.closeInput).toHaveBeenCalledWith(firstInput.key));
    expect(mocks.openDiff).toHaveBeenCalledTimes(1);
    const flipped = mocks.openDiff.mock.calls[0]![0] as DiffData;
    expect(flipped).toMatchObject({
      path: "/workspace/client/src/app.ts",
      left: { type: "worktree" },
      right: expect.objectContaining({ type: "rev", rev: "main", label: "main" }),
    });
    expect(flipped.chain).toHaveLength(3);
    expect(flipped.chain?.[1]).toMatchObject({
      path: "/workspace/client/src/new.ts",
      left: { type: "worktree" },
      right: { type: "text", label: "(does not exist)" },
    });

    const flippedInput = diffInput(flipped);
    mocks.openTabs.mockReturnValue([{ input: flippedInput, title: "", icon: "diff", lastActive: 2 }]);
    mocks.openDiff.mockClear();
    mocks.closeInput.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    await waitFor(() => expect(mocks.closeInput).toHaveBeenCalledWith(flippedInput.key));
    expect(mocks.openDiff).toHaveBeenCalledTimes(1);
    expect(mocks.openDiff.mock.calls[0]![0]).toMatchObject({
      path: "/workspace/client/src/app.ts",
      left: expect.objectContaining({ type: "rev", rev: "main", label: "main" }),
      right: { type: "worktree" },
    });
  });

  it("flips multiple open comparison tabs with the most recently active tab opened last", async () => {
    mocks.openDiff.mockResolvedValue(undefined);
    render(<CompareToolWindow />);
    fireEvent.doubleClick(await screen.findByText("app.ts"));
    const appData = mocks.openDiff.mock.calls[0]![0] as DiffData;
    fireEvent.doubleClick(await screen.findByText("new.ts"));
    const newData = mocks.openDiff.mock.calls[1]![0] as DiffData;
    const appInput = diffInput(appData);
    const newInput = diffInput(newData);
    // openTabs() returns most recently active first (new.ts active, app.ts in background).
    mocks.openTabs.mockReturnValue([
      { input: newInput, title: "", icon: "diff", lastActive: 2 },
      { input: appInput, title: "", icon: "diff", lastActive: 1 },
    ]);
    mocks.openDiff.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    await waitFor(() => expect(mocks.closeInput).toHaveBeenCalledTimes(2));
    expect(mocks.openDiff.mock.calls.map(([d]) => (d as DiffData).path)).toEqual([
      "/workspace/client/src/app.ts",
      "/workspace/client/src/new.ts",
    ]);
    expect(mocks.closeInput.mock.calls.map(([k]) => k)).toEqual([appInput.key, newInput.key]);
  });

  it("flips an open all-in-one combined diff tab for the comparison", async () => {
    mocks.openDiff.mockResolvedValue(undefined);
    render(<CompareToolWindow />);
    fireEvent.doubleClick(await screen.findByText("new.ts"));
    const opened = mocks.openDiff.mock.calls[0]![0] as DiffData;
    const combined = combinedDiffInput({ items: opened.chain!, reveal: "/workspace/client/src/new.ts" });
    mocks.openTabs.mockReturnValue([{ input: combined, title: "", icon: "diff", lastActive: 1 }]);
    mocks.openDiff.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    await waitFor(() => expect(mocks.closeInput).toHaveBeenCalledWith(combined.key));
    expect(mocks.openDiff).toHaveBeenCalledTimes(1);
    const swapped = mocks.openDiff.mock.calls[0]![0] as DiffData;
    expect(swapped.path).toBe("/workspace/client/src/new.ts");
    expect(swapped.left).toEqual({ type: "worktree" });
    expect(swapped.chain?.map((d) => d.path)).toEqual([
      "/workspace/client/src/app.ts",
      "/workspace/client/src/new.ts",
      "/workspace/client/src/old.ts",
    ]);
  });

  it("does not open a diff tab when Swap Sides is clicked with no matching diff open", async () => {
    mocks.openDiff.mockResolvedValue(undefined);
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    const unrelated = diffInput({
      path: "/workspace/client/src/app.ts",
      left: { type: "rev", rev: "HEAD" },
      right: { type: "worktree" },
    });
    mocks.openTabs.mockReturnValue([{ input: unrelated, title: "", icon: "diff", lastActive: 1 }]);

    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.openDiff).not.toHaveBeenCalled();
    expect(mocks.closeInput).not.toHaveBeenCalled();
  });
});

// The diff actions ask the focused tree for its diff (diffSource.ts): whatever the keymap binds,
// the shortcut opens the compared sides, never the file against HEAD. With ⌘D bound to Show Diff
// in New Window, the Compare tool window used to open an empty diff of an unrelated file.
describe("the Compare trees' Show Diff shortcuts", () => {
  const ctrlD = { key: "d", code: "KeyD", ctrlKey: true };
  const cleanups: (() => void)[] = [];
  const original = useKeymap.getState().overrides;
  const bind = (overrides: Record<string, string[]>) =>
    useKeymap.setState({ overrides: { ...original, "vcs.showDiff": [], "vcs.showDiffInNewWindow": [], ...overrides } });
  /** Selects `name` in the tree and presses Ctrl+D with the focus on the tree. */
  const pressOn = async (name: string) => {
    fireEvent.mouseDown(await screen.findByText(name), { button: 0 });
    const tree = screen.getByRole("tree", { name: "Changed files" });
    tree.focus();
    fireEvent.keyDown(tree, ctrlD);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openTabs.mockReturnValue([]);
    mocks.closeInput.mockResolvedValue(true);
    useProject.setState({ project: { root: "/workspace", name: "workspace" } as never });
    useVcs.setState({ available: true, root: "/workspace", roots: ["/workspace/client"], repo: "/workspace/client" });
    setContext("vcsAvailable", true);
    mocks.worktree.mockResolvedValue({
      status: "ok",
      data: [
        modified,
        { path: "src/new.ts", kind: "added", oldPath: null, root: "/workspace/client", revision: "aaa" },
      ],
    });
    mocks.openDiff.mockResolvedValue(undefined);
    useCompareTool.getState().show({ from, to: null });
    cleanups.push(registerVcsActions(), installKeyboardDispatcher());
  });
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
    cleanup();
    setContext("vcsAvailable", false);
    useKeymap.setState({ overrides: original });
    useCompareTool.getState().close();
    useProject.setState({ project: null });
  });

  it("opens the compared sides of the selected file in a new window, not its diff against HEAD", async () => {
    bind({ "vcs.showDiffInNewWindow": ["Ctrl+D"] });
    render(<CompareToolWindow />);
    await pressOn("app.ts");
    await waitFor(() => expect(mocks.diffWindow).toHaveBeenCalledOnce());
    const data = mocks.diffWindow.mock.calls[0]![0] as DiffData;
    expect(data).toMatchObject({
      path: "/workspace/client/src/app.ts",
      left: { type: "rev", rev: "main", label: "main" },
      right: { type: "worktree" },
    });
    expect(data.chain?.map((d) => d.path)).toEqual(["/workspace/client/src/app.ts", "/workspace/client/src/new.ts"]);

    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    await pressOn("app.ts");
    await waitFor(() => expect(mocks.diffWindow).toHaveBeenCalledTimes(2));
    expect(mocks.diffWindow.mock.calls[1]![0]).toMatchObject({
      left: { type: "worktree" },
      right: { type: "rev", rev: "main" },
    });
    expect(mocks.openDiff).not.toHaveBeenCalled();
  });

  it("shows the selected file's comparison diff as the Show Diff button does", async () => {
    bind({ "vcs.showDiff": ["Ctrl+D"] });
    render(<CompareToolWindow />);
    await pressOn("new.ts");
    await waitFor(() => expect(mocks.openDiff).toHaveBeenCalledOnce());
    expect(mocks.openDiff.mock.calls[0]![0]).toMatchObject({
      path: "/workspace/client/src/new.ts",
      left: { type: "text", label: "(does not exist)" },
      right: { type: "worktree" },
    });
    expect(mocks.diffWindow).not.toHaveBeenCalled();
  });

  it("hands the comparison window's revisions to its Show Diff", async () => {
    bind({ "vcs.showDiff": ["Ctrl+D"] });
    mocks.revisions.mockResolvedValue({ status: "ok", data: [modified] });
    const onShowDiff = vi.fn();
    render(
      <ChangesBetweenDialog
        from={from}
        to={{ rev: "next", label: "next" }}
        onClose={() => {}}
        onShowDiff={onShowDiff}
        native
      />,
    );
    await pressOn("app.ts");
    await waitFor(() =>
      expect(onShowDiff).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/workspace/client/src/app.ts",
          left: { type: "rev", rev: "main", label: "main", path: undefined },
          right: { type: "rev", rev: "next", label: "next" },
        }),
      ),
    );
  });

  it("reaches the same diff when the action runs without a key (menu, Find Action)", async () => {
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    screen.getByRole("tree", { name: "Changed files" }).focus();
    await executeAction("vcs.showDiffInNewWindow");
    expect(mocks.diffWindow.mock.calls[0]![0]).toMatchObject({
      path: "/workspace/client/src/app.ts",
      left: { type: "rev", rev: "main" },
    });
  });
});
