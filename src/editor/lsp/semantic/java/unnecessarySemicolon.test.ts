import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { JAVA_UNNECESSARY_SEMICOLON_INSPECTION, type InspectionOverride } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  javaUnnecessarySemicolonFixes,
  javaUnnecessarySemicolonIntentions,
  semicolonRemoval,
  unnecessarySemicolonExtension,
  unnecessarySemicolons,
} from "./unnecessarySemicolon";

const PATH = "/p/A.java";
const LABEL = "Remove unnecessary semicolon";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");

function setInspection(override: InspectionOverride) {
  const profile = { [JAVA_UNNECESSARY_SEMICOLON_INSPECTION]: override };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => useProject.setState({ settings: null }));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

function stateOf(code: string): EditorState {
  const state = EditorState.create({ doc: code, extensions: [javaWithInjections()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({}).state;
}

/** `code` with `¦` before each reported semicolon. */
function marked(code: string, ignoreAfterEnumConstants = false): string {
  const state = stateOf(code);
  const changes = unnecessarySemicolons(state, undefined, ignoreAfterEnumConstants).map((from) => ({
    from,
    insert: "¦",
  }));
  return state.update({ changes }).state.doc.toString();
}

const inClass = (member: string) => `class A { ${member} }`;
const inMethod = (statement: string) => inClass(`void f() { ${statement} }`);

/** A view of `code` with the caret at `¦`. */
function mount(code: string, { readOnly = false, plugin = false } = {}) {
  const state = EditorState.create({
    doc: code.replace("¦", ""),
    selection: { anchor: Math.max(code.indexOf("¦"), 0) },
    extensions: [
      lspDoc.of({ doc: 3, path: PATH, language: "java", uiMode: "java", readOnly }),
      javaWithInjections(),
      ...(plugin ? [unnecessarySemicolonExtension()] : []),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

describe("unnecessarySemicolons", () => {
  it.each([
    ["after a statement", inMethod("g();¦; int x = 1;¦;¦; return;¦;")],
    ["at the start of a block", inMethod("¦; {¦;} g();")],
    ["after a comment", inMethod("g(); /* a */ ¦; // b\n")],
    ["after a block", inMethod("if (a) { g(); }¦; for (;;) {}¦; {}¦; class B {}¦;")],
    ["in a switch", inMethod("switch (x) { case 1: ¦; case 2: g();¦; break; default: ¦; }")],
    ["after a switch rule", inMethod("switch (x) { case 1 -> { g(); }¦; default -> {} }¦;")],
    ["in a lambda and an anonymous class", inMethod("F a = () -> { ¦; }; Object b = new B() { ¦; };")],
    ["between members", inClass("int x;¦; void f() {}¦; static {}¦; A() { this(1);¦; }¦; class B {}¦;")],
    ["in an interface", "interface I { ¦; int f();¦; }"],
    ["in a record", "record R(int a) { ¦; R {}¦; }"],
    ["at the top level", "package a; import b; import c;¦; class A {}¦; interface B {}¦;"],
    ["after code with a class literal", inClass("@B(C.class) void f() { g(C.class);¦; C.class.g();¦; }¦;")],
    ["in a file of its own", "¦;"],
    ["after a module", "module a { requires b; }¦;"],
    ["after the last resource", inMethod("try (var a = b(); var c = d()¦;) {} try (a /* x */ ¦; /* y */) {}")],
    ["after enum constants", "enum E { A, B¦; }"],
    ["after a trailing comma in an enum", "enum E { A, B,¦; }"],
    ["in an enum without constants", "enum E { ¦; }"],
    ["after an enum constant with a body", "enum E { A { ¦; }¦; }"],
    ["among the members of an enum", "enum E { A;¦; int x;¦; }"],
    ["repeated after enum constants", "enum E { A;¦;¦; }"],
  ])("reports a semicolon %s", (_, code) => {
    expect(marked(code.replaceAll("¦", ""))).toBe(code);
  });

  it.each([
    ["the bodies of statements", inMethod("for (;;); while (a); do ; while (a); if (a); else; for (B b : c); l: ;")],
    ["semicolons between resources", inMethod("try (var a = b(); c) {}")],
    ["semicolons between imports", "package a;; import b;; /* c */ ; import d;"],
    ["an enum with members", "enum E { A; int x; } enum F { ; void f() {} }"],
    ["methods without a body", "interface I { int f(); } abstract class A { abstract void f(); native int g(); }"],
    ["expressions that end with a brace", inMethod("int[] a = {1}; F f = () -> {}; Object o = new B() {};")],
    ["text and comments", inMethod("String s = \";;\"; char c = ';'; // ;;\n /* ;; */")],
  ])("leaves %s alone", (_, code) => {
    expect(marked(code)).toBe(code);
  });

  // Two labels can share their code only when neither has a pattern.
  it.each([
    "Integer i",
    "Integer i when i > 0",
    "R(int a)",
    "R(var a) when a > 0",
    "final Integer i",
    "List<String> l",
    "Map.Entry<K, V> e",
    "Map<String, List<String>> m",
  ])("leaves the semicolon that separates 'case %s' from the next label", (pattern) => {
    const code = inMethod(`switch (x) { case ${pattern}: ; default: g(); }`);
    expect(marked(code)).toBe(code);
  });

  // The grammar has no switch expressions; these semicolons end the statement.
  it.each([
    ["a variable", inMethod("int r = switch (x) { case 1 -> 2; default -> { yield 3; } }; g();")],
    ["a field", inClass("int r = switch (x) { case 1 -> 2; default -> 3; }; int y;")],
    ["an assignment", inMethod("r = switch (x) { case 1: yield 2; default: yield 3; }; g();")],
    ["a return value", inMethod("return switch (x) { case A a -> 2; default -> 3; };")],
    ["a yielded value", inMethod("int r = switch (x) { default: yield switch (y) { default -> 2; }; };")],
    ["a lambda body", inMethod("F f = a -> switch (a) { case 1 -> 2; default -> 3; };")],
    ["a cast", inMethod("var r = (int) switch (x) { default -> 3; };")],
    ["an operand", inMethod("return 1 + switch (x) { default -> 3; };")],
    ["an argument", inMethod("g(switch (x) { case A a when a.b() -> 2; default -> 3; });")],
    ["a rule", inMethod("switch (x) { case 1 -> r = switch (y) { default -> 2; }; default -> {} }")],
    ["a for header", inMethod("for (int i = switch (x) { case 1 -> 2; default -> 3; }; ; i++) {}")],
    ["a for assignment", inMethod("for (i = switch (x) { default -> 3; }; ; ) {}")],
    [
      "a conditional resource",
      "enum E { A; void f() { try (q; var w = b ? switch (y) { default -> q; } : null) { } } }",
    ],
    ["a commented value", inMethod("return /* a */ switch (x) { default -> 3; } /* b */;")],
  ])("leaves the end of a switch expression in %s alone", (_, code) => {
    expect(marked(code)).toBe(code);
  });

  it("leaves incomplete code alone", () => {
    for (const code of [inMethod("int a = ; g()"), "enum E { A ; ", inMethod("Object o = new B() { void f( };")])
      expect(marked(code)).toBe(code);
  });

  it("can ignore the semicolon after enum constants", () => {
    expect(marked("enum E { A; } enum F { ; } enum G { A;; }", true)).toBe(
      "enum E { A; } enum F { ; } enum G { A;¦; }",
    );
  });
});

describe("semicolonRemoval", () => {
  /** `code` without the semicolon at `¦`. */
  const removed = (code: string) => {
    const at = code.indexOf("¦");
    const state = EditorState.create({ doc: code.replace("¦", "") });
    return state.update({ changes: semicolonRemoval(state.doc, at) }).state.doc.toString();
  };

  it.each([
    ["a();¦;", "a();"],
    ["a(); ¦;", "a();"],
    ["a();¦; b();", "a(); b();"],
    ["a(); ¦; b();", "a(); b();"],
    ["a(); ¦;b();", "a(); b();"],
    ["a();¦;b();", "a();b();"],
    ["a(); ¦; // b", "a(); // b"],
    ["a(); /* b */ ¦;", "a(); /* b */"],
    ["  ¦; a();", "  a();"],
    ["  ¦; // a", "  // a"],
    ["{ ¦; }", "{ }"],
    ["a();\n  ¦;  \nb();", "a();\nb();"],
    ["a(); // b\n¦;", "a(); // b"],
    ["¦;", ""],
    ["¦;\na", "a"],
    ["try (a; ¦;)", "try (a;)"],
  ])("turns %j into %j", (code, expected) => {
    expect(removed(code)).toBe(expected);
  });
});

describe("Alt+Enter", () => {
  const actions = (code: string, options?: { readOnly?: boolean }) =>
    javaUnnecessarySemicolonIntentions(mount(code, options)).map(({ label }) => label);

  it("offers one fix beside an unnecessary semicolon", () => {
    expect(actions(inMethod("g();¦;"))).toEqual([LABEL]);
    expect(actions(inMethod("g();;¦"))).toEqual([LABEL]);
    expect(actions(inMethod("g();;¦;"))).toEqual([LABEL]);
    expect(actions(inMethod("g()¦;;"))).toEqual([]);
    expect(actions(inMethod("¦g();;"))).toEqual([]);
  });

  it("removes the semicolon", () => {
    const view = mount(inMethod("g();;¦"));
    void javaUnnecessarySemicolonIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).toBe(inMethod("g();"));
  });

  it("does nothing when the document changed while the popup was open", () => {
    const view = mount(inMethod("g();;¦"));
    const [action] = javaUnnecessarySemicolonIntentions(view);
    view.dispatch({ changes: { from: 0, insert: "/**/" } });
    void action!.run();
    expect(view.state.doc.toString()).toBe(`/**/${inMethod("g();;")}`);
  });

  it("is not offered in a read-only file or with the inspection off", () => {
    expect(actions(inMethod("g();;¦"), { readOnly: true })).toEqual([]);
    setInspection({ enabled: false });
    expect(actions(inMethod("g();;¦"))).toEqual([]);
  });

  it("is part of the Java intentions and quick fixes", () => {
    const view = mount(inMethod("g();¦;;"));
    const at = view.state.selection.main.head;
    const labels = (list: readonly { label: string }[] | undefined) => list?.map(({ label }) => label);
    expect(labels(languageSemantics("java")?.intentions?.(view))).toEqual([LABEL]);
    expect(labels(languageSemantics("java")?.quickFixes?.(view, at, at + 1))).toEqual([LABEL]);
    expect(javaUnnecessarySemicolonFixes(view, 0, view.state.doc.length)).toHaveLength(2);
    // The semicolon before it is needed.
    expect(javaUnnecessarySemicolonFixes(view, at - 1, at)).toEqual([]);
  });

  it("is not a quick fix for another problem around the semicolon", () => {
    const view = mount(inMethod("g();;"));
    const to = view.state.doc.length;
    const problem = {
      range: offsetsToRange(view.state.doc, 0, to),
      severity: "warning",
      message: "Class 'A' is never used",
      source: "java-analyzer",
      code: "unused-private-member",
    } satisfies Diagnostic;
    const fixes = (code: string) => languageSemantics("java")?.quickFixes?.(view, 0, to, { ...problem, code });
    expect(fixes(problem.code)).toEqual([]);
    expect(fixes(JAVA_UNNECESSARY_SEMICOLON_INSPECTION)).toHaveLength(1);
  });
});

describe("the problems", () => {
  const settle = () => vi.advanceTimersByTimeAsync(400);

  it("go away once they are fixed", async () => {
    vi.useFakeTimers();
    const code = inMethod("g();;");
    const view = mount(code, { plugin: true });
    await settle();
    const at = code.indexOf(";;") + 1;
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        message: "Unnecessary semicolon ';'",
        unnecessary: true,
        range: offsetsToRange(view.state.doc, at, at + 1),
      },
    ]);
    void javaUnnecessarySemicolonFixes(view, at, at + 1)[0]!.run();
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("appear when the grammar loads after the file is opened", async () => {
    vi.useFakeTimers();
    const grammar = new Compartment();
    const view = new EditorView({
      doc: inMethod("g();;"),
      extensions: [
        lspDoc.of({ doc: 3, path: PATH, language: "java", uiMode: "java", readOnly: false }),
        grammar.of([]),
        unnecessarySemicolonExtension(),
      ],
    });
    views.push(view);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    view.dispatch({ effects: grammar.reconfigure(javaWithInjections()) });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("follow the option and the switch of the profile", async () => {
    vi.useFakeTimers();
    mount("enum E { A; } class B {};", { plugin: true });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    setInspection({ options: { ignoreAfterEnumConstants: true } });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setInspection({ enabled: false });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
