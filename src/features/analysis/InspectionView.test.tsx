import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Diagnostic } from "@/platform/ipc";
import { resetInspection, useInspection } from "./inspect";
import { InspectionHeaderActions, InspectionView } from "./InspectionView";
import { useInspectionOptions } from "./inspectionOptions";

const treeRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/ui", async (original) => {
  const real = await original<typeof import("@/ui")>();
  const Tree = real.Tree;
  return {
    ...real,
    Tree: (props: Parameters<typeof Tree>[0]) => {
      treeRenders.n++;
      return Tree(props);
    },
  };
});

const diag = (line: number, code: string): Diagnostic => ({
  range: { start: { line, col: 0 }, end: { line, col: 4 } },
  severity: "error",
  message: `${code} at ${line}`,
  source: "ts",
  code,
  unnecessary: false,
  deprecated: false,
});

const show = (files: Array<[string, Diagnostic[]]>) =>
  act(() =>
    useInspection.setState({
      files: new Map(
        files.map(([name, diagnostics]) => [`/p/${name}`, { path: `/p/${name}`, relPath: name, diagnostics }]),
      ),
    }),
  );

const renderResults = () =>
  render(
    <>
      <InspectionHeaderActions />
      <InspectionView />
    </>,
  );
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const toggle = (label: string) =>
  fireEvent.mouseDown(screen.getByText(label).closest('[role="treeitem"]')!.querySelector("[data-tree-toggle]")!, {
    button: 0,
  });

describe("InspectionView", () => {
  const initialOptions = useInspectionOptions.getState();
  afterEach(() => {
    act(() => {
      resetInspection();
      useInspectionOptions.setState(initialOptions, true);
    });
  });

  it("expands and collapses every group from the toolbar, as IDEA", () => {
    show([
      ["a.ts", [diag(0, "2304")]],
      ["b.ts", [diag(1, "2304"), diag(2, "7006")]],
    ]);
    renderResults();
    expect(screen.getByText("2304 at 0")).toBeVisible();

    click("Collapse All");
    expect(screen.getByText("ts(2304)")).toBeVisible();
    expect(screen.getByText("ts(7006)")).toBeVisible();
    expect(screen.queryByText("a.ts")).toBeNull();

    click("Expand All");
    for (const text of ["2304 at 0", "2304 at 1", "7006 at 2"]) expect(screen.getByText(text)).toBeVisible();
  });

  it("opens files that start collapsed in a large run", () => {
    // Over 200 problems, files start collapsed; their arrow and Expand All must still open them.
    const many = Array.from({ length: 201 }, (_, i) => diag(i, "7006"));
    show([
      ["a.ts", [diag(0, "2304")]],
      ["b.ts", many],
    ]);
    renderResults();
    expect(screen.getByText("b.ts")).toBeVisible();
    expect(screen.queryByText("2304 at 0")).toBeNull();
    expect(screen.queryByText("7006 at 0")).toBeNull();

    toggle("a.ts");
    expect(screen.getByText("2304 at 0")).toBeVisible();

    click("Expand All");
    expect(screen.getByText("7006 at 0")).toBeVisible();
  });

  it("reopens a group closed by hand one level deep, after Expand All", () => {
    show([
      ["a.ts", [diag(0, "2304")]],
      ["b.ts", [diag(1, "2304")]],
    ]);
    renderResults();
    click("Expand All");
    toggle("ts(2304)");
    expect(screen.queryByText("a.ts")).toBeNull();

    toggle("ts(2304)");
    expect(screen.getByText("a.ts")).toBeVisible();
    expect(screen.getByText("b.ts")).toBeVisible();
    expect(screen.queryByText("2304 at 0")).toBeNull();
  });

  it("keeps Expand All for files reported later in the run", () => {
    const many = Array.from({ length: 201 }, (_, i) => diag(i, "7006"));
    show([["a.ts", [diag(0, "2304")]]]);
    renderResults();
    click("Expand All");
    show([
      ["a.ts", [diag(0, "2304")]],
      ["b.ts", many],
    ]);
    expect(screen.getByText("2304 at 0")).toBeVisible();
    expect(screen.getByText("7006 at 0")).toBeVisible();
  });

  it("starts at the default depth after a project switch", () => {
    show([["a.ts", [diag(0, "2304")]]]);
    renderResults();
    click("Collapse All");
    expect(screen.queryByText("a.ts")).toBeNull();

    act(() => resetInspection());
    show([["a.ts", [diag(0, "2304")]]]);
    expect(screen.getByText("2304 at 0")).toBeVisible();
  });

  it("expands the grouping shown, with Group by Severity on", () => {
    act(() => useInspectionOptions.setState({ groupBySeverity: true }));
    show([["a.ts", [diag(0, "2304")]]]);
    renderResults();

    click("Collapse All");
    expect(screen.getByText("Errors")).toBeVisible();
    expect(screen.queryByText("ts(2304)")).toBeNull();

    click("Expand All");
    expect(screen.getByText("2304 at 0")).toBeVisible();
  });

  it("disables both buttons without results", () => {
    renderResults();
    expect(screen.getByRole("button", { name: "Expand All" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Collapse All" })).toBeDisabled();
  });

  it("reports only the problem count when the mask filtered results only", () => {
    act(() =>
      useInspection.setState({
        files: new Map([["/p/a.ts", { path: "/p/a.ts", relPath: "a.ts", diagnostics: [diag(0, "2304")] }]]),
        summary: { files: 7, problems: 1, skipped: 4, failed: 1, cancelled: false, elapsedMs: 0 },
        scopeLabel: "Directory /out/tree (*.ts)",
        maskFallback: true,
      }),
    );
    render(<InspectionView />);
    expect(screen.getByRole("status").textContent).toBe(
      "Directory /out/tree (*.ts): 1 problem (file mask applied to results only)",
    );
  });

  it("shows file, skipped and failed counts when the backend applied the mask", () => {
    act(() =>
      useInspection.setState({
        summary: { files: 3, problems: 2, skipped: 1, failed: 1, cancelled: false, elapsedMs: 0 },
        scopeLabel: "Project (*.ts)",
      }),
    );
    render(<InspectionView />);
    expect(screen.getByRole("status").textContent).toBe(
      "Project (*.ts): 2 problems in 3 files, 1 without a language server, 1 failed",
    );
  });

  it("updates the status line without re-rendering the results tree when only done changes", () => {
    act(() =>
      useInspection.setState({
        running: true,
        total: 4,
        done: 1,
        scopeLabel: "Project",
        files: new Map([["/p/a.ts", { path: "/p/a.ts", relPath: "a.ts", diagnostics: [diag(0, "2304")] }]]),
      }),
    );
    treeRenders.n = 0;
    render(<InspectionView />);
    expect(screen.getByRole("status").textContent).toBe("Inspecting Project… 1/4 files");
    expect(screen.getByText("2304 at 0")).toBeVisible();
    const renders = treeRenders.n;
    expect(renders).toBeGreaterThan(0);

    act(() => useInspection.setState({ done: 2 }));
    expect(screen.getByRole("status").textContent).toBe("Inspecting Project… 2/4 files");
    expect(treeRenders.n).toBe(renders);
  });
});
