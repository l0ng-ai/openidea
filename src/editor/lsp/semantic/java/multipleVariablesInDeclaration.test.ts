import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  javaMultipleVariablesInDeclarationFixes,
  javaMultipleVariablesInDeclarationIntentions,
  multipleVariablesInDeclarationAt,
  multipleVariablesInDeclarationExtension,
  multipleVariablesInDeclarations,
  type MultipleVariablesOptions,
} from "./multipleVariablesInDeclaration";

const INTENTION_ID = "java.splitMultipleVariablesInDeclaration";
const LABEL = "Split into separate declarations";
const WARNING = "Multiple variables in one declaration";
const ARRAY_WARNING = "Variables with different array dimension in one declaration";
const PATH = "/p/A.java";
const OTHER_PRODUCER = "other-producer";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");
await ensureLanguageSemantics("python");

interface InspectionOverride {
  enabled?: boolean;
  severity?: string;
  options?: Record<string, boolean>;
}

/** Sets the inspection's override in the default profile. */
function setInspection(override: InspectionOverride) {
  const profile = { [JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION]: override };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

/** Turns the inspection on or off in the default profile. */
function setEnabled(enabled: boolean) {
  setInspection({ enabled });
}

/** Sets the severity of the inspection in the default profile. */
function setSeverity(severity: string) {
  setInspection({ severity });
}

/** Sets the inspection's options in the default profile. */
function setOptions(options: Record<string, boolean>) {
  setInspection({ severity: "warning", options });
}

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
      indentUnit.of("    "),
      ...(options.plugin ? [multipleVariablesInDeclarationExtension()] : []),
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
  const action = javaMultipleVariablesInDeclarationIntentions(view)[0];
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

const offsetsOf = (view: EditorView, needle: string, from = 0) => {
  const at = view.state.doc.toString().indexOf(needle, from);
  return { from: at, to: at + needle.length };
};

/** The parsed state of `code`, as the matcher sees it. */
function stateOf(code: string): EditorState {
  const state = EditorState.create({
    doc: code,
    extensions: [javaWithInjections(), indentUnit.of("    ")],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({}).state;
}

/** The findings reported for `code`. */
const findingsOf = (code: string, options?: MultipleVariablesOptions) =>
  multipleVariablesInDeclarations(stateOf(code), undefined, options);

/** `code` after splitting its one declaration, or null when there isn't exactly one fixable declaration. */
function split(code: string, options?: MultipleVariablesOptions): string | null {
  const state = stateOf(code);
  const [found, ...rest] = multipleVariablesInDeclarations(state, undefined, options);
  const change = found?.change;
  if (!change || rest.length) return null;
  return state.update({ changes: change }).state.doc.toString();
}

describe("multipleVariablesInDeclarations", () => {
  it.each([
    ["local variables", "int a = 1, b = 2, c = 3;", ["a", "b", "c"], "local"],
    ["fields", "class A { int a = 1, b = 2; }", ["a", "b"], "field"],
    ["interface constants", "interface I { int A = 1, B = 2; }", ["A", "B"], "field"],
    ["a for initializer", "for (int i = 0, j = 0; i < 2; i++) {}", ["i", "j"], "for"],
    ["a declaration in a block", "{ int a = 1, b = 2; }", ["a", "b"], "local"],
  ])("reports %s", (_, code, names, kind) => {
    const found = findingsOf(code);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ names, kind });
  });

  it("records the first name range, the whole statement and the names of a warning", () => {
    const code = "class A {\n    int a = 1, b = 2, c;\n}";
    const state = stateOf(code);
    const [found, ...rest] = multipleVariablesInDeclarations(state);
    expect(rest).toEqual([]);
    const statementFrom = code.indexOf("int a");
    const statementTo = code.indexOf(";", statementFrom) + 1;
    const aFrom = code.indexOf("a = 1");
    expect(found).toMatchObject({
      from: aFrom,
      to: aFrom + 1,
      statementFrom,
      statementTo,
      names: ["a", "b", "c"],
      kind: "field",
      severity: "warning",
      message: WARNING,
    });
    expect(found?.change).toEqual({
      from: statementFrom,
      to: statementTo,
      insert: "int a = 1;\n    int b = 2;\n    int c;",
    });
  });

  it("records the first name and the whole declaration of a for initializer without highlighting", () => {
    const code = "for (int i = 0, j = 0; i < 2; i++) {}";
    const statementFrom = code.indexOf("int i");
    const statementTo = code.indexOf(";", statementFrom) + 1;
    const iFrom = code.indexOf("i = 0");
    expect(findingsOf(code)).toEqual([
      expect.objectContaining({
        from: iFrom,
        to: iFrom + 1,
        statementFrom,
        statementTo,
        names: ["i", "j"],
        kind: "for",
        severity: "hint",
        message: WARNING,
      }),
    ]);
  });

  it("reports a for initializer as a warning when ignoreForLoopDeclarations is off", () => {
    const code = "for (int i = 0, j = 0; i < 2; i++) {}";
    const off = findingsOf(code, { ignoreForLoopDeclarations: false, onlyWarnArrayDimensions: false });
    expect(off).toMatchObject([{ severity: "warning", message: WARNING, kind: "for" }]);
    const on = findingsOf(code, { ignoreForLoopDeclarations: true, onlyWarnArrayDimensions: false });
    expect(on).toMatchObject([{ severity: "hint", message: WARNING, kind: "for" }]);
  });

  it("uses the array-dimension message whenever onlyWarnArrayDimensions is on", () => {
    const code = "for (int i = 0, j = 0; i < 2; i++) {}";
    const both = findingsOf(code, { ignoreForLoopDeclarations: true, onlyWarnArrayDimensions: true });
    expect(both).toMatchObject([{ severity: "hint", message: ARRAY_WARNING, kind: "for" }]);
    expect(findingsOf("int[] a = null, b[] = null;")[0]).toMatchObject({
      severity: "warning",
      message: WARNING,
    });
  });

  it.each([
    ["same array type", "int[] a = null, b = null;", "hint"],
    ["same C-style arrays", "int a[] = null, b[] = null;", "hint"],
    ["same base array type without initializers", "int[] a, b;", "hint"],
    ["plain variable and C-style array", "int a = 0, b[] = null;", "warning"],
    ["base array and extra dimension", "int[] a = null, b[] = null;", "warning"],
    ["different C-style dimensions", "int a[][] = null, b[] = null;", "warning"],
    ["three variables with one different dimension", "int[] a = null, b = null, c[] = null;", "warning"],
  ])("reports %s as %s with onlyWarnArrayDimensions", (_, code, severity) => {
    const found = findingsOf(code, { ignoreForLoopDeclarations: true, onlyWarnArrayDimensions: true });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity, message: ARRAY_WARNING });
  });

  it("skips enum constants but reports fields after them", () => {
    expect(findingsOf("enum E { A, B }")).toEqual([]);
    expect(findingsOf("enum E { A, B; int x, y; }").map((found) => found.names)).toEqual([["x", "y"]]);
  });

  it.each([
    ["a single local", "int a = 1;"],
    ["a single field", "class A { int a = 1; }"],
    ["a single for variable", "for (int i = 0; i < 2; i++) {}"],
    ["an enhanced for", "for (int x : xs) {}"],
    ["a try-with-resources", "try (A a = x; B b = y) {}"],
    ["method parameters", "class A { void m(int a, int b) {} }"],
    ["a record header", "record R(int a, int b) {}"],
    ["an enum constant with arguments", "enum E { A(1), B(2); E(int n) {} }"],
  ])("leaves %s alone", (_, code) => {
    expect(findingsOf(code)).toEqual([]);
  });

  it.each([
    ["without its semicolon", "int a = 1, b = 2"],
    ["with a missing declarator", "int a = 1, ;"],
    ["with a missing initializer", "int a = 1, b = ;"],
    ["in a for initializer", "for (int i = 0, j = ; i < 2; i++) {}"],
  ])("skips incomplete code %s", (_, code) => {
    expect(findingsOf(code)).toEqual([]);
  });

  it("reports nested and block declarations", () => {
    const code =
      "class A {\n" +
      "    void m() {\n" +
      "        if (x) {\n" +
      "            int a = 1, b = 2;\n" +
      "        }\n" +
      "        Runnable r = () -> {\n" +
      "            int c = 3, d = 4;\n" +
      "        };\n" +
      "    }\n" +
      "}\n";
    expect(findingsOf(code).map((found) => [found.kind, found.names])).toEqual([
      ["local", ["a", "b"]],
      ["local", ["c", "d"]],
    ]);
  });

  it("finds the finding containing a caret position", () => {
    const code = "class A {\n    int a = 1, b = 2;\n}";
    const state = stateOf(code);
    const statementFrom = code.indexOf("int a");
    const statementTo = code.indexOf(";", statementFrom) + 1;
    for (const pos of [
      statementFrom,
      code.indexOf("int a") + 1,
      code.indexOf("a = 1"),
      code.indexOf("b = 2"),
      statementTo - 1,
    ]) {
      expect(multipleVariablesInDeclarationAt(state, pos)?.names).toEqual(["a", "b"]);
    }
    expect(multipleVariablesInDeclarationAt(state, 0)).toBeNull();
    expect(multipleVariablesInDeclarationAt(state, code.length)).toBeNull();
    expect(multipleVariablesInDeclarationAt(stateOf("int a = 1;"), "int a = 1;".indexOf("a"))).toBeNull();
  });
});

describe("Split into separate declarations", () => {
  it.each([
    ["local variables", "int a = 1, b = 2;", "int a = 1;\nint b = 2;"],
    ["final local variables", "final int a = 1, b = 2;", "final int a = 1;\nfinal int b = 2;"],
    ["three variables without initializers", "int a, b, c;", "int a;\nint b;\nint c;"],
    ["a field in a class", "class A {\n    int a = 1, b = 2;\n}", "class A {\n    int a = 1;\n    int b = 2;\n}"],
    [
      "a final field",
      "class A {\n    private static final int A = 1, B = 2;\n}",
      "class A {\n    private static final int A = 1;\n    private static final int B = 2;\n}",
    ],
    [
      "an interface constant",
      "interface I {\n    int A = 1, B = 2;\n}",
      "interface I {\n    int A = 1;\n    int B = 2;\n}",
    ],
    ["a local declaration in a block", "{\n    int a = 1, b = 2;\n}", "{\n    int a = 1;\n    int b = 2;\n}"],
    [
      "a multi-line declaration",
      "class A {\n    int a = 1,\n        b = 2;\n}",
      "class A {\n    int a = 1;\n    int b = 2;\n}",
    ],
    [
      "an annotated field",
      "class A {\n    @Deprecated\n    int a = 1, b = 2;\n}",
      "class A {\n    @Deprecated\n    int a = 1;\n    @Deprecated\n    int b = 2;\n}",
    ],
    ["C-style arrays", "int a[] = null, b[] = null;", "int[] a = null;\nint[] b = null;"],
    ["mixed C-style arrays", "int[] a = null, b[] = null;", "int[] a = null;\nint[][] b = null;"],
    ["an annotated outer dimension", "int[] a @B [], b;", "int @B [][] a;\nint[] b;"],
    ["annotations on both dimensions", "int @A [] a @B [], b;", "int @B [] @A [] a;\nint @A [] b;"],
    [
      "array dimensions outside a generic type",
      "final List<int[]> @A [][] a[], b;",
      "final List<int[]>[] @A [][] a;\nfinal List<int[]> @A [][] b;",
    ],
    ["multiple C-style dimensions", "int a[][] = null, b[] = null;", "int[][] a = null;\nint[] b = null;"],
  ])("splits %s", (_, code, expected) => {
    expect(split(code)).toBe(expected);
  });

  it.each([
    ["a block comment before a declarator", "int a = 1, /* c */ b = 2;", "int a = 1;\n/* c */ int b = 2;"],
    [
      "a line comment before a declarator",
      "class A {\n    int a = 1, // c\n        b = 2;\n}",
      "class A {\n    int a = 1;\n    // c\n    int b = 2;\n}",
    ],
    ["a block comment after the last declarator", "int a = 1, b = 2 /* tail */;", "int a = 1;\nint b = 2 /* tail */;"],
  ])("splits with %s", (_, code, expected) => {
    expect(split(code)).toBe(expected);
  });

  it.each([
    ["a comment in the type", "final /* c */ int a = 1, b = 2;"],
    ["a comment between a name and its C-style brackets", "int a /* c */ [] = null, b[] = null;"],
    ["a line comment before the semicolon", "int a = 1, b = 2 // tail\n;"],
  ])("leaves the finding but skips the fix with %s", (_, code) => {
    const found = findingsOf(code);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ names: ["a", "b"], message: WARNING });
    expect(found[0]?.change).toBeUndefined();
    expect(split(code)).toBeNull();
  });

  it("splits a for initializer and keeps its first variable in the header", () => {
    const code =
      "class A {\n" +
      "    void m() {\n" +
      "        for (int i = 0, j = 1; i < 3; i++) {\n" +
      "            sum += j;\n" +
      "        }\n" +
      "    }\n" +
      "}\n";
    const expected =
      "class A {\n" +
      "    void m() {\n" +
      "        int j = 1;\n" +
      "        for (int i = 0; i < 3; i++) {\n" +
      "            sum += j;\n" +
      "        }\n" +
      "    }\n" +
      "}\n";
    expect(split(code)).toBe(expected);
  });

  it("keeps the last for variable in the header when a later initializer uses an earlier variable", () => {
    const code = "for (int i = 0, j = i + 1; i < 3; i++) {}";
    expect(split(code)).toBe("int i = 0;\nfor (int j = i + 1; i < 3; i++) {}");
  });

  it("moves all but the last for variable when any later initializer depends on an earlier one", () => {
    const code = "for (int i = 0, j = i, k = 2; i < 3; i++) {}";
    expect(split(code)).toBe("int i = 0;\nint j = i;\nfor (int k = 2; i < 3; i++) {}");
  });

  it("ignores names in strings and comments when checking for dependencies", () => {
    expect(split('for (int i = 0, j = "i".length(); i < 2; i++) {}')).toBe(
      'int j = "i".length();\nfor (int i = 0; i < 2; i++) {}',
    );
    expect(split("for (int i = 0, j = 1 /* i */; i < 2; i++) {}")).toBe(
      "int j = 1 /* i */;\nfor (int i = 0; i < 2; i++) {}",
    );
  });

  it.each([
    ["calls", "int i = next(), n = next();", "int i = next();\nfor (int n = next();"],
    ["a call after a read", "int i = pos, n = next();", "int i = pos;\nfor (int n = next();"],
    ["a read after a call", "int i = next(), n = pos;", "int i = next();\nfor (int n = pos;"],
    ["an update", "int i = p++, n = p;", "int i = p++;\nfor (int n = p;"],
    ["an assignment", "int i = this.p, n = (p = 3);", "int i = this.p;\nfor (int n = (p = 3);"],
    ["a constructor", "A a = new A(), b = new A();", "A a = new A();\nfor (A b = new A();"],
    ["a field with the name of a later variable", "int i = n, n = 5;", "int i = n;\nfor (int n = 5;"],
  ])("keeps the order of for initializers: %s", (_, init, expected) => {
    expect(split(`for (${init} i < n; i++) {}`)).toBe(`${expected} i < n; i++) {}`);
  });

  it.each([
    ["a call after a literal", "int i = 0, n = size();", "int n = size();\nfor (int i = 0;"],
    ["a literal after a call", "int i = size(), n = 0;", "int n = 0;\nfor (int i = size();"],
    ["reads alone", "int i = start, n = end;", "int n = end;\nfor (int i = start;"],
  ])("keeps the first for variable in the header when the order makes no difference: %s", (_, init, expected) => {
    expect(split(`for (${init} i < n; i++) {}`)).toBe(`${expected} i < n; i++) {}`);
  });

  it.each([
    ["another loop", "for (int n = 6; n > 0; n--) g(n);"],
    ["a later declaration", "int n = 6;"],
    ["a field", "g(n);"],
    ["the parameter of a lambda", "run(n -> g(1));"],
    ["a method reference", "run(n::g);"],
    ["a type pattern", "switch (x) { case String n -> f(1); default -> g(1); }"],
    ["a type pattern with a colon", "switch (x) { case String n: f(1); }"],
    ["a record pattern", "switch (x) { case P(int n) -> f(1); default -> g(1); }"],
    ["a pattern in a switch expression", "return switch (x) { case String n -> 1; default -> 2; };"],
  ])("puts braces around a for loop followed by the name of a moved variable: %s", (_, after) => {
    expect(split(`for (int i = 0, n = 5; i < n; i++) f(i);\n${after}`)).toBe(
      `{\n    int n = 5;\n    for (int i = 0; i < n; i++) f(i);\n}\n${after}`,
    );
  });

  it("puts braces around a for loop when the code after it is not parsed yet", () => {
    const loop = "for (int i = 0, n = 5; i < n; i++) f(i);";
    const state = EditorState.create({ doc: `${loop}\ng(1);\nint n = 6;`, extensions: [indentUnit.of("    ")] });
    const tree = javaWithInjections().language.parser.parse(`${loop}\ng(1);`);
    const change = multipleVariablesInDeclarations(state, tree)[0]!.change!;
    expect(state.update({ changes: change }).state.doc.toString()).toBe(
      "{\n    int n = 5;\n    for (int i = 0; i < n; i++) f(i);\n}\ng(1);\nint n = 6;",
    );
  });

  it("puts braces around a for loop in a switch branch when a later branch declares the name", () => {
    expect(
      split(
        "switch (x) {\n    case 1:\n        for (int i = 0, n = 5; i < n; i++) f(i);\n        break;\n    default:\n        int n = 1;\n}",
      ),
    ).toBe(
      "switch (x) {\n    case 1:\n        {\n            int n = 5;\n            for (int i = 0; i < n; i++) f(i);\n        }\n        break;\n    default:\n        int n = 1;\n}",
    );
  });

  it.each(["n();", "a.n = 1;", "this.n = 1;", "int i = 1;", '// n\ng("n");'])(
    "adds no braces to a for loop followed by %s",
    (after) => {
      expect(split(`for (int i = 0, n = 5; i < n; i++) f(i);\n${after}`)).toBe(
        `int n = 5;\nfor (int i = 0; i < n; i++) f(i);\n${after}`,
      );
    },
  );

  it("moves declarations before a for in a block without wrapping it", () => {
    expect(split("for (int i = 0, j = 1; i < 2; i++) {}")).toBe("int j = 1;\nfor (int i = 0; i < 2; i++) {}");
    const code = "class A {\n" + "    A() {\n" + "        for (int i = 0, j = 1; i < 2; i++) {}\n" + "    }\n" + "}\n";
    const expected =
      "class A {\n" +
      "    A() {\n" +
      "        int j = 1;\n" +
      "        for (int i = 0; i < 2; i++) {}\n" +
      "    }\n" +
      "}\n";
    expect(split(code)).toBe(expected);
  });

  it("wraps a for that is a single-statement parent in a block", () => {
    const code =
      "class A {\n" +
      "    void m() {\n" +
      "        if (x) for (int i = 0, j = 1; i < 2; i++) f(i);\n" +
      "    }\n" +
      "}\n";
    const expected =
      "class A {\n" +
      "    void m() {\n" +
      "        if (x) {\n" +
      "            int j = 1;\n" +
      "            for (int i = 0; i < 2; i++) f(i);\n" +
      "        }\n" +
      "    }\n" +
      "}\n";
    expect(split(code)).toBe(expected);
  });

  it("shifts the wrapped for body when it spans lines", () => {
    const code =
      "class A {\n" +
      "    void m() {\n" +
      "        if (x) for (int i = 0, j = 1; i < 2; i++) {\n" +
      "            f(i);\n" +
      "        }\n" +
      "    }\n" +
      "}\n";
    const expected =
      "class A {\n" +
      "    void m() {\n" +
      "        if (x) {\n" +
      "            int j = 1;\n" +
      "            for (int i = 0; i < 2; i++) {\n" +
      "                f(i);\n" +
      "            }\n" +
      "        }\n" +
      "    }\n" +
      "}\n";
    expect(split(code)).toBe(expected);
  });

  it("reports a labeled for loop but leaves its declaration where it is", () => {
    const code =
      "class A {\n" +
      "    void m() {\n" +
      "        if (x) outer: for (int i = 0, j = 1; i < 2; i++) continue outer;\n" +
      "    }\n" +
      "}\n";
    expect(split(code)).toBeNull();
    expect(findingsOf(code).map((found) => [found.kind, found.severity])).toEqual([["for", "hint"]]);
    expect(split("outer: for (int i = 0, j = 1; i < 2; i++) {}")).toBeNull();
  });
});

describe("Split into separate declarations action", () => {
  it("offers the action at the caret with its label and quick-fix mark", () => {
    const view = mount("int a = 1, ¦b = 2;");
    const [action, ...rest] = javaMultipleVariablesInDeclarationIntentions(view);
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
    ["the declaration start", "¦int a = 1, b = 2;", "int a = 1;\nint b = 2;"],
    ["the type", "int¦ a = 1, b = 2;", "int a = 1;\nint b = 2;"],
    ["the first variable", "int ¦a = 1, b = 2;", "int a = 1;\nint b = 2;"],
    ["the second variable", "int a = 1, ¦b = 2;", "int a = 1;\nint b = 2;"],
    ["the last variable name", "int a = 1, b = 2¦;", "int a = 1;\nint b = 2;"],
    ["a field", "class A {\n    int a = 1, ¦b = 2;\n}", "class A {\n    int a = 1;\n    int b = 2;\n}"],
  ])("is offered with the caret on %s", (_, code, expected) => {
    expect(replace(code)).toBe(expected);
  });

  it("isn't offered away from a multiple-variable declaration", () => {
    expect(replace("int a = 1; ¦int b = 2;")).toBeNull();
    expect(replace("int a = 1, b = 2; ¦int c = 3;")).toBeNull();
    expect(replace("class A { ¦int a = 1; }")).toBeNull();
    expect(replace("for (int i = 0; i < 2; i++) { ¦f(i); }")).toBeNull();
    expect(replace("int a = 1, b = ; ¦")).toBeNull();
    expect(replace("final /* c */ int ¦a = 1, b = 2;")).toBeNull();
    expect(replace("int a /* c */ [] = null, ¦b[] = null;")).toBeNull();
  });

  it("moves the caret to the split declaration", () => {
    const view = mount("class A {\n    int a = 1, ¦b = 2;\n}");
    void javaMultipleVariablesInDeclarationIntentions(view)[0]!.run();
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("class A {\n    ");
    expect(view.state.sliceDoc(head)).toBe("int a = 1;\n    int b = 2;\n}");
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(javaMultipleVariablesInDeclarationIntentions(mount("int a = 1, ¦b = 2;", options))).toEqual([]);
    }
    expect(javaMultipleVariablesInDeclarationIntentions(mount("int a = 1, ¦b ¦= 2;"))).toEqual([]);
    expect(javaMultipleVariablesInDeclarationIntentions(mount("int a = 1, b = 2¦;")).map((a) => a.label)).toEqual([
      LABEL,
    ]);
  });

  it("aborts when the document changed while the action waited", () => {
    const view = mount("int a = 1, ¦b = 2;");
    const action = javaMultipleVariablesInDeclarationIntentions(view)[0]!;
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("int a = 1, b = 2; // changed");
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount("int a = 1, ¦b = 2; // end");
    const action = javaMultipleVariablesInDeclarationIntentions(view)[0]!;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    void action.run();
    expect(view.state.doc.toString()).toBe("int a = 1, b = 2; // end");
  });
});

describe("quick fixes", () => {
  it("fixes the declaration of a warning range", () => {
    const view = mount("int a = 1, b = 2;");
    const { from, to } = offsetsOf(view, "a");
    const [fix, ...rest] = javaMultipleVariablesInDeclarationFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("int a = 1;\nint b = 2;");
  });

  it("fixes a for declaration from its whole-declaration range", () => {
    const view = mount("for (int i = 0, j = 1; i < 2; i++) {}");
    const text = view.state.doc.toString();
    const from = text.indexOf("int i");
    const to = text.indexOf(";", from) + 1;
    const [fix, ...rest] = javaMultipleVariablesInDeclarationFixes(view, from, to);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("int j = 1;\nfor (int i = 0; i < 2; i++) {}");
  });

  it("offers the fix for any range overlapping the declaration", () => {
    const view = mount("int a = 1, b = 2;");
    const type = offsetsOf(view, "int");
    const semicolon = offsetsOf(view, ";");
    expect(javaMultipleVariablesInDeclarationFixes(view, type.from, type.to)).toHaveLength(1);
    expect(javaMultipleVariablesInDeclarationFixes(view, semicolon.from, semicolon.to)).toHaveLength(1);
  });

  it("returns a fix for each declaration in a wider range, and none for other code", () => {
    const view = mount("int a = 1, b = 2; int c = 3, d = 4; // note");
    const text = view.state.doc.toString();
    expect(javaMultipleVariablesInDeclarationFixes(view, 0, text.length).map((f) => f.label)).toEqual([LABEL, LABEL]);
    const note = offsetsOf(view, "note");
    expect(javaMultipleVariablesInDeclarationFixes(view, note.from, note.to)).toEqual([]);
  });

  it("fixes only the declaration a narrow range names", () => {
    const view = mount("int a = 1, b = 2; int c = 3, d = 4;");
    const dFrom = view.state.doc.toString().lastIndexOf("d = 4");
    const [fix, ...rest] = javaMultipleVariablesInDeclarationFixes(view, dFrom, dFrom + 1);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("int a = 1, b = 2; int c = 3;\nint d = 4;");
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("int a = 1, b = 2;");
    const { from, to } = offsetsOf(view, "a");
    const [fix] = javaMultipleVariablesInDeclarationFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("int a = 1, b = 2; // changed");
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("int a = 1, b = 2;", options);
      const { from, to } = offsetsOf(view, "a");
      expect(javaMultipleVariablesInDeclarationFixes(view, from, to)).toEqual([]);
    }
  });

  it("is not offered while the inspection is off, while the intention still is", () => {
    setEnabled(false);
    const view = mount("int a = 1, ¦b = 2;");
    const { from, to } = offsetsOf(view, "a");
    expect(javaMultipleVariablesInDeclarationFixes(view, from, to)).toEqual([]);
    expect(javaMultipleVariablesInDeclarationIntentions(view).map((a) => a.label)).toEqual([LABEL]);
  });

  it("is not offered for a declaration whose fix would drop a comment", () => {
    const view = mount("final /* c */ int a = 1, b = 2;");
    const { from, to } = offsetsOf(view, "a = 1");
    expect(javaMultipleVariablesInDeclarationFixes(view, from, to)).toEqual([]);
  });
});

describe("in the Java semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("int a = 1, ¦b = 2;");
    const text = view.state.doc.toString();
    const from = text.indexOf("a = 1");
    const semantics = languageSemantics("java")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, from, from + 1).map((i) => i.id)).toEqual([INTENTION_ID]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount("int a = 1, ¦b = 2;");
    const text = view.state.doc.toString();
    const from = text.indexOf("a = 1");
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, from, from + 1).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  beforeEach(() => setSeverity("warning"));

  it("reports multiple declarations after a pause, and ignores the rest", async () => {
    const view = open(
      "int a = 1, b = 2;\n" +
        "int single = 0;\n" +
        "final /* c */ int c = 1, d = 2;\n" +
        "for (int i = 0, j = 2; i < 2; i++) {}\n" +
        "for (int x : xs) {}\n",
    );
    await settle();
    const text = view.state.doc.toString();
    const doc = view.state.doc;
    const aFrom = text.indexOf("a = 1");
    const cFrom = text.indexOf("c = 1");
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: offsetsToRange(doc, aFrom, aFrom + 1),
        severity: "warning",
        message: WARNING,
        source: "Java",
        code: JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
      },
      {
        range: offsetsToRange(doc, cFrom, cFrom + 1),
        severity: "warning",
        message: WARNING,
        source: "Java",
        code: JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
      },
    ]);
  });

  it("uses the array-dimension option for severity, message and range", async () => {
    setOptions({ onlyWarnArrayDimensions: true });
    const view = open("int[] a = null, b = null;\nint[] c = null, d[] = null;\n");
    await settle();
    const text = view.state.doc.toString();
    const doc = view.state.doc;
    const cFrom = text.indexOf("c = null");
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: offsetsToRange(doc, cFrom, cFrom + 1),
        severity: "warning",
        message: ARRAY_WARNING,
        source: "Java",
        code: JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
      },
    ]);
  });

  it("updates when the for-loop option changes at runtime", async () => {
    const view = open("for (int i = 0, j = 0; i < 2; i++) {}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setOptions({ ignoreForLoopDeclarations: false });
    await settle();
    const text = view.state.doc.toString();
    const iFrom = text.indexOf("i = 0");
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: offsetsToRange(view.state.doc, iFrom, iFrom + 1),
        severity: "warning",
        message: WARNING,
        source: "Java",
        code: JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
      },
    ]);
    setOptions({ ignoreForLoopDeclarations: false, onlyWarnArrayDimensions: true });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open("class A {\n    int a = 1, b = 2;\n    int c = 3, d = 4;\n}\n");
    await settle();
    const doc = view.state.doc;
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = rangeToOffsets(doc, diagnosticsFor(PATH)[0]!.range);
    const [fix] = javaMultipleVariablesInDeclarationFixes(view, first.from, first.to);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A {\n    int a = 1;\n    int b = 2;\n    int c = 3, d = 4;\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const text = view.state.doc.toString();
    const cFrom = text.indexOf("c = 3");
    expect(rangeToOffsets(view.state.doc, diagnosticsFor(PATH)[0]!.range)).toEqual({
      from: cFrom,
      to: cFrom + 1,
    });
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("int a = 1, b = 2;\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const text = view.state.doc.toString();
    const at = text.indexOf("a = 1");
    expect(javaMultipleVariablesInDeclarationFixes(view, at, at + 1)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(javaMultipleVariablesInDeclarationFixes(view, at, at + 1)).toHaveLength(1);
  });

  it("is on by default, without highlighting", async () => {
    useProject.setState({ settings: null });
    open("int a = 1, b = 2;\n");
    await settle();
    expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "hint" }]);
  });

  it("leaves out a for initializer when the profile raises the level", async () => {
    setSeverity("error");
    open("for (int i = 0, j = 0; i < 2; i++) {}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("uses the severity its profile sets", async () => {
    setSeverity("error");
    open("int a = 1, b = 2;\n");
    await settle();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "error",
        message: WARNING,
      },
    ]);
  });

  it("highlights the whole declaration at the INFORMATION profile level", async () => {
    setSeverity("none");
    const view = open("int a = 1, b = 2;\n");
    await settle();
    const text = view.state.doc.toString();
    const from = text.indexOf("int a");
    const to = text.indexOf(";", from) + 1;
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: offsetsToRange(view.state.doc, from, to),
        severity: "hint",
        message: WARNING,
        source: "Java",
        code: JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
      },
    ]);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/A.java";
    open("int a = 1, b = 2;\n", { path });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });

  it("leaves diagnostics from other producers alone", async () => {
    const view = open("int a = 1, b = 2;\n");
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
    expect(messages()).toEqual(expect.arrayContaining(["Other problem", WARNING]));
    setEnabled(false);
    await settle();
    expect(messages()).toEqual(["Other problem"]);
  });
});

describe("in the LSP extensions", () => {
  it("installs the inspection extensions for Java files only", () => {
    const ctx = (language: string) => ({ doc: 1, path: "/p/a", language, uiMode: null, readOnly: false }) as never;
    const rust = lspExtensions(ctx("rust")).length;
    expect(lspExtensions(ctx("java")).length).toBeGreaterThan(rust);
    expect(lspExtensions(ctx("kotlin"))).toHaveLength(rust);
  });
});
