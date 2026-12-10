// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  blockMouseSelection,
  columnModeExtension,
  extendBlock,
  isColumnMode,
  rectangleRanges,
  toggleColumnMode,
} from "./columnMode";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

function make(doc: string, at: number) {
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: at },
      extensions: [columnModeExtension, EditorState.allowMultipleSelections.of(true)],
    }),
    parent: document.body,
  });
  return view;
}

const ranges = (v: EditorView) => v.state.selection.ranges.map((r) => [r.anchor, r.head]);

describe("Column Selection Mode", () => {
  it("toggles per editor", () => {
    const v = make("abc", 0);
    expect(isColumnMode(v.state)).toBe(false);
    toggleColumnMode(v);
    expect(isColumnMode(v.state)).toBe(true);
    expect(v.dom.classList.contains("cm-openidea-columnMode")).toBe(true);
    toggleColumnMode(v);
    expect(isColumnMode(v.state)).toBe(false);
  });

  it("⇧+arrows are left alone while the mode is off", () => {
    const v = make("abcd\nefgh", 1);
    expect(extendBlock(v, 1, 0)).toBe(false);
  });

  it("⇧↓ / ⇧→ build a block selection, clamped to short lines", () => {
    const v = make("abcd\nef\nijkl", 1);
    toggleColumnMode(v);
    extendBlock(v, 1, 0);
    extendBlock(v, 1, 0);
    extendBlock(v, 0, 1);
    extendBlock(v, 0, 1);
    // Lines start at 0, 5, 8; columns 1..3.
    expect(ranges(v)).toEqual([
      [1, 3],
      [6, 7],
      [9, 11],
    ]);
    extendBlock(v, -1, 0);
    expect(ranges(v)).toEqual([
      [1, 3],
      [6, 7],
    ]);
  });
});

describe("block selection in visible columns", () => {
  // `张三` takes four columns, so `//` starts at column 15 on both lines.
  const doc = 'name = "张三"  // 中文注释\nid = 42        // answer';
  const [first, second] = doc.split("\n") as [string, string];
  const from2 = first.length + 1;

  it("⇧↓ / ⇧→ keep the block on the same columns across CJK text", () => {
    const v = make(doc, first.indexOf("//"));
    toggleColumnMode(v);
    extendBlock(v, 1, 0);
    extendBlock(v, 0, 1);
    extendBlock(v, 0, 1);
    expect(ranges(v)).toEqual([
      [first.indexOf("//"), first.indexOf("//") + 2],
      [from2 + second.indexOf("//"), from2 + second.indexOf("//") + 2],
    ]);
  });

  it("⇧→ steps over a wide character as one unit", () => {
    const v = make("张三四\nabcdef", 0);
    toggleColumnMode(v);
    extendBlock(v, 0, 1);
    extendBlock(v, 1, 0);
    // One ideograph on line 1 is two letters on line 2.
    expect(ranges(v)).toEqual([
      [0, 1],
      [4, 6],
    ]);
  });

  it("mouse rectangles map visible columns back to UTF-16 offsets per line", () => {
    const v = make(`${doc}\n😀😀ab`, 0);
    const line3 = v.state.doc.line(3);
    const got = rectangleRanges(v.state, { line: 1, col: 15 }, { line: 3, col: 17 }).map((r) => [r.from, r.to]);
    expect(got).toEqual([
      [first.indexOf("//"), first.indexOf("//") + 2],
      [from2 + second.indexOf("//"), from2 + second.indexOf("//") + 2],
      // Line 3 is six columns wide, left of the block: a caret at its end.
      [line3.to, line3.to],
    ]);
    // Columns 2..6 of "😀😀ab": the second emoji (code units 2..4) and "ab".
    const inner = rectangleRanges(v.state, { line: 3, col: 2 }, { line: 3, col: 6 });
    expect(inner.map((r) => [r.from, r.to])).toEqual([[line3.from + 2, line3.from + 6]]);
  });
});

describe("Shift+Click in Column Selection Mode", () => {
  const lines = Array.from({ length: 10 }, (_, i) => String.fromCharCode(97 + i).repeat(20)).join("\n");

  const linePos = (line: number, offset: number) => (line - 1) * 21 + offset;

  function setupMouse(v: EditorView) {
    vi.spyOn(v, "posAtCoords").mockImplementation((coords) => coords.x);
    vi.spyOn(v, "posAndSideAtCoords").mockImplementation((coords) => ({ pos: coords.x, assoc: 1 }));
    vi.spyOn(v, "coordsAtPos").mockReturnValue(null);
  }

  function clickAt(v: EditorView, pos: number, init: MouseEventInit = {}) {
    const base = { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: pos, ...init };
    v.contentDOM.dispatchEvent(new MouseEvent("mousedown", base));
    document.dispatchEvent(new MouseEvent("mouseup", { ...base, buttons: 0 }));
  }

  function dragBetween(v: EditorView, fromPos: number, toPos: number, init: MouseEventInit = {}) {
    const base = { bubbles: true, button: 0, buttons: 1, detail: 1, ...init };
    v.contentDOM.dispatchEvent(new MouseEvent("mousedown", { ...base, clientX: fromPos }));
    document.dispatchEvent(new MouseEvent("mousemove", { ...base, clientX: toPos }));
    document.dispatchEvent(new MouseEvent("mouseup", { ...base, buttons: 0, clientX: toPos }));
  }

  it("extends carets from the anchor to the Shift+Clicked line and keeps extending with ⇧+arrows", () => {
    const v = make(lines, 0);
    setupMouse(v);
    toggleColumnMode(v);

    clickAt(v, linePos(3, 5));
    expect(ranges(v)).toEqual([[linePos(3, 5), linePos(3, 5)]]);

    clickAt(v, linePos(8, 5), { shiftKey: true });
    expect(ranges(v)).toEqual([3, 4, 5, 6, 7, 8].map((n) => [linePos(n, 5), linePos(n, 5)]));

    // Block state is preserved so ⇧+↓ and ⇧+→ keep extending from line 3, col 5.
    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([3, 4, 5, 6, 7, 8, 9].map((n) => [linePos(n, 5), linePos(n, 5)]));

    extendBlock(v, 0, 1);
    expect(ranges(v)).toEqual([3, 4, 5, 6, 7, 8, 9].map((n) => [linePos(n, 5), linePos(n, 6)]));
  });

  it("forms a rectangle on Shift+Click in another column and keeps the anchor across repeated Shift+Clicks", () => {
    const v = make(lines, linePos(3, 5));
    setupMouse(v);
    toggleColumnMode(v);

    clickAt(v, linePos(6, 9), { shiftKey: true });
    expect(ranges(v)).toEqual([3, 4, 5, 6].map((n) => [linePos(n, 5), linePos(n, 9)]));

    // Repeated Shift+Click above and left keeps the original anchor at line 3, col 5.
    clickAt(v, linePos(1, 2), { shiftKey: true });
    expect(ranges(v)).toEqual([1, 2, 3].map((n) => [linePos(n, 5), linePos(n, 2)]));
  });

  it("reuses the existing ⇧+arrow block anchor on Shift+Click", () => {
    const v = make(lines, linePos(3, 5));
    setupMouse(v);
    toggleColumnMode(v);

    extendBlock(v, 1, 0);
    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([3, 4, 5].map((n) => [linePos(n, 5), linePos(n, 5)]));

    clickAt(v, linePos(8, 7), { shiftKey: true });
    expect(ranges(v)).toEqual([3, 4, 5, 6, 7, 8].map((n) => [linePos(n, 5), linePos(n, 7)]));
  });

  it("extends in visible columns across wide characters and clamps to short lines", () => {
    const doc = 'name = "张三"  // 中文注释\nid = 42        // answer\nshort';
    const [first, second] = doc.split("\n") as [string, string];
    const v = make(doc, first.indexOf("//"));
    setupMouse(v);
    toggleColumnMode(v);

    const line3 = v.state.doc.line(3);
    clickAt(v, v.state.doc.line(2).from + second.indexOf("//"), { shiftKey: true });
    expect(ranges(v)).toEqual([
      [first.indexOf("//"), first.indexOf("//")],
      [v.state.doc.line(2).from + second.indexOf("//"), v.state.doc.line(2).from + second.indexOf("//")],
    ]);

    clickAt(v, line3.to, { shiftKey: true });
    // Anchor is col 15 (`//`), head is col 5 (`short` end) on line 3.
    expect(ranges(v)).toEqual([
      [first.indexOf("//"), 5],
      [v.state.doc.line(2).from + second.indexOf("//"), v.state.doc.line(2).from + 5],
      [line3.to, line3.to],
    ]);
  });

  it("keeps extending from the anchor during Shift+Drag", () => {
    const v = make(lines, linePos(3, 5));
    setupMouse(v);
    toggleColumnMode(v);

    dragBetween(v, linePos(5, 5), linePos(7, 8), { shiftKey: true });
    expect(ranges(v)).toEqual([3, 4, 5, 6, 7].map((n) => [linePos(n, 5), linePos(n, 8)]));
  });

  it("plain click still collapses the selection and resets the block anchor", () => {
    const v = make(lines, linePos(3, 5));
    setupMouse(v);
    toggleColumnMode(v);

    clickAt(v, linePos(6, 5), { shiftKey: true });
    expect(ranges(v)).toHaveLength(4);

    clickAt(v, linePos(2, 1));
    expect(ranges(v)).toEqual([[linePos(2, 1), linePos(2, 1)]]);

    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([
      [linePos(2, 1), linePos(2, 1)],
      [linePos(3, 1), linePos(3, 1)],
    ]);
  });

  it("plain drag still builds a fresh rectangle instead of extending from the old caret", () => {
    const v = make(lines, linePos(1, 0));
    setupMouse(v);
    toggleColumnMode(v);

    dragBetween(v, linePos(3, 5), linePos(6, 8));
    expect(ranges(v)).toEqual([3, 4, 5, 6].map((n) => [linePos(n, 5), linePos(n, 8)]));
  });

  it("Shift+Click outside Column Selection Mode keeps normal linear selection", () => {
    const v = make(lines, linePos(3, 5));
    setupMouse(v);

    clickAt(v, linePos(6, 5), { shiftKey: true });
    expect(ranges(v)).toEqual([[linePos(3, 5), linePos(6, 5)]]);
  });

  it("rebound rectangular drag using Shift outside Column Mode still drags from press to release", () => {
    view = new EditorView({
      state: EditorState.create({
        doc: lines,
        selection: { anchor: 0 },
        extensions: [
          EditorState.allowMultipleSelections.of(true),
          blockMouseSelection((e) => e.button === 0 && e.altKey && e.shiftKey),
        ],
      }),
      parent: document.body,
    });
    setupMouse(view);

    dragBetween(view, linePos(3, 5), linePos(5, 8), { altKey: true, shiftKey: true });
    expect(ranges(view)).toEqual([3, 4, 5].map((n) => [linePos(n, 5), linePos(n, 8)]));
  });
});
