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

  /**
   * The Unwrap options of a Swift caret. `path` is its chain from the outermost node in: kind, text and field.
   * The grammar has a body as `statements` without its braces.
   */
  async function unwrapSwift(src: string, ...path: [kind: string, text: string, field?: string][]) {
    const chain = path.map(([kind, text, field]) => node(src, kind, text, field)).reverse();
    const extensions = [await support("swift"), documentLanguage.of("swift")];
    return unwrapOptions(EditorState.create({ doc: src, extensions }), chain).map((o) => [o.label, apply(src, o)]);
  }

  it("keeps the braces of a Swift else if branch", async () => {
    const inner = "if b {\n    y()\n} else {\n    z()\n}";
    const src = `if a {\n    x()\n} else ${inner}`;
    const outer: [string, string][] = [
      ["source_file", src],
      ["if_statement", src],
      ["if_statement", inner],
    ];
    expect(await unwrapSwift(src, ...outer, ["statements", "y()"])).toEqual([
      ["Unwrap 'if'", "if a {\n    x()\n} else {\n    y()\n}"],
      ["Unwrap 'else'", inner],
    ]);
    expect((await unwrapSwift(src, ...outer, ["statements", "z()"]))[0]).toEqual([
      "Unwrap 'else'",
      "if a {\n    x()\n} else {\n    z()\n}",
    ]);
  });

  it("keeps the braces of a Swift else if on its own line", async () => {
    const src = "if a { x() }\nelse\nif b { y() }";
    const [o] = await unwrapSwift(
      src,
      ["if_statement", src],
      ["if_statement", "if b { y() }"],
      ["statements", "y()"],
      ["call_expression", "y()"],
    );
    expect(o).toEqual(["Unwrap 'if'", "if a { x() }\nelse\n{ y() }"]);
  });

  it("keeps the comments at the ends of a Swift body", async () => {
    const src = "if a { // why {\n    /* } */\n    x();\n    // end }\n}";
    expect(await unwrapSwift(src, ["if_statement", src], ["statements", "x()"])).toEqual([
      ["Unwrap 'if'", "// why {\n/* } */\nx();\n// end }"],
    ]);
  });

  it("unwraps a Swift do and its catch blocks", async () => {
    const src = "do {\n    try x()\n} catch let e as E {\n    y(e)\n} catch {\n    z()\n}";
    const chain: [string, string] = ["do_statement", src];
    expect(await unwrapSwift(src, chain, ["statements", "try x()"])).toEqual([["Unwrap 'do'", "try x()"]]);
    expect(
      await unwrapSwift(src, chain, ["catch_block", "catch let e as E {\n    y(e)\n}"], ["statements", "y(e)"]),
    ).toEqual([["Unwrap 'catch'", "y(e)"]]);
    expect(await unwrapSwift(src, chain, ["catch_block", "catch {\n    z()\n}"], ["statements", "z()"])).toEqual([
      ["Unwrap 'catch'", "z()"],
    ]);
  });

  it("leaves no Swift closure before a comment, in a closure or after a label", async () => {
    const body = "{\n        x()\n        y()\n    }";
    const commented = `do {\n    if a ${body} // why\n}`;
    const list = commented.slice(9, -2);
    expect(
      await unwrapSwift(
        commented,
        ["statements", list],
        ["if_statement", `if a ${body}`],
        ["statements", body.slice(1, -1).trim()],
      ),
    ).toEqual([["Unwrap 'if'", "do {\n    x()\n    y() // why\n}"]]);
    const closure = "xs.forEach { if $0 { x(); y() } }";
    const inClosure = "if $0 { x(); y() }";
    expect(
      await unwrapSwift(closure, ["statements", inClosure], ["if_statement", inClosure], ["statements", "x(); y()"]),
    ).toEqual([["Unwrap 'if'", "xs.forEach { x(); y() }"]]);
    const labelled = "  outer: for x in xs { y(x) }";
    expect(
      await unwrapSwift(
        labelled,
        ["source_file", labelled],
        ["for_statement", labelled.slice(9)],
        ["statements", "y(x)"],
      ),
    ).toEqual([["Unwrap 'for'", "  y(x)"]]);
    const branch = "default: if a { x(); y() }";
    expect(
      await unwrapSwift(
        branch,
        ["statements", branch.slice(9)],
        ["if_statement", branch.slice(9)],
        ["statements", "x(); y()"],
      ),
    ).toEqual([["Unwrap 'if'", "default: x(); y()"]]);
  });

  it("replaces a Swift if by the value of a branch, and offers no branch without one", async () => {
    const src = "let v = if a { 1 } else { throw E() }";
    const outer: [string, string, string?][] = [
      ["property_declaration", src],
      ["if_statement", src.slice(8), "value"],
    ];
    expect(await unwrapSwift(src, ...outer, ["statements", "1"])).toEqual([["Unwrap 'if'", "let v = 1"]]);
    expect(await unwrapSwift(src, ...outer, ["statements", "throw E()"])).toEqual([]);
  });

  it("keeps a Swift label for the statement that can have it", async () => {
    const inner = "for y in ys { if y { continue outer } }";
    const src = `outer: for x in xs { ${inner} }`;
    const [, o] = await unwrapSwift(
      src,
      ["source_file", src],
      ["for_statement", src.slice(7)],
      ["statements", inner],
      ["for_statement", inner],
      ["statements", "if y { continue outer }"],
    );
    expect(o).toEqual(["Unwrap 'for'", `outer: ${inner}`]);
  });

  it("keeps the last line of a Swift case pattern", async () => {
    const src = "case one,\n     two: if a { y(x) }";
    const stmt = "if a { y(x) }";
    expect(await unwrapSwift(src, ["statements", stmt], ["if_statement", stmt], ["statements", "y(x)"])).toEqual([
      ["Unwrap 'if'", "case one,\n     two: y(x)"],
    ]);
  });

  it("replaces a Swift if by a value with comments or a nested if", async () => {
    const commented = "let v = if a {\n    // default\n    1 // one\n} else { 2 } // why";
    expect(
      await unwrapSwift(
        commented,
        ["property_declaration", commented.slice(0, -7)],
        ["if_statement", commented.slice(8, -7), "value"],
        ["statements", "1"],
        ["integer_literal", "1"],
      ),
    ).toEqual([["Unwrap 'if'", "let v = // default\n1 // one // why"]]);
    const inner = "if b { 1 } else { 2 }";
    const nested = `let v = if a { ${inner} } else { 3 }`;
    const options = await unwrapSwift(
      nested,
      ["property_declaration", nested],
      ["if_statement", nested.slice(8), "value"],
      ["statements", inner],
      ["if_statement", inner],
      ["statements", "1"],
    );
    expect(options[1]).toEqual(["Unwrap 'if'", `let v = ${inner}`]);
  });

  it("takes no Swift comment for a label", async () => {
    const stmt = "if b {\n    x()\n}";
    const src = `a()\n// note:\n${stmt} // why`;
    expect(await unwrapSwift(src, ["source_file", src], ["if_statement", stmt], ["statements", "x()"])).toEqual([
      ["Unwrap 'if'", "a()\n// note:\nx() // why"],
    ]);
  });

  it("starts no Swift line with the semicolon after the body", async () => {
    const stmt = "if b {\n    x() // c\n}";
    const src = `${stmt}; y()`;
    expect(await unwrapSwift(src, ["source_file", src], ["if_statement", stmt], ["statements", "x()"])).toEqual([
      ["Unwrap 'if'", "x() // c\ny()"],
    ]);
  });

  /** Unwraps with the innermost first `chain` of `[kind, text, field]`, in the language `id` with the mode `mode`. */
  async function unwrapKeywords(id: string, mode: string, src: string, chain: Array<[string, string, string?]>) {
    const extensions = [await support(mode), documentLanguage.of(id)];
    const nodes = chain.map(([kind, text, field]) => node(src, kind, text, field ?? null));
    return unwrapOptions(EditorState.create({ doc: src, extensions }), nodes).map((o) => [o.label, apply(src, o)]);
  }

  it("keeps the comments of a Python branch before its first statement", async () => {
    const src = "if a:  # why\n    # first\n    foo()\n    # last\nelse:\n    # other\n    bar()\n";
    const branch = "foo()\n    # last";
    expect(
      await unwrapKeywords("python", "Python", src, [
        ["expression_statement", "foo()"],
        ["block", branch, "consequence"],
        ["if_statement", src.trimEnd()],
      ]),
    ).toEqual([["Unwrap 'if'", "# why\n# first\nfoo()\n# last\n"]]);
    expect(
      await unwrapKeywords("python", "Python", src, [
        ["expression_statement", "bar()"],
        ["block", "bar()", "body"],
        ["else_clause", "else:\n    # other\n    bar()", "alternative"],
        ["if_statement", src.trimEnd()],
      ]),
    ).toEqual([["Unwrap 'else'", "# other\nbar()\n"]]);
  });

  it.each([
    ["comment", "foo()\n# low\n    if b:\n        bar()", "foo()\n# low\nif b:\n    bar()\n"],
    ["continuation line", "foo(1,\n  2)\n    bar()", "foo(1,\n2)\nbar()\n"],
  ])("takes the indent of a Python body from its statements, not from a %s", async (_, body, expected) => {
    const src = `while a:\n    ${body}\n`;
    expect(
      await unwrapKeywords("python", "Python", src, [
        ["expression_statement", "foo("],
        ["block", body, "body"],
        ["while_statement", src.trimEnd()],
      ]),
    ).toEqual([["Unwrap 'while'", expected]]);
  });

  it("does not offer a Python elif as an else with its header", async () => {
    const src = "if a:\n    p()\nelif b:\n    q()\n";
    expect(
      await unwrapKeywords("python", "Python", src, [
        ["expression_statement", "q()"],
        ["block", "q()", "consequence"],
        ["elif_clause", "elif b:\n    q()", "alternative"],
        ["if_statement", src.trimEnd()],
      ]),
    ).toEqual([["Unwrap 'elif'", "q()\n"]]);
  });

  it("drops the do and done of a shell loop, but not in a longer command", async () => {
    const loop = "while b; do\n    one\n    two\n  done";
    const chain = (parent: [string, string]): Array<[string, string, string?]> => [
      ["command", "one"],
      ["do_group", loop.slice(9), "body"],
      ["while_statement", loop],
      parent,
    ];
    const src = `f() {\n  ${loop}\n}\n`;
    expect(await unwrapKeywords("shellscript", "Shell", src, chain(["compound_statement", src.slice(4, -1)]))).toEqual([
      ["Unwrap 'while'", "f() {\n  one\n  two\n}\n"],
    ]);
    const redirected = `  ${loop} < file\n`;
    expect(
      await unwrapKeywords("shellscript", "Shell", redirected, chain(["redirected_statement", redirected.trim()])),
    ).toEqual([]);
    const piped = `cat file |\n  ${loop}\n`;
    expect(await unwrapKeywords("shellscript", "Shell", piped, chain(["pipeline", piped.trimEnd()]))).toEqual([]);
  });

  it.each([
    ["shellscript", "if a; then\n  one\n  for x in 1; do\n    two\n  done\n  three\nfi\n", "do\n    two\n  done"],
    ["fish", "if a\n  one\n  for x in 1\n    two\n  end\n  three\nend\n", null],
  ])("does not take a loop in a %s branch for the whole branch", async (id, src, body) => {
    const loop = src.slice(src.indexOf("for"), src.indexOf("\n  three"));
    const options = await unwrapKeywords(id, "Shell", src, [
      ["command", "two"],
      ...(body ? [["do_group", body, "body"] as [string, string, string]] : []),
      ["for_statement", loop],
      ["if_statement", src.trimEnd()],
    ]);
    expect(options).toEqual(body ? [["Unwrap 'for'", "if a; then\n  one\n  two\n  three\nfi\n"]] : []);
  });

  it("unwraps the branches of a Lua if with their comments", async () => {
    const src = "if a then\n  -- first\n  one()\n  -- last\nelseif b then\n  two()\nelse\n  three()\nend\n";
    const whole: [string, string] = ["if_statement", src.trimEnd()];
    const branch = (call: string, ...clause: Array<[string, string, string]>) =>
      unwrapKeywords("lua", "Lua", src, [["function_call", call], ["block", call, "body"], ...clause, whole]);
    expect(await branch("one()")).toEqual([["Unwrap 'if'", "-- first\none()\n-- last\n"]]);
    expect(await branch("two()", ["elseif_statement", "elseif b then\n  two()", "alternative"])).toEqual([
      ["Unwrap 'elseif'", "two()\n"],
    ]);
    expect(await branch("three()", ["else_statement", "else\n  three()", "alternative"])).toEqual([
      ["Unwrap 'else'", "three()\n"],
    ]);
  });

  it.each([
    [
      "statements",
      "<?php\nif ($a):\n    foo();\n    bar();\nelse:\n    z();\nendif; // c\n",
      ":\n    foo();\n    bar();",
      "<?php\nfoo();\nbar(); // c\n",
    ],
    [
      "markup",
      "<ul>\n  <?php if ($a): ?>\n    <li><?= foo(); ?></li>\n  <?php else: ?>\n    -\n  <?php endif; ?>\n</ul>\n",
      ": ?>\n    <li><?= foo();",
      "<ul>\n  <?php ?>\n    <li><?= foo(); ?></li>\n  <?php ?>\n</ul>\n",
    ],
    [
      "a statement and a comment",
      "<?php\nif ($a):\n    foo(); // why\n    // last\nendif;\n",
      ":\n    foo();",
      "<?php\nfoo(); // why\n// last\n",
    ],
    [
      "markup split by a comment",
      "<?php if ($a): ?>\n  <?= foo(); ?>\n  <?php // footer ?>\n  <p>text</p>\n<?php endif; ?>\n",
      ": ?>\n  <?= foo();",
      "<?php ?>\n  <?= foo(); ?>\n  <?php // footer ?>\n  <p>text</p>\n<?php ?>\n",
    ],
  ])("unwraps a PHP if with a colon around %s", async (_, src, body, expected) => {
    const stmt = src.slice(src.indexOf("if ("), src.indexOf("endif;") + 6);
    const options = await unwrapKeywords("php", "PHP", src, [
      ["expression_statement", "foo()"],
      ["colon_block", body, "body"],
      ["if_statement", stmt],
      ["program", src],
    ]);
    expect(options).toEqual([["Unwrap 'if'", expected]]);
  });

  it("does not leave several statements of a PHP colon loop under an if without braces", async () => {
    const src = "<?php\nif ($a)\n    foreach ($x as $y):\n        foo();\n        bar();\n    endforeach;\n";
    const options = await unwrapKeywords("php", "PHP", src, [
      ["expression_statement", "foo();"],
      ["colon_block", ":\n        foo();\n        bar();", "body"],
      ["foreach_statement", src.slice(src.indexOf("foreach"), -1), "body"],
      ["if_statement", src.slice(src.indexOf("if"), -1)],
    ]);
    expect(options.map(([label]) => label)).toEqual(["Unwrap 'if'"]);
  });
});
