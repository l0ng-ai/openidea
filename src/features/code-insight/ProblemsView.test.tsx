import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Diagnostic } from "@/bindings";
import { ProblemsView } from "./ProblemsView";
import { useProblemsHeaderMenu, useProblemsOptions, useProblemsView } from "./problemsViewState";
import { applyDiagnosticsEvent, clearProblems } from "./problemsStore";

const problem = (line: number, message: string, code: string | null = null): Diagnostic =>
  ({
    range: { start: { line, col: 0 }, end: { line, col: 4 } },
    severity: "error",
    message,
    source: null,
    code,
  }) as Diagnostic;

/** The tree row showing `text`, and its depth (1: a file). */
const row = (text: string) => screen.getByText(text).closest("[role=treeitem]")!;
const level = (text: string) => Number(row(text).getAttribute("aria-level"));

function HeaderMenu() {
  const items = useProblemsHeaderMenu();
  return (
    <>
      {items.map((item) =>
        "label" in item && "run" in item ? (
          <button key={item.label} type="button" aria-pressed={item.checked} onClick={() => item.run?.()}>
            {item.label}
          </button>
        ) : null,
      )}
    </>
  );
}

describe("ProblemsView", () => {
  const initialView = useProblemsView.getState();
  const initialOptions = useProblemsOptions.getState();
  afterEach(() => {
    act(() => {
      clearProblems();
      useProblemsView.setState(initialView);
      useProblemsOptions.setState(initialOptions, true);
    });
  });

  it("expands and collapses every file from the toolbar, as IDEA", () => {
    act(() => {
      clearProblems();
      applyDiagnosticsEvent("/p/src/a.ts", "lsp", [problem(0, "alpha broke")]);
      applyDiagnosticsEvent("/p/src/b.ts", "lsp", [problem(1, "beta broke"), problem(2, "gamma broke")]);
      useProblemsView.setState({ tab: "project" });
    });
    render(<ProblemsView />);

    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(screen.queryByText("alpha broke")).toBeNull();
    expect(screen.queryByText("beta broke")).toBeNull();
    expect(screen.getByText("a.ts")).toBeVisible();
    expect(screen.getByText("b.ts")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByText("alpha broke")).toBeVisible();
    expect(screen.getByText("beta broke")).toBeVisible();
    expect(screen.getByText("gamma broke")).toBeVisible();
  });

  it("leaves collapsed files collapsed on a second Collapse All and expands files reported later", () => {
    act(() => {
      clearProblems();
      applyDiagnosticsEvent("/p/src/a.ts", "lsp", [problem(0, "alpha broke")]);
      useProblemsView.setState({ tab: "project" });
    });
    render(<ProblemsView />);

    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(screen.queryByText("alpha broke")).toBeNull();

    // A file that reports after Collapse All starts expanded, as IDEA's new nodes do.
    act(() => applyDiagnosticsEvent("/p/src/c.ts", "lsp", [problem(3, "delta broke")]));
    expect(screen.getByText("delta broke")).toBeVisible();
    expect(screen.queryByText("alpha broke")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByText("alpha broke")).toBeVisible();
    expect(screen.getByText("delta broke")).toBeVisible();
  });

  it("counts typos apart from infos", () => {
    const info = (line: number, message: string) => ({ ...problem(line, message), severity: "info" as const });
    act(() => {
      clearProblems();
      applyDiagnosticsEvent("/p/src/a.ts", "lsp", [
        info(0, "a note"),
        { ...info(1, "Typo: In word 'mesage'"), typo: true } as Diagnostic,
        { ...info(2, "Typo: In word 'speling'"), typo: true } as Diagnostic,
      ]);
      useProblemsView.setState({ tab: "project" });
    });
    render(<ProblemsView />);
    expect(screen.getByText("1 info, 2 typos")).toBeVisible();
  });

  it("does nothing when there are no problems", () => {
    act(() => {
      clearProblems();
      useProblemsView.setState({ tab: "project" });
    });
    render(<ProblemsView />);
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByText("No problems found")).toBeVisible();
  });

  describe("Group by Inspection", () => {
    const report = () =>
      act(() => {
        clearProblems();
        applyDiagnosticsEvent("/p/src/a.ts", "eslint", [
          problem(0, "x is unused", "no-unused-vars"),
          problem(1, "use ===", "eqeqeq"),
          problem(2, "y is unused", "no-unused-vars"),
        ]);
        applyDiagnosticsEvent("/p/src/a.ts", "", [problem(3, "no producer")]);
        useProblemsView.setState({ tab: "project" });
      });

    it("is off by default and toggled from the options menu", () => {
      render(<HeaderMenu />);
      const item = screen.getByRole("button", { name: "Group by Inspection" });
      expect(item).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(item);
      expect(useProblemsOptions.getState().groupByInspection).toBe(true);
    });

    it("lists a file's problems under their inspection, in the order of each one's first problem", () => {
      report();
      act(() => useProblemsOptions.setState({ groupByInspection: true }));
      render(<ProblemsView />);

      const groups = screen.getAllByRole("treeitem").filter((r) => r.getAttribute("aria-level") === "2");
      expect(groups.map((r) => r.textContent)).toEqual([
        "eslint no-unused-vars2 errors",
        "eslint eqeqeq1 error",
        "no producer:4",
      ]);
      expect(level("x is unused")).toBe(3);
      expect(level("y is unused")).toBe(3);
      expect(level("use ===")).toBe(3);
      // A problem no inspection reported stays right under its file, as in IDEA.
      expect(level("no producer")).toBe(2);
      expect(level("a.ts")).toBe(1);
    });

    it("shows problems right under their file when it is off", () => {
      report();
      render(<ProblemsView />);
      expect(screen.queryByText("eslint no-unused-vars")).toBeNull();
      expect(level("x is unused")).toBe(2);
      expect(level("use ===")).toBe(2);
    });

    it("collapses and expands the inspections with the files", () => {
      report();
      act(() => useProblemsOptions.setState({ groupByInspection: true }));
      render(<ProblemsView />);
      const toggle = (text: string) =>
        fireEvent.mouseDown(row(text).querySelector("[data-tree-toggle]")!, { button: 0 });

      toggle("eslint eqeqeq");
      expect(screen.queryByText("use ===")).toBeNull();
      expect(screen.getByText("x is unused")).toBeVisible();

      // Collapse All closes the inspections too: reopening the file shows them closed.
      fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
      toggle("a.ts");
      expect(row("eslint no-unused-vars")).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText("x is unused")).toBeNull();
      expect(screen.getByText("no producer")).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
      expect(screen.getByText("x is unused")).toBeVisible();
      expect(screen.getByText("use ===")).toBeVisible();

      // Closing one file with its chevron closes its inspections too, as Collapse All does.
      toggle("a.ts");
      toggle("a.ts");
      expect(row("eslint eqeqeq")).toHaveAttribute("aria-expanded", "false");

      // Expand All while not grouping still opens the inspections for when grouping comes back.
      act(() => useProblemsOptions.setState({ groupByInspection: false }));
      fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
      act(() => useProblemsOptions.setState({ groupByInspection: true }));
      expect(row("eslint eqeqeq")).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("use ===")).toBeVisible();
    });
  });
});
