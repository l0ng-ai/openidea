import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { EditorInput } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  worktree: vi.fn(),
  revisions: vi.fn(),
  presentations: vi.fn(),
  openDiff: vi.fn(),
  openTab: vi.fn(),
  copy: vi.fn(),
  createPatch: vi.fn(),
  openFile: vi.fn(),
  openTabs: vi.fn(),
  closeInput: vi.fn(),
  activeInput: vi.fn<() => EditorInput | null>(() => null),
  onActiveInputChange: vi.fn<(fn: (input: EditorInput | null) => void) => () => void>(() => () => {}),
  diffWindow: vi.fn(),
  openComparison: vi.fn(),
  comparePaths: vi.fn(),
  getFiles: vi.fn(),
}));
vi.mock("../logChanges", async (original) => ({
  ...(await original<typeof import("../logChanges")>()),
  getFilesFromRevision: mocks.getFiles,
}));
vi.mock("@/platform/clipboard", async (original) => ({
  ...(await original<typeof import("@/platform/clipboard")>()),
  writeClipboardText: mocks.copy,
}));
vi.mock("../diffWindowSave", () => ({ saveDiffWindows: async () => {} }));
vi.mock("../DiffWindow", () => ({ showDiffWindow: mocks.diffWindow }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      vcsCreatePatch: mocks.createPatch,
      vcsDiffWithWorktree: mocks.worktree,
      vcsDiffRevisions: mocks.revisions,
      vcsComparePaths: mocks.comparePaths,
      jvmFilePresentations: mocks.presentations,
      windowOpenComparison: mocks.openComparison,
    },
  };
});
vi.mock("@/ui/icons", async (original) => ({
  ...(await original<typeof import("@/ui/icons")>()),
  Icon: ({ name }: { name: string }) => <span data-testid={`icon-${name}`} />,
}));
vi.mock("../diffInput", async (original) => {
  const real = await original<typeof import("../diffInput")>();
  return { ...real, openVcsDiff: mocks.openDiff, openDiff: mocks.openTab };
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
      openTabs: mocks.openTabs,
      closeInput: mocks.closeInput,
      activeInput: mocks.activeInput,
      onActiveInputChange: mocks.onActiveInputChange,
    }),
  };
});
import { ContextMenuHost } from "@/ui";
import { VcsDialogHost } from "../dialogs";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { isToolWindowVisible } from "@/workbench/toolwindows/store";
import { useContributions } from "@/workbench/contributions";
import {
  ChangesBetweenDialog,
  comparisonDiffData,
  showCompareVersions,
  showPathComparison,
  type ComparisonFile,
} from "../operations";
import { CompareTabs, CompareToolWindow, showWorktreeComparison, useCompareTool } from "../compareTool";
import { registerVcsActions } from "../actions";
import { registerCompareActions } from "../compare";
import { combinedDiffInput, diffInput, type DiffData } from "../diffInput";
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
    mocks.activeInput.mockReturnValue(null);
    mocks.onActiveInputChange.mockReturnValue(() => {});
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
    useCompareTool.getState().show(from, null);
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

  it("highlights the file of the active diff tab in the tree as the tab changes", async () => {
    render(<CompareToolWindow />);
    const jump = screen.getByRole("button", { name: "Jump to Source" });
    expect(jump).toBeDisabled();
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    await waitFor(() => expect(useCompareTool.getState().files).toHaveLength(3));
    const emitActiveInput = (input: EditorInput | null) => {
      mocks.activeInput.mockReturnValue(input);
      const calls = mocks.onActiveInputChange.mock.calls;
      const listener = calls[calls.length - 1]?.[0];
      act(() => listener?.(input));
    };
    const files = useCompareTool.getState().files;
    emitActiveInput(
      diffInput(
        comparisonDiffData(
          files.find((f) => f.path === "src/app.ts")!,
          from,
          null,
          false,
        ),
      ),
    );
    await waitFor(() =>
      expect(screen.getByText("app.ts").closest('[role="treeitem"]')).toHaveAttribute("aria-selected", "true"),
    );
    expect(jump).toBeEnabled();
    emitActiveInput(
      diffInput(
        comparisonDiffData(
          files.find((f) => f.path === "src/new.ts")!,
          from,
          null,
          false,
        ),
      ),
    );
    await waitFor(() =>
      expect(screen.getByText("new.ts").closest('[role="treeitem"]')).toHaveAttribute("aria-selected", "true"),
    );
    expect(screen.getByText("app.ts").closest('[role="treeitem"]')).toHaveAttribute("aria-selected", "false");
    fireEvent.click(jump);
    expect(mocks.openFile).toHaveBeenCalledWith("/workspace/client/src/new.ts", { focus: true });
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
    useCompareTool.getState().show(ref, null, roots);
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

    act(() => useCompareTool.getState().show(ref, null, [roots[0]!]));
    expect(await screen.findAllByText("app.ts")).toHaveLength(1);
    expect(mocks.worktree).toHaveBeenLastCalledWith(roots[0], ref.rev);

    act(() => useCompareTool.getState().show(ref, null, [roots[0]!]));
    expect(await screen.findAllByText("app.ts")).toHaveLength(1);
    expect(mocks.worktree).toHaveBeenCalledTimes(4);
  });

  it("keeps results from repositories it can compare and names the repository that failed", async () => {
    useCompareTool.getState().show(from, null, ["/workspace/client", "/workspace/server"]);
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

  it("shows the declaration icon of a working tree file when comparing two revisions", async () => {
    mocks.presentations.mockResolvedValue({
      status: "ok",
      data: [{ path: "/workspace/client/src/PricingRule.java", presentation: { kind: "interface" } }],
    });
    mocks.revisions.mockResolvedValue({ status: "ok", data: [{ ...modified, path: "src/PricingRule.java" }] });
    render(<ChangesBetweenDialog from={from} to={{ rev: "next", label: "next" }} onClose={() => {}} />);
    expect(await screen.findByTestId("icon-interface")).toBeInTheDocument();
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

  it("opens the right-clicked file with the comparison chain in the default viewer or an editor tab", async () => {
    mocks.openTab.mockResolvedValue(undefined);
    mocks.openDiff.mockResolvedValue(undefined);
    render(
      <>
        <CompareToolWindow />
        <ContextMenuHost />
      </>,
    );
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    fireEvent.contextMenu(screen.getByText("new.ts"));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Show Diff(?! in)/ }));
    const data = mocks.openDiff.mock.calls[0]![0] as DiffData;
    expect(data.path).toBe("/workspace/client/src/new.ts");
    expect(data.left.type).toBe("worktree");
    expect(data.chain).toHaveLength(3);
    fireEvent.contextMenu(screen.getByText("new.ts"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Show Diff in a New Tab" }));
    expect(mocks.openTab.mock.calls[0]![0]).toEqual(data);
  });

  it("opens and copies the clicked file using its own repository", async () => {
    render(
      <>
        <CompareToolWindow />
        <ContextMenuHost />
      </>,
    );
    const file = await screen.findByText("app.ts");
    fireEvent.contextMenu(file);
    fireEvent.click(screen.getByRole("menuitem", { name: /^Jump to Source/ }));
    expect(mocks.openFile).toHaveBeenCalledWith("/workspace/client/src/app.ts", { focus: true });
    fireEvent.contextMenu(file);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Path" }));
    expect(mocks.copy).toHaveBeenLastCalledWith("/workspace/client/src/app.ts");
    fireEvent.contextMenu(file);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy File Name" }));
    expect(mocks.copy).toHaveBeenLastCalledWith("app.ts");
  });

  it("offers Get but disables Jump to Source for a deleted file", async () => {
    mocks.getFiles.mockResolvedValue(true);
    render(
      <>
        <CompareToolWindow />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(await screen.findByText("old.ts"));
    expect(screen.getByRole("menuitem", { name: /^Jump to Source/ })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: "Get" }));
    const path = "/workspace/client/src/old.ts";
    expect(mocks.getFiles).toHaveBeenCalledWith([{ path, from: { path, rev: "main" } }]);
    await waitFor(() => expect(mocks.worktree).toHaveBeenCalledTimes(2));
  });

  it.each([
    { two: false, swap: false, before: "main", after: null },
    { two: false, swap: true, before: null, after: "main" },
    { two: true, swap: false, before: "next", after: "main" },
  ])("exports a rename between $before and $after with both paths", async ({ two, swap, before, after }) => {
    const result = { status: "ok", data: [{ ...modified, kind: "renamed", oldPath: "src/prev.ts" }] };
    mocks.revisions.mockResolvedValue(result);
    mocks.worktree.mockResolvedValue(result);
    mocks.createPatch.mockResolvedValue({ status: "ok", data: "" });
    useCompareTool
      .getState()
      .show(from, two ? { rev: "next", label: "next" } : null, undefined, undefined, "/workspace/client");
    render(
      <>
        <CompareToolWindow />
        <ContextMenuHost />
        <VcsDialogHost />
      </>,
    );
    const file = await screen.findByText("app.ts");
    if (swap) fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    fireEvent.contextMenu(file);
    if (two) expect(screen.queryByRole("menuitem", { name: "Get" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Create Patch…" }));
    if (two) fireEvent.click(screen.getByRole("checkbox", { name: "Reverse patch" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(mocks.createPatch).toHaveBeenCalledWith(
        "/workspace/client",
        {
          from: "revisions",
          before,
          after,
          paths: ["src/app.ts", "src/prev.ts"],
        },
        "/workspace/client",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  });

  it("gets the selected file from the compared revision and reloads the list", async () => {
    mocks.getFiles.mockResolvedValue(true);
    render(<CompareToolWindow />);
    const get = screen.getByRole("button", { name: "Get" });
    expect(get).toBeDisabled();
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    expect(get).toBeEnabled();
    expect(mocks.worktree).toHaveBeenCalledTimes(1);
    fireEvent.click(get);
    await waitFor(() => expect(mocks.worktree).toHaveBeenCalledTimes(2));
    expect(mocks.getFiles).toHaveBeenCalledWith([
      { path: "/workspace/client/src/app.ts", from: { path: "/workspace/client/src/app.ts", rev: "main" } },
    ]);
    expect(screen.getByRole("button", { name: "Get" })).toBeDisabled();
  });

  it("keeps the list when Get is cancelled, and has no Get between two revisions", async () => {
    mocks.getFiles.mockResolvedValue(false);
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Get" }));
    await waitFor(() => expect(mocks.getFiles).toHaveBeenCalledOnce());
    expect(mocks.worktree).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Get" })).toBeEnabled();
    cleanup();
    mocks.revisions.mockResolvedValue({ status: "ok", data: [modified] });
    act(() => useCompareTool.getState().show(from, { rev: "next", label: "next" }));
    render(<CompareToolWindow />);
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Get" })).toBeNull();
  });

  const revisionFile = (name: string) => {
    const path = `/workspace/client/src/${name}`;
    return { path, from: { path, rev: "main" } };
  };

  it("gets every file under a right-clicked folder from the compared revision", async () => {
    mocks.getFiles.mockResolvedValue(true);
    render(
      <>
        <CompareToolWindow />
        <ContextMenuHost />
      </>,
    );
    await screen.findByText("app.ts");
    fireEvent.contextMenu(screen.getByText("src"));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Get"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Get" }));
    // The added file is deleted; the others take the revision's content.
    expect(mocks.getFiles).toHaveBeenCalledWith([
      revisionFile("app.ts"),
      { path: "/workspace/client/src/new.ts" },
      revisionFile("old.ts"),
    ]);
    await waitFor(() => expect(mocks.worktree).toHaveBeenCalledTimes(2));
  });

  it("gets the files under a selected folder from the toolbar, and nothing after the reload", async () => {
    mocks.getFiles.mockResolvedValue(true);
    render(<CompareToolWindow />);
    await screen.findByText("app.ts");
    const get = screen.getByRole("button", { name: "Get" });
    fireEvent.mouseDown(screen.getByText("src"), { button: 0 });
    expect(get).toBeEnabled();
    fireEvent.click(get);
    await waitFor(() => expect(mocks.worktree).toHaveBeenCalledTimes(2));
    expect(mocks.getFiles.mock.calls[0]![0]).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Get" })).toBeDisabled();
  });

  it("gets all selected files from a file's context menu, and only the clicked one outside the selection", async () => {
    mocks.getFiles.mockResolvedValue(false);
    render(
      <>
        <CompareToolWindow />
        <ContextMenuHost />
      </>,
    );
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    fireEvent.mouseDown(screen.getByText("old.ts"), { button: 0, metaKey: true });
    fireEvent.contextMenu(screen.getByText("old.ts"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Get" }));
    expect(mocks.getFiles).toHaveBeenLastCalledWith([revisionFile("app.ts"), revisionFile("old.ts")]);
    fireEvent.click(screen.getByRole("button", { name: "Get" }));
    expect(mocks.getFiles).toHaveBeenLastCalledWith([revisionFile("app.ts"), revisionFile("old.ts")]);
    fireEvent.contextMenu(screen.getByText("new.ts"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Get" }));
    expect(mocks.getFiles).toHaveBeenLastCalledWith([{ path: "/workspace/client/src/new.ts" }]);
  });

  it("gets only the right-clicked repository's files in a multi-repository comparison", async () => {
    const roots = ["/workspace/client", "/workspace/server"];
    useVcs.setState({ roots, repo: "/workspace/client" });
    useCompareTool.getState().show(from, null, roots);
    mocks.worktree.mockResolvedValue({ status: "ok", data: [modified] });
    mocks.getFiles.mockResolvedValue(false);
    render(
      <>
        <CompareToolWindow />
        <ContextMenuHost />
      </>,
    );
    await screen.findAllByText("app.ts");
    fireEvent.contextMenu(screen.getByText("server"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Get" }));
    const path = "/workspace/server/src/app.ts";
    expect(mocks.getFiles).toHaveBeenCalledWith([{ path, from: { path, rev: "main" } }]);
  });

  it("has no folder context menu between two revisions", async () => {
    mocks.revisions.mockResolvedValue({ status: "ok", data: [modified] });
    act(() => useCompareTool.getState().show(from, { rev: "next", label: "next" }));
    render(
      <>
        <CompareToolWindow />
        <ContextMenuHost />
      </>,
    );
    await screen.findByText("app.ts");
    fireEvent.contextMenu(screen.getByText("src"));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(mocks.getFiles).not.toHaveBeenCalled();
  });

  it("gets the files under a selected folder from the comparison dialog", async () => {
    mocks.getFiles.mockResolvedValue(true);
    render(<ChangesBetweenDialog from={from} to={null} repo="/workspace/client" onClose={() => {}} native />);
    await screen.findByText("app.ts");
    const get = screen.getByRole("button", { name: "Get" });
    expect(get).toBeDisabled();
    fireEvent.mouseDown(screen.getByText("src"), { button: 0 });
    expect(get).toBeEnabled();
    fireEvent.click(get);
    await waitFor(() => expect(mocks.worktree).toHaveBeenCalledTimes(2));
    expect(mocks.getFiles.mock.calls[0]![0]).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Get" })).toBeDisabled();
  });

  it("has no Jump to Source for a file deleted from the working tree", async () => {
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("old.ts"), { button: 0 });
    expect(screen.getByRole("button", { name: "Jump to Source" })).toBeDisabled();
  });

  it("drops the selection when another comparison tab is shown", async () => {
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    const first = useCompareTool.getState().activeId!;
    act(() => useCompareTool.getState().show({ rev: "dev", label: "dev" }, null));
    fireEvent.mouseDown(await screen.findByText("new.ts"), { button: 0 });
    act(() => useCompareTool.getState().activate(first));
    expect(screen.getByRole("button", { name: "Jump to Source" })).toBeDisabled();
  });

  it("refreshes through its action, clearing the selection and keeping the repository", async () => {
    showWorktreeComparison("main", "main");
    const offs = registerCompareActions();
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    mocks.worktree.mockResolvedValueOnce({ status: "ok", data: [] });
    act(() => useVcs.setState({ repo: "/workspace/server" }));
    await act(async () => void (await executeAction("vcs.compare.refresh")));
    await waitFor(() => expect(mocks.worktree).toHaveBeenCalledTimes(2));
    expect(mocks.worktree).toHaveBeenLastCalledWith("/workspace/client", "main");
    expect(screen.getByRole("button", { name: "Show Diff" })).toBeDisabled();
    offs();
  });

  it("jumps to the source from the focused tree with the Jump to Source shortcut", async () => {
    const offs = registerCompareActions();
    const uninstall = installKeyboardDispatcher();
    render(<CompareToolWindow />);
    fireEvent.mouseDown(await screen.findByText("app.ts"), { button: 0 });
    const tree = screen.getByRole("tree", { name: "Changed files" });
    act(() => tree.focus());
    fireEvent.keyDown(tree, { key: "F4", code: "F4" });
    await waitFor(() => expect(mocks.openFile).toHaveBeenCalledWith("/workspace/client/src/app.ts", { focus: true }));
    expect(mocks.openDiff).not.toHaveBeenCalled();
    uninstall();
    offs();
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

describe("comparison tabs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openTabs.mockReturnValue([]);
    mocks.openDiff.mockResolvedValue(undefined);
    useProject.setState({ project: { root: "/workspace", name: "workspace" } as never });
    useVcs.setState({ available: true, root: "/workspace", roots: ["/workspace/client"], repo: "/workspace/client" });
    mocks.worktree.mockResolvedValue({ status: "ok", data: [modified] });
    mocks.revisions.mockResolvedValue({ status: "ok", data: [modified] });
    mocks.comparePaths.mockResolvedValue({
      status: "ok",
      data: { skippedPaths: [], repositories: [{ root: "/workspace/client", revision: "main", files: [modified] }] },
    });
  });
  afterEach(() => {
    cleanup();
    useCompareTool.getState().close();
    useProject.setState({ project: null });
  });

  const strip = () => screen.getByRole("tablist", { name: "Comparisons" });
  const renderCompare = () =>
    render(
      <>
        <CompareTabs />
        <CompareToolWindow />
      </>,
    );

  it("opens each comparison as its own tab, titled after what is compared", async () => {
    useCompareTool.getState().show({ rev: "main", label: "main" }, { rev: "next", label: "next" });
    useCompareTool.getState().show({ rev: "dev", label: "dev" }, null);
    renderCompare();
    const tabs = within(strip()).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual([
      "Changes between main and next",
      "Changes between dev and Local Working Tree",
    ]);
    // The newest tab is active: only its comparison is loaded.
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(mocks.worktree).toHaveBeenCalledWith("/workspace/client", "dev");
    expect(mocks.revisions).not.toHaveBeenCalled();

    // Refresh rereads the active comparison and keeps the window open (#9418).
    const offs = registerCompareActions();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(mocks.worktree).toHaveBeenCalledTimes(2));
    expect(strip()).toBeInTheDocument();
    offs();
  });

  it("switches between comparisons with their tabs, and closes them individually", async () => {
    useCompareTool.getState().show({ rev: "main", label: "main" }, { rev: "next", label: "next" });
    useCompareTool.getState().show({ rev: "dev", label: "dev" }, null);
    renderCompare();
    const tabs = () => within(strip()).getAllByRole("tab");
    fireEvent.click(tabs()[0]!);
    expect(tabs()[0]).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(mocks.revisions).toHaveBeenCalledWith("/workspace/client", "main", "next");

    const closeButtons = () => within(strip().parentElement!).getAllByRole("button", { name: "Close Tab" });
    // Closing the active dev tab falls back to the remaining comparison.
    fireEvent.click(closeButtons()[1]!);
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0]).toHaveAttribute("aria-selected", "true");
    expect(within(strip()).getByRole("tab", { name: "Changes between main and next" })).toBeInTheDocument();
    fireEvent.click(closeButtons()[0]!);
    // The last close clears the comparison (and the tool window body) entirely.
    expect(screen.queryByRole("tablist", { name: "Comparisons" })).toBeNull();
  });

  it("shows a tab's loaded comparison again without reloading it when switching back", async () => {
    useCompareTool.getState().show({ rev: "main", label: "main" }, { rev: "next", label: "next" });
    useCompareTool.getState().show({ rev: "dev", label: "dev" }, null);
    renderCompare();
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(mocks.worktree).toHaveBeenCalledTimes(1);
    const tabs = () => within(strip()).getAllByRole("tab");
    fireEvent.click(tabs()[0]!);
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(mocks.revisions).toHaveBeenCalledTimes(1);
    fireEvent.click(tabs()[1]!);
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(mocks.worktree).toHaveBeenCalledTimes(1);
    expect(mocks.revisions).toHaveBeenCalledTimes(1);
  });

  it("keeps the shown list up while Refresh rereads the comparison", async () => {
    let finish: (value: { status: "ok"; data: ComparisonFile[] }) => void = () => {};
    const pending = new Promise<{ status: "ok"; data: ComparisonFile[] }>((resolve) => {
      finish = resolve;
    });
    useCompareTool.getState().show({ rev: "dev", label: "dev" }, null);
    renderCompare();
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    mocks.worktree.mockReturnValueOnce(pending);
    const offs = registerCompareActions();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(mocks.worktree).toHaveBeenCalledTimes(2));
    expect(screen.getByText("app.ts")).toBeInTheDocument();
    finish({ status: "ok", data: [{ ...modified, path: "src/next.ts" }] });
    expect(await screen.findByText("next.ts")).toBeInTheDocument();
    expect(screen.queryByText("app.ts")).toBeNull();
    offs();
  });

  it("hides the window when its last header tab closes", async () => {
    showWorktreeComparison("main", "main");
    renderCompare();
    await screen.findByText("app.ts");
    expect(isToolWindowVisible("compare")).toBe(true);
    fireEvent.click(within(strip().parentElement!).getByRole("button", { name: "Close Tab" }));
    expect(isToolWindowVisible("compare")).toBe(false);
    expect(useContributions.getState().toolWindows.has("compare")).toBe(false);
  });

  it("shows the number of open comparisons as the Compare tool window's badge", () => {
    function BadgeProbe() {
      const badge = useContributions((s) => s.toolWindows.get("compare")?.useBadge);
      return <span data-testid="badge">{badge ? badge() : "unregistered"}</span>;
    }
    const renderBadge = () => render(<BadgeProbe />);
    showWorktreeComparison("main", "main");
    const reg = useContributions.getState().toolWindows.get("compare");
    expect(reg?.headerContent).toBe(CompareTabs);
    expect(reg?.tabsReplaceTitle).toBe(true);
    let view = renderBadge();
    expect(screen.getByTestId("badge")).toHaveTextContent("1");
    view.unmount();
    act(() => useCompareTool.getState().show({ rev: "dev", label: "dev" }, null));
    view = renderBadge();
    expect(screen.getByTestId("badge")).toHaveTextContent("2");
    view.unmount();
    act(() => useCompareTool.getState().close());
    view = renderBadge();
    // No open comparison: the stripe hides the badge.
    expect(screen.getByTestId("badge")).toBeEmptyDOMElement();
    view.unmount();
  });

  it("opens Git Log Compare Versions in the Compare tool window instead of a comparison window", async () => {
    renderCompare();
    showCompareVersions({ id: "aaa11111zz" } as never, { id: "bbb22222zz" } as never);
    expect(mocks.openComparison).not.toHaveBeenCalled();
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(within(strip()).getByRole("tab", { name: "Changes between aaa11111 and bbb22222" })).toBeInTheDocument();
    expect(mocks.revisions).toHaveBeenCalledWith("/workspace/client", "aaa11111zz", "bbb22222zz");
  });

  it("opens Compare with Branch… on a folder in the Compare tool window instead of a comparison window", async () => {
    renderCompare();
    showPathComparison(["/workspace/client/src"], "main", null);
    expect(mocks.openComparison).not.toHaveBeenCalled();
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(
      within(strip()).getByRole("tab", { name: "Changes between main and Local Working Tree" }),
    ).toBeInTheDocument();
    expect(mocks.comparePaths).toHaveBeenCalledWith(["/workspace/client/src"], "main", null, expect.anything());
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
    useCompareTool.getState().show(from, null);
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

  it("swaps the comparison from the tree using the configured diff shortcut", async () => {
    cleanups.push(registerCompareActions());
    bind({ "diff.swapSides": ["Ctrl+D"] });
    render(<CompareToolWindow />);
    await pressOn("app.ts");
    await waitFor(() => expect(useCompareTool.getState().swapped).toBe(true));
    expect(screen.getByRole("button", { name: "Swap Sides" })).toHaveAttribute("aria-pressed", "true");
  });

  it("shows the same chained diff from the toolbar and shortcut before a file is selected", async () => {
    bind({ "vcs.showDiff": ["Ctrl+D"] });
    render(<CompareToolWindow />);
    await screen.findByText("app.ts");
    const button = screen.getByRole("button", { name: "Show Diff" });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    act(() => button.focus());
    fireEvent.keyDown(button, ctrlD);
    await waitFor(() => expect(mocks.openDiff).toHaveBeenCalledTimes(2));
    const data = mocks.openDiff.mock.calls[0]![0] as DiffData;
    expect(data.path).toBe("/workspace/client/src/app.ts");
    expect(data.chain).toHaveLength(2);
    expect(mocks.openDiff.mock.calls[1]![0]).toEqual(data);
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
