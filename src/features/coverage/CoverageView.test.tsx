import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoverageSuite, FileCoverage, ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { CoverageHeaderActions, CoverageTabs, CoverageView } from "./CoverageView";
import {
  provideEditorService,
  setLocalChanges,
  ToolWindowShownProvider,
  type EditorInput,
  type EditorService,
} from "@/workbench/contributions";
import { addSuite, resetCoverage, setHideFullyCovered, setShowOnlyModified, showSuites, useCoverage } from "./store";
import { useCoverageHeaderMenu, useCoverageViewOptions } from "./viewOptions";

const file = (path: string, covered: number, total: number): FileCoverage => ({
  path,
  lines: [],
  linesCovered: covered,
  linesTotal: total,
  branchesCovered: 0,
  branchesTotal: 0,
});
const suite = (files: FileCoverage[]): CoverageSuite => ({ runner: "t", hasBranches: false, files });

function renderWindow() {
  render(
    <>
      <CoverageHeaderActions />
      <CoverageView />
    </>,
  );
  return screen.getByRole("button", { name: "Hide Fully Covered Files" });
}

let clearChanges: (() => void) | undefined;
const changed = (...paths: string[]) =>
  act(() => {
    clearChanges = setLocalChanges("git", [
      { id: "default", name: "Changes", active: true, files: paths.map((path) => ({ path })) },
    ]);
  });

describe("CoverageView", () => {
  afterEach(() => {
    act(() => {
      resetCoverage();
      setHideFullyCovered(false);
      setShowOnlyModified(false);
      clearChanges?.();
      clearChanges = undefined;
    });
  });

  it("hides fully covered files from the toolbar filter, as IDEA's Hide Fully Covered Classes", () => {
    act(() => void addSuite("tests", suite([file("/p/src/done.rs", 3, 3), file("/p/src/todo.rs", 1, 4)])));
    const filter = renderWindow();
    expect(filter).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("done.rs")).toBeVisible();

    fireEvent.click(filter);
    expect(filter).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("done.rs")).toBeNull();
    expect(screen.getByText("todo.rs")).toBeVisible();
    expect(useCoverage.getState().hideFullyCovered).toBe(true);

    fireEvent.click(filter);
    expect(screen.getByText("done.rs")).toBeVisible();
  });

  it("says so when the filter hides every file", () => {
    act(() => {
      addSuite("tests", suite([file("/p/a.rs", 2, 2)]));
      setHideFullyCovered(true);
    });
    renderWindow();
    expect(screen.getByText("All files are fully covered")).toBeVisible();
    expect(screen.queryByText("The report covers no files")).toBeNull();
  });

  it("keeps the no-files message for an empty report and disables the filter without a suite", () => {
    const filter = renderWindow();
    expect(filter).toBeDisabled();
    act(() => {
      addSuite("tests", suite([]));
      setHideFullyCovered(true);
    });
    expect(screen.getByText("The report covers no files")).toBeVisible();
  });

  it("shows only files with local changes, following the change lists, as IDEA's Show Only Modified", () => {
    changed("/p/src/todo.rs");
    act(() => void addSuite("tests", suite([file("/p/src/done.rs", 3, 3), file("/p/src/todo.rs", 1, 4)])));
    renderWindow();
    const filter = screen.getByRole("button", { name: "Show Only Modified Files" });
    expect(filter).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("done.rs")).toBeVisible();

    fireEvent.click(filter);
    expect(filter).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("done.rs")).toBeNull();
    expect(screen.getByText("todo.rs")).toBeVisible();

    // A new change shows up; a committed (no longer changed) file goes away.
    changed("/p/src/done.rs");
    expect(screen.getByText("done.rs")).toBeVisible();
    expect(screen.queryByText("todo.rs")).toBeNull();

    fireEvent.click(filter);
    expect(screen.getByText("todo.rs")).toBeVisible();
  });

  it("disables the filter and ignores it without a VCS provider", () => {
    act(() => {
      addSuite("tests", suite([file("/p/a.rs", 1, 2)]));
      setShowOnlyModified(true);
    });
    renderWindow();
    expect(screen.getByRole("button", { name: "Show Only Modified Files" })).toBeDisabled();
    expect(screen.getByText("a.rs")).toBeVisible();
    changed();
    expect(screen.getByRole("button", { name: "Show Only Modified Files" })).toBeEnabled();
    expect(screen.queryByText("a.rs")).toBeNull();
  });

  it("leaves out deleted files and says why the filtered tree is empty", () => {
    act(() => {
      clearChanges = setLocalChanges("git", [
        { id: "default", name: "Changes", active: true, files: [{ path: "/p/a.rs", deleted: true }] },
      ]);
      addSuite("tests", suite([file("/p/a.rs", 1, 2), file("/p/b.rs", 2, 2)]));
      setShowOnlyModified(true);
    });
    renderWindow();
    expect(screen.getByText("No modified files in the report")).toBeVisible();

    changed("/p/b.rs");
    expect(screen.getByText("b.rs")).toBeVisible();
    act(() => setHideFullyCovered(true));
    expect(screen.getByText("All modified files are fully covered")).toBeVisible();
    expect(screen.queryByText("All files are fully covered")).toBeNull();
  });

  it("gives merged suites a tab of their own, with the suites' files in one tree", () => {
    act(() => {
      const unit = addSuite("unit", suite([file("/p/a.rs", 1, 2)]));
      const e2e = addSuite("e2e", { ...suite([file("/p/b.rs", 1, 2)]), hasBranches: true });
      showSuites([unit.id, e2e.id]);
    });
    render(<CoverageTabs />);
    renderWindow();
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["e2e + unit", "e2e", "unit"]);
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("e2e + unit");
    expect(screen.getByText("a.rs")).toBeVisible();
    expect(screen.getByText("b.rs")).toBeVisible();
    expect(screen.getByRole("columnheader", { name: "Branch, %" })).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "unit" }));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.queryByText("b.rs")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Branch, %" })).toBeNull();
  });
});

describe("CoverageView following the editor", () => {
  let active: string | null = null;
  const listeners = new Set<() => void>();
  const activate = (path: string | null) =>
    act(() => {
      active = path;
      for (const fn of listeners) fn();
    });
  const openFile = vi.fn<EditorService["openFile"]>();
  const files = ["/p/src/a.rs", "/p/src/deep/b.rs", "/p/src/deep/c.rs", "/p/lib/d.rs"];
  const row = (name: string) => screen.getByRole("treeitem", { name: new RegExp(`^${name}`) });
  const selected = () => screen.queryAllByRole("treeitem", { selected: true }).map((e) => e.dataset.treeKey);

  beforeEach(() => {
    active = null;
    listeners.clear();
    useProject.setState({ project: { root: "/p" } as ProjectInfo });
    openFile.mockReset().mockResolvedValue();
    provideEditorService({
      openFile,
      activeInput: () => (active ? ({ kind: "file", path: active } as unknown as EditorInput) : null),
      onActiveInputChange: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as EditorService);
    act(() => void addSuite("tests", suite(files.map((path) => file(path, 1, 2)))));
  });
  afterEach(() => {
    act(() => {
      resetCoverage();
      setHideFullyCovered(false);
      useProject.setState({ project: null });
      useCoverageViewOptions.setState({ selectOpened: false, navigateOnClick: false });
    });
    localStorage.clear();
  });

  it("offers both options off by default in the ⋮ menu and remembers them", () => {
    function Menu() {
      return useCoverageHeaderMenu().map((item) =>
        "run" in item ? (
          <button key={item.id} type="button" aria-pressed={!!item.checked} onClick={() => item.run?.()}>
            {item.label}
          </button>
        ) : null,
      );
    }
    render(<Menu />);
    for (const name of ["Always Select Opened File", "Navigate with Single Click"]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(screen.getByRole("button", { name }));
      expect(screen.getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
    }
    expect(JSON.parse(localStorage.getItem("openidea.coverage.view.v1")!)).toEqual({
      selectOpened: true,
      navigateOnClick: true,
    });
  });

  it("selects the active tab's file, expanding only the directories above it", () => {
    useCoverageViewOptions.setState({ selectOpened: true });
    render(<CoverageView />);
    expect(screen.queryByText("b.rs")).toBeNull();
    activate("/p/src/deep/b.rs");
    expect(selected()).toEqual(["/p/src/deep/b.rs"]);
    activate("/p/lib/d.rs");
    expect(selected()).toEqual(["/p/lib/d.rs"]);
    expect(row("c\\.rs")).toBeVisible();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("selects the active file when turned on, and does nothing while off", () => {
    active = "/p/src/a.rs";
    render(<CoverageView />);
    activate("/p/src/deep/b.rs");
    expect(selected()).toEqual([]);
    expect(screen.queryByText("b.rs")).toBeNull();
    act(() => useCoverageViewOptions.setState({ selectOpened: true }));
    expect(selected()).toEqual(["/p/src/deep/b.rs"]);
  });

  it("keeps the selection for a file the tree doesn't show and when no tab is open", () => {
    useCoverageViewOptions.setState({ selectOpened: true });
    act(() => void addSuite("tests", suite([file("/p/src/a.rs", 1, 2), file("/p/src/full.rs", 2, 2)])));
    act(() => setHideFullyCovered(true));
    render(<CoverageView />);
    activate("/p/src/a.rs");
    for (const path of ["/p/README.md", "/p/src/full.rs", null]) {
      activate(path);
      expect(selected()).toEqual(["/p/src/a.rs"]);
    }
  });

  it("selects the active file once a filter stops hiding it", () => {
    useCoverageViewOptions.setState({ selectOpened: true });
    act(() => void addSuite("tests", suite([file("/p/src/a.rs", 1, 2), file("/p/src/deep/full.rs", 2, 2)])));
    act(() => setHideFullyCovered(true));
    render(<CoverageView />);
    activate("/p/src/deep/full.rs");
    expect(selected()).toEqual([]);
    act(() => setHideFullyCovered(false));
    expect(selected()).toEqual(["/p/src/deep/full.rs"]);
  });

  it("keeps top-level directories expanded by default after following a file", () => {
    useCoverageViewOptions.setState({ selectOpened: true });
    act(() => void addSuite("tests", suite([file("/p/src/full.rs", 2, 2), file("/p/src/deep/b.rs", 1, 2)])));
    act(() => setHideFullyCovered(true));
    render(<CoverageView />);
    activate("/p/src/deep/b.rs");
    // The only root was the compacted `src/deep`; now it is `src`.
    act(() => setHideFullyCovered(false));
    expect(row("full\\.rs")).toBeVisible();
  });

  it("leaves a directory collapsed by hand alone until another file is opened", () => {
    useCoverageViewOptions.setState({ selectOpened: true });
    render(<CoverageView />);
    activate("/p/src/deep/b.rs");
    fireEvent.keyDown(screen.getByRole("tree"), { key: "ArrowLeft" });
    fireEvent.keyDown(screen.getByRole("tree"), { key: "ArrowLeft" });
    expect(screen.queryByText("b.rs")).toBeNull();
    fireEvent.click(screen.getByRole("columnheader", { name: "Line, %" }));
    expect(screen.queryByText("b.rs")).toBeNull();
    activate("/p/src/deep/c.rs");
    expect(selected()).toEqual(["/p/src/deep/c.rs"]);
  });

  it("waits until the tool window is shown", () => {
    useCoverageViewOptions.setState({ selectOpened: true });
    const at = (shown: boolean) => (
      <ToolWindowShownProvider value={shown}>
        <CoverageView />
      </ToolWindowShownProvider>
    );
    const { rerender } = render(at(false));
    activate("/p/src/a.rs");
    expect(selected()).toEqual([]);
    rerender(at(true));
    expect(selected()).toEqual(["/p/src/a.rs"]);
  });

  it("opens the selected file without taking the focus, by click and arrow keys, not directories", () => {
    useCoverageViewOptions.setState({ navigateOnClick: true });
    render(<CoverageView />);
    fireEvent.mouseDown(row("a\\.rs"));
    expect(openFile).toHaveBeenCalledExactlyOnceWith("/p/src/a.rs", { focus: false, preview: true, external: false });
    openFile.mockClear();
    fireEvent.mouseDown(row("lib"));
    expect(openFile).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("tree"), { key: "ArrowDown" });
    expect(openFile).toHaveBeenCalledExactlyOnceWith("/p/lib/d.rs", expect.objectContaining({ focus: false }));
  });

  it("opens nothing on a click while off, on a right-click or for several files", () => {
    render(<CoverageView />);
    fireEvent.mouseDown(row("a\\.rs"));
    expect(openFile).not.toHaveBeenCalled();
    act(() => useCoverageViewOptions.setState({ navigateOnClick: true }));
    fireEvent.mouseDown(row("d\\.rs"), { button: 2 });
    fireEvent.mouseDown(row("a\\.rs"), { shiftKey: true });
    expect(selected().length).toBeGreaterThan(1);
    expect(openFile).not.toHaveBeenCalled();
  });

  describe("with both on", () => {
    /** Opens stay pending until settled by hand. */
    const pending: Array<() => Promise<void>> = [];
    beforeEach(() => {
      pending.length = 0;
      openFile.mockImplementation(() => new Promise<void>((resolve) => pending.push(() => act(async () => resolve()))));
      useCoverageViewOptions.setState({ selectOpened: true, navigateOnClick: true });
      render(<CoverageView />);
    });

    it("doesn't pull the selection back to a file that opens after it moved on", () => {
      fireEvent.mouseDown(row("d\\.rs"));
      fireEvent.mouseDown(row("a\\.rs"));
      activate("/p/lib/d.rs");
      expect(selected()).toEqual(["/p/src/a.rs"]);
      activate("/p/src/a.rs");
      expect(selected()).toEqual(["/p/src/a.rs"]);
    });

    it("selects a file again when its tab is reactivated while it still loads", () => {
      fireEvent.mouseDown(row("a\\.rs"));
      activate("/p/src/a.rs");
      activate("/p/lib/d.rs");
      expect(selected()).toEqual(["/p/lib/d.rs"]);
      activate("/p/src/a.rs");
      expect(selected()).toEqual(["/p/src/a.rs"]);
    });

    it("counts two opens of one file apart", async () => {
      fireEvent.mouseDown(row("a\\.rs"));
      fireEvent.mouseDown(row("d\\.rs"));
      fireEvent.mouseDown(row("a\\.rs"));
      fireEvent.mouseDown(row("src"));
      await pending[0]!();
      activate("/p/src/a.rs");
      expect(selected()).toEqual(["/p/src"]);
    });
  });
});
