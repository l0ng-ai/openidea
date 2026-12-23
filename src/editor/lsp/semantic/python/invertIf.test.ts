import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { negatePythonCondition, pythonInvertIfIntentions } from "./invertIf";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `marked` with the caret at `|`. */
function mount(marked: string, context: EditorDocContext = ctx) {
  const anchor = marked.indexOf("|");
  const state = completedSyntaxState(
    EditorState.create({
      doc: marked.slice(0, anchor) + marked.slice(anchor + 1),
      selection: { anchor },
      extensions: [python, lspDoc.of(context)],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

function invert(marked: string): { id: string; label: string; text: string } {
  const view = mount(marked);
  const found = pythonInvertIfIntentions(view);
  expect(found).toHaveLength(1);
  found[0]!.run();
  return { id: found[0]!.id, label: found[0]!.label, text: view.state.doc.toString() };
}

const offered = (marked: string) => pythonInvertIfIntentions(mount(marked)).length > 0;

describe("negatePythonCondition", () => {
  it("negates plain conditions and removes a leading not", () => {
    expect(negatePythonCondition("x")).toBe("not x");
    expect(negatePythonCondition("not x")).toBe("x");
    expect(negatePythonCondition("not not x")).toBe("not x");
    expect(negatePythonCondition("not (a and b)")).toBe("a and b");
    expect(negatePythonCondition("(x)")).toBe("not x");
    expect(negatePythonCondition("not (a)")).toBe("a");
    expect(negatePythonCondition("not (a, b)")).toBe("(a, b)");
  });

  it("negates a conditional, a lambda and an unparenthesized := as a whole", () => {
    expect(negatePythonCondition("a or b if c else d")).toBe("not (a or b if c else d)");
    expect(negatePythonCondition("not a if c else d")).toBe("not (not a if c else d)");
    expect(negatePythonCondition("x := a or b")).toBe("not (x := a or b)");
    expect(negatePythonCondition("(x := a or b) and c")).toBe("not (x := a or b) or not c");
    expect(negatePythonCondition("lambda: a or b")).toBe("not (lambda: a or b)");
  });

  it("flips comparisons and membership tests", () => {
    expect(negatePythonCondition("a == b")).toBe("a != b");
    expect(negatePythonCondition("a != b")).toBe("a == b");
    expect(negatePythonCondition("a < b")).toBe("a >= b");
    expect(negatePythonCondition("a <= b")).toBe("a > b");
    expect(negatePythonCondition("a > b")).toBe("a <= b");
    expect(negatePythonCondition("a >= b")).toBe("a < b");
    expect(negatePythonCondition("a is b")).toBe("a is not b");
    expect(negatePythonCondition("a is not b")).toBe("a is b");
    expect(negatePythonCondition("a in b")).toBe("a not in b");
    expect(negatePythonCondition("a not in b")).toBe("a in b");
    expect(negatePythonCondition("a is not None")).toBe("a is None");
    expect(negatePythonCondition("a  ==  b")).toBe("a  !=  b");
  });

  it("applies De Morgan's laws with parentheses where precedence needs them", () => {
    expect(negatePythonCondition("a and b")).toBe("not a or not b");
    expect(negatePythonCondition("a or b")).toBe("not a and not b");
    expect(negatePythonCondition("a and b and c")).toBe("not a or not b or not c");
    expect(negatePythonCondition("a or b or c")).toBe("not a and not b and not c");
    expect(negatePythonCondition("a and b or c")).toBe("(not a or not b) and not c");
    expect(negatePythonCondition("a or b and c")).toBe("not a and (not b or not c)");
    expect(negatePythonCondition("(a or b) and c")).toBe("not a and not b or not c");
    expect(negatePythonCondition("not a and b")).toBe("a or not b");
    expect(negatePythonCondition("a == b and c in d")).toBe("a != b or c not in d");
  });

  it("does not split on operators inside strings or brackets and keeps unknown shapes parenthesised", () => {
    expect(negatePythonCondition('a != "b or c"')).toBe('a == "b or c"');
    expect(negatePythonCondition("f(a or b)")).toBe("not f(a or b)");
    expect(negatePythonCondition("a + b")).toBe("not (a + b)");
    expect(negatePythonCondition("a if b else c")).toBe("not (a if b else c)");
    expect(negatePythonCondition("a < b < c")).toBe("not (a < b < c)");
    expect(negatePythonCondition("not a == b")).toBe("a == b");
    expect(negatePythonCondition("not x in y")).toBe("x in y");
  });
});

describe("Python Invert if statement intention", () => {
  it("negates the condition and swaps the branches of an if/else", () => {
    expect(invert("|if a:\n    x = 1\nelse:\n    y = 2\n")).toEqual({
      id: "python.invertIf",
      label: "Invert if statement",
      text: "if not a:\n    y = 2\nelse:\n    x = 1\n",
    });
  });

  it("adds pass and an else branch when there is no else", () => {
    expect(invert("|if a:\n    x = 1\n").text).toBe("if not a:\n    pass\nelse:\n    x = 1\n");
    expect(invert("|if not x:\n    x = 1\n").text).toBe("if x:\n    pass\nelse:\n    x = 1\n");
    expect(invert("|if a < b:\n    x = 1\nelse:\n    y = 2\n").text).toBe("if a >= b:\n    y = 2\nelse:\n    x = 1\n");
  });

  it("keeps nested indentation and moves comments with their branch", () => {
    const nested = [
      "def f():",
      "    if a:",
      "        if |b:",
      "            # inner then",
      "            x()",
      "        else:",
      "            y()",
      "",
    ].join("\n");
    expect(invert(nested).text).toBe(
      [
        "def f():",
        "    if a:",
        "        if not b:",
        "            y()",
        "        else:",
        "            # inner then",
        "            x()",
        "",
      ].join("\n"),
    );
    expect(invert("|if a:\n    # then comment\n    x = 1\nelse:\n    # else comment\n    y = 2\n").text).toBe(
      "if not a:\n    # else comment\n    y = 2\nelse:\n    # then comment\n    x = 1\n",
    );
    expect(invert("|if a:\n    # note\n    x = 1\n").text).toBe("if not a:\n    pass\nelse:\n    # note\n    x = 1\n");
  });

  it("inverts compound, parenthesised and multi-line conditions", () => {
    expect(invert("|if (a and b):\n    x()\nelse:\n    y()\n").text).toBe(
      "if not a or not b:\n    y()\nelse:\n    x()\n",
    );
    expect(invert("|if (a and\n        b):\n    x()\nelse:\n    y()\n").text).toBe(
      "if not a or not b:\n    y()\nelse:\n    x()\n",
    );
    expect(invert("|if a:  # why\n    x()\nelse:\n    y()\n").text).toBe("if not a:  # why\n    y()\nelse:\n    x()\n");
  });

  it("is offered from inside the if branch but not on else or elif branches", () => {
    expect(invert("if a:\n    |x = 1\nelse:\n    y = 2\n").text).toBe("if not a:\n    y = 2\nelse:\n    x = 1\n");
    expect(offered("if a:\n    x = 1\n|else:\n    y = 2\n")).toBe(false);
    expect(offered("if a:\n    x = 1\nelse:\n    |y = 2\n")).toBe(false);
  });

  it.each([
    ["a comparison", "if (a\n        == b):", "if (a\n        != b):"],
    ["a comparison on its own lines", "if (\n    a\n    < b\n):", "if (\n    a\n    >= b\n):"],
    ["a negated group", "if not (\n    a\n    and b\n):", "if (\n    a\n    and b\n):"],
    ["a group after another operand", "if a and not (b\n        or c):", "if (not a or b\n        or c):"],
    ["a call chain", "if (a\n        .b()):", "if (not a\n        .b()):"],
    ["a break between strings", "if (a == 'x'\n        'y'):", "if (a != 'x'\n        'y'):"],
  ])("keeps the parentheses that %s over several lines needs", (_, before, after) => {
    expect(invert(`|${before}\n    x()\nelse:\n    y()\n`).text).toBe(`${after}\n    y()\nelse:\n    x()\n`);
  });

  it.each([
    ["a call's arguments", "if f(\n    a,\n):", "if not f(\n    a,\n):"],
    ["a wrapped call's arguments", "if (f(\n    a,\n)):", "if not f(\n    a,\n):"],
    ["a triple-quoted string", 'if (a == """\n"""):', 'if a != """\n""":'],
    ["a backslash in a comparison", "if a \\\n        == b:", "if a \\\n        != b:"],
  ])("adds no parentheses for a line break in %s", (_, before, after) => {
    expect(invert(`|${before}\n    x()\nelse:\n    y()\n`).text).toBe(`${after}\n    y()\nelse:\n    x()\n`);
  });

  it("joins operands split by a backslash before or after the operator", () => {
    for (const condition of ["a \\\n        and b == c", "a and \\\n        b == c"])
      expect(invert(`|if ${condition}:\n    x()\nelse:\n    y()\n`).text).toBe(
        "if not a or b != c:\n    y()\nelse:\n    x()\n",
      );
  });

  it.each([
    ["before a closing parenthesis", "(a == b \\\n)", "a != b"],
    ["before a group's closing parenthesis", "(a == b \\\n) and c", "a != b or not c"],
    ["after a negated group's name", "not (a \\\n)", "a"],
    ["inside is not", "a is \\\n    not b", "a is b"],
    ["inside not in", "a not \\\n    in b", "a in b"],
  ])("reads a backslash line break %s", (_, before, after) => {
    expect(invert(`|if ${before}:\n    x()\nelse:\n    y()\n`).text).toBe(`if ${after}:\n    y()\nelse:\n    x()\n`);
  });

  it("does not take the start of a non-ASCII name for not", () => {
    expect(negatePythonCondition("noté == b")).toBe("noté != b");
    expect(invert("|if (noté\n    == b):\n    x()\nelse:\n    y()\n").text).toBe(
      "if (noté\n    != b):\n    y()\nelse:\n    x()\n",
    );
  });

  it("separates the condition from an if written without a space", () => {
    expect(invert("|if(a == b):\n    x()\nelse:\n    y()\n").text).toBe("if a != b:\n    y()\nelse:\n    x()\n");
    expect(invert("|if(é == b):\n    x()\nelse:\n    y()\n").text).toBe("if é != b:\n    y()\nelse:\n    x()\n");
    expect(invert("|if(a\n   == b):\n    x()\nelse:\n    y()\n").text).toBe(
      "if(a\n   != b):\n    y()\nelse:\n    x()\n",
    );
  });

  it("is not offered for elif chains, outside if statements, or on inline bodies", () => {
    expect(offered("|if a:\n    x()\nelif b:\n    y()\nelse:\n    z()\n")).toBe(false);
    expect(offered("y = a |if b else c\n")).toBe(false);
    expect(offered("|if a: x()\n")).toBe(false);
    expect(offered("x = |1\n")).toBe(false);
  });

  it("is not offered with a selection, in read-only files or outside Python", () => {
    const selected = mount("|if a:\n    x = 1\n");
    selected.dispatch({ selection: { anchor: 0, head: 2 } });
    expect(pythonInvertIfIntentions(selected)).toEqual([]);
    expect(pythonInvertIfIntentions(mount("|if a:\n    x = 1\n", { ...ctx, readOnly: true }))).toEqual([]);
    expect(pythonInvertIfIntentions(mount("|if a:\n    x = 1\n", { ...ctx, uiMode: "Text" }))).toEqual([]);
  });

  it("does nothing when the caret moved off the if before the intention ran", () => {
    const view = mount("|if a:\n    x = 1\ny = 2\n");
    const [intention] = pythonInvertIfIntentions(view);
    view.dispatch({ selection: { anchor: view.state.doc.length - 1 } });
    intention!.run();
    expect(view.state.doc.toString()).toBe("if a:\n    x = 1\ny = 2\n");
  });

  it("is registered among Python semantic intentions", () => {
    const view = mount("|if a:\n    x = 1\n");
    expect(languageSemantics("python")!.intentions!(view).map((intention) => intention.id)).toContain(
      "python.invertIf",
    );
  });
});
