import { describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { findLanguageDescription, loadSupport } from "./languages";
import { literalsExtension } from "./literals";
import { documentLanguage } from "./renderedDocs";
import { setSyntaxHighlights } from "./syntaxHighlight";
import { unwrapOptions, type ChainNode } from "./unwrap";

/** A chain node spanning the `nth` occurrence of `snippet` in `src`. */
function node(src: string, kind: string, snippet: string, field: string | null = null, nth = 0): ChainNode {
  let from = -1;
  for (let i = 0; i <= nth; i++) from = src.indexOf(snippet, from + 1);
  if (from < 0) throw new Error(`no ${snippet}`);
  return { kind, from, to: from + snippet.length, field };
}

function apply(src: string, o: { from: number; to: number; insert: string }) {
  return src.slice(0, o.from) + o.insert + src.slice(o.to);
}

const support = async (mode: string) => (await loadSupport(findLanguageDescription(mode, "")!))!;

/** Unwraps the statement `stmt` of `src`, whose body is `body`. */
function unwrap(src: string, stmt: string, body: string, language: Extension = []) {
  const chain = [
    node(src, "expression_statement", body.replace(/^\{\s*/, "").slice(0, 1)),
    node(src, "block", body, "consequence"),
    node(src, "if_statement", stmt),
  ];
  const [o] = unwrapOptions(EditorState.create({ doc: src, extensions: language }), chain);
  return apply(src, o!);
}

describe("unwrapOptions (Unwrap/Remove)", () => {
  it("unwraps a braced if, re-indenting its body", () => {
    const src = "void f() {\n    if (a) {\n        foo();\n        bar();\n    }\n}\n";
    const ifStmt = "if (a) {\n        foo();\n        bar();\n    }";
    const chain = [
      node(src, "expression_statement", "foo();"),
      node(src, "block", "{\n        foo();\n        bar();\n    }", "consequence"),
      node(src, "if_statement", ifStmt),
      node(src, "block", src.slice(9, -1), "body"),
    ];
    const opts = unwrapOptions(EditorState.create({ doc: src }), chain);
    expect(opts.map((o) => o.label)).toEqual(["Unwrap 'if'"]);
    expect(apply(src, opts[0]!)).toBe("void f() {\n    foo();\n    bar();\n}\n");
    const retained = opts[0]!.retained!;
    expect(src.slice(retained.from, retained.to)).toBe("foo();\n        bar();");
  });

  it("keeps the else branch the caret is in", () => {
    const src = "if (a) {\n  x();\n} else {\n  y();\n}";
    const chain = [
      node(src, "expression_statement", "y();"),
      node(src, "block", "{\n  y();\n}", "alternative"),
      node(src, "if_statement", src),
    ];
    const [o] = unwrapOptions(EditorState.create({ doc: src }), chain);
    expect(o!.label).toBe("Unwrap 'else'");
    expect(apply(src, o!)).toBe("y();");
  });

  it("offers every enclosing statement, innermost first (Python)", () => {
    const src = "for x in xs:\n    try:\n        go(x)\n    except E:\n        pass\n";
    const tryStmt = "try:\n        go(x)\n    except E:\n        pass";
    const chain = [
      node(src, "expression_statement", "go(x)"),
      node(src, "block", "go(x)", "body"),
      node(src, "try_statement", tryStmt),
      node(src, "block", tryStmt, "body"),
      node(src, "for_statement", src.trimEnd()),
    ];
    const state = EditorState.create({ doc: src });
    const opts = unwrapOptions(state, chain);
    expect(opts.map((o) => o.label)).toEqual(["Unwrap 'try'", "Unwrap 'for'"]);
    expect(apply(src, opts[0]!)).toBe("for x in xs:\n    go(x)\n");
    expect(apply(src, opts[1]!)).toBe("try:\n    go(x)\nexcept E:\n    pass\n");
  });

  it("unwraps an elif clause into its body", () => {
    const src = "if a:\n    p()\nelif b:\n    q()\n";
    const chain = [
      node(src, "expression_statement", "q()"),
      node(src, "block", "q()", "consequence"),
      node(src, "elif_clause", "elif b:\n    q()", "alternative"),
      node(src, "if_statement", src.trimEnd()),
    ];
    const [o] = unwrapOptions(EditorState.create({ doc: src }), chain);
    expect(o!.label).toBe("Unwrap 'elif'");
    expect(apply(src, o!)).toBe("q()\n");
  });

  it("keeps braces for a mid-line else-if and ignores the condition", () => {
    const src = "if (a) {\n    p();\n} else if (b) {\n    q();\n}";
    const inner = "if (b) {\n    q();\n}";
    const chain = [
      node(src, "expression_statement", "q();"),
      node(src, "block", "{\n    q();\n}", "consequence"),
      node(src, "if_statement", inner, "alternative"),
      node(src, "if_statement", src),
    ];
    const opts = unwrapOptions(EditorState.create({ doc: src }), chain);
    expect(opts.map((o) => o.label)).toEqual(["Unwrap 'if'", "Unwrap 'else'"]);
    expect(apply(src, opts[0]!)).toBe("if (a) {\n    p();\n} else {\n    q();\n}");
    expect(apply(src, opts[1]!)).toBe("if (b) {\n    q();\n}");
    const retained = opts[0]!.retained!;
    expect(src.slice(retained.from, retained.to)).toBe("{\n    q();\n}");

    const cond = [
      node(src, "identifier", "b"),
      node(src, "parenthesized_expression", "(b)", "condition"),
      node(src, "if_statement", inner, "alternative"),
    ];
    expect(unwrapOptions(EditorState.create({ doc: src }), cond)).toEqual([]);
  });

  it.each([
    ["a comment", "{ // why", "// why"],
    ["a statement", "{ foo();", "foo();"],
  ])("does not take the indent of %s after the opening brace for the body's", (_, open, kept) => {
    const body = `${open}\n        a();\n          b();\n    }`;
    const src = `{\n    if (x) ${body}\n}`;
    expect(unwrap(src, `if (x) ${body}`, body)).toBe(`{\n    ${kept}\n    a();\n      b();\n}`);
  });

  it("unwraps a body that is only a comment after the opening brace", () => {
    const src = "    if (x) { // why\n    }";
    expect(unwrap(src, src.trimStart(), "{ // why\n    }")).toBe("    // why");
  });

  const multiLineStrings: Array<[string, string, string, string]> = [
    ["JavaScript template literal", "JavaScript", "const s = `", "`;"],
    ["Java text block", "Java", 'String s = """', '""";'],
    ["Kotlin raw string", "Kotlin", 'val s = """', '"""'],
  ];
  it.each(multiLineStrings)("keeps the lines of a %s", async (_, mode, open, close) => {
    const value = `\n        two  \n\n   \nzero\n        ${close}`;
    const body = `{\n        a();\n        ${open}${value}\n        b();  \n    }`;
    const src = `void f() {\n    if (x) ${body}\n}\n`;
    expect(unwrap(src, `if (x) ${body}`, body, await support(mode))).toBe(
      `void f() {\n    a();\n    ${open}${value}\n    b();\n}\n`,
    );
  });

  it("keeps the lines of a PHP heredoc, its closing one included", async () => {
    const value = "\n          two\n        EOT;";
    const body = `{\n        $s = <<<EOT${value}\n        b();\n    }`;
    const src = `<?php\n    if ($x) ${body}\n`;
    expect(unwrap(src, `if ($x) ${body}`, body, await support("PHP"))).toBe(
      `<?php\n    $s = <<<EOT${value}\n    b();\n`,
    );
  });

  it("keeps the lines of a Python triple-quoted string", async () => {
    const value = '\nzero\n        two  \n"""';
    const body = `s = """${value}\n    go(s)`;
    const src = `if x:\n    ${body}\n`;
    expect(unwrap(src, src.trimEnd(), body, await support("Python"))).toBe(`s = """${value}\ngo(s)\n`);
  });

  it.each([
    ["JavaScript", "", "s = `\n${y}\n  \\n${y}\n  end  \n${y}`;"],
    ["PHP", "<?php\n", '$s = "\n{$y}\n\\n  end  \n{$y}";'],
    ["Kotlin", "", 'val s = """\n${y}\n$y\n  end  \n${y}"""'],
  ])("keeps the lines of a %s string that start with an interpolation", async (mode, open, string) => {
    const body = `{\n    ${string}\n    b();\n  }`;
    const src = `${open}  if (x) ${body}\n`;
    expect(unwrap(src, `if (x) ${body}`, body, await support(mode))).toBe(`${open}  ${string}\n  b();\n`);
  });

  it("keeps the lines of a Python f-string that start with an interpolation or an escape", async () => {
    const string = 's = f"""\n{y}\n\\n  a\\\n  end  \n{y}"""';
    const body = `${string}\n    b()`;
    const src = `if x:\n    ${body}\n`;
    expect(unwrap(src, src.trimEnd(), body, await support("Python"))).toBe(`${string}\nb()\n`);
  });

  it.each([
    ["JavaScript", "`"],
    ["Kotlin", '"""'],
    ["C#", '"""'],
  ])("indents a comment after the brace when the %s condition ends in a multi-line string", async (mode, quote) => {
    const body = "{ // why\n        foo();\n    }";
    const stmt = `if (s == ${quote}\n  a${quote}) ${body}`;
    expect(unwrap(`    ${stmt}`, stmt, body, await support(mode))).toBe("    // why\n    foo();");
  });

  it("re-indents a statement inside the interpolation of a Kotlin raw string", async () => {
    const body = "{\n            a()\n            b()\n        }";
    const src = `val s = """\n    \${\n        if (x) ${body}\n    }\n"""\n`;
    expect(unwrap(src, `if (x) ${body}`, body, await support("Kotlin"))).toBe(
      'val s = """\n    ${\n        a()\n        b()\n    }\n"""\n',
    );
  });

  it("moves the lines of a Zig multi-line string, which carry their own prefix", () => {
    const string = "\\\\a\n            \\\\b";
    const body = `{\n        const s =\n            ${string}\n        ;\n    }`;
    const src = `    if (x) ${body}`;
    const from = src.indexOf(string);
    const state = EditorState.create({ doc: src, extensions: literalsExtension }).update({
      effects: setSyntaxHighlights.of({ kinds: ["string"], data: [from, from + string.length, 0] }),
    }).state;
    const chain = [node(src, "x", "const"), node(src, "block", body), node(src, "if_expression", src.trimStart())];
    expect(apply(src, unwrapOptions(state, chain)[0]!)).toBe("    const s =\n        \\\\a\n        \\\\b\n    ;");
  });

  it("re-indents the code interpolated in a template literal", async () => {
    const body = "{\n    s(`${\n      a\n    }\n  text`);\n}";
    const src = `if (x) ${body}`;
    expect(unwrap(src, src, body, await support("JavaScript"))).toBe("s(`${\n  a\n}\n  text`);");
  });

  /** Unwraps `stmt` with the body `body` whose only or first statement is `inner`, inside `parent`. */
  function unwrapIn(language: string, src: string, stmt: string, body: string, inner: string, parent: ChainNode) {
    const chain = [
      node(src, "call_expression", inner),
      node(src, "block", body),
      node(src, "if_expression", stmt),
      parent,
    ];
    const state = EditorState.create({ doc: src, extensions: documentLanguage.of(language) });
    const [o] = unwrapOptions(state, chain);
    return o ? apply(src, o) : null;
  }

  it.each([
    ["two statements", "{\n      a();\n      b();\n    }", "a();"],
    ["no statement", "{\n    }", "\n"],
    ["a branch that would take a later else", "{\n      if (r) a();\n    }", "if (r) a();"],
    ["a declaration", "{\n      int i = a();\n    }", "int i = a();"],
  ])("keeps the braces of %s under a loop without braces", (_, body, inner) => {
    const src = `  for (T x : xs)\n    if (x) ${body}\n  c();`;
    const kind = inner.startsWith("if") ? "if_statement" : inner.startsWith("int") ? "local_variable_declaration" : "x";
    const loop = src.slice(2, src.indexOf("\n  c();"));
    const chain = [
      ...(inner.trim() ? [node(src, kind, inner)] : []),
      node(src, "block", body, "consequence"),
      node(src, "if_statement", `if (x) ${body}`, "body"),
      node(src, "enhanced_for_statement", loop),
    ];
    expect(apply(src, unwrapOptions(EditorState.create({ doc: src }), chain)[0]!)).toBe(
      `  for (T x : xs)\n    ${body}\n  c();`,
    );
  });

  it("drops the braces of a single statement under a loop without braces", () => {
    const body = "{\n      a();\n    }";
    const src = `for (T x : xs)\n    if (x) ${body}\nc();`;
    const chain = [
      node(src, "expression_statement", "a();"),
      node(src, "block", body, "consequence"),
      node(src, "if_statement", `if (x) ${body}`, "body"),
      node(src, "enhanced_for_statement", src.slice(0, -5)),
    ];
    expect(apply(src, unwrapOptions(EditorState.create({ doc: src }), chain)[0]!)).toBe(
      "for (T x : xs)\n    a();\nc();",
    );
  });

  it("leaves no Kotlin lambda before a comment at the end of the line", () => {
    const body = "{\n        a()\n        b()\n    }";
    const src = `fun f() {\n    if (x) ${body} // why\n}`;
    const parent = node(src, "block", src.slice(8));
    expect(unwrapIn("kotlin", src, `if (x) ${body}`, body, "a()", parent)).toBe(
      "fun f() {\n    a()\n    b() // why\n}",
    );
    // Java has blocks.
    expect(unwrapIn("java", src, `if (x) ${body}`, body, "a()", parent)).toBe(`fun f() {\n    ${body} // why\n}`);
  });

  it("unwraps an if inside a one-line Kotlin lambda", () => {
    const src = "xs.forEach { x -> if (x) { a(); b() } }";
    const parent = node(src, "lambda_literal", src.slice(11));
    expect(unwrapIn("kotlin", src, "if (x) { a(); b() }", "{ a(); b() }", "a()", parent)).toBe(
      "xs.forEach { x -> a(); b() }",
    );
  });

  it("keeps what follows a Kotlin body out of its last comment", () => {
    const body = "{\n  a() // why\n}";
    const src = `run { if (x) ${body} }`;
    const parent = node(src, "lambda_literal", src.slice(4));
    expect(unwrapIn("kotlin", src, `if (x) ${body}`, body, "a()", parent)).toBe("run { a() // why\n }");
  });

  it.each([
    ["property_declaration", "val v = ", "a + b", "val v = a + b"],
    ["function_body", "fun f() = ", "a + b", "fun f() = a + b"],
    ["binary_expression", "2 * ", "a + b", "2 * (a + b)"],
    ["binary_expression", "2 * ", "a", "2 * a"],
  ])("replaces a Kotlin if in a %s by its value", (kind, before, value, expected) => {
    const stmt = `if (x) { ${value} } else { 0 }`;
    const src = before + stmt;
    expect(unwrapIn("kotlin", src, stmt, `{ ${value} }`, value, node(src, kind, src))).toBe(expected);
  });

  it("does not offer a Kotlin assignment for a value", () => {
    const src = "fun f() = if (x) { n += 1 } else { n -= 1 }";
    const chain = [
      node(src, "assignment", "n += 1"),
      node(src, "block", "{ n += 1 }"),
      node(src, "if_expression", src.slice(10)),
      node(src, "function_body", src.slice(8)),
    ];
    const state = EditorState.create({ doc: src, extensions: documentLanguage.of("kotlin") });
    expect(unwrapOptions(state, chain)).toEqual([]);
  });

  it("unwraps an annotated Kotlin if", () => {
    const src = '@Suppress("X")\nif (x) {\n  a()\n  b()\n}';
    const stmt = src.slice(src.indexOf("if"));
    const parent = node(src, "annotated_expression", src);
    expect(unwrapIn("kotlin", src, stmt, stmt.slice(7), "a()", parent)).toBe('@Suppress("X")\na()\nb()');
  });

  it("replaces a Kotlin value on the line below a loop header", () => {
    const src = "for (x in xs)\n  n += if (x > 0) { x } else { 0 }";
    const parent = node(src, "assignment", src.slice(16));
    const chain = [
      { ...node(src, "identifier", "x }"), to: src.indexOf("x }") + 1 },
      node(src, "block", "{ x }"),
      node(src, "if_expression", src.slice(21)),
      parent,
    ];
    const state = EditorState.create({ doc: src, extensions: documentLanguage.of("kotlin") });
    expect(apply(src, unwrapOptions(state, chain)[0]!)).toBe("for (x in xs)\n  n += x");
  });

  it("offers nothing after a Kotlin while line, which may end a do", () => {
    const body = "{\n  a()\n  b()\n}";
    const src = `{\ndo\n  s()\nwhile (more())\nif (x) ${body}\n}`;
    expect(unwrapIn("kotlin", src, `if (x) ${body}`, body, "a()", node(src, "block", src))).toBeNull();
  });

  it("does not offer a Kotlin body of several statements for a value", () => {
    const src = "val v = if (x) { a(); b } else { 0 }";
    const parent = node(src, "property_declaration", src);
    expect(unwrapIn("kotlin", src, src.slice(8), "{ a(); b }", "a()", parent)).toBeNull();
  });

  it("keeps the block of a Kotlin when branch and of a loop whose body is on the next line", () => {
    const branch = "1 -> if (x) { a(); b() }";
    expect(
      unwrapIn("kotlin", branch, "if (x) { a(); b() }", "{ a(); b() }", "a()", node(branch, "when_entry", branch)),
    ).toBe("1 -> { a(); b() }");
    const body = "{\n    a()\n    b()\n  }";
    // The grammar ends the loop after its header.
    const loop = `{\nfor (x in f(xs))\n  if (x) ${body}\n}`;
    expect(unwrapIn("kotlin", loop, `if (x) ${body}`, body, "a()", node(loop, "block", loop))).toBe(
      `{\nfor (x in f(xs))\n  ${body}\n}`,
    );
    const call = `{\nfor (x in xs) f(x)\n  if (x) ${body}\n}`;
    expect(unwrapIn("kotlin", call, `if (x) ${body}`, body, "a()", node(call, "block", call))).toBe(
      "{\nfor (x in xs) f(x)\n  a()\n  b()\n}",
    );
  });
});
