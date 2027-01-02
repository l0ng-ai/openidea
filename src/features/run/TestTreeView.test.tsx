import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { usePlatform } from "@/platform/platformInfo";
import { ContextMenuHost } from "@/ui";
import { occurrenceNavigator } from "@/workbench/contributions";
import { TestResults } from "./testing";
import { TestStatusBar, TestTreeView } from "./TestTreeView";
import { testTree } from "./testTree";

const nav = vi.hoisted(() => ({
  openTarget: vi.fn(async () => {}),
  resolveTarget: vi.fn(async () => "/p/src/test/java/MathTest.java"),
}));
vi.mock("./navigate", () => nav);
const actions = vi.hoisted(() => ({ executeAction: vi.fn(async () => {}) }));
vi.mock("@/platform/actions", async (orig) => ({ ...(await orig<object>()), executeAction: actions.executeAction }));

function results() {
  const r = new TestResults();
  r.apply([
    { type: "result", path: ["MathTest", "adds()"], status: "passed" },
    { type: "result", path: ["MathTest", "subs()"], status: "failed" },
    {
      type: "output",
      path: ["MathTest", "subs()"],
      line: "org.opentest4j.AssertionFailedError: expected: <1> but was: <2>",
    },
    { type: "location", path: ["MathTest", "subs()"], location: { path: "MathTest.java", line: 9, resolve: "name" } },
  ]);
  r.finish(1);
  return r;
}

function Host(props: {
  onRunTests?: (ids: string[], debug: boolean, executor?: string) => void;
  executors?: { id: string; label: (name: string) => string; icon: string; action: string }[];
  canRunTests?: (ids: string[]) => boolean | Promise<boolean>;
  onUpdateSnapshots?: (ids: string[]) => void;
  canUpdateSnapshots?: (ids: string[]) => boolean;
}) {
  return (
    <>
      <TestTreeView
        results={results()}
        version={1}
        cwd="/p"
        selected={null}
        onSelect={() => {}}
        running={false}
        {...props}
      />
      <ContextMenuHost />
    </>
  );
}

function moreItem(name: string | RegExp) {
  const trigger = screen.getByRole("button", { name: "More Actions" });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  return screen.getByRole("menuitem", { name });
}

describe("TestTreeView", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.clearAllMocks());

  it("hides passed tests by default and remembers the toggle", () => {
    const { unmount } = render(<Host />);
    expect(screen.queryByText("adds()")).toBeNull();
    expect(screen.getByText("subs()")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show Passed" }));
    expect(screen.getByText("adds()")).toBeTruthy();
    unmount();
    render(<Host />);
    expect(screen.getByText("adds()")).toBeTruthy();
  });

  it("a click selects without navigating; double-click jumps to the source", () => {
    render(<Host />);
    fireEvent.mouseDown(screen.getByText("subs()"));
    fireEvent.click(screen.getByText("subs()"));
    expect(nav.openTarget).not.toHaveBeenCalled();
    fireEvent.doubleClick(screen.getByText("subs()"));
    expect(nav.openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ path: "MathTest.java", line: 9 }),
      "/p",
      true,
      undefined,
      undefined,
    );
  });

  it("double-click jumps to a passed JVM test by its class when no stack frame located it", () => {
    const r = new TestResults();
    r.apply([{ type: "result", path: ["com.acme.MathTest", "adds"], status: "passed" }]);
    r.finish(1);
    render(<TestTreeView results={r} version={1} cwd="/p" selected={null} onSelect={() => {}} running={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Show Passed" }));
    fireEvent.doubleClick(screen.getByText("adds"));
    expect(nav.openTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "com/acme/MathTest.java",
        resolve: "name",
        className: "com.acme.MathTest",
        test: ["com.acme.MathTest", "adds"],
      }),
      "/p",
      true,
      undefined,
      undefined,
    );
  });

  it("a passed test without a location that is not a JVM test does not jump", () => {
    const r = new TestResults();
    r.apply([{ type: "result", path: ["MathTest", "adds()"], status: "passed" }]);
    r.finish(1);
    render(<TestTreeView results={r} version={1} cwd="/p" selected={null} onSelect={() => {}} running={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Show Passed" }));
    fireEvent.doubleClick(screen.getByText("adds()"));
    expect(nav.openTarget).not.toHaveBeenCalled();
  });

  it("context menu: Run / Debug the test and Show Diff of an assertion failure", () => {
    const onRunTests = vi.fn();
    render(<Host onRunTests={onRunTests} />);
    fireEvent.contextMenu(screen.getByText("subs()"));
    fireEvent.click(screen.getByText("Debug 'subs()'"));
    expect(onRunTests).toHaveBeenCalledWith(["MathTest\u0000subs()"], true);
    fireEvent.contextMenu(screen.getByText("subs()"));
    fireEvent.click(screen.getByText("Show Diff"));
    expect(actions.executeAction).toHaveBeenCalledWith(
      "diff.compareTexts",
      expect.objectContaining({ left: { text: "1", label: "Expected" }, right: { text: "2", label: "Actual" } }),
    );
  });

  it("context menu: runs the selection with the configuration's executors, after Run and Debug", () => {
    const onRunTests = vi.fn();
    const executors = [
      {
        id: "coverage",
        label: (n: string) => `Run '${n}' with Coverage`,
        icon: "run-coverage",
        action: "run.coverage",
      },
      { id: "profiler", label: (n: string) => `Profile '${n}'`, icon: "profiler", action: "profiler.cpu" },
    ];
    render(<Host onRunTests={onRunTests} executors={executors} />);
    fireEvent.contextMenu(screen.getByText("subs()"));
    const labels = screen.getAllByRole("menuitem").map((i) => i.textContent);
    expect(labels.slice(0, 4)).toEqual([
      expect.stringContaining("Run 'subs()'"),
      expect.stringContaining("Debug 'subs()'"),
      expect.stringContaining("Run 'subs()' with Coverage"),
      expect.stringContaining("Profile 'subs()'"),
    ]);
    fireEvent.click(screen.getByText("Run 'subs()' with Coverage"));
    expect(onRunTests).toHaveBeenCalledWith(["MathTest\u0000subs()"], false, "coverage");
  });

  it("context menu: no executor entries when no executor supports the configuration", () => {
    render(<Host onRunTests={vi.fn()} />);
    fireEvent.contextMenu(screen.getByText("subs()"));
    expect(screen.queryByText(/with Coverage/)).toBeNull();
  });

  it("context menu: executor entries are disabled when the framework can't narrow the selection", () => {
    const executors = [
      {
        id: "coverage",
        label: (n: string) => `Run '${n}' with Coverage`,
        icon: "run-coverage",
        action: "run.coverage",
      },
    ];
    render(<Host onRunTests={vi.fn()} canRunTests={() => false} executors={executors} />);
    fireEvent.contextMenu(screen.getByText("subs()"));
    expect(screen.getByRole("menuitem", { name: /with Coverage/ })).toHaveAttribute("aria-disabled", "true");
  });

  it("context menu: Show Diff of the expected and actual values the runner reported (PHPUnit)", () => {
    const r = new TestResults();
    r.apply([
      {
        type: "result",
        path: ["QuoteTest", "testBreakdown"],
        status: "failed",
        comparison: { expected: "Array (\n    'grams' => 4800\n)", actual: "Array (\n    'grams' => 4700\n)" },
      },
      { type: "output", path: ["QuoteTest", "testBreakdown"], line: "Failed asserting that two arrays are equal." },
    ]);
    r.finish(1);
    render(
      <>
        <TestTreeView results={r} version={1} cwd="/p" selected={null} onSelect={() => {}} running={false} />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(screen.getByText("testBreakdown"));
    fireEvent.click(screen.getByText("Show Diff"));
    expect(actions.executeAction).toHaveBeenCalledWith(
      "diff.compareTexts",
      expect.objectContaining({
        left: { text: "Array (\n    'grams' => 4800\n)", label: "Expected" },
        right: { text: "Array (\n    'grams' => 4700\n)", label: "Actual" },
      }),
    );
  });

  it("context menu: Update Snapshot on a snapshot mismatch and its suite, not on other failures", () => {
    const onUpdateSnapshots = vi.fn();
    const canUpdateSnapshots = vi.fn((ids: string[]) => ids[0] !== "other");
    render(<Host onUpdateSnapshots={onUpdateSnapshots} canUpdateSnapshots={canUpdateSnapshots} />);
    fireEvent.contextMenu(screen.getByText("MathTest"));
    fireEvent.click(screen.getByText("Update Snapshot"));
    expect(onUpdateSnapshots).toHaveBeenCalledWith(["MathTest"]);
    fireEvent.contextMenu(screen.getByText("subs()"));
    fireEvent.click(screen.getByText("Update Snapshot"));
    expect(onUpdateSnapshots).toHaveBeenLastCalledWith(["MathTest\u0000subs()"]);
    canUpdateSnapshots.mockReturnValue(false);
    fireEvent.contextMenu(screen.getByText("subs()"));
    expect(screen.queryByText("Update Snapshot")).toBeNull();
  });

  it("context menu: Diagnose with Agent passes the selected failure to the agents action (#4716)", async () => {
    // Offered only while the agents feature provides the action.
    render(<Host />);
    fireEvent.contextMenu(screen.getByText("subs()"));
    expect(screen.queryByText("Diagnose with Agent")).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    onTestFinished(
      registerActions([{ id: "agents.diagnoseTestFailure", title: "Diagnose with Agent", run: () => {} }]),
    );
    // A suite is not one test.
    fireEvent.contextMenu(screen.getByText("MathTest"));
    expect(screen.queryByText("Diagnose with Agent")).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.contextMenu(screen.getByText("subs()"));
    await act(async () => fireEvent.click(screen.getByText("Diagnose with Agent")));
    expect(actions.executeAction).toHaveBeenCalledWith("agents.diagnoseTestFailure", {
      name: "subs()",
      path: "/p/src/test/java/MathTest.java",
      line: 9,
      expected: "1",
      actual: "2",
      output: ["org.opentest4j.AssertionFailedError: expected: <1> but was: <2>"],
    });
  });

  it("context menu: Diagnose with Agent passes the values the runner reported", async () => {
    onTestFinished(
      registerActions([{ id: "agents.diagnoseTestFailure", title: "Diagnose with Agent", run: () => {} }]),
    );
    const r = new TestResults();
    r.apply([
      {
        type: "result",
        path: ["QuoteTest", "testBreakdown"],
        status: "failed",
        comparison: { expected: "Array (\n    'grams' => 4800\n)", actual: "Array (\n    'grams' => 4700\n)" },
      },
      { type: "output", path: ["QuoteTest", "testBreakdown"], line: "Failed asserting that two arrays are equal." },
    ]);
    r.finish(1);
    render(
      <>
        <TestTreeView results={r} version={1} cwd="/p" selected={null} onSelect={() => {}} running={false} />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(screen.getByText("testBreakdown"));
    await act(async () => fireEvent.click(screen.getByText("Diagnose with Agent")));
    expect(actions.executeAction).toHaveBeenCalledWith("agents.diagnoseTestFailure", {
      name: "testBreakdown",
      path: null,
      line: undefined,
      expected: "Array (\n    'grams' => 4800\n)",
      actual: "Array (\n    'grams' => 4700\n)",
      output: ["Failed asserting that two arrays are equal."],
    });
  });

  it.each([true, false])(
    "enables Run and Debug only when the async selector returns support (%s)",
    async (supported) => {
      let resolve!: (supported: boolean) => void;
      const selection = new Promise<boolean>((done) => {
        resolve = done;
      });
      const canRunTests = vi.fn(() => selection);
      const onRunTests = vi.fn();
      render(<Host onRunTests={onRunTests} canRunTests={canRunTests} />);
      fireEvent.contextMenu(screen.getByText("subs()"));
      expect(screen.getByRole("menuitem", { name: "Run 'subs()'" })).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("menuitem", { name: "Debug 'subs()'" })).toHaveAttribute("aria-disabled", "true");
      expect(canRunTests).toHaveBeenCalledWith(["MathTest\u0000subs()"]);
      await act(async () => resolve(supported));
      for (const label of ["Run 'subs()'", "Debug 'subs()'"]) {
        expect(screen.getByRole("menuitem", { name: label }).hasAttribute("aria-disabled")).toBe(!supported);
      }
      if (supported) {
        fireEvent.click(screen.getByText("Run 'subs()'"));
        expect(onRunTests).toHaveBeenCalledWith(["MathTest\u0000subs()"], false);
      }
    },
  );
});

it("keeps Tree's row model across re-renders without new test results, and rebuilds it on a result update", () => {
  localStorage.setItem("openidea.run.testFilters", JSON.stringify({ showPassed: true }));
  onTestFinished(() => localStorage.clear());
  const r = new TestResults();
  r.apply([{ type: "result", path: ["MathTest", "adds()"], status: "passed" }]);
  r.finish(0);
  // Tree walks the visible rows with getKey; counting reads of the suite's id detects a row-model rebuild.
  const suite = r.roots[0]!;
  const id = suite.id;
  let walks = 0;
  Object.defineProperty(suite, "id", {
    configurable: true,
    get: () => {
      walks++;
      return id;
    },
  });
  const view = (version: number) => (
    <TestTreeView results={r} version={version} cwd="/p" selected={null} onSelect={() => {}} running={false} />
  );
  const { rerender } = render(view(1));
  expect(screen.getByText("adds()")).toBeTruthy();
  // A parent re-render with the same results and version (what a console flush causes) keeps the row model.
  walks = 0;
  rerender(view(1));
  expect(walks).toBe(0);
  // A test result update bumps the version and rebuilds the rows.
  r.apply([{ type: "result", path: ["MathTest", "subs()"], status: "failed" }]);
  rerender(view(r.version));
  expect(walks).toBeGreaterThan(0);
  expect(screen.getByText("subs()")).toBeTruthy();
});

it("shows Rerun Automatically only where watch mode applies", () => {
  const { unmount } = render(<Host />);
  expect(screen.queryByRole("button", { name: "Rerun Automatically" })).toBeNull();
  unmount();
  const toggle = vi.fn();
  render(
    <TestTreeView
      results={results()}
      version={1}
      cwd="/p"
      selected={null}
      onSelect={() => {}}
      running
      rerunAutomatically={{ on: true, toggle }}
    />,
  );
  const button = screen.getByRole("button", { name: "Rerun Automatically" });
  expect(button.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button);
  expect(toggle).toHaveBeenCalledOnce();
});

describe("Previous / Next Failed Test", () => {
  const navigate = vi.fn();
  beforeEach(() => {
    localStorage.clear();
    onTestFinished(
      registerActions([
        { id: "navigate.prevOccurrence", title: "Previous Occurrence", run: () => void navigate(-1) },
        { id: "navigate.nextOccurrence", title: "Next Occurrence", run: () => void navigate(1) },
      ]),
    );
  });
  afterEach(() => vi.clearAllMocks());

  /** Two suites with failures in a nested suite and between passing tests. */
  function nested(failures = true) {
    const r = new TestResults();
    const bad = failures ? "failed" : "passed";
    r.apply([
      { type: "result", path: ["ApiTest", "lists()"], status: "passed" },
      { type: "result", path: ["ApiTest", "Auth", "rejects()"], status: bad },
      { type: "result", path: ["ApiTest", "Auth", "accepts()"], status: "passed" },
      { type: "result", path: ["DbTest", "reads()"], status: bad },
      { type: "result", path: ["DbTest", "skips()"], status: "skipped" },
      { type: "result", path: ["DbTest", "writes()"], status: bad },
      { type: "location", path: ["DbTest", "writes()"], location: { path: "DbTest.java", line: 20, resolve: "name" } },
    ]);
    r.finish(failures ? 1 : 0);
    return r;
  }

  function Nested({ results }: { results: TestResults }) {
    const [selected, setSelected] = useState<string | null>(null);
    return (
      <TestTreeView results={results} version={1} cwd="/p" selected={selected} onSelect={setSelected} running={false} />
    );
  }

  const go = (dir: 1 | -1, focus = false) => {
    let step: ReturnType<NonNullable<ReturnType<typeof occurrenceNavigator>>["go"]> = null;
    act(() => {
      step = occurrenceNavigator("run")!.go(dir, focus);
    });
    return step as { key: string; index: number; total: number } | null;
  };
  const selectedName = () => screen.getByRole("treeitem", { selected: true }).textContent;
  const prev = () => moreItem(/^Previous Failed Test/);
  const next = () => moreItem(/^Next Failed Test/);

  it("steps through the failed tests in tree order and stops at both ends", () => {
    render(<Nested results={nested()} />);
    expect(prev()).not.toHaveAttribute("aria-disabled", "true");
    expect(next()).not.toHaveAttribute("aria-disabled", "true");
    expect(go(1)).toMatchObject({ index: 1, total: 3 });
    expect(selectedName()).toContain("rejects()");
    expect(go(1)).toMatchObject({ index: 2, total: 3 });
    expect(selectedName()).toContain("reads()");
    expect(go(1)).toMatchObject({ index: 3, total: 3 });
    expect(selectedName()).toContain("writes()");
    // IDEA doesn't wrap: Next is unavailable on the last failure, and the selection stays.
    expect(next()).toHaveAttribute("aria-disabled", "true");
    expect(prev()).not.toHaveAttribute("aria-disabled", "true");
    expect(go(1)).toBeNull();
    expect(selectedName()).toContain("writes()");
    expect(go(-1)).toMatchObject({ index: 2 });
    expect(go(-1)).toMatchObject({ index: 1 });
    expect(prev()).toHaveAttribute("aria-disabled", "true");
    expect(go(-1)).toBeNull();
    expect(selectedName()).toContain("rejects()");
  });

  it("expands the collapsed suites of the failure it selects", () => {
    render(<Nested results={nested()} />);
    const suite = screen.getByText("ApiTest").closest('[role="treeitem"]')!;
    fireEvent.mouseDown(suite.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(screen.queryByText("rejects()")).toBeNull();
    go(1);
    expect(selectedName()).toContain("rejects()");
  });

  it("opens the failure's source, focusing the editor only when asked", () => {
    render(<Nested results={nested()} />);
    go(-1);
    expect(nav.openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ path: "DbTest.java", line: 20 }),
      "/p",
      false,
      undefined,
      undefined,
    );
    go(-1, true);
    // reads() has no location: nothing to open.
    expect(nav.openTarget).toHaveBeenCalledTimes(1);
  });

  it("is unavailable when no test failed", () => {
    render(<Nested results={nested(false)} />);
    expect(prev()).toHaveAttribute("aria-disabled", "true");
    expect(next()).toHaveAttribute("aria-disabled", "true");
    expect(go(1)).toBeNull();
    expect(go(-1)).toBeNull();
  });

  it("computes the items when the menu opens and follows results while it stays open", () => {
    const r = new TestResults();
    r.apply([{ type: "result", path: ["MathTest", "adds()"], status: "passed" }]);
    r.finish(0);
    const view = (results: TestResults, version: number) => (
      <TestTreeView results={results} version={version} cwd="/p" selected={null} onSelect={() => {}} running={false} />
    );
    const { rerender } = render(view(r, 1));
    // While the menu is closed, renders with new results leave the failed-test flags uncomputed.
    rerender(view(r, 2));
    expect(prev()).toHaveAttribute("aria-disabled", "true");
    expect(next()).toHaveAttribute("aria-disabled", "true");
    // While it stays open, a version bump with failures updates the items.
    rerender(view(nested(), 3));
    expect(prev()).not.toHaveAttribute("aria-disabled", "true");
    expect(next()).not.toHaveAttribute("aria-disabled", "true");
  });

  it("runs Previous / Next Occurrence, so ⌘⌥↑ / ⌘⌥↓ do the same", () => {
    render(<Nested results={nested()} />);
    fireEvent.click(next());
    fireEvent.click(prev());
    expect(navigate.mock.calls).toEqual([[1], [-1]]);
  });
});

it("remembers hidden row durations across test result sessions", () => {
  localStorage.clear();
  onTestFinished(() => localStorage.clear());
  const results = new TestResults();
  results.apply([{ type: "result", path: ["TestCheckout"], status: "failed", durationMs: 120 }]);
  results.finish(1);
  const view = (
    <TestTreeView results={results} version={1} cwd="/p" selected={null} onSelect={() => {}} running={false} />
  );
  const { unmount } = render(view);
  expect(screen.getByText("120 ms")).toBeVisible();
  act(() => testTree.toggleDurations!());
  expect(screen.queryByText("120 ms")).toBeNull();
  unmount();
  expect(testTree.toggleDurations).toBeNull();
  render(view);
  expect(screen.queryByText("120 ms")).toBeNull();
  expect(testTree.showDurations).toBe(false);
});

describe("Expand All / Collapse All", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.clearAllMocks());

  function nested() {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["ApiTest", "Auth", "Tokens", "refreshes()"], status: "failed" },
      { type: "result", path: ["ApiTest", "Users", "lists()"], status: "passed" },
      { type: "result", path: ["DbTest", "Pool", "reuses()"], status: "passed" },
    ]);
    r.finish(1);
    return r;
  }

  const view = (results: TestResults) => (
    <TestTreeView results={results} version={1} cwd="/p" selected={null} onSelect={() => {}} running={false} />
  );
  const rows = () => screen.queryAllByRole("treeitem").map((r) => r.textContent?.replace(/\d+ ms$/, ""));

  it("opens every suite, including those of hidden passed tests, and folds back to the top-level suites", () => {
    localStorage.setItem("openidea.run.testFilters", JSON.stringify({ showPassed: true }));
    render(view(nested()));
    // By default only the top level and the suites with failures are open.
    expect(rows()).toEqual(["ApiTest", "Auth", "Tokens", "refreshes()", "Users", "DbTest", "Pool"]);
    act(() => testTree.expandAll!());
    expect(rows()).toEqual([
      "ApiTest",
      "Auth",
      "Tokens",
      "refreshes()",
      "Users",
      "lists()",
      "DbTest",
      "Pool",
      "reuses()",
    ]);
    act(() => testTree.collapseAll!());
    expect(rows()).toEqual(["ApiTest", "DbTest"]);
    // Expanded state survives a filter change.
    act(() => testTree.expandAll!());
    fireEvent.click(screen.getByRole("button", { name: "Show Passed" }));
    expect(rows()).toEqual(["ApiTest", "Auth", "Tokens", "refreshes()"]);
    fireEvent.click(screen.getByRole("button", { name: "Show Passed" }));
    expect(rows()).toContain("reuses()");
  });

  it("shows a suite that failed itself while its passed tests are hidden", () => {
    const r = nested();
    r.apply([{ type: "result", path: ["DbTest"], status: "failed" }]);
    render(view(r));
    expect(rows()).toEqual(["ApiTest", "Auth", "Tokens", "refreshes()", "DbTest"]);
  });

  it("the menu runs the actions, and they are unavailable without suites", () => {
    const dispose = registerActions([
      { id: "run.expandAllTests", title: "Expand All", run: () => {} },
      { id: "run.collapseAllTests", title: "Collapse All", run: () => {} },
    ]);
    onTestFinished(dispose);
    const { unmount } = render(view(nested()));
    fireEvent.click(moreItem("Expand All"));
    expect(actions.executeAction).toHaveBeenCalledWith("run.expandAllTests");
    fireEvent.click(moreItem("Collapse All"));
    expect(actions.executeAction).toHaveBeenCalledWith("run.collapseAllTests");
    unmount();
    expect(testTree.expandAll).toBeNull();

    const flat = new TestResults();
    flat.apply([{ type: "result", path: ["main_test"], status: "failed" }]);
    flat.finish(1);
    render(view(flat));
    expect(moreItem("Expand All")).toHaveAttribute("aria-disabled", "true");
    expect(moreItem("Collapse All")).toHaveAttribute("aria-disabled", "true");
  });
});

describe("Export Test Results", () => {
  function finished() {
    const r = new TestResults();
    r.apply([{ type: "result", path: ["calc", "TestAdd"], status: "passed" }]);
    r.finish(0);
    return r;
  }
  const view = (results: TestResults, running: boolean) => (
    <TestTreeView
      results={results}
      version={1}
      cwd="/p"
      name="calc tests"
      selected={null}
      onSelect={() => {}}
      running={running}
    />
  );

  it("the menu and the action open the dialog for the finished run", () => {
    const { unmount } = render(view(finished(), false));
    fireEvent.click(moreItem("Export Test Results…"));
    expect(screen.getByRole("dialog", { name: "Export Test Results" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    act(() => testTree.exportResults!());
    expect(screen.getByRole("dialog", { name: "Export Test Results" })).toBeInTheDocument();
    expect(screen.getByLabelText("File name")).toHaveValue("Test Results - calc tests.html");
    expect(screen.getByLabelText("Folder")).toHaveValue("/p");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Export Test Results" })).toBeNull();
    unmount();
    expect(testTree.exportResults).toBeNull();
  });

  it("is unavailable while the tests run and without results", () => {
    const { rerender } = render(view(finished(), true));
    expect(moreItem("Export Test Results…")).toHaveAttribute("aria-disabled", "true");
    expect(testTree.exportResults).toBeNull();
    rerender(view(new TestResults(), false));
    expect(moreItem("Export Test Results…")).toHaveAttribute("aria-disabled", "true");
    expect(testTree.exportResults).toBeNull();
    rerender(view(finished(), false));
    expect(moreItem("Export Test Results…")).not.toHaveAttribute("aria-disabled", "true");
    expect(testTree.exportResults).not.toBeNull();
  });
});

describe("Sorting Options", () => {
  beforeEach(() => localStorage.setItem("openidea.run.testFilters", JSON.stringify({ showPassed: true })));
  afterEach(() => localStorage.clear());

  /** Run order: beta (item10, Item2, item1), Alpha (zeta); item1 reported no duration. */
  function timed() {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["beta", "item10()"], status: "passed", durationMs: 5 },
      { type: "result", path: ["beta", "Item2()"], status: "passed", durationMs: 30 },
      { type: "result", path: ["beta", "item1()"], status: "failed" },
      { type: "result", path: ["Alpha", "zeta()"], status: "passed", durationMs: 100 },
    ]);
    r.finish(1);
    return r;
  }
  const view = (results: TestResults, running = false) => (
    <TestTreeView results={results} version={1} cwd="/p" selected={null} onSelect={() => {}} running={running} />
  );
  const rows = () => screen.getAllByRole("treeitem").map((el) => el.textContent!.replace(/[\d.]+ m?s$/, ""));
  const option = (name: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Sorting Options" }));
    return screen.getByRole("menuitemcheckbox", { name });
  };

  it("keeps the run order until a sort is chosen", () => {
    render(view(timed()));
    expect(rows()).toEqual(["beta", "item10()", "Item2()", "item1()", "Alpha", "zeta()"]);
    expect(screen.getByRole("button", { name: "Sorting Options" })).toHaveAttribute("aria-pressed", "false");
  });

  it("Sort Alphabetically orders suites and tests by name, ignoring case and comparing numbers, and is remembered", () => {
    const { unmount } = render(view(timed()));
    fireEvent.click(option("Sort Alphabetically"));
    expect(rows()).toEqual(["Alpha", "zeta()", "beta", "item1()", "Item2()", "item10()"]);
    expect(screen.getByRole("button", { name: "Sorting Options" })).toHaveAttribute("aria-pressed", "true");
    unmount();
    render(view(timed()));
    expect(rows()).toEqual(["Alpha", "zeta()", "beta", "item1()", "Item2()", "item10()"]);
    fireEvent.click(option("Sort Alphabetically"));
    expect(rows()).toEqual(["beta", "item10()", "Item2()", "item1()", "Alpha", "zeta()"]);
  });

  it("Sort by Duration puts the slowest first at each level, tests without a duration last", () => {
    render(view(timed()));
    fireEvent.click(option("Sort by Duration"));
    expect(rows()).toEqual(["Alpha", "zeta()", "beta", "Item2()", "item10()", "item1()"]);
  });

  it("the two sorts replace each other, as in IDEA", () => {
    render(view(timed()));
    fireEvent.click(option("Sort by Duration"));
    expect(option("Sort by Duration")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Sort Alphabetically" }));
    expect(option("Sort Alphabetically")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemcheckbox", { name: "Sort by Duration" })).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Sort by Duration" }));
    expect(rows()).toEqual(["Alpha", "zeta()", "beta", "Item2()", "item10()", "item1()"]);
    expect(option("Sort Alphabetically")).toHaveAttribute("aria-checked", "false");
  });

  it("a saved pair of sorts loads as Sort by Duration alone", () => {
    localStorage.setItem(
      "openidea.run.testFilters",
      JSON.stringify({ showPassed: true, sortAlphabetically: true, sortByDuration: true }),
    );
    render(view(timed()));
    expect(rows()).toEqual(["Alpha", "zeta()", "beta", "Item2()", "item10()", "item1()"]);
    expect(option("Sort Alphabetically")).toHaveAttribute("aria-checked", "false");
  });

  it("the button opens and closes the menu", () => {
    render(view(timed()));
    const button = screen.getByRole("button", { name: "Sorting Options" });
    expect(button).toHaveAttribute("aria-haspopup", "menu");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("menuitemcheckbox", { name: "Sort by Duration" })).toBeNull();
  });

  it("Sort by Duration waits for the run to finish", () => {
    localStorage.setItem("openidea.run.testFilters", JSON.stringify({ showPassed: true, sortByDuration: true }));
    const { rerender } = render(view(timed(), true));
    expect(rows()).toEqual(["beta", "item10()", "Item2()", "item1()", "Alpha", "zeta()"]);
    expect(option("Sort by Duration")).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    rerender(view(timed(), false));
    expect(rows()).toEqual(["Alpha", "zeta()", "beta", "Item2()", "item10()", "item1()"]);
  });

  it("Previous / Next Failed Test follow the sorted order", () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["s", "b()"], status: "failed" },
      { type: "result", path: ["s", "a()"], status: "failed" },
    ]);
    r.finish(1);
    function Selecting() {
      const [selected, setSelected] = useState<string | null>(null);
      return (
        <TestTreeView results={r} version={1} cwd="/p" selected={selected} onSelect={setSelected} running={false} />
      );
    }
    render(<Selecting />);
    fireEvent.click(option("Sort Alphabetically"));
    act(() => void occurrenceNavigator("run")!.go(1, false));
    expect(screen.getByRole("treeitem", { selected: true }).textContent).toBe("a()");
  });
});

describe("Select First Failed Test When Finished", () => {
  beforeEach(() => {
    localStorage.clear();
    onSelect.mockClear();
  });
  afterEach(() => localStorage.clear());

  /** Run order: a passing suite, then a failure nested two suites deep, then a later one. */
  function run() {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["ApiTest", "lists()"], status: "passed" },
      { type: "result", path: ["ApiTest", "Auth", "Tokens", "refreshes()"], status: "failed" },
      { type: "result", path: ["DbTest", "reads()"], status: "failed" },
    ]);
    return r;
  }
  const onSelect = vi.fn();
  function Host({ results, running }: { results: TestResults; running: boolean }) {
    const [selected, setSelected] = useState<string | null>(null);
    return (
      <TestTreeView
        results={results}
        version={1}
        cwd="/p"
        selected={selected}
        onSelect={(id) => {
          onSelect(id);
          setSelected(id);
        }}
        running={running}
      />
    );
  }
  const selectedRows = () =>
    screen.queryAllByRole("treeitem", { selected: true }).map((r) => r.textContent!.replace(/[\d.]+ m?s$/, ""));
  const enable = (on = true) =>
    localStorage.setItem("openidea.run.testFilters", JSON.stringify({ showPassed: true, selectFirstFailed: on }));

  it("selects the first failure in tree order when the run finishes, opening its collapsed suites", () => {
    enable();
    const results = run();
    const { rerender } = render(<Host results={results} running />);
    act(() => testTree.collapseAll!());
    expect(screen.queryByText("refreshes()")).toBeNull();
    expect(selectedRows()).toEqual([]);
    results.finish(1);
    rerender(<Host results={results} running={false} />);
    expect(selectedRows()).toEqual(["refreshes()"]);
    expect(results.get(onSelect.mock.lastCall![0])!.name).toBe("refreshes()");
  });

  it("follows the sort order", () => {
    localStorage.setItem(
      "openidea.run.testFilters",
      JSON.stringify({ showPassed: true, selectFirstFailed: true, sortAlphabetically: true }),
    );
    const results = new TestResults();
    results.apply([
      { type: "result", path: ["beta", "zeta()"], status: "failed" },
      { type: "result", path: ["Alpha", "omega()"], status: "failed" },
    ]);
    const { rerender } = render(<Host results={results} running />);
    results.finish(1);
    rerender(<Host results={results} running={false} />);
    expect(selectedRows()).toEqual(["omega()"]);
  });

  it("follows Sort by Duration, which applies in the render where the run finishes", () => {
    localStorage.setItem(
      "openidea.run.testFilters",
      JSON.stringify({ showPassed: true, selectFirstFailed: true, sortByDuration: true }),
    );
    const results = new TestResults();
    results.apply([
      { type: "result", path: ["fast()"], status: "failed", durationMs: 5 },
      { type: "result", path: ["slow()"], status: "failed", durationMs: 50 },
    ]);
    const { rerender } = render(<Host results={results} running />);
    results.finish(1);
    rerender(<Host results={results} running={false} />);
    expect(selectedRows()).toEqual(["slow()"]);
  });

  it("keeps opening failed suites by default on the next run when the failure was already in view", () => {
    enable();
    const first = run();
    const { rerender } = render(<Host results={first} running />);
    first.finish(1);
    rerender(<Host results={first} running={false} />);
    expect(selectedRows()).toEqual(["refreshes()"]);
    const second = new TestResults();
    second.apply([{ type: "result", path: ["DbTest", "Pool", "reuses()"], status: "failed" }]);
    rerender(<Host results={second} running />);
    expect(screen.getByText("reuses()")).toBeVisible();
  });

  it("is off by default, and selects nothing for a passing run or results that were already finished", () => {
    let results = run();
    const { rerender, unmount } = render(<Host results={results} running />);
    results.finish(1);
    rerender(<Host results={results} running={false} />);
    expect(selectedRows()).toEqual([]);
    unmount();

    enable();
    results = new TestResults();
    results.apply([{ type: "result", path: ["ApiTest", "lists()"], status: "passed" }]);
    const passing = render(<Host results={results} running />);
    results.finish(0);
    passing.rerender(<Host results={results} running={false} />);
    expect(selectedRows()).toEqual([]);
    passing.unmount();

    results = run();
    results.finish(1);
    render(<Host results={results} running={false} />);
    expect(selectedRows()).toEqual([]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("the Test Runner Options toggle is remembered across sessions", () => {
    const view = <Host results={run()} running={false} />;
    const { unmount } = render(view);
    expect(testTree.selectFirstFailed).toBe(false);
    act(() => testTree.toggleSelectFirstFailed!());
    expect(testTree.selectFirstFailed).toBe(true);
    unmount();
    expect(testTree.toggleSelectFirstFailed).toBeNull();
    render(view);
    expect(testTree.selectFirstFailed).toBe(true);
  });
});

describe("Track Running Test", () => {
  beforeEach(() => {
    localStorage.clear();
    onSelect.mockClear();
  });
  afterEach(() => localStorage.clear());

  const onSelect = vi.fn();
  function Host({ results, version, running }: { results: TestResults; version: number; running: boolean }) {
    const [selected, setSelected] = useState<string | null>(null);
    return (
      <TestTreeView
        results={results}
        version={version}
        cwd="/p"
        selected={selected}
        onSelect={(id) => {
          onSelect(id);
          setSelected(id);
        }}
        running={running}
      />
    );
  }
  const selectedRows = () => screen.queryAllByRole("treeitem", { selected: true }).map((r) => r.textContent);
  const enable = (on = true) =>
    localStorage.setItem("openidea.run.testFilters", JSON.stringify({ showPassed: true, trackRunning: on }));

  it("selects each test as it starts, opening its collapsed suites", () => {
    enable();
    const results = new TestResults();
    results.apply([{ type: "start", path: ["ApiTest", "lists()"] }]);
    const { rerender } = render(<Host results={results} version={1} running />);
    expect(selectedRows()).toEqual(["lists()"]);
    expect(results.get(onSelect.mock.lastCall![0])!.name).toBe("lists()");

    act(() => testTree.collapseAll!());
    results.apply([
      { type: "result", path: ["ApiTest", "lists()"], status: "passed" },
      { type: "start", path: ["ApiTest", "Auth", "Tokens", "refreshes()"] },
    ]);
    rerender(<Host results={results} version={2} running />);
    expect(selectedRows()).toEqual(["refreshes()"]);
  });

  it("selects the latest of several tests that start together and keeps the selection while they finish", () => {
    enable();
    const results = new TestResults();
    results.apply([{ type: "start", path: ["pkg", "TestA"] }]);
    const { rerender } = render(<Host results={results} version={1} running />);
    results.apply([
      { type: "start", path: ["pkg", "TestB"] },
      { type: "start", path: ["pkg", "TestC"] },
    ]);
    rerender(<Host results={results} version={2} running />);
    expect(selectedRows()).toEqual(["TestC"]);

    // A test finishing, or one that was already running, doesn't move the selection.
    results.apply([{ type: "result", path: ["pkg", "TestC"], status: "passed" }]);
    rerender(<Host results={results} version={3} running />);
    expect(selectedRows()).toEqual(["TestC"]);
    fireEvent.mouseDown(screen.getByText("TestA"));
    results.apply([{ type: "result", path: ["pkg", "TestB"], status: "passed" }]);
    rerender(<Host results={results} version={4} running />);
    expect(selectedRows()).toEqual(["TestA"]);

    // The next test to start takes the selection again.
    results.apply([{ type: "start", path: ["pkg", "TestD"] }]);
    rerender(<Host results={results} version={5} running />);
    expect(selectedRows()).toEqual(["TestD"]);
  });

  it("switched on mid-run, waits for the next test to start", () => {
    enable(false);
    const results = new TestResults();
    results.apply([{ type: "start", path: ["pkg", "TestA"] }]);
    const { rerender } = render(<Host results={results} version={1} running />);
    act(() => testTree.toggleTrackRunning!());
    rerender(<Host results={results} version={2} running />);
    expect(selectedRows()).toEqual([]);
    results.apply([{ type: "start", path: ["pkg", "TestB"] }]);
    rerender(<Host results={results} version={3} running />);
    expect(selectedRows()).toEqual(["TestB"]);
  });

  it("is on by default, as in IDEA, and follows nothing once the run has finished", () => {
    let results = new TestResults();
    results.apply([{ type: "start", path: ["ApiTest", "lists()"] }]);
    const { unmount } = render(<Host results={results} version={1} running />);
    expect(selectedRows()).toEqual(["lists()"]);
    unmount();
    onSelect.mockClear();

    enable(false);
    results = new TestResults();
    results.apply([{ type: "start", path: ["ApiTest", "lists()"] }]);
    const off = render(<Host results={results} version={1} running />);
    expect(selectedRows()).toEqual([]);
    off.unmount();

    enable();
    results = new TestResults();
    results.apply([{ type: "start", path: ["ApiTest", "lists()"] }]);
    render(<Host results={results} version={1} running={false} />);
    expect(selectedRows()).toEqual([]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("the Test Runner Options toggle is remembered across sessions", () => {
    const results = new TestResults();
    const view = <Host results={results} version={1} running={false} />;
    const { unmount } = render(view);
    expect(testTree.trackRunning).toBe(true);
    act(() => testTree.toggleTrackRunning!());
    expect(testTree.trackRunning).toBe(false);
    unmount();
    expect(testTree.toggleTrackRunning).toBeNull();
    render(view);
    expect(testTree.trackRunning).toBe(false);
  });
});

describe("Navigate with Single Click", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  function Host({ results, version, running }: { results: TestResults; version: number; running: boolean }) {
    const [selected, setSelected] = useState<string | null>(null);
    return (
      <>
        <TestTreeView
          results={results}
          version={version}
          cwd="/p"
          selected={selected}
          onSelect={setSelected}
          running={running}
        />
        <ContextMenuHost />
      </>
    );
  }
  const finished = () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["MathTest", "adds()"], status: "passed" },
      { type: "location", path: ["MathTest", "adds()"], location: { path: "MathTest.java", line: 4, resolve: "name" } },
      { type: "result", path: ["MathTest", "subs()"], status: "failed" },
      { type: "location", path: ["MathTest", "subs()"], location: { path: "MathTest.java", line: 9, resolve: "name" } },
      { type: "result", path: ["MathTest", "muls()"], status: "failed" },
      {
        type: "location",
        path: ["MathTest", "muls()"],
        location: { path: "MathTest.java", line: 14, resolve: "name" },
      },
    ]);
    r.finish(1);
    return r;
  };
  const enable = (extra: object = {}) =>
    localStorage.setItem(
      "openidea.run.testFilters",
      JSON.stringify({ showPassed: true, trackRunning: false, navigateOnClick: true, ...extra }),
    );
  const openedLines = () => nav.openTarget.mock.calls.map((c) => [(c as unknown[])[0], (c as unknown[])[2]]);
  const at = (line: number, focus = false) => [expect.objectContaining({ path: "MathTest.java", line }), focus];

  it("opens the clicked test's source without taking focus", () => {
    enable();
    render(<Host results={finished()} version={1} running={false} />);
    fireEvent.mouseDown(screen.getByText("subs()"));
    expect(openedLines()).toEqual([at(9)]);
    expect(nav.openTarget).toHaveBeenLastCalledWith(expect.anything(), "/p", false, undefined, undefined);
    fireEvent.mouseDown(screen.getByText("adds()"));
    expect(openedLines()).toEqual([at(9), at(4)]);
  });

  it("follows keyboard selection, and skips rows without a source and deselected rows", () => {
    enable();
    const r = finished();
    r.apply([{ type: "result", path: ["NoSource", "lost()"], status: "passed" }]);
    render(<Host results={r} version={1} running={false} />);
    fireEvent.mouseDown(screen.getByText("adds()"));
    const tree = screen.getByRole("tree", { name: "Test results" });
    fireEvent.keyDown(tree, { key: "ArrowDown" });
    expect(openedLines()).toEqual([at(4), at(9)]);
    fireEvent.mouseDown(screen.getByText("lost()"));
    expect(nav.openTarget).toHaveBeenCalledTimes(2);
    // ⌘-clicking a selected row deselects it: nothing to open.
    const { os } = usePlatform.getState();
    onTestFinished(() => usePlatform.setState({ os }));
    usePlatform.setState({ os: "macos" });
    fireEvent.mouseDown(screen.getByText("subs()"));
    fireEvent.mouseDown(screen.getByText("subs()"), { metaKey: true });
    expect(nav.openTarget).toHaveBeenCalledTimes(3);
  });

  it("is off by default, and a right-click doesn't navigate", () => {
    render(<Host results={finished()} version={1} running={false} />);
    fireEvent.mouseDown(screen.getByText("subs()"));
    expect(nav.openTarget).not.toHaveBeenCalled();
    act(() => testTree.toggleNavigateOnClick!());
    fireEvent.mouseDown(screen.getByText("muls()"), { button: 2 });
    fireEvent.contextMenu(screen.getByText("muls()"));
    expect(screen.getAllByRole("treeitem", { selected: true }).map((e) => e.textContent)).toEqual(["muls()"]);
    expect(nav.openTarget).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByText("muls()"));
    expect(openedLines()).toEqual([at(14)]);
  });

  it("leaves the selections the view makes itself to their own navigation", () => {
    enable({ trackRunning: true, selectFirstFailed: true });
    const r = new TestResults();
    const loc = (name: string, line: number) => ({
      type: "location" as const,
      path: ["pkg", name],
      location: { path: "a_test.go", line, resolve: "name" as const },
    });
    r.apply([{ type: "start", path: ["pkg", "TestA"] }, loc("TestA", 3)]);
    const { rerender } = render(<Host results={r} version={1} running />);
    r.apply([{ type: "start", path: ["pkg", "TestB"] }, loc("TestB", 8)]);
    rerender(<Host results={r} version={2} running />);
    const selectedRows = () => screen.getAllByRole("treeitem", { selected: true }).map((e) => e.textContent);
    expect(selectedRows()).toEqual(["TestB"]);
    r.apply([
      { type: "result", path: ["pkg", "TestA"], status: "failed" },
      { type: "result", path: ["pkg", "TestB"], status: "failed" },
    ]);
    r.finish(1);
    rerender(<Host results={r} version={3} running={false} />);
    expect(selectedRows()).toEqual(["TestA"]);
    expect(nav.openTarget).not.toHaveBeenCalled();
    // Next Failed Test opens the source once, with focus, through the occurrence navigator.
    act(() => void occurrenceNavigator("run")!.go(1, true));
    expect(selectedRows()).toEqual(["TestB"]);
    expect(nav.openTarget).toHaveBeenCalledTimes(1);
    expect(nav.openTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: "a_test.go", line: 8 }),
      "/p",
      true,
      undefined,
      undefined,
    );
  });

  it("the Test Runner Options toggle is remembered across sessions", () => {
    const view = <Host results={finished()} version={1} running={false} />;
    const { unmount } = render(view);
    expect(testTree.navigateOnClick).toBe(false);
    act(() => testTree.toggleNavigateOnClick!());
    expect(testTree.navigateOnClick).toBe(true);
    unmount();
    expect(testTree.toggleNavigateOnClick).toBeNull();
    render(view);
    expect(testTree.navigateOnClick).toBe(true);
  });
});

describe("TestStatusBar", () => {
  // A runner that reports each test's time but no total (JUnit's tree messages) still shows the run's time.
  it("shows the tests' summed time when the runner reports no total", () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["MathTest", "adds()"], status: "passed", durationMs: 1000 },
      { type: "result", path: ["MathTest", "subs()"], status: "passed", durationMs: 103 },
    ]);
    r.finish(0);
    render(<TestStatusBar results={r} version={r.version} running={false} />);
    expect(screen.getByRole("status").textContent).toContain("1.1 s");
  });

  it("prefers the runner's own total", () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["MathTest", "adds()"], status: "passed", durationMs: 10 },
      { type: "summary", durationMs: 2500 },
    ]);
    r.finish(0);
    render(<TestStatusBar results={r} version={r.version} running={false} />);
    expect(screen.getByRole("status").textContent).toContain("2.5 s");
  });
});
