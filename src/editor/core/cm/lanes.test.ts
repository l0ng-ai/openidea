import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Compartment, EditorSelection, EditorState, type Extension, type SelectionRange } from "@codemirror/state";
import { EditorView, type BlockInfo } from "@codemirror/view";
import { scrollbarMarks } from "@/editor/api";
import { overviewLane } from "./lanes";
import { selectionMatches } from "./selectionMatches";

const views: EditorView[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
});

function mount(doc: string, extensions: Extension = [], selection?: EditorSelection | SelectionRange) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: selection ?? EditorSelection.cursor(0),
      extensions: [overviewLane, extensions],
    }),
    parent,
  });
  // jsdom reports an empty rect, which makes CodeMirror treat the editor as off-screen and skip
  // geometry updates; give it a visible box so `geometryChanged` fires like in a real window.
  view.dom.getBoundingClientRect = () => new DOMRect(0, 0, 400, 600);
  views.push(view);
  return view;
}

/** jsdom has no line layout: give every line a fixed height so lane geometry is predictable. */
function layoutLines(view: EditorView, lineHeight = 20) {
  return vi.spyOn(view, "lineBlockAt").mockImplementation((pos: number) => {
    const line = view.state.doc.lineAt(pos);
    const top = (line.number - 1) * lineHeight;
    return {
      from: line.from,
      length: line.length,
      to: line.to,
      top,
      height: lineHeight,
      bottom: top + lineHeight,
    } as unknown as BlockInfo;
  });
}

/** Runs the measure phase, where `requestMeasure` read/write callbacks run. */
const flush = (view: EditorView) => (view as unknown as { measure(): void }).measure();

/** The first geometry measure schedules a delayed mark pass; let it run so later moves reuse it. */
function settle(view: EditorView) {
  flush(view);
  vi.advanceTimersByTime(120);
  flush(view);
}

const lane = (view: EditorView) => view.dom.querySelector<HTMLElement>(".cm-openidea-overview")!;
const markEls = (view: EditorView) => [...lane(view).querySelectorAll<HTMLElement>(".cm-openidea-overviewMark")];
const caretEl = (view: EditorView) => lane(view).querySelector<HTMLElement>(".cm-openidea-overviewCaret")!;
const thumbEl = (view: EditorView) => lane(view).querySelector<HTMLElement>(".cm-openidea-overviewThumb")!;

describe("overview lane", () => {
  it("moves the caret without rebuilding the mark elements", () => {
    const doc = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const markA = doc.indexOf("line 10");
    const markB = doc.indexOf("line 25");
    const view = mount(
      doc,
      scrollbarMarks.of([
        { from: markA, color: "var(--danger)", tooltip: "A" },
        { from: markB, color: "var(--warning)", kind: "thin" },
      ]),
    );
    const blockAt = layoutLines(view, 30);
    settle(view);
    const before = markEls(view);
    expect(before.map((m) => m.dataset.pos)).toEqual([String(markA), String(markB)]);
    const beforeCaret = caretEl(view);
    const beforeThumb = thumbEl(view);
    const beforeTop = beforeCaret.style.top;
    blockAt.mockClear();

    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("line 15")) });
    flush(view);

    const after = markEls(view);
    expect(after).toHaveLength(2);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(caretEl(view)).toBe(beforeCaret);
    expect(beforeCaret.style.top).not.toBe(beforeTop);
    expect(beforeCaret.nextElementSibling).toBe(beforeThumb);
    expect(lane(view).lastElementChild).toBe(beforeThumb);
    // Only the document end and the caret line were measured, not the marks again.
    const measured = blockAt.mock.calls.map((call) => call[0] as number);
    expect(measured).not.toContain(markA);
    expect(measured).not.toContain(markB);
  });

  it("updates dataset.pos and title when marks change without moving their rows", () => {
    const doc = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const from = doc.indexOf("line 5");
    const compartment = new Compartment();
    const view = mount(doc, compartment.of(scrollbarMarks.of([{ from, color: "var(--danger)", tooltip: "old" }])));
    layoutLines(view, 30);
    settle(view);
    expect(markEls(view)).toHaveLength(1);
    expect(markEls(view)[0]!.dataset.pos).toBe(String(from));
    expect(markEls(view)[0]!.title).toBe("old");
    const topBefore = markEls(view)[0]!.style.top;

    // Same line, colour and kind: only the mark's offset moves.
    const moved = from + 2;
    view.dispatch({
      effects: compartment.reconfigure(scrollbarMarks.of([{ from: moved, color: "var(--danger)", tooltip: "old" }])),
    });
    flush(view);
    expect(markEls(view)[0]!.dataset.pos).toBe(String(moved));
    expect(markEls(view)[0]!.title).toBe("old");
    expect(markEls(view)[0]!.style.top).toBe(topBefore);
    expect(lane(view).lastElementChild).toBe(thumbEl(view));

    view.dispatch({
      effects: compartment.reconfigure(scrollbarMarks.of([{ from: moved, color: "var(--danger)", tooltip: "new" }])),
    });
    flush(view);
    expect(markEls(view)[0]!.dataset.pos).toBe(String(moved));
    expect(markEls(view)[0]!.title).toBe("new");
  });

  it("updates the caret, unit and scale after a geometry change", () => {
    const doc = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
    const mark = doc.indexOf("line 10");
    const view = mount(
      doc,
      scrollbarMarks.of([{ from: mark, color: "var(--danger)" }]),
      EditorSelection.cursor(doc.indexOf("line 30")),
    );
    layoutLines(view, 20);
    settle(view);
    expect(caretEl(view).style.top).toBe("50%");
    // jsdom serializes the nested calc() in clamp() without its wrapper.
    expect(markEls(view)[0]!.style.top).toBe("clamp(0px, 16.667%, 100% - 3px)");

    // The window grows so the whole document now fits: the lane switches from % to px.
    Object.defineProperty(view.scrollDOM, "clientHeight", { configurable: true, value: 1200 });
    flush(view);
    expect(caretEl(view).style.top).toBe("50%");

    vi.advanceTimersByTime(120);
    flush(view);
    expect(caretEl(view).style.top).toBe("600px");
    expect(markEls(view)[0]!.style.top).toBe("clamp(0px, 200px, 100% - 3px)");
    expect(lane(view).lastElementChild).toBe(thumbEl(view));
  });

  it("does not reuse cached rows for a selection during a resize burst", () => {
    const doc = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
    const mark = doc.indexOf("line 10");
    const view = mount(
      doc,
      scrollbarMarks.of([{ from: mark, color: "var(--danger)" }]),
      EditorSelection.cursor(doc.indexOf("line 30")),
    );
    layoutLines(view, 20);
    settle(view);
    expect(caretEl(view).style.top).toBe("50%");

    Object.defineProperty(view.scrollDOM, "clientHeight", { configurable: true, value: 1200 });
    flush(view);
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("line 15")) });
    flush(view);
    expect(caretEl(view).style.top).toBe("300px");
    expect(markEls(view)[0]!.style.top).toBe("clamp(0px, 200px, 100% - 3px)");

    vi.advanceTimersByTime(120);
    flush(view);
    expect(caretEl(view).style.top).toBe("300px");
    expect(markEls(view)[0]!.style.top).toBe("clamp(0px, 200px, 100% - 3px)");
    expect(lane(view).lastElementChild).toBe(thumbEl(view));
  });

  it("updates the marks when the selection marks change", () => {
    const doc = "foo\nbar\nfoo\nbaz\nfoo";
    const view = mount(doc, selectionMatches(), EditorSelection.range(0, 3));
    layoutLines(view, 30);
    settle(view);
    expect(markEls(view)).toHaveLength(0);
    expect(caretEl(view).nextElementSibling).toBe(thumbEl(view));

    vi.advanceTimersByTime(200);
    flush(view);
    expect(markEls(view).map((m) => m.dataset.pos)).toEqual([
      String(doc.indexOf("foo", 4)),
      String(doc.lastIndexOf("foo")),
    ]);

    // A new caret clears the selection marks; the lane keeps its caret element.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("bar")) });
    flush(view);
    expect(markEls(view)).toHaveLength(0);
    expect(caretEl(view).nextElementSibling).toBe(thumbEl(view));
    expect(lane(view).lastElementChild).toBe(thumbEl(view));

    // Selecting another occurrence marks the others again.
    view.dispatch({ selection: EditorSelection.range(doc.indexOf("foo", 4), doc.indexOf("foo", 4) + 3) });
    vi.advanceTimersByTime(200);
    flush(view);
    expect(markEls(view).map((m) => m.dataset.pos)).toEqual([String(0), String(doc.lastIndexOf("foo"))]);
  });
});
