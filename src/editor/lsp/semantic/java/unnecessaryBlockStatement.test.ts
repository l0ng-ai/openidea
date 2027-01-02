import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  javaUnnecessaryBlockStatementFixes,
  javaUnnecessaryBlockStatementIntentions,
  unnecessaryBlockStatementAt,
  unnecessaryBlockStatementExtension,
  unnecessaryBlockStatements,
} from "./unnecessaryBlockStatement";

const ID = JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION;
const INTENTION_ID = "java.removeUnnecessaryBlock";
const MESSAGE = "Braces around this statement are unnecessary";
const LABEL = "Unwrap block";
const OPTION = "ignoreSwitchBranches";
const PATH = "/p/A.java";
const OTHER_PRODUCER = "other-producer";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");
await ensureLanguageSemantics("python");

interface ProfileEntry {
  enabled?: boolean;
  severity?: string;
  options?: Record<string, boolean>;
}

/** Sets the inspection's entry in the default profile. */
function setProfile(entry: ProfileEntry = {}) {
  const profile = Object.keys(entry).length ? { [ID]: entry } : {};
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

const setEnabled = (enabled: boolean) => setProfile({ enabled });
const setSeverity = (severity: string) => setProfile({ severity });
const setIgnoreSwitchBranches = (on: boolean) => setProfile({ options: { [OPTION]: on } });

beforeEach(() => setEnabled(true));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, OTHER_PRODUCER, []);
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  language?: Extension;
  path?: string;
  languageId?: string;
  uiMode?: string;
  plugin?: boolean;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, options: MountOptions = {}) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = {
    doc: 3,
    path: options.path ?? PATH,
    language: options.languageId ?? "java",
    uiMode: options.uiMode ?? "java",
    readOnly: options.readOnly ?? false,
  };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [
      lspDoc.of(ctx),
      options.language ?? javaWithInjections(),
      ...(options.plugin ? [unnecessaryBlockStatementExtension()] : []),
      ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

/** The document after the action at `¦`, or null when it isn't offered. */
function replace(marked: string, options?: MountOptions): string | null {
  const view = mount(marked, options);
  const action = javaUnnecessaryBlockStatementIntentions(view)[0];
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

function unmount(view: EditorView) {
  view.destroy();
  const at = views.indexOf(view);
  if (at >= 0) views.splice(at, 1);
}

const offsetsOf = (view: EditorView, needle: string, from = 0) => {
  const at = view.state.doc.toString().indexOf(needle, from);
  return { from: at, to: at + needle.length };
};

const inMethod = (body: string) => `class A { void m() { ${body} } }`;

/** The parsed state of `code`, as the matcher sees it. */
function stateOf(code: string): EditorState {
  const state = EditorState.create({ doc: code, extensions: [javaWithInjections()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({}).state;
}

/** The text of each reported block for `code`. */
const blocks = (code: string, ignoreSwitchBranches?: boolean) =>
  unnecessaryBlockStatements(stateOf(code), undefined, ignoreSwitchBranches).map((found) =>
    code.slice(found.from, found.blockTo),
  );

/** `code` after unwrapping its one reported block, or null when there isn't exactly one. */
function unwrapped(code: string, ignoreSwitchBranches?: boolean): string | null {
  const state = stateOf(code);
  const [found, ...rest] = unnecessaryBlockStatements(state, undefined, ignoreSwitchBranches);
  if (!found || rest.length) return null;
  return state.update({ changes: found.unwrap }).state.doc.toString();
}

describe("unnecessaryBlockStatements", () => {
  it.each([
    ["a block in a method body", inMethod("{ foo(); }")],
    ["several statements in a block", inMethod("{ int x = 1; x++; }")],
    ["a block with a comment", inMethod("{ /* c */ foo(); }")],
    ["a block in a constructor body", "class A { A() { { foo(); } } }"],
    ["a block in a static initializer", "class A { static { { foo(); } } }"],
    ["a block in an instance initializer", "class A { { { foo(); } } }"],
    ["a block in a lambda body", inMethod("Runnable r = () -> { { foo(); } };")],
    ["a block in a block inside an if body", inMethod("if (x) { { foo(); } }")],
    ["a block inside a loop body", inMethod("while (x) { { foo(); } }")],
    ["a block directly after a case label", inMethod("switch (x) { case 1: { foo(); } break; }")],
    ["a block directly after a default label", inMethod("switch (x) { default: { foo(); } }")],
    ["a block after a comment before a case label", inMethod("switch (x) { case 1: /* c */ { foo(); } }")],
  ])("reports %s", (_, code) => {
    expect(blocks(code)).toHaveLength(1);
  });

  it("reports blocks nested in try, catch and finally bodies", () => {
    const code = inMethod("try { { a(); } } catch (Exception e) { { b(); } } finally { { c(); } }");
    expect(blocks(code)).toEqual(["{ a(); }", "{ b(); }", "{ c(); }"]);
  });

  it("reports every nested block", () => {
    expect(blocks(inMethod("{ a(); } { b(); }"))).toEqual(["{ a(); }", "{ b(); }"]);
    expect(blocks(inMethod("{ { foo(); } }"))).toEqual(["{ { foo(); } }", "{ foo(); }"]);
  });

  it.each([
    ["a method body", "class A { void m() { foo(); } }"],
    ["a constructor body", "class A { A() { foo(); } }"],
    ["an if body", inMethod("if (x) { foo(); }")],
    ["an else body", inMethod("if (x) a(); else { foo(); }")],
    ["a for body", inMethod("for (;;) { foo(); }")],
    ["an enhanced for body", inMethod("for (int x : xs) { foo(); }")],
    ["a while body", inMethod("while (x) { foo(); }")],
    ["a do body", inMethod("do { foo(); } while (x);")],
    ["a try body", inMethod("try { foo(); } finally {}")],
    ["a catch body", inMethod("try {} catch (Exception e) { foo(); }")],
    ["a finally body", inMethod("try {} finally { foo(); }")],
    ["a synchronized body", inMethod("synchronized (this) { foo(); }")],
    ["a lambda body", inMethod("Runnable r = () -> { foo(); };")],
    ["a switch rule block", inMethod("switch (x) { case 1 -> { foo(); } default -> { bar(); } }")],
    [
      "rule blocks of a switch expression",
      inMethod("int r = switch (x) { case 1 -> { a(); b(); } default -> { yield c; } };"),
    ],
    [
      "a rule block of a switch argument",
      inMethod("foo(switch (x) { case A, B -> { int y = 1; yield y; } default -> 2; });"),
    ],
    ["a rule block after a comment", inMethod("int r = switch (x) { case 1 -> /* c */ { yield c; } default -> 2; };")],
    [
      "a rule block after a string with slashes",
      inMethod('int r = switch (x) { case "http://a" -> { a(); yield c; } default -> 2; };'),
    ],
    [
      "a rule block after a line comment",
      inMethod("int r = switch (x) { case 1 -> // c\n { yield c; } default -> 2; };"),
    ],
    ["a labeled block", inMethod("label: { foo(); }")],
    ["a static initializer", "class A { static { foo(); } }"],
    ["an instance initializer", "class A { { foo(); } }"],
    ["a top-level block", "{ foo(); }"],
    ["an anonymous class method body", inMethod("Runnable r = new Runnable() { public void run() { foo(); } };")],
    ["a local class method body", inMethod("class B { void n() { foo(); } }")],
    ["a block with a syntax error", inMethod("{ int x = ; }")],
    ["a block after a statement in a switch branch", inMethod("switch (x) { case 1: foo(); { bar(); } }")],
  ])("leaves %s alone", (_, code) => {
    expect(blocks(code)).toEqual([]);
  });

  it("skips a block that conflicts with a declaration in the enclosing block", () => {
    expect(blocks(inMethod("int x = 0; { int x = 1; }"))).toEqual([]);
    expect(blocks(inMethod("{ int x = 1; } int x = 2;"))).toEqual([]);
    expect(blocks(inMethod("{ int x = 1; } { int x = 2; }"))).toEqual([]);
    expect(blocks(inMethod("{ int x = 1; } if (c) { int x = 2; }"))).toEqual([]);
    expect(blocks(inMethod("for (int x : xs) { foo(x); } { int x = 1; }"))).toEqual([]);
    expect(blocks(inMethod("int a = 1, b = 2; { int b = 3; }"))).toEqual([]);
  });

  it("reports a block whose declarations do not conflict", () => {
    expect(blocks(inMethod("int y = 0; { int x = 1; x++; }"))).toEqual(["{ int x = 1; x++; }"]);
    expect(blocks(inMethod("{ int x = 1; }"))).toEqual(["{ int x = 1; }"]);
  });

  it.each([
    ["a variable a later assignment to a field would hit", "{ int x = 1; } x = 2;"],
    ["a variable used in a later nested block", "{ int x = 1; } if (c) { foo(x); }"],
    ["a variable used in a later lambda", "{ int x = 1; } Runnable r = () -> foo(x);"],
    ["a variable used in a later class body", "{ int x = 1; } new B() { int n() { return x; } };"],
    ["a variable that hides a later qualifier", "{ B x = null; } x.y.foo();"],
    ["the second variable of a declaration", "{ int a = 1, x = 2; } x++;"],
    ["a variable named as a later varargs lambda parameter", "{ int x = 1; } F f = (int... x) -> 1;"],
    [
      "a variable that a later type pattern declares",
      "{ int x = 1; } switch (o) { case String x -> foo(); default -> {} }",
    ],
    ["a local class that is declared again", "{ class B {} } class B {}"],
    ["a local class whose name is used later", "{ class B {} } new B();"],
    ["a local record whose name is a later qualifier", "{ record B(int a) {} } B.foo();"],
    ["a local enum whose name is a later type", "{ enum B { ONE } } B b = null;"],
    ["a local interface whose name is a later type", "{ interface B {} } B b = null;"],
    ["a pattern variable of a guard", "{ if (!(o instanceof String x)) return; foo(x); } foo(x);"],
    ["a pattern variable of a guard in the else", "{ if (o instanceof String x) a(); else return; } foo(x);"],
    [
      "a pattern variable of a guard that yields",
      "return switch (k) { default -> { { if (!(o instanceof String x)) yield d; } foo(x); } };",
    ],
    ["a pattern variable of a loop", "{ while (!(o instanceof String x)) o = next(); } foo(x);"],
    ["a pattern variable of a labeled loop", "{ a: while (!(o instanceof String x)) o = next(); } foo(x);"],
    ["a pattern variable that is declared again", "{ if (!(o instanceof String x)) return; } int x = 1;"],
  ])("skips a block with %s", (_, body) => {
    expect(blocks(inMethod(body))).toEqual([]);
  });

  it("skips a block with declarations while the code after it is not parsed yet", () => {
    const code = inMethod(`{ int x = 1; } { foo(); }\n${"foo();\n".repeat(20000)} x = 2;`);
    const state = EditorState.create({ doc: code, extensions: [javaWithInjections()] });
    const tree = ensureSyntaxTree(state, 200, 5000)!;
    expect(tree.length).toBeLessThan(code.length);
    expect(unnecessaryBlockStatements(state, tree).map((it) => code.slice(it.from, it.blockTo))).toEqual([
      "{ foo(); }",
    ]);
  });

  it("skips a switch branch block whose variable is a field in a later branch", () => {
    expect(blocks(inMethod("switch (k) { case 1: { int x = 1; break; } case 2: x = 2; }"))).toEqual([]);
  });

  it("reports a block nested in a rule of a switch expression", () => {
    const code = inMethod("int r = switch (x) { case 1 -> { { a(); } yield c; } default -> 2; };");
    expect(blocks(code)).toEqual(["{ a(); }"]);
  });

  it.each([
    ["an arrow in a string before it", 'foo("a->//b");', "{ foo(); }", ""],
    ["uses of the name before the block", "x = 2;", "{ int x = 1; }", ""],
    ["a field reached through this", "", "{ int x = 1; }", "this.x = 2;"],
    ["a method of the same name", "", "{ int x = 1; }", "x(); a.x();"],
    ["a variable of a nested scope", "", "{ for (int x = 0; x < 3; x++) foo(); }", "x = 2;"],
    ["a variable of a class in the block", "", "{ class B { int x; } }", "x = 2;"],
    ["a pattern variable scoped to its if", "", "{ if (o instanceof String x) return; }", "x = 2;"],
    ["a pattern variable of an if that runs on", "", "{ if (!(o instanceof String x)) foo(); }", "x = 2;"],
  ])("reports a block despite %s", (_, before, block, after) => {
    expect(blocks(inMethod(`${before} ${block} ${after}`))).toEqual([block]);
  });

  it("records the brace range and the unwrap edit", () => {
    const code = "class A { void m() { { foo(); } } }";
    const brace = code.indexOf("{", code.indexOf("void m() {") + "void m() {".length);
    const blockTo = code.indexOf("}", brace) + 1;
    expect(unnecessaryBlockStatements(stateOf(code))).toEqual([
      {
        from: brace,
        to: brace + 1,
        blockTo,
        switchBranch: false,
        unwrap: { from: brace, to: blockTo, insert: "foo();" },
        caret: brace,
      },
    ]);
  });

  it("finds the innermost reported block containing a caret position", () => {
    const code = "class A { void m() { { { foo(); } } } }";
    const state = stateOf(code);
    const [outer, inner] = unnecessaryBlockStatements(state);
    expect(outer).toBeDefined();
    expect(inner).toBeDefined();
    const innerBody = code.indexOf("foo");
    expect(unnecessaryBlockStatementAt(state, outer!.from)?.from).toBe(outer!.from);
    expect(unnecessaryBlockStatementAt(state, innerBody)?.from).toBe(inner!.from);
    expect(unnecessaryBlockStatementAt(state, inner!.blockTo - 1)?.from).toBe(inner!.from);
    expect(unnecessaryBlockStatementAt(state, 0)).toBeNull();
    expect(unnecessaryBlockStatementAt(state, code.length)).toBeNull();
  });
});

describe("ignoreSwitchBranches", () => {
  const code = inMethod("switch (x) { case 1: { foo(); } default: { bar(); } }");

  it("reports colon switch branch blocks by default", () => {
    expect(blocks(code)).toEqual(["{ foo(); }", "{ bar(); }"]);
    expect(blocks(code, false)).toEqual(["{ foo(); }", "{ bar(); }"]);
  });

  it("skips colon switch branch blocks when the option is on", () => {
    expect(blocks(code, true)).toEqual([]);
  });

  it("still reports other nested blocks when the option is on", () => {
    expect(blocks(inMethod("{ a(); } switch (x) { case 1: { b(); } }"), true)).toEqual(["{ a(); }"]);
  });

  it("marks switch branch blocks", () => {
    expect(unnecessaryBlockStatements(stateOf(code)).map((found) => found.switchBranch)).toEqual([true, true]);
    expect(unnecessaryBlockStatements(stateOf(inMethod("{ a(); }")))[0]!.switchBranch).toBe(false);
  });

  it("honors the option when finding a block at the caret", () => {
    const switchCode = inMethod("switch (x) { case 1: { foo(); } }");
    const state = stateOf(switchCode);
    const at = switchCode.indexOf("foo");
    expect(unnecessaryBlockStatementAt(state, at, false)?.switchBranch).toBe(true);
    expect(unnecessaryBlockStatementAt(state, at, true)).toBeNull();
  });

  it("offers no intention for a switch branch block when the profile option is on", () => {
    const marked = inMethod("switch (x) { case 1: { ¦foo(); } }");
    expect(javaUnnecessaryBlockStatementIntentions(mount(marked)).map((a) => a.label)).toEqual([LABEL]);
    setIgnoreSwitchBranches(true);
    expect(javaUnnecessaryBlockStatementIntentions(mount(marked))).toEqual([]);
  });
});

describe("Unwrap block", () => {
  it.each([
    ["a single-line block", inMethod("{ foo(); }"), inMethod("foo();")],
    ["several statements", inMethod("{ int a = 1; int b = 2; }"), inMethod("int a = 1; int b = 2;")],
    ["a comment", inMethod("{ /* c */ foo(); }"), inMethod("/* c */ foo();")],
    [
      "a switch branch",
      inMethod("switch (x) { case 1: { foo(); } break; }"),
      inMethod("switch (x) { case 1: foo(); break; }"),
    ],
    ["an empty block", "class A { void m() { {} } }", "class A { void m() { } }"],
    [
      "a multi-line block",
      ["class A {", "  void m() {", "    {", "      int x = 1;", "      x++;", "    }", "  }", "}"].join("\n"),
      ["class A {", "  void m() {", "    int x = 1;", "    x++;", "  }", "}"].join("\n"),
    ],
    [
      "a multi-line block with a comment and a blank line",
      ["class A {", "  void m() {", "    {", "      // note", "", "      foo();", "    }", "  }", "}"].join("\n"),
      ["class A {", "  void m() {", "    // note", "", "    foo();", "  }", "}"].join("\n"),
    ],
    [
      "an empty multi-line block",
      ["class A {", "  void m() {", "    {}", "  }", "}"].join("\n"),
      ["class A {", "  void m() {", "  }", "}"].join("\n"),
    ],
    [
      "a multi-line switch branch block",
      [
        "class A {",
        "  void m(int x) {",
        "    switch (x) {",
        "      case 1: {",
        "        foo();",
        "        break;",
        "      }",
        "    }",
        "  }",
        "}",
      ].join("\n"),
      [
        "class A {",
        "  void m(int x) {",
        "    switch (x) {",
        "      case 1: foo();",
        "      break;",
        "    }",
        "  }",
        "}",
      ].join("\n"),
    ],
    [
      "a block with a comment after its opening brace",
      ["class A {", "  void m() {", "    { // start", "      foo();", "    }", "  }", "}"].join("\n"),
      ["class A {", "  void m() {", "    // start", "    foo();", "  }", "}"].join("\n"),
    ],
    [
      "a block ending in a line comment before more code",
      ["class A {", "  void m() {", "    {", "      foo(); // c", "    } bar();", "  }", "}"].join("\n"),
      ["class A {", "  void m() {", "    foo(); // c", "    bar();", "  }", "}"].join("\n"),
    ],
    [
      "a block ending in a line comment before a closing brace",
      ["class A {", "  void m() { {", "    if (a) foo(); // c", "  } }", "}"].join("\n"),
      ["class A {", "  void m() { if (a) foo(); // c", "  }", "}"].join("\n"),
    ],
    [
      "a block holding only a line comment before a block comment",
      ["class A {", "  void m() {", "    { // c", "    } /* d", "    */ bar();", "  }", "}"].join("\n"),
      ["class A {", "  void m() {", "    // c", "    /* d", "    */ bar();", "  }", "}"].join("\n"),
    ],
    [
      "a block ending in a string that looks like a comment",
      ["class A {", "  void m() {", "    {", '      foo("// c");', "    } bar();", "  }", "}"].join("\n"),
      ["class A {", "  void m() {", '    foo("// c"); bar();', "  }", "}"].join("\n"),
    ],
  ])("unwraps %s", (_, code, expected) => {
    expect(unwrapped(code)).toBe(expected);
  });

  it("unwraps every reported block in one edit", () => {
    const code = inMethod("{ a(); } { b(); }");
    const state = stateOf(code);
    const found = unnecessaryBlockStatements(state);
    expect(found).toHaveLength(2);
    const changes = found.map((it) => it.unwrap);
    expect(state.update({ changes }).state.doc.toString()).toBe(inMethod("a(); b();"));
  });

  it("offers the action at the caret with its label and quick-fix mark", () => {
    const view = mount("class A { void m() { { ¦foo(); } } }");
    const [action, ...rest] = javaUnnecessaryBlockStatementIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
  });

  it.each([
    ["the left brace", "class A { void m() { ¦{ foo(); } } }"],
    ["a statement inside", "class A { void m() { { ¦foo(); } } }"],
    ["the closing brace", "class A { void m() { { foo(); ¦} } }"],
  ])("is offered with the caret on %s", (_, code) => {
    expect(replace(code)).toBe("class A { void m() { foo(); } }");
  });

  it("isn't offered away from an unnecessary block", () => {
    expect(replace("class A { void m() { foo(); ¦} }")).toBeNull();
    expect(replace("class A { void m() { if (x) { ¦foo(); } } }")).toBeNull();
    expect(replace("class A { void m() { label: { ¦foo(); } } }")).toBeNull();
    expect(replace("class A { void m() { { foo(); } } }¦")).toBeNull();
  });

  it("leaves the caret at the start of the unwrapped statements", () => {
    const view = mount("class A { void m() { { ¦foo(); } } }");
    void javaUnnecessaryBlockStatementIntentions(view)[0]!.run();
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("class A { void m() { ");
    expect(view.state.sliceDoc(head)).toBe("foo(); } }");
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(javaUnnecessaryBlockStatementIntentions(mount("class A { void m() { { ¦foo(); } } }", options))).toEqual(
        [],
      );
    }
    expect(javaUnnecessaryBlockStatementIntentions(mount("class A { void m() { { ¦foo(); ¦} } }"))).toEqual([]);
    expect(
      javaUnnecessaryBlockStatementIntentions(mount("class A { void m() { { foo(); ¦} } }")).map((a) => a.label),
    ).toEqual([LABEL]);
  });

  it("aborts when the document changed while the action waited", () => {
    const view = mount("class A { void m() { { ¦foo(); } } }");
    const action = javaUnnecessaryBlockStatementIntentions(view)[0]!;
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("class A { void m() { { foo(); } } } // changed");
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount("class A { void m() { { ¦foo(); } } } const x = 0;");
    const action = javaUnnecessaryBlockStatementIntentions(view)[0]!;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    void action.run();
    expect(view.state.doc.toString()).toBe("class A { void m() { { foo(); } } } const x = 0;");
  });
});

describe("quick fixes", () => {
  it("fixes the brace of a diagnostic range", () => {
    const view = mount("class A { void m() { { foo(); } } }");
    const found = unnecessaryBlockStatements(view.state)[0]!;
    const [fix, ...rest] = javaUnnecessaryBlockStatementFixes(view, found.from, found.to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { void m() { foo(); } }");
  });

  it("returns a fix for each block in a wider range, and none for other code", () => {
    const code = "class A { void m() { { a(); } { b(); } } }";
    const view = mount(code);
    const start = code.indexOf("{ a(); }");
    expect(javaUnnecessaryBlockStatementFixes(view, start, code.length).map((f) => f.label)).toEqual([LABEL, LABEL]);
    const unrelated = offsetsOf(view, "void m()");
    expect(javaUnnecessaryBlockStatementFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("fixes only the block a narrow range names", () => {
    const view = mount("class A { void m() { { a(); } { b(); } } }");
    const second = unnecessaryBlockStatements(view.state)[1]!;
    const [fix, ...rest] = javaUnnecessaryBlockStatementFixes(view, second.from, second.to);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { void m() { { a(); } b(); } }");
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("class A { void m() { { foo(); } } }");
    const found = unnecessaryBlockStatements(view.state)[0]!;
    const [fix] = javaUnnecessaryBlockStatementFixes(view, found.from, found.to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { void m() { { foo(); } } } // changed");
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("class A { void m() { { foo(); } } }", options);
      const found = unnecessaryBlockStatements(view.state)[0]!;
      expect(javaUnnecessaryBlockStatementFixes(view, found.from, found.to)).toEqual([]);
    }
  });

  it("is not offered while the inspection is off, while the intention still is", () => {
    setEnabled(false);
    const view = mount("class A { void m() { { ¦foo(); } } }");
    const found = unnecessaryBlockStatements(view.state)[0]!;
    expect(javaUnnecessaryBlockStatementFixes(view, found.from, found.to)).toEqual([]);
    expect(javaUnnecessaryBlockStatementIntentions(view).map((a) => a.label)).toEqual([LABEL]);
  });
});

describe("in the Java semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("class A { void m() { { ¦foo(); } } }");
    const found = unnecessaryBlockStatements(view.state)[0]!;
    const semantics = languageSemantics("java")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, found.from, found.to).map((i) => i.id)).toEqual([INTENTION_ID]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount("class A { void m() { { ¦foo(); } } }");
    const found = unnecessaryBlockStatements(view.state)[0]!;
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, found.from, found.to).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  const rangeOfBlock = (view: EditorView, index = 0) => {
    const found = unnecessaryBlockStatements(view.state)[index]!;
    return offsetsToRange(view.state.doc, found.from, found.to);
  };

  it("reports nested blocks after a pause, and ignores the rest", async () => {
    const view = open(
      "class A {\n" +
        "  void m() {\n" +
        "    { foo(); }\n" +
        "    if (x) { bar(); }\n" +
        "    label: { baz(); }\n" +
        "    switch (x) { case 1 -> { qux(); } }\n" +
        "  }\n" +
        "}\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: rangeOfBlock(view),
        severity: "hint",
        message: MESSAGE,
        source: "Java",
        code: ID,
      },
    ]);
  });

  it("waits for a pause before reporting", async () => {
    open("class A { void m() { { foo(); } } }\n");
    expect(diagnosticsFor(PATH)).toEqual([]);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("reports switch branch blocks unless they are ignored", async () => {
    open(
      "class A {\n" +
        "  void m(int x) {\n" +
        "    { a(); }\n" +
        "    switch (x) {\n" +
        "      case 1: { b(); }\n" +
        "      default: { c(); }\n" +
        "    }\n" +
        "  }\n" +
        "}\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(3);
    setIgnoreSwitchBranches(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setIgnoreSwitchBranches(false);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(3);
  });

  it("updates the problems after an edit and clears the fixed block", async () => {
    const view = open("class A {\n  void m() {\n    { a(); }\n    { b(); }\n  }\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = rangeToOffsets(view.state.doc, diagnosticsFor(PATH)[0]!.range);
    void javaUnnecessaryBlockStatementFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe("class A {\n  void m() {\n    a();\n    { b(); }\n  }\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const remaining = view.state.doc.toString().indexOf("{ b(); }");
    expect(rangeToOffsets(view.state.doc, diagnosticsFor(PATH)[0]!.range)).toEqual({
      from: remaining,
      to: remaining + 1,
    });
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("class A { void m() { { foo(); } } }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const found = unnecessaryBlockStatements(view.state)[0]!;
    expect(javaUnnecessaryBlockStatementFixes(view, found.from, found.to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(javaUnnecessaryBlockStatementFixes(view, found.from, found.to)).toHaveLength(1);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    open("class A { void m() { { foo(); } } }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("reports at hint severity by default and uses the severity its profile sets", async () => {
    open("class A { void m() { { foo(); } } }\n");
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("hint");
    setSeverity("error");
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("error");
    setSeverity("warning");
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("warning");
  });

  it.each([
    ["a read-only file", { readOnly: true }],
    ["a read-only editor", { stateReadOnly: true }],
  ])("still publishes diagnostics in %s but offers no fix", async (_, options) => {
    const view = open("class A { void m() { { foo(); } } }\n", options);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const found = unnecessaryBlockStatements(view.state)[0]!;
    expect(javaUnnecessaryBlockStatementFixes(view, found.from, found.to)).toEqual([]);
    expect(javaUnnecessaryBlockStatementIntentions(view)).toEqual([]);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/A.java";
    open("class A { void m() { { foo(); } } }\n", { path });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });

  it("cancels a pending report when destroyed", async () => {
    const view = open("class A { void m() { { foo(); } } }\n");
    unmount(view);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("clears published diagnostics when destroyed", async () => {
    const view = open("class A { void m() { { foo(); } } }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    unmount(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("leaves diagnostics from other producers alone", async () => {
    const view = open("class A { void m() { { foo(); } } }\n");
    await settle();
    const other: Diagnostic = {
      range: offsetsToRange(view.state.doc, 0, 5),
      severity: "error",
      message: "Other problem",
      source: "Other",
      code: "other",
    };
    setFileDiagnostics(PATH, OTHER_PRODUCER, [other]);
    const messages = () => diagnosticsFor(PATH).map((diagnostic) => diagnostic.message);
    expect(messages()).toEqual(expect.arrayContaining(["Other problem", MESSAGE]));
    setEnabled(false);
    await settle();
    expect(messages()).toEqual(["Other problem"]);
  });
});

describe("in the LSP extensions", () => {
  it("installs the inspection extension for Java files only", () => {
    const ctx = (language: string) => ({ doc: 1, path: "/p/a", language, uiMode: null, readOnly: false }) as never;
    const rust = lspExtensions(ctx("rust")).length;
    expect(lspExtensions(ctx("java")).length).toBeGreaterThan(rust);
    expect(lspExtensions(ctx("kotlin"))).toHaveLength(rust);
  });
});
