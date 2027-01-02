import { useRef } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MIN_TABLE_COLUMN_WIDTH,
  applyTableColumnWidths,
  clearTableColumnWidths,
  computeResizedColumnWidths,
  deleteTableColumnWidths,
  getTableColumnWidths,
  resetTableColumnWidthsMemory,
  setTableColumnWidths,
  subscribeTableColumnWidths,
  syncTableColumnWidths,
  tableColumnKey,
  useTableColumnResize,
} from "./tableColumnWidths";

beforeEach(() => {
  localStorage.clear();
  resetTableColumnWidthsMemory();
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("computeResizedColumnWidths", () => {
  it("resizes adjacent columns proportionally in fill mode when the table fills the container", () => {
    const spec = computeResizedColumnWidths([140, 220, 440], 1, 110, 800, null);
    expect(spec.mode).toBe("fill");
    expect(spec.values).toEqual([17.5, 41.25, 41.25]);
    expect(spec.values.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 2);
  });

  it("clamps interior divider drags so neither neighbor shrinks below MIN_TABLE_COLUMN_WIDTH", () => {
    const spec = computeResizedColumnWidths([140, 220, 140], 1, 500, 500, "fill");
    expect(spec.mode).toBe("fill");
    // Right neighbor clamps at MIN_TABLE_COLUMN_WIDTH (48px => 9.6%)
    expect(spec.values[2]).toBeCloseTo((MIN_TABLE_COLUMN_WIDTH / 500) * 100, 1);
    expect(spec.values[0]).toBeCloseTo(28, 1);

    const specLeft = computeResizedColumnWidths([140, 220, 140], 1, -500, 500, "fill");
    expect(specLeft.values[1]).toBeCloseTo((MIN_TABLE_COLUMN_WIDTH / 500) * 100, 1);
  });

  it("keeps narrow tables in px mode when dragging an interior divider", () => {
    const spec = computeResizedColumnWidths([100, 200], 0, 40, 800, null);
    expect(spec).toEqual({ mode: "px", values: [140, 160] });
  });

  it("does not shave a fraction of a pixel off the columns that were not dragged", () => {
    const spec = computeResizedColumnWidths([69.3, 92.4, 124.2], 2, 100, 800, null);
    expect(spec).toEqual({ mode: "px", values: [70, 93, 225] });
  });

  it("switches to px mode when dragging the outer right border to grow or shrink the table", () => {
    const spec = computeResizedColumnWidths([140, 220, 440], 2, -100, 800, "fill");
    expect(spec).toEqual({ mode: "px", values: [140, 220, 340] });
  });
});

describe("table column width persistence and DOM application", () => {
  it("disambiguates duplicate table headers by occurrence index and skips front-matter / merged-header tables", () => {
    const host = document.createElement("div");
    host.innerHTML = [
      '<table data-front-matter=""><tbody><tr><th>title</th><td>Doc</td></tr></tbody></table>',
      "<table><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody><tr><td>A</td><td>1</td></tr></tbody></table>",
      '<table><thead><tr><th colspan="2">Merged</th></tr></thead><tbody><tr><td>A</td><td>1</td></tr></tbody></table>',
      "<table><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody><tr><td>B</td><td>2</td></tr></tbody></table>",
    ].join("");
    const tables = [...host.querySelectorAll("table")];
    expect(tableColumnKey(tables[1]!, host)).toBe("Metric\u001fValue#0");
    expect(tableColumnKey(tables[2]!, host)).toBeNull();
    expect(tableColumnKey(tables[3]!, host)).toBe("Metric\u001fValue#1");
  });

  it("applies and clears colgroups cleanly for both Preview Only tables and TipTap-owned colgroups", () => {
    const previewTable = document.createElement("table");
    previewTable.innerHTML =
      "<thead><tr><th>Dimension</th><th>Option A</th><th>Option B</th></tr></thead><tbody><tr><td>Speed</td><td>Fast</td><td>Fast</td></tr></tbody>";

    applyTableColumnWidths(previewTable, { mode: "fill", values: [16, 42, 42] });
    expect(previewTable.dataset.colResized).toBe("fill");
    expect(previewTable.style.getPropertyValue("--md-table-min-width")).toBe(`${3 * MIN_TABLE_COLUMN_WIDTH}px`);
    const previewCols = [...previewTable.querySelectorAll("colgroup[data-md-colgroup] > col[data-md-col]")];
    expect(previewCols.map((c) => (c as HTMLElement).style.getPropertyValue("--md-col-width"))).toEqual([
      "16%",
      "42%",
      "42%",
    ]);

    clearTableColumnWidths(previewTable);
    expect(previewTable.dataset.colResized).toBeUndefined();
    expect(previewTable.querySelector("colgroup")).toBeNull();

    // TipTap owns its own <colgroup> (without data-md-colgroup); clearing must leave TipTap's <col> nodes intact.
    const tiptapTable = document.createElement("table");
    tiptapTable.innerHTML =
      "<colgroup><col><col></colgroup><tbody><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></tbody>";

    applyTableColumnWidths(tiptapTable, { mode: "px", values: [120, 240] });
    expect(tiptapTable.dataset.colResized).toBe("px");
    expect(tiptapTable.style.getPropertyValue("--md-table-width")).toBe("360px");
    expect(tiptapTable.querySelectorAll("colgroup")).toHaveLength(1);
    expect(
      [...tiptapTable.querySelectorAll<HTMLElement>("col")].map((c) => c.style.getPropertyValue("--md-col-width")),
    ).toEqual(["120px", "240px"]);

    clearTableColumnWidths(tiptapTable);
    expect(tiptapTable.dataset.colResized).toBeUndefined();
    expect(tiptapTable.querySelectorAll("colgroup > col")).toHaveLength(2);
    expect(
      [...tiptapTable.querySelectorAll<HTMLElement>("col")].map((c) => c.style.getPropertyValue("--md-col-width")),
    ).toEqual(["", ""]);
  });

  it("persists widths per file, notifies subscribers, and clears stale widths when column count changes", () => {
    const file = "/project/DESIGN.md";
    const listener = vi.fn();
    const unsubscribe = subscribeTableColumnWidths(file, listener);

    const host = document.createElement("div");
    host.innerHTML =
      "<table><thead><tr><th>Dimension</th><th>Option A</th><th>Option B</th></tr></thead><tbody><tr><td>1</td><td>2</td><td>3</td></tr></tbody></table>";
    const table = host.querySelector("table")!;
    const key = tableColumnKey(table, host)!;

    setTableColumnWidths(file, key, { mode: "fill", values: [16, 42, 42] });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getTableColumnWidths(file, key)).toEqual({ mode: "fill", values: [16, 42, 42] });

    syncTableColumnWidths(host, file);
    expect(table.dataset.colResized).toBe("fill");

    // Adding a column invalidates the header key, so sync clears the old widths cleanly.
    const extraTh = document.createElement("th");
    extraTh.textContent = "Option C";
    table.rows[0]!.append(extraTh);
    syncTableColumnWidths(host, file);
    expect(table.dataset.colResized).toBeUndefined();

    deleteTableColumnWidths(file, key);
    expect(getTableColumnWidths(file, key)).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  const tableHtml = (...headers: string[]) =>
    `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead></table>`;
  const modes = (host: HTMLElement) => [...host.querySelectorAll("table")].map((t) => t.dataset.colResized);

  it("keeps widths while a header is edited, in place or re-rendered", () => {
    const file = "/project/HEADERS.md";
    const host = document.createElement("div");
    host.innerHTML = tableHtml("Name", "Value");
    setTableColumnWidths(file, tableColumnKey(host.querySelector("table")!, host)!, { mode: "px", values: [120, 240] });
    syncTableColumnWidths(host, file);

    host.querySelector("th")!.textContent = "Name2";
    syncTableColumnWidths(host, file);
    expect(modes(host)).toEqual(["px"]);

    host.innerHTML = tableHtml("Name23", "Value");
    syncTableColumnWidths(host, file);
    expect(modes(host)).toEqual(["px"]);
    expect(getTableColumnWidths(file, "Name23\u001fValue#0")?.values).toEqual([120, 240]);
    expect(getTableColumnWidths(file, "Name\u001fValue#0")).toBeNull();
  });

  it("keeps each table's widths when one of several same-header tables is renamed, with two views open", () => {
    const file = "/project/SAME.md";
    const views = [document.createElement("div"), document.createElement("div")];
    for (const view of views) view.innerHTML = tableHtml("A", "B") + tableHtml("A", "B");
    setTableColumnWidths(file, "A\u001fB#1", { mode: "px", values: [120, 240] });
    for (const view of views) syncTableColumnWidths(view, file);
    expect(modes(views[0]!)).toEqual([undefined, "px"]);

    for (const view of views) {
      view.innerHTML = tableHtml("Renamed", "B") + tableHtml("A", "B");
      syncTableColumnWidths(view, file);
    }
    for (const view of views) {
      syncTableColumnWidths(view, file);
      expect(modes(view)).toEqual([undefined, "px"]);
    }
  });

  it("does not hand widths to a different table when tables are added or replaced", () => {
    const file = "/project/REPLACED.md";
    const host = document.createElement("div");
    host.innerHTML = tableHtml("A", "B");
    setTableColumnWidths(file, "A\u001fB#0", { mode: "px", values: [120, 240] });
    syncTableColumnWidths(host, file);
    host.innerHTML = tableHtml("New", "Table") + tableHtml("A", "B");
    syncTableColumnWidths(host, file);
    expect(modes(host)).toEqual([undefined, "px"]);
  });

  it("wraps resized tables inside a list or blockquote in an owned scroll block and unwraps on reset", () => {
    const host = document.createElement("div");
    host.innerHTML =
      '<div data-line="0"><ul><li><table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>A</td><td>1</td></tr></tbody></table></li></ul></div>';
    const li = host.querySelector("li")!;
    const table = host.querySelector("table")!;

    applyTableColumnWidths(table, { mode: "px", values: [400, 600] });
    expect(table.parentElement?.getAttribute("data-table-scroll")).toBe("owned");
    expect(table.parentElement?.parentElement).toBe(li);
    expect(table.dataset.colResized).toBe("px");

    clearTableColumnWidths(table);
    expect(table.parentElement).toBe(li);
    expect(li.querySelector("[data-table-scroll]")).toBeNull();
  });

  it("makes the resize handle keyboard-focusable and supports Up/Down stepping, Left/Right resizing, and Delete reset", () => {
    const file = "/project/KEYBOARD.md";

    function Harness() {
      const paneRef = useRef<HTMLDivElement>(null);
      const scrollRef = useRef<HTMLDivElement>(null);
      const { handleRef, handleProps } = useTableColumnResize(paneRef, scrollRef, file, 1);
      return (
        <div ref={paneRef}>
          <div ref={scrollRef}>
            <div data-line="0">
              <table>
                <thead>
                  <tr>
                    <th>Dimension</th>
                    <th>Option A</th>
                    <th>Option B</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Latency</td>
                    <td>10ms</td>
                    <td>200ms</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div ref={handleRef} {...handleProps} />
        </div>
      );
    }

    const { container } = render(<Harness />);
    const handle = container.querySelector<HTMLDivElement>("[data-table-col-handle]")!;
    const table = container.querySelector<HTMLTableElement>("table")!;
    const cells = [...table.rows[0]!.cells];
    const rects = [
      { left: 0, right: 160, width: 160, top: 0, bottom: 40, height: 40 },
      { left: 160, right: 420, width: 260, top: 0, bottom: 40, height: 40 },
      { left: 420, right: 800, width: 380, top: 0, bottom: 40, height: 40 },
    ];
    cells.forEach((cell, i) => {
      vi.spyOn(cell, "getBoundingClientRect").mockReturnValue(rects[i]! as DOMRect);
    });
    vi.spyOn(table, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 800,
      width: 800,
      top: 0,
      bottom: 80,
      height: 80,
    } as DOMRect);
    Object.defineProperty(table.parentElement!, "clientWidth", { value: 800, configurable: true });

    // Handle is reachable via keyboard Tab when a resizable table is present.
    expect(handle.tabIndex).toBe(0);
    handle.focus();
    expect(handle.dataset.active).toBe("true");
    expect(handle.getAttribute("aria-label")).toBe("Dimension column border");

    // Tab is left to the browser, so the tables take one Tab stop; Down/Up move between borders.
    expect(fireEvent.keyDown(handle, { key: "Tab" })).toBe(true);
    expect(handle.getAttribute("aria-label")).toBe("Dimension column border");
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(handle.getAttribute("aria-label")).toBe("Option A column border");
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(handle.getAttribute("aria-label")).toBe("Dimension column border");

    // ArrowRight resizes the column and persists custom widths.
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(table.dataset.colResized).toBe("fill");
    const saved = getTableColumnWidths(file, "Dimension\u001fOption A\u001fOption B#0");
    expect(saved?.mode).toBe("fill");
    expect(saved!.values[0]!).toBeCloseTo((176 / 800) * 100, 1);

    // Delete resets custom widths while keeping keyboard focus on the separator.
    fireEvent.keyDown(handle, { key: "Delete" });
    expect(table.dataset.colResized).toBeUndefined();
    expect(getTableColumnWidths(file, "Dimension\u001fOption A\u001fOption B#0")).toBeNull();
    expect(document.activeElement).toBe(handle);

    // Escape dismisses focus and hides the handle.
    fireEvent.keyDown(handle, { key: "Escape" });
    expect(handle.dataset.active).toBe("false");
  });
});
