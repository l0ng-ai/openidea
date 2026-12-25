import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { OutlineItem } from "@/platform/ipc";
import { setFileDecorations } from "@/workbench/contributions";

const openLocation = vi.hoisted(() => vi.fn());
vi.mock("../common/open", async (orig) => ({
  ...(await orig<typeof import("../common/open")>()),
  openLocation,
}));
vi.mock("../structure/store", async (orig) => ({
  ...(await orig<typeof import("../structure/store")>()),
  useLiveOutline: () => undefined,
}));

const { FileStructureOverlay, useFileStructurePopup } = await import("../structure/StructureView");
const { useOutline, useStructureOptions } = await import("../structure/store");
const { useTracking } = await import("../common/tracking");

const item = (
  name: string,
  kind: OutlineItem["kind"],
  line: number,
  children: OutlineItem[] = [],
  visibility?: OutlineItem["visibility"],
): OutlineItem => ({
  name,
  detail: null,
  kind,
  visibility,
  range: { start: { line, col: 0 }, end: { line: line + 1, col: 1 } },
  selection_range: { start: { line, col: 4 }, end: { line, col: 4 + name.length } },
  children,
});

function open(
  items = [
    item("OrderController", "class", 0, [item("list", "method", 2), item("create", "method", 8)]),
    item("helper", "function", 22),
  ],
  path = "/p/Order.kt",
  language = "kotlin",
) {
  useOutline.setState({
    path,
    doc: 1,
    language,
    loading: false,
    error: null,
    items,
  });
  useStructureOptions.setState({ narrowDown: true });
  render(<FileStructureOverlay />);
  act(() => useFileStructurePopup.setState({ open: true }));
  return screen.getByLabelText("Filter symbols");
}

const rows = () => screen.getAllByRole("treeitem").map((r) => r.textContent);
const selected = () => screen.queryByRole("treeitem", { selected: true });
const functionsPath = "/p/functions.ts";

function disableNarrowing() {
  fireEvent.click(screen.getByRole("button", { name: "View Options" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Narrow down on typing", checked: true }));
}

function openFunctions(narrowDown: boolean) {
  useTracking.setState({ caret: { path: functionsPath, doc: 1, line: 6, col: 5, offset: 128 } });
  const input = open([item("process", "function", 0), item("separate", "function", 6)], functionsPath);
  if (!narrowDown) disableNarrowing();
  return input;
}

beforeEach(() => {
  useStructureOptions.setState({
    alphabetical: false,
    narrowDown: true,
    showFields: true,
    showNonPublic: true,
    showInherited: false,
    sortByVisibility: false,
    methodsByDefiningType: false,
    showOnlyWidgets: false,
  });
  useOutline.setState({ inheritedSupported: false, inherited: null, flutter: null });
});

afterEach(() => {
  act(() => useFileStructurePopup.setState({ open: false }));
  act(() => setFileDecorations("vcs", new Map()));
  useTracking.setState({ caret: null });
  openLocation.mockClear();
});

describe("File Structure popup", () => {
  it("keeps Markdown headings in document order and offers filtering", () => {
    useStructureOptions.setState({ alphabetical: true });
    open([item("Zebra", "key", 0), item("Apple", "key", 4)], "/p/README.md", "markdown");
    fireEvent.click(screen.getByRole("button", { name: "View Options" }));

    expect(rows()).toEqual(["Zebra", "Apple"]);
    expect(screen.queryByRole("menuitemcheckbox", { name: "Sort Alphabetically" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitemcheckbox", { name: "Narrow down on typing", checked: true })).toBeVisible();
  });

  it("shows the outline as an expanded tree; ←/→ collapse and expand until a query is typed", () => {
    const input = open();
    expect(rows()).toEqual(["OrderController", "list", "create", "helper"]);
    // The first symbol is preselected; ← collapses it, → expands it again.
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    expect(rows()).toEqual(["OrderController", "helper"]);
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(rows()).toEqual(["OrderController", "list", "create", "helper"]);
  });

  it("leaves ←/→ to the query's caret once something is typed", () => {
    const input = open();
    fireEvent.change(input, { target: { value: "order" } });
    const shown = rows();
    expect(fireEvent.keyDown(input, { key: "ArrowLeft" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "ArrowRight" })).toBe(true);
    expect(rows()).toEqual(shown);
    expect(input).toHaveValue("order");
  });

  it("collapses and expands from the tree itself", () => {
    open();
    const tree = screen.getAllByRole("tree")[0]!;
    fireEvent.keyDown(tree, { key: "ArrowLeft" });
    expect(rows()).toEqual(["OrderController", "helper"]);
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    expect(rows()).toEqual(["OrderController", "list", "create", "helper"]);
  });

  it("narrows down on typing keeping ancestors, or only highlights when that is off", () => {
    const input = open();
    fireEvent.change(input, { target: { value: "creat" } });
    expect(rows()).toEqual(["OrderController", "create"]);
    disableNarrowing();
    expect(useStructureOptions.getState().narrowDown).toBe(false);
    expect(rows()).toEqual(["OrderController", "list", "create", "helper"]);
  });

  it.each([true, false])("preselects a caret child over a stronger outside match (narrowDown=%s)", (narrowDown) => {
    useTracking.setState({ caret: { path: "/p/Caret.kt", doc: 1, line: 2, col: 5, offset: 20 } });
    const input = open(
      [
        {
          ...item("Container", "class", 0, [
            {
              ...item("current", "method", 2, [item("loadChild", "method", 3), item("loadSibling", "method", 6)]),
              range: { start: { line: 2, col: 0 }, end: { line: 7, col: 1 } },
            },
          ]),
          range: { start: { line: 0, col: 0 }, end: { line: 11, col: 1 } },
        },
        item("load", "function", 10),
      ],
      "/p/Caret.kt",
    );
    if (!narrowDown) disableNarrowing();
    expect(selected()).toHaveTextContent("current");
    fireEvent.change(input, { target: { value: "load" } });
    expect(selected()).toHaveTextContent("loadChild");
    expect(rows()).toEqual(["Container", "current", "loadChild", "loadSibling", "load"]);
  });

  describe.each(["Enter", "F4"])("%s navigation", (key) => {
    it.each([
      [false, ""],
      [false, "separate"],
      [true, ""],
      [true, "separate"],
    ] as const)("navigates to the intended symbol for query %j with narrowDown=%s", async (narrowDown, query) => {
      const input = openFunctions(narrowDown);
      fireEvent.change(input, { target: { value: query } });
      fireEvent.keyDown(input, { key });
      await waitFor(() =>
        expect(openLocation).toHaveBeenCalledWith(functionsPath, { line: 6, col: 4 }, { focus: true }),
      );
    });

    it("leaves the full tree unselected when the highlight query stops matching", () => {
      const input = openFunctions(false);
      fireEvent.change(input, { target: { value: "separate" } });
      expect(selected()).toHaveTextContent("separate");
      fireEvent.change(input, { target: { value: "separateZ" } });
      fireEvent.keyDown(input, { key });
      expect(useFileStructurePopup.getState().open).toBe(true);
      expect(rows()).toEqual(["process", "separate"]);
      expect(selected()).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent("No matches");
      expect(openLocation).not.toHaveBeenCalled();
    });

    it("still navigates after an explicit selection in the full tree", async () => {
      const input = openFunctions(false);
      fireEvent.change(input, { target: { value: "separateZ" } });
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(selected()).toHaveTextContent("process");
      fireEvent.keyDown(input, { key });
      await waitFor(() =>
        expect(openLocation).toHaveBeenCalledWith(functionsPath, { line: 0, col: 4 }, { focus: true }),
      );
    });

    it("keeps narrow mode empty for an unmatched query", () => {
      const input = openFunctions(true);
      fireEvent.change(input, { target: { value: "separateZ" } });
      fireEvent.keyDown(input, { key });
      expect(screen.getByText("No symbols")).toBeInTheDocument();
      expect(useFileStructurePopup.getState().open).toBe(true);
      expect(openLocation).not.toHaveBeenCalled();
    });
  });

  it("shows a Vue component's script declarations nested under its script block", () => {
    useOutline.setState({
      path: "/p/App.vue",
      doc: 1,
      loading: false,
      error: null,
      items: [
        item("template", "module", 0),
        { ...item("script", "module", 4), children: [item("App", "function", 8), item("size", "variable", 12)] },
      ],
    });
    render(<FileStructureOverlay />);
    act(() => useFileStructurePopup.setState({ open: true }));
    expect(rows()).toEqual(["template", "script", "App", "size"]);
  });

  it("Esc clears the filter first, then closes", () => {
    const input = open();
    fireEvent.change(input, { target: { value: "help" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect((input as HTMLInputElement).value).toBe("");
    expect(useFileStructurePopup.getState().open).toBe(true);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(useFileStructurePopup.getState().open).toBe(false);
  });

  describe("temporary filters", () => {
    const filteredItems = () => [
      item("Container", "class", 0, [
        item("hiddenField", "field", 2),
        item("hiddenMethod", "method", 4, [], "private"),
        item("visible", "method", 6),
      ]),
    ];

    it("auto-enables only the applicable filter needed for a match, without persisting it", () => {
      useStructureOptions.setState({ showFields: false, showNonPublic: false });
      const saved = localStorage.getItem("openidea.structure.options.v1");
      const input = open(filteredItems());
      const fields = screen.getByRole("checkbox", { name: "Show fields" });
      const nonPublic = screen.getByRole("checkbox", { name: "Show non-public" });
      expect(fields).not.toBeChecked();
      expect(nonPublic).not.toBeChecked();

      fireEvent.change(input, { target: { value: "hiddenField" } });
      expect(fields).toBeChecked();
      expect(nonPublic).not.toBeChecked();
      expect(screen.getByRole("treeitem", { name: "hiddenField", selected: true })).toBeVisible();
      expect(useStructureOptions.getState()).toMatchObject({ showFields: false, showNonPublic: false });
      expect(localStorage.getItem("openidea.structure.options.v1")).toBe(saved);

      fireEvent.keyDown(input, { key: "Escape" });
      expect(fields).not.toBeChecked();
      fireEvent.keyDown(input, { key: "Escape" });
      expect(useFileStructurePopup.getState().open).toBe(false);
      act(() => useFileStructurePopup.setState({ open: true }));
      expect(screen.getByLabelText("Filter symbols")).toHaveValue("");
      expect(screen.getByRole("checkbox", { name: "Show fields" })).not.toBeChecked();
      expect(useStructureOptions.getState().showFields).toBe(false);
    });

    it("tries unchecked filters one at a time until a match appears, then restores all on Escape", () => {
      useStructureOptions.setState({ showFields: false, showNonPublic: false });
      const input = open(filteredItems());
      const fields = screen.getByRole("checkbox", { name: "Show fields" });
      const nonPublic = screen.getByRole("checkbox", { name: "Show non-public" });

      fireEvent.change(input, { target: { value: "hiddenMethod" } });
      expect(fields).toBeChecked();
      expect(nonPublic).toBeChecked();
      expect(screen.getByRole("treeitem", { name: "hiddenMethod", selected: true })).toBeVisible();
      expect(useStructureOptions.getState()).toMatchObject({ showFields: false, showNonPublic: false });

      fireEvent.keyDown(input, { key: "Escape" });
      expect(input).toHaveValue("");
      expect(fields).not.toBeChecked();
      expect(nonPublic).not.toBeChecked();
      expect(screen.getByRole("treeitem", { name: "visible" })).toBeVisible();
    });

    it("does not immediately re-enable a restored filter after backspace", () => {
      useStructureOptions.setState({ showFields: false, showNonPublic: false });
      const input = open(filteredItems());
      const fields = screen.getByRole("checkbox", { name: "Show fields" });
      fireEvent.change(input, { target: { value: "hiddenField" } });
      expect(fields).toBeChecked();

      fireEvent.change(input, { target: { value: "hiddenFiel" } });
      expect(fields).not.toBeChecked();
      expect(screen.getByText("No symbols")).toBeInTheDocument();
      expect(useStructureOptions.getState().showFields).toBe(false);
    });

    it("does not auto-enable filters when Narrow down on typing is off", () => {
      useStructureOptions.setState({ showFields: false, showNonPublic: false });
      const input = open(filteredItems());
      act(() => useStructureOptions.setState({ narrowDown: false }));
      const fields = screen.getByRole("checkbox", { name: "Show fields" });
      const nonPublic = screen.getByRole("checkbox", { name: "Show non-public" });

      fireEvent.change(input, { target: { value: "hiddenField" } });
      expect(fields).not.toBeChecked();
      expect(nonPublic).not.toBeChecked();
      expect(screen.queryByRole("treeitem", { name: "hiddenField" })).toBeNull();
      expect(useStructureOptions.getState()).toMatchObject({ showFields: false, showNonPublic: false });
    });

    it("restores an auto-enabled filter on backspace without reverting a manual checkbox change", () => {
      useStructureOptions.setState({ showFields: false, showNonPublic: false });
      const input = open(filteredItems());
      const fields = screen.getByRole("checkbox", { name: "Show fields" });
      const nonPublic = screen.getByRole("checkbox", { name: "Show non-public" });
      fireEvent.change(input, { target: { value: "hiddenField" } });
      expect(fields).toBeChecked();

      fireEvent.click(nonPublic);
      expect(useStructureOptions.getState().showNonPublic).toBe(true);
      fireEvent.change(input, { target: { value: "hiddenFielX" } });
      expect(fields).toBeChecked(); // Same-length edits do not trigger IDEA's backspace restore.
      fireEvent.change(input, { target: { value: "visible" } });
      expect(fields).not.toBeChecked();
      expect(nonPublic).toBeChecked();
      expect(screen.getByRole("treeitem", { name: "visible", selected: true })).toBeVisible();
      expect(screen.queryByRole("treeitem", { name: "hiddenField" })).toBeNull();
      expect(useStructureOptions.getState()).toMatchObject({ showFields: false, showNonPublic: true });

      fireEvent.keyDown(input, { key: "Escape" });
      fireEvent.keyDown(input, { key: "Escape" });
      act(() => useFileStructurePopup.setState({ open: true }));
      expect(screen.getByRole("checkbox", { name: "Show fields" })).not.toBeChecked();
      expect(screen.getByRole("checkbox", { name: "Show non-public" })).toBeChecked();
    });

    it("temporarily enables Show inherited members and restores it when the query gets shorter", () => {
      const input = open([item("Container", "class", 0, [item("own", "method", 2)])]);
      const inherited = [{ item: item("inheritedNeedle", "method", 40), path: "/lib/Base.kt", owner: "Base" }];
      act(() => useOutline.setState({ inheritedSupported: true, inherited: new Map([["0:4", inherited]]) }));
      const checkbox = screen.getByRole("checkbox", { name: "Show inherited members" });
      expect(checkbox).not.toBeChecked();

      fireEvent.change(input, { target: { value: "inheritedNeedle" } });
      expect(checkbox).toBeChecked();
      expect(screen.getByRole("treeitem", { name: /^inheritedNeedle/, selected: true })).toBeVisible();
      expect(useStructureOptions.getState().showInherited).toBe(false);

      fireEvent.change(input, { target: { value: "own" } });
      expect(checkbox).not.toBeChecked();
      expect(screen.getByRole("treeitem", { name: "own", selected: true })).toBeVisible();
      expect(screen.queryByRole("treeitem", { name: /^inheritedNeedle/ })).toBeNull();
      expect(useStructureOptions.getState().showInherited).toBe(false);
    });
  });

  it("offers Show inherited members only when the server knows type hierarchies", () => {
    open();
    expect(screen.queryByLabelText("Show inherited members")).toBeNull();
    const inherited = [{ item: item("toString", "method", 40), path: "/lib/Object.kt", owner: "Any" }];
    act(() => useOutline.setState({ inheritedSupported: true, inherited: new Map([["0:4", inherited]]) }));
    expect(rows()).toEqual(["OrderController", "list", "create", "helper"]);
    fireEvent.click(screen.getByLabelText("Show inherited members"));
    expect(useStructureOptions.getState().showInherited).toBe(true);
    expect(rows()).toEqual(["OrderController", "list", "create", "toString↑Any", "helper"]);
    act(() => {
      useStructureOptions.setState({ showInherited: false });
      useOutline.setState({ inheritedSupported: false, inherited: null });
    });
  });

  it("groups inherited members under their defining type and remembers the option", async () => {
    useStructureOptions.setState({ showInherited: true, methodsByDefiningType: false });
    open([item("Dog", "class", 0, [item("bark", "method", 2)])], "/p/Dog.kt");
    const base = {
      path: "/p/Animal.kt",
      owner: "Animal",
      ownerKind: "class" as const,
      ownerSelection: { line: 0, col: 6 },
    };
    act(() =>
      useOutline.setState({
        inheritedSupported: true,
        inherited: new Map([
          [
            "0:4",
            [
              { ...base, item: item("eat", "method", 40) },
              { ...base, item: item("sleep", "method", 41) },
            ],
          ],
        ]),
      }),
    );
    expect(rows()).toEqual(["Dog", "bark", "eat↑Animal", "sleep↑Animal"]);

    fireEvent.click(screen.getByRole("button", { name: "View Options" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Methods by Defining Type" }));
    expect(useStructureOptions.getState().methodsByDefiningType).toBe(true);
    expect(JSON.parse(localStorage.getItem("openidea.structure.options.v1") ?? "{}")).toMatchObject({
      methodsByDefiningType: true,
    });
    expect(rows()).toEqual(["Dog", "bark", "Animal", "eat↑Animal", "sleep↑Animal"]);
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: "Animal" }));
    await waitFor(() =>
      expect(openLocation).toHaveBeenCalledWith("/p/Animal.kt", { line: 0, col: 6 }, { focus: true }),
    );
  });

  it("colours rows by the file's VCS status without overriding dim or inherited styling", () => {
    const path = "/p/Order.kt";
    setFileDecorations(
      "vcs",
      new Map([
        [path, { color: "var(--vcs-modified)" }],
        ["/p/Base.kt", { color: "var(--vcs-added)" }],
      ]),
    );
    useStructureOptions.setState({ showInherited: true, methodsByDefiningType: false });
    const input = open(
      [item("OrderController", "class", 0, [item("list", "method", 2)]), item("helper", "function", 22)],
      path,
    );
    act(() =>
      useOutline.setState({
        inheritedSupported: true,
        inherited: new Map([
          ["0:4", [{ item: item("age", "field", 40), path: "/p/Base.kt", owner: "Base", ownerKind: "class" }]],
        ]),
      }),
    );
    const colorOf = (name: string) => {
      const row = screen.getByRole("treeitem", { name: new RegExp(`^${name}`) });
      return row.querySelector<HTMLElement>("span[style]")?.style.color ?? "";
    };
    expect(colorOf("list")).toBe("var(--vcs-modified)");
    expect(colorOf("age")).toBe("");
    disableNarrowing();
    fireEvent.change(input, { target: { value: "list" } });
    expect(colorOf("list")).toBe("var(--vcs-modified)");
    expect(colorOf("helper")).toBe("");
  });
});
