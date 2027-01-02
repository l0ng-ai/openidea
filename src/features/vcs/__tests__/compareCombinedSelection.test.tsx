import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  revisions: vi.fn(),
  worktree: vi.fn(),
  comparePaths: vi.fn(),
  fileAt: vi.fn(),
  entries: vi.fn(),
  getFiles: vi.fn(),
}));
vi.mock("../logChanges", async (original) => ({
  ...(await original<typeof import("../logChanges")>()),
  getFilesFromRevision: mocks.getFiles,
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsDiffRevisions: mocks.revisions,
      vcsDiffWithWorktree: mocks.worktree,
      vcsComparePaths: mocks.comparePaths,
      vcsFileAt: mocks.fileAt,
      vcsDiffEntries: mocks.entries,
    },
  };
});

import { useProject } from "@/platform/project";
import { provideEditorService, type EditorInput } from "@/workbench/contributions";
import { setAllInOneDiff, useCombinedDiffFile, type CombinedDiffData } from "../allInOneDiff";
import { CombinedDiffTab } from "../CombinedDiff";
import { CompareToolWindow, useCompareTool } from "../compareTool";
import { combinedDiffInput, diffInput, type DiffData } from "../diffInput";
import { loadDiffOptions, saveDiffOptions } from "../diffOptions";
import { comparisonDiffData } from "../operations";
import { useVcs } from "../store";

const from = { rev: "main", label: "main" };
const to = { rev: "feature", label: "feature" };

let active: EditorInput | null = null;
const listeners = new Set<(input: EditorInput | null) => void>();
const openInput = vi.fn(async (_input: EditorInput) => undefined);
provideEditorService({
  openInput,
  openFile: vi.fn(async () => undefined),
  closeInput: vi.fn(async () => true),
  openTabs: () => (active ? [{ input: active, title: "", icon: "diff", lastActive: 1 }] : []),
  activeInput: () => active,
  onActiveInputChange: (fn: (input: EditorInput | null) => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
} as never);

const row = (name: string) => within(screen.getByRole("tree")).getByText(name).closest('[role="treeitem"]')!;
const selectedRows = () =>
  within(screen.getByRole("tree"))
    .getAllByRole("treeitem")
    .filter((item) => item.getAttribute("aria-selected") === "true");
const block = (name: string) => screen.getByRole("region", { name });
const step = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const loaded = (...names: string[]) =>
  waitFor(() => {
    // Its changes are on the overview lane once the block takes Next and Previous Difference.
    for (const name of names)
      expect(document.querySelector(`[data-overview-mark][title="${name}"]:not([data-chunk=""])`)).toBeTruthy();
  });

const diffs = () => {
  const { files, tabs, activeId, swapped } = useCompareTool.getState();
  const tab = tabs.find((t) => t.id === activeId)!;
  return files.map((file) => comparisonDiffData(file, tab.from, tab.to, swapped));
};
/** The comparison's all-in-one diff, asked for at one of its files. */
const inputAt = (at: number, items: DiffData[] = diffs()) =>
  combinedDiffInput({ items, reveal: items[at]!.path, revealKey: diffInput(items[at]!).key });
/** Shows `input` in the active editor tab. */
const show = (input: EditorInput) => {
  active = input;
  const view = render(<CombinedDiffTab input={input} />);
  act(() => listeners.forEach((listener) => listener(active)));
  return view;
};
const compare = async (files: number) => {
  render(<CompareToolWindow />);
  await waitFor(() => expect(useCompareTool.getState().files).toHaveLength(files));
};

// jsdom has no layout to scroll; the all-in-one diff moves its view as blocks above get their height.
HTMLElement.prototype.scrollBy ??= () => {};

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  active = null;
  setAllInOneDiff(true);
  saveDiffOptions({ ...loadDiffOptions(), mode: "split", collapse: false });
  useProject.setState({ project: { root: "/r", name: "r", trusted: true, isGit: true, settings: {} } as never });
  useVcs.setState({ available: true, root: "/r", roots: ["/r"], repo: "/r" });
  mocks.entries.mockResolvedValue({ status: "ok", data: [] });
  mocks.getFiles.mockResolvedValue(false);
  mocks.fileAt.mockImplementation(async (_path: string, rev: string) => ({
    status: "ok",
    data: `${rev}\nsame\nsame\n${rev}\n`,
  }));
});
afterEach(() => {
  cleanup();
  useCompareTool.getState().close();
  useProject.setState({ project: null });
});

describe("the Compare tree beside an all-in-one diff of two revisions", () => {
  beforeEach(() => {
    mocks.revisions.mockResolvedValue({
      status: "ok",
      data: ["src/index.html", "tests/stock.mjs"].map((path) => ({
        path,
        kind: "modified",
        oldPath: null,
        added: 1,
        removed: 1,
      })),
    });
    useCompareTool.getState().show(from, to, undefined, undefined, "/r");
  });

  it("follows Next and Previous Difference into another file, keeping the focus in the diff", async () => {
    await compare(2);
    show(inputAt(0));
    expect(row("index.html")).toHaveAttribute("aria-selected", "true");
    await loaded("index.html", "stock.mjs");
    // Within a file nothing new is reported, so a row clicked meanwhile stays selected.
    const reported = vi.fn();
    const off = useCombinedDiffFile.subscribe(reported);
    step("Next Difference");
    expect(block("index.html").contains(document.activeElement)).toBe(true);
    expect(reported).not.toHaveBeenCalled();
    off();

    step("Next Difference");
    await waitFor(() => expect(row("stock.mjs")).toHaveAttribute("aria-selected", "true"));
    expect(selectedRows()).toHaveLength(1);
    expect(useCompareTool.getState().current?.path).toBe("tests/stock.mjs");
    expect(block("stock.mjs").contains(document.activeElement)).toBe(true);

    step("Previous Difference");
    await waitFor(() => expect(row("index.html")).toHaveAttribute("aria-selected", "true"));
    expect(block("index.html").contains(document.activeElement)).toBe(true);
  });

  it("follows Next File and a click into a file, expanding the file's folder", async () => {
    await compare(2);
    show(inputAt(0));
    await loaded("index.html", "stock.mjs");
    const folder = row("tests");
    fireEvent.mouseDown(folder, { button: 0 });
    fireEvent.keyDown(screen.getByRole("tree"), { key: "ArrowLeft" });
    await waitFor(() => expect(within(screen.getByRole("tree")).queryByText("stock.mjs")).toBeNull());
    step("Next File");
    await waitFor(() => expect(row("stock.mjs")).toHaveAttribute("aria-selected", "true"));
    act(() => block("index.html").querySelector<HTMLElement>(".cm-content")!.focus());
    await waitFor(() => expect(row("index.html")).toHaveAttribute("aria-selected", "true"));
  });

  it("leaves a row clicked while the blocks load, and the scroll wheel, alone", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    mocks.fileAt.mockImplementation(async (_path: string, rev: string) => {
      await held;
      return { status: "ok", data: `${rev}\n` };
    });
    await compare(2);
    show(inputAt(0));
    expect(row("index.html")).toHaveAttribute("aria-selected", "true");
    fireEvent.mouseDown(row("stock.mjs"), { button: 0 });
    release();
    await loaded("index.html", "stock.mjs");
    fireEvent.wheel(document.querySelector("[data-combined-scroll]")!, { deltaY: 400 });
    expect(row("stock.mjs")).toHaveAttribute("aria-selected", "true");
    expect(row("index.html")).toHaveAttribute("aria-selected", "false");
  });

  it("ignores a background tab and an all-in-one diff of other revisions", async () => {
    await compare(2);
    const other = diffs().map((item): DiffData => ({ ...item, left: { type: "rev", rev: "older" } }));
    const background = render(<CombinedDiffTab input={inputAt(0, other)} />);
    show(inputAt(0));
    fireEvent.mouseDown(row("tests"), { button: 0 });
    fireEvent.click(within(background.container).getByRole("button", { name: "Next File" }));
    expect(selectedRows()).toEqual([row("tests")]);
    act(() => {
      active = inputAt(1, other);
      listeners.forEach((listener) => listener(active));
    });
    expect(selectedRows()).toEqual([row("tests")]);
  });

  it("keeps the file of a tab shown twice until the view that set it closes", async () => {
    await compare(2);
    const input = inputAt(0);
    const [index, stock] = diffs().map((item) => diffInput(item).key);
    const shown = () => useCombinedDiffFile.getState()[input.key]?.diff;
    const first = render(<CombinedDiffTab input={input} />, { wrapper: StrictMode });
    expect(shown()).toBe(index);
    const second = render(<CombinedDiffTab input={input} />, { wrapper: StrictMode });
    fireEvent.click(within(second.container).getByRole("button", { name: "Next File" }));
    expect(shown()).toBe(stock);
    first.unmount();
    expect(shown()).toBe(stock);
    second.unmount();
    expect(shown()).toBeUndefined();
  });
});

describe("the Compare tree beside an all-in-one diff with the working tree", () => {
  const deleted = (path: string) => ({ path, kind: "deleted", oldPath: null });

  it("gets exactly the selected rows after moving within a multi-selection and out of it", async () => {
    mocks.worktree.mockResolvedValue({ status: "ok", data: ["a.mjs", "b.mjs", "c.mjs"].map(deleted) });
    useCompareTool.getState().show(from, null, undefined, undefined, "/r");
    await compare(3);
    show(inputAt(0));
    await loaded("a.mjs", "b.mjs", "c.mjs");
    fireEvent.mouseDown(row("a.mjs"), { button: 0 });
    fireEvent.mouseDown(row("b.mjs"), { button: 0, metaKey: true });
    expect(selectedRows()).toHaveLength(2);

    const got = async () => {
      mocks.getFiles.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Get" }));
      await waitFor(() => expect(mocks.getFiles).toHaveBeenCalled());
      return (mocks.getFiles.mock.calls[0]![0] as { path: string }[]).map((file) => file.path);
    };
    step("Next File");
    expect(useCompareTool.getState().current?.path).toBe("b.mjs");
    expect(selectedRows()).toEqual([row("a.mjs"), row("b.mjs")]);
    expect(await got()).toEqual(["/r/a.mjs", "/r/b.mjs"]);

    step("Next File");
    await waitFor(() => expect(selectedRows()).toEqual([row("c.mjs")]));
    expect(await got()).toEqual(["/r/c.mjs"]);
  });

  it("swaps the sides at the active file, also when its path is listed at two revisions", async () => {
    // A nested repository's file, in the outer repository's history too.
    mocks.comparePaths.mockResolvedValue({
      status: "ok",
      data: {
        skippedPaths: [],
        repositories: [
          { root: "/r", revision: "aaa", files: [deleted("sub/a.mjs")], error: null, missingRevision: false },
          { root: "/r/sub", revision: "bbb", files: [deleted("a.mjs")], error: null, missingRevision: false },
        ],
      },
    });
    useCompareTool.getState().show(from, null, undefined, { paths: ["/r"], repositories: null });
    await compare(2);
    expect(diffs().map((item) => item.path)).toEqual(["/r/sub/a.mjs", "/r/sub/a.mjs"]);
    show(inputAt(0));
    step("Next File");
    expect(useCompareTool.getState().current?.revision).toBe("bbb");

    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    await waitFor(() => expect(openInput).toHaveBeenCalledTimes(1));
    const swapped = openInput.mock.calls[0]![0];
    expect((swapped.data as CombinedDiffData).revealKey).toBe(diffInput(diffs()[1]!).key);
    cleanup();
    render(<CompareToolWindow />);
    show(swapped);
    await waitFor(() => expect(useCompareTool.getState().current?.revision).toBe("bbb"));
  });
});
