import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { writeClipboardText } from "@/platform/clipboard";
import { clearClipboardHistory, clipboardHistory, recordClipboard } from "../clipboardHistory";
import {
  cutLineBackward,
  cutToLineEnd,
  deleteToLogicalLineEnd,
  deleteToLogicalLineStart,
  hungryBackspace,
  killSelectedRegion,
  killToWordEnd,
  killToWordStart,
  saveToKillRing,
} from "./lineDeletion";
import { isStickySelection, stickySelectionField, toggleStickySelection } from "./stickySelection";

vi.mock("@/platform/clipboard", () => ({ writeClipboardText: vi.fn(async () => {}) }));

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  clearClipboardHistory();
  vi.mocked(writeClipboardText).mockClear();
});

/** `|` marks carets, `[`/`]` a selection (its head at `]`). */
function make(text: string, readOnly = false) {
  const ranges: ReturnType<typeof EditorSelection.cursor>[] = [];
  let doc = "";
  let anchor = -1;
  for (const ch of text) {
    if (ch === "|") ranges.push(EditorSelection.cursor(doc.length));
    else if (ch === "[") anchor = doc.length;
    else if (ch === "]") ranges.push(EditorSelection.range(anchor, doc.length));
    else doc += ch;
  }
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges),
      extensions: [
        stickySelectionField,
        EditorState.allowMultipleSelections.of(true),
        EditorState.readOnly.of(readOnly),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function show(view: EditorView): string {
  const { doc, selection } = view.state;
  let out = doc.toString();
  for (const r of [...selection.ranges].sort((a, b) => b.from - a.from))
    out = r.empty
      ? out.slice(0, r.head) + "|" + out.slice(r.head)
      : out.slice(0, r.from) + "[" + out.slice(r.from, r.to) + "]" + out.slice(r.to);
  return out;
}

const run = (command: (v: EditorView) => boolean, text: string) => {
  const v = make(text);
  command(v);
  return show(v);
};

describe("Delete to Line End", () => {
  it.each([
    ["the rest of the line", "ab|cd\nef", "ab|\nef"],
    ["the line break at the line end", "ab|\nef", "ab|ef"],
    ["blank rest and its line break", "ab|  \nef", "ab|ef"],
    ["blank rest of the last line", "ab|  ", "ab|"],
    ["nothing at the end of the text", "ab\nef|", "ab\nef|"],
    ["a selection as it is", "a[bc]d\nef", "a|d\nef"],
    ["from every caret, overlaps merged", "a|b|c\nd|e", "a|\nd|"],
    ["the document line, past a blank middle line", "x|\n\ny", "x|\ny"],
  ])("deletes %s", (_, text, expected) => {
    expect(run(deleteToLogicalLineEnd, text)).toBe(expected);
  });

  it("does nothing in a read-only editor", () => {
    const v = make("ab|cd", true);
    expect(deleteToLogicalLineEnd(v)).toBe(false);
    expect(show(v)).toBe("ab|cd");
  });
});

describe("Delete to Line Start", () => {
  it.each([
    ["the line up to the caret", "xy\nab|cd", "xy\n|cd"],
    ["the line break at the line start", "ab\n|cd", "ab|cd"],
    ["nothing at the start of the text", "|ab", "|ab"],
    ["a selection as it is", "a[bc]d", "a|d"],
    ["from every caret", "ab|c\nde|f", "|c\n|f"],
  ])("deletes %s", (_, text, expected) => {
    expect(run(deleteToLogicalLineStart, text)).toBe(expected);
  });

  it("does nothing in a read-only editor", () => {
    const v = make("ab|cd", true);
    expect(deleteToLogicalLineStart(v)).toBe(false);
    expect(show(v)).toBe("ab|cd");
  });
});

describe("Cut up to Line End", () => {
  it("cuts to the line end into the clipboard and Paste from History", () => {
    const v = make("a|bc\nd");
    expect(cutToLineEnd(v)).toBe(true);
    expect(show(v)).toBe("a|\nd");
    expect(writeClipboardText).toHaveBeenLastCalledWith("bc");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["bc"]);
  });

  it("collects repeated cuts at the same caret into one entry", () => {
    const v = make("a|bc\nd\ne");
    cutToLineEnd(v);
    cutToLineEnd(v);
    cutToLineEnd(v);
    expect(show(v)).toBe("a|\ne");
    expect(writeClipboardText).toHaveBeenLastCalledWith("bc\nd");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["bc\nd"]);
  });

  it("starts a new entry after an edit, a caret move or another copy", () => {
    const edited = make("a|b\nc");
    cutToLineEnd(edited);
    edited.dispatch(edited.state.replaceSelection("x"));
    cutToLineEnd(edited);
    expect(show(edited)).toBe("ax|c");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["\n", "b"]);

    clearClipboardHistory();
    const moved = make("a|b\ncd");
    cutToLineEnd(moved);
    moved.dispatch({ selection: { anchor: 3 } });
    cutToLineEnd(moved);
    expect(show(moved)).toBe("a\nc|");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["d", "b"]);

    clearClipboardHistory();
    const copied = make("a|b\nc");
    cutToLineEnd(copied);
    recordClipboard("other");
    cutToLineEnd(copied);
    expect(clipboardHistory().map((e) => e.text)).toEqual(["\n", "other", "b"]);
  });

  it("cuts from the caret, not the selection", () => {
    expect(run(cutToLineEnd, "x[ab]cd\ne")).toBe("xab|\ne");
    expect(writeClipboardText).toHaveBeenLastCalledWith("cd");
  });

  it("cuts from every caret into one entry, without collecting the next cut", () => {
    const v = make("a|b\nc|d\ne");
    cutToLineEnd(v);
    expect(show(v)).toBe("a|\nc|\ne");
    expect(writeClipboardText).toHaveBeenLastCalledWith("b\nd");
    cutToLineEnd(v);
    expect(show(v)).toBe("a|c|e");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["\n\n\n", "b\nd"]);
  });

  it("skips carets with nothing to cut, and collects only after a single caret", () => {
    const v = make("a|b\nc|");
    cutToLineEnd(v);
    expect(show(v)).toBe("a|\nc|");
    expect(writeClipboardText).toHaveBeenLastCalledWith("b");

    const sameLine = make("a|b|c\nd");
    cutToLineEnd(sameLine);
    cutToLineEnd(sameLine);
    expect(show(sameLine)).toBe("a|d");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["\n", "bc", "b"]);
  });

  it("leaves the clipboard alone with nothing to cut or in a read-only editor", () => {
    expect(run(cutToLineEnd, "ab|")).toBe("ab|");
    const v = make("a|b", true);
    expect(cutToLineEnd(v)).toBe(false);
    expect(show(v)).toBe("a|b");
    expect(writeClipboardText).not.toHaveBeenCalled();
    expect(clipboardHistory()).toEqual([]);
  });
});

describe("Cut Line Backward", () => {
  it.each([
    ["from offset zero on the first line", "ab|cd\nef", "|cd\nef", "ab"],
    ["from the previous document line's start", "xy\nab|cd", "|cd", "xy\nab"],
    ["including the line break at a line start", "xy\n|cd", "|cd", "xy\n"],
    ["from a blank previous line", "xy\n\n|cd", "xy\n|cd", "\n"],
  ])("cuts %s into the clipboard and history", (_, text, after, cut) => {
    expect(run(cutLineBackward, text)).toBe(after);
    expect(writeClipboardText).toHaveBeenLastCalledWith(cut);
    expect(clipboardHistory().map((e) => e.text)).toEqual([cut]);
  });

  it("cuts from the primary caret, not its selection", () => {
    expect(run(cutLineBackward, "x[ab]cd\nef")).toBe("|cd\nef");
    expect(writeClipboardText).toHaveBeenLastCalledWith("xab");
  });

  it("ignores additional carets", () => {
    const v = make("a|bc\nde|fg");
    cutLineBackward(v);
    expect(show(v)).toBe("|bc\ndefg");
    expect(writeClipboardText).toHaveBeenLastCalledWith("a");
  });

  it("prepends repeated backward cuts at the resulting caret to the existing entry", () => {
    const v = make("first\nsecond\nthird| tail\nlast");
    cutLineBackward(v);
    expect(show(v)).toBe("first\n| tail\nlast");
    expect(writeClipboardText).toHaveBeenLastCalledWith("second\nthird");
    cutLineBackward(v);
    expect(show(v)).toBe("| tail\nlast");
    expect(writeClipboardText).toHaveBeenLastCalledWith("first\nsecond\nthird");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["first\nsecond\nthird"]);
  });

  it("starts a new entry after an edit, a caret move or another copy", () => {
    const edited = make("a|b\nc");
    cutLineBackward(edited);
    edited.dispatch(edited.state.replaceSelection("x"));
    cutLineBackward(edited);
    expect(clipboardHistory().map((e) => e.text)).toEqual(["x", "a"]);

    clearClipboardHistory();
    const moved = make("a|b\ncd");
    cutLineBackward(moved);
    moved.dispatch({ selection: { anchor: 3 } });
    cutLineBackward(moved);
    expect(clipboardHistory().map((e) => e.text)).toEqual(["b\nc", "a"]);

    clearClipboardHistory();
    const copied = make("top\nfirst\nab|cd");
    cutLineBackward(copied);
    recordClipboard("other");
    cutLineBackward(copied);
    expect(clipboardHistory().map((e) => e.text)).toEqual(["top\n", "other", "first\nab"]);
  });

  it("leaves the document and clipboard alone at offset zero", () => {
    const v = make("|ab");
    expect(cutLineBackward(v)).toBe(true);
    expect(show(v)).toBe("|ab");
    expect(writeClipboardText).not.toHaveBeenCalled();
    expect(clipboardHistory()).toEqual([]);
  });

  it("does nothing in a read-only editor", () => {
    const v = make("ab|cd", true);
    expect(cutLineBackward(v)).toBe(false);
    expect(show(v)).toBe("ab|cd");
    expect(writeClipboardText).not.toHaveBeenCalled();
    expect(clipboardHistory()).toEqual([]);
  });
});

describe("Kill to Word Start / End", () => {
  it.each([
    ["the word before the caret", "foo bar|", false, "foo |", "bar"],
    ["the rest of the word", "foo ba|r", false, "foo |r", "ba"],
    ["whitespace and the word before it", "foo  |bar", false, "|bar", "foo  "],
    ["across line breaks and blank lines", "foo\n  \n|bar", false, "|bar", "foo\n  \n"],
    ["a punctuation run", "a.b?.|c", false, "a.b|c", "?."],
    ["the whole identifier without CamelHumps", "x fooBar|", false, "x |", "fooBar"],
    ["one hump with CamelHumps", "x fooBar|", true, "x foo|", "Bar"],
    ["a snake_case hump with CamelHumps", "x foo_bar|", true, "x foo_|", "bar"],
    ["a word with a combining mark", "un cafe\u0301s|", false, "un |", "cafe\u0301s"],
  ])("Kill to Word Start cuts %s", (_, text, camelHumps, after, cut) => {
    expect(run(killToWordStart(camelHumps), text)).toBe(after);
    expect(writeClipboardText).toHaveBeenLastCalledWith(cut);
  });

  it.each([
    ["the word after the caret", "|foo bar", false, "| bar", "foo"],
    ["the rest of the word", "f|oo bar", false, "f| bar", "oo"],
    ["whitespace and the word after it", "foo|  bar.", false, "foo|.", "  bar"],
    ["across line breaks and blank lines", "foo|\n\n  bar x", false, "foo| x", "\n\n  bar"],
    ["the whitespace left at the end of the text", "foo|\n  \n", false, "foo|", "\n  \n"],
    ["the whole identifier without CamelHumps", "|fooBar x", false, "| x", "fooBar"],
    ["one hump with CamelHumps", "|fooBar x", true, "|Bar x", "foo"],
  ])("Kill to Word End cuts %s", (_, text, camelHumps, after, cut) => {
    expect(run(killToWordEnd(camelHumps), text)).toBe(after);
    expect(writeClipboardText).toHaveBeenLastCalledWith(cut);
  });

  it("cuts from the caret, not the selection, and from every caret", () => {
    expect(run(killToWordStart(false), "a [b]c d")).toBe("a |c d");
    expect(writeClipboardText).toHaveBeenLastCalledWith("b");
    expect(run(killToWordEnd(false), "a| b\nc| d")).toBe("a|\nc|");
    expect(writeClipboardText).toHaveBeenLastCalledWith(" b\n d");
  });

  it("collects repeated kills at the same caret: forward ones after, backward ones before", () => {
    const v = make("one two| three four");
    killToWordStart(false)(v);
    killToWordStart(false)(v);
    expect(show(v)).toBe("| three four");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["one two"]);
    killToWordEnd(false)(v);
    cutToLineEnd(v);
    expect(show(v)).toBe("|");
    expect(writeClipboardText).toHaveBeenLastCalledWith("one two three four");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["one two three four"]);
  });

  it("starts a new entry after a caret move", () => {
    const v = make("ab cd|");
    killToWordStart(false)(v);
    v.dispatch({ selection: { anchor: 0 } });
    killToWordEnd(false)(v);
    expect(show(v)).toBe("| ");
    expect(clipboardHistory().map((e) => e.text)).toEqual(["ab", "cd"]);
  });

  it("leaves the clipboard alone with nothing to cut or in a read-only editor", () => {
    expect(run(killToWordStart(false), "  \n|ab")).toBe("|ab");
    vi.mocked(writeClipboardText).mockClear();
    clearClipboardHistory();
    expect(run(killToWordStart(false), "|ab")).toBe("|ab");
    expect(run(killToWordEnd(true), "ab|")).toBe("ab|");
    const v = make("a|b", true);
    expect(killToWordStart(false)(v)).toBe(false);
    expect(killToWordEnd(false)(v)).toBe(false);
    expect(show(v)).toBe("a|b");
    expect(writeClipboardText).not.toHaveBeenCalled();
    expect(clipboardHistory()).toEqual([]);
  });
});

describe("Kill Selected Region / Save to Kill Ring", () => {
  const history = () => clipboardHistory().map((e) => e.text);

  it("cuts the selection, lines and all", () => {
    expect(run(killSelectedRegion, "a[b\nc]d")).toBe("a|d");
    expect(writeClipboardText).toHaveBeenLastCalledWith("b\nc");
    expect(history()).toEqual(["b\nc"]);
  });

  it("copies the selection and keeps it", () => {
    expect(run(saveToKillRing, "a[b\nc]d")).toBe("a[b\nc]d");
    expect(writeClipboardText).toHaveBeenLastCalledWith("b\nc");
    expect(history()).toEqual(["b\nc"]);
  });

  it.each([
    ["Kill Selected Region", killSelectedRegion, "a|\nd|"],
    ["Save to Kill Ring", saveToKillRing, "a[b]\nd[e]"],
  ])("%s takes every selection as one entry", (_, command, after) => {
    expect(run(command, "a[b]\nd[e]")).toBe(after);
    expect(history()).toEqual(["b\ne"]);
  });

  it("leaves a caret beside a selection where it is", () => {
    expect(run(killSelectedRegion, "a[b]c\nd|e")).toBe("a|c\nd|e");
    expect(history()).toEqual(["b"]);
  });

  it.each([
    ["Kill Selected Region", killSelectedRegion],
    ["Save to Kill Ring", saveToKillRing],
  ])("%s does nothing without a selection, and keeps the key", (_, command) => {
    const v = make("ab|c\nd");
    expect(command(v)).toBe(true);
    expect(show(v)).toBe("ab|c\nd");
    expect(writeClipboardText).not.toHaveBeenCalled();
    expect(history()).toEqual([]);
  });

  it("in a read-only editor copies but doesn't cut", () => {
    const v = make("a[b]c", true);
    expect(killSelectedRegion(v)).toBe(false);
    expect(history()).toEqual([]);
    saveToKillRing(v);
    expect(show(v)).toBe("a[b]c");
    expect(history()).toEqual(["b"]);
  });

  it("collects the kills that follow at the same caret", () => {
    const v = make("one [two] three four");
    killSelectedRegion(v);
    killToWordEnd(false)(v);
    killToWordStart(false)(v);
    expect(show(v)).toBe("| four");
    expect(history()).toEqual(["one two three"]);
  });

  it("starts a new entry: selecting text ends the kills before it", () => {
    const v = make("one| two");
    killToWordStart(false)(v);
    v.dispatch({ selection: { anchor: 4, head: 0 } });
    killSelectedRegion(v);
    expect(show(v)).toBe("|");
    expect(history()).toEqual([" two", "one"]);
  });

  it("doesn't add a later kill to a saved selection", () => {
    const v = make("[ab] cd");
    saveToKillRing(v);
    killToWordEnd(false)(v);
    expect(show(v)).toBe("ab|");
    expect(history()).toEqual([" cd", "ab"]);
  });

  it("ends the kills before a save, even when the saved text is the same", () => {
    const v = make("[ab] ab");
    killSelectedRegion(v);
    v.dispatch({ selection: { anchor: 1, head: 3 } });
    saveToKillRing(v);
    v.dispatch({ selection: { anchor: 0 } });
    killToWordEnd(false)(v);
    expect(show(v)).toBe("|");
    expect(history()).toEqual([" ab", "ab"]);
  });

  it.each([
    ["Kill Selected Region", killSelectedRegion, "| cd"],
    ["Save to Kill Ring", saveToKillRing, "ab| cd"],
  ])("%s ends sticky selection", (_, command, after) => {
    const v = make("|ab cd");
    toggleStickySelection(v);
    v.dispatch({ selection: { anchor: 2 } });
    expect(show(v)).toBe("[ab] cd");
    command(v);
    expect(isStickySelection(v.state)).toBe(false);
    expect(show(v)).toBe(after);
    expect(history()).toEqual(["ab"]);
  });
});

describe("Hungry Backspace", () => {
  it.each([
    ["the spaces before the caret", "ab   |cd", "ab|cd"],
    ["tabs, blank lines and line breaks too", "ab\n\t\n  |cd", "ab|cd"],
    ["whitespace up to the start of the text", " \n\t|x", "|x"],
    ["only before the caret", "a |  b", "a|  b"],
    ["one character after anything else", "ab|cd", "a|cd"],
    ["a whole surrogate pair", "a\u{1F600}|b", "a|b"],
    ["an empty bracket pair, like Backspace", "f(|)", "f|"],
    ["a selection as it is", "a[b ]c", "a|c"],
    ["nothing at the start of the text", "|ab", "|ab"],
    ["whitespace or a character at each caret", "a  |b|\n  |c", "a|c"],
    ["one run shared by two carets", "a  |  |b", "a|b"],
    ["a selection beside a caret after whitespace", "[ab]  |c", "|c"],
  ])("deletes %s", (_, text, expected) => {
    expect(run(hungryBackspace, text)).toBe(expected);
  });

  it("does nothing in a read-only editor", () => {
    const v = make("ab  |cd", true);
    expect(hungryBackspace(v)).toBe(false);
    expect(show(v)).toBe("ab  |cd");
  });
});
