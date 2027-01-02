import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION, type InspectionOverride } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  cStyleArrayChange,
  cStyleArrayDeclarationExtension,
  cStyleArrayDeclarations,
  javaCStyleArrayDeclarationFixes,
  javaCStyleArrayDeclarationIntentions,
} from "./cStyleArrayDeclaration";

const PATH = "/p/A.java";
const LABEL = "Replace with Java-style array declaration";
const SPLIT = "Split into separate declarations";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");

function setInspection(override: InspectionOverride) {
  const profile = { [JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION]: override };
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

/** The brackets reported in `code`. */
const reported = (code: string) => {
  const state = stateOf(code);
  return cStyleArrayDeclarations(state).map(({ from, to }) => state.sliceDoc(from, to));
};

/** `code` after the fix for its first C-style array declaration; null when there is none. */
function fixed(code: string): string | null {
  const state = stateOf(code);
  const [found] = cStyleArrayDeclarations(state);
  const changes = found && cStyleArrayChange(state, found);
  return changes ? state.update({ changes }).state.doc.toString() : null;
}

const inClass = (member: string) => `class A {\n  ${member}\n}`;
const inMethod = (statement: string) => inClass(`void f() { ${statement} }`);

/** A view of `marked` with the caret at `¦`. */
function mount(marked: string, { readOnly = false, plugin = false } = {}) {
  const caret = marked.indexOf("¦");
  const doc = marked.replace("¦", "");
  const state = EditorState.create({
    doc,
    selection: { anchor: Math.max(caret, 0) },
    extensions: [
      lspDoc.of({ doc: 3, path: PATH, language: "java", uiMode: "java", readOnly }),
      javaWithInjections(),
      ...(plugin ? [cStyleArrayDeclarationExtension()] : []),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

describe("the fix", () => {
  it.each([
    ["a field", inClass("private int a[];"), inClass("private int[] a;")],
    ["a field with a value", inClass("static final int A[] = {1, 2};"), inClass("static final int[] A = {1, 2};")],
    ["an interface constant", "interface I { int K[] = {1}; }", "interface I { int[] K = {1}; }"],
    ["a field of an enum", "enum E { X; int a[]; }", "enum E { X; int[] a; }"],
    ["a local variable", inMethod("final String s[] = null;"), inMethod("final String[] s = null;")],
    ["a parameter", inClass("static void main(String args[]) {}"), inClass("static void main(String[] args) {}")],
    ["a constructor parameter", inClass("A(int a[], int b) {}"), inClass("A(int[] a, int b) {}")],
    ["a lambda parameter", inMethod("F f = (int p[]) -> 1;"), inMethod("F f = (int[] p) -> 1;")],
    ["the variable of an enhanced for", inMethod("for (int q[] : z) {}"), inMethod("for (int[] q : z) {}")],
    ["a for initializer", inMethod("for (int q[] = z; ; ) {}"), inMethod("for (int[] q = z; ; ) {}")],
    ["a method", inClass("int f(int x)[] { return null; }"), inClass("int[] f(int x) { return null; }")],
    ["a generic method", inClass("<T> T f() [] { return null; }"), inClass("<T> T[] f() { return null; }")],
    ["a method that throws", "interface I { int f()[] throws E; }", "interface I { int[] f() throws E; }"],
    ["an annotation method", "@interface Q { int v()[] default {}; }", "@interface Q { int[] v() default {}; }"],
    ["a generic type", inClass("java.util.List<String> a[];"), inClass("java.util.List<String>[] a;")],
    ["a qualified type", inClass("java.lang.String a[][];"), inClass("java.lang.String[][] a;")],
    ["brackets on both sides", inClass("int[] a[];"), inClass("int[][] a;")],
    ["spaces around the brackets", inClass("int a [ ] [];"), inClass("int[][] a;")],
    ["a declaration annotation", inClass("void f(@N String a[]) {}"), inClass("void f(@N String[] a) {}")],
    ["annotated brackets", inClass("String a @N(1) [] = null;"), inClass("String @N(1) [] a = null;")],
    // The brackets after the name are the outer dimensions (JLS 10.2).
    ["annotated brackets on both sides", inClass("int @A [] a @B [];"), inClass("int @B [] @A [] a;")],
    ["several annotated brackets", inClass("int @A [] @B [] a @C [];"), inClass("int @C [] @A [] @B [] a;")],
    ["a comment before the brackets", inClass("int a /* x */ [];"), inClass("int[] a /* x */;")],
    ["a comment between the brackets", inClass("int a[] /* x */ [];"), inClass("int[][] a /* x */;")],
    ["a line comment before the brackets", inClass("int a // x\n  [];"), inClass("int[] a // x\n  ;")],
    ["a line comment in a method", inClass("int f() // x\n  [];"), inClass("int[] f() // x\n  ;")],
    ["a comment before the name", inClass("int /* x */ a[];"), inClass("int[] /* x */ a;")],
  ])("rewrites %s", (_, code, expected) => {
    expect(fixed(code)).toBe(expected);
    expect(reported(expected)).toEqual([]);
  });

  it("moves the brackets once when all variables of the declaration have the same", () => {
    expect(fixed(inClass("int a[] = {1}, b[ ], c [];"))).toBe(inClass("int[] a = {1}, b, c;"));
    expect(fixed(inMethod("for (int a[] = x, b[] = y; ; ) {}"))).toBe(inMethod("for (int[] a = x, b = y; ; ) {}"));
  });

  it("splits a declaration whose variables have different brackets", () => {
    expect(fixed(inClass("int a[] = {1}, b;"))).toBe(inClass("int[] a = {1};\n  int b;"));
    expect(fixed(inClass("int a, b[][];"))).toBe(inClass("int a;\n  int[][] b;"));
    expect(fixed(inClass("int a @N [], b[];"))).toBe(inClass("int @N [] a;\n  int[] b;"));
  });

  it("keeps annotations on their dimensions in the split", () => {
    expect(fixed(inClass("int @A [] a @B [], b;"))).toBe(inClass("int @B [] @A [] a;\n  int @A [] b;"));
    expect(fixed(inClass("int @A [] a[], b;"))).toBe(inClass("int[] @A [] a;\n  int @A [] b;"));
    expect(fixed(inClass("int[] a @B [], b;"))).toBe(inClass("int @B [][] a;\n  int[] b;"));
  });

  it("never splits the declaration before one with a syntax error", () => {
    expect(fixed(inClass("int c, d;int a[] = {g(}, b;"))).toBeNull();
  });

  it("changes a parameter and its method separately", () => {
    const code = inClass("String f(String v[])[] { return v; }");
    const once = fixed(code)!;
    expect(once).toBe(inClass("String f(String[] v)[] { return v; }"));
    expect(fixed(once)).toBe(inClass("String[] f(String[] v) { return v; }"));
  });
});

describe("cStyleArrayDeclarations", () => {
  it.each([
    ["Java-style arrays", inClass("int[] a; int[] f(String[] b) { int[][] c = new int[3][]; return a; }")],
    ["array accesses", inMethod("a[0] = b[1][2];")],
    ["array creation", inMethod("Object o = new int[] {1}; Object p = new int[2][3];")],
    ["array types in expressions", inMethod("Object o = (int[]) x; Object c = int[].class; F g = int[]::new;")],
    // These don't compile.
    ["record components", "record P(int a[]) {}"],
    ["varargs parameters", inClass("void f(String... a[]) {}")],
    ["var", inMethod("var a[] = x; for (var b[] : z) {} F g = (var c[]) -> 1;")],
    ["void methods", inClass("void f()[] {}")],
    ["unnamed variables", inMethod("for (int _[] : z) {}")],
    ["a size in the brackets", inClass("int a[5];")],
    ["an unclosed type argument", inClass("List<String a[];")],
    ["an unclosed bracket", inClass("int a[;")],
    ["text and comments", inClass('String s = "int a[]"; // int a[];')],
  ])("leaves %s alone", (_, code) => {
    expect(reported(code)).toEqual([]);
  });

  it("reports the brackets with their annotations", () => {
    expect(reported(inClass("int a[], b, c @N [] []; int f(int d[])[] { return d; }"))).toEqual([
      "[]",
      "@N [] []",
      "[]",
      "[]",
    ]);
  });

  it("reports declarations in nested code", () => {
    expect(reported(inMethod("run(new R() { int a[]; void g(int b[]) { F h = () -> { int c[]; }; } });"))).toHaveLength(
      3,
    );
  });
});

describe("Alt+Enter", () => {
  const actions = (marked: string, options?: { readOnly?: boolean }) =>
    javaCStyleArrayDeclarationIntentions(mount(marked, options)).map(({ label }) => label);

  it("offers the fix on the name and the brackets", () => {
    expect(actions(inClass("int ¦abc[];"))).toEqual([LABEL]);
    expect(actions(inClass("int abc[]¦;"))).toEqual([LABEL]);
    expect(actions(inClass("int ¦f(int x)[] { return null; }"))).toEqual([LABEL]);
    expect(actions(inClass("in¦t abc[];"))).toEqual([]);
    expect(actions(inClass("int f(int ¦x)[] { return null; }"))).toEqual([]);
  });

  it("replaces the declaration and keeps the caret on the name", () => {
    const view = mount(inClass("void f(String ar¦gs[]) {}"));
    void javaCStyleArrayDeclarationIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).toBe(inClass("void f(String[] args) {}"));
    expect(view.state.sliceDoc(0, view.state.selection.main.head)).toMatch(/String\[\] ar$/);
  });

  it("does nothing when the document changed while the popup was open", () => {
    const view = mount(inClass("int ¦a[];"));
    const [action] = javaCStyleArrayDeclarationIntentions(view);
    view.dispatch({ changes: { from: 0, insert: "/**/" } });
    void action!.run();
    expect(view.state.doc.toString()).toBe(`/**/${inClass("int a[];")}`);
  });

  it("is not offered in a read-only file or with the inspection off", () => {
    expect(actions(inClass("int ¦a[];"), { readOnly: true })).toEqual([]);
    setInspection({ enabled: false });
    expect(actions(inClass("int ¦a[];"))).toEqual([]);
  });

  it("fixes the reported range", () => {
    const code = inClass("int a[]; int b[];");
    const view = mount(code);
    const at = code.indexOf("[]", code.indexOf("b"));
    const fixes = javaCStyleArrayDeclarationFixes(view, at, at + 2);
    expect(fixes).toHaveLength(1);
    // A problem on the name is another one.
    expect(javaCStyleArrayDeclarationFixes(view, at - 1, at)).toEqual([]);
    void fixes[0]!.run();
    expect(view.state.doc.toString()).toBe(inClass("int a[]; int[] b;"));
  });

  it("comes before the split in the Java intentions and quick fixes", () => {
    const view = mount(inClass("int ¦a[], b[];"));
    const head = view.state.selection.main.head;
    const labels = (list: readonly { label: string }[] | undefined) => list?.map(({ label }) => label);
    expect(labels(languageSemantics("java")?.intentions?.(view))).toEqual([LABEL, SPLIT]);
    expect(labels(languageSemantics("java")?.quickFixes?.(view, head + 1, head + 3))).toEqual([LABEL, SPLIT]);
  });
});

describe("the problems", () => {
  const messages = () => diagnosticsFor(PATH).map(({ message }) => message);
  const settle = () => vi.advanceTimersByTimeAsync(400);

  it("names what is declared, and goes away once it is fixed", async () => {
    vi.useFakeTimers();
    const code = "class A { int a[]; int f(int b[])[] { int c[]; for (int d[] : a) {} return b; } }";
    const view = mount(code, { plugin: true });
    await settle();
    expect(messages()).toEqual([
      "Field 'a' has C-style array type declaration",
      "Parameter 'b' has C-style array type declaration",
      "Method 'f()' has C-style array return type declaration",
      "Local variable 'c' has C-style array type declaration",
      "Parameter 'd' has C-style array type declaration",
    ]);
    const [first] = diagnosticsFor(PATH);
    const at = code.indexOf("[]");
    expect(first).toMatchObject({ severity: "warning", range: offsetsToRange(view.state.doc, at, at + 2) });
    void javaCStyleArrayDeclarationFixes(view, at, at + 2)[0]!.run();
    await settle();
    expect(messages()).not.toContain("Field 'a' has C-style array type declaration");
    expect(messages()).toHaveLength(4);
  });

  it("follow the option and the switch of the profile", async () => {
    vi.useFakeTimers();
    mount("class A { int a[]; int f()[] { return a; } }", { plugin: true });
    setInspection({ options: { ignoreVariables: true } });
    await settle();
    expect(messages()).toEqual(["Method 'f()' has C-style array return type declaration"]);
    setInspection({ enabled: false });
    await settle();
    expect(messages()).toEqual([]);
  });
});
