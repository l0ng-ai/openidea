import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CoverageSuite, FileCoverage } from "@/platform/ipc";
import { CoverageHeaderActions, CoverageTabs, CoverageView } from "./CoverageView";
import { setLocalChanges } from "@/workbench/contributions";
import { addSuite, resetCoverage, setHideFullyCovered, setShowOnlyModified, showSuites, useCoverage } from "./store";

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
