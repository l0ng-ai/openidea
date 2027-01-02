import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, insertNewlineAndIndent, redo, selectCharLeft, undo } from "@codemirror/commands";
import {
  codeFolding,
  foldEffect,
  indentOnInput,
  indentService,
  indentUnit,
  ensureSyntaxTree,
} from "@codemirror/language";
import {
  addCaretsToLineEnds,
  commentLine,
  completeStatement,
  cycleCase,
  cycleCaseText,
  deleteLine,
  duplicateEntireLines,
  joinLines,
  selectLineAtCaret,
  startNewLine,
  startNewLineBefore,
  swapSelectionBoundaries,
  toggleCase,
  transpose,
  unselectOccurrence,
  toggleCaseText,
} from "./editing";
import { parsedState } from "@/test/parsedState";
import { batchLanguage, commentTokens, findLanguageDescription, loadSupport } from "./languages";
import { toggleCaret } from "./multiCaret";
import { restructuredtextLanguage } from "./restructuredtext";
import { commentBlock, enterInLineComment, lineCommentStyle } from "./comments";
import { languages } from "@codemirror/language-data";
import { java } from "@codemirror/lang-java";
import { javascript as javascriptLanguage } from "@codemirror/lang-javascript";

/** Brace languages in miniature: one unit deeper after a line ending in `{`. */
const javascript = () =>
  indentService.of((cx, pos) => {
    const line = cx.lineAt(pos, -1);
    const base = /^ */.exec(line.text)![0].length;
    const before = line.text.slice(0, pos - line.from).trimEnd();
    return before.endsWith("{") ? base + 2 : base;
  });

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `|` marks carets, `[`/`]` a selection. */
function make(text: string, extensions: Extension = []) {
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
    state: parsedState({
      doc,
      selection: EditorSelection.create(ranges.length ? ranges : [EditorSelection.cursor(0)]),
      extensions: [EditorState.allowMultipleSelections.of(true), extensions, indentUnit.of("  ")],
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

describe("start new line", () => {
  it("opens an indented line below, wherever the caret is", () => {
    const v = make("function f() {\n  let a| = 1;\n}", javascript());
    startNewLine(v);
    expect(show(v)).toBe("function f() {\n  let a = 1;\n  |\n}");
  });

  it("indents after a block opener", () => {
    const v = make("if (x) {|", javascript());
    startNewLine(v);
    expect(show(v)).toBe("if (x) {\n  |");
  });

  it("opens a line above, keeping the indent", () => {
    const v = make("a\n  b|c\n");
    startNewLineBefore(v);
    expect(show(v)).toBe("a\n  |\n  bc\n");
  });

  it("opens a line above the first line", () => {
    const v = make("  x|y");
    startNewLineBefore(v);
    expect(show(v)).toBe("  |\n  xy");
  });
});

describe("delete line", () => {
  it("puts the caret back where the deletion left it on Redo", () => {
    const v = make("class A {\n    void m() {\n        int count = 1;|\n        print(count);\n    }\n}\n", history());
    deleteLine(v);
    const after = show(v);
    undo(v);
    expect(show(v)).toBe("class A {\n    void m() {\n        int count = 1;|\n        print(count);\n    }\n}\n");
    redo(v);
    expect(show(v)).toBe(after);
    expect(v.state.doc.toString()).not.toContain("count = 1");
  });

  it.each([
    ["downwards", "a1\nb1\nc1\nd1\ne1\nf1", 4, 10],
    ["upwards", "a1\nb1\nc1\nd1\ne1\nf1", 10, 4],
    ["upwards from a longer line", "a1\nb1\nc1\nd1 long\ne1\nf1", 16, 4],
  ])("moves the caret to the line after lines selected %s, in its column", (_name, doc, anchor, head) => {
    const v = make(doc);
    v.dispatch({ selection: { anchor, head } });
    deleteLine(v);
    expect(show(v)).toBe("a1\ne|1\nf1");
  });

  it("moves the caret to the line after lines selected with their last line break", () => {
    for (const [anchor, head] of [
      [3, 9],
      [9, 3],
    ] as const) {
      const v = make("a1\nb1\nc1\nd1\ne1");
      v.dispatch({ selection: { anchor, head } });
      deleteLine(v);
      expect(show(v)).toBe("a1\n|d1\ne1");
    }
  });

  it("moves the caret to the last line left when the selected lines end the file", () => {
    for (const [anchor, head] of [
      [4, 7],
      [7, 4],
    ] as const) {
      const v = make("a1\nb1\nc1");
      v.dispatch({ selection: { anchor, head } });
      deleteLine(v);
      expect(show(v)).toBe("a|1");
    }
  });

  it("keeps the column in lines indented with tabs", () => {
    const v = make("a\n\tb\n\tc\n        d");
    v.dispatch({ selection: { anchor: 7, head: 3 } });
    deleteLine(v);
    expect(show(v)).toBe(`a\n${" ".repeat(v.state.tabSize)}|${" ".repeat(8 - v.state.tabSize)}d`);
  });
});

describe("join lines", () => {
  it("joins the next line with one space, dropping its indent", () => {
    const v = make("let a =| \n    1;\n");
    joinLines(v);
    expect(show(v)).toBe("let a =| 1;\n");
  });

  it("joins every selected line", () => {
    const v = make("[a\n  b\n  c]\nd");
    joinLines(v);
    expect(v.state.doc.toString()).toBe("a b c\nd");
  });

  it("merges consecutive line comments and keeps brackets tight", () => {
    expect(
      (() => {
        const v = make("// one|\n// two");
        joinLines(v);
        return v.state.doc.toString();
      })(),
    ).toBe("// one two");
    expect(
      (() => {
        const v = make("f(|\n  x\n)");
        joinLines(v);
        joinLines(v);
        return v.state.doc.toString();
      })(),
    ).toBe("f(x)");
  });

  it("does nothing on the last line", () => {
    const v = make("a|");
    joinLines(v);
    expect(show(v)).toBe("a|");
  });
});

describe("join lines after an end-of-line comment", async () => {
  const load = async (name: string) => (await loadSupport(languages.find((l) => l.name === name)!))!;
  const [ts, python, sql, lua, ruby, markdown, cpp, php] = await Promise.all([
    load("TypeScript"),
    load("Python"),
    load("SQL"),
    load("Lua"),
    load("Ruby"),
    load("Markdown"),
    load("C++"),
    load("PHP"),
  ]);
  // Ruby's block comment comes from its language definition, as in the editor.
  const rubyDefinition = commentTokens({
    id: "ruby",
    name: "Ruby",
    extensions: ["rb"],
    uiMode: "Ruby",
    lineComment: "#",
    blockComment: ["=begin", "=end"],
    indent: null,
  });
  const joined = (text: string, ext: Extension) => {
    const v = make(text, ext);
    joinLines(v);
    return show(v);
  };

  it.each([
    ["Java", java(), "  |int a = 1; // first\n  int b = 2;", "  int a = 1; /* first */| int b = 2;"],
    ["TypeScript", ts, "|const a = 1; // first\nconst b = 2;", "const a = 1; /* first */| const b = 2;"],
    ["SQL", sql, "|select 1; -- first\nselect 2;", "select 1; /* first */| select 2;"],
  ])("%s: the comment becomes a block comment and the joined line stays code", (_name, ext, text, expected) => {
    expect(joined(text, ext)).toBe(expected);
  });

  it.each([
    ["Python", python, "|x = 1  # first\ny = 2", "x = 1| y = 2  # first"],
    ["Ruby", [ruby, rubyDefinition], "|x = 1 # first\ny = 2", "x = 1| y = 2 # first"],
    // Its mode's block comment closes with `]]--`, which would start a line comment.
    ["Lua", lua, "|x = 1 -- first\ny = 2", "x = 1| y = 2 -- first"],
  ])("%s: without a block comment that fits in a line, the comment moves to the end", (_name, ext, text, expected) => {
    expect(joined(text, ext)).toBe(expected);
  });

  it("does the same for a line that is only a comment", () => {
    expect(joined("  |// note\n  int b = 2;", java())).toBe("  /* note */| int b = 2;");
    expect(joined("|# note\nx = 1", python)).toBe("|x = 1 # note");
  });

  it("keeps comment tokens in the text from ending the block comment early", () => {
    expect(joined("|a(); // x */ y /* z\nb();", ts)).toBe("a(); /* x * / y / * z */| b();");
  });

  it("still merges a line comment into the comment above it", () => {
    expect(joined("|a(); // one\n// two", ts)).toBe("a(); // one| two");
    expect(joined("|x = 1  # one\n# two", python)).toBe("x = 1  # one| two");
    expect(joined("|-- one\n-- two", sql)).toBe("-- one| two");
    // `#` is PHP's second line comment token.
    expect(joined("<?php\n|$a = 1; # one\n# two", php)).toBe("<?php\n$a = 1; # one| two");
  });

  it("handles every comment of a selection", () => {
    expect(joined("[a(); // one\nb(); // two\nc();]", ts)).toBe("[a(); /* one */ b(); /* two */ c();]");
    expect(joined("[b(); // two\n// three\nc();]", ts)).toBe("[b(); /* two */ /* three */ c();]");
    expect(joined("[x = 1  # one\ny = 2  # two\nz = 3]", python)).toBe("[x = 1 y = 2 z = 3  # one  # two]");
    // The last line's own comment stays where it is; the moved ones follow it.
    expect(joined("[x = 1  # one\ny = 2  # two]", python)).toBe("[x = 1 y = 2  # two  # one]");
  });

  it.each([
    ["a Markdown issue reference", markdown, "|Fixed in #123 and\n#456 too", "Fixed in #123 and| #456 too"],
    ["a C preprocessor directive", cpp, "|#define A 1\n#define B 2", "#define A 1| #define B 2"],
    ["a string with a hash", python, '|label = "Item #"\n# note', 'label = "Item #"| # note'],
    ["a string with dashes", sql, "|select 'a -- b';\n-- note", "select 'a -- b';| -- note"],
    ["a string with slashes", ts, '|const sep = " // ";\n// note', 'const sep = " // ";| // note'],
    ["a block comment", ts, "|a(); /* one */\n// two", "a(); /* one */| // two"],
  ])("keeps the next line's marker when only %s precedes it", (_name, ext, text, expected) => {
    expect(joined(text, ext)).toBe(expected);
  });
});

describe("duplicate entire lines", () => {
  it("copies the whole lines a selection touches below them and selects the copy", () => {
    const v = make("a[b\nc]d\ne");
    duplicateEntireLines(v);
    expect(show(v)).toBe("ab\ncd\na[b\nc]d\ne");
  });

  it("copies the caret's line without a selection", () => {
    const v = make("a|b\nc");
    duplicateEntireLines(v);
    expect(show(v)).toBe("ab\na|b\nc");
  });

  it("leaves out the line where a selection ends at its start", () => {
    const v = make("[ab\n]cd");
    duplicateEntireLines(v);
    expect(show(v)).toBe("ab\n[ab\n]cd");
  });

  it("copies a line once for several carets on it, and each caret's line otherwise", () => {
    const one = make("a|b|c");
    duplicateEntireLines(one);
    expect(show(one)).toBe("abc\na|b|c");
    const two = make("a|\nb\nc|");
    duplicateEntireLines(two);
    expect(show(two)).toBe("a\na|\nb\nc\nc|");
  });

  it("does nothing in a read-only editor", () => {
    const v = make("a[b]", EditorState.readOnly.of(true));
    expect(duplicateEntireLines(v)).toBe(false);
    expect(show(v)).toBe("a[b]");
  });
});

describe("toggle case", () => {
  it("lower-cases text with any upper-case letter, upper-cases the rest", () => {
    const v = make("[fooBar]");
    toggleCase(v);
    expect(v.state.doc.toString()).toBe("foobar");
    toggleCase(v);
    expect(v.state.doc.toString()).toBe("FOOBAR");
  });

  it("ignores the hex digits of escapes when choosing the direction (#10293)", () => {
    for (const escape of ["\\u00AF", "\\xFF"]) {
      const v = make(`"abc${escape}"`, javascriptLanguage());
      v.dispatch({ selection: EditorSelection.range(0, v.state.doc.length) });
      ensureSyntaxTree(v.state, v.state.doc.length);
      toggleCase(v);
      expect(v.state.doc.toString()).toBe(`"ABC${escape}"`);
      toggleCase(v);
      expect(v.state.doc.toString()).toBe(`"abc${escape}"`);
    }
  });

  it("keeps the full selection when case conversion changes its length", () => {
    const v = make("one [straße] two");
    toggleCase(v);
    expect(show(v)).toBe("one [STRASSE] two");
    toggleCase(v);
    expect(show(v)).toBe("one [strasse] two");
  });

  it("preserves a backward selection when the replacement grows", () => {
    const v = make("straße");
    v.dispatch({ selection: EditorSelection.range(6, 0) });
    toggleCase(v);
    expect(v.state.selection.main.anchor).toBe(7);
    expect(v.state.selection.main.head).toBe(0);
  });

  it("selects the word at the caret without a selection", () => {
    const v = make("one tw|o three");
    toggleCase(v);
    expect(show(v)).toBe("one [TWO] three");
  });

  it("returns false without changing the editor state when there is no word at the caret", () => {
    const v = make("one | two");
    const before = v.state;
    expect(toggleCase(v)).toBe(false);
    expect(v.state).toBe(before);
  });

  it("toggles a word just once for multiple carets and maps the other selections", () => {
    const v = make("s|tr|aße w|orld", history());
    toggleCase(v);
    expect(show(v)).toBe("[STRASSE] [WORLD]");
    expect(undo(v)).toBe(true);
    expect(show(v)).toBe("s|tr|aße w|orld");
  });

  it("decides once for all carets", () => {
    const v = make("[abc] [Def]");
    toggleCase(v);
    expect(v.state.doc.toString()).toBe("abc def");
  });

  it("toggles the union when a caret's word overlaps a selection", () => {
    const v = make("h|e[llo wo]rld", history());
    toggleCase(v);
    expect(show(v)).toBe("[HELLO WO]rld");
    expect(undo(v)).toBe(true);
    expect(show(v)).toBe("h|e[llo wo]rld");
  });
});

describe("cycle case", () => {
  it("changes the case of a text field's text like the editor's", () => {
    expect(toggleCaseText("exampleUserName")).toBe("exampleusername");
    expect(toggleCaseText("example")).toBe("EXAMPLE");
    expect(cycleCaseText("exampleUserName")).toBe("ExampleUserName");
    expect(cycleCaseText("  example_user_name ")).toBe("  EXAMPLE_USER_NAME ");
    expect(cycleCaseText("  ")).toBeNull();
    expect(cycleCaseText("cafe\u0301Name")).toBe("Cafe\u0301Name");
  });

  it("cycles the identifier at the caret and keeps it selected", () => {
    const v = make("int myVar|Name = 1;");
    cycleCase(v);
    expect(show(v)).toBe("int [MyVarName] = 1;");
    cycleCase(v);
    expect(show(v)).toBe("int [my_var_name] = 1;");
  });

  it("cycles an identifier with supplementary-plane letters as a whole", () => {
    const v = make("𠮷my|Var = 1;");
    cycleCase(v);
    expect(show(v)).toBe("[𠮷my_var] = 1;");
  });

  it("cycles an identifier with a combining mark as a whole", () => {
    const v = make("cafe\u0301My|Var = 1;");
    cycleCase(v);
    expect(show(v)).toBe("[Cafe\u0301MyVar] = 1;");
  });

  it("cycles the identifier the caret just left", () => {
    const v = make("let my_var| = 1;");
    cycleCase(v);
    expect(show(v)).toBe("let [MY_VAR] = 1;");
  });

  it("converts the selection", () => {
    const v = make("const [SOME_VALUE] = 1;");
    cycleCase(v);
    expect(show(v)).toBe("const [some-value] = 1;");
  });

  it("takes a kebab-case name at the caret whole", () => {
    const v = make("<div data-some-|attribute>");
    cycleCase(v);
    expect(show(v)).toBe("<div [dataSomeAttribute]>");
  });

  it("leaves a subtraction alone", () => {
    const v = make("let n = a - b|;");
    cycleCase(v);
    expect(show(v)).toBe("let n = a - [B];");
  });

  it("cycles an identifier only once when two carets share it", () => {
    const v = make("f|oo|_bar a|-name");
    cycleCase(v);
    expect(show(v)).toBe("[FOO_BAR] [aName]");
  });

  it("cycles an identifier once when a selection is inside a caret's identifier", () => {
    const v = make("[fo]o_b|ar");
    cycleCase(v);
    expect(show(v)).toBe("[FOO_BAR]");
  });

  it("moves each caret to the next style", () => {
    const v = make("[fooBar] [foo_bar]");
    cycleCase(v);
    expect(show(v)).toBe("[FooBar] [FOO_BAR]");
  });

  it("keeps what surrounds a converted selection", () => {
    const v = make("x = [ user name ] + 1;");
    cycleCase(v);
    expect(show(v)).toBe("x = [ userName ] + 1;");
  });

  it("does nothing where there is no identifier to convert", () => {
    const v = make("let a = 2|0;");
    expect(cycleCase(v)).toBe(false);
    expect(show(v)).toBe("let a = 2|0;");
  });
});

describe("transpose", () => {
  it("swaps the code points around a caret and moves it after the pair", () => {
    const v = make("ab|cd");
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe("acb|d");
    expect(v.state.selection.main.head).toBe(3);
  });

  it("swaps the last two code points at EOL without moving the caret", () => {
    const v = make("abc|");
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe("acb|");
    expect(v.state.selection.main.head).toBe(3);
  });

  it("does nothing at the start of the document", () => {
    const v = make("|abc");
    expect(transpose(v)).toBe(false);
    expect(show(v)).toBe("|abc");
  });

  it("swaps across the preceding line break when the caret starts a line", () => {
    const v = make("a\n|b");
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe("ab\n|");
    expect(v.state.selection.main.head).toBe(3);
  });

  it("swaps a one-character line's text with its line break at EOL", () => {
    const v = make("a\nx|");
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe("ax\n|");
    expect(v.state.selection.main.head).toBe(3);
  });

  it("does nothing on a one-character first line at EOL", () => {
    const v = make("x|");
    expect(transpose(v)).toBe(false);
    expect(show(v)).toBe("x|");
  });

  it("swaps the two code points before an empty line at EOL", () => {
    const v = make("a\n|\nb");
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe("\na|\nb");
    expect(v.state.selection.main.head).toBe(2);
  });

  it("treats non-BMP characters as single code points", () => {
    const middle = make("ab|😀c");
    expect(transpose(middle)).toBe(true);
    expect(show(middle)).toBe("a😀b|c");
    expect(middle.state.selection.main.head).toBe(4);

    const end = make("a😀|");
    expect(transpose(end)).toBe(true);
    expect(show(end)).toBe("😀a|");
    expect(end.state.selection.main.head).toBe(3);
  });

  it("swaps at every unselected caret and keeps the main caret", () => {
    const v = make("ab|cd\nef|gh\nij|");
    v.dispatch({ selection: EditorSelection.create(v.state.selection.ranges, 1) });
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe("acb|d\negf|h\nji|");
    expect(v.state.selection.ranges).toHaveLength(3);
    expect(v.state.selection.mainIndex).toBe(1);
  });

  it("applies adjacent caret swaps in caret order", () => {
    const v = make("ab|cd|ef");
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe("acb|ed|f");
    expect(v.state.selection.ranges.map((r) => r.head)).toEqual([3, 5]);
  });

  it.each([
    ["😀|a|b", "ab|😀|", "abx😀x"],
    ["a|b|𠮷", "b𠮷|a|", "b𠮷xax"],
  ])("keeps carets on code point boundaries after overlapping swaps in %s", (before, after, typed) => {
    const v = make(before);
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe(after);
    v.dispatch(v.state.replaceSelection("x"));
    expect(v.state.doc.toString()).toBe(typed);
  });

  it("rotates selected texts from descending selection end and selects each replacement", () => {
    const v = make("[a] [😀] [bc]");
    v.dispatch({ selection: EditorSelection.create(v.state.selection.ranges, 2) });
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe("[bc] [a] [😀]");
    expect(v.state.selection.ranges).toHaveLength(3);
    expect(v.state.selection.mainIndex).toBe(2);
    expect(v.state.selection.ranges.map((r) => v.state.sliceDoc(r.from, r.to))).toEqual(["bc", "a", "😀"]);
  });

  it("normalizes every rotated selection to a forward range", () => {
    const v = make("ab cd");
    v.dispatch({ selection: EditorSelection.create([EditorSelection.range(2, 0), EditorSelection.range(5, 3)], 1) });
    expect(transpose(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("cd ab");
    expect(v.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [0, 2],
      [3, 5],
    ]);
    expect(v.state.selection.mainIndex).toBe(1);
  });

  it("does nothing with only one selection", () => {
    const v = make("[ab]");
    expect(transpose(v)).toBe(false);
    expect(show(v)).toBe("[ab]");
  });

  it("does nothing with mixed carets and selections", () => {
    const v = make("[ab] c|d");
    expect(transpose(v)).toBe(false);
    expect(show(v)).toBe("[ab] c|d");
  });

  it.each(["ab|cd", "[ab] [cd]"])("does nothing in a read-only editor: %s", (marked) => {
    const v = make(marked, EditorState.readOnly.of(true));
    expect(transpose(v)).toBe(false);
    expect(show(v)).toBe(marked);
  });

  it("moves the caret even when the swapped code points are equal", () => {
    const v = make("aa|aa");
    expect(transpose(v)).toBe(true);
    expect(show(v)).toBe("aaa|a");
    expect(v.state.selection.main.head).toBe(3);
  });

  it("undoes all caret swaps in one step", () => {
    const v = make("ab|cd\nef|gh", history());
    transpose(v);
    const after = show(v);
    expect(undo(v)).toBe(true);
    expect(show(v)).toBe("ab|cd\nef|gh");
    expect(redo(v)).toBe(true);
    expect(show(v)).toBe(after);
  });
});

describe("select line at caret", () => {
  it("selects the caret's line with its line break, the head after it", () => {
    const v = make("a|b\ncd");
    expect(selectLineAtCaret(v)).toBe(true);
    expect(show(v)).toBe("[ab\n]cd");
    expect(v.state.selection.main).toMatchObject({ anchor: 0, head: 3 });
  });

  it("extends an existing selection through the next line on each call", () => {
    const v = make("x\na[b\nc]d\ne\nf");
    selectLineAtCaret(v);
    expect(show(v)).toBe("x\n[ab\ncd\n]e\nf");
    expect(v.state.selection.main).toMatchObject({ anchor: 2, head: 8 });

    selectLineAtCaret(v);
    expect(show(v)).toBe("x\n[ab\ncd\ne\n]f");
    expect(v.state.selection.main).toMatchObject({ anchor: 2, head: 10 });

    selectLineAtCaret(v);
    expect(show(v)).toBe("x\n[ab\ncd\ne\nf]");
    expect(v.state.selection.main).toMatchObject({ anchor: 2, head: 11 });
  });

  it("selects up to the end of the document on the last line", () => {
    const v = make("ab\nc|d");
    selectLineAtCaret(v);
    expect(show(v)).toBe("ab\n[cd]");
    expect(v.state.selection.main).toMatchObject({ anchor: 3, head: 5 });
  });

  it("normalizes a backward selection to a forward range", () => {
    const v = make("x\nab\ncd\ne");
    v.dispatch({ selection: { anchor: 6, head: 3 } });
    selectLineAtCaret(v);
    expect(show(v)).toBe("x\n[ab\ncd\n]e");
    expect(v.state.selection.main).toMatchObject({ anchor: 2, head: 8 });
  });

  it("includes the line where a selection ends at its start", () => {
    const v = make("[ab\n]cd\nef");
    selectLineAtCaret(v);
    expect(show(v)).toBe("[ab\ncd\n]ef");
    expect(v.state.selection.main).toMatchObject({ anchor: 0, head: 6 });
  });

  it("includes a folded region with its visible line", () => {
    const v = make("a|b\nfolded\nlines\ncd", [codeFolding()]);
    const { doc } = v.state;
    v.dispatch({ effects: foldEffect.of({ from: doc.line(1).to, to: doc.line(3).to }) });
    selectLineAtCaret(v);
    expect(show(v)).toBe("[ab\nfolded\nlines\n]cd");
    expect(v.state.selection.main).toMatchObject({ anchor: 0, head: 16 });
  });

  it("selects each caret's line, once per line", () => {
    const v = make("a|b\ncd\ne|f");
    selectLineAtCaret(v);
    expect(show(v)).toBe("[ab\n]cd\n[ef]");
    expect(v.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [0, 3],
      [6, 8],
    ]);

    const one = make("a|b|c\nd");
    selectLineAtCaret(one);
    expect(show(one)).toBe("[abc\n]d");
    expect(one.state.selection.ranges).toHaveLength(1);
  });

  it("selects in a read-only editor and on an empty line", () => {
    const v = make("ab\n|\ncd", EditorState.readOnly.of(true));
    expect(selectLineAtCaret(v)).toBe(true);
    expect(show(v)).toBe("ab\n[\n]cd");
    const empty = make("|");
    expect(selectLineAtCaret(empty)).toBe(true);
    expect(show(empty)).toBe("|");
    expect(empty.state.selection.main).toMatchObject({ anchor: 0, head: 0 });
  });
});

describe("multiple carets", () => {
  it("adds carets at the ends of the selected lines", () => {
    const v = make("[ab\ncd\nef]\ngh");
    addCaretsToLineEnds(v);
    expect(show(v)).toBe("ab|\ncd|\nef|\ngh");
  });

  it("ignores the line the selection ends at column 0 of", () => {
    const v = make("[ab\ncd\n]ef");
    addCaretsToLineEnds(v);
    expect(show(v)).toBe("ab|\ncd|\nef");
  });

  it("unselects the most recent occurrence", () => {
    const v = make("[a] [a] [a]");
    v.dispatch({ selection: EditorSelection.create(v.state.selection.ranges, 2) });
    unselectOccurrence(v);
    expect(show(v)).toBe("[a] [a] a");
    expect(v.state.selection.mainIndex).toBe(1);
    unselectOccurrence(v);
    // A single selection collapses to its caret.
    expect(show(v)).toBe("[a] a a");
    expect(unselectOccurrence(v)).toBe(true);
    expect(show(v)).toBe("a| a a");
    expect(unselectOccurrence(v)).toBe(false);
  });

  it("swaps the caret to the other end of each selection", () => {
    const v = make("[ab] c|d [ef]");
    const before = v.state.selection;
    expect(swapSelectionBoundaries(v)).toBe(true);
    const after = v.state.selection;
    expect(after.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [2, 0],
      [4, 4],
      [8, 6],
    ]);
    expect(after.mainIndex).toBe(before.mainIndex);
    expect(show(v)).toBe("[ab] c|d [ef]");
    swapSelectionBoundaries(v);
    expect(v.state.selection.eq(before)).toBe(true);
  });

  it("lets the selection grow from its start after the swap", () => {
    const v = make("a [bc]d");
    swapSelectionBoundaries(v);
    selectCharLeft(v);
    expect(show(v)).toBe("a[ bc]d");
  });

  it("swaps a selection that spans lines", () => {
    const v = make("a[b\nc]d");
    swapSelectionBoundaries(v);
    expect(v.state.selection.main.head).toBe(1);
    expect(v.state.selection.main.anchor).toBe(4);
  });

  it("does nothing without a selection", () => {
    const v = make("a|b c|d");
    expect(swapSelectionBoundaries(v)).toBe(false);
    expect(show(v)).toBe("a|b c|d");
  });

  it("swaps in a read-only editor", () => {
    const v = make("[ab]c", EditorState.readOnly.of(true));
    expect(swapSelectionBoundaries(v)).toBe(true);
    expect(v.state.selection.main.head).toBe(0);
  });

  it("keeps the main caret when removing a caret before or after it", () => {
    const start = EditorSelection.create(
      [EditorSelection.cursor(1), EditorSelection.cursor(5), EditorSelection.cursor(9)],
      1,
    );
    expect(toggleCaret(start, 1, 1).main.head).toBe(5);
    expect(toggleCaret(start, 9, 9).main.head).toBe(5);
  });

  it("⌥⇧click toggles a caret", () => {
    const start = EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(5)]);
    expect(toggleCaret(start, 3, 3).ranges.map((r) => r.head)).toEqual([1, 3, 5]);
    expect(toggleCaret(start, 5, 5).ranges.map((r) => r.head)).toEqual([1]);
    expect(toggleCaret(EditorSelection.single(2), 2, 2).ranges.map((r) => r.head)).toEqual([2]);
    expect(toggleCaret(EditorSelection.single(0), 2, 4).ranges.map((r) => [r.from, r.to])).toEqual([
      [0, 0],
      [2, 4],
    ]);
  });

  it("⌥⇧click on an existing caret removes it", () => {
    const start = EditorSelection.create([EditorSelection.cursor(0), EditorSelection.range(4, 9)], 1);
    // The selection and its caret disappear together; other carets remain.
    expect(toggleCaret(start, 9, 9).ranges.map((r) => [r.anchor, r.head])).toEqual([[0, 0]]);
    expect(toggleCaret(start, 0, 0).ranges.map((r) => [r.anchor, r.head])).toEqual([[4, 9]]);
    // With a single range, clicking its caret collapses the selection instead.
    expect(toggleCaret(EditorSelection.single(4, 9), 9, 9).ranges.map((r) => [r.anchor, r.head])).toEqual([[9, 9]]);
    // A caret added strictly inside the selection is dropped by CodeMirror's
    // selection normalization, so that click leaves the selection untouched.
    expect(toggleCaret(start, 6, 6).ranges.map((r) => [r.anchor, r.head])).toEqual([
      [0, 0],
      [4, 9],
    ]);
  });
});

describe("comment with line comment", () => {
  const comments = EditorState.languageData.of(() => [{ commentTokens: { line: "//" } }]);
  const indented = [comments, lineCommentStyle.of({ atFirstColumn: false, addSpace: true })];

  it("comments at the first column without a space and moves the caret down", () => {
    const v = make("  a|b\n  cd\n", comments);
    commentLine(v);
    expect(show(v)).toBe("//  ab\n  cd|\n");
  });

  it("moves every caret down", () => {
    const v = make("a|\nb\nc|\nd\n", comments);
    commentLine(v);
    expect(show(v)).toBe("//a\nb|\n//c\nd|\n");
  });

  it("moves the caret down to the same visible column past CJK text", () => {
    const v = make("张三|x\nabcdefgh\n", comments);
    commentLine(v);
    // "//张三" is six columns wide.
    expect(show(v)).toBe("//张三x\nabcdef|gh\n");
  });

  it("keeps the caret after the prefix on an empty line", () => {
    const v = make("f {\n  |\n  b", indented);
    commentLine(v);
    expect(show(v)).toBe("f {\n  // |\n  b");
    const w = make("a\n|\nb", comments);
    commentLine(w);
    expect(show(w)).toBe("a\n//|\nb");
  });

  it("uncomments with or without the space", () => {
    const v = make("[//a\n  // b\n]c", comments);
    commentLine(v);
    expect(v.state.doc.toString()).toBe("a\n   b\nc");
    const w = make("[//a\n  // b\n]c", indented);
    commentLine(w);
    expect(w.state.doc.toString()).toBe("a\n  b\nc");
  });

  it("comments at the smallest indent of the lines when not at the first column", () => {
    const v = make("[  a\n    b\n\n  c]", indented);
    commentLine(v);
    expect(v.state.doc.toString()).toBe("  // a\n  //   b\n  //\n  // c");
  });

  it("restores a whole-line selection from its first line's start", () => {
    const v = make("x\n[ab\ncd\n]", comments);
    commentLine(v);
    expect(show(v)).toBe("x\n[//ab\n//cd\n]");
  });
});

describe("comment with line comment on a blank line, not at the first column", async () => {
  const load = async (name: string) => (await loadSupport(findLanguageDescription(name, "")!))!;
  const [rust, java, python, ruby, shell, yaml] = await Promise.all(
    ["Rust", "Java", "Python", "Ruby", "Shell", "YAML"].map(load),
  );
  const run = (text: string, support: Extension, unit = "    ") => {
    const v = make(text, [
      support!,
      indentUnit.of(unit),
      EditorState.tabSize.of(4),
      history(),
      lineCommentStyle.of({ atFirstColumn: false, addSpace: true }),
    ]);
    commentLine(v);
    return v;
  };

  it.each([
    ["before the closing brace", "fn a() {\n    b();\n|\n}", "fn a() {\n    b();\n    // |\n}"],
    ["with an indent of its own", "fn a() {\n    b();\n    |\n}", "fn a() {\n    b();\n    // |\n}"],
    ["the first of two", "fn a() {\n    b();\n|\n\n}", "fn a() {\n    b();\n    // |\n\n}"],
    ["the last of two", "fn a() {\n    b();\n\n|\n}", "fn a() {\n    b();\n\n    // |\n}"],
    ["the first of two above code", "fn a() {\n|\n\n    b();\n}", "fn a() {\n    // |\n\n    b();\n}"],
    ["in an empty block", "fn a() {\n|\n}", "fn a() {\n    // |\n}"],
    [
      "in a nested block",
      "fn a() {\n    if b {\n        c();\n|\n    }\n}",
      "fn a() {\n    if b {\n        c();\n        // |\n    }\n}",
    ],
    ["below a comment", "fn a() {\n    // b\n|\n}", "fn a() {\n    // b\n    // |\n}"],
    ["outside any block", "fn a() {}\n|\n\nfn b() {}", "fn a() {}\n// |\n\nfn b() {}"],
    ["at two carets", "fn a() {\n|\n    b();\n|\n}", "fn a() {\n    // |\n    b();\n    // |\n}"],
    ["in a selection of blank lines", "fn a() {\n    b();\n[\n\n]}", "fn a() {\n    b();\n[    //\n    //\n]}"],
  ])("goes where code would: %s", (_name, text, expected) => {
    expect(show(run(text, rust!))).toBe(expected);
  });

  it("indents with tabs where the code does", () => {
    expect(show(run("fn a() {\n\tb();\n|\n}", rust!, "\t"))).toBe("fn a() {\n\tb();\n\t// |\n}");
    expect(show(run("fn a() {\n\tb();\n\t|\n}", rust!, "\t"))).toBe("fn a() {\n\tb();\n\t// |\n}");
  });

  it("does so in other languages", () => {
    const method = "class A {\n    void b() {\n        c();\n|\n    }\n}";
    expect(show(run(method, java!))).toBe(method.replace("|", "        // |"));
    expect(show(run("def a\n  b\n|\nend", ruby!, "  "))).toBe("def a\n  b\n  # |\nend");
    expect(show(run("if a; then\n  b\n|\nfi", shell!, "  "))).toBe("if a; then\n  b\n  # |\nfi");
  });

  it("stays with the code below, or at the line's own indent, where only the indent makes a block", () => {
    const nested = "def a():\n    if b:\n        c()\n|\n    d()";
    expect(show(run(nested, python!))).toBe(nested.replace("|", "    # |"));
    expect(show(run("def a():\n    b()\n    |\n\nc()", python!))).toBe("def a():\n    b()\n    # |\n\nc()");
  });

  it("takes a key named like a closing word for a key", () => {
    const text = "a:\n  b:\n    c: 1\n|\nend: 2";
    expect(show(run(text, yaml!, "  "))).toBe(text.replace("|", "# |"));
  });

  it("keeps to a label below", () => {
    const text =
      "class A {\n    void b() {\n        switch (c) {\n            case 1:\n                d();\n|\n            case 2:\n        }\n    }\n}";
    expect(show(run(text, java!))).toBe(text.replace("|", "            // |"));
  });

  it("leaves nothing behind when run again, and undoes in one step", () => {
    const v = run("fn a() {\n    b();\n    |\n}", rust!);
    commentLine(v);
    expect(v.state.doc.toString()).toBe("fn a() {\n    b();\n\n}");
    const w = run("fn a() {\n    b();\n    |\n}", rust!);
    undo(w);
    expect(show(w)).toBe("fn a() {\n    b();\n    |\n}");
  });
});

describe("enter in a line comment", async () => {
  const ext = await languages.find((l) => l.name === "JavaScript")!.load();

  it("continues the comment with its own spacing", () => {
    const v = make("  //  one |two", ext);
    expect(enterInLineComment(v)).toBe(true);
    expect(show(v)).toBe("  //  one \n  //  |two");
  });

  it("splits a trailing comment onto a commented line", () => {
    const v = make("f(); // one |two", ext);
    enterInLineComment(v);
    expect(show(v)).toBe("f(); // one \n|// two");
  });

  it("does nothing at the end of the comment or outside one", () => {
    expect(enterInLineComment(make("// one|", ext))).toBe(false);
    expect(enterInLineComment(make("f(|x)", ext))).toBe(false);
  });
});

describe("Python indentation", async () => {
  const py = (await loadSupport(languages.find((l) => l.name === "Python")!))!;
  const ext = [py, indentUnit.of("    ")];

  it("dedents the line after return, pass, raise, break and continue", () => {
    for (const stmt of ["return 1", "pass", "raise ValueError(x)", "break", "continue"]) {
      const v = make(`def f():\n    while x:\n        ${stmt}|`, ext);
      insertNewlineAndIndent(v);
      expect(show(v)).toBe(`def f():\n    while x:\n        ${stmt}\n    |`);
    }
  });

  it("keeps the indentation inside an unfinished return", () => {
    const v = make("def f():\n    return foo(|", ext);
    insertNewlineAndIndent(v);
    expect(show(v).split("\n")[2]).not.toBe("|");
    const w = make("def f():\n    value = 1|", ext);
    insertNewlineAndIndent(w);
    expect(show(w)).toBe("def f():\n    value = 1\n    |");
  });

  it("aligns a bare except: with its try as it is typed", () => {
    const v = make("try:\n    load()\n    except|", [ext, indentOnInput()]);
    const r = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(":"), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, r.from, r.to, ":", insert))) v.dispatch(insert());
    expect(show(v)).toBe("try:\n    load()\nexcept:|");
  });

  it("leaves a top-level bare except: at column 0 as it is typed", () => {
    const v = make("try:\n    load()\nexcept|", [ext, indentOnInput()]);
    const r = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(":"), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, r.from, r.to, ":", insert))) v.dispatch(insert());
    expect(show(v)).toBe("try:\n    load()\nexcept:|");
  });
});

describe("C++ access specifiers", async () => {
  const cpp = (await loadSupport(languages.find((l) => l.name === "C++")!))!;

  it("lines up with the class as its colon is typed, and the members below stay indented", () => {
    const v = make("namespace n {\n    class A {\n        |\n    };\n}", [cpp, indentUnit.of("    "), indentOnInput()]);
    for (const ch of "public:") {
      const at = v.state.selection.main.head;
      v.dispatch({ changes: { from: at, insert: ch }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    }
    expect(show(v)).toBe("namespace n {\n    class A {\n    public:|\n    };\n}");
    insertNewlineAndIndent(v);
    expect(show(v)).toBe("namespace n {\n    class A {\n    public:\n        |\n    };\n}");
  });

  it("leaves a scope qualifier alone", () => {
    const v = make("class A {\n    |\n};", [cpp, indentUnit.of("    "), indentOnInput()]);
    for (const ch of "std::") {
      const at = v.state.selection.main.head;
      v.dispatch({ changes: { from: at, insert: ch }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    }
    expect(show(v)).toBe("class A {\n    std::|\n};");
  });
});

describe("Enter after a case label", async () => {
  const load = async (name: string) => (await loadSupport(languages.find((l) => l.name === name)!))!;
  const [c, cpp, php] = await Promise.all([load("C"), load("C++"), load("PHP")]);

  it("indents the branch body one level in C, C++ and PHP", () => {
    for (const [support, head] of [
      [c, "int f(int x) {\n    switch (x) {\n        case 1:|\n    }\n}"],
      [cpp, "int f(int x) {\n    switch (x) {\n        default:|\n    }\n}"],
      [php, "<?php\nfunction f($x) {\n    switch ($x) {\n        case 'a':|\n    }\n}"],
    ] as const) {
      const v = make(head, [support, indentUnit.of("    ")]);
      insertNewlineAndIndent(v);
      const lines = show(v).split("\n");
      expect(lines.find((l) => l.includes("|"))).toBe("            |");
    }
  });

  it("leaves other lines alone", () => {
    const v = make("void f() {\n    std::|\n}", [cpp, indentUnit.of("    ")]);
    insertNewlineAndIndent(v);
    expect(show(v).split("\n")[2]).toBe("    |");
  });
});

describe("YAML indentation", async () => {
  const yaml = (await loadSupport(findLanguageDescription("YAML", "test.yaml")!))!;

  it.each([
    ["person:|", "person:\n  |"],
    ["数据库:|", "数据库:\n  |"],
    ['"server:port":|', '"server:port":\n  |'],
    ["items:\n  - - name:|", "items:\n  - - name:\n        |"],
    ["server: # config\n  database:|", "server: # config\n  database:\n    |"],
    ["person: # name|", "person: # name\n  |"],
    ["person:\n  address:|", "person:\n  address:\n    |"],
    ["person:\n  address:\n    - addr1:|", "person:\n  address:\n    - addr1:\n        |"],
    ["server:|\n  port: 8080", "server:\n  |\n  port: 8080"],
    ["server: # config|\n    port: 8080", "server: # config\n    |\n    port: 8080"],
    ["a:\n  b:|\n  # note\n    c: 1", "a:\n  b:\n    |\n  # note\n    c: 1"],
    ["items:|\n- a", "items:\n|\n- a"],
    ["items:|\n  - a", "items:\n  |\n  - a"],
    ["server:|\nport: 1", "server:\n  |\nport: 1"],
  ])("indents after an empty YAML key in %s", (input, expected) => {
    const v = make(input, yaml);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe(expected);
  });

  it.each([
    ["name: test|", "name: test\n|"],
    ["server: null|", "server: null\n|"],
    ["server: {}|", "server: {}\n|"],
    ["message: 'hello:'|", "message: 'hello:'\n|"],
    ["person:\n  name: test|", "person:\n  name: test\n  |"],
    ['message: "hello:"|', 'message: "hello:"\n|'],
    ["url: https://example.com:8080|", "url: https://example.com:8080\n|"],
    ["server: # config\n  port: 8080|", "server: # config\n  port: 8080\n  |"],
    [
      "server: # config\n  database:\n# db\n    port: 3306|",
      "server: # config\n  database:\n# db\n    port: 3306\n    |",
    ],
  ])("keeps indentation after a YAML key with a value in %s", (input, expected) => {
    const v = make(input, yaml);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe(expected);
  });

  it.each([
    ["server:| localhost", "server:\n|localhost"],
    ["---|", "---\n|"],
  ])("preserves CodeMirror's default YAML indentation in %s", (input, expected) => {
    const v = make(input, yaml);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe(expected);
  });

  it.each([
    ["{key:|", "{key:\n |"],
    ["config: {key:|", "config: {key:\n         |"],
    ["config: {key: value,|", "config: {key: value,\n         |"],
    ["config: {key: value}|", "config: {key: value}\n|"],
  ])("preserves YAML flow mapping indentation in %s", (input, expected) => {
    const v = make(input, yaml);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe(expected);
  });

  // Insert literal YAML directly because make() treats brackets and pipes as selection markers.
  it.each([
    ["server: []", ""],
    ["key: |", "  "],
    ["key: >", "  "],
    ["description: |-", "  "],
    ["description: >-", "  "],
    ["server: # config\n  description: |", "    "],
    ["server: # config\n  description: >", "    "],
  ])("preserves indentation after a YAML sequence or block scalar header in %s", (text, indent) => {
    const v = make("", yaml);
    v.dispatch({
      changes: { from: 0, insert: text },
      selection: { anchor: text.length },
    });
    insertNewlineAndIndent(v);
    expect(show(v)).toBe(`${text}\n${indent}|`);
  });

  it("respects a four-space indent unit", () => {
    const v = make("spring:\n    datasource:|", [yaml, indentUnit.of("    ")]);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe("spring:\n    datasource:\n        |");
  });

  it.each([
    // Standalone comments
    ["# config|", "# config\n|"],
    ["server:\n  # config|", "server:\n  # config\n  |"],
    ["server:\n  # database:|", "server:\n  # database:\n  |"],

    // Nested comments
    [
      "server: # config\n  database: # db\n    port: 3306|",
      "server: # config\n  database: # db\n    port: 3306\n    |",
    ],

    // Consecutive comments
    ["server:\n  # first\n  # second\n  port: 8080|", "server:\n  # first\n  # second\n  port: 8080\n  |"],

    // Multiple sibling keys
    ["server: # config\n  host: localhost\n  port: 8080|", "server: # config\n  host: localhost\n  port: 8080\n  |"],

    // Inline comments after a value
    ["server: 8080 # port:|", "server: 8080 # port:\n|"],
    ["server: # config\n  port: 8080 # port|", "server: # config\n  port: 8080 # port\n  |"],

    // Hash inside a quoted string
    ['message: "hello # world:"|', 'message: "hello # world:"\n|'],

    // Empty keys with trailing whitespace
    ["server:   |", "server:   \n  |"],
    ["server:   # config|", "server:   # config\n  |"],

    // List items with comments
    ["items:\n  - name: # user|", "items:\n  - name: # user\n      |"],
  ])("handles YAML comments and whitespace in %s", (input, expected) => {
    const v = make(input, yaml);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe(expected);
  });
});

describe("Kotlin continuation indentation", async () => {
  const kt = (await loadSupport(languages.find((l) => l.name === "Kotlin")!))!;
  const ext = [kt, indentUnit.of("    ")];

  it("indents a when branch body and an assigned expression one level", () => {
    const v = make("fun f(x: Int) {\n    when (x) {\n        1 ->|\n    }\n}", ext);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe("fun f(x: Int) {\n    when (x) {\n        1 ->\n            |\n    }\n}");
    const w = make("fun f() {\n    val answer =|\n}", ext);
    insertNewlineAndIndent(w);
    expect(show(w)).toBe("fun f() {\n    val answer =\n        |\n}");
  });

  it("leaves comparisons and finished statements alone", () => {
    const v = make("fun f() {\n    val ok = a ==|\n}", ext);
    insertNewlineAndIndent(v);
    expect(show(v).split("\n")[2]).not.toBe("        |");
    const w = make("fun f() {\n    val a = 1|\n}", ext);
    insertNewlineAndIndent(w);
    expect(show(w)).toBe("fun f() {\n    val a = 1\n    |\n}");
  });
});

describe("fallback indentation for GDScript", () => {
  const gd = [
    EditorState.tabSize.of(4),
    indentUnit.of("\t"),
    commentTokens({
      id: "gdscript",
      name: "GDScript",
      extensions: ["gd"],
      uiMode: null,
      lineComment: "#",
      blockComment: null,
      indent: { tabSize: 4, insertSpaces: false },
    }),
  ];

  it("indents with a tab after a function header ending in a colon", () => {
    const v = make("func test() -> void:|", gd);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe("func test() -> void:\n\t|");
  });

  it("indents nested blocks and ignores trailing comments", () => {
    const v = make("func test() -> void:\n\tif x > 0: # check|", gd);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe("func test() -> void:\n\tif x > 0: # check\n\t\t|");
  });

  it("does not indent after a comment ending in a colon", () => {
    const v = make("\t# note:|", gd);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe("\t# note:\n\t|");
  });

  it("dedents after pass, return, break, and continue", () => {
    const v = make("func test() -> void:\n\tpass|", gd);
    insertNewlineAndIndent(v);
    expect(show(v)).toBe("func test() -> void:\n\tpass\n|");

    const w = make("func test() -> int:\n\tif ready:\n\t\treturn 1|", gd);
    insertNewlineAndIndent(w);
    expect(show(w)).toBe("func test() -> int:\n\tif ready:\n\t\treturn 1\n\t|");
  });

  it("completes a GDScript function header with a colon and indents the next line", () => {
    const v = make("func test() -> void|", gd);
    completeStatement("gdscript")(v);
    expect(show(v)).toBe("func test() -> void:\n\t|");
  });
});

describe("complete current statement", () => {
  it("indents the line after an added semicolon like the statement, not as its continuation", () => {
    const v = make('class A {\n  void f() {\n    String a = "1"|\n    g();\n  }\n}\n', java());
    completeStatement("java")(v);
    expect(show(v)).toBe('class A {\n  void f() {\n    String a = "1";\n    |\n    g();\n  }\n}\n');
  });

  it("completes a Python method header and a collection entry in one undo step", () => {
    const v = make("class A:\n  def paint|", history());
    completeStatement("python")(v);
    expect(show(v)).toBe("class A:\n  def paint(self):\n    |");
    undo(v);
    expect(show(v)).toBe("class A:\n  def paint|");
    const w = make("d = {\n  key|\n}", history());
    completeStatement("python")(w);
    expect(show(w)).toBe("d = {\n  key: |\n}");
    undo(w);
    expect(show(w)).toBe("d = {\n  key|\n}");
  });
});

describe("fallback indentation boundaries", () => {
  const fallback = (id: string, lineComment = "#") =>
    commentTokens({
      id,
      name: id,
      extensions: [],
      uiMode: null,
      lineComment,
      blockComment: null,
      indent: null,
    });
  it.each([
    ["gdscript", "var items = {|}", "var items = {\n  |\n}"],
    ["gdscript", 'var text = "unfinished:|', 'var text = "unfinished:\n|'],
    ["gdscript", 'var text = "unfinished {|', 'var text = "unfinished {\n|'],
    ["gdscript", 'var text = "#" # comment:|', 'var text = "#" # comment:\n|'],
    ["gdscript", "if ready: # note|", "if ready: # note\n  |"],
    ["elixir", "if ready, do: value|", "if ready, do: value\n|"],
    ["lua", "if ready then work() end|", "if ready then work() end\n|"],
  ])("handles %s: %s", (id, input, expected) => {
    const v = make(input, fallback(id));
    insertNewlineAndIndent(v);
    expect(show(v)).toBe(expected);
  });
});

describe("reStructuredText comment toggle", () => {
  it("comments with `.. `, since `..text` is not a comment", () => {
    const v = make("Some| text\n", restructuredtextLanguage);
    commentLine(v);
    expect(v.state.doc.toString()).toBe(".. Some text\n");
    v.dispatch({ selection: EditorSelection.cursor(0) });
    commentLine(v);
    expect(v.state.doc.toString()).toBe("Some text\n");
  });

  it.each(["..text", "...", "..中文"])("preserves the dots in ordinary text %s", (text) => {
    const v = make(`|${text}\n`, restructuredtextLanguage);
    commentLine(v);
    expect(v.state.doc.toString()).toBe(`.. ${text}\n`);
    v.dispatch({ selection: EditorSelection.cursor(0) });
    commentLine(v);
    expect(v.state.doc.toString()).toBe(`${text}\n`);
  });

  it.each(["..", ".. comment", "..\tcomment"])("uncomments a valid prefix in %s", (text) => {
    const v = make(`|${text}\n`, restructuredtextLanguage);
    commentLine(v);
    expect(v.state.doc.toString()).toBe(`${text.slice(2).replace(/^ /, "")}\n`);
  });
});

describe("Batch language mode and @REM comment toggle", () => {
  it("resolves Batch by uiMode and .bat / .cmd extensions and toggles @REM comments", () => {
    expect(findLanguageDescription("Batch", "build.bat")?.name).toBe("Batch");
    expect(findLanguageDescription(null, "deploy.cmd")?.name).toBe("Batch");
    const v = make("echo| hello\n", batchLanguage);
    commentLine(v);
    expect(v.state.doc.toString()).toBe("@REM echo hello\n");
    v.dispatch({ selection: EditorSelection.cursor(0) });
    commentLine(v);
    expect(v.state.doc.toString()).toBe("echo hello\n");
  });

  it("highlights keywords, labels, variables, strings and :: / REM comments", () => {
    const src = [
      ":: header comment",
      "@REM line comment",
      "@echo off",
      "setlocal",
      'set "APP=demo"',
      "for %%i in (a b) do if exist %APP% call :sub !COUNT!",
      ":sub",
      "rem note",
      "exit /b 0",
      "endlocal",
    ].join("\n");
    const state = EditorState.create({ doc: src, extensions: batchLanguage });
    const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
    const tokens: Array<[string, string]> = [];
    tree.iterate({
      enter: (n) => {
        if (n.name !== "Document" && n.from < n.to) tokens.push([n.name, state.sliceDoc(n.from, n.to)]);
      },
    });
    const has = (tag: string, text: string) => tokens.some(([n, s]) => n.includes(tag) && s === text);
    expect(has("comment", ":: header comment")).toBe(true);
    expect(has("comment", "@REM line comment")).toBe(true);
    expect(has("comment", "rem note")).toBe(true);
    for (const kw of ["echo", "setlocal", "set", "for", "in", "do", "if", "exist", "call", "exit", "endlocal"]) {
      expect(has("keyword", kw)).toBe(true);
    }
    expect(has("string", '"APP=demo"')).toBe(true);
    expect(has("variableName", "%%i")).toBe(true);
    expect(has("variableName", "%APP%")).toBe(true);
    expect(has("variableName", "!COUNT!")).toBe(true);
    expect(has("labelName", ":sub")).toBe(true);
  });
});

describe("toggle comment where the tokens depend on the syntax context", () => {
  // A JSX comment is `{/* … */}` in JSX children, but its own text parses as
  // JavaScript, where the tokens are `/* … */`.
  const wrap = (body: string) => `const a = (\n  <div>\n    ${body}\n  </div>\n);`;

  it.each(["JSX", "TSX"])("comments a JSX expression child with Ctrl+/ in %s", async (name) => {
    const mode = await languages.find((l) => l.name === name)!.load();
    const v = make("const view = <section>\n  |{label}\n</section>;", mode);
    commentLine(v);
    expect(v.state.doc.line(2).text).toBe("  {/* {label} */}");
    commentLine(v);
    expect(v.state.doc.toString()).toBe("const view = <section>\n  {label}\n</section>;");
  });

  it.each(["JSX", "TSX"])("comments a selected JSX child subtree with Ctrl+/ in %s", async (name) => {
    const mode = await languages.find((l) => l.name === name)!.load();
    const original = "const view = <main>\n  <aside>\n    <strong>ready</strong>\n  </aside>\n</main>;";
    const v = make(original.replace("<aside>", "[<aside>").replace("</aside>", "</aside>]"), mode);
    commentLine(v);
    expect(v.state.doc.toString()).toBe(
      "const view = <main>\n  {/* <aside>\n    <strong>ready</strong>\n  </aside> */}\n</main>;",
    );
    commentLine(v);
    expect(v.state.doc.toString()).toBe(original);
  });

  it("takes a JSX line comment back out, with the caret", async () => {
    const tsx = await languages.find((l) => l.name === "TSX")!.load();
    const v = make(wrap("|</div>"), tsx);
    commentLine(v);
    expect(v.state.doc.line(3).text).toBe("    {/* </div> */}");
    commentLine(v);
    expect(show(v)).toBe(wrap("|</div>"));
  });

  it("takes a JSX line comment back out, with the line selected", async () => {
    const tsx = await languages.find((l) => l.name === "TSX")!.load();
    const v = make(wrap("[</div>]"), tsx);
    commentLine(v);
    expect(v.state.doc.line(3).text).toBe("    {/* </div> */}");
    commentLine(v);
    expect(v.state.doc.line(3).text).toBe("    </div>");
  });

  it("takes a JSX block comment back out after ⌘⇧/", async () => {
    const tsx = await languages.find((l) => l.name === "TSX")!.load();
    const v = make(wrap("[</div>]"), tsx);
    commentBlock(v);
    expect(v.state.doc.line(3).text).toBe("    {/* </div> */}");
    commentBlock(v);
    expect(show(v)).toBe(wrap("[</div>]"));
  });

  it.each(["XML", "HTML"])("uncomments separate single and multiline comments in %s", async (name) => {
    const ext = await languages.find((l) => l.name === name)!.load();
    const v = make(
      `[<!--            <activation>-->

            <!-- <activation>
                <activeByDefault>true</activeByDefault>
            </activation> -->
]<next/>`,
      ext,
    );
    commentLine(v);
    expect(v.state.doc.toString()).toBe(`            <activation>

            <activation>
                <activeByDefault>true</activeByDefault>
            </activation>
<next/>`);
  });

  it("comments only live XML lines between existing comments", async () => {
    const xml = await languages.find((l) => l.name === "XML")!.load();
    const v = make("[<!-- a -->\n  <b/>\n<!-- c -->]", xml);
    commentLine(v);
    expect(v.state.doc.toString()).toBe("<!-- a -->\n  <!-- <b/> -->\n<!-- c -->");
    commentLine(v);
    expect(v.state.doc.toString()).toBe("a\n  <b/>\nc");
  });

  it("takes a block comment back out in a language with no line comment", async () => {
    const html = await languages.find((l) => l.name === "HTML")!.load();
    const v = make("<section>\n  |<p>hi</p>\n</section>", html);
    commentLine(v);
    expect(v.state.doc.line(2).text).toBe("  <!-- <p>hi</p> -->");
    commentLine(v);
    expect(show(v)).toBe("<section>\n  |<p>hi</p>\n</section>");
  });

  it("wraps several selected JSX lines once and unwraps them again", async () => {
    const tsx = await languages.find((l) => l.name === "TSX")!.load();
    const v = make("const a = (\n  <div>\n    [<b>x</b>\n    <i>y</i>]\n  </div>\n);", tsx);
    commentBlock(v);
    expect(v.state.doc.toString()).toContain("{/* <b>x</b>\n    <i>y</i> */}");
    commentBlock(v);
    expect(v.state.doc.toString()).toBe("const a = (\n  <div>\n    <b>x</b>\n    <i>y</i>\n  </div>\n);");
  });
});

describe("block comment around a JSX element used as a value", () => {
  it.each([
    ["in parentheses", "const a = ([<b>x</b>]);", "const a = (/* <b>x</b> */);"],
    ["on lines of its own", "return (\n  [<b>\n    x\n  </b>]\n);", "return (\n  /* <b>\n    x\n  </b> */\n);"],
    ["a fragment", "const a = ([<><b/></>]);", "const a = (/* <><b/></> */);"],
    ["an argument", "render([<App/>], root);", "render(/* <App/> */, root);"],
    ["after &&", "const a = <p>{on && [<b/>]}</p>;", "const a = <p>{on && /* <b/> */}</p>;"],
    ["an attribute value", "const a = <Foo icon={[<b/>]} />;", "const a = <Foo icon={/* <b/> */} />;"],
    ["two branches", "const a = on ? [<b/>] : [<i/>];", "const a = on ? /* <b/> */ : /* <i/> */;"],
    ["a value and a child", "const a = [<b/>], c = <p>[<i/>]</p>;", "const a = /* <b/> */, c = <p>{/* <i/> */}</p>;"],
    ["a child", "const a = (<p>[<b/>]</p>);", "const a = (<p>{/* <b/> */}</p>);"],
    ["a child of a fragment", "const a = (<>[<b/>]</>);", "const a = (<>{/* <b/> */}</>);"],
  ])("comments and uncomments %s", async (_, text, commented) => {
    const tsx = await languages.find((l) => l.name === "TSX")!.load();
    const v = make(text, tsx);
    const original = v.state.doc.toString();
    commentBlock(v);
    expect(v.state.doc.toString()).toBe(commented);
    ensureSyntaxTree(v.state, v.state.doc.length, 5000);
    commentBlock(v);
    expect(v.state.doc.toString()).toBe(original);
  });

  it.each([
    ["const a = on ? /* [<b/>] */ : [<i/>];", "const a = on ? /* <b/> */ : /* <i/> */;"],
    ["const a = <p>{/* [<b/>] */}</p>, c = [<i/>];", "const a = <p>{/* <b/> */}</p>, c = /* <i/> */;"],
    ["const a = <p>[{/* <b/> */}]</p>, c = [<i/>];", "const a = <p>{/* <b/> */}</p>, c = /* <i/> */;"],
  ])("leaves a selection that is a comment already: %s", async (text, commented) => {
    const tsx = await languages.find((l) => l.name === "TSX")!.load();
    const v = make(text, tsx);
    commentBlock(v);
    expect(v.state.doc.toString()).toBe(commented);
  });

  it("puts an empty comment before the element at the caret", async () => {
    const tsx = await languages.find((l) => l.name === "TSX")!.load();
    const v = make("const a = (|<b/>);", tsx);
    commentBlock(v);
    expect(show(v)).toBe("const a = (/* | */<b/>);");
  });
});

describe("comment toggle regressions", () => {
  const cases = [
    ["TSX", "const a = <div>\n  [<b>x</b>\n  <i>y</i>]\n</div>;"],
    ["TSX", "const a = <div>{\n  [value +\n  other]\n}</div>;"],
    ["TSX", "[const a = 1;\nconst b = 2;]"],
    ["HTML", "<section>\n  [<b>x</b>\n  <i>y</i>]\n</section>"],
    ["CSS", "[a { color: red; }\nb { color: blue; }]"],
    ["Vue", "<template>\n[<b>x</b>\n<i>y</i>]\n</template>"],
  ];

  for (const [action, command] of [
    ["line", commentLine],
    ["block", commentBlock],
  ] as const) {
    it.each(cases)(`${action} comments round trip in %s: %s`, async (language, input) => {
      const ext = await languages.find((l) => l.name === language)!.load();
      const v = make(input, ext);
      const original = v.state.doc.toString();
      expect(command(v)).toBe(true);
      expect(v.state.doc.toString()).not.toBe(original);
      expect(command(v)).toBe(true);
      expect(v.state.doc.toString()).toBe(original);
    });

    it.each(["TSX", "HTML", "CSS", "Vue"])(`${action} comments round trip with multiple ranges in %s`, async (name) => {
      const ext = await languages.find((l) => l.name === name)!.load();
      let body = name === "CSS" ? "[a { color: red; }]\n[b { color: blue; }]" : "[<b>x</b>]\n[<i>y</i>]";
      if (action === "line") body = body.replaceAll("[", "|").replaceAll("]", "");
      const input = name === "TSX" ? `const a = <div>\n${body}\n</div>;` : body;
      const v = make(input, ext);
      const original = v.state.doc.toString();
      expect(command(v)).toBe(true);
      expect(command(v)).toBe(true);
      expect(v.state.doc.toString()).toBe(original);
      expect(v.state.selection.ranges).toHaveLength(2);
    });

    it.each([
      ["CSS", "/*", "*/"],
      ["JavaScript", "/*", "*/"],
      ["HTML", "<!--", "-->"],
      ["TSX", "{/*", "*/}"],
    ])(`${action} comments do not join separate comments across live code in %s`, async (name, open, close) => {
      const ext = await languages.find((l) => l.name === name)!.load();
      for (const body of [`[${open} a ${close} b ${open} c ${close}]`, `${open} [a ${close} b ${open} c] ${close}`]) {
        const input = name === "TSX" ? `const a = <div>\n${body}\n</div>;` : body;
        const v = make(input, ext);
        const original = v.state.doc.toString();
        if (name === "JavaScript" && action === "line") {
          commentLine(v);
          commentLine(v);
        } else command(v);
        expect(v.state.doc.toString()).toBe(original);
      }
    });
  }

  it("keeps a line-only language's block command unavailable", async () => {
    const ext = await languages.find((l) => l.name === "Python")!.load();
    const v = make("[a = 1\nb = 2]", ext);
    const original = v.state.doc.toString();
    expect(commentBlock(v)).toBe(false);
    expect(v.state.doc.toString()).toBe(original);
    expect(commentLine(v)).toBe(true);
    expect(v.state.doc.toString()).not.toBe(original);
    expect(commentLine(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(original);
  });

  it("uncomments a parser-confirmed nested block comment", async () => {
    const ext = await languages.find((l) => l.name === "Rust")!.load();
    const v = make("[/* a /* b */ c */]", ext);
    expect(commentBlock(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("a /* b */ c");
  });
});
