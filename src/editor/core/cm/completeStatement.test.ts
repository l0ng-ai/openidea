import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { indentUnit } from "@codemirror/language";
import { completeStatement } from "./editing";
import { findLanguageDescription, loadSupport } from "./languages";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const FILES: Record<string, [string, string]> = {
  typescript: ["TypeScript", "a.ts"],
  typescriptreact: ["TSX", "a.tsx"],
  python: ["Python", "a.py"],
  php: ["PHP", "a.php"],
};

/** Complete Current Statement at `|`; the blank line it adds is shown as `<new>`. */
async function complete(language: string, text: string): Promise<string> {
  const support = (await loadSupport(findLanguageDescription(...FILES[language]!)!))!;
  const at = text.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.slice(0, at) + text.slice(at + 1),
      selection: { anchor: at },
      extensions: [support, indentUnit.of("  ")],
    }),
  });
  views.push(view);
  expect(completeStatement(language)(view)).toBe(true);
  const { doc, selection } = view.state;
  const line = doc.lineAt(selection.main.head);
  if (line.text.trim()) return doc.toString();
  return `${doc.sliceString(0, line.from)}<new>${doc.sliceString(line.to)}`;
}

describe("a statement that goes on below the caret line", () => {
  it.each([
    ["a call", "typescript", "const same = isEqual(|\n  a,\n  b,\n);", "const same = isEqual(\n<new>\n  a,\n  b,\n);"],
    ["an argument line", "typescript", "foo(\n  a|\n);", "foo(\n  a\n<new>\n);"],
    ["a ternary", "typescript", "const x = ok|\n  ? 1\n  : 2;", "const x = ok\n<new>\n  ? 1\n  : 2;"],
    ["a method chain", "typescript", "const x = items|\n  .map(f);", "const x = items\n<new>\n  .map(f);"],
    ["a condition", "typescript", "if (a &&|\n  b) {\n  c();\n}", "if (a &&\n<new>\n  b) {\n  c();\n}"],
    ["a callback body", "typescript", "run(() => { a();|\n  b();\n});", "run(() => { a();\n<new>\n  b();\n});"],
    [
      "Python parameters",
      "python",
      "def f(self, a,|\n      b=1):\n  pass\n",
      "def f(self, a,\n<new>\n      b=1):\n  pass\n",
    ],
    ["a Python call", "python", "x = f(a|\n      , b)\n", "x = f(a\n<new>\n      , b)\n"],
    ["a PHP array", "php", "<?php\n$a = array(|\n  1,\n  2\n);", "<?php\n$a = array(\n<new>\n  1,\n  2\n);"],
    ["a condition before a parenthesis", "typescript", "x = a &&|\n  (b || c);", "x = a &&\n<new>\n  (b || c);"],
    ["a header above its brace", "php", "<?php\nclass A|\n{\n}", "<?php\nclass A\n<new>\n{\n}"],
    ["a PHP chain", "php", "<?php\n$a = $b|\n  ->c();", "<?php\n$a = $b\n<new>\n  ->c();"],
    [
      "a Python condition continued by a backslash",
      "python",
      "if a and \\|\n    b:\n  pass\n",
      "if a and \\\n<new>\n    b:\n  pass\n",
    ],
    ["a header that ends in a backslash", "python", "with a as b, \\|", "with a as b, \\\n<new>"],
    ["a call that ends in a backslash", "python", "x = f(a, \\|", "x = f(a, \\\n<new>"],
    ["a comprehension's for", "python", "x = [\n  a\n  for a in b|\n]\n", "x = [\n  a\n  for a in b\n<new>\n]\n"],
    [
      "a comprehension's if",
      "python",
      "x = {\n  a: 1\n  for a in b\n  if a|\n}\n",
      "x = {\n  a: 1\n  for a in b\n  if a\n<new>\n}\n",
    ],
    [
      "a conditional expression's if",
      "python",
      "x = (\n  a\n  if b|\n  else c\n)\n",
      "x = (\n  a\n  if b\n<new>\n  else c\n)\n",
    ],
    [
      "a comprehension's last line",
      "python",
      "x = [\n  a\n  for a in b]|\ny = 1\n",
      "x = [\n  a\n  for a in b]\n<new>\ny = 1\n",
    ],
    [
      "a generator's last line",
      "python",
      "x = sum(\n  a\n  for a in b\n  if f(a))|\n",
      "x = sum(\n  a\n  for a in b\n  if f(a))\n<new>\n",
    ],
    [
      "a conditional expression after a backslash",
      "python",
      "x = a \\\n  if b else c|\n",
      "x = a \\\n  if b else c\n<new>\n",
    ],
    [
      "an arrow function above its body",
      "typescript",
      "const f = (x) =>|\n  x + 1;",
      "const f = (x) =>\n<new>\n  x + 1;",
    ],
    [
      "an arrow function above its body and a blank line",
      "typescript",
      "const f = (x) =>|\n\n  x + 1;",
      "const f = (x) =>\n<new>\n\n  x + 1;",
    ],
    [
      "an arrow function with a comment above its body",
      "typescript",
      "const f = (x) => // next|\n  x + 1;",
      "const f = (x) => // next\n<new>\n  x + 1;",
    ],
    [
      "an arrow argument above its body",
      "typescript",
      "const y = items\n  .map((x) =>|\n    x.a)\n  .sort();",
      "const y = items\n  .map((x) =>\n<new>\n    x.a)\n  .sort();",
    ],
  ])("adds only a new line in %s", async (_, language, before, after) => {
    expect(await complete(language, before)).toBe(after);
  });

  it.each([
    [
      "after a child tag",
      "const a = (\n  <p>\n    <b>x</b>|\n  </p>\n);",
      "const a = (\n  <p>\n    <b>x</b>\n<new>\n  </p>\n);",
    ],
    ["after an attribute", '<p\n  id="a"|\n  title="b"\n/>;', '<p\n  id="a"\n<new>\n  title="b"\n/>;'],
    ["after the root tag", "const a = (\n  <b>x</b>|\n);", "const a = (\n  <b>x</b>\n<new>\n);"],
  ])("adds no semicolon %s in JSX", async (_, before, after) => {
    expect(await complete("typescriptreact", before)).toBe(after);
  });
});

describe("a statement that ends on the caret line", () => {
  it.each([
    ["closes a call", "typescript", "foo(a|\nbar();", "foo(a);\n<new>\nbar();"],
    [
      "closes a call inside a callback",
      "typescript",
      "run(() => {\n  foo(a|\n});",
      "run(() => {\n  foo(a);\n<new>\n});",
    ],
    ["ends a JSX statement", "typescriptreact", "const a = <b>x</b>|\nfoo();", "const a = <b>x</b>;\n<new>\nfoo();"],
    ["ends a statement in a block", "typescript", "{\n  foo()|\n  bar();\n}", "{\n  foo();\n<new>\n  bar();\n}"],
    ["ends a statement above a parenthesis", "typescript", "foo()|\n(a || b).c();", "foo();\n<new>\n(a || b).c();"],
    ["ends a class field", "typescript", "class A {\n  x = 1|\n  y = 2;\n}", "class A {\n  x = 1;\n<new>\n  y = 2;\n}"],
    [
      "ends an interface member",
      "typescript",
      "interface A {\n  x: 1|\n  y: 2;\n}",
      "interface A {\n  x: 1;\n<new>\n  y: 2;\n}",
    ],
    ["keeps the comma of an element", "typescript", "const a = [\n  1|\n];", "const a = [\n  1,\n<new>\n];"],
    [
      "ends the body above an else",
      "typescript",
      "if (a)\n  foo()|\nelse\n  bar();",
      "if (a)\n  foo();\n<new>\nelse\n  bar();",
    ],
    ["ends the body above a while", "typescript", "do\n  foo()|\nwhile (x);", "do\n  foo();\n<new>\nwhile (x);"],
    ["adds a comma above a string", "python", 'x = [\n  "a"|\n  "b",\n]', 'x = [\n  "a",\n<new>\n  "b",\n]'],
    ["adds a colon above another key", "python", 'd = {\n  "a"|\n  "b": 1,\n}', 'd = {\n  "a": \n  "b": 1,\n}'],
    ["adds a comma above an unpacking", "python", "x = [\n  a|\n  *rest,\n]", "x = [\n  a,\n<new>\n  *rest,\n]"],
    ["adds a body above another statement", "typescript", "if (a)|\nfoo();", "if (a) {\n<new>\n}\nfoo();"],
    [
      "adds an arrow body above another statement",
      "typescript",
      "const f = (x) =>|\nfoo();",
      "const f = (x) => {\n<new>\n};\nfoo();",
    ],
    [
      "adds an arrow body above a comment",
      "typescript",
      "const f = (x) =>|\n  // next\nfoo();",
      "const f = (x) => {\n<new>\n};\n  // next\nfoo();",
    ],
    [
      "adds an arrow body above a method chain",
      "typescript",
      "const y = items.map((x) =>|\n  .filter(b);",
      "const y = items.map((x) => {\n<new>\n});\n  .filter(b);",
    ],
    [
      "adds an arrow body above a break",
      "typescript",
      "switch (k) {\n  case 1: on((x) =>|\n    break;\n}",
      "switch (k) {\n  case 1: on((x) => {\n<new>\n  });\n    break;\n}",
    ],
    [
      "ends a PHP statement after a backslash",
      "php",
      "<?php\n$a = new \\|\n$b = 2;",
      "<?php\n$a = new \\;\n<new>\n$b = 2;",
    ],
    ["ends a Python if", "python", "if a|\n  pass\n", "if a:\n<new>\n  pass\n"],
    [
      "ends a Python for in a block",
      "python",
      "def f():\n  for a in b|\n  c()\n",
      "def f():\n  for a in b:\n<new>\n  c()\n",
    ],
    [
      "ends a Python if below a comment with a backslash",
      "python",
      "# C:\\\nif a[(0)]|\n  pass\n",
      "# C:\\\nif a[(0)]:\n<new>\n  pass\n",
    ],
    ["ends a Python match", "python", "match a|\n  case 1:\n    pass\n", "match a:\n<new>\n  case 1:\n    pass\n"],
    ["closes a Python header", "python", "def f(a|\n  pass\n", "def f(a):\n<new>\n  pass\n"],
    ["closes a PHP call", "php", "<?php\nfoo($a|\nbar();", "<?php\nfoo($a);\n<new>\nbar();"],
    [
      "ends a PHP field above a comment",
      "php",
      "<?php\nclass A {\n  private $a|\n\n  /** b */\n  private $b;\n}",
      "<?php\nclass A {\n  private $a;\n<new>\n\n  /** b */\n  private $b;\n}",
    ],
    [
      "ends a PHP declare",
      "php",
      "<?php\ndeclare(strict_types=1)|\n\nuse A\\B;",
      "<?php\ndeclare(strict_types=1);\n<new>\n\nuse A\\B;",
    ],
    ["ends a PHP statement", "php", "<?php\n$a = 1|\n$b = 2;", "<?php\n$a = 1;\n<new>\n$b = 2;"],
  ])("%s", async (_, language, before, after) => {
    expect(await complete(language, before)).toBe(after);
  });
});

describe("the caret below a Python line", () => {
  it.each([
    ["a comprehension's last line", "x = [\n  a\n  for a in b]|\ny = 1\n", 0],
    ["a conditional expression after a backslash", "x = a \\\n  if b else c|\ny = 1\n", 0],
    ["a header continued by a backslash", "def f():\n  if a and \\|\n      b:\n    pass\n", 4],
    ["a case with a sequence pattern", "match p:\n  case (0, y)|\n", 4],
    ["a block header", "if a|\n", 2],
    ["a finished block header", "if a:|\n", 2],
  ])("is indented for %s", async (_, before, column) => {
    const after = await complete("python", before);
    expect(after).toContain("<new>");
    const { state } = views[views.length - 1]!;
    const line = state.doc.lineAt(state.selection.main.head);
    expect(line.text).toBe(" ".repeat(column));
  });
});
