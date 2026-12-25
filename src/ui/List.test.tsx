import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { HighlightedText } from "./HighlightedText";
import { List, listNavigate } from "./List";
import { fuzzyMatch, indexRuns, wordMatch } from "./match";

type Row = { section: string } | { name: string; hits: number[] };
const items: Row[] = [
  { section: "Classes" },
  { name: "OrderController", hits: [0, 1, 2, 5, 6, 7] },
  { name: "OrderControllerTest", hits: [0, 1, 2] },
  { section: "Actions" },
  { name: "Optimize Imports", hits: [] },
];
const isSection = (r: Row) => "section" in r;

describe("HighlightedText", () => {
  it("wraps matched runs in <mark>", () => {
    const { container } = render(<HighlightedText text="OrderController" indices={[0, 1, 2, 5, 6, 7]} />);
    expect([...container.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["Ord", "Con"]);
    expect(container.textContent).toBe("OrderController");
  });

  it("indexRuns groups consecutive indices", () => {
    expect(indexRuns([0, 1, 2, 5, 7, 8])).toEqual([
      [0, 3],
      [5, 6],
      [7, 9],
    ]);
  });

  it("fuzzyMatch prefers substrings, then camel humps", () => {
    expect(fuzzyMatch("OrderController", "con")).toEqual([5, 6, 7]);
    expect(fuzzyMatch("OrderController", "oc")).toEqual([0, 5]);
    expect(fuzzyMatch("OrderController", "xyz")).toBeNull();
  });

  it("keeps match indices on the text when a letter lower-cases to two code units", () => {
    // "İ".toLowerCase() is "i̇" (two code units), which shifted every index after it.
    expect(fuzzyMatch("İletişimController", "con")).toEqual([8, 9, 10]);
    expect(wordMatch("İletişimController", "con")).toEqual([8, 9, 10]);
    expect(fuzzyMatch("İletişimForm", "if")).toEqual([0, 8]);
    expect(fuzzyMatch("İletişimForm", "ilf")).toEqual([0, 1, 8]);
    expect(fuzzyMatch("İletişim", "İle")).toEqual([0, 1, 2]);
    expect(fuzzyMatch("Kayıt İşlemi", "işl")).toEqual([6, 7, 8]);
    expect(fuzzyMatch("İletişim", "xyz")).toBeNull();
    expect(fuzzyMatch("İ ΟΔΟΣ", "ΟΔΟΣ")).toEqual([2, 3, 4, 5]);
  });
});

describe("List", () => {
  const renderList = (onActivate = vi.fn()) =>
    render(
      <List<Row>
        aria-label="Results"
        items={items}
        getKey={(r, i) => ("section" in r ? `s${i}` : r.name)}
        isSection={isSection}
        renderSection={(r) => ("section" in r ? r.section : null)}
        onActivate={onActivate}
        renderItem={(r, { active }) =>
          "name" in r ? <HighlightedText text={r.name} indices={r.hits} tone={active ? "accent" : "strong"} /> : null
        }
      />,
    );

  it("renders a table body of numbered rows instead of options", () => {
    render(
      <List
        items={["a", "b"]}
        getKey={(r) => r}
        renderItem={(r) => <span role="gridcell">{r}</span>}
        tableBody={{ headerRows: 1 }}
      />,
    );
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByRole("option")).toBeNull();
    const rows = screen.getAllByRole("row");
    expect(rows.map((r) => r.getAttribute("aria-rowindex"))).toEqual(["2", "3"]);
  });

  it("tints rows with their file colour (#9376)", () => {
    render(
      <List
        aria-label="Targets"
        items={["src/test/FakeGreeter.java", "src/main/FriendlyGreeter.java"]}
        getKey={(r) => r}
        renderItem={(r) => <span>{r}</span>}
        rowTint={(r) => (r.includes("/test/") ? "var(--file-color-green)" : undefined)}
      />,
    );
    const [test, main] = screen.getAllByRole("option");
    expect(test!.style.getPropertyValue("--row-tint")).toBe("var(--file-color-green)");
    expect(main!.style.getPropertyValue("--row-tint")).toBe("");
  });

  it("tells assistive tech which row of a table body is selected", () => {
    render(
      <List
        items={["a", "b"]}
        getKey={(r) => r}
        renderItem={(r) => <span role="gridcell">{r}</span>}
        defaultActiveIndex={0}
        tableBody={{ headerRows: 1 }}
      />,
    );
    const body = screen.getByRole("rowgroup");
    const rows = screen.getAllByRole("row");
    expect(rows.map((r) => r.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    expect(body).toHaveAttribute("aria-activedescendant", rows[0]!.id);
    fireEvent.keyDown(body, { key: "ArrowDown" });
    expect(screen.getAllByRole("row").map((r) => r.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    expect(body).toHaveAttribute("aria-activedescendant", rows[1]!.id);
  });

  it("renders section headers that are skipped by keyboard navigation", () => {
    const onActivate = vi.fn();
    renderList(onActivate);
    const list = screen.getByRole("listbox");
    expect(screen.getByText("Classes")).toBeInTheDocument();
    const options = () => screen.getAllByRole("option");
    expect(options()).toHaveLength(3);
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(options()[2]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onActivate).toHaveBeenCalledWith(items[4], 4, expect.anything());
    fireEvent.keyDown(list, { key: "Home" });
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
  });

  it("keeps a visible hovered row in place and still scrolls to keyboard selections", () => {
    const rows = Array.from({ length: 40 }, (_, i) => `Item ${i}`);
    render(<List items={rows} getKey={(r) => r} renderItem={(r) => r} rowHeight={20} hoverSelects />);
    const list = screen.getByRole("listbox");
    Object.defineProperty(list, "clientHeight", { value: 200 });
    Object.defineProperty(list, "scrollHeight", { value: 800 });
    list.scrollTop = 20;
    fireEvent.scroll(list);
    // A browser can move the viewport before delivering the corresponding scroll event.
    list.scrollTop = 0;
    const scroll = vi.spyOn(list, "scrollTo");
    const hovered = screen.getByRole("option", { name: "Item 4" });
    fireEvent.pointerMove(hovered);
    expect(hovered).toHaveAttribute("aria-selected", "true");
    expect(scroll).not.toHaveBeenCalled();
    fireEvent.keyDown(list, { key: "End" });
    expect(scroll).toHaveBeenCalledOnce();
  });

  it("keeps the row chosen with the keyboard while rows scroll under a resting pointer", () => {
    const rows = Array.from({ length: 5 }, (_, i) => `Item ${i}`);
    render(<List items={rows} getKey={(r) => r} renderItem={(r) => r} rowHeight={20} hoverSelects />);
    const row = (i: number) => screen.getByRole("option", { name: `Item ${i}` });
    const at = { clientX: 40, clientY: 20 };
    fireEvent.pointerMove(row(1), at);
    expect(row(1)).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "End" });
    // WebKit reports a move at the same place when another row scrolls there.
    fireEvent.pointerMove(row(3), at);
    expect(row(4)).toHaveAttribute("aria-selected", "true");
    // Scrolling with the wheel selects the row that comes under the pointer.
    fireEvent.wheel(row(3), at);
    fireEvent.pointerMove(row(2), at);
    expect(row(2)).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "End" });
    fireEvent.pointerMove(row(3), { clientX: 41, clientY: 20 });
    expect(row(3)).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the viewport where the user scrolled it while rows stream in (#9124)", () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => `Item ${i}`);
    const { rerender } = render(<List items={rows(40)} getKey={(r) => r} renderItem={(r) => r} rowHeight={20} />);
    const list = screen.getByRole("listbox");
    Object.defineProperty(list, "clientHeight", { value: 200 });
    Object.defineProperty(list, "scrollHeight", { value: 800 });
    rerender(<List items={rows(41)} getKey={(r) => r} renderItem={(r) => r} rowHeight={20} />);
    list.scrollTop = 300;
    fireEvent.scroll(list);
    const scroll = vi.spyOn(list, "scrollTo");
    rerender(<List items={rows(60)} getKey={(r) => r} renderItem={(r) => r} rowHeight={20} />);
    rerender(<List items={rows(80)} getKey={(r) => r} renderItem={(r) => r} rowHeight={20} />);
    expect(scroll).not.toHaveBeenCalled();
    // Moving the selection still reveals it.
    fireEvent.keyDown(list, { key: "End" });
    expect(scroll).toHaveBeenCalled();
  });

  it("highlights matched characters in rows", () => {
    renderList();
    const first = screen.getAllByRole("option")[0]!;
    expect([...first.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["Ord", "Con"]);
  });

  it("keeps the focused list when its items run out, showing the empty state inside it", () => {
    const row = (r: string) => <span>{r}</span>;
    const props = { "aria-label": "Results", getKey: (r: string) => r, renderItem: row, empty: <span>Nothing</span> };
    const { rerender } = render(<List {...props} items={["a"]} />);
    const list = screen.getByRole("listbox");
    list.focus();
    rerender(<List {...props} items={[]} />);
    expect(screen.getByRole("listbox")).toBe(list);
    expect(document.activeElement).toBe(list);
    expect(list.textContent).toBe("Nothing");
    rerender(<List {...props} items={["b"]} />);
    expect(screen.getByRole("option").textContent).toBe("b");
  });

  it("listNavigate skips sections and clamps at the ends", () => {
    expect(listNavigate("ArrowDown", { items, active: 2, isSection })).toBe(4);
    expect(listNavigate("ArrowUp", { items, active: 1, isSection })).toBe(1);
    expect(listNavigate("ArrowUp", { items, active: 1, isSection, wrap: true })).toBe(4);
    expect(listNavigate("x", { items, active: 1, isSection })).toBeNull();
  });
});
