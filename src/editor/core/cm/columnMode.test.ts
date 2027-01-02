// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  blockMouseSelection,
  blockSelection,
  columnModeExtension,
  columnModeField,
  extendBlock,
  isColumnMode,
  rectangleRanges,
  toggleColumnMode,
} from "./columnMode";
import { multiCaretMouse } from "./multiCaret";
import { cloneCaretAbove, cloneCaretBelow, visibleGoalColumns } from "./verticalMotion";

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

  it("keeps extending with ⇧+arrows after a plain drag in Column Selection Mode", () => {
    const v = make(lines, linePos(1, 0));
    setupMouse(v);
    toggleColumnMode(v);

    dragBetween(v, linePos(3, 5), linePos(6, 8));
    expect(ranges(v)).toEqual([3, 4, 5, 6].map((n) => [linePos(n, 5), linePos(n, 8)]));
    expect(v.state.selection.mainIndex).toBe(3);

    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([3, 4, 5, 6, 7].map((n) => [linePos(n, 5), linePos(n, 8)]));

    extendBlock(v, 0, 1);
    expect(ranges(v)).toEqual([3, 4, 5, 6, 7].map((n) => [linePos(n, 5), linePos(n, 9)]));

    extendBlock(v, -1, 0);
    expect(ranges(v)).toEqual([3, 4, 5, 6].map((n) => [linePos(n, 5), linePos(n, 9)]));
  });

  it("preserves anchor and direction across upward / right-to-left drags for ⇧+arrows and Shift+Click", () => {
    const v = make(lines, linePos(1, 0));
    setupMouse(v);
    toggleColumnMode(v);

    dragBetween(v, linePos(6, 8), linePos(3, 5));
    expect(ranges(v)).toEqual([3, 4, 5, 6].map((n) => [linePos(n, 8), linePos(n, 5)]));
    expect(v.state.selection.mainIndex).toBe(0);

    extendBlock(v, -1, 0);
    expect(ranges(v)).toEqual([2, 3, 4, 5, 6].map((n) => [linePos(n, 8), linePos(n, 5)]));

    extendBlock(v, 0, -1);
    expect(ranges(v)).toEqual([2, 3, 4, 5, 6].map((n) => [linePos(n, 8), linePos(n, 4)]));

    // Shift+Click keeps the original drag anchor at line 6, col 8.
    clickAt(v, linePos(8, 10), { shiftKey: true });
    expect(ranges(v)).toEqual([6, 7, 8].map((n) => [linePos(n, 8), linePos(n, 10)]));
  });

  it("preserves a virtual anchor column past a short line after a plain drag", () => {
    const doc = "ab\ncd\n0123456789abcdef\n0123456789abcdef";
    const v = make(doc, 0);
    vi.spyOn(v, "defaultCharacterWidth", "get").mockReturnValue(10);
    vi.spyOn(v, "posAtCoords").mockImplementation(({ x, y }) => {
      const line = v.state.doc.line(y);
      return Math.min(line.to, line.from + Math.round(x / 10));
    });
    vi.spyOn(v, "posAndSideAtCoords").mockImplementation(({ x, y }) => {
      const line = v.state.doc.line(y);
      return { pos: Math.min(line.to, line.from + Math.round(x / 10)), assoc: 1 };
    });
    vi.spyOn(v, "coordsAtPos").mockImplementation((pos) => {
      const line = v.state.doc.lineAt(pos);
      const left = (pos - line.from) * 10;
      return { left, right: left, top: line.number, bottom: line.number + 1 };
    });
    toggleColumnMode(v);

    // Multi-step drag across two short lines past their ends: horizontal movement on line 2 keeps the clamped
    // selection identical, yet stored block state still tracks the updated head column (10 → 12).
    const rAF = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    try {
      v.focus();
      v.contentDOM.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: 100, clientY: 1 }),
      );
      document.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: 100, clientY: 2 }),
      );
      document.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: 120, clientY: 2 }),
      );
      document.dispatchEvent(
        new MouseEvent("mouseup", { bubbles: true, button: 0, buttons: 0, detail: 1, clientX: 120, clientY: 2 }),
      );
    } finally {
      rAF.mockRestore();
    }

    const l1 = v.state.doc.line(1);
    const l2 = v.state.doc.line(2);
    const l3 = v.state.doc.line(3);
    expect(ranges(v)).toEqual([
      [l1.to, l1.to],
      [l2.to, l2.to],
    ]);

    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([
      [l1.to, l1.to],
      [l2.to, l2.to],
      [l3.from + 10, l3.from + 12],
    ]);

    // Shrinking back to a single short line leaves a virtual block; a plain click at line 1's end still clears it
    // even though the clamped selection [[2, 2]] does not change.
    extendBlock(v, -1, 0);
    extendBlock(v, -1, 0);
    expect(ranges(v)).toEqual([[l1.to, l1.to]]);
    v.contentDOM.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: 20, clientY: 1 }),
    );
    document.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, button: 0, buttons: 0, detail: 1, clientX: 20, clientY: 1 }),
    );
    expect(v.state.field(columnModeField).block).toBeNull();
    extendBlock(v, 1, 0);
    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([
      [l1.to, l1.to],
      [l2.to, l2.to],
      [l3.from + 2, l3.from + 2],
    ]);

    // A plain click past a short line's end does not store virtual col 10.
    v.contentDOM.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: 100, clientY: 1 }),
    );
    document.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, button: 0, buttons: 0, detail: 1, clientX: 100, clientY: 1 }),
    );
    extendBlock(v, 1, 0);
    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([
      [l1.to, l1.to],
      [l2.to, l2.to],
      [l3.from + 2, l3.from + 2],
    ]);
  });

  it("continues extending a rectangle created by Alt+drag before or during Column Mode", () => {
    view = new EditorView({
      state: EditorState.create({
        doc: lines,
        selection: { anchor: 0 },
        extensions: [columnModeExtension, multiCaretMouse, EditorState.allowMultipleSelections.of(true)],
      }),
      parent: document.body,
    });
    setupMouse(view);

    dragBetween(view, linePos(3, 5), linePos(6, 8), { altKey: true });
    expect(ranges(view)).toEqual([3, 4, 5, 6].map((n) => [linePos(n, 5), linePos(n, 8)]));

    toggleColumnMode(view);
    extendBlock(view, 1, 0);
    expect(ranges(view)).toEqual([3, 4, 5, 6, 7].map((n) => [linePos(n, 5), linePos(n, 8)]));

    clickAt(view, linePos(8, 10), { shiftKey: true });
    expect(ranges(view)).toEqual([3, 4, 5, 6, 7, 8].map((n) => [linePos(n, 5), linePos(n, 10)]));

    // Alt+drag while Column Mode is already on also records its anchor and head.
    dragBetween(view, linePos(6, 8), linePos(3, 5), { altKey: true });
    expect(ranges(view)).toEqual([3, 4, 5, 6].map((n) => [linePos(n, 8), linePos(n, 5)]));
    extendBlock(view, -1, 0);
    expect(ranges(view)).toEqual([2, 3, 4, 5, 6].map((n) => [linePos(n, 8), linePos(n, 5)]));
  });

  it("extends cloned carets with ⇧+arrows and Shift+Click in Column Mode, including across short lines", () => {
    const doc = "abcdefgh\nab\nabcdefgh\nabcdefgh";
    view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: 5 },
        extensions: [columnModeExtension, visibleGoalColumns, EditorState.allowMultipleSelections.of(true)],
      }),
      parent: document.body,
    });
    const v = view;
    setupMouse(v);
    toggleColumnMode(v);

    cloneCaretBelow(v);
    cloneCaretBelow(v);
    const l1 = v.state.doc.line(1);
    const l2 = v.state.doc.line(2);
    const l3 = v.state.doc.line(3);
    const l4 = v.state.doc.line(4);
    expect(ranges(v)).toEqual([
      [l1.from + 5, l1.from + 5],
      [l2.to, l2.to],
      [l3.from + 5, l3.from + 5],
    ]);

    extendBlock(v, 0, 1);
    expect(ranges(v)).toEqual([
      [l1.from + 5, l1.from + 6],
      [l2.to, l2.to],
      [l3.from + 5, l3.from + 6],
    ]);

    // Cloned carets going upward keep the original starting line as anchor.
    v.dispatch({ selection: EditorSelection.single(l4.from + 5) });
    cloneCaretAbove(v);
    cloneCaretAbove(v);
    extendBlock(v, 0, 1);
    expect(ranges(v)).toEqual([
      [l2.to, l2.to],
      [l3.from + 5, l3.from + 6],
      [l4.from + 5, l4.from + 6],
    ]);
    clickAt(v, l1.from + 7, { shiftKey: true });
    expect(ranges(v)).toEqual([
      [l1.from + 5, l1.from + 7],
      [l2.to, l2.to],
      [l3.from + 5, l3.from + 7],
      [l4.from + 5, l4.from + 7],
    ]);

    // When the active caret sits on a short last line, inferring the block keeps the non-clamped column.
    v.dispatch({ selection: EditorSelection.single(l1.from + 5) });
    cloneCaretBelow(v);
    expect(ranges(v)).toEqual([
      [l1.from + 5, l1.from + 5],
      [l2.to, l2.to],
    ]);
    extendBlock(v, 0, 1);
    expect(ranges(v)).toEqual([
      [l1.from + 5, l1.from + 6],
      [l2.to, l2.to],
    ]);

    // When main sits clamped on an empty line below a wide character, pick keeps the anchor line's column (2, not 1).
    v.destroy();
    view = new EditorView({
      state: EditorState.create({
        doc: "张三\n\nabcdef",
        selection: { anchor: 1 },
        extensions: [columnModeExtension, visibleGoalColumns, EditorState.allowMultipleSelections.of(true)],
      }),
      parent: document.body,
    });
    toggleColumnMode(view);
    cloneCaretBelow(view);
    expect(ranges(view)).toEqual([
      [1, 1],
      [3, 3],
    ]);
    extendBlock(view, 1, 0);
    const l3Wide = view.state.doc.line(3);
    expect(ranges(view)).toEqual([
      [1, 1],
      [3, 3],
      [l3Wide.from + 2, l3Wide.from + 2],
    ]);
  });

  it("infers a block across mixed CJK and ASCII lines after Alt+drag before Column Mode", () => {
    const doc = "张三四\nabcdef\n";
    view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: 0 },
        extensions: [columnModeExtension, multiCaretMouse, EditorState.allowMultipleSelections.of(true)],
      }),
      parent: document.body,
    });
    const v = view;
    setupMouse(v);
    const l2 = v.state.doc.line(2);
    // Drag upward from line 2 col 1 to line 1 col 0: line 1 snaps col 1 after "张" (col 2), line 2 stays col 1.
    dragBetween(v, l2.from + 1, 0, { altKey: true });
    expect(ranges(v)).toEqual([
      [1, 0],
      [l2.from + 1, l2.from],
    ]);
    toggleColumnMode(v);
    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([[l2.from + 1, l2.from]]);
  });

  it("infers a block when tabs snap an intermediate column in opposite directions across lines", () => {
    const doc = "abcdef\na\tx\n\tx\nabcdef";
    view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: 2 },
        extensions: [
          columnModeExtension,
          visibleGoalColumns,
          EditorState.tabSize.of(4),
          EditorState.allowMultipleSelections.of(true),
        ],
      }),
      parent: document.body,
    });
    const v = view;
    toggleColumnMode(v);

    // Column 2: "abcdef" stays at col 2, "a\tx" snaps before tab (col 1), "\tx" snaps after tab (col 4).
    cloneCaretBelow(v);
    cloneCaretBelow(v);
    const l1 = v.state.doc.line(1);
    const l2 = v.state.doc.line(2);
    const l3 = v.state.doc.line(3);
    const l4 = v.state.doc.line(4);
    expect(ranges(v)).toEqual([
      [l1.from + 2, l1.from + 2],
      [l2.from + 1, l2.from + 1],
      [l3.from + 1, l3.from + 1],
    ]);
    extendBlock(v, 0, 1);
    // Head column steps from col 2 inside "\tx"'s tab [0, 4) to col 4 (tab end), then a second step reaches col 5.
    expect(ranges(v)).toEqual([
      [l1.from + 2, l1.from + 4],
      [l2.from + 1, l2.from + 2],
      [l3.from + 1, l3.from + 1],
    ]);
    extendBlock(v, 0, 1);
    expect(ranges(v)).toEqual([
      [l1.from + 2, l1.from + 5],
      [l2.from + 1, l2.from + 3],
      [l3.from + 1, l3.from + 2],
    ]);

    // Non-empty rectangle from col 2..5 created before toggling Column Mode on extends down to line 4.
    toggleColumnMode(v);
    v.dispatch({ selection: blockSelection(v.state, { anchorLine: 1, anchorCol: 2, headLine: 3, headCol: 5 }) });
    toggleColumnMode(v);
    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([
      [l1.from + 2, l1.from + 5],
      [l2.from + 1, l2.from + 3],
      [l3.from + 1, l3.from + 2],
      [l4.from + 2, l4.from + 5],
    ]);

    // No line even sits open at col 2 on "\tx\na\tx\nab", yet col 2 is the unique intersection.
    v.destroy();
    view = new EditorView({
      state: EditorState.create({
        doc: "\tx\na\tx\nab",
        selection: { anchor: 9 },
        extensions: [
          columnModeExtension,
          visibleGoalColumns,
          EditorState.tabSize.of(4),
          EditorState.allowMultipleSelections.of(true),
        ],
      }),
      parent: document.body,
    });
    toggleColumnMode(view);
    cloneCaretAbove(view);
    cloneCaretAbove(view);
    expect(ranges(view)).toEqual([
      [1, 1],
      [4, 4],
      [9, 9],
    ]);
    extendBlock(view, 0, 1);
    expect(ranges(view)).toEqual([
      [1, 1],
      [4, 5],
      [9, 9],
    ]);
    extendBlock(view, 0, 1);
    expect(ranges(view)).toEqual([
      [1, 2],
      [4, 6],
      [9, 9],
    ]);
  });

  it("does not leak a pending block onto a subsequent unrelated pointer selection", () => {
    const doc = "ab\n0123456789\n0123456789";
    view = new EditorView({
      state: EditorState.create({
        doc,
        selection: EditorSelection.create([EditorSelection.cursor(2, 1), EditorSelection.range(6, 9)], 1),
        extensions: [columnModeExtension, multiCaretMouse, EditorState.allowMultipleSelections.of(true)],
      }),
      parent: document.body,
    });
    const v = view;
    setupMouse(v);
    v.focus();
    toggleColumnMode(v);

    // Clear DOM selection ranges so CodeMirror treats the press inside non-empty `main` as `dragging = null`
    // (comparing selections with `includeAssoc = false`) and skips dispatching on the Shift+Click.
    document.getSelection()?.removeAllRanges();
    const stateBefore = v.state;
    clickAt(v, 9, { shiftKey: true });
    expect(v.state).toBe(stateBefore);

    // Synchronous Alt+Shift+Click adds a caret and must not inherit a stale pendingBlock.
    clickAt(v, 14, { altKey: true, shiftKey: true });
    expect(v.state.field(columnModeField).block).toBeNull();
    expect(ranges(v)).toEqual([
      [2, 2],
      [6, 9],
      [14, 14],
    ]);
  });

  it("does not invent a block from non-rectangular multi-cursor selections", () => {
    const v = make(lines, 0);
    toggleColumnMode(v);

    // Consecutive lines with mismatched columns: not a block.
    v.dispatch({
      selection: EditorSelection.create(
        [EditorSelection.range(linePos(2, 1), linePos(2, 4)), EditorSelection.range(linePos(3, 6), linePos(3, 9))],
        1,
      ),
    });
    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([
      [linePos(3, 6), linePos(3, 9)],
      [linePos(4, 6), linePos(4, 9)],
    ]);

    // Non-consecutive lines: not a block.
    v.dispatch({
      selection: EditorSelection.create(
        [EditorSelection.range(linePos(1, 2), linePos(1, 5)), EditorSelection.range(linePos(4, 2), linePos(4, 5))],
        1,
      ),
    });
    extendBlock(v, 1, 0);
    expect(ranges(v)).toEqual([
      [linePos(4, 2), linePos(4, 5)],
      [linePos(5, 2), linePos(5, 5)],
    ]);
  });
});
