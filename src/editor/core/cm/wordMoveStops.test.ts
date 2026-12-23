import { afterEach, describe, expect, it } from "vitest";
import { cursorGroupLeft, cursorGroupRight, defaultKeymap } from "@codemirror/commands";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { validateEditorExtras, type WordMoveStops } from "@/platform/editorSettings";
import { inDifferentHumpsMode, moveByWord } from "./editing";
import { prefsExtension } from "./prefs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function make(doc: string, selection = EditorSelection.single(0), extensions: Extension = []) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection,
      extensions: [EditorState.allowMultipleSelections.of(true), extensions],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

/** `doc` with a `^` at every place repeated moves stop, from one end to the other. */
function stopsOf(doc: string, side: "left" | "right", stops: WordMoveStops, camelHumps = false) {
  const view = make(doc, EditorSelection.single(side === "right" ? 0 : doc.length));
  const move = moveByWord(side, false, { camelHumps, stops });
  const seen: number[] = [];
  for (let last = view.state.selection.main.head; ;) {
    move(view);
    const { head } = view.state.selection.main;
    if (head === last) break;
    seen.push((last = head));
  }
  return seen.sort((a, b) => b - a).reduce((text, pos) => text.slice(0, pos) + "^" + text.slice(pos), doc);
}

describe("When moving by words", () => {
  const line = "val name = get(x)";

  it.each<[WordMoveStops, string, string]>([
    ["current", "val^ name^ =^ get^(^x^)^", "^val ^name ^= ^get^(^x^)"],
    ["neighbor", "val ^name ^= ^get^(^x^)^", "^val^ name^ =^ get^(^x^)"],
    ["start", "val ^name ^= ^get^(^x^)^", "^val ^name ^= ^get^(^x^)"],
    ["end", "val^ name^ =^ get^(^x^)^", "^val^ name^ =^ get^(^x^)"],
    ["both", "val^ ^name^ ^=^ ^get^(^x^)^", "^val^ ^name^ ^=^ ^get^(^x^)"],
  ])("%s", (stops, right, left) => {
    expect(stopsOf(line, "right", stops)).toBe(right);
    expect(stopsOf(line, "left", stops)).toBe(left);
  });

  it.each<[WordMoveStops, string, string]>([
    ["current", "get^HTML^Name^ snake_^case^", "^get^HTML^Name ^snake_^case"],
    ["neighbor", "get^HTML^Name ^snake_^case^", "^get^HTML^Name^ snake_^case"],
    ["start", "get^HTML^Name ^snake_^case^", "^get^HTML^Name ^snake_^case"],
    ["end", "get^HTML^Name^ snake_^case^", "^get^HTML^Name^ snake_^case"],
    ["both", "get^HTML^Name^ ^snake_^case^", "^get^HTML^Name^ ^snake_^case"],
  ])("%s, with CamelHumps words", (stops, right, left) => {
    expect(stopsOf("getHTMLName snake_case", "right", stops, true)).toBe(right);
    expect(stopsOf("getHTMLName snake_case", "left", stops, true)).toBe(left);
  });

  it("goes through line breaks as before, except that CamelHumps stops at them", () => {
    expect(stopsOf("a b \n\n  c d", "right", "start")).toBe("a ^b \n\n  ^c ^d^");
    expect(stopsOf("a b \n\n  c d", "left", "end")).toBe("^a^ b^ \n\n  c^ d");
    expect(stopsOf("a b \n\n  c d", "right", "start", true)).toBe("a ^b ^\n^\n^  ^c ^d^");
  });

  it("reaches the ends of the text over trailing whitespace and never splits a surrogate pair", () => {
    expect(stopsOf("  a  ", "right", "start")).toBe("  ^a  ^");
    expect(stopsOf("  a  ", "left", "end")).toBe("^  a^  ");
    expect(stopsOf("", "right", "both")).toBe("");
    expect(stopsOf("𠮷野 😀 b", "right", "start")).toBe("𠮷野 ^😀 ^b^");
    expect(stopsOf("𠮷野 😀 b", "left", "end", true)).toBe("^𠮷野^ 😀^ b");
  });

  it("starts from inside a word or whitespace", () => {
    const view = make("foo   bar", EditorSelection.single(1));
    moveByWord("right", false, { camelHumps: false, stops: "start" })(view);
    expect(view.state.selection.main.head).toBe(6);
    view.dispatch({ selection: { anchor: 4 } });
    moveByWord("left", false, { camelHumps: false, stops: "end" })(view);
    expect(view.state.selection.main.head).toBe(3);
  });

  it("moves every caret, extends from the anchor and leaves a selection at its edge", () => {
    const carets = EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(8)]);
    const view = make("foo bar\nbaz qux", carets);
    const mode = { camelHumps: false, stops: "start" } as const;
    moveByWord("right", true, mode)(view);
    expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [0, 4],
      [8, 12],
    ]);
    moveByWord("right", false, mode)(view);
    expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [4, 4],
      [12, 12],
    ]);
  });

  it("extends through right-to-left text", () => {
    const view = make("abc אבג def");
    const extend = moveByWord("right", true, { camelHumps: false, stops: "end" });
    for (let i = 0; i < 6; i++) extend(view);
    expect([view.state.selection.main.anchor, view.state.selection.main.head]).toEqual([0, 11]);
  });

  it("extends an undirectional selection on the side it moves to", () => {
    const view = make("foo bar baz", EditorSelection.create([EditorSelection.undirectionalRange(4, 7)]));
    moveByWord("left", true, { camelHumps: false, stops: "both" })(view);
    expect([view.state.selection.main.anchor, view.state.selection.main.head]).toEqual([7, 3]);
  });

  it("applies to the word moves in Different CamelHumps Mode, not to the deletes", () => {
    const view = make("fooBar baz");
    inDifferentHumpsMode("right", { camelHumps: true, stops: "start" })(view);
    expect(view.state.selection.main.head).toBe(7);
    view.dispatch({ selection: { anchor: 0 } });
    inDifferentHumpsMode("deleteToEnd", { camelHumps: true, stops: "start" })(view);
    expect(view.state.doc.toString()).toBe(" baz");
  });

  it("keeps CodeMirror's moves by default", () => {
    const mode = { camelHumps: false, stops: "current" } as const;
    expect(moveByWord("left", false, mode)).toBe(cursorGroupLeft);
    expect(moveByWord("right", false, mode)).toBe(cursorGroupRight);
    expect(validateEditorExtras({}).general.wordMoveStops).toBe("current");
    expect(validateEditorExtras({ general: { wordMoveStops: "nope" } }).general.wordMoveStops).toBe("current");
  });

  it("binds the arrow keys to the chosen stops", () => {
    const press = (editor: object, shiftKey = false) => {
      const prefs = validateEditorExtras(editor);
      const view = make(
        "fooBar baz",
        undefined,
        prefsExtension({ prefs, path: "/p/a.txt", showWhitespace: false, hardWrapAt: 120, readOnly: false }),
      );
      const event = new KeyboardEvent("keydown", { key: "ArrowRight", ctrlKey: true, shiftKey });
      const handled = runScopeHandlers(view, event, "editor");
      const { anchor, head } = view.state.selection.main;
      return [handled, anchor, head];
    };
    expect(press({})).toEqual([false, 0, 0]); // left to CodeMirror's own binding
    expect(press({ general: { wordMoveStops: "start" } })).toEqual([true, 7, 7]);
    expect(press({ general: { wordMoveStops: "start" } }, true)).toEqual([true, 0, 7]);
    expect(press({ smartKeys: { camelHumps: true } })).toEqual([true, 3, 3]);
  });

  it.each([
    ["Ctrl+Delete deletes a hump", { key: "Delete", ctrlKey: true }, 0, "Bar baz"],
    ["Ctrl+Backspace deletes a hump", { key: "Backspace", ctrlKey: true }, 6, "foo baz"],
    ["Alt+Delete is left to the IDE keymap", { key: "Delete", altKey: true }, 0, "fooBar baz"],
  ])("with CamelHumps on Windows and Linux, %s", (_, key, caret, after) => {
    const prefs = validateEditorExtras({ smartKeys: { camelHumps: true } });
    const view = make("fooBar baz", EditorSelection.single(caret), [
      prefsExtension({ prefs, path: "/p/a.txt", showWhitespace: false, hardWrapAt: 120, readOnly: false }),
      keymap.of(defaultKeymap),
    ]);
    runScopeHandlers(view, new KeyboardEvent("keydown", key), "editor");
    expect(view.state.doc.toString()).toBe(after);
  });

  it("leaves Ctrl+Delete to the whole word without CamelHumps", () => {
    const prefs = validateEditorExtras({});
    const view = make("fooBar baz", undefined, [
      prefsExtension({ prefs, path: "/p/a.txt", showWhitespace: false, hardWrapAt: 120, readOnly: false }),
      keymap.of(defaultKeymap),
    ]);
    runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Delete", ctrlKey: true }), "editor");
    expect(view.state.doc.toString()).toBe(" baz");
  });
});
