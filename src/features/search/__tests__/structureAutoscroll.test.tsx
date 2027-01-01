import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { _emitEditorEvent, setShownLine } from "@/editor/api";
import type { OutlineItem } from "@/platform/ipc";
import { useTabs } from "@/editor/core/controller";
import { setEditorOutline, setFileDecorations } from "@/workbench/contributions";

vi.mock("../structure/store", async (orig) => ({
  ...(await orig<typeof import("../structure/store")>()),
  useLiveOutline: () => undefined,
}));

const { FileStructureOverlay, StructureHeaderActions, StructureView, useFileStructurePopup } =
  await import("../structure/StructureView");
const { useOutline, useStructureExpansion, useStructureOptions } = await import("../structure/store");
const { useTracking } = await import("../common/tracking");

const path = "/p/README.md";
const section = (name: string, line: number, children: OutlineItem[] = []): OutlineItem => ({
  name,
  detail: null,
  kind: "key",
  range: { start: { line, col: 0 }, end: { line: line + 9, col: 0 } },
  selection_range: { start: { line, col: 2 }, end: { line, col: 4 } },
  children,
});
const item = (name: string, kind: OutlineItem["kind"], line: number, children: OutlineItem[] = []): OutlineItem => ({
  ...section(name, line, children),
  kind,
});
const span = (
  name: string,
  kind: OutlineItem["kind"],
  start: number,
  end: number,
  children: OutlineItem[] = [],
): OutlineItem => ({
  name,
  detail: null,
  kind,
  range: { start: { line: start, col: 0 }, end: { line: end, col: 0 } },
  selection_range: { start: { line: start, col: 4 }, end: { line: start, col: 8 } },
  children,
});
const counterOutline = () => [
  span("Counter", "class", 0, 20, [span("inc", "method", 2, 5), span("dec", "method", 10, 13)]),
];
const selected = () => screen.getAllByRole("treeitem").find((r) => r.getAttribute("aria-selected") === "true");

describe("Structure Autoscroll from Source", () => {
  afterEach(() => {
    cleanup();
    act(() => setShownLine(path, null));
    useTracking.setState({ caret: null });
    useStructureExpansion.setState({ byDoc: new Map() });
  });

  it("follows the line a view shows instead of the editor, else the caret", () => {
    useOutline.setState({
      path,
      doc: 1,
      language: "markdown",
      loading: false,
      error: null,
      items: [section("H0", 0), section("H1", 10), section("H2", 20), section("H3", 30)],
    });
    useStructureOptions.setState({ autoscrollFromSource: true });
    useTracking.setState({ caret: { path, doc: 1, line: 12, col: 0, offset: 0 } });
    render(<StructureView />);
    expect(selected()?.textContent).toContain("H1");

    act(() => setShownLine(path, 25));
    expect(selected()?.textContent).toContain("H2");
    act(() => setShownLine("/p/other.md", 35));
    expect(selected()?.textContent).toContain("H2");

    act(() => setShownLine(path, null));
    expect(selected()?.textContent).toContain("H1");
  });

  it("does not re-render the outline on caret moves while Autoscroll from Source is off", () => {
    const codePath = "/p/Counter.java";
    const preferences = useStructureOptions.getState();
    useOutline.setState({
      path: codePath,
      doc: 1,
      language: "java",
      loading: false,
      error: null,
      items: counterOutline(),
      flutter: null,
      inheritedSupported: false,
      inherited: null,
    });
    useStructureOptions.setState({ autoscrollFromSource: false, alphabetical: false });
    useTracking.setState({ caret: { path: codePath, doc: 1, line: 3, col: 0, offset: 10 } });
    let commits = 0;
    render(
      <Profiler id="structure" onRender={() => commits++}>
        <StructureView />
      </Profiler>,
    );
    expect(screen.getAllByRole("treeitem").map((row) => row.textContent)).toEqual(["Counter", "inc", "dec"]);
    commits = 0;
    try {
      act(() => useTracking.setState({ caret: { path: codePath, doc: 1, line: 11, col: 0, offset: 20 } }));
      act(() => useTracking.setState({ caret: { path: codePath, doc: 1, line: 0, col: 0, offset: 0 } }));
      expect(commits).toBe(0);
    } finally {
      act(() => useStructureOptions.setState(preferences));
    }
  });

  it("follows the caret once Autoscroll from Source is enabled", () => {
    const codePath = "/p/Counter.java";
    const preferences = useStructureOptions.getState();
    useOutline.setState({
      path: codePath,
      doc: 1,
      language: "java",
      loading: false,
      error: null,
      items: counterOutline(),
      flutter: null,
      inheritedSupported: false,
      inherited: null,
    });
    useStructureOptions.setState({ autoscrollFromSource: false, alphabetical: false });
    useTracking.setState({ caret: { path: codePath, doc: 1, line: 3, col: 0, offset: 10 } });
    try {
      render(<StructureView />);
      expect(selected()).toBeUndefined();
      act(() => useStructureOptions.setState({ autoscrollFromSource: true }));
      expect(selected()?.textContent).toContain("inc");
      act(() => useTracking.setState({ caret: { path: codePath, doc: 1, line: 11, col: 0, offset: 20 } }));
      expect(selected()?.textContent).toContain("dec");
    } finally {
      act(() => useStructureOptions.setState(preferences));
    }
  });
});

it("shows the outline of the selected custom editor and navigates its own tab", () => {
  const first = vi.fn();
  const second = vi.fn();
  const input = { kind: "pluginEditor", key: "pluginEditor:paper", path: "/p/paper.pdf" };
  const tab = (id: string) => ({ id, input, preview: false, pinned: false });
  const previous = useTabs.getState();
  const options = useStructureOptions.getState();
  useTabs.setState({
    activePane: "left",
    panes: {
      left: { id: "left", tabs: [tab("one")], active: "one", mru: ["one"] },
      right: { id: "right", tabs: [tab("two")], active: "two", mru: ["two"] },
    },
  });
  setEditorOutline("one", {
    nodes: [{ id: "1", label: "First", children: [{ id: "1.1", label: "Chapter", children: [] }] }],
    navigate: first,
  });
  setEditorOutline("two", { nodes: [{ id: "2", label: "Second", children: [] }], navigate: second });
  useStructureOptions.setState({ autoscrollToSource: true });
  try {
    render(<StructureView />);
    expect(screen.getAllByRole("treeitem").map((row) => row.textContent)).toEqual(["First", "Chapter"]);
    fireEvent.mouseDown(screen.getByRole("treeitem", { name: "Chapter" }), { button: 0 });
    expect(first).toHaveBeenCalledWith("1.1", false);
    expect(second).not.toHaveBeenCalled();
    act(() => useTabs.setState({ activePane: "right" }));
    expect(screen.getAllByRole("treeitem").map((row) => row.textContent)).toEqual(["Second"]);
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: "Second" }));
    expect(second).toHaveBeenCalledWith("2", true);
  } finally {
    cleanup();
    useTabs.setState(previous);
    setEditorOutline("one", null);
    setEditorOutline("two", null);
    useStructureOptions.setState(options);
  }
});

it("opens File Structure on a custom editor's outline, ready for the keyboard", async () => {
  const navigate = vi.fn();
  const previous = useTabs.getState();
  const input = { kind: "pluginEditor", key: "pluginEditor:paper", path: "/p/paper.pdf" };
  const tab = { id: "one", input, preview: false, pinned: false };
  useTabs.setState({
    activePane: "left",
    panes: { left: { id: "left", tabs: [tab], active: "one", mru: ["one"] } },
  });
  setEditorOutline("one", {
    nodes: [
      { id: "1", label: "First", children: [] },
      { id: "2", label: "Second", children: [] },
    ],
    navigate,
  });
  useFileStructurePopup.setState({ open: true });
  try {
    render(<FileStructureOverlay />);
    const tree = screen.getByRole("tree", { name: "Structure" });
    await waitFor(() => expect(tree).toHaveFocus());
    fireEvent.keyDown(tree, { key: "End" });
    fireEvent.keyDown(tree, { key: "Enter" });
    expect(navigate).toHaveBeenCalledExactlyOnceWith("2", true);
    expect(useFileStructurePopup.getState().open).toBe(false);
  } finally {
    cleanup();
    useFileStructurePopup.setState({ open: false });
    useTabs.setState(previous);
    setEditorOutline("one", null);
  }
});

describe("Structure outline", () => {
  afterEach(() => {
    cleanup();
    act(() => setFileDecorations("vcs", new Map()));
    useStructureExpansion.setState({ byDoc: new Map() });
    useStructureOptions.setState({ alphabetical: false });
  });

  it.each(["markdown", "mdx"])("keeps %s headings in document order with sorting enabled", (language) => {
    useOutline.setState({
      path,
      doc: 1,
      language,
      items: [section("Zebra", 0, [section("Zebra section", 1), section("Apple section", 2)]), section("Apple", 10)],
      flutter: null,
      loading: false,
      error: null,
    });
    useStructureOptions.setState({ alphabetical: true, autoscrollFromSource: false });
    render(
      <>
        <StructureHeaderActions />
        <StructureView />
      </>,
    );

    expect(screen.getAllByRole("treeitem").map((row) => row.textContent)).toEqual([
      "Zebra",
      "Zebra section",
      "Apple section",
      "Apple",
    ]);
    expect(screen.getByRole("button", { name: "View Options" })).toBeDisabled();
    expect(useStructureOptions.getState().alphabetical).toBe(true);
  });

  it("starts with the first two Markdown heading tiers and allows expanding deeper headings", () => {
    useOutline.setState({
      path,
      doc: 1,
      language: "markdown",
      items: [section("Title", 0, [section("Section", 1, [section("Subsection", 2)])])],
      flutter: null,
      loading: false,
      error: null,
    });
    useStructureOptions.setState({ autoscrollFromSource: false });
    render(<StructureView />);

    const rows = () => screen.getAllByRole("treeitem").map((row) => row.textContent);
    expect(rows()).toEqual(["Title", "Section"]);
    expect(screen.getByRole("treeitem", { name: "Title" })).toHaveAttribute("aria-level", "1");
    const chapter = screen.getByRole("treeitem", { name: "Section" });
    expect(chapter).toHaveAttribute("aria-expanded", "false");
    expect(chapter.querySelectorAll("svg")).toHaveLength(1);

    fireEvent.mouseDown(chapter.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(rows()).toEqual(["Title", "Section", "Subsection"]);
    expect(screen.getByRole("treeitem", { name: "Subsection" }).querySelector("svg")).toBeNull();
  });

  it("keeps View Options available while switching files", () => {
    useOutline.setState({ path, doc: 1, language: "markdown", items: [section("Title", 0)], loading: false });
    render(<StructureHeaderActions />);

    const options = screen.getByRole("button", { name: "View Options" });
    act(() => useOutline.setState({ path: "/p/main.py", doc: 2, language: "python", items: null, loading: true }));
    expect(screen.getByRole("button", { name: "View Options" })).toBe(options);
    fireEvent.click(options);
    expect(screen.getByRole("menuitemcheckbox", { name: "Alphabetically" })).toBeVisible();

    act(() => useOutline.setState({ items: [], loading: false }));
    expect(screen.getByRole("button", { name: "View Options" })).toBe(options);
    expect(screen.queryByRole("button", { name: "Select Current Symbol" })).not.toBeInTheDocument();
  });

  it("shows the Python Sort and Show groups without marking the toolbar button pressed", () => {
    const field = { ...section("zebra", 1), kind: "field" as const, visibility: "private" as const };
    const method = { ...section("apple", 2), kind: "method" as const, visibility: "public" as const };
    useOutline.setState({
      path: "/p/report.py",
      doc: 3,
      language: "python",
      items: [{ ...section("Report", 0, [field, method]), kind: "class" }],
      flutter: null,
      inheritedSupported: false,
      inherited: null,
      loading: false,
      error: null,
    });
    const preferences = useStructureOptions.getState();
    useStructureOptions.setState({
      alphabetical: false,
      sortByVisibility: true,
      showNonPublic: false,
      showInherited: false,
      showPythonInherited: true,
    });
    try {
      render(
        <>
          <StructureHeaderActions />
          <StructureView />
        </>,
      );
      expect(screen.getAllByRole("treeitem").map((row) => row.textContent)).toEqual(["Report", "zebra", "apple"]);
      const button = screen.getByRole("button", { name: "View Options" });
      fireEvent.click(button);
      const menu = screen.getByRole("menu", { name: "View Options" });
      expect(menu.textContent).toBe("SortAlphabeticallyMethods by Defining TypeShowFieldsInherited");
      expect(screen.getByRole("menuitemcheckbox", { name: "Inherited", checked: true })).toBeVisible();
      expect(button).not.toHaveAttribute("aria-pressed");
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Inherited" }));
      expect(useStructureOptions.getState().showPythonInherited).toBe(false);
      expect(useStructureOptions.getState().showInherited).toBe(false);
    } finally {
      act(() => useStructureOptions.setState(preferences));
    }
  });

  it("starts with IntelliJ's Python Structure defaults", () => {
    const { alphabetical, showFields, showInherited, showPythonInherited } = useStructureOptions.getInitialState();
    expect({ alphabetical, showFields, showInherited, showPythonInherited }).toEqual({
      alphabetical: false,
      showFields: true,
      showInherited: false,
      showPythonInherited: true,
    });
  });

  it("closes View Options on a document change without reopening it on return", () => {
    const code = { path: "/p/main.py", doc: 2, language: "python", items: [section("Counter", 0)] };
    useOutline.setState(code);
    render(<StructureHeaderActions />);
    const options = screen.getByRole("button", { name: "View Options" });
    fireEvent.click(options);
    expect(options).toHaveAttribute("aria-expanded", "true");
    act(() => useOutline.setState({ path, doc: 1, language: "markdown" }));
    expect(options).toBeDisabled();
    act(() => useOutline.setState(code));
    expect(options).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(options);
    act(() => useOutline.setState({ path: "/p/renamed.py" }));
    expect(options).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps folds per open document and applies default expansion to new symbols", () => {
    const items = [section("First", 0, [section("one", 1)]), section("Second", 10, [section("two", 11)])];
    const a = { path: "/p/a.ts", doc: 1, language: "typescript", items, loading: false };
    const b = { ...a, path: "/p/b.ts", doc: 2 };
    useStructureOptions.setState({ autoscrollFromSource: false });
    useOutline.setState(a);
    render(<StructureView />);
    const toggle = (name: string) =>
      fireEvent.mouseDown(screen.getByRole("treeitem", { name }).querySelector("[data-tree-toggle]")!, { button: 0 });
    toggle("First");
    expect(screen.queryByText("one")).toBeNull();
    act(() => useOutline.setState(b));
    expect(screen.getByText("one")).toBeVisible();
    toggle("Second");
    act(() => useOutline.setState(a));
    expect(screen.queryByText("one")).toBeNull();
    expect(screen.getByText("two")).toBeVisible();
    act(() => useOutline.setState({ items: [...items, section("Third", 20, [section("three", 21)])] }));
    expect(screen.getByText("three")).toBeVisible();
    act(() => useOutline.setState(b));
    expect(screen.queryByText("two")).toBeNull();
    act(() => _emitEditorEvent({ type: "docClosed", doc: a.doc, path: a.path }));
    act(() => useOutline.setState(a));
    expect(screen.getByText("one")).toBeVisible();
  });

  it.each([
    ["plaintext", "/p/notes.txt"],
    ["ignore", "/p/.gitignore"],
  ])("hides View Options for a %s file without an outline and when no editor is active", (language, path) => {
    useOutline.setState({ path, doc: 1, language, items: [], loading: false });
    render(<StructureHeaderActions />);
    expect(screen.queryByRole("button", { name: "View Options" })).not.toBeInTheDocument();

    act(() => useOutline.setState({ path: "/p/empty.py", doc: 2, language: "python", items: [] }));
    expect(screen.getByRole("button", { name: "View Options" })).toBeEnabled();

    act(() => useOutline.setState({ path: null, doc: null, language: null, items: null }));
    expect(screen.queryByRole("button", { name: "View Options" })).not.toBeInTheDocument();
  });

  it("starts a code outline at its actual symbols and keeps their icons", () => {
    const field = { ...section("value", 1), kind: "field" as const };
    useOutline.setState({
      path: "/p/main.ts",
      doc: 2,
      language: "typescript",
      items: [{ ...section("Counter", 0, [field]), kind: "class" }],
      flutter: null,
      loading: false,
      error: null,
    });
    render(<StructureView />);

    expect(screen.getAllByRole("treeitem").map((row) => row.textContent)).toEqual(["Counter", "value"]);
    expect(screen.getByRole("treeitem", { name: "Counter" })).toHaveAttribute("aria-level", "1");
    expect(screen.getByRole("treeitem", { name: "value" }).querySelector("svg")).toBeInTheDocument();
  });

  it("groups inherited members by defining type from View Options", () => {
    const preferences = useStructureOptions.getState();
    const dog = item("Dog", "class", 0, [item("bark", "method", 2)]);
    const base = {
      path: "/p/Animal.java",
      owner: "Animal",
      ownerKind: "class" as const,
      ownerSelection: { line: 0, col: 6 },
    };
    useOutline.setState({
      path: "/p/Dog.java",
      doc: 4,
      language: "java",
      loading: false,
      error: null,
      items: [dog],
      flutter: null,
      inheritedSupported: true,
      inherited: new Map([
        [
          "0:2",
          [
            { ...base, item: item("eat", "method", 40) },
            { ...base, item: item("sleep", "method", 41) },
          ],
        ],
      ]),
    });
    useStructureOptions.setState({ showInherited: true, methodsByDefiningType: false, autoscrollFromSource: false });
    try {
      render(
        <>
          <StructureHeaderActions />
          <StructureView />
        </>,
      );
      const rows = () => screen.getAllByRole("treeitem").map((row) => row.textContent);
      expect(rows()).toEqual(["Dog", "bark", "eat↑Animal", "sleep↑Animal"]);

      fireEvent.click(screen.getByRole("button", { name: "View Options" }));
      const option = screen.getByRole("menuitemcheckbox", { name: "Methods by Defining Type" });
      expect(option).toHaveAttribute("aria-checked", "false");
      fireEvent.click(option);
      expect(useStructureOptions.getState().methodsByDefiningType).toBe(true);
      expect(rows()).toEqual(["Dog", "bark", "Animal", "eat↑Animal", "sleep↑Animal"]);
    } finally {
      act(() => useStructureOptions.setState(preferences));
    }
  });

  it("colours rows by the file's VCS status and restores them when it clears", () => {
    const path = "/p/Order.java";
    setFileDecorations("vcs", new Map([[path, { color: "var(--vcs-modified)" }]]));
    useOutline.setState({
      path,
      doc: 5,
      language: "java",
      loading: false,
      error: null,
      items: [item("Order", "class", 0, [item("save", "method", 2)])],
      flutter: null,
      inheritedSupported: false,
      inherited: null,
    });
    useStructureOptions.setState({ autoscrollFromSource: false });
    render(<StructureView />);

    expect(screen.getByText("save").style.color).toBe("var(--vcs-modified)");
    act(() => setFileDecorations("vcs", new Map()));
    expect(screen.getByText("save").style.color).toBe("");
  });
});
