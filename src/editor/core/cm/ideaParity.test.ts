import { afterEach, describe, expect, it, vi } from "vitest";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { deleteCharBackward, history, indentLess, insertNewlineAndIndent, undo } from "@codemirror/commands";
import { codeFolding, foldEffect, foldService, foldedRanges, indentService, indentUnit } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import {
  deleteLine,
  deleteWordBackward,
  duplicateEntireLines,
  duplicateLineOrSelection,
  inDifferentHumpsMode,
  moveStatementDown,
  moveStatementUp,
  nextOccurrence,
  occurrenceSearch,
  selectAllOccurrences,
  selectLineAtCaret,
  unselectOccurrence,
} from "./editing";
import { CARET_BLINK_RESUME_MS, caretExtension, pasteReindentFilter } from "./prefs";
import { closesStringAt, skipClosingQuote } from "./smartKeys";
import {
  collapseAllEffects,
  collapseRecursivelyEffects,
  expandRecursivelyEffects,
  foldSelectionEffects,
} from "./folding";
import { columnModeExtension, extendBlock, toggleColumnMode } from "./columnMode";
import { nearestMark, scrollbarThumb, unfoldAround } from "./lanes";
import { lineRangeSelection } from "./gutterDrag";
import { matchBraceTarget } from "./caretCommands";
import { overwriteField, toggleOverwrite } from "./overwrite";
import { validateEditorExtras } from "@/platform/editorSettings";
import { commentTokens, findLanguageDescription, loadSupport } from "./languages";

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
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges.length ? ranges : [EditorSelection.cursor(0)]),
      extensions: [EditorState.allowMultipleSelections.of(true), indentUnit.of("  "), occurrenceSearch, extensions],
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

const javascript = await languages.find((l) => l.name === "JavaScript")!.load();
const typescript = await languages.find((l) => l.name === "TypeScript")!.load();
const java = await languages.find((l) => l.name === "Java")!.load();
const rust = await languages.find((l) => l.name === "Rust")!.load();
const yaml = await languages.find((l) => l.name === "YAML")!.load();
/** With the app's own Enter rules, which `yaml` lacks. */
const appYaml = (await loadSupport(findLanguageDescription("YAML", "test.yaml")!))!;
const goLang = await languages.find((l) => l.name === "Go")!.load();
const json = await languages.find((l) => l.name === "JSON")!.load();

describe("Move Statement", () => {
  it("moves a multi-line statement as a whole, never one of its lines", () => {
    const v = make("function f() {\n  a();\n  |foo(\n    1,\n    2);\n}", javascript);
    moveStatementUp(v);
    expect(v.state.doc.toString()).toBe("function f() {\n  foo(\n    1,\n    2);\n  a();\n}");
    moveStatementDown(v);
    expect(v.state.doc.toString()).toBe("function f() {\n  a();\n  foo(\n    1,\n    2);\n}");
  });

  it("moves into a block past its header and out of it past its closing brace, re-indented", () => {
    const v = make("function f() {\n  |a();\n  if (x) {\n    b();\n  }\n}", javascript);
    moveStatementDown(v);
    expect(show(v)).toBe("function f() {\n  if (x) {\n    |a();\n    b();\n  }\n}");
    moveStatementDown(v);
    moveStatementDown(v);
    expect(show(v)).toBe("function f() {\n  if (x) {\n    b();\n  }\n  |a();\n}");
  });

  it("never carries a statement out of its function", () => {
    const v = make("function f() {\n  |a();\n}\nb();", javascript);
    moveStatementUp(v);
    expect(v.state.doc.toString()).toBe("function f() {\n  a();\n}\nb();");
    moveStatementDown(v);
    expect(v.state.doc.toString()).toBe("function f() {\n  a();\n}\nb();");
  });

  it("moves a Go switch case with its whole body past the neighbouring case", () => {
    const go = make(
      "func f(n int) int {\n\tswitch n {\n\tcase 0:\n\t\treturn 0\n\tca|se 1:\n\t\tv := 1\n\t\treturn v\n\tdefault:\n\t\treturn -1\n\t}\n}",
      goLang,
    );
    moveStatementUp(go);
    expect(show(go)).toBe(
      "func f(n int) int {\n\tswitch n {\n\tca|se 1:\n\t\tv := 1\n\t\treturn v\n\tcase 0:\n\t\treturn 0\n\tdefault:\n\t\treturn -1\n\t}\n}",
    );
    moveStatementUp(go);
    expect(go.state.doc.toString()).toContain("switch n {\n\tcase 1:\n\t\tv := 1");
    moveStatementDown(go);
    moveStatementDown(go);
    expect(show(go)).toBe(
      "func f(n int) int {\n\tswitch n {\n\tcase 0:\n\t\treturn 0\n\tdefault:\n\t\treturn -1\n\tca|se 1:\n\t\tv := 1\n\t\treturn v\n\t}\n}",
    );
    moveStatementDown(go);
    expect(go.state.doc.toString()).toContain("\t\treturn v\n\t}\n}");
  });

  it("moves a JavaScript case with its stacked labels and blank line kept between branches", () => {
    const v = make("switch (x) {\n  case 1:\n    a();\n    break;\n\n  case 2:\n  |case 3:\n    b();\n}", javascript);
    moveStatementUp(v);
    expect(v.state.doc.toString()).toBe(
      "switch (x) {\n  case 2:\n  case 3:\n    b();\n\n  case 1:\n    a();\n    break;\n}",
    );
  });

  it("passes a neighbouring function as a whole", () => {
    const v = make("|a();\nfunction f() {\n  b();\n}", javascript);
    moveStatementDown(v);
    expect(v.state.doc.toString()).toBe("function f() {\n  b();\n}\na();");
    moveStatementUp(v);
    expect(show(v)).toBe("|a();\nfunction f() {\n  b();\n}");
  });

  it("moves a method up past the previous one, over a blank line first", () => {
    const v = make(
      "class E {\n  // a\n  a() {\n    x();\n  }\n\n  // b\n  public |b() {\n    y();\n  }\n}",
      typescript,
    );
    moveStatementUp(v);
    expect(show(v)).toBe("class E {\n  // a\n  a() {\n    x();\n  }\n  // b\n  public |b() {\n    y();\n  }\n\n}");
    moveStatementUp(v);
    const first = "class E {\n  // b\n  public |b() {\n    y();\n  }\n  // a\n  a() {\n    x();\n  }\n\n}";
    expect(show(v)).toBe(first);
    moveStatementUp(v);
    expect(show(v)).toBe(first);
  });

  it("moves a method down past the next one together with its Javadoc", () => {
    const v = make(
      "class A {\n  void |a() {\n    x();\n  }\n\n  /**\n   * Doc.\n   */\n  @Override\n  void b() {\n    y();\n  }\n}",
      java,
    );
    moveStatementDown(v);
    moveStatementDown(v);
    expect(show(v)).toBe(
      "class A {\n\n  /**\n   * Doc.\n   */\n  @Override\n  void b() {\n    y();\n  }\n  void |a() {\n    x();\n  }\n}",
    );
  });

  it("brings a method back up past one with a multi-line Javadoc", () => {
    const text = "class A {\n  void |a() {}\n  /**\n   * Doc B.\n   */\n  void b() {}\n}";
    const v = make(text, java);
    moveStatementDown(v);
    expect(show(v)).toBe("class A {\n  /**\n   * Doc B.\n   */\n  void b() {}\n  void |a() {}\n}");
    moveStatementUp(v);
    expect(show(v)).toBe(text);
  });

  it("moves a method with a multi-line Javadoc up as a whole", () => {
    const v = make("class A {\n  void a() {}\n  /**\n   * Doc B.\n   */\n  void |b() {}\n}", java);
    moveStatementUp(v);
    expect(show(v)).toBe("class A {\n  /**\n   * Doc B.\n   */\n  void |b() {}\n  void a() {}\n}");
  });

  it("moves up past a method whose Javadoc shares its line with another comment", () => {
    const v = make("class A {\n  /** Doc B. */ // note\n  void b() {}\n  void |a() {}\n}", java);
    moveStatementUp(v);
    expect(show(v)).toBe("class A {\n  void |a() {}\n  /** Doc B. */ // note\n  void b() {}\n}");
  });

  it("moves down past a Javadoc split from its method by a blank line as a step of its own", () => {
    const v = make("class A {\n  void |a() {}\n  /** Doc B. */\n\n  void b() {}\n}", java);
    moveStatementDown(v);
    expect(show(v)).toBe("class A {\n  /** Doc B. */\n  void |a() {}\n\n  void b() {}\n}");
  });

  it("moves a method down past one with a Java `/***` Javadoc", () => {
    const v = make("class A {\n  void |a() {}\n  /*** Doc B. */\n  void b() {}\n}", java);
    moveStatementDown(v);
    expect(show(v)).toBe("class A {\n  /*** Doc B. */\n  void b() {}\n  void |a() {}\n}");
  });

  it("leaves a Rust `/*! */` crate doc at the top when moving the first function down", () => {
    const v = make("/*!\n * Crate docs.\n */\nfn |a() {}\nfn b() {}", rust);
    moveStatementDown(v);
    expect(show(v)).toBe("/*!\n * Crate docs.\n */\nfn b() {}\nfn |a() {}");
  });

  it("moves a method down past one whose multi-line Javadoc ends with a `//` comment", () => {
    const v = make(
      "class A {\n  void |a() {}\n  /**\n   * Doc B.\n\n   * More.\n   */ // note\n  void b() {}\n}",
      java,
    );
    moveStatementDown(v);
    expect(show(v)).toBe(
      "class A {\n  /**\n   * Doc B.\n\n   * More.\n   */ // note\n  void b() {}\n  void |a() {}\n}",
    );
  });

  it("moves down past a Rust `/***` comment as a step of its own", () => {
    const v = make("fn |a() {}\n/*** Section ***/\nfn b() {}", rust);
    moveStatementDown(v);
    expect(show(v)).toBe("/*** Section ***/\nfn |a() {}\nfn b() {}");
  });

  it("moves down past a `//` comment above the next method as a step of its own", () => {
    const v = make("class E {\n  |a() {\n    x();\n  }\n  // b\n  /** Doc. */\n  b() {\n    y();\n  }\n}", typescript);
    moveStatementDown(v);
    expect(show(v)).toBe("class E {\n  // b\n  |a() {\n    x();\n  }\n  /** Doc. */\n  b() {\n    y();\n  }\n}");
  });

  it("still moves up into an `if` whose condition holds a function", () => {
    const v = make("if (xs.some((x) => x)) {\n  a();\n}\n|b();", javascript);
    moveStatementUp(v);
    expect(show(v)).toBe("if (xs.some((x) => x)) {\n  a();\n  |b();\n}");
  });
});

describe("Move Statement in JSON", () => {
  /** `|` marks the caret; brackets are the document's own here. */
  const at = (text: string, ext: Extension = json) => {
    const v = make("", ext);
    v.dispatch({ changes: { from: 0, insert: text.replace("|", "") }, selection: { anchor: text.indexOf("|") } });
    return v;
  };

  it("keeps a comma after every member but the last", () => {
    const v = at('{\n  "a": 1,\n  |"b": 2\n}');
    moveStatementUp(v);
    expect(show(v)).toBe('{\n  |"b": 2,\n  "a": 1\n}');
    moveStatementDown(v);
    expect(show(v)).toBe('{\n  "a": 1,\n  |"b": 2\n}');
  });

  it("keeps the commas of array elements and of a member spanning several lines", () => {
    const v = at("[\n  1,\n  |2\n]");
    moveStatementUp(v);
    expect(show(v)).toBe("[\n  |2,\n  1\n]");
    const w = at('{\n  "a": 1,\n  |"b": {\n    "x": [1, 2]\n  }\n}');
    moveStatementUp(w);
    expect(show(w)).toBe('{\n  |"b": {\n    "x": [1, 2]\n  },\n  "a": 1\n}');
  });

  it("moves into a nested object and out of it again, with the commas of both", () => {
    const v = at('{\n  "a": {\n    "x": 1\n  },\n  |"b": 2\n}');
    moveStatementUp(v);
    expect(show(v)).toBe('{\n  "a": {\n    "x": 1,\n    |"b": 2\n  }\n}');
    moveStatementDown(v);
    expect(show(v)).toBe('{\n  "a": {\n    "x": 1\n  },\n  |"b": 2\n}');
  });

  it("never moves anything out of the top-level value", () => {
    for (const [text, up] of [
      ['{\n  |"a": 1,\n  "b": 2\n}', true],
      ['{\n  "a": 1,\n  |"b": 2\n}', false],
      ['|{\n  "a": 1\n}', false],
    ] as const) {
      const v = at(text);
      (up ? moveStatementUp : moveStatementDown)(v);
      expect(show(v)).toBe(text);
    }
  });

  it("puts the comma before a trailing comment", () => {
    const jsonc = [
      json,
      commentTokens({
        id: "jsonc",
        name: "JSON with Comments",
        extensions: ["jsonc"],
        uiMode: "JSON",
        lineComment: "//",
        blockComment: ["/*", "*/"],
        indent: { tabSize: 2, insertSpaces: true },
      }),
    ];
    const v = at('{\n  "a": 1, // one\n  |"b": 2 // two\n}', jsonc);
    moveStatementUp(v);
    expect(show(v)).toBe('{\n  |"b": 2, // two\n  "a": 1 // one\n}');
  });
});

describe("occurrences", () => {
  it("⌃G from a caret selects the word, then whole-word matches after the last added one", () => {
    const v = make("fo|o foobar foo foo");
    expect(nextOccurrence(v)).toBe("selected");
    expect(show(v)).toBe("[foo] foobar foo foo");
    expect(nextOccurrence(v)).toBe("added");
    expect(show(v)).toBe("[foo] foobar [foo] foo");
  });

  it("matches inside words for a selection made by hand", () => {
    const v = make("[foo] foobar foo");
    nextOccurrence(v);
    expect(show(v)).toBe("[foo] [foo]bar foo");
  });

  it("does not extend a selection into an overlapping match when wrapping", () => {
    const v = make("ban[ana]");
    expect(nextOccurrence(v)).toBe("notFound");
    expect(nextOccurrence(v)).toBe("none");
    expect(show(v)).toBe("ban[ana]");
    v.dispatch(v.state.replaceSelection("X"));
    expect(v.state.doc.toString()).toBe("banX");
  });

  it("still adds an adjacent match on wrap", () => {
    const v = make("ana[ana]");
    expect(nextOccurrence(v)).toBe("notFound");
    expect(nextOccurrence(v)).toBe("added");
    expect(show(v)).toBe("[ana][ana]");
  });

  it("reports nothing found once, then searches from the top", () => {
    const v = make("foo x [foo]");
    expect(nextOccurrence(v)).toBe("notFound");
    expect(nextOccurrence(v)).toBe("added");
    expect(show(v)).toBe("[foo] x [foo]");
  });

  it("⌃⌘G from a caret selects whole-word occurrences only", () => {
    const v = make("a|b abc ab");
    selectAllOccurrences(v);
    expect(show(v)).toBe("[ab] abc [ab]");
  });

  it("selects complete words containing supplementary letters from a caret", () => {
    const v = make("𠮷|田 田 𠮷田");
    selectAllOccurrences(v);
    expect(show(v)).toBe("[𠮷田] 田 [𠮷田]");
  });

  it("selects the full word even from inside its first surrogate pair", () => {
    const v = make("𠮷田 田 𠮷田");
    v.dispatch({ selection: { anchor: 1 } });
    expect(nextOccurrence(v)).toBe("selected");
    expect(show(v)).toBe("[𠮷田] 田 𠮷田");
    expect(nextOccurrence(v)).toBe("added");
    expect(show(v)).toBe("[𠮷田] 田 [𠮷田]");
  });

  it("keeps a supplementary letter at the end of the word", () => {
    const v = make("田|𠮷 田 田𠮷");
    selectAllOccurrences(v);
    expect(show(v)).toBe("[田𠮷] 田 [田𠮷]");
  });

  it("skips matches next to supplementary letters or digits but not emoji", () => {
    const v = make("f|oo 𠮷foo foo𝟙 😀foo");
    nextOccurrence(v);
    nextOccurrence(v);
    expect(show(v)).toBe("[foo] 𠮷foo foo𝟙 😀[foo]");
  });

  it("⌃⇧G keeps the whole-word run going", () => {
    const v = make("|ab abc ab ab");
    nextOccurrence(v);
    nextOccurrence(v);
    nextOccurrence(v);
    unselectOccurrence(v);
    nextOccurrence(v);
    expect(show(v)).toBe("[ab] abc [ab] [ab]");
  });
});

describe("folded lines", () => {
  const braces = foldService.of((state, from, to) => {
    const line = state.doc.lineAt(from);
    if (!line.text.endsWith("{")) return null;
    const close = state.doc.toString().indexOf("}", to);
    return close > to ? { from: to, to: close } : null;
  });
  const folded = () => {
    const v = make("x\nf() {\n  a;\n}\ny", [braces, codeFolding()]);
    v.dispatch({ effects: foldEffect.of({ from: 7, to: 13 }), selection: { anchor: 3 } });
    return v;
  };

  it("⌘D on a folded region's line duplicates the whole folded block", () => {
    const v = folded();
    duplicateLineOrSelection(v);
    expect(v.state.doc.toString()).toBe("x\nf() {\n  a;\n}\nf() {\n  a;\n}\ny");
    expect(v.state.selection.main.head).toBe(16);
  });

  it("Duplicate Entire Lines on a folded region's line copies the whole folded block", () => {
    const v = folded();
    v.dispatch({ selection: { anchor: 2, head: 4 } });
    duplicateEntireLines(v);
    expect(v.state.doc.toString()).toBe("x\nf() {\n  a;\n}\nf() {\n  a;\n}\ny");
    expect(v.state.selection.main).toMatchObject({ anchor: 15, head: 17 });

    const back = folded();
    back.dispatch({ selection: { anchor: 4, head: 2 } });
    duplicateEntireLines(back);
    expect(back.state.selection.main).toMatchObject({ anchor: 17, head: 15 });
  });

  it("Select Line at Caret on a folded region's line selects the whole folded block", () => {
    const v = folded();
    selectLineAtCaret(v);
    expect(v.state.selection.main).toMatchObject({ anchor: 2, head: 15 });
  });

  it("⌘⌫ on a folded region's line deletes the whole folded block", () => {
    const v = folded();
    deleteLine(v);
    expect(v.state.doc.toString()).toBe("x\ny");
  });
});

describe("Delete to Word Start", () => {
  it("deletes the whitespace before the caret and the word before it", () => {
    const v = make("foo bar  |");
    deleteWordBackward(v);
    expect(show(v)).toBe("foo |");
    const w = make("a.b(|");
    deleteWordBackward(w);
    expect(show(w)).toBe("a.b|");
  });
});

describe('in Different "CamelHumps" Mode', () => {
  function run(text: string, op: Parameters<typeof inDifferentHumpsMode>[0], camelHumps: boolean, times = 1) {
    const v = make(text);
    for (let i = 0; i < times; i++) inDifferentHumpsMode(op, { camelHumps, stops: "current" })(v);
    return show(v);
  }

  it("moves by humps while the setting is off", () => {
    expect(run("|parseHTMLDocument x", "right", false)).toBe("parse|HTMLDocument x");
    expect(run("|parseHTMLDocument x", "right", false, 2)).toBe("parseHTML|Document x");
    expect(run("x parseHTMLDocument|", "left", false)).toBe("x parseHTML|Document");
    expect(run("|snake_case_name", "right", false)).toBe("snake_|case_name");
  });

  it("moves by whole words while the setting is on", () => {
    expect(run("|parseHTMLDocument x", "right", true)).toBe("parseHTMLDocument| x");
    expect(run("x parseHTMLDocument|", "left", true)).toBe("x |parseHTMLDocument");
  });

  it("extends the selection from its anchor in the with Selection variants", () => {
    expect(run("|fooBarBaz", "selectRight", false, 2)).toBe("[fooBar]Baz");
    expect(run("fooBarBaz|", "selectLeft", false)).toBe("fooBar[Baz]");
    expect(run("|fooBar baz", "selectRight", true)).toBe("[fooBar] baz");
  });

  it("moves every caret, and leaves a selection at its edge without extending", () => {
    expect(run("|fooBar\n|bazQux", "right", false)).toBe("foo|Bar\nbaz|Qux");
    expect(run("[fooBar]Baz", "right", false)).toBe("fooBar|Baz");
    expect(run("foo[BarBaz]", "left", false)).toBe("foo|BarBaz");
  });

  it("deletes to the word start or end of the other mode", () => {
    expect(run("a.fooBar|", "deleteToStart", false)).toBe("a.foo|");
    expect(run("a.fooBar|", "deleteToStart", true)).toBe("a.|");
    expect(run("|fooBar.b", "deleteToEnd", false)).toBe("|Bar.b");
    expect(run("|fooBar.b", "deleteToEnd", true)).toBe("|.b");
    expect(run("foo [BarBaz] qux", "deleteToEnd", false)).toBe("foo | qux");
    expect(run("foo [BarBaz] qux", "deleteToEnd", true)).toBe("foo | qux");
    expect(run("aBc|\nxYz|", "deleteToStart", false)).toBe("a|\nx|");
  });

  it("does not delete in a read-only editor", () => {
    for (const camelHumps of [false, true]) {
      const v = make("foo|Bar", EditorState.readOnly.of(true));
      expect(inDifferentHumpsMode("deleteToStart", { camelHumps, stops: "current" })(v)).toBe(false);
      expect(inDifferentHumpsMode("deleteToEnd", { camelHumps, stops: "current" })(v)).toBe(false);
      expect(show(v)).toBe("foo|Bar");
    }
  });
});

describe("paste reformatting", () => {
  /** One unit deeper after a line ending in `{`. */
  const braceIndent = indentService.of((cx, pos) => {
    const line = cx.state.doc.lineAt(pos);
    if (line.number === 1) return 0;
    const prev = cx.state.doc.line(line.number - 1);
    const base = cx.lineIndent(prev.from);
    return prev.text.trimEnd().endsWith("{") ? base + 2 : base;
  });
  const paste = (v: EditorView, text: string) =>
    v.dispatch({
      changes: { from: v.state.selection.main.from, to: v.state.selection.main.to, insert: text },
      userEvent: "input.paste",
    });

  it("indents each pasted line (IDEA's default)", () => {
    const v = make("if {\n|\n}", [braceIndent, pasteReindentFilter("indentEachLine")]);
    paste(v, "a();\n      b();\n  c();");
    expect(v.state.doc.toString()).toBe("if {\n  a();\n  b();\n  c();\n}");
  });

  it("starts a block pasted at a line's indentation at the proper indent", () => {
    const v = make("if {\n|\n}", [braceIndent, pasteReindentFilter("indentBlock")]);
    paste(v, "a();\n    b();\n  c();");
    expect(v.state.doc.toString()).toBe("if {\n  a();\n    b();\n  c();\n}");
  });

  it("pastes onto a blank line at the previous line's indent when the language has no indent engine", () => {
    const doc = "service:\n  database:\n    query-timeout: 30\n    pool:\n      validation-query: SELECT 1\n";
    const v = make(doc + "|", [yaml, pasteReindentFilter("indentEachLine")]);
    paste(v, "query-timeout: 30");
    expect(v.state.doc.toString()).toBe(doc + "      query-timeout: 30");
  });

  it("pastes a block onto a blank line at the indent of the nearest non-empty line above", () => {
    const v = make("outer:\n  key: 1\n\n|\ntrailing: 2", [yaml, pasteReindentFilter("indentBlock")]);
    paste(v, "a: 1\n      b: 2");
    expect(v.state.doc.toString()).toBe("outer:\n  key: 1\n\n  a: 1\n  b: 2\ntrailing: 2");
  });

  it.each(["indentEachLine", "indentBlock"] as const)(
    "keeps column 0 in YAML (%s) when the user deletes auto-inserted indentation before pasting",
    (mode) => {
      const block = "test:\n  test2:\n    test3: xxx";
      const v = make(block + "|", [yaml, pasteReindentFilter(mode)]);
      insertNewlineAndIndent(v);
      while (v.state.doc.lineAt(v.state.selection.main.head).text.length > 0) deleteCharBackward(v);
      paste(v, block);
      expect(v.state.doc.toString()).toBe(`${block}\n${block}`);
    },
  );

  it("keeps column 0 in YAML across an extra Enter after clearing indentation", () => {
    const block = "test:\n  test2:\n    test3: xxx";
    const v = make(block + "|", [yaml, pasteReindentFilter("indentEachLine")]);
    insertNewlineAndIndent(v);
    indentLess(v);
    indentLess(v);
    insertNewlineAndIndent(v);
    paste(v, block);
    expect(v.state.doc.toString()).toBe(`${block}\n\n${block}`);
  });

  it("clears the explicit column-0 override once the caret moves away and returns", () => {
    const block = "test:\n  test2:\n    test3: xxx";
    const v = make(block + "|", [yaml, pasteReindentFilter("indentEachLine")]);
    insertNewlineAndIndent(v);
    while (v.state.doc.lineAt(v.state.selection.main.head).text.length > 0) deleteCharBackward(v);
    const blankPos = v.state.selection.main.head;
    v.dispatch({ selection: { anchor: 0 } });
    v.dispatch({ selection: { anchor: blankPos } });
    paste(v, "sibling: yyy");
    expect(v.state.doc.toString()).toBe(`${block}\n    sibling: yyy`);
  });

  it("keeps an explicit YAML indent when a root key follows below", () => {
    const doc = "test:\n  test2:\n    test3: xxx\n  |\ntrailing: 1";
    const v = make(doc, [yaml, pasteReindentFilter("indentEachLine")]);
    paste(v, "sibling:\n  leaf: 2");
    expect(v.state.doc.toString()).toBe("test:\n  test2:\n    test3: xxx\n  sibling:\n    leaf: 2\ntrailing: 1");
  });

  it("still indents onto the kept auto-indent in YAML for multi-line and single-line pastes", () => {
    const block = "test:\n  test2:\n    test3: xxx";
    const multi = make(block + "|", [yaml, pasteReindentFilter("indentEachLine")]);
    insertNewlineAndIndent(multi);
    paste(multi, block);
    expect(multi.state.doc.toString()).toBe(`${block}\n    test:\n      test2:\n        test3: xxx`);

    const single = make(block + "|", [yaml, pasteReindentFilter("indentEachLine")]);
    insertNewlineAndIndent(single);
    paste(single, "test4: yyy");
    expect(single.state.doc.toString()).toBe(`${block}\n    test4: yyy`);
  });

  describe.each(["indentEachLine", "indentBlock"] as const)("YAML nesting (%s)", (mode) => {
    /** Pastes at `^`: `make` reads the `|` of a block scalar as a caret. */
    const pasteYaml = (text: string, clip: string, enter = false) => {
      const at = text.indexOf("^");
      const v = make("", [appYaml, pasteReindentFilter(mode)]);
      v.dispatch({ changes: { from: 0, insert: text.replace("^", "") }, selection: { anchor: at } });
      if (enter) insertNewlineAndIndent(v);
      paste(v, clip);
      return v.state.doc.toString();
    };

    it("keeps a paste inside an empty key that has a sibling below", () => {
      expect(pasteYaml("a:\n  b:^\n  c: 1", "p: 1", true)).toBe("a:\n  b:\n    p: 1\n  c: 1");
      expect(pasteYaml("a:\n  b:\n    ^\n  c: 1", "p:\n  q: 1\nr: 2")).toBe(
        "a:\n  b:\n    p:\n      q: 1\n    r: 2\n  c: 1",
      );
    });

    it.each([
      ["a script", "run: |\n  c\n  d", "run: |\n      c\n      d"],
      ["a script in a list item", "- run: |\n    c\n    d", "- run: |\n        c\n        d"],
      ["a script that starts with a dash", "- run: >-\n    - c", "- run: >-\n        - c"],
      ["a script and the keys after it", "- run: |\n      c\n    env: 1", "- run: |\n        c\n      env: 1"],
      ["a script and the items after it", "- run: |\n      c\n  - d: 1", "- run: |\n        c\n    - d: 1"],
      ["a script and the key after its list", "run: |\n      c\n    d: 1", "run: |\n      c\n    d: 1"],
    ])("keeps the nesting of %s", (_name, clip, expected) => {
      expect(pasteYaml("a:\n  b:\n    ^", clip)).toBe(`a:\n  b:\n    ${expected}`);
    });

    it("keeps the keys of a pasted list item in the item", () => {
      const doc = "a:\n  - b: 1\n  ^";
      expect(pasteYaml(doc, "- p: 1\n  q: 2")).toBe("a:\n  - b: 1\n  - p: 1\n    q: 2");
      expect(pasteYaml(doc, "- p: 1\n  q:\n  - 2")).toBe("a:\n  - b: 1\n  - p: 1\n    q:\n    - 2");
      expect(pasteYaml(doc, "- p: 1\n    q: 2\n  - r: 3")).toBe("a:\n  - b: 1\n  - p: 1\n    q: 2\n  - r: 3");
    });

    it("pastes a list item or a key after a block scalar, not into it", () => {
      const doc = "a:\n  - run: |\n      b\n";
      const step = "- run: |\n    c\n    d";
      for (const tail of ["", "\nz: 1"]) {
        expect(pasteYaml(`${doc}  ^${tail}`, step)).toBe(`${doc}  - run: |\n      c\n      d${tail}`);
        expect(pasteYaml(`${doc}    ^${tail}`, "env: 1")).toBe(`${doc}    env: 1${tail}`);
      }
    });

    it("treats # and dashes as text inside a block scalar", () => {
      expect(pasteYaml("run: |\n  a\n  ^\n  b", "    c\n  # d")).toBe("run: |\n  a\n  c\n  # d\n  b");
      expect(pasteYaml("- |\n  ^", "c <<E\n- d: 1\nE")).toBe("- |\n  c <<E\n  - d: 1\n  E");
    });

    it.each([
      ["a:\n  - b: ^", "x\n    c: y\n  - b: z", "a:\n  - b: x\n    c: y\n  - b: z"],
      ["a:\n    - x^", "\n    - y\n    - z", "a:\n    - x\n    - y\n    - z"],
      ["a:\n  b: 1\n    ^\n  d: 1", "c: 2", "a:\n  b: 1\n  c: 2\n  d: 1"],
      ["a:\n  b:\n      ^\n    c: 1", "d: 1", "a:\n  b:\n    d: 1\n    c: 1"],
      ["a:\n  b:\n    ^\n  c: 1", "- d: 1", "a:\n  b:\n  - d: 1\n  c: 1"],
      ["a:\n  b: |\n    c\n  ^\n    d", "e", "a:\n  b: |\n    c\n    e\n    d"],
      ["a:\n  b: 1\n^c: 2", "  d: 3\n", "a:\n  b: 1\n  d: 3\nc: 2"],
    ])("leaves a paste into %j that already fits", (text, clip, expected) => {
      expect(pasteYaml(text, clip)).toBe(expected);
    });
  });
});

describe("closing quotes", () => {
  it("steps over the closing quote of an existing string literal", () => {
    const v = make('f("ab|");', [javascript, skipClosingQuote]);
    expect(closesStringAt(v.state, v.state.selection.main.head, '"')).toBe(true);
    expect(closesStringAt(v.state, 2, '"')).toBe(false);
    const handled = v.state.facet(EditorView.inputHandler).some((h) => h(v, 5, 5, '"', () => v.state.update({})));
    expect(handled).toBe(true);
    expect(show(v)).toBe('f("ab"|);');
  });
});

describe("folding actions", () => {
  const braces = foldService.of((state, from, to) => {
    const line = state.doc.lineAt(from);
    if (!line.text.trimEnd().endsWith("{")) return null;
    let depth = 0;
    for (let pos = to - 1; pos < state.doc.length; pos++) {
      const ch = state.doc.sliceString(pos, pos + 1);
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) return { from: to, to: pos };
    }
    return null;
  });
  const text = "a {\n  b {\n    c;\n  }\n}\nd {\n}\n";
  const state = (sel?: { anchor: number; head?: number }) =>
    EditorState.create({ doc: text, selection: sel, extensions: [braces, codeFolding()] });
  const foldedOf = (s: EditorState) => {
    const out: number[] = [];
    foldedRanges(s).between(0, s.doc.length, (a) => void out.push(s.doc.lineAt(a).number));
    return out.sort((a, b) => a - b);
  };

  it("Collapse All folds nested regions too; with a selection only those inside it", () => {
    let s = state();
    s = s.update({ effects: collapseAllEffects(s) }).state;
    expect(foldedOf(s)).toEqual([1, 2, 6]);
    s = state({ anchor: 4, head: 21 });
    s = s.update({ effects: collapseAllEffects(s) }).state;
    expect(foldedOf(s)).toEqual([2]);
  });

  it("collapses and expands recursively", () => {
    let s = state({ anchor: 1 });
    s = s.update({ effects: collapseRecursivelyEffects(s, 1) }).state;
    expect(foldedOf(s)).toEqual([1, 2]);
    s = s.update({ effects: expandRecursivelyEffects(s, 1) }).state;
    expect(foldedOf(s)).toEqual([]);
  });

  it("⌘. folds a selection without its trailing line break and toggles the region at a caret", () => {
    let s = state({ anchor: 4, head: 23 });
    const fold = foldSelectionEffects(s)[0]!;
    expect(fold.is(foldEffect) && fold.value).toEqual({ from: 4, to: 22 });
    s = state({ anchor: 12 });
    s = s.update({ effects: foldSelectionEffects(s) }).state;
    expect(foldedOf(s)).toEqual([2]);
    s = s.update({ effects: foldSelectionEffects(s) }).state;
    expect(foldedOf(s)).toEqual([]);
  });
});

describe("column selection", () => {
  it("keeps the block in visual columns across tabs", () => {
    const v = make("\tab\n    cd", [columnModeExtension, EditorState.tabSize.of(4)]);
    v.dispatch({ selection: { anchor: 1 } });
    toggleColumnMode(v);
    extendBlock(v, 1, 0);
    extendBlock(v, 0, 1);
    expect(v.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [1, 2],
      [8, 9],
    ]);
  });
});

describe("error stripe", () => {
  it("picks the nearest mark within the tolerance", () => {
    const marks = [
      { top: 10, bottom: 12, pos: 1 },
      { top: 30, bottom: 32, pos: 2 },
    ];
    expect(nearestMark(marks, 15)?.pos).toBe(1);
    expect(nearestMark(marks, 27)?.pos).toBe(2);
    expect(nearestMark(marks, 21)).toBeNull();
  });

  it("finds the scrollbar thumb the marks must let through", () => {
    // Nothing to scroll: no thumb.
    expect(scrollbarThumb(0, 400, 400)).toBeNull();
    expect(scrollbarThumb(0, 401, 400)).toBeNull();
    expect(scrollbarThumb(0, 402, 400)).not.toBeNull();
    // A quarter of the document visible: a 100px thumb, at the top, then at the bottom.
    expect(scrollbarThumb(0, 1600, 400)).toEqual({ top: 0, bottom: 100 });
    expect(scrollbarThumb(1200, 1600, 400)).toEqual({ top: 300, bottom: 400 });
    // A long document keeps the 32px minimum thumb; halfway down it sits mid-track.
    expect(scrollbarThumb(49800, 100000, 400)).toEqual({ top: 184, bottom: 216 });
  });

  it("unfolds what hides the target line", () => {
    const s = EditorState.create({ doc: "f {\n  x\n}", extensions: [codeFolding()] }).update({
      effects: foldEffect.of({ from: 3, to: 8 }),
    }).state;
    expect(unfoldAround(s, 0)).toHaveLength(1);
  });
});

describe("gutter drag", () => {
  it("selects whole lines in either direction", () => {
    const s = EditorState.create({ doc: "a\nb\nc\nd" });
    expect(lineRangeSelection(s, 2, 3).main).toMatchObject({ anchor: 2, head: 6 });
    expect(lineRangeSelection(s, 3, 1).main).toMatchObject({ anchor: 6, head: 0 });
    expect(lineRangeSelection(s, 4, 4).main).toMatchObject({ anchor: 6, head: 7 });
  });
});

describe("Move Caret to Matching Brace", () => {
  it("jumps between braces, else to the unclosed opening brace", () => {
    const s = EditorState.create({ doc: "f(a, [b], c)" });
    expect(matchBraceTarget(s, 1)).toBe(12);
    expect(matchBraceTarget(s, 12)).toBe(1);
    expect(matchBraceTarget(s, 3)).toBe(1);
  });
});

describe("overwrite mode", () => {
  it("replaces the characters after the caret, never the line break", () => {
    const v = make("ab|cd\nx", overwriteField);
    toggleOverwrite(v);
    expect(v.dom.classList.contains("cm-openidea-blockCaret")).toBe(true);
    const type = (text: string) =>
      v.state
        .facet(EditorView.inputHandler)
        .some((h) => h(v, v.state.selection.main.from, v.state.selection.main.to, text, () => v.state.update({})));
    type("XYZ");
    expect(show(v)).toBe("abXYZ|\nx");
  });

  it.each(["你", "😀", ""])("overwrites only the IME commit %j, leaving previews reversible", async (commit) => {
    const v = make("|abc", [overwriteField, history()]);
    toggleOverwrite(v);
    const composition = (type: string, data: string) =>
      v.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
    composition("compositionstart", "");
    for (const text of ["ni", commit]) {
      composition("compositionupdate", text);
      const to = v.state.selection.main.head;
      const insert = () =>
        v.state.update({
          changes: { from: 0, to, insert: text },
          selection: { anchor: text.length },
          userEvent: "input.type.compose",
        });
      if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, 0, to, text, insert))) v.dispatch(insert());
    }
    composition("compositionend", commit);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(show(v)).toBe(commit ? commit + "|bc" : "|abc");
    if (commit) {
      undo(v);
      expect(show(v)).toBe("|abc");
    }
  });

  it("overwrites one code point per typed character without splitting surrogate pairs", () => {
    for (const [text, typed, after] of [
      ["|abc", "😀", "😀|bc"],
      ["|abc", "𠮷", "𠮷|bc"],
      ["|abcd", "👩‍💻", "👩‍💻|d"],
      ["|abc", "🇨🇦", "🇨🇦|c"],
      ["|abc", "e\u0301", "e\u0301|c"],
      ["|ab\n|😀c", "😀", "😀|b\n😀|c"],
      ["|😀bc", "XY", "XY|c"],
      ["|a😀bc", "𠮷XY", "𠮷XY|c"],
      ["|a\nb", "😀X", "😀X|\nb"],
      ["|😀b", "A", "A|b"],
      ["|ab😀c", "XYZ", "XYZ|c"],
      ["|是\u200D全角", "非", "非|\u200D全角"],
      // A DOM change from 😀 to 🨀 arrives as the new high surrogate alone.
      ["|😀b", "\ud83e", "\ud83e|\ude00b"],
    ]) {
      const v = make(text!, overwriteField);
      toggleOverwrite(v);
      v.state.facet(EditorView.inputHandler).some((h) => h(v, 0, 0, typed!, () => v.state.update({})));
      expect(show(v)).toBe(after);
    }
    // A caret between the halves of a pair (Go to Line:Column can put it there) replaces nothing on its own.
    const v = make("|😀b", overwriteField);
    toggleOverwrite(v);
    v.dispatch({ selection: { anchor: 1 } });
    v.state.facet(EditorView.inputHandler).some((h) => h(v, 1, 1, "", () => v.state.update({})));
    expect(v.state.doc.toString()).toBe("😀b");
  });
});

describe("caret blink", () => {
  const caret = (appearance: object) => caretExtension(validateEditorExtras({ appearance }));
  const scrolling = (v: EditorView) => v.dom.classList.contains("cm-openidea-scrolling");

  it("does not blink while the editor scrolls, and blinks again shortly after", () => {
    vi.useFakeTimers();
    try {
      const v = make("ab|c", caret({ caretBlinking: true }));
      v.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(scrolling(v)).toBe(true);
      // Each scroll event starts the pause again.
      vi.advanceTimersByTime(CARET_BLINK_RESUME_MS - 10);
      v.scrollDOM.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(CARET_BLINK_RESUME_MS - 10);
      expect(scrolling(v)).toBe(true);
      vi.advanceTimersByTime(10);
      expect(scrolling(v)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is only in an editor whose caret blinks, and clears the pause when reconfigured away", () => {
    const still = make("ab|c", caret({ caretBlinking: false }));
    still.scrollDOM.dispatchEvent(new Event("scroll"));
    expect(scrolling(still)).toBe(false);
    const slot = new Compartment();
    const v = make("ab|c", slot.of(caret({ caretBlinking: true })));
    v.scrollDOM.dispatchEvent(new Event("scroll"));
    expect(scrolling(v)).toBe(true);
    v.dispatch({ effects: slot.reconfigure([]) });
    expect(scrolling(v)).toBe(false);
  });

  it("applies VS Code blink styles (smooth, phase, expand) and period only while blinking is on", () => {
    for (const style of ["smooth", "phase", "expand"] as const) {
      const v = make(
        "ab|c",
        caret({ caretBlinking: true, caretBlinkPeriod: 420, smoothCaretBlinking: true, caretBlinkStyle: style }),
      );
      expect(v.dom.classList.contains("cm-openidea-smoothCaretBlink")).toBe(true);
      expect(v.dom.classList.contains(`cm-openidea-caretBlink-${style}`)).toBe(true);
      expect(v.dom.style.getPropertyValue("--openidea-caret-blink-period")).toBe("420ms");
    }
    // Unknown values fall back to smooth; disabling caretBlinking removes the blink animation class.
    const fallback = make("ab|c", caret({ caretBlinking: true, smoothCaretBlinking: true, caretBlinkStyle: "other" }));
    expect(fallback.dom.classList.contains("cm-openidea-caretBlink-smooth")).toBe(true);

    const solid = make("ab|c", caret({ caretBlinking: false, smoothCaretBlinking: true, caretBlinkStyle: "expand" }));
    expect(solid.dom.classList.contains("cm-openidea-smoothCaretBlink")).toBe(true);
    expect(solid.dom.className).not.toMatch(/cm-openidea-caretBlink-/);
  });

  it("restarts smooth caret blink on selection changes and cleans up on reconfigure", () => {
    const slot = new Compartment();
    const v = make(
      "ab|c",
      slot.of(caret({ caretBlinking: true, smoothCaretBlinking: true, caretBlinkStyle: "phase" })),
    );
    const layer = v.scrollDOM.querySelector(".cm-cursorLayer")!;
    expect(layer.classList.contains("cm-openidea-blinkAlt")).toBe(false);
    v.dispatch({ selection: { anchor: 1 } });
    expect(layer.classList.contains("cm-openidea-blinkAlt")).toBe(true);
    v.dispatch({ selection: { anchor: 0 } });
    expect(layer.classList.contains("cm-openidea-blinkAlt")).toBe(false);
    v.dispatch({ selection: { anchor: 1 } });
    expect(layer.classList.contains("cm-openidea-blinkAlt")).toBe(true);
    v.dispatch({ effects: slot.reconfigure([]) });
    expect(layer.classList.contains("cm-openidea-blinkAlt")).toBe(false);
  });
});

describe("smooth caret", () => {
  const caret = (appearance: object) => caretExtension(validateEditorExtras({ appearance }));

  /** A view with smooth movement on a 100px screen: jsdom has no layout, so every caret is on screen. */
  const smoothCaret = (text = "ab|c") => {
    const v = make(text, caret({ smoothCaretMovement: true }));
    v.coordsAtPos = () => ({ left: 0, right: 0, top: 0, bottom: 10 });
    v.scrollDOM.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    return v;
  };
  const measure = (v: EditorView) => (v as unknown as { measure(): void }).measure();
  const glides = (v: EditorView) =>
    v.scrollDOM.querySelector(".cm-cursorLayer")!.classList.contains("cm-openidea-caretGlide");
  const pointer = (v: EditorView) => {
    const win = v.dom.ownerDocument.defaultView!;
    return {
      press: (x = 0, y = 0) =>
        v.dom.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: x, clientY: y })),
      move: (x: number, y = 0) =>
        win.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y })),
      release: () => win.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })),
    };
  };

  it("marks the editor for smooth blinking and the chosen movement curve", () => {
    const v = make(
      "ab|c",
      caret({ smoothCaretBlinking: true, smoothCaretMovement: true, caretMovementStyle: "gliding" }),
    );
    expect(v.dom.classList.contains("cm-openidea-smoothCaretBlink")).toBe(true);
    expect(v.dom.classList.contains("cm-openidea-caretMotion-gliding")).toBe(true);
    const plain = make("ab|c", caret({ smoothCaretBlinking: false, smoothCaretMovement: false }));
    expect(plain.dom.className).not.toMatch(/smoothCaretBlink|caretMotion/);
  });

  it("glides selection moves and typing, and snaps on non-selection document edits or off-screen jumps", () => {
    const v = smoothCaret();
    v.dispatch({ selection: { anchor: 1 } });
    // Glide turns on synchronously before measure so drawSelection cannot beat it in the measure queue.
    expect(glides(v)).toBe(true);
    measure(v);
    expect(glides(v)).toBe(true);

    // Typing glides like VS Code's `cursorSmoothCaretAnimation: "on"`.
    v.dispatch({ changes: { from: 1, insert: "x" }, selection: { anchor: 2 } });
    measure(v);
    expect(glides(v)).toBe(true);

    // A non-selection document edit (e.g. external reload/format) snaps.
    v.dispatch({ changes: { from: 0, insert: "y" } });
    expect(glides(v)).toBe(false);

    // Off-screen moves cancel the glide on measure.
    v.coordsAtPos = () => ({ left: 0, right: 0, top: 200, bottom: 210 });
    v.dispatch({ selection: { anchor: 0 } });
    measure(v);
    expect(glides(v)).toBe(false);
  });

  it("glides a pointer selection that picks a range but not a drag", () => {
    const v = smoothCaret();
    const p = pointer(v);

    p.press();
    v.dispatch({ selection: { anchor: 0, head: 2 }, userEvent: "select.pointer" });
    measure(v);
    expect(glides(v)).toBe(true);
    p.release();

    p.press();
    p.move(40);
    v.dispatch({ selection: { anchor: 0, head: 2 }, userEvent: "select.pointer" });
    measure(v);
    expect(glides(v)).toBe(false);
    p.release();

    p.press();
    p.release();
    v.dispatch({ selection: { anchor: 1 }, userEvent: "select.pointer" });
    measure(v);
    expect(glides(v)).toBe(true);
  });

  it("cancels only the caret's movement transitions when a drag starts", () => {
    const v = smoothCaret();
    const p = pointer(v);
    p.press();
    v.dispatch({ selection: { anchor: 0 }, userEvent: "select.pointer" });
    measure(v);
    expect(glides(v)).toBe(true);

    const caret = v.scrollDOM.querySelector(".cm-cursor") as HTMLElement;
    const cancelled: string[] = [];
    (caret as unknown as { getAnimations: () => Animation[] }).getAnimations = () => [
      { transitionProperty: "left", cancel: () => cancelled.push("left") } as unknown as Animation,
      { transitionProperty: "opacity", cancel: () => cancelled.push("opacity") } as unknown as Animation,
      { animationName: "cm-blink2", cancel: () => cancelled.push("blink") } as unknown as Animation,
    ];
    p.move(40);
    v.dispatch({ selection: { anchor: 0, head: 2 }, userEvent: "select.pointer" });
    expect(cancelled).toEqual(["left"]);
    expect(glides(v)).toBe(false);
    p.release();
  });

  it("clears the glide when the caret extension is reconfigured away", () => {
    const slot = new Compartment();
    const v = make("ab|c", slot.of(caret({ smoothCaretMovement: true })));
    v.coordsAtPos = () => ({ left: 0, right: 0, top: 0, bottom: 10 });
    v.scrollDOM.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    const layer = v.scrollDOM.querySelector(".cm-cursorLayer")!;
    v.dispatch({ selection: { anchor: 1 } });
    measure(v);
    expect(glides(v)).toBe(true);
    v.dispatch({ effects: slot.reconfigure([]) });
    expect(layer.classList.contains("cm-openidea-caretGlide")).toBe(false);
  });

  it("keeps the caret in place when a drag starts before the click's measure runs", () => {
    const v = smoothCaret();
    const p = pointer(v);
    p.press();
    v.dispatch({ selection: { anchor: 0 }, userEvent: "select.pointer" });
    p.move(40);
    v.dispatch({ selection: { anchor: 0, head: 2 }, userEvent: "select.pointer" });
    measure(v);
    expect(glides(v)).toBe(false);
    p.release();
  });

  it("keeps the caret with the pointer when a drag empties the selection or selects zero-width lines", () => {
    const v = smoothCaret();
    const p = pointer(v);
    p.press();
    p.move(40);
    v.dispatch({ selection: { anchor: 0, head: 2 }, userEvent: "select.pointer" });
    v.dispatch({ selection: { anchor: 1 }, userEvent: "select.pointer" });
    measure(v);
    expect(v.state.selection.main.empty).toBe(true);
    expect(glides(v)).toBe(false);
    p.release();

    // Two empty ranges: the range count stays the same, so only the drag can stop the glide.
    const block = smoothCaret("|a|bc");
    const q = pointer(block);
    block.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(2)], 0) });
    measure(block);
    expect(glides(block)).toBe(true);
    q.press();
    q.move(40);
    block.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(3)], 0),
      userEvent: "select.pointer",
    });
    measure(block);
    expect(block.state.selection.ranges.every((r) => r.empty)).toBe(true);
    expect(glides(block)).toBe(false);
    q.release();
  });

  it("does not cancel an in-flight or pending click glide on unrelated non-selection updates", () => {
    const v = smoothCaret();
    const p = pointer(v);

    // Pending click measure survives a non-selection update before measure runs.
    p.press();
    v.dispatch({ selection: { anchor: 0 }, userEvent: "select.pointer" });
    v.dispatch({ effects: [] });
    measure(v);
    expect(glides(v)).toBe(true);
    p.release();

    // In-flight glide animation is not cancelled by a non-selection update (e.g. LSP/decoration refresh).
    const caretEl = v.scrollDOM.querySelector(".cm-cursor") as HTMLElement;
    const cancelled: string[] = [];
    (caretEl as unknown as { getAnimations: () => Animation[] }).getAnimations = () => [
      { transitionProperty: "left", cancel: () => cancelled.push("left") } as unknown as Animation,
    ];
    v.dispatch({ effects: [] });
    expect(cancelled).toEqual([]);
    expect(glides(v)).toBe(true);

    // A non-selection document change still cancels the glide immediately.
    v.dispatch({ changes: { from: 0, insert: "x" } });
    expect(cancelled).toEqual(["left"]);
    expect(glides(v)).toBe(false);
  });

  it("commits transition styles on existing carets when re-enabling glide after a drag", () => {
    const v = smoothCaret();
    const win = v.dom.ownerDocument.defaultView!;
    // Ensure a cursor element exists before a drag disables glide.
    v.dispatch({ selection: { anchor: 1 } });
    measure(v);
    const drag = pointer(v);
    drag.press();
    drag.move(40);
    v.dispatch({ selection: { anchor: 0, head: 2 }, userEvent: "select.pointer" });
    drag.release();
    measure(v);
    expect(glides(v)).toBe(false);

    const spy = vi.spyOn(win, "getComputedStyle");
    try {
      const p = pointer(v);
      p.press();
      v.dispatch({ selection: { anchor: 0 }, userEvent: "select.pointer" });
      p.release();
      measure(v);
      expect(glides(v)).toBe(true);
      const caretEl = v.scrollDOM.querySelector(".cm-cursor");
      expect(caretEl).not.toBeNull();
      expect(spy).toHaveBeenCalledWith(caretEl);
    } finally {
      spy.mockRestore();
    }
  });
});
