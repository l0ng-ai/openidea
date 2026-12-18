import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CoverageSuite, FileCoverage } from "@/platform/ipc";
import { CoverageHeaderActions, CoverageView } from "./CoverageView";
import { addSuite, resetCoverage, setHideFullyCovered, useCoverage } from "./store";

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

describe("CoverageView", () => {
  afterEach(() => {
    act(() => {
      resetCoverage();
      setHideFullyCovered(false);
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
});
