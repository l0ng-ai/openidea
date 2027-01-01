import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { planStatementMove } from "./editing";
import { findLanguageDescription, loadSupport } from "./languages";

const load = async (name: string, file: string) => (await loadSupport(findLanguageDescription(name, file)!))!;
const python = await load("Python", "a.py");
const php = await load("PHP", "a.php");
const typescript = await load("TypeScript", "a.ts");
const java = await load("Java", "A.java");
const go = await load("Go", "a.go");
const rust = await load("Rust", "a.rs");

/** `text` after Move Statement with the caret at `|`; `null` when nothing moves. */
function move(text: string, up: boolean, language: typeof python): string | null {
  const unparsed = EditorState.create({
    doc: text.replace("|", ""),
    selection: { anchor: text.indexOf("|") },
    extensions: [language, indentUnit.of("  ")],
  });
  ensureSyntaxTree(unparsed, unparsed.doc.length, 5000);
  // The parsed tree reaches `syntaxTree` with the next transaction.
  const { state } = unparsed.update({});
  const plan = planStatementMove(state, up);
  if (plan === "line") throw new Error("no statement at the caret");
  if (plan === "noop") return null;
  const after = state.update(plan.spec).state;
  const head = after.selection.main.head;
  return after.sliceDoc(0, head) + "|" + after.sliceDoc(head);
}
const up = (text: string, language: typeof python) => move(text, true, language);
const down = (text: string, language: typeof python) => move(text, false, language);

describe("Move Statement and multi-line strings", () => {
  it("passes a Python string with a blank line in it as a whole", () => {
    expect(down('|a = 1\nb = """x\n\ny"""\nc = 2', python)).toBe('b = """x\n\ny"""\n|a = 1\nc = 2');
    expect(up('b = """x\n\ny"""\n|a = 1', python)).toBe('|a = 1\nb = """x\n\ny"""');
  });

  it("does not move a statement up into the docstring above it", () => {
    expect(up('def f():\n  """Doc.\n\n  More.\n  """\n  |return 1', python)).toBe(
      'def f():\n  |return 1\n  """Doc.\n\n  More.\n  """',
    );
  });

  it("passes a template literal, a heredoc and a comment with a blank line in them", () => {
    expect(down("|a();\nconst b = `x\n\n${y}`;", typescript)).toBe("const b = `x\n\n${y}`;\n|a();");
    expect(down("<?php\n|a();\n$b = <<<T\nx\n\ny\nT;\nc();", php)).toBe("<?php\n$b = <<<T\nx\n\ny\nT;\n|a();\nc();");
    expect(down("|a();\n/* x\n\ny */\nb();", typescript)).toBe("/* x\n\ny */\n|a();\nb();");
  });

  it("passes a call with a blank line between its arguments", () => {
    expect(down("|a = 1\nb = f(\n  1,\n\n  2,\n)", python)).toBe("b = f(\n  1,\n\n  2,\n)\n|a = 1");
    expect(up("f(\n  1,\n\n  2,\n);\n|a();", typescript)).toBe("|a();\nf(\n  1,\n\n  2,\n);");
  });

  it("passes a long list with blank lines between its items without a rescan for each", () => {
    const list = `const b = [\n${"  1,\n\n".repeat(5000)}];`;
    const start = performance.now();
    expect(down(`|a();\n${list}`, typescript)).toBe(`${list}\n|a();`);
    expect(up(`${list}\n|a();`, typescript)).toBe(`|a();\n${list}`);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("still stops at a blank line between statements", () => {
    expect(down("|a = 1\n\nb = 2", python)).toBe("\n|a = 1\nb = 2");
    expect(down("if x:\n  |a()\n\n  b()", python)).toBe("if x:\n\n  |a()\n  b()");
  });

  it("keeps the text of a string when the statement gets another indentation", () => {
    expect(down('|a = """x\n  y\n\nz"""\nif b:\n  c()', python)).toBe('if b:\n  |a = """x\n  y\n\nz"""\n  c()');
    expect(up("if (b) {\n  c();\n}\n|f(`x\n  y`,\n  1);", typescript)).toBe(
      "if (b) {\n  c();\n  |f(`x\n  y`,\n    1);\n}",
    );
    expect(up("<?php\nif ($b) {\n  c();\n}\n|$a = 'x\ny';", php)).toBe("<?php\nif ($b) {\n  c();\n  |$a = 'x\ny';\n}");
  });
});

describe("Move Statement and blocks", () => {
  it("never carries a statement out of a function whose `{` is on its own line", () => {
    expect(up("<?php\nfunction f()\n{\n  |a();\n}", php)).toBeNull();
    expect(down("<?php\nfunction f()\n{\n  |a();\n}", php)).toBeNull();
    expect(up("<?php\nclass A\n{\n  |use T;\n}", php)).toBeNull();
    expect(up("class A\n{\n  void f()\n  {\n    |a();\n  }\n}", java)).toBeNull();
  });

  it("moves into and out of a block past a header whose `{` is on its own line", () => {
    const outside = "|a();\nif (x)\n{\n  b();\n}";
    const inside = "if (x)\n{\n  |a();\n  b();\n}";
    expect(down(outside, typescript)).toBe(inside);
    expect(up(inside, typescript)).toBe(outside);
  });

  it("moves the whole statement from the line of its `{`", () => {
    expect(down("if (x)\n|{\n  b();\n}\na();", typescript)).toBe("a();\nif (x)\n|{\n  b();\n}");
  });

  it("passes an object with methods, an anonymous class and a match as a whole", () => {
    const object = "const o = {\n  run() {\n    b();\n  },\n};";
    expect(down(`|a();\n${object}`, typescript)).toBe(`${object}\n|a();`);
    expect(up(`${object}\n|a();`, typescript)).toBe(`|a();\n${object}`);
    expect(up("class A {\n  void f() {\n    R r = new R() {\n      int x;\n    };\n    |a();\n  }\n}", java)).toBe(
      "class A {\n  void f() {\n    |a();\n    R r = new R() {\n      int x;\n    };\n  }\n}",
    );
    expect(up("<?php\n$y = match ($x) {\n  1 => 2,\n};\n|a();", php)).toBe(
      "<?php\n|a();\n$y = match ($x) {\n  1 => 2,\n};",
    );
  });

  it("keeps code inside an object's method, an anonymous class, an initializer and a match", () => {
    expect(down("const o = {\n  run() {\n    |b();\n  },\n};", typescript)).toBeNull();
    expect(down("class A {\n  R r = new R() {\n    |int x;\n  };\n}", java)).toBeNull();
    expect(down("class A {\n  {\n    |b();\n  }\n  int x;\n}", java)).toBeNull();
    expect(down("<?php\n$y = match ($x) {\n  |1 => 2,\n};", php)).toBeNull();
    expect(up("fn f() {\n  match x {\n    |1 => 2,\n  }\n}", rust)).toBeNull();
    expect(down("fn f() {\n  match x {\n    1 => {\n      |a();\n    }\n    _ => 2,\n  }\n}", rust)).toBeNull();
    expect(down("class A {\n  static {\n    |b();\n  }\n  c = 1;\n}", typescript)).toBeNull();
  });

  it("moves a statement up past a type, a match and an initializer and back", () => {
    const type = "type T struct {\n\ta int\n}";
    expect(up(`${type}\n|var x = 1`, go)).toBe(`|var x = 1\n${type}`);
    expect(down(`|var x = 1\n${type}`, go)).toBe(`${type}\n|var x = 1`);
    expect(up("fn f() {\n  match x {\n    1 => 2,\n  }\n  |b();\n}", rust)).toBe(
      "fn f() {\n  |b();\n  match x {\n    1 => 2,\n  }\n}",
    );
    expect(up("record R(int x) {\n  int y() { return x; }\n}\n|class B {}", java)).toBe(
      "|class B {}\nrecord R(int x) {\n  int y() { return x; }\n}",
    );
    expect(up("class A {\n  static {\n    b();\n  }\n  |int x;\n}", java)).toBe(
      "class A {\n  |int x;\n  static {\n    b();\n  }\n}",
    );
    expect(down("class A {\n  static {\n    |b();\n  }\n  int x;\n}", java)).toBeNull();
  });

  it("keeps the members of a record, an annotation type and a struct inside it", () => {
    expect(up("record R(int x) {\n  |int y() { return x; }\n}", java)).toBeNull();
    expect(down("@interface A {\n  |int x();\n}\nclass B {}", java)).toBeNull();
    expect(down("type T struct {\n\t|a int\n}\n\nvar x = 1", go)).toBeNull();
  });
});
