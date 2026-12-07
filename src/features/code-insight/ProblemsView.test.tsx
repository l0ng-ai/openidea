import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Diagnostic } from "@/bindings";
import { ProblemsView, useProblemsView } from "./ProblemsView";
import { applyDiagnosticsEvent, clearProblems } from "./problemsStore";

const problem = (line: number, message: string): Diagnostic =>
  ({
    range: { start: { line, col: 0 }, end: { line, col: 4 } },
    severity: "error",
    message,
    source: null,
    code: null,
  }) as Diagnostic;

describe("ProblemsView", () => {
  const initialView = useProblemsView.getState();
  afterEach(() => {
    act(() => {
      clearProblems();
      useProblemsView.setState(initialView);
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
});
