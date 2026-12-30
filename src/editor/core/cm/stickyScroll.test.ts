import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, unfoldEffect } from "@codemirror/language";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { languages } from "@codemirror/language-data";
import type { FoldRange } from "@/platform/ipc";
import { completedSyntaxState } from "@/test/syntax";
import { foldingExtension, setBackendFolds } from "./folding";
import { BracketScanner, DEFAULT_RAINBOW_OPTIONS } from "./rainbowBrackets";
import { previewHighlights, renderLineContent } from "./renderLineContent";
import { relativeLineNumbers } from "./relativeLineNumbers";
import {
  enclosingHeaders,
  rowsAround,
  selectedSpans,
  stickyMaxLines,
  stickyScroll,
  stickyScrollMargin,
  stickyTopMargin,
} from "./stickyScroll";

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) {
    const parent = view.dom.parentElement;
    view.destroy();
    parent?.remove();
  }
  vi.restoreAllMocks();
});

const flush = (view: EditorView) => (view as unknown as { measure(): void }).measure();

interface ScrolledStickyOptions {
  extensions?: Extension[];
  selection?: EditorSelection;
  scrollLine?: number;
  prepare?: (view: EditorView) => void;
}

/** A scrolled view whose sticky rows come from backend folds; jsdom lays nothing out, so heights are given. */
function scrolledStickyView(doc: string, ranges: FoldRange[], options: ScrolledStickyOptions = {}) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: options.selection,
      extensions: [foldingExtension(false), stickyScroll, ...(options.extensions ?? [])],
    }),
  });
  views.push(view);
  let scrollTop = ((options.scrollLine ?? 1) - 1) * view.defaultLineHeight;
  Object.defineProperty(view.scrollDOM, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (top: number) => (scrollTop = top),
  });
  const lineBlockAtHeight = vi.spyOn(view, "lineBlockAtHeight").mockImplementation((height) => {
    const line = Math.max(1, Math.min(view.state.doc.lines, Math.floor(height / view.defaultLineHeight) + 1));
    return view.lineBlockAt(view.state.doc.line(line).from);
  });
  // jsdom's viewport is tiny; give the document its full height (the read clamps to contentHeight - 1).
  Object.defineProperty(view, "contentHeight", {
    configurable: true,
    get: () => view.state.doc.lines * view.defaultLineHeight,
  });
  options.prepare?.(view);
  view.dispatch({ effects: setBackendFolds.of(ranges) });
  flush(view);
  return { view, lineBlockAtHeight };
}

describe("selectedSpans", () => {
  // the sticky line `def run():` at 100..110
  it("is empty when no range covers the line", () => {
    expect(selectedSpans([{ from: 0, to: 50 }], 100, 110)).toEqual([]);
    expect(selectedSpans([{ from: 105, to: 105 }], 100, 110)).toEqual([]);
    // a selection that ends at the line's start selects nothing on it
    expect(selectedSpans([{ from: 40, to: 100 }], 100, 110)).toEqual([]);
  });

  it("covers the whole line and runs past it for a selection through the line", () => {
    expect(selectedSpans([{ from: 0, to: 500 }], 100, 110)).toEqual([{ start: 0, end: 10, pastEnd: true }]);
  });

  it("covers part of the line", () => {
    expect(selectedSpans([{ from: 104, to: 107 }], 100, 110)).toEqual([{ start: 4, end: 7, pastEnd: false }]);
    expect(selectedSpans([{ from: 104, to: 300 }], 100, 110)).toEqual([{ start: 4, end: 10, pastEnd: true }]);
    expect(selectedSpans([{ from: 20, to: 103 }], 100, 110)).toEqual([{ start: 0, end: 3, pastEnd: false }]);
  });
});

describe("disjoint sticky selections", () => {
  it("keeps gaps between selected occurrences", () => {
    expect(
      selectedSpans(
        [
          { from: 101, to: 103 },
          { from: 107, to: 109 },
        ],
        100,
        110,
      ),
    ).toEqual([
      { start: 1, end: 3, pastEnd: false },
      { start: 7, end: 9, pastEnd: false },
    ]);
  });
});

describe("sticky line content", () => {
  /** `text` of each top-level node, with the rainbow class number of a bracket (`!` unmatched). */
  const render = (state: EditorState, lineNo: number, brackets = true) => {
    const line = state.doc.line(lineNo);
    const el = document.createElement("span");
    renderLineContent(state, lineNo, el, brackets ? new BracketScanner().marks(state, line.from, line.to) : []);
    return el;
  };
  const brackets = (el: HTMLElement) =>
    [...el.querySelectorAll("[class*=cm-rainbow-bracket]")].map(
      (e) => `${e.textContent}${e.className.replace("cm-rainbow-bracket-", "").replace("unmatched", "!")}`,
    );

  it("keeps the editor's rainbow bracket colours of the header", () => {
    const state = EditorState.create({ doc: "mod a {\n    fn b(c: [u8]) {\n        d\n    }\n}" });
    const el = render(state, 2);
    expect(el.textContent).toBe("    fn b(c: [u8]) {");
    expect(brackets(el)).toEqual(["(2", "[3", "]3", ")2", "{2"]);
    expect(brackets(render(state, 2, false))).toEqual([]);
  });

  it("follows the rainbow bracket palette length", () => {
    const state = EditorState.create({ doc: "a(b(c(d(e())))) {" });
    const el = document.createElement("span");
    const scanner = new BracketScanner({ ...DEFAULT_RAINBOW_OPTIONS, colors: 4 });
    renderLineContent(state, 1, el, scanner.marks(state, 0, state.doc.length), scanner.colors);
    expect(brackets(el).slice(0, 6)).toEqual(["(1", "(2", "(3", "(4", "(1", ")1"]);
  });

  it("wraps the token's highlight inside the bracket colour, as the editor does", async () => {
    const js = await languages.find((l) => l.name === "JavaScript")!.load();
    const state = completedSyntaxState(
      EditorState.create({ doc: "if (a) {\n  f('(', () => {\n  });\n}", extensions: js }),
    );
    const el = render(state, 2);
    expect(el.textContent).toBe("  f('(', () => {");
    // The `(` in the string is not a bracket.
    expect(brackets(el)).toEqual(["(2", "(3", ")3", "{3"]);
  });
});

describe("semantic marks in sticky lines", () => {
  it("paints the editor's semantic marks inside the syntax spans", async () => {
    const js = await languages.find((l) => l.name === "JavaScript")!.load();
    const doc = "function aaaa(request) {\n  f(request);\n}";
    const at = doc.indexOf("request");
    const marks = Decoration.set([Decoration.mark({ class: "tok-param" }).range(at, at + "request".length)]);
    const state = completedSyntaxState(
      EditorState.create({ doc, extensions: [js, previewHighlights.of(() => marks)] }),
    );
    const el = document.createElement("span");
    renderLineContent(state, 1, el);
    expect(el.textContent).toBe("function aaaa(request) {");
    const param = el.querySelector(".tok-param")!;
    expect(param.textContent).toBe("request");
    // As in the editor: the syntax span outside, the semantic mark inside it.
    expect(param.parentElement!.className).toMatch(/\S/);
    expect(param.parentElement).not.toBe(el);
  });

  it("splits a token where a mark starts and ends", () => {
    const state = EditorState.create({
      doc: "abcdef",
      extensions: previewHighlights.of(() => Decoration.set([Decoration.mark({ class: "m" }).range(2, 4)])),
    });
    const el = document.createElement("span");
    renderLineContent(state, 1, el);
    expect(el.textContent).toBe("abcdef");
    expect([...el.querySelectorAll(".m")].map((e) => e.textContent)).toEqual(["cd"]);
  });
});

describe("sticky rows and scrolling the caret into view", () => {
  const doc = "class A {\n  m() {\n    if (x) {\n      target();\n    }\n  }\n}\nlast();";
  const view = (head: number, max = 5) =>
    new EditorView({
      state: completedSyntaxState(
        EditorState.create({
          doc,
          selection: EditorSelection.cursor(head),
          extensions: [javascript(), codeFolding(), stickyScroll, stickyMaxLines.of(max)],
        }),
      ),
    });

  it("keeps room for the headers that would stick above the caret's line", () => {
    const v = view(doc.indexOf("target"));
    expect(stickyTopMargin(v)).toBe(3 * v.defaultLineHeight);
    v.destroy();
  });

  it("reserves the caret's rows only while the caret is above where they would stick", () => {
    // The caret at 200 with three rows (60) to stick above it, nothing showing yet.
    expect(stickyScrollMargin(200, 160, 60, 0)).toBe(60);
    expect(stickyScrollMargin(200, 300, 60, 0)).toBe(60);
    // Visible below them: only what sticks now covers the top, so hovers there still show.
    expect(stickyScrollMargin(200, 0, 60, 0)).toBe(0);
    expect(stickyScrollMargin(200, 100, 60, 40)).toBe(40);
    expect(stickyScrollMargin(200, 160, 20, 40)).toBe(40);
  });

  it("covers nothing at the top of the file while the caret is further down", () => {
    const v = view(doc.indexOf("target"));
    expect(v.state.facet(EditorView.scrollMargins).map((f) => f(v))).toContainEqual({ top: 0 });
    v.destroy();
  });

  it("reserves space only for visible enclosing scopes when the caret is inside a folded block", () => {
    const v = view(doc.indexOf("target"));
    const range = { from: v.state.doc.line(3).to, to: v.state.doc.line(5).to };
    v.dispatch({ effects: foldEffect.of(range) });
    expect(stickyTopMargin(v)).toBe(2 * v.defaultLineHeight);
    v.dispatch({ effects: unfoldEffect.of(range) });
    expect(stickyTopMargin(v)).toBe(3 * v.defaultLineHeight);
    v.destroy();
  });

  it("is limited by the sticky line count and is zero outside any scope", () => {
    const limited = view(doc.indexOf("target"), 2);
    expect(stickyTopMargin(limited)).toBe(2 * limited.defaultLineHeight);
    limited.destroy();
    const outside = view(doc.indexOf("last"));
    expect(stickyTopMargin(outside)).toBe(0);
    outside.destroy();
  });
});

describe("rows in place around the scroll position", () => {
  // Two functions of ten 20px lines each, the first starting at the top of the file.
  const functions = [
    { header: 1, top: 0, bottom: 200 },
    { header: 11, top: 200, bottom: 400 },
  ];
  const scopesAt = (offset: number) => functions.filter((f) => offset >= f.top && offset + 20 < f.bottom);
  const headers = (top: number, ahead = 0) => rowsAround(scopesAt, top, 20, ahead).map(({ row }) => row.header);

  it("has only the rows that stick while the view rests", () => {
    expect(headers(100)).toEqual([1]);
    expect(headers(200)).toEqual([11]);
  });

  it("keeps a row until its scope's end has pushed it out", () => {
    expect(headers(190)).toEqual([1]);
    expect(headers(199)).toEqual([1]);
  });

  it("has the next row ready before it sticks, in either direction", () => {
    expect(headers(150, 40)).toEqual([1]);
    expect(headers(150, 60)).toEqual([1, 11]);
    expect(headers(230, -30)).toEqual([11]);
    expect(headers(230, -60)).toEqual([1, 11]);
  });
});

describe("multiline declaration sticky headers", () => {
  const javaDoc = [
    "@InterfaceAudience.Private",
    "public class FSNamesystem implements Namesystem, FSNamesystemMBean,",
    "    NameNodeMXBean, ReplicatedBlocksMBean, ECBlockGroupsMBean {",
    "  @Override",
    "  BatchedDirectoryListing getBatchedListing(String[] srcs, byte[] startAfter,",
    "      boolean needLocation) throws IOException {",
    "    if (srcs.length > 0 &&",
    "        needLocation) {",
    "      return null;",
    "    } else {",
    "      throw new IOException();",
    "    }",
    "  }",
    "}",
  ].join("\n");

  it("pins the declaration start line (not the trailing `{` or annotation) with backend folds", () => {
    const state = completedSyntaxState(
      EditorState.create({
        doc: javaDoc,
        extensions: [java(), foldingExtension(false), stickyScroll],
      }),
    ).update({
      effects: setBackendFolds.of([
        { start_line: 2, end_line: 13, kind: "region" },
        { start_line: 5, end_line: 12, kind: "region" },
        { start_line: 7, end_line: 9, kind: "region" },
        { start_line: 9, end_line: 11, kind: "region" },
      ]),
    }).state;

    // Inside the `if` body (line 9): class (2), method (5), if (7) — never `{` lines 3, 6, 8 or annotations 1, 4.
    expect(enclosingHeaders(state, 9)).toEqual([2, 5, 7]);
    // Inside the `else` body (line 11): class (2), method (5), `} else {` (10) — not the `if` header.
    expect(enclosingHeaders(state, 11)).toEqual([2, 5, 10]);
  });

  it("pins the declaration start line in the syntax-tree fallback when backend folds are absent", () => {
    const state = completedSyntaxState(
      EditorState.create({
        doc: javaDoc,
        extensions: [java(), codeFolding(), stickyScroll],
      }),
    );
    expect(enclosingHeaders(state, 9)).toEqual([2, 5, 7]);
    expect(enclosingHeaders(state, 11)).toEqual([2, 5, 10]);
  });

  it("resolves multiline signatures and Allman braces in the text fallback without merging enum entries", () => {
    const doc = [
      "public class Demo implements A,",
      "    B,",
      "    C {",
      "  BatchedDirectoryListing getBatchedListing(",
      "      String[] srcs,",
      "      boolean needLocation)",
      "      throws IOException {",
      "    return null;",
      "  }",
      "  void run(int x,",
      "      int y)",
      "  {",
      "    enum Kind {",
      "      FIRST,",
      "      SECOND {",
      "        void f() {}",
      "      }",
      "    }",
      "  }",
      "}",
    ].join("\n");
    const state = EditorState.create({
      doc,
      extensions: [foldingExtension(false), stickyScroll],
    }).update({
      effects: setBackendFolds.of([
        { start_line: 2, end_line: 19, kind: "region" },
        { start_line: 6, end_line: 8, kind: "region" },
        { start_line: 11, end_line: 18, kind: "region" },
        { start_line: 12, end_line: 17, kind: "region" },
        { start_line: 14, end_line: 16, kind: "region" },
      ]),
    }).state;

    // Line 8 (`return null;`): class (1), method with separate-line `throws` (4).
    expect(enclosingHeaders(state, 8)).toEqual([1, 4]);
    // Line 16 (`void f() {}`): class (1), Allman method (10), enum (13), SECOND (15 — not merged onto FIRST).
    expect(enclosingHeaders(state, 16)).toEqual([1, 10, 13, 15]);
  });
});

describe("region fold index", () => {
  const doc = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join("\n");

  it("finds equal-start, overlapping and interspersed region folds", () => {
    const state = EditorState.create({ doc, extensions: [foldingExtension(false), stickyScroll] }).update({
      effects: setBackendFolds.of([
        { start_line: 0, end_line: 7, kind: "region" },
        { start_line: 1, end_line: 5, kind: "region" },
        { start_line: 1, end_line: 7, kind: "region" },
        { start_line: 2, end_line: 6, kind: "region" },
        { start_line: 2, end_line: 4, kind: "imports" },
        { start_line: 3, end_line: 5, kind: "compact" },
      ]),
    }).state;

    expect(enclosingHeaders(state, 1)).toEqual([]);
    expect(enclosingHeaders(state, 2)).toEqual([1]);
    expect(enclosingHeaders(state, 4)).toEqual([1, 2, 3]);
    expect(enclosingHeaders(state, 7)).toEqual([1, 2, 3]);
    expect(enclosingHeaders(state, 8)).toEqual([1, 2]);
  });

  it("treats custom regions as starting on their marker line", () => {
    const regionDoc = [
      "call(",
      "  //region Args",
      "  one",
      "  //endregion",
      ")",
      "//region Outer",
      "two",
      "//endregion",
      "after",
    ].join("\n");
    const state = EditorState.create({
      doc: regionDoc,
      extensions: [
        EditorState.languageData.of(() => [{ commentTokens: { line: "//" } }]),
        foldingExtension(false),
        stickyScroll,
      ],
    }).update({
      effects: setBackendFolds.of([
        { start_line: 0, end_line: 4, kind: "region" },
        { start_line: 1, end_line: 3, kind: "region" },
        { start_line: 5, end_line: 7, kind: "region" },
      ]),
    }).state;

    // The indented marker line is the header even though `call(` above would continue the text header.
    expect(enclosingHeaders(state, 3)).toEqual([1, 2]);
    expect(enclosingHeaders(state, 7)).toEqual([6]);
    expect(enclosingHeaders(state, 9)).toEqual([]);
  });

  it("keeps the innermost headers when nested scopes exceed the sticky line limit", () => {
    const nestedDoc = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    const ranges: FoldRange[] = Array.from({ length: 8 }, (_, i): FoldRange => ({
      start_line: i,
      end_line: 9,
      kind: "region",
    }));
    const state = EditorState.create({
      doc: nestedDoc,
      extensions: [foldingExtension(false), stickyScroll],
    }).update({
      effects: setBackendFolds.of(ranges),
    }).state;
    expect(enclosingHeaders(state, 10)).toEqual([4, 5, 6, 7, 8]);

    const limited = EditorState.create({
      doc: nestedDoc,
      extensions: [foldingExtension(false), stickyScroll, stickyMaxLines.of(3)],
    }).update({
      effects: setBackendFolds.of(ranges),
    }).state;
    expect(enclosingHeaders(limited, 10)).toEqual([6, 7, 8]);
  });
});

describe("selection-only updates", () => {
  const doc = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
  const ranges: FoldRange[] = [
    { start_line: 0, end_line: 19, kind: "region" },
    { start_line: 2, end_line: 18, kind: "region" },
    { start_line: 5, end_line: 15, kind: "region" },
    { start_line: 8, end_line: 11, kind: "region" },
  ];
  const lineStart = (line: number) =>
    doc
      .split("\n")
      .slice(0, line - 1)
      .join("\n").length + (line > 1 ? 1 : 0);

  it("repaints selection marks without measuring line blocks when only the selection moves", () => {
    const { view, lineBlockAtHeight } = scrolledStickyView(doc, ranges, { scrollLine: 10 });
    expect(view.dom.querySelectorAll(".cm-openidea-stickyLine").length).toBeGreaterThan(0);
    expect(view.dom.querySelectorAll(".cm-openidea-stickySelection")).toHaveLength(0);
    lineBlockAtHeight.mockClear();

    view.dispatch({ selection: EditorSelection.range(0, 4) });
    flush(view);

    expect(lineBlockAtHeight).not.toHaveBeenCalled();
    expect(view.dom.querySelectorAll(".cm-openidea-stickySelection").length).toBeGreaterThan(0);
  });

  it("still measures when a selection dispatch scrolls into view", () => {
    const { view, lineBlockAtHeight } = scrolledStickyView(doc, ranges, { scrollLine: 10 });
    lineBlockAtHeight.mockClear();

    view.dispatch({ selection: EditorSelection.cursor(lineStart(12)), scrollIntoView: true });
    flush(view);

    expect(lineBlockAtHeight).toHaveBeenCalled();
  });

  it.each(["relative", "hybrid"] as const)("updates sticky row numbers when the caret moves in %s mode", (mode) => {
    const { view } = scrolledStickyView(doc, ranges, {
      scrollLine: 10,
      selection: EditorSelection.single(lineStart(10)),
      extensions: [relativeLineNumbers(mode === "hybrid")],
      prepare: (view) => {
        const gutters = view.dom.querySelector<HTMLElement>(".cm-gutters")!;
        const numbers = view.dom.querySelector<HTMLElement>(".cm-lineNumbers")!;
        gutters.getBoundingClientRect = () => new DOMRect(0, 0, 30, 14);
        numbers.getBoundingClientRect = () => new DOMRect(0, 0, 30, 14);
      },
    });
    const rows = () => [...view.dom.querySelectorAll<HTMLElement>(".cm-openidea-stickyLine")];
    const numbers = () =>
      [...view.dom.querySelectorAll<HTMLElement>(".cm-openidea-stickyNumber")].map((e) => e.textContent);
    const expected = (caret: number) => rows().map((row) => String(Math.abs(Number(row.dataset.line) - caret)));
    const headers = rows().map((row) => row.dataset.line);
    expect(headers.length).toBeGreaterThan(0);
    expect(numbers()).toEqual(expected(10));

    view.dispatch({ selection: EditorSelection.cursor(lineStart(12)) });
    flush(view);

    expect(rows().map((row) => row.dataset.line)).toEqual(headers);
    expect(numbers()).toEqual(expected(12));
    expect(numbers()).not.toEqual(expected(10));
  });
});
