import { history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { typedImeCommit } from "@/platform/ime";
import { imeSyllableSpaces, retypeImeCommit } from "./imeCommit";

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
});

function editor(doc: string, cursors: number[]): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(cursors.map((c) => EditorSelection.cursor(c))),
      extensions: [EditorState.allowMultipleSelections.of(true), history(), imeSyllableSpaces],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function composition(view: EditorView, type: string, data: string) {
  view.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
}

describe("typedImeCommit", () => {
  it("drops the syllable spaces of a commit that is the raw composition text", () => {
    expect(typedImeCommit("ni hao", "ni hao", false)).toBe("nihao");
    expect(typedImeCommit("con so le", "con so le", false)).toBe("console");
  });

  it("drops a ' the input method inserted between syllables, but not one the user typed", () => {
    // WeChat Input Method shows `ni'hao` for the five letters n-i-h-a-o (#9035).
    expect(typedImeCommit("ni'hao", "ni'hao", false)).toBe("nihao");
    expect(typedImeCommit("xi'an", "xi'an", true)).toBe("xi'an");
    expect(typedImeCommit("don't", "don't", true)).toBe("don't");
    expect(typedImeCommit("'a'", "'a'", false)).toBe("'a'");
  });

  it("keeps candidates and non-ASCII commits", () => {
    expect(typedImeCommit("你好", "ni hao", false)).toBe("你好");
    expect(typedImeCommit("nihao", "ni hao", false)).toBe("nihao");
    expect(typedImeCommit("に ほ", "に ほ", false)).toBe("に ほ");
  });

  it("keeps a Space the input method commits on its own", () => {
    // macOS Korean 2-Set commits a Space typed after Hangul as a one-character composition.
    expect(typedImeCommit(" ", " ", false)).toBe(" ");
    expect(typedImeCommit("  ", "  ", false)).toBe("  ");
  });
});

describe("editor IME commit", () => {
  it("rewrites a Pinyin input-source switch commit to the letters typed", () => {
    vi.useFakeTimers();
    const view = editor("x ni hao", [8]);
    composition(view, "compositionstart", "");
    composition(view, "compositionupdate", "ni hao");
    composition(view, "compositionend", "ni hao");
    vi.runAllTimers();
    expect(view.state.doc.toString()).toBe("x nihao");
    expect(view.state.selection.main.head).toBe(7);
  });

  it("drops the ' WeChat Input Method inserts, and keeps one typed during the composition", () => {
    vi.useFakeTimers();
    const view = editor("x ni'hao", [8]);
    composition(view, "compositionstart", "");
    composition(view, "compositionupdate", "ni'hao");
    composition(view, "compositionend", "ni'hao");
    vi.runAllTimers();
    expect(view.state.doc.toString()).toBe("x nihao");
    const typed = editor("x xi'an", [7]);
    composition(typed, "compositionstart", "");
    typed.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "'", code: "Quote", bubbles: true }));
    composition(typed, "compositionupdate", "xi'an");
    composition(typed, "compositionend", "xi'an");
    vi.runAllTimers();
    expect(typed.state.doc.toString()).toBe("x xi'an");
  });

  it("keeps a Space committed as a composition (macOS Korean IME)", () => {
    vi.useFakeTimers();
    const view = editor("안 ", [2]);
    composition(view, "compositionstart", "");
    composition(view, "compositionupdate", " ");
    composition(view, "compositionend", " ");
    vi.runAllTimers();
    expect(view.state.doc.toString()).toBe("안 ");
    expect(view.state.selection.main.head).toBe(2);
  });

  it("leaves a candidate commit alone", () => {
    vi.useFakeTimers();
    const view = editor("x 你好", [4]);
    composition(view, "compositionupdate", "ni hao");
    composition(view, "compositionend", "你好");
    vi.runAllTimers();
    expect(view.state.doc.toString()).toBe("x 你好");
  });

  it("fixes every cursor that took the commit and joins the composition's undo step", () => {
    const view = editor("", [0]);
    view.dispatch({ changes: { from: 0, insert: "ni hao\nni hao" }, userEvent: "input.type.compose" });
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(6), EditorSelection.cursor(13)]) });
    expect(retypeImeCommit(view, "ni hao", "nihao")).toBe(true);
    expect(view.state.doc.toString()).toBe("nihao\nnihao");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([5, 11]);
    undo(view);
    expect(view.state.doc.toString()).toBe("");
  });

  it("does nothing when the text before the cursor is no longer the commit", () => {
    const view = editor("ni ha", [5]);
    expect(retypeImeCommit(view, "ni hao", "nihao")).toBe(false);
    expect(view.state.doc.toString()).toBe("ni ha");
  });
});
