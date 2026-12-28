import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { PRESETS, useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import { multiCaretMouse } from "./multiCaret";

let view: EditorView;
const originalKeymap = useKeymap.getState();
const originalPlatform = usePlatform.getState();
const event = (init: MouseEventInit = {}) => new MouseEvent("mousedown", { button: 0, altKey: true, ...init });
const styles = (e: MouseEvent) => view.state.facet(EditorView.mouseSelectionStyle).map((style) => style(view, e));

beforeEach(() => {
  useKeymap.setState({ preset: "intellij-macos", overrides: {} });
  usePlatform.setState({ os: "macos" });
  view = new EditorView({
    state: EditorState.create({
      doc: "first\nsecond\nthird",
      extensions: [EditorState.allowMultipleSelections.of(true), multiCaretMouse],
    }),
    parent: document.body,
  });
  vi.spyOn(view, "posAtCoords").mockImplementation((coords) => coords.x);
  vi.spyOn(view, "coordsAtPos").mockReturnValue(null);
});
afterEach(() => {
  view.destroy();
  useKeymap.setState(originalKeymap);
  usePlatform.setState(originalPlatform);
});

describe("caret mouse bindings", () => {
  it.each(Object.keys(PRESETS))("%s keeps its default gesture", (preset) => {
    useKeymap.setState({ preset });
    const visualStudioWindows = preset === "visualstudio-windows" || preset === "resharper-windows";
    expect(PRESETS[preset]!["editor.addOrRemoveCaret"]).toEqual(
      visualStudioWindows ? ["Ctrl+Alt+Button1"] : ["Alt+Shift+Button1"],
    );
    expect(styles(event(visualStudioWindows ? { ctrlKey: true } : { shiftKey: true }))[0]).not.toBeNull();
  });

  it("matches the complete stroke and only the left button", () => {
    expect(styles(event({ shiftKey: true }))[0]).not.toBeNull();
    for (const init of [{}, { shiftKey: true, ctrlKey: true }, { shiftKey: true, metaKey: true }, { button: 1 }]) {
      expect(styles(event(init))[0]).toBeNull();
    }
  });

  it("uses rebinding immediately and yields column selection to the caret gesture", () => {
    expect(styles(event())[1]).not.toBeNull();
    useKeymap.setState({ overrides: { "editor.addOrRemoveCaret": ["Alt+Button1"] } });
    expect(styles(event({ shiftKey: true }))[0]).toBeNull();
    const [caret, column] = styles(event({ clientX: 2 }));
    expect(column).toBeNull();
    expect(caret!.get(event({ clientX: 2 }), false, false).ranges.map((r) => r.head)).toEqual([0, 2]);
    // Alt+Button1 now also matches the rectangular gesture, so the drag delegates to a
    // rectangle instead of a caret range. Zero-width here: both points sit at column 2.
    const drag = caret!.get(event({ clientX: 8 }), false, false);
    expect(drag.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [0, 0],
      [2, 2],
      [8, 8],
    ]);
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(2)]) });
    const remove = styles(event({ clientX: 2 }))[0]!;
    expect(remove.get(event({ clientX: 2 }), false, false).ranges.map((r) => r.head)).toEqual([0]);
  });

  it("shared stroke keeps the rectangular drag reachable while carets are present", () => {
    useKeymap.setState({ overrides: { "editor.addOrRemoveCaret": ["Alt+Button1"] } });
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(6)]) });
    view.contentDOM.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: 0, altKey: true }),
    );
    document.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: 16 }),
    );
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, buttons: 0, detail: 1, clientX: 16 }));
    expect(view.state.selection.ranges.map((r) => [r.from, r.to])).toEqual([
      [0, 3],
      [6, 9],
      [13, 16],
    ]);
  });

  it("double-click selects the word under the click with a new caret", () => {
    const press = (detail: number) =>
      view.contentDOM.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          altKey: true,
          shiftKey: true,
          clientX: 8,
          detail,
        }),
      );
    // The first click of the double-click adds an empty caret at the click position,
    // inside "second" (6..12).
    press(1);
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([0, 8]);
    // The second click selects the word with a new caret instead of removing that caret.
    press(2);
    expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [0, 0],
      [6, 12],
    ]);
  });

  it("honours removal and restores Alt-drag column selection", () => {
    useKeymap.setState({ overrides: { "editor.addOrRemoveCaret": [] } });
    expect(styles(event({ shiftKey: true }))[0]).toBeNull();
    expect(styles(event())[0]).toBeNull();
    expect(styles(event())[1]).not.toBeNull();
    useKeymap.setState({ overrides: {} });
    expect(styles(event({ shiftKey: true }))[0]).not.toBeNull();
  });

  it("matches normalized Ctrl+Alt strokes as reported for right Alt on Windows", () => {
    useKeymap.setState({ overrides: { "editor.addOrRemoveCaret": ["alt+ctrl+button1"] } });
    expect(styles(event({ ctrlKey: true }))[0]).not.toBeNull();
    expect(styles(event())[0]).toBeNull();
  });

  it("preserves middle-button column selection except on Linux", () => {
    expect(styles(event({ button: 1, altKey: false }))[1]).not.toBeNull();
    usePlatform.setState({ os: "linux" });
    expect(styles(event({ button: 1, altKey: false }))[1]).toBeNull();
  });
});

describe("rectangular mouse bindings", () => {
  const id = "editor.createRectangularSelectionOnMouseDrag";

  it.each(Object.keys(PRESETS))("%s exposes both default gestures", (preset) => {
    useKeymap.setState({ preset });
    expect(PRESETS[preset]![id]).toEqual(["Alt+Button1", "Button2"]);
    expect(styles(event())[1]).not.toBeNull();
    expect(styles(event({ button: 1, altKey: false }))[1]).not.toBeNull();
  });

  it("uses the full rebound stroke immediately instead of the old defaults", () => {
    useKeymap.setState({ overrides: { [id]: ["ctrl+alt+shift+button1"] } });
    expect(styles(event())[1]).toBeNull();
    expect(styles(event({ button: 1, altKey: false }))[1]).toBeNull();
    expect(styles(event({ ctrlKey: true, shiftKey: true }))[1]).not.toBeNull();
    expect(styles(event({ ctrlKey: true, shiftKey: true, metaKey: true }))[1]).toBeNull();
  });

  it("honours removal and restoration without changing the column mode", () => {
    useKeymap.setState({ overrides: { [id]: [] } });
    expect(styles(event())[1]).toBeNull();
    expect(styles(event({ button: 1, altKey: false }))[1]).toBeNull();
    useKeymap.setState({ overrides: {} });
    expect(styles(event())[1]).not.toBeNull();
  });

  it("keeps Linux middle paste by default but accepts an explicit middle binding", () => {
    usePlatform.setState({ os: "linux" });
    expect(styles(event())[1]).not.toBeNull();
    expect(styles(event({ button: 1, altKey: false }))[1]).toBeNull();
    useKeymap.setState({ overrides: { [id]: ["Button2"] } });
    expect(styles(event({ button: 1, altKey: false }))[1]).not.toBeNull();
    expect(styles(event())[1]).toBeNull();
  });

  it("leaves a shared stroke to the add-caret gesture", () => {
    useKeymap.setState({ overrides: { [id]: ["Alt+Shift+Button1"] } });
    const [caret, rectangle] = styles(event({ shiftKey: true }));
    expect(caret).not.toBeNull();
    expect(rectangle).toBeNull();
  });

  it("does not claim right or side buttons", () => {
    useKeymap.setState({ overrides: { [id]: ["Alt+Button3", "Alt+Button4"] } });
    expect(styles(event({ button: 2 }))[1]).toBeNull();
    expect(styles(event({ button: 3 }))[1]).toBeNull();
  });
});

describe("Mid-drag modifier change", () => {
  const press = (x: number, init: MouseEventInit = {}) =>
    view.contentDOM.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: x, ...init }),
    );
  const move = (x: number) =>
    document.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, button: 0, buttons: 1, detail: 1, clientX: x }),
    );
  const release = (x: number) =>
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, buttons: 0, detail: 1, clientX: x }));
  const selection = () => view.state.selection.ranges.map((r) => [r.anchor, r.head]);

  beforeEach(() => {
    // The plain-drag style hit-tests through `posAndSideAtCoords`.
    vi.spyOn(view, "posAndSideAtCoords").mockImplementation((coords) => ({ pos: coords.x, assoc: 1 }));
  });

  it("switches a linear drag to a rectangle anchored at the press point", () => {
    press(0); // line 1, column 0
    move(3);
    expect(selection()).toEqual([[0, 3]]); // linear while Alt is up
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    move(16); // line 3, column 3
    release(16);
    expect(selection()).toEqual([
      [0, 3],
      [6, 9],
      [13, 16],
    ]);
  });

  it("switches a Multi-Caret drag to a rectangle when its extra modifier is released", () => {
    press(0, { altKey: true, shiftKey: true }); // Alt+Shift+Button1: Multi-Caret, so the drag starts as carets
    move(3);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", altKey: true, bubbles: true }));
    move(16); // line 3, column 3
    release(16);
    expect(selection()).toEqual([
      [0, 3],
      [6, 9],
      [13, 16],
    ]);
  });

  it("keeps carets placed before the drag when the Multi-Caret drag becomes a rectangle", () => {
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(11)]),
    });
    press(6, { altKey: true, shiftKey: true }); // Alt+Shift+Button1 at "second": drag starts as carets
    move(9);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", altKey: true, bubbles: true }));
    move(16); // line 3, column 3
    release(16);
    const sel = selection();
    // The dragged range became the rectangle (rows "seco" and "thir"); the two carets placed
    // before the drag survived, and the dragged range was not left behind as a duplicate.
    expect(sel).toHaveLength(4);
    expect(sel).toContainEqual([0, 0]);
    expect(sel).toContainEqual([11, 11]);
    expect(sel).toContainEqual([6, 9]);
    expect(sel).toContainEqual([13, 16]);
  });

  it.each([false, true])("returns to a linear drag on Alt release (Alt at press: %s)", (altKey) => {
    press(0, { altKey });
    move(16);
    const alt = (down: boolean) =>
      view.contentDOM.dispatchEvent(
        new KeyboardEvent(down ? "keydown" : "keyup", { key: "Alt", altKey: down, bubbles: true }),
      );
    if (!altKey) alt(true);
    expect(selection()).toHaveLength(3);
    alt(false);
    expect(selection()).toEqual([[0, 16]]);
    alt(true);
    expect(selection()).toEqual([
      [0, 3],
      [6, 9],
      [13, 16],
    ]);
    alt(false);
    move(14);
    release(14);
    expect(selection()).toEqual([[0, 14]]);
  });

  it("leaves the text being dragged untouched when Alt is pressed to copy it", () => {
    view.dispatch({ selection: EditorSelection.single(0, 5) });
    document.getSelection()?.removeAllRanges();
    press(0);
    expect(selection()).toEqual([[0, 5]]);
    view.contentDOM.dispatchEvent(new Event("dragstart", { bubbles: true }));
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    release(0);
    expect(selection()).toEqual([[0, 5]]);
  });

  it("keeps an Alt-first drag rectangular", () => {
    press(0, { altKey: true });
    move(16);
    release(16);
    expect(selection()).toEqual([
      [0, 3],
      [6, 9],
      [13, 16],
    ]);
  });

  it("cancels a middle-button rectangular press inside a selection on Windows (#14274)", () => {
    const previousOs = usePlatform.getState().os;
    try {
      usePlatform.setState({ os: "windows" });
      useKeymap.setState({ preset: "intellij-windows", overrides: {} });
      view.dispatch({ selection: EditorSelection.single(0, 5) });
      document.getSelection()?.removeAllRanges();
      const event = new MouseEvent("mousedown", {
        button: 1,
        buttons: 4,
        clientX: 0,
        detail: 1,
        bubbles: true,
        cancelable: true,
      });
      view.contentDOM.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      document.dispatchEvent(new MouseEvent("mousemove", { button: 1, buttons: 4, clientX: 16, bubbles: true }));
      document.dispatchEvent(new MouseEvent("mouseup", { button: 1, buttons: 0, clientX: 16, bubbles: true }));
      expect(selection()).toEqual([
        [0, 3],
        [6, 9],
        [13, 16],
      ]);
    } finally {
      usePlatform.setState({ os: previousOs });
    }
  });

  it("follows the keymap: a rebound modifier switches and the old one no longer does", () => {
    useKeymap.setState({ overrides: { "editor.createRectangularSelectionOnMouseDrag": ["ctrl+button1"] } });
    // Alt is no longer the rectangular modifier: pressing it mid-drag leaves the drag linear.
    press(0);
    move(3);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
    move(16);
    release(16);
    expect(selection()).toEqual([[0, 16]]);
    // Ctrl is: the same drag now switches to a rectangle anchored at the press point.
    view.dispatch({ selection: EditorSelection.single(0) });
    press(0);
    move(3);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true, bubbles: true }));
    move(16);
    release(16);
    expect(selection()).toEqual([
      [0, 3],
      [6, 9],
      [13, 16],
    ]);
  });
});
