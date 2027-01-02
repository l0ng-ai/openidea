import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import { EditorState, RangeSet, StateEffect, StateField } from "@codemirror/state";
import { EditorView, GutterMarker } from "@codemirror/view";
import { GUTTER_ICON_SIZE, SETTLE_MS, iconAreaExtension, iconAreaSource, mapLineStart } from "./iconArea";

class Dot extends GutterMarker {
  constructor(readonly name: string) {
    super();
  }
  override eq(other: GutterMarker) {
    return other instanceof Dot && other.name === this.name;
  }
  override toDOM() {
    const el = document.createElement("span");
    el.className = `dot dot-${this.name}`;
    return el;
  }
}

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

const DOC = "run()\nclass A implements B {}\n/** doc */\nend";
const lineStart = (state: EditorState, line: number) => state.doc.line(line).from;

function open(extra: Parameters<typeof iconAreaSource.of>[0][]) {
  view = new EditorView({
    state: EditorState.create({ doc: DOC, extensions: [iconAreaExtension, ...extra.map((s) => iconAreaSource.of(s))] }),
    parent: document.body,
  });
  return view;
}

it("puts every source's icons in one column, in order within a line", () => {
  const v = open([
    {
      order: 50,
      markers: (view) =>
        RangeSet.of([new Dot("impl").range(lineStart(view.state, 1)), new Dot("impl").range(lineStart(view.state, 2))]),
    },
    { order: 10, markers: (view) => RangeSet.of([new Dot("run").range(lineStart(view.state, 1))]) },
  ]);
  expect(v.dom.querySelectorAll(".cm-gutter")).toHaveLength(1);
  const rows = [...v.dom.querySelectorAll(".cm-openidea-iconArea .cm-gutterElement")].filter((el) =>
    el.querySelector(".dot"),
  );
  expect(rows.map((el) => [...el.querySelectorAll(".dot")].map((d) => d.className))).toEqual([
    ["dot dot-run", "dot dot-impl"],
    ["dot dot-impl"],
  ]);
});

it("routes a press to the source that handles it", () => {
  const first = vi.fn(() => false);
  const second = vi.fn(() => true);
  const v = open([
    { order: 1, markers: (view) => RangeSet.of([new Dot("a").range(lineStart(view.state, 1))]), mousedown: first },
    { order: 2, markers: () => RangeSet.empty, mousedown: second },
  ]);
  fireEvent.mouseDown(v.dom.querySelector(".dot-a")!, { button: 0 });
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
});

it("keeps an icon's width only while a source asks for it", () => {
  const empty = open([{ order: 1, markers: () => RangeSet.empty }]);
  expect(empty.dom.querySelector(".cm-openidea-iconSpacer")).toBeNull();
  empty.destroy();
  const v = open([{ order: 1, markers: () => RangeSet.empty, reserve: () => true }]);
  expect(v.dom.querySelector(".cm-openidea-iconArea .cm-openidea-iconSpacer")).toBeTruthy();
});

describe("while edits place icons again", () => {
  // Line numbers each source has an icon on, as set by the test.
  const setRun = StateEffect.define<number[]>();
  const setImpl = StateEffect.define<number[]>();
  const linesField = (effect: typeof setRun, initial: number[]) =>
    StateField.define<number[]>({
      create: () => initial,
      update: (value, tr) => tr.effects.find((e) => e.is(effect))?.value ?? value,
    });
  const run = linesField(setRun, [2]);
  const impl = linesField(setImpl, [2]);
  const dots = (name: string, field: StateField<number[]>) => (view: EditorView) =>
    RangeSet.of(view.state.field(field).map((l) => new Dot(name).range(lineStart(view.state, l))));

  const spacerIcons = (v: EditorView) => v.dom.querySelectorAll(".cm-openidea-iconSpacer").length;

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function openTwoSources() {
    view = new EditorView({
      state: EditorState.create({
        doc: DOC,
        extensions: [
          run,
          impl,
          iconAreaExtension,
          iconAreaSource.of({ order: 10, markers: dots("run", run) }),
          iconAreaSource.of({ order: 50, markers: dots("impl", impl) }),
        ],
      }),
      parent: document.body,
    });
    return view;
  }

  // Enter at the start of line 2: the run icon moves to line 3 first, the inheritance icon later.
  const pressEnter = (v: EditorView) => v.dispatch({ changes: { from: lineStart(v.state, 2), insert: "\n" } });

  it("keeps the widest line's width while a line's icons are apart, then narrows once they settle", () => {
    const v = openTwoSources();
    expect(spacerIcons(v)).toBe(2);

    pressEnter(v);
    v.dispatch({ effects: setRun.of([3]) });
    expect(spacerIcons(v)).toBe(2);
    vi.advanceTimersByTime(SETTLE_MS - 1);
    v.dispatch({ effects: setImpl.of([3]) });
    expect(spacerIcons(v)).toBe(2);

    // An icon that really went away: the area narrows only after nothing changed for a while.
    v.dispatch({ effects: setImpl.of([]) });
    vi.advanceTimersByTime(SETTLE_MS - 1);
    expect(spacerIcons(v)).toBe(2);
    vi.advanceTimersByTime(1);
    expect(spacerIcons(v)).toBe(1);
  });

  it("does not narrow while typing goes on", () => {
    const v = openTwoSources();
    v.dispatch({ effects: setImpl.of([]) });
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(SETTLE_MS / 2);
      pressEnter(v);
      expect(spacerIcons(v)).toBe(2);
    }
    vi.advanceTimersByTime(SETTLE_MS);
    expect(spacerIcons(v)).toBe(1);
  });

  it("widens at once", () => {
    const v = openTwoSources();
    v.dispatch({ effects: setImpl.of([]) });
    vi.advanceTimersByTime(SETTLE_MS);
    expect(spacerIcons(v)).toBe(1);
    pressEnter(v);
    v.dispatch({ effects: setImpl.of([2]) });
    expect(spacerIcons(v)).toBe(2);
  });

  it("leaves the sources alone on a caret move, and still narrows once settled", () => {
    const runMarkers = vi.fn(dots("run", run));
    const implMarkers = vi.fn(dots("impl", impl));
    const reserve = vi.fn(() => true);
    view = new EditorView({
      state: EditorState.create({
        doc: DOC,
        extensions: [
          run,
          impl,
          iconAreaExtension,
          iconAreaSource.of({ order: 10, markers: runMarkers }),
          iconAreaSource.of({ order: 50, markers: implMarkers, reserve }),
        ],
      }),
      parent: document.body,
    });
    const v = view;
    expect(spacerIcons(v)).toBe(2);

    // Both icons go away: the area holds its width while a source reserves one.
    v.dispatch({ effects: setImpl.of([]) });
    vi.advanceTimersByTime(SETTLE_MS - 1);
    v.dispatch({ effects: setRun.of([]) });
    expect(reserve).toHaveBeenCalled();
    expect(spacerIcons(v)).toBe(2);

    runMarkers.mockClear();
    implMarkers.mockClear();
    reserve.mockClear();
    v.dispatch({ selection: { anchor: lineStart(v.state, 2) } });
    expect(runMarkers).not.toHaveBeenCalled();
    expect(implMarkers).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(spacerIcons(v)).toBe(2);

    vi.advanceTimersByTime(1);
    expect(spacerIcons(v)).toBe(1);
  });
});

it("moves a line's marker down with its text when Enter is pressed at the line's start", () => {
  const state = EditorState.create({ doc: "a\nclass B {}\nc" });
  const lineB = state.doc.line(2).from;
  const tr = state.update({ changes: { from: lineB, insert: "\n" } });
  expect(mapLineStart(tr, lineB)).toBe(tr.state.doc.line(3).from);
  const after = (from: number, insert: string, to = from) =>
    mapLineStart(state.update({ changes: { from, to, insert } }), lineB);
  // Other edits keep it at the start of its line.
  expect(after(lineB, "  ")).toBe(lineB);
  expect(after(1, "\nnew")).toBe(lineB + 4);
  expect(after(lineB + 5, "\n")).toBe(lineB);
  // Joined into the line above, it goes with its text.
  expect(after(1, "", lineB)).toBe(0);
});

describe("icon size under font zoom", () => {
  // The px the CSS resolves to for an editor font of `font` px.
  function sizeAt(font: number): number {
    const m =
      /^clamp\((\d+)px, calc\(var\(--openidea-editor-font-size, var\(--fs-code\)\) \+ (\d+)px\), (\d+)px\)$/.exec(
        GUTTER_ICON_SIZE,
      );
    if (!m) throw new Error(`unexpected size: ${GUTTER_ICON_SIZE}`);
    return Math.min(Number(m[3]), Math.max(Number(m[1]), font + Number(m[2])));
  }

  it.each([
    [13, 14], // default font: the 14px icons
    [7, 10], // zoomed out to the smallest font: kept clickable
    [9, 10],
    [10, 11],
    [16, 17],
    [20, 21],
    [31, 32],
    [49, 32], // zoomed in to the largest font: capped
  ])("a %ipx font gives %ipx icons", (font, size) => {
    expect(sizeAt(font)).toBe(size);
  });

  const css = () => [...document.querySelectorAll("style")].map((s) => s.textContent).join("\n");

  it("sets the size on the editor and sizes the spacer, so lines with and without icons stay aligned", () => {
    open([{ order: 10, markers: (view) => RangeSet.of([new Dot("run").range(lineStart(view.state, 1))]) }]);
    expect(css()).toContain(`--openidea-gutter-icon-size: ${GUTTER_ICON_SIZE}`);
    expect(css()).toMatch(/\.cm-openidea-iconSpacer \{[^}]*width: var\(--openidea-gutter-icon-size, 14px\)/);
  });

  it("scales the 14px and 12px icon markup in the icon gutters, keeping the play glyph's ratio", () => {
    open([]);
    expect(css()).toMatch(
      /\.cm-openidea-iconArea svg\[width="14"\][^{]*\{[^}]*width: var\(--openidea-gutter-icon-size, 14px\)/,
    );
    expect(css()).toMatch(
      /\.cm-openidea-db-gutter svg\[width="12"\][^{]*\{[^}]*width: calc\(var\(--openidea-gutter-icon-size, 14px\) \* 6 \/ 7\)/,
    );
  });
});
