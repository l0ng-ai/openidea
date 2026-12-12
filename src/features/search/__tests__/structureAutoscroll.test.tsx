import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setShownLine } from "@/editor/api";
import type { OutlineItem } from "@/platform/ipc";

vi.mock("../structure/store", async (orig) => ({
  ...(await orig<typeof import("../structure/store")>()),
  useLiveOutline: () => undefined,
}));

const { StructureHeaderActions, StructureView } = await import("../structure/StructureView");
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
const selected = () => screen.getAllByRole("treeitem").find((r) => r.getAttribute("aria-selected") === "true");

describe("Structure Autoscroll from Source", () => {
  afterEach(() => {
    cleanup();
    act(() => setShownLine(path, null));
    useTracking.setState({ caret: null });
    useStructureExpansion.setState({ path: null, keys: new Set() });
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
});

describe("Structure outline", () => {
  afterEach(() => {
    cleanup();
    useStructureExpansion.setState({ path: null, keys: new Set() });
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
    expect(screen.getByRole("menuitemcheckbox", { name: "Sort Alphabetically" })).toBeVisible();

    act(() => useOutline.setState({ items: [], loading: false }));
    expect(screen.getByRole("button", { name: "View Options" })).toBe(options);
    expect(screen.queryByRole("button", { name: "Select Current Symbol" })).not.toBeInTheDocument();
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
});
