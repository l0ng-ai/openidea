import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import type { ExpressionAt, NodeAt, Range, StructuralRanges, SyntaxNode } from "@/bindings";

// --- a hand-built syntax tree over the test document ----------------------------

interface FakeNode {
  kind: string;
  from: number;
  to: number;
  field: string | null;
  parent: FakeNode | null;
  error?: boolean;
}

let text = "";
let nodes: FakeNode[] = [];
let expressionAt: (range: Range) => ExpressionAt = () => {
  throw new Error("no expressionAt");
};
let errors: Range[] = [];
let structural: StructuralRanges | null = null;

const posOf = (off: number) => {
  const line = Text.of(text.split("\n")).lineAt(off);
  return { line: line.number - 1, col: off - line.from };
};
const offOf = (p: { line: number; col: number }) => Text.of(text.split("\n")).line(p.line + 1).from + p.col;
const rangeOf = (from: number, to: number): Range => ({ start: posOf(from), end: posOf(to) });

function toSyntax(n: FakeNode): SyntaxNode {
  return {
    kind: n.kind,
    range: rangeOf(n.from, n.to),
    field: n.field,
    named: true,
    error: !!n.error,
    missing: false,
    hasError: !!n.error,
  };
}

/**
 * Nodes outer → inner: `[kind, needle, nth?, field?]`; `needle` locates the
 * node's text (nth occurrence, default 0). Parents are the innermost earlier
 * node containing it.
 */
function tree(specs: Array<[string, string, number?, string?]>) {
  nodes = [];
  for (const [kind, needle, nth = 0, field = null] of specs) {
    let at = -1;
    for (let i = 0; i <= nth; i++) at = text.indexOf(needle, at + 1);
    if (at < 0) throw new Error(`no ${needle}`);
    const node: FakeNode = { kind, from: at, to: at + needle.length, field, parent: null };
    node.parent = [...nodes].reverse().find((n) => n.from <= node.from && n.to >= node.to) ?? null;
    nodes.push(node);
  }
}

const find = (kind: string, nth = 0) => nodes.filter((n) => n.kind === kind)[nth]!;
const syn = (kind: string, nth = 0) => toSyntax(find(kind, nth));

function nodeAt(range: Range): NodeAt | null {
  const from = offOf(range.start);
  const to = offOf(range.end);
  let best: FakeNode | null = null;
  for (const n of nodes) if (n.from <= from && n.to >= to && (!best || n.to - n.from <= best.to - best.from)) best = n;
  if (!best) return null;
  const ancestors: SyntaxNode[] = [];
  for (let p = best.parent; p; p = p.parent) ancestors.push(toSyntax(p));
  return { node: toSyntax(best), ancestors };
}

const structureMock = {
  support: vi.fn(async () => ({ tree: true, locals: false })),
  expressionAt: vi.fn(async (_doc: number, range: Range) => expressionAt(range)),
  syntaxErrors: vi.fn(async () => ({
    errors: errors.map((range) => ({ kind: "missing", range, expected: ";", message: "missing `;`" })),
    truncated: false,
  })),
  nodeAt: vi.fn(async (_doc: number, range: Range) => nodeAt(range)),
  identifiers: vi.fn(async (_doc: number, name: string) =>
    [...text.matchAll(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "g"))].map((m) => ({
      range: rangeOf(m.index!, m.index! + name.length),
      kind: "identifier",
      qualified: text[m.index! - 1] === ".",
    })),
  ),
  locals: vi.fn(async () => ({ status: "noIdentifier" as const })),
  structuralRanges: vi.fn(async () => structural!),
};

vi.mock("@/editor/structure", () => ({ structure: structureMock }));

const files: Record<string, string> = {};
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      fsReadText: async (path: string) =>
        path in files
          ? { status: "ok", data: files[path] }
          : { status: "error", error: { kind: "notFound", message: path } },
      lspHover: async () => ({ status: "error", error: { kind: "unavailable", message: "no server" } }),
    },
  };
});
vi.mock("@/platform/project", () => ({
  useProject: { getState: () => ({ project: { root: "/p" } }), subscribe: () => () => {} },
}));
const showHint = vi.fn();
vi.mock("@/editor/lsp/hint", () => ({ showHint }));

const { introduceFallback, hoistRefusal } = await import("./introduce");
const { useLspPopup } = await import("@/editor/lsp/popupStore");
const { lspDoc } = await import("@/editor/lsp/lsp");
const { clearLevelCache } = await import("./projectLevel");

// --- editor ---------------------------------------------------------------------

let view: EditorView | null = null;
const views: EditorView[] = [];

function editor(doc: string, language: string, path: string, sel: { anchor: number; head?: number }) {
  text = doc;
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: sel,
      extensions: [history(), lspDoc.of({ doc: 1, path, language, uiMode: null, readOnly: false })],
    }),
  });
  views.push(view);
  return view;
}

const popup = () => useLspPopup.getState().popup;

async function pick(id: string) {
  const p = popup();
  if (p?.kind !== "list") throw new Error(`no list popup: ${JSON.stringify(p)}`);
  useLspPopup.setState({ popup: null });
  await p.items.find((i) => i.id === id)!.run();
  await new Promise((r) => setTimeout(r, 0));
}

function submitName(name: string) {
  const p = popup();
  if (p?.kind !== "rename") throw new Error("no name popup");
  useLspPopup.setState({ popup: null });
  p.onSubmit(name);
}

beforeEach(() => {
  errors = [];
  structural = null;
  clearLevelCache();
  for (const k of Object.keys(files)) delete files[k];
});

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  view = null;
  useLspPopup.setState({ popup: null });
  showHint.mockClear();
});

describe("Introduce Variable fallback", () => {
  const javaSrc = 'class A {\n  void f() {\n    new String("123")\n    g();\n  }\n}\n';

  function javaTree() {
    tree([
      ["program", javaSrc],
      ["class_declaration", javaSrc.trimEnd()],
      ["class_body", '{\n  void f() {\n    new String("123")\n    g();\n  }\n}', 0, "body"],
      ["method_declaration", 'void f() {\n    new String("123")\n    g();\n  }'],
      ["block", '{\n    new String("123")\n    g();\n  }', 0, "body"],
      ["expression_statement", 'new String("123")'],
      ["object_creation_expression", 'new String("123")'],
      ["string_literal", '"123"'],
    ]);
    const e = syn("object_creation_expression");
    expressionAt = () => ({
      expression: e,
      exact: true,
      candidates: [e],
      statement: syn("expression_statement"),
      block: syn("block"),
      functionBoundary: null,
      hasError: true,
    });
  }

  it("replaces a bare expression statement with the declaration (Java 10+: var) as one undo step", async () => {
    files["/p/pom.xml"] = "<properties><maven.compiler.release>17</maven.compiler.release></properties>";
    const from = javaSrc.indexOf("new String");
    const v = editor(javaSrc, "java", "/p/src/A.java", { anchor: from, head: from + 'new String("123")'.length });
    javaTree();
    expect(await introduceFallback(v, "variable", "notReady")).toBe(true);
    expect(v.state.doc.toString()).toBe(
      'class A {\n  void f() {\n    var string = new String("123");\n    g();\n  }\n}\n',
    );
    const p = popup();
    expect(p).toMatchObject({ kind: "rename", initial: "string", note: "Based on syntax (language server not ready)" });
    submitName("text");
    expect(v.state.doc.toString()).toContain('    var text = new String("123");\n');
    undo(v);
    expect(v.state.doc.toString()).toBe(javaSrc);
  });

  it("checks the typed name against the keywords of the file's language", async () => {
    files["/p/pom.xml"] = "<properties><maven.compiler.release>17</maven.compiler.release></properties>";
    const from = javaSrc.indexOf("new String");
    const v = editor(javaSrc, "java", "/p/src/A.java", { anchor: from, head: from + 'new String("123")'.length });
    javaTree();
    await introduceFallback(v, "variable", "notReady");
    const reopen = popup();
    submitName("switch");
    expect(showHint).toHaveBeenCalledTimes(1);
    expect(v.state.doc.toString()).toContain("var string = ");
    useLspPopup.setState({ popup: reopen });
    submitName("end");
    expect(showHint).toHaveBeenCalledTimes(1);
    expect(v.state.doc.toString()).toContain("var end = ");
  });

  it("uses the constructed type below Java 10 and refuses when the type is unknown", async () => {
    files["/p/pom.xml"] = "<properties><maven.compiler.source>1.8</maven.compiler.source></properties>";
    const from = javaSrc.indexOf("new String");
    const v = editor(javaSrc, "java", "/p/src/A.java", { anchor: from, head: from + 'new String("123")'.length });
    javaTree();
    await introduceFallback(v, "variable", "notReady");
    expect(v.state.doc.toString()).toContain('    String string = new String("123");\n');

    const src = "class A {\n  void f() {\n    g(h());\n  }\n}\n";
    view!.destroy();
    const at = src.indexOf("h()");
    const w = editor(src, "java", "/p/src/A.java", { anchor: at, head: at + 3 });
    tree([
      ["program", src],
      ["block", "{\n    g(h());\n  }"],
      ["expression_statement", "g(h());"],
      ["method_invocation", "g(h())"],
      ["method_invocation", "h()"],
    ]);
    const e = syn("method_invocation", 1);
    expressionAt = () => ({
      expression: e,
      exact: true,
      candidates: [e],
      statement: syn("expression_statement"),
      block: syn("block"),
      functionBoundary: null,
      hasError: false,
    });
    expect(await introduceFallback(w, "variable", "notReady")).toBe(true);
    expect(w.state.doc.toString()).toBe(src);
    expect(showHint.mock.calls.at(-1)?.[1]).toMatch(/type of the expression is unknown/);
  });

  /** Runs Introduce Variable on `expr` in `sink(expr);`; `nodes`: its node kind, and those inside parentheses. */
  async function introduceArgument(language: string, expr: string, ...nodes: [string, string][]) {
    const src = `{\n  sink(${expr});\n}\n`;
    const at = src.indexOf(expr);
    const v = editor(src, language, `/p/a.${language}`, { anchor: at, head: at + expr.length });
    tree([
      ["program", src],
      ["block", src.trimEnd()],
      ["expression_statement", `sink(${expr});`],
      ["call", `sink(${expr})`],
      ["argument_list", `(${expr})`],
      ...nodes,
    ]);
    const e = syn(nodes[0]![0]);
    expressionAt = () => ({
      expression: e,
      exact: true,
      candidates: [e],
      statement: syn("expression_statement"),
      block: syn("block"),
      functionBoundary: null,
      hasError: false,
    });
    expect(await introduceFallback(v, "variable", "notReady")).toBe(true);
    return { src, after: v.state.doc.toString() };
  }

  it.each([
    ["java", "null", "null_literal"],
    ["java", "() -> 1", "lambda_expression"],
    ["java", "String::valueOf", "method_reference"],
    ["csharp", "null", "null_literal"],
    ["csharp", "x => x + 1", "lambda_expression"],
    ["csharp", "async (a, b) => a", "lambda_expression"],
    ["csharp", "async(x) => x", "lambda_expression"],
    ["csharp", "(größe) => größe * 2", "lambda_expression"],
    ["csharp", "(a /* index */, b) => a", "lambda_expression"],
    ["csharp", "delegate { }", "anonymous_method_expression"],
    ["csharp", "new()", "implicit_object_creation_expression"],
    ["csharp", "default", "default_expression"],
    ["csharp", "[1, 2]", "collection_expression"],
    ["csharp", "{ 1, 2 }", "initializer_expression"],
    ["go", "nil", "nil"],
    ["cpp", "NULL", "null"],
    ["kotlin", "{ x -> x }", "lambda_literal"],
    ["kotlin", "{ acc, x -> acc + x }", "lambda_literal"],
    ["kotlin", "{ (a, b) -> a }", "lambda_literal"],
    ["kotlin", "{ _ -> 1 }", "lambda_literal"],
    ["kotlin", "{ acc: Int, x -> acc + x }", "lambda_literal"],
    ["kotlin", "{ f: (Int, Int) -> Int, x -> f(x, 1) }", "lambda_literal"],
    ["kotlin", "fun(x) = x", "anonymous_function"],
    ["swift", "{ a, b in a < b }", "lambda_literal"],
    ["swift", "{ (a, b) in a }", "lambda_literal"],
    ["swift", "{ x -> Int in x }", "lambda_literal"],
    ["swift", "{ [weak self] x in x }", "lambda_literal"],
    ["swift", "{ a, b throws -> Int in a }", "lambda_literal"],
    ["swift", "nil", "nil_literal"],
    ["swift", ".red", "prefix_expression"],
    ["swift", ".init(x: 1)", "call_expression"],
    ["swift", "\\.name", "navigation_expression"],
    ["swift", "&x", "prefix_expression"],
    ["swift", "[]", "array_literal"],
    ["swift", "[:]", "dictionary_literal"],
    ["swift", "[.red]", "array_literal"],
    ["scala", "x => x", "lambda_expression"],
    ["scala", "(a, b) => a", "lambda_expression"],
    ["scala", "(f: (Int, Int) => Int, b) => b", "lambda_expression"],
    ["scala", "implicit x => x", "lambda_expression"],
    ["scala", "_ + 1", "infix_expression"],
    ["scala", "_.name", "field_expression"],
    ["scala", "f(1, _)", "call_expression"],
    ["scala", "(_, _)", "tuple_expression"],
    ["scala", "x + f(_)", "infix_expression"],
  ])("refuses an expression without a type of its own (%s: %s)", async (language, expr, kind) => {
    files["/p/pom.xml"] = "<properties><maven.compiler.release>17</maven.compiler.release></properties>";
    const { src, after } = await introduceArgument(language, expr, [kind, expr]);
    expect(after).toBe(src);
    expect(showHint.mock.calls.at(-1)?.[1]).toBe(
      "Cannot perform refactoring: the expression has no type of its own, only the one its place expects",
    );
    expect(popup()).toBeNull();
  });

  it("looks for that expression inside parentheses", async () => {
    files["/p/pom.xml"] = "<properties><maven.compiler.release>17</maven.compiler.release></properties>";
    const { src, after } = await introduceArgument(
      "java",
      "(( null ))",
      ["parenthesized_expression", "(( null ))"],
      ["parenthesized_expression", "( null )"],
      ["null_literal", "null"],
    );
    expect(after).toBe(src);
    const sum = await introduceArgument(
      "java",
      "(a + b)",
      ["parenthesized_expression", "(a + b)"],
      ["binary_expression", "a + b"],
    );
    expect(sum.after).toMatch(/var \w+ = \(a \+ b\);/);
  });

  it.each([
    ["java", "(Runnable) () -> run()", "cast_expression", "var"],
    ["csharp", "() => 1", "lambda_expression", "var"],
    ["csharp", "(int x) => x", "lambda_expression", "var"],
    ["csharp", "(Dictionary<int, string> d, int n) => n", "lambda_expression", "var"],
    ["csharp", '(string s = "a, b, c") => s.Length', "lambda_expression", "var"],
    ["csharp", "delegate (int x) { return x; }", "anonymous_method_expression", "var"],
    ["csharp", "default(int)", "default_expression", "var"],
    ["go", "func() int { return 1 }", "func_literal", ""],
    ["cpp", "nullptr", "null", "auto"],
    ["typescript", "null", "null", "const"],
    ["python", "None", "none", ""],
    ["kotlin", "{ x: Int -> x }", "lambda_literal", "val"],
    ["kotlin", "{ f: (Int) -> Int -> f(1) }", "lambda_literal", "val"],
    ["kotlin", "{ save() }", "lambda_literal", "val"],
    ["kotlin", "{ a: Int, b: Int -> max(a, b) }", "lambda_literal", "val"],
    ["kotlin", "{ t: Triple<A, B, C> -> t }", "lambda_literal", "val"],
    ["kotlin", "{ m: Map<String, List<Int>>, n: Int -> m }", "lambda_literal", "val"],
    ["kotlin", "fun(m: Map<String, List<Int>>) = m", "anonymous_function", "val"],
    ["kotlin", "{ -> 1 }", "lambda_literal", "val"],
    ["kotlin", "{ Foo::bar }", "lambda_literal", "val"],
    ["kotlin", '{ log("it") }', "lambda_literal", "val"],
    ["kotlin", "{ p.it + edit }", "lambda_literal", "val"],
    ["kotlin", "fun(x: Int) = x", "anonymous_function", "val"],
    ["kotlin", "null", "identifier", "val"],
    ["swift", "{ (x: Int) -> Int in x }", "lambda_literal", "let"],
    ["swift", "{ (m: [Int: Int], n: Int) in n }", "lambda_literal", "let"],
    ["swift", "{ () in 1 }", "lambda_literal", "let"],
    ["swift", "{ save() }", "lambda_literal", "let"],
    ["swift", "{ begin }", "lambda_literal", "let"],
    ["swift", "{ @MainActor in save() }", "lambda_literal", "let"],
    ["swift", "{ for i in a { } }", "lambda_literal", "let"],
    ["swift", "-x", "prefix_expression", "let"],
    ["swift", '["a"]', "array_literal", "let"],
    ["swift", "a.map(.red)", "call_expression", "let"],
    ["scala", "(x: Int) => x", "lambda_expression", "val"],
    ["scala", "(m: Map[Int, Int], f: Int => Int) => f(1)", "lambda_expression", "val"],
    ["scala", "() => 1", "lambda_expression", "val"],
    ["scala", "(m: Map[String, List[Int]]) => m", "lambda_expression", "val"],
    ["scala", "(f: (Int, (Int, Int)) => Int) => 1", "lambda_expression", "val"],
    ["scala", "f _", "method_value", "val"],
    ["scala", "f(_, _)", "call_expression", "val"],
    ["scala", '"""a _ b""" + c', "infix_expression", "val"],
    ["scala", "x match { case Some(_) => 1 }", "match_expression", "val"],
    ["scala", "xs.map(_ + 1)", "call_expression", "val"],
    ["scala", "xs.foldLeft(0)(_ + _)", "call_expression", "val"],
    ["scala", "g(f(1, _))", "call_expression", "val"],
    ["scala", "xs.asInstanceOf[List[_]]", "generic_function", "val"],
    ["scala", "my_name + 1_000", "infix_expression", "val"],
    ["scala", "(_: Int) + 1", "infix_expression", "val"],
  ])("still introduces a variable for %s: %s", async (language, expr, kind, keyword) => {
    files["/p/pom.xml"] = "<properties><maven.compiler.release>17</maven.compiler.release></properties>";
    const { after } = await introduceArgument(language, expr, [kind, expr]);
    const [, declaration] = after.split("\n");
    expect(declaration!.trim().startsWith(keyword)).toBe(true);
    expect(declaration).toContain(`= ${expr}`);
    expect(after).toMatch(/sink\(\w+\);/);
  });

  /** Runs Introduce Variable on `expr`, the first node of kind `kind` in `src`, over the given tree. */
  async function introduceIn(
    language: string,
    src: string,
    kind: string,
    statement: string,
    specs: Parameters<typeof tree>[0],
  ) {
    const v = editor(src, language, `/p/a.${language}`, { anchor: 0 });
    tree(specs);
    const { from, to } = find(kind);
    v.dispatch({ selection: { anchor: from, head: to } });
    const e = syn(kind);
    expressionAt = () => ({
      expression: e,
      exact: true,
      candidates: [e],
      statement: syn(statement),
      block: syn("block"),
      functionBoundary: null,
      hasError: false,
    });
    expect(await introduceFallback(v, "variable", "notReady")).toBe(true);
    return v;
  }

  const NO_TYPE = /the expression has no type of its own/;

  it.each([
    ["kotlin", "{ it + 1 }", "it", "identifier", true],
    ["kotlin", '{ "$it" }', "it", "string_content", true],
    ["kotlin", '{ "in it" }', "it", "string_content", false],
    ["swift", "{ $0 + 1 }", "$0", "simple_identifier", true],
    ["swift", '{ save("$0") }', "$0", "line_str_text", false],
  ])("finds the implicit parameter of a lambda (%s: %s)", async (language, lambda, name, kind, refused) => {
    const src = `{\n  sink(${lambda})\n}\n`;
    const v = await introduceIn(language, src, "lambda_literal", "call_expression", [
      ["source_file", src],
      ["block", src.trimEnd()],
      ["call_expression", `sink(${lambda})`],
      ["value_argument", lambda],
      ["lambda_literal", lambda],
      [kind, name, src.split(name).length - 2],
    ]);
    expect(v.state.doc.toString() === src).toBe(refused);
    if (refused) expect(showHint.mock.calls.at(-1)?.[1]).toMatch(NO_TYPE);
  });

  it.each([
    ["xs.each { it }", false],
    ["xs.each { x -> it }", true],
    ["buildString { it }", true],
    ["with(a) { it }", true],
  ])("leaves the implicit parameter to the lambda it belongs to (%s)", async (body, refused) => {
    const src = `{\n  sink({ ${body} })\n}\n`;
    const v = await introduceIn("kotlin", src, "lambda_literal", "call_expression", [
      ["source_file", src],
      ["block", src.trimEnd()],
      ["call_expression", `sink({ ${body} })`],
      ["lambda_literal", `{ ${body} }`],
      ["lambda_literal", body.slice(body.indexOf("{"))],
      ["identifier", "it"],
    ]);
    expect(v.state.doc.toString() === src).toBe(refused);
  });

  it.each([
    ["kotlin", "annotated_lambda"],
    ["swift", "call_suffix"],
    ["swift", "constructor_suffix"],
  ])("keeps a lambda outside the parentheses of its call (%s)", async (language, wrapper) => {
    const src = "{\n  run { save() }\n}\n";
    const v = await introduceIn(language, src, "lambda_literal", "call_expression", [
      ["source_file", src],
      ["block", src.trimEnd()],
      ["call_expression", "run { save() }"],
      [wrapper, "{ save() }"],
      ["lambda_literal", "{ save() }"],
    ]);
    expect(v.state.doc.toString()).toBe(src);
    expect(showHint.mock.calls.at(-1)?.[1]).toMatch(/a name can't replace a lambda outside the parentheses/);
  });

  it("does not offer such a lambda as another occurrence", async () => {
    const src = "{\n  sink({ save() })\n  run { save() }\n}\n";
    const v = await introduceIn("swift", src, "lambda_literal", "call_expression", [
      ["source_file", src],
      ["block", src.trimEnd()],
      ["call_expression", "sink({ save() })"],
      ["value_argument", "{ save() }"],
      ["lambda_literal", "{ save() }"],
      ["call_expression", "run { save() }"],
      ["call_suffix", "{ save() }", 1],
      ["lambda_literal", "{ save() }", 1],
    ]);
    expect(popup()?.kind).toBe("rename");
    expect(v.state.doc.toString()).toMatch(/let (\w+) = \{ save\(\) \}\n {2}sink\(\1\)\n {2}run \{ save\(\) \}/);
  });

  it("does not declare a variable before the parameters of a Scala lambda in braces", async () => {
    const src = "{\n  xs.map { x => f(x).size }\n}\n";
    const v = await introduceIn("scala", src, "call_expression", "lambda_expression", [
      ["compilation_unit", src],
      ["block", "{ x => f(x).size }"],
      ["lambda_expression", "x => f(x).size"],
      ["field_expression", "f(x).size"],
      ["call_expression", "f(x)"],
    ]);
    expect(v.state.doc.toString()).toBe(src);
    expect(showHint.mock.calls.at(-1)?.[1]).toMatch(/in a lambda with an expression body/);
  });

  const tsSrc = "function f(o) {\n  const a = o.getUser().name;\n  log(o.getUser());\n}\n";

  function tsTree() {
    tree([
      ["program", tsSrc],
      ["function_declaration", tsSrc.trimEnd()],
      ["statement_block", "{\n  const a = o.getUser().name;\n  log(o.getUser());\n}", 0, "body"],
      ["lexical_declaration", "const a = o.getUser().name;"],
      ["member_expression", "o.getUser().name", 0, "value"],
      ["call_expression", "o.getUser()", 0, "object"],
      ["expression_statement", "log(o.getUser());"],
      ["call_expression", "log(o.getUser())"],
      ["arguments", "(o.getUser())", 0, "arguments"],
      ["call_expression", "o.getUser()", 1],
    ]);
    const call = syn("call_expression", 0);
    expressionAt = () => ({
      expression: call,
      exact: false,
      candidates: [call, syn("member_expression")],
      statement: syn("lexical_declaration"),
      block: syn("statement_block"),
      functionBoundary: null,
      hasError: false,
    });
  }

  it("offers expressions at the caret, then all occurrences, and names after the callee", async () => {
    const v = editor(tsSrc, "typescript", "/p/a.ts", { anchor: tsSrc.indexOf("getUser") + 2 });
    tsTree();
    expect(await introduceFallback(v, "variable", "notReady")).toBe(true);
    const chooser = popup();
    expect(chooser).toMatchObject({ kind: "list", title: "Expressions" });
    expect(chooser?.kind === "list" && chooser.items.map((i) => i.label)).toEqual(["o.getUser()", "o.getUser().name"]);
    await pick("0");
    expect(popup()).toMatchObject({ kind: "list", title: "Multiple occurrences found" });
    expect(
      popup()?.kind === "list" &&
        popup()!.kind === "list" &&
        (popup() as { items: { label: string }[] }).items.map((i) => i.label),
    ).toEqual(["Replace this occurrence only", "Replace all 2 occurrences"]);
    await pick("all");
    expect(v.state.doc.toString()).toBe(
      "function f(o) {\n  const user = o.getUser();\n  const a = user.name;\n  log(user);\n}\n",
    );
    expect(popup()).toMatchObject({ kind: "rename", initial: "user", suggestions: ["user", "value"] });
    // Escape keeps the default name.
    useLspPopup.setState({ popup: null });
    undo(v);
    expect(v.state.doc.toString()).toBe(tsSrc);
  });

  it("replaces only the selected occurrence on request", async () => {
    const v = editor(tsSrc, "typescript", "/p/a.ts", { anchor: tsSrc.indexOf("getUser") + 2 });
    tsTree();
    await introduceFallback(v, "variable", "notReady");
    await pick("0");
    await pick("one");
    expect(v.state.doc.toString()).toBe(
      "function f(o) {\n  const user = o.getUser();\n  const a = user.name;\n  log(o.getUser());\n}\n",
    );
  });

  it("respects an empty server answer unless the code there is broken", async () => {
    const at = tsSrc.indexOf("o.getUser()");
    const v = editor(tsSrc, "typescript", "/p/a.ts", { anchor: at, head: at + "o.getUser()".length });
    tsTree();
    const call = syn("call_expression", 0);
    expressionAt = () => ({
      expression: call,
      exact: true,
      candidates: [call],
      statement: syn("lexical_declaration"),
      block: syn("statement_block"),
      functionBoundary: null,
      hasError: false,
    });
    expect(await introduceFallback(v, "variable", "empty")).toBe(false);
    expect(v.state.doc.toString()).toBe(tsSrc);
    errors = [rangeOf(at + 5, at + 5)];
    expect(await introduceFallback(v, "variable", "empty")).toBe(true);
    await pick("one");
    expect(v.state.doc.toString()).toContain("const user = o.getUser();");
    expect(popup()).toMatchObject({ note: "Based on syntax (the code has errors)" });
  });

  it("refuses the right operand of a short-circuit operator", async () => {
    const src = "class A {\n  void f() {\n    sink(ready && check());\n  }\n}\n";
    const at = src.indexOf("check()");
    const v = editor(src, "java", "/p/A.java", { anchor: at, head: at + "check()".length });
    tree([
      ["program", src],
      ["block", src.slice(src.indexOf("{\n    sink"), src.indexOf("}\n}") + 1)],
      ["expression_statement", "sink(ready && check());"],
      ["method_invocation", "sink(ready && check())"],
      ["argument_list", "(ready && check())", 0, "arguments"],
      ["binary_expression", "ready && check()"],
      ["method_invocation", "check()", 0, "right"],
    ]);
    const call = syn("method_invocation", 1);
    expressionAt = () => ({
      expression: call,
      exact: true,
      candidates: [call],
      statement: syn("expression_statement"),
      block: syn("block"),
      functionBoundary: null,
      hasError: false,
    });
    await introduceFallback(v, "variable", "notReady");
    expect(showHint.mock.calls.at(-1)?.[1]).toMatch(/evaluated conditionally or repeatedly/);
    expect(v.state.doc.toString()).toBe(src);
  });

  it("tells postfix .var where a declaration before the statement would change evaluation", async () => {
    // `call` is `sink(<args>)` with `x.var` as its last argument; `right` marks it as the right operand.
    const refusal = async (args: string, right: boolean, statementKind = "expression_statement") => {
      const stmt = `sink(${args});`;
      const src = `class A {\n  void f() {\n    ${stmt}\n  }\n}\n`;
      const v = editor(src, "java", "/p/A.java", { anchor: 0 });
      const last = args.slice(args.lastIndexOf(" ") + 1);
      const name = last.slice(0, -4);
      const operand = args.includes("&&") ? args.slice(args.lastIndexOf("ready")) : null;
      tree([
        ["program", src],
        ["block", src.slice(src.indexOf("{\n    sink"), src.indexOf("}\n}") + 1)],
        [statementKind, stmt],
        ["method_invocation", stmt.slice(0, -1)],
        ["argument_list", `(${args})`, 0, "arguments"],
        ...(operand ? ([["binary_expression", operand]] as Array<[string, string]>) : []),
        ["field_access", last, 0, right ? "right" : undefined],
        ["identifier", name, src.slice(0, src.lastIndexOf(last)).split(name).length - 1, "object"],
      ]);
      const expr = syn("identifier");
      expressionAt = () => ({
        expression: expr,
        exact: true,
        candidates: [],
        statement: syn(statementKind),
        block: syn("block"),
        functionBoundary: null,
        hasError: false,
      });
      const from = src.lastIndexOf(last);
      return hoistRefusal(v, from, from + last.length - 4);
    };
    expect(await refusal("other.var", false)).toBeNull();
    expect(await refusal("ready && check.var", true)).toMatch(/evaluated conditionally/);
    expect(await refusal("ready && /* why */ check.var", true)).toMatch(/evaluated conditionally/);
    expect(await refusal("count++, count.var", false)).toMatch(/may run first/);
    expect(await refusal("next(), item.var", false)).toMatch(/may run first/);
    expect(await refusal("num = 1, num.var", false)).toMatch(/may run first/);
    expect(await refusal('"a)b", str.var', false)).toBeNull();
    expect(await refusal("counter, bump().var", false)).toMatch(/may run first/);
    expect(await refusal("counter, value.var", false)).toBeNull();
    expect(await refusal("check().var", false, "assert_statement")).toMatch(/evaluated conditionally/);
  });

  describe("names the statement declares or writes", () => {
    /** Runs Introduce Variable on the last `target` of `stmt`; the hint, or the new text of the statement. */
    const run = async (language: string, stmt: string, target: string, definition?: string) => {
      const src = `f {\n  ${stmt}\n}\n`;
      const from = src.lastIndexOf(target);
      const v = editor(src, language, "/p/src/A", { anchor: from, head: from + target.length });
      files["/p/pom.xml"] = "<properties><maven.compiler.release>17</maven.compiler.release></properties>";
      nodes = [];
      const add = (kind: string, at: number, to: number, parent: FakeNode | null) => {
        const node: FakeNode = { kind, from: at, to, field: null, parent };
        nodes.push(node);
        return node;
      };
      const block = add("block", 2, src.length - 1, add("program", 0, src.length, null));
      const statement = add("statement", 6, 6 + stmt.length, block);
      const expr = toSyntax(add("binary_expression", from, from + target.length, statement));
      expressionAt = () => ({
        expression: expr,
        exact: true,
        candidates: [expr],
        statement: toSyntax(statement),
        block: toSyntax(block),
        functionBoundary: null,
        hasError: false,
      });
      if (definition) {
        const at = src.indexOf(definition);
        structureMock.support.mockResolvedValue({ tree: true, locals: true });
        structureMock.locals.mockResolvedValue({
          status: "local",
          symbol: { definition: rangeOf(at, at + definition.length) },
        } as never);
      }
      try {
        await introduceFallback(v, "variable", "notReady");
      } finally {
        structureMock.support.mockResolvedValue({ tree: true, locals: false });
        structureMock.locals.mockResolvedValue({ status: "noIdentifier" });
      }
      const after = v.state.doc.toString();
      return after === src ? String(showHint.mock.calls.at(-1)?.[1]) : after;
    };

    it.each([
      ["java", "sink(i++, a[i]);", "a[i]"],
      ["java", "sink(--i, i * 2);", "i * 2"],
      ["java", "a[i++] = i * 2;", "i * 2"],
      ["java", "sink(i, i++);", "i++"],
      ["typescript", "log(`${s}`, n++, `twice = ${n * 2}`);", "n * 2"],
      ["java", "sink(p.n++, p.n * 2);", "p.n * 2"],
      ["cpp", "sink(p->n++, p->n * 2);", "p->n * 2"],
      ["cpp", "sink(a[0] += 1, a[0] * 2);", "a[0] * 2"],
      ["typescript", "sink((n = next()), n * 2);", "n * 2"],
      ["typescriptreact", "sink((n = next()), n * 2);", "n * 2"],
      ["php", "$x = ['a' => $i++, 'b' => $i * 2];", "$i * 2"],
      ["php", '$x = sink($s .= "a", $s * 2);', "$s * 2"],
      ["java", "sink(a[b[0]]++, a[1] * 2);", "a[1] * 2"],
      ["java", "int a = 1, b = a * 2;", "a * 2"],
      ["python", "sink(n := 10, n * 2)", "n * 2"],
    ])("refuses in %s: %s", async (language, stmt, target) => {
      expect(await run(language, stmt, target)).toMatch(/its statement changes a variable the expression uses/);
    });

    it.each([
      ["go", "if v, err := f(); v > 0 {}", "v > 0", "v"],
      ["typescript", "const a: number = 1, b = a * 2;", "a * 2", "a"],
    ])("refuses in %s an expression over a new name: %s", async (language, stmt, target, definition) => {
      expect(await run(language, stmt, target, definition)).toMatch(/uses a variable its own statement declares/);
    });

    it.each([
      ["java", "x = x * 2;", "x * 2"],
      ["java", "x = sink(1, x * 2);", "x * 2"],
      ["java", "m = new HashMap<K, V>(m.size() * 2);", "m.size() * 2"],
      ["java", "sink(j++, a[i]);", "a[i]"],
      ["java", 'sink("i++", a[i]);', "a[i]"],
      ["java", "sink(next(i), a[i]);", "a[i]"],
      ["java", "sink(i == 1, i * 2);", "i * 2"],
      ["java", "sink(() -> i++, i * 2);", "i * 2"],
      ["typescript", "on(i, () => { i++; });", "() => { i++; }"],
      ["csharp", "sink(new P { X = 1, Y = X * 2 });", "X * 2"],
      ["cpp", "sink((struct P){ .x = 1, .y = p.x * 2 });", "p.x * 2"],
      ["kotlin", "sink(n = 1, m = n * 2)", "n * 2"],
      ["python", "sink(n=1, m=n * 2)", "n * 2"],
      ["python", "sink(1 - --n, n * 2)", "n * 2"],
      ["javascript", "sink(<A n={1} />, n * 2);", "n * 2"],
      ["typescript", "sink(n, `?n = ${n}`, n * 2);", "n * 2"],
      ["typescript", "log(`n = ${n}, twice = ${n * 2}`);", "n * 2"],
      ["csharp", 'Log($"n={n}, twice={n * 2}");', "n * 2"],
      ["dart", "print('n = ${n}, twice = ${n * 2}');", "n * 2"],
      ["java", "sink(a.n++, b.n * 2);", "b.n * 2"],
      ["java", "sink(i++, p.i * 2);", "p.i * 2"],
      ["java", "sink(n, new R() { void run() { n++; } });", "new R() { void run() { n++; } }"],
      ["kotlin", "Counter(onClick = { n++ }, label = n * 2)", "n * 2"],
      ["dart", "Row(onTap: () { n++; }, label: n * 2);", "n * 2"],
      ["cpp", "std::thread t([&] { n++; }, n * 2);", "n * 2"],
      ["cpp", "m = std::map<std::string, int>(m.size() * 2);", "m.size() * 2"],
      ["typescript", "m = await get<Record<string, A | null>>(m.size * 2);", "m.size * 2"],
      ["ruby", "n = cut n, n * 2", "n * 2"],
    ])("still extracts in %s: %s", async (language, stmt, target) => {
      expect(await run(language, stmt, target)).toContain(` = ${target}`);
    });

    // The service answers with the new declaration for a name in its own initializer.
    it.each([
      ["python", "n = sink(1, n * 2)", "n * 2", "n"],
      ["go", "path, err := abs(clean(path))", "clean(path)", "path"],
      ["go", "a, b := trim(a), trim(b)", "trim(b)", "b"],
      ["go", "if v, ok := m[v.Key()]; ok {}", "v.Key()", "v"],
      ["rust", "if let Some(node) = node.next() {}", "node.next()", "node"],
      ["kotlin", "for ((k, v) in sink(v * 2)) {}", "v * 2", "v"],
      ["typescript", "const { data, refetch } = useQuery(() => refetch());", "() => refetch()", "refetch"],
    ])("still extracts in %s from the initializer of the same name: %s", async (language, stmt, target, definition) => {
      expect(await run(language, stmt, target, definition)).toContain(`= ${target}`);
    });
  });

  describe("Swift bodies that return their only expression", () => {
    /** Introduces `target` in `src`: `path` is the tree from the file down to the block, `stmt` its only statement. */
    async function swift(src: string, path: Array<[string, string]>, stmt: [string, string], target: string) {
      const at = src.indexOf(target, src.indexOf(stmt[1]));
      const v = editor(src, "swift", "/p/a.swift", { anchor: at, head: at + target.length });
      nodes = [];
      let from = 0;
      for (const [kind, needle] of [["source_file", src] as [string, string], ...path, stmt]) {
        from = src.indexOf(needle, from);
        nodes.push({ kind, from, to: from + needle.length, field: null, parent: nodes.at(-1) ?? null });
      }
      const [block, statement] = nodes.slice(-2) as [FakeNode, FakeNode];
      const e: FakeNode = { ...statement, kind: "additive_expression", from: at, to: at + target.length };
      for (const m of src.matchAll(/\{ x in return 1 \}|\breturn\b/g)) {
        const parent = nodes.findLast((n) => n.from <= m.index && n.to >= m.index + m[0].length)!;
        const kind = m[0] === "return" ? "control_transfer_statement" : "lambda_literal";
        nodes.push({ kind, from: m.index, to: m.index + m[0].length, field: null, parent });
        if (kind === "lambda_literal") {
          const at = m.index + m[0].indexOf("return");
          nodes.push({ kind: "control_transfer_statement", from: at, to: at + 6, field: null, parent: nodes.at(-1)! });
        }
      }
      if (target !== stmt[1]) nodes.push({ ...e, parent: statement });
      else statement.kind = e.kind;
      expressionAt = () => ({
        expression: toSyntax(e),
        exact: true,
        candidates: [toSyntax(e)],
        statement: toSyntax(statement),
        block: toSyntax(block),
        functionBoundary: null,
        hasError: false,
      });
      await introduceFallback(v, "variable", "notReady");
      return v.state.doc.toString();
    }

    const CALL: [string, string] = ["call_expression", "f(a + 1)"];
    const BODY: [string, string] = ["statements", "f(a + 1)"];
    const inBody = (head: string, owner: string, declaration: string) => {
      const src = `${head} { f(a + 1) }`;
      const last = src.slice(src.lastIndexOf("\n") + 1).trimStart();
      const path: Array<[string, string]> = [[declaration, last], [owner, "{ f(a + 1) }"], BODY];
      return swift(src, path, CALL, "a + 1");
    };

    it.each([
      ["func g() -> Int", "function_body", "function_declaration"],
      ["func g(_ h: () -> Void) async throws -> [Int]", "function_body", "function_declaration"],
      ["func g() -> Void?", "function_body", "function_declaration"],
      ["func g() -> () -> Int", "function_body", "function_declaration"],
      ["var g: Int", "computed_property", "property_declaration"],
      ["subscript(i: Int) -> Int", "computed_property", "subscript_declaration"],
      ["xs.map", "lambda_literal", "call_expression"],
      ["queue.sync", "lambda_literal", "call_expression"],
      ["xs.forEach(p)\n  xs.reduce(0)", "lambda_literal", "call_expression"],
      ["let g: () -> Int =", "lambda_literal", "property_declaration"],
      ["func g(@ViewBuilder h: () -> V) -> some View", "function_body", "function_declaration"],
    ])("adds return in %s", async (head, owner, declaration) => {
      expect(await inBody(head, owner, declaration)).toBe(`${head} { let value = a + 1; return f(value) }`);
    });

    it.each([
      ["func g()", "function_body", "function_declaration"],
      ["func g(_ h: () -> Int)", "function_body", "function_declaration"],
      ["func g() -> Void", "function_body", "function_declaration"],
      ["func g() -> ()", "function_body", "function_declaration"],
      ["init()", "function_body", "init_declaration"],
      ["var g = 1 { didSet", "didset_clause", "property_declaration"],
      ["@ViewBuilder var g: some View", "computed_property", "property_declaration"],
      ["var body: some View", "computed_property", "property_declaration"],
      ["xs.forEach", "lambda_literal", "call_expression"],
      ["queue.asyncAfter(deadline: t)", "lambda_literal", "call_expression"],
      ["view.onTapGesture", "lambda_literal", "call_expression"],
      ["load(completion:", "lambda_literal", "call_expression"],
      ["Timer.scheduledTimer(withTimeInterval: f(1), repeats: false)", "lambda_literal", "call_expression"],
      ["let g: (Int) -> Void =", "lambda_literal", "property_declaration"],
      ["@available(iOS, deprecated: 16) var g: (Int) -> Void =", "lambda_literal", "property_declaration"],
      ["queue.asyncAfter(deadline: t + ms(Int(d(1))))", "lambda_literal", "call_expression"],
      ["view.onReceive(xs.filter { $0.ok })", "lambda_literal", "call_expression"],
      ["defer", "lambda_literal", "call_expression"],
      ["static var g: [f]", "computed_property", "property_declaration"],
      ["var g: (() -> Void)? =", "lambda_literal", "property_declaration"],
      ["func body(content: Content) -> some View", "function_body", "function_declaration"],
      ["func makeBody(configuration: Configuration) -> some View", "function_body", "function_declaration"],
    ])("adds none in %s", async (head, owner, declaration) => {
      expect(await inBody(head, owner, declaration)).toBe(`${head} { let value = a + 1; f(value) }`);
    });

    it.each([
      ["{ x -> Int in f(a + 1) }", "xs.forEach", "return "],
      ["{ (x: Int) -> Void in f(a + 1) }", "xs.map", ""],
    ])("follows the result type of a closure: %s", async (lambda, call, returns) => {
      const src = `${call} ${lambda}`;
      const path: Array<[string, string]> = [["call_expression", src], ["lambda_literal", lambda], BODY];
      expect(await swift(src, path, CALL, "a + 1")).toBe(
        src.replace("f(a + 1)", `let value = a + 1; ${returns}f(value)`),
      );
    });

    it("tells a getter from a setter", async () => {
      const src = "var g: Int { get { f(a + 1) } }";
      const path = (kind: string): Array<[string, string]> => [
        ["property_declaration", src],
        ["computed_property", "{ get { f(a + 1) } }"],
        [kind, "get { f(a + 1) }"],
        BODY,
      ];
      expect(await swift(src, path("computed_getter"), CALL, "a + 1")).toContain("; return f(value)");
      expect(await swift(src, path("computed_setter"), CALL, "a + 1")).toContain("; f(value)");
    });

    it("returns the whole expression, on its own line and beside comments", async () => {
      const src = "xs.map { x in // c\n  x + 1 // d\n}";
      const path: Array<[string, string]> = [
        ["call_expression", src],
        ["lambda_literal", src.slice(7)],
        ["statements", "x + 1 // d\n"],
      ];
      expect(await swift(src, path, ["additive_expression", "x + 1"], "x + 1")).toBe(
        "xs.map { x in // c\n  let value = x + 1\n  return value // d\n}",
      );
    });

    it.each([
      ["assignment", "y = a + 1"],
      ["control_transfer_statement", "return a + 1"],
      ["control_transfer_statement", "throw E(a + 1)"],
    ])("leaves a statement as it is (%s: %s)", async (kind, stmt) => {
      const src = `func g() -> Int { ${stmt} }`;
      const path: Array<[string, string]> = [
        ["function_declaration", src],
        ["function_body", `{ ${stmt} }`],
        ["statements", stmt],
      ];
      expect(await swift(src, path, [kind, stmt], "a + 1")).toBe(
        `func g() -> Int { let value = a + 1; ${stmt.replace("a + 1", "value")} }`,
      );
    });

    it("leaves a body of several statements as it is", async () => {
      const src = "xs.map { p(1); f(a + 1) }";
      const path: Array<[string, string]> = [
        ["call_expression", src],
        ["lambda_literal", "{ p(1); f(a + 1) }"],
        ["statements", "p(1); f(a + 1)"],
      ];
      expect(await swift(src, path, CALL, "a + 1")).toBe("xs.map { p(1); let value = a + 1; f(value) }");
    });

    it.each([
      ["func g() -> Int", "switch a + 1 { case 1: 2; default: 3 }", "switch_statement", true],
      ["func g() -> Int", "if a + 1 { 1 } else { 2 }", "if_statement", true],
      ["func g() -> Int", "if a + 1 { return 1 } else { return 2 }", "if_statement", false],
      ["func g()", "if a + 1 { p(1) } else { p(2) }", "if_statement", false],
      ["func g() -> Int", "if a + 1 { throw E(1) } else { throw E(2) }", "if_statement", false],
      ["func g() -> Int", "if a + 1 { throw E(1) } else { 2 }", "if_statement", true],
      ["func g() -> Int", "if a + 1 { log(); throw E(1) } else { fatalError() }", "if_statement", false],
      ["func g() -> Int", "if h(a + 1, { b }) { throw E(1) } else { throw E(2) }", "if_statement", false],
      [
        "func g() -> Int",
        "switch a + 1 { case (x: 1, y: 2): throw E(1); default: throw E(2) }",
        "switch_statement",
        false,
      ],
      ["func g() -> Int", "fatalError(a + 1)", "call_expression", false],
      ["func g() -> Int", "switch a + 1 { case 1: throw E(1); default: throw E(2) }", "switch_statement", false],
      ["func g() -> Int", "a + 1 & mask", "bitwise_operation", true],
      ["func g() -> Int", "if a + 1 { h { x in return 1 } } else { 2 }", "if_statement", true],
    ])("returns a branching value only: %s { %s }", async (head, stmt, kind, returned) => {
      const src = `${head} { ${stmt} }`;
      const path: Array<[string, string]> = [
        ["function_declaration", src],
        ["function_body", `{ ${stmt} }`],
        ["statements", stmt],
      ];
      const after = stmt.replace("a + 1", "value");
      expect(await swift(src, path, [kind, stmt], "a + 1")).toBe(
        `${head} { let value = a + 1; ${returned ? "return " : ""}${after} }`,
      );
    });

    it.each([
      ["func g() -> Int { if b { f(a + 1) } else { 2 } }", true],
      ["func g() -> Int { if b { f(a + 1) } else { return 2 } }", false],
      ["func g() { if b { f(a + 1) } else { p(2) } }", false],
      ["var body: some View { if b { f(a + 1) } else { p(2) } }", false],
    ])("refuses in a branch of a value: %s", async (src, refused) => {
      const stmt = src.slice(src.indexOf("if b"), -2);
      const [declaration, owner] = src.startsWith("var")
        ? ["property_declaration", "computed_property"]
        : ["function_declaration", "function_body"];
      const path: Array<[string, string]> = [
        [declaration, src],
        [owner, `{ ${stmt} }`],
        ["statements", stmt],
        ["if_statement", stmt],
        BODY,
      ];
      expect(await swift(src, path, CALL, "a + 1")).toBe(
        refused ? src : src.replace("f(a + 1)", "let value = a + 1; f(value)"),
      );
      if (refused) expect(showHint.mock.calls.at(-1)?.[1]).toMatch(/a branch of an `if` or `switch` used as a value/);
    });

    it("refuses in a branch of an if after `=`, not of one in a script", async () => {
      const branch = "if b { f(a + 1) } else { 2 }";
      const path: Array<[string, string]> = [["if_statement", branch], BODY];
      const assigned = `let x = ${branch}`;
      expect(await swift(assigned, [["property_declaration", assigned], ...path], CALL, "a + 1")).toBe(assigned);
      expect(await swift(branch, path, CALL, "a + 1")).toContain("let value = a + 1; f(value)");
    });
  });

  it("tells postfix .var there is no statement in a field initializer", async () => {
    const src = "class A {\n  boolean x = ready && check();\n}\n";
    const v = editor(src, "java", "/p/A.java", { anchor: 0 });
    tree([
      ["program", src],
      ["class_body", src.slice(src.indexOf("{"))],
      ["method_invocation", "check()", 0, "right"],
    ]);
    const expr = syn("method_invocation");
    expressionAt = () => ({
      expression: expr,
      exact: true,
      candidates: [],
      statement: null,
      block: null,
      functionBoundary: null,
      hasError: false,
    });
    const from = src.indexOf("check()");
    expect(await hoistRefusal(v, from, from + "check()".length)).toMatch(/no statement/);
  });

  it("refuses selections that are not an expression, lambda bodies and loop conditions", async () => {
    const src = "function f(xs) {\n  const ys = xs.map((x) => x * 2);\n  while (next(xs)) {}\n}\n";
    const v = editor(src, "typescript", "/p/a.ts", { anchor: src.indexOf("x * 2"), head: src.indexOf("x * 2") + 3 });
    tree([
      ["program", src],
      ["statement_block", src.slice(src.indexOf("{"), src.lastIndexOf("}") + 1)],
      ["lexical_declaration", "const ys = xs.map((x) => x * 2);"],
      ["arrow_function", "(x) => x * 2"],
      ["binary_expression", "x * 2", 0, "body"],
      ["while_statement", "while (next(xs)) {}"],
      ["parenthesized_expression", "(next(xs))", 0, "condition"],
      ["call_expression", "next(xs)"],
    ]);
    expressionAt = () => ({
      expression: syn("binary_expression"),
      exact: false,
      candidates: [],
      statement: syn("lexical_declaration"),
      block: syn("statement_block"),
      functionBoundary: null,
      hasError: false,
    });
    await introduceFallback(v, "variable", "notReady");
    expect(showHint.mock.calls.at(-1)?.[1]).toBe(
      "Cannot perform refactoring: selected block should represent an expression",
    );

    const bin = syn("binary_expression");
    expressionAt = () => ({
      expression: bin,
      exact: true,
      candidates: [bin],
      statement: syn("lexical_declaration"),
      block: syn("statement_block"),
      functionBoundary: syn("arrow_function"),
      hasError: false,
    });
    await introduceFallback(v, "variable", "notReady");
    expect(showHint.mock.calls.at(-1)?.[1]).toMatch(/lambda with an expression body/);

    const call = syn("call_expression");
    expressionAt = () => ({
      expression: call,
      exact: true,
      candidates: [call],
      statement: syn("while_statement"),
      block: syn("statement_block"),
      functionBoundary: null,
      hasError: false,
    });
    await introduceFallback(v, "variable", "notReady");
    expect(showHint.mock.calls.at(-1)?.[1]).toMatch(/evaluated conditionally or repeatedly/);
    expect(v.state.doc.toString()).toBe(src);
  });

  it("matches occurrences through same-range wrappers and drops callee candidates (Kotlin)", async () => {
    const src = "fun f(o: O) {\n    val t = o.total() + 1\n    println(o.total())\n}\n";
    const v = editor(src, "kotlin", "/p/a.kt", { anchor: src.indexOf("total") + 1 });
    tree([
      ["source_file", src],
      ["block", src.slice(src.indexOf("{"), src.lastIndexOf("}") + 1)],
      ["property_declaration", "val t = o.total() + 1"],
      ["binary_expression", "o.total() + 1"],
      ["call_expression", "o.total()"],
      ["navigation_expression", "o.total"],
      ["call_expression", "println(o.total())"],
      ["value_arguments", "(o.total())"],
      ["value_argument", "o.total()", 1],
      ["call_expression", "o.total()", 1],
    ]);
    const nav = syn("navigation_expression");
    const call = syn("call_expression");
    expressionAt = () => ({
      expression: nav,
      exact: false,
      candidates: [nav, call, syn("binary_expression")],
      statement: syn("property_declaration"),
      block: syn("block"),
      functionBoundary: null,
      hasError: false,
    });
    await introduceFallback(v, "variable", "notReady");
    const chooser = popup();
    expect(chooser?.kind === "list" && chooser.items.map((i) => i.label)).toEqual(["o.total()", "o.total() + 1"]);
    await pick("0");
    await pick("all");
    expect(v.state.doc.toString()).toBe(
      "fun f(o: O) {\n    val total = o.total()\n    val t = total + 1\n    println(total)\n}\n",
    );
  });

  it("replaces a bare statement whose missing `;` let the parser swallow the next line", async () => {
    files["/p/pom.xml"] = "<properties><java.version>21</java.version></properties>";
    const src = 'class A {\n  void f() {\n    new String("1")\n    System.out.println();\n  }\n}\n';
    const at = src.indexOf("new String");
    const v = editor(src, "java", "/p/A.java", { anchor: at, head: at + 'new String("1")'.length });
    tree([
      ["program", src],
      ["block", src.slice(src.indexOf("{\n    new"), src.lastIndexOf("}\n}") + 1)],
      ["expression_statement", 'new String("1")\n    System'],
      ["object_creation_expression", 'new String("1")'],
    ]);
    const e = syn("object_creation_expression");
    const stmt = { ...syn("expression_statement"), hasError: true };
    expressionAt = () => ({
      expression: e,
      exact: true,
      candidates: [e],
      statement: stmt,
      block: syn("block"),
      functionBoundary: null,
      hasError: true,
    });
    await introduceFallback(v, "variable", "empty");
    expect(v.state.doc.toString()).toBe(
      'class A {\n  void f() {\n    var string = new String("1");\n    System.out.println();\n  }\n}\n',
    );
  });

  it("inserts before a statement that does not start its line", async () => {
    const src = "def f(c, x):\n    if c: g(x + 1)\n";
    const at = src.indexOf("x + 1");
    const v = editor(src, "python", "/p/a.py", { anchor: at, head: at + 5 });
    tree([
      ["module", src],
      ["if_statement", "if c: g(x + 1)"],
      ["block", "g(x + 1)", 0, "consequence"],
      ["expression_statement", "g(x + 1)"],
      ["call", "g(x + 1)"],
      ["binary_operator", "x + 1"],
    ]);
    const e = syn("binary_operator");
    expressionAt = () => ({
      expression: e,
      exact: true,
      candidates: [e],
      statement: syn("expression_statement"),
      block: syn("block"),
      functionBoundary: null,
      hasError: false,
    });
    await introduceFallback(v, "variable", "notReady");
    expect(v.state.doc.toString()).toBe("def f(c, x):\n    if c: value = x + 1; g(value)\n");
  });
});

describe("Introduce Constant fallback", () => {
  it("adds a typed Java constant before the member, after its comments", async () => {
    const src = "class A {\n  // doc\n  void f() { h(42); k(42); }\n}\n";
    const at = src.indexOf("42");
    const v = editor(src, "java", "/p/A.java", { anchor: at, head: at + 2 });
    tree([
      ["program", src],
      ["class_declaration", src.trimEnd()],
      ["class_body", src.slice(src.indexOf("{"), src.lastIndexOf("}") + 1), 0, "body"],
      ["method_declaration", "void f() { h(42); k(42); }"],
      ["block", "{ h(42); k(42); }", 0, "body"],
      ["expression_statement", "h(42);"],
      ["method_invocation", "h(42)"],
      ["decimal_integer_literal", "42"],
      ["expression_statement", "k(42);"],
      ["method_invocation", "k(42)"],
      ["decimal_integer_literal", "42", 1],
    ]);
    const lit = syn("decimal_integer_literal");
    expressionAt = () => ({
      expression: lit,
      exact: true,
      candidates: [lit],
      statement: syn("expression_statement"),
      block: syn("block"),
      functionBoundary: null,
      hasError: false,
    });
    structural = {
      selection: [],
      statement: null,
      prevStatement: null,
      nextStatement: null,
      block: null,
      declaration: syn("method_declaration"),
      prevDeclaration: null,
      nextDeclaration: null,
    };
    await introduceFallback(v, "constant", "error");
    await pick("all");
    expect(v.state.doc.toString()).toBe(
      "class A {\n  private static final int I = 42;\n\n  // doc\n  void f() { h(I); k(I); }\n}\n",
    );
    expect(popup()).toMatchObject({ kind: "rename", initial: "I", note: "Based on syntax (language server failed)" });
    submitName("ANSWER");
    expect(v.state.doc.toString()).toContain("private static final int ANSWER = 42;");
    expect(v.state.doc.toString()).toContain("h(ANSWER); k(ANSWER);");
  });

  it("adds a module-level Python constant and refuses non-literals", async () => {
    const src = 'import os\n\ndef f():\n    return g("max retries")\n';
    const at = src.indexOf('"max');
    const v = editor(src, "python", "/p/a.py", { anchor: at, head: at + '"max retries"'.length });
    tree([
      ["module", src],
      ["import_statement", "import os"],
      ["function_definition", src.slice(src.indexOf("def"))],
      ["block", 'return g("max retries")', 0, "body"],
      ["return_statement", 'return g("max retries")'],
      ["call", 'g("max retries")'],
      ["string", '"max retries"'],
    ]);
    const lit = syn("string");
    expressionAt = () => ({
      expression: lit,
      exact: true,
      candidates: [lit],
      statement: syn("return_statement"),
      block: syn("block"),
      functionBoundary: null,
      hasError: false,
    });
    await introduceFallback(v, "constant", "notReady");
    expect(v.state.doc.toString()).toBe(
      'import os\n\nMAX_RETRIES = "max retries"\n\ndef f():\n    return g(MAX_RETRIES)\n',
    );

    const call = syn("call");
    expressionAt = () => ({
      expression: call,
      exact: true,
      candidates: [call],
      statement: syn("return_statement"),
      block: syn("block"),
      functionBoundary: null,
      hasError: false,
    });
    view!.dispatch({
      changes: { from: 0, to: view!.state.doc.length, insert: src },
      selection: { anchor: src.indexOf("g("), head: src.indexOf("g(") + 'g("max retries")'.length },
    });
    await introduceFallback(view!, "constant", "notReady");
    expect(showHint.mock.calls.at(-1)?.[1]).toMatch(/only literal values/);
  });
});
