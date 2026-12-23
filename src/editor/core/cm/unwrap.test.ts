import { describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { findLanguageDescription, loadSupport } from "./languages";
import { literalsExtension } from "./literals";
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
});
