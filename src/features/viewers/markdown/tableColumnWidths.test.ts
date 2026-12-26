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
} from "./tableColumnWidths";

beforeEach(() => {
  localStorage.clear();
  resetTableColumnWidthsMemory();
});

afterEach(() => {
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
});
