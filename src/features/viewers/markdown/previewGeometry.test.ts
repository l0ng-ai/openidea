import { Text as SourceText } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { blocksOf } from "./previewGeometry";
import { previewLineAtOffset, previewOffsetForLine } from "./render";

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const root = document.createElement("div");
  const content = document.createElement("div");
  content.dataset.previewBlocks = "";
  root.append(content);
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 800, 500));
  return { root, content };
}
function block(content: HTMLElement, line: number, endLine: number, top: number, height: number) {
  const element = document.createElement("div");
  element.dataset.line = String(line);
  element.dataset.endLine = String(endLine);
  Object.defineProperties(element, {
    offsetTop: { configurable: true, get: () => top },
    offsetHeight: { configurable: true, get: () => height },
  });
  content.append(element);
  return element;
}
function table(root: HTMLElement, content: HTMLElement, line: number, top: number, heights: number[]) {
  const element = block(
    content,
    line,
    line + heights.length + 1,
    top,
    heights.reduce((a, b) => a + b, 0),
  );
  const table = document.createElement("table");
  table.dataset.markdownTable = "";
  const body = document.createElement("tbody");
  table.append(body);
  element.append(table);
  let rowTop = top;
  const measures = heights.map((height) => {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.textContent = "value";
    row.append(cell);
    body.append(row);
    const offset = rowTop;
    rowTop += height;
    return vi
      .spyOn(row, "getBoundingClientRect")
      .mockImplementation(() => new DOMRect(0, 100 + offset - root.scrollTop, 800, height));
  });
  return { element, table, measures };
}

describe("coarse preview geometry", () => {
  it("keeps one entry per table and measures rows only inside the selected table", () => {
    const { root, content } = fixture();
    const tables = Array.from({ length: 20 }, (_, i) => table(root, content, i * 70, i * 1000, Array(64).fill(10)));
    const blocks = blocksOf(root, SourceText.of([""]));
    expect(blocks).toHaveLength(20);
    expect(tables.flatMap((item) => item.measures).every((measure) => measure.mock.calls.length === 0)).toBe(true);

    const chosen = 12;
    const row = 20;
    expect(previewLineAtOffset(blocks, chosen * 1000 + row * 10 + 3)).toBe(chosen * 70 + row + 1);
    tables.forEach((item, index) => {
      const calls = item.measures.reduce((sum, measure) => sum + measure.mock.calls.length, 0);
      if (index === chosen) expect(calls).toBeLessThanOrEqual(8);
      else expect(calls).toBe(0);
    });
    expect(tables[chosen]!.measures.some((measure) => measure.mock.calls.length > 0)).toBe(true);

    tables.flatMap((item) => item.measures).forEach((measure) => measure.mockClear());
    expect(previewOffsetForLine(blocks, chosen * 70 + row + 1, 20_000)).toBe(chosen * 1000 + row * 10);
    tables.forEach((item, index) => {
      const calls = item.measures.reduce((sum, measure) => sum + measure.mock.calls.length, 0);
      if (index === chosen) expect(calls).toBeLessThanOrEqual(2);
      else expect(calls).toBe(0);
    });
  });

  it("maps the header delimiter and fractional body rows using their real heights", () => {
    const { root, content } = fixture();
    root.scrollTop = 180;
    table(root, content, 10, 300, [40, 20, 50]);
    const blocks = blocksOf(root, SourceText.of([""]));
    expect(previewOffsetForLine(blocks, 10, 900)).toBe(300);
    expect(previewOffsetForLine(blocks, 11, 900)).toBe(320);
    expect(previewOffsetForLine(blocks, 12, 900)).toBe(340);
    expect(previewOffsetForLine(blocks, 13.5, 900)).toBe(385);
    expect(previewLineAtOffset(blocks, 305)).toBe(10);
    expect(previewLineAtOffset(blocks, 345)).toBe(12);
    expect(previewLineAtOffset(blocks, 385)).toBe(13);
  });

  it("retains precise source-to-preview positions for nested list items", () => {
    const { root, content } = fixture();
    root.scrollTop = 25;
    const element = block(content, 10, 14, 100, 140);
    element.innerHTML =
      '<ul><li data-markdown-line-offset="0">first</li>' +
      '<li data-markdown-line-offset="1">second<ul><li data-markdown-line-offset="2">nested</li></ul></li>' +
      '<li data-markdown-line-offset="3">third</li></ul>';
    const positions = [100, 140, 160, 200];
    const measures = [...element.querySelectorAll("li")].map((item, index) =>
      vi
        .spyOn(item, "getBoundingClientRect")
        .mockImplementation(() => new DOMRect(0, 100 + positions[index]! - root.scrollTop, 800, 20)),
    );
    const blocks = blocksOf(root, SourceText.of([""]));
    expect(measures.every((measure) => measure.mock.calls.length === 0)).toBe(true);
    expect(previewOffsetForLine(blocks, 11, 900)).toBe(140);
    expect(previewOffsetForLine(blocks, 12, 900)).toBe(160);
    expect(previewOffsetForLine(blocks, 13, 900)).toBe(200);
  });

  it("retains text-range mapping inside a multiline plain paragraph", () => {
    const { root, content } = fixture();
    root.scrollTop = 20;
    const source = SourceText.of(["before", "first line", "second longer", "last line", ""]);
    const element = block(content, 1, 4, 200, 200);
    const paragraph = document.createElement("p");
    paragraph.textContent = "first line\nsecond longer\nlast line";
    element.append(paragraph);
    const measured: { container: Node; offset: number }[] = [];
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
      measured.push({ container: this.startContainer, offset: this.startOffset });
      return new DOMRect(0, 300 + this.startOffset, 8, 20);
    });
    const blocks = blocksOf(root, source);
    expect(measured).toEqual([]);
    const expectedOffset = source.line(3).from - source.line(2).from + Math.floor((source.line(3).length + 1) / 2);
    expect(previewOffsetForLine(blocks, 2.5, 900)).toBe(220 + expectedOffset);
    expect(measured).toEqual([{ container: paragraph.firstChild, offset: expectedOffset }]);
  });
});
