import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonSplitIfIntentions } from "./splitIf";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];
const SPLIT = "Split into 2 'if' statements";
const JOIN = "Join two 'if' statements";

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

const labels = (marked: string, context = ctx) =>
  pythonSplitIfIntentions(mount(marked, context)).map((intention) => intention.label);

function apply(label: string, marked: string): string {
  const view = mount(marked);
  const found = pythonSplitIfIntentions(view).find((intention) => intention.label === label);
  expect(found, `${label} is offered`).toBeDefined();
  found!.run();
  return view.state.doc.toString();
}

const split = (marked: string) => apply(SPLIT, marked);
const join = (marked: string) => apply(JOIN, marked);

describe("Split into 2 'if' statements", () => {
  it("nests the right operand of an and", () => {
    expect(split("if a an|d b:\n    x()\n    y()\nz()\n")).toBe("if a:\n    if b:\n        x()\n        y()\nz()\n");
  });

  it("turns the right operand of an or into an elif with the same body", () => {
    expect(split("if a |or b:\n    x()\nz()\n")).toBe("if a:\n    x()\nelif b:\n    x()\nz()\n");
    expect(split("if a or| b:\n    x()\nelif c:\n    y()\nelse:\n    z()\n")).toBe(
      "if a:\n    x()\nelif b:\n    x()\nelif c:\n    y()\nelse:\n    z()\n",
    );
  });

  it("splits a chain at the caret", () => {
    expect(split("if a and b |and c:\n    x()\n")).toBe("if a and b:\n    if c:\n        x()\n");
    expect(split("if a |and b and c:\n    x()\n")).toBe("if a:\n    if b and c:\n        x()\n");
    expect(split("if a and b |or c and d:\n    x()\n")).toBe("if a and b:\n    x()\nelif c and d:\n    x()\n");
  });

  it("reads not and await by Python's precedence", () => {
    expect(split("if not a |and b:\n    x()\n")).toBe("if not a:\n    if b:\n        x()\n");
    expect(split("if a |and not b and c:\n    x()\n")).toBe("if a:\n    if not b and c:\n        x()\n");
    expect(split("async def f():\n    if await a() |and b:\n        x()\n")).toBe(
      "async def f():\n    if await a():\n        if b:\n            x()\n",
    );
    expect(labels("if not a |and b or c:\n    x()\n")).toEqual([]);
  });

  it("splits an elif", () => {
    expect(split("if a:\n    x()\nelif b |and c:\n    y()\n")).toBe(
      "if a:\n    x()\nelif b:\n    if c:\n        y()\n",
    );
    expect(split("if a:\n    x()\nelif b |or c:\n    y()\nelse:\n    z()\n")).toBe(
      "if a:\n    x()\nelif b:\n    y()\nelif c:\n    y()\nelse:\n    z()\n",
    );
  });

  it("drops the parentheses around the whole condition and keeps those a line break needs", () => {
    expect(split("if (a and\n        b):\n    x()\n".replace("and", "a|nd"))).toBe("if a:\n    if b:\n        x()\n");
    expect(split("if(a |and b):\n    x()\n")).toBe("if a:\n    if b:\n        x()\n");
    expect(split("if (a\n        == 1 |and f(\n            b)):\n    x()\n")).toBe(
      "if (a\n        == 1):\n    if f(\n            b):\n        x()\n",
    );
    expect(split("if a == \\\n        1 |and b:\n    x()\n")).toBe("if a == \\\n        1:\n    if b:\n        x()\n");
  });

  it("leaves the lines of a multi-line string alone", () => {
    expect(split("if a |and b:\n    x = \"\"\"\n    one\n\"\"\"\n    y(f'''\n  {x}\n''')\n")).toBe(
      "if a:\n    if b:\n        x = \"\"\"\n    one\n\"\"\"\n        y(f'''\n  {x}\n''')\n",
    );
  });

  it("keeps comments and blank lines with the body", () => {
    expect(split("if a |and b:  # why\n    # first\n    x()  # note\n\n    # last\n# next\nz()\n")).toBe(
      "if a:\n    if b:  # why\n        # first\n        x()  # note\n\n        # last\n# next\nz()\n",
    );
    expect(split("if a |or b:  # why\n    x()  # note\n    # last\n# next\nz()\n")).toBe(
      "if a:  # why\n    x()  # note\n    # last\nelif b:  # why\n    x()  # note\n    # last\n# next\nz()\n",
    );
  });

  it("handles an inline body, tabs and a file without a final line break", () => {
    expect(split("if a |and b: x()")).toBe("if a:\n  if b: x()");
    expect(split("if a |or b: x()")).toBe("if a: x()\nelif b: x()");
    expect(split("def f():\n\tif a |and b:\n\t\tx()")).toBe("def f():\n\tif a:\n\t\tif b:\n\t\t\tx()");
  });

  it("isn't offered where splitting would change what runs", () => {
    expect(labels("if a |and b:\n    x()\nelse:\n    y()\n")).toEqual([]);
    expect(labels("if a |and b:\n    x()\nelif c:\n    y()\n")).toEqual([]);
    expect(labels("if a |and b or c:\n    x()\n")).toEqual([]);
    expect(labels("if a |or b if c else d:\n    x()\n")).toEqual([]);
    expect(labels("if x := a |or b:\n    x()\n")).toEqual([]);
    expect(labels("if not (a |and b):\n    x()\n")).toEqual([]);
    expect(labels("if f(a |and b):\n    x()\n")).toEqual([]);
  });

  it("isn't offered at an or whose body declares a global or nonlocal name", () => {
    const body = "        global x\n        x = 1\n";
    expect(labels(`def f():\n    if a |or b:\n${body}`)).toEqual([]);
    expect(labels(`def f():\n    if a |or b:\n${body.replace("global", "nonlocal")}`)).toEqual([]);
    expect(labels(`def f():\n    if a |and b:\n${body}`)).toEqual([SPLIT]);
    expect(labels(`if a |or b:\n    def f():\n${body}`)).toEqual([SPLIT]);
  });

  it("isn't offered when a backslash hides the indentation of the body", () => {
    expect(labels("if a |and b: \\\nx()\n")).toEqual([]);
  });

  it("isn't offered away from the operator, outside an if or over a comment", () => {
    expect(labels("if |a and b:\n    x()\n")).toEqual([]);
    expect(labels("while a |and b:\n    x()\n")).toEqual([]);
    expect(labels("if a:\n    x = a |and b\n")).toEqual([]);
    expect(labels("if (a  # one\n        |and b):\n    x()\n")).toEqual([]);
  });
});

describe("Join two 'if' statements", () => {
  it("joins from either if line", () => {
    const joined = "if a and b:\n    x()\n    y()\nz()\n";
    expect(join("|if a:\n    if b:\n        x()\n        y()\nz()\n")).toBe(joined);
    expect(join("if a:\n    if b|:\n        x()\n        y()\nz()\n")).toBe(joined);
    expect(join("if a:|\n    if b:\n        x()\n        y()\nz()\n")).toBe(joined);
    expect(join("if a:\n    if b:|\n        x()\n        y()\nz()\n")).toBe(joined);
    expect(join("if a:\n    if b:  # w|hy\n        x()\n")).toBe("if a and b:  # why\n    x()\n");
    expect(labels("if a:\n    if b:\n        |x()\n")).toEqual([]);
    expect(labels("if a:\n    if b: x|()\n")).toEqual([]);
  });

  it("adds the parentheses that and needs", () => {
    expect(join("|if a or b:\n    if c or d:\n        x()\n")).toBe("if (a or b) and (c or d):\n    x()\n");
    expect(join("|if a and b:\n    if not c:\n        x()\n")).toBe("if a and b and not c:\n    x()\n");
    expect(join("|if x := a:\n    if b if c else d:\n        x()\n")).toBe(
      "if (x := a) and (b if c else d):\n    x()\n",
    );
    expect(join("|if (a or b):\n    if(c):\n        x()\n")).toBe("if (a or b) and (c):\n    x()\n");
  });

  it("joins the innermost pair at the caret", () => {
    expect(join("if a:\n    |if b:\n        if c:\n            x()\n")).toBe("if a:\n    if b and c:\n        x()\n");
  });

  it("joins under an elif", () => {
    expect(join("if a:\n    x()\n|elif b:\n    if c:\n        y()\n")).toBe("if a:\n    x()\nelif b and c:\n    y()\n");
  });

  it("keeps strings, comments and inline bodies", () => {
    expect(join('|if a:\n\n    if b:  # why\n        x = """\n        one\n"""\n        # last\n# next\n')).toBe(
      'if a and b:  # why\n    x = """\n        one\n"""\n    # last\n# next\n',
    );
    expect(join("|if a:\n    if b: x()\n")).toBe("if a and b: x()\n");
  });

  it("isn't offered when an if does more or has another branch", () => {
    expect(labels("|if a:\n    if b:\n        x()\n    y()\n")).toEqual([]);
    expect(labels("|if a:\n    y()\n    if b:\n        x()\n")).toEqual([]);
    expect(labels("|if a:\n    if b:\n        x()\n    else:\n        y()\n")).toEqual([]);
    expect(labels("|if a:\n    if b:\n        x()\nelse:\n    y()\n")).toEqual([]);
    expect(labels("|if a:\n    if b:\n        x()\nelif c:\n    y()\n")).toEqual([]);
    expect(labels("|if a:\n    while b:\n        x()\n")).toEqual([]);
  });

  it("isn't offered when a comment between the ifs would be lost", () => {
    expect(labels("|if a:  # why\n    if b:\n        x()\n")).toEqual([]);
    expect(labels("|if a:\n    # why\n    if b:\n        x()\n")).toEqual([]);
  });

  it("undoes a split", () => {
    const view = mount("if a |and b:\n    x()\n");
    pythonSplitIfIntentions(view)[0]!.run();
    view.dispatch({ selection: { anchor: 0 } });
    pythonSplitIfIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).toBe("if a and b:\n    x()\n");
  });
});

describe("Python split and join availability", () => {
  it("needs an editable Python file, an empty selection and code without errors", () => {
    const source = "if a |and b:\n    x()\n";
    expect(labels(source)).toEqual([SPLIT]);
    expect(labels(source, { ...ctx, readOnly: true })).toEqual([]);
    expect(labels(source, { ...ctx, uiMode: "Ruby" })).toEqual([]);
    expect(labels("if a |and b:\n    x(\n")).toEqual([]);
    const view = mount(source);
    view.dispatch({ selection: { anchor: 5, head: 8 } });
    expect(pythonSplitIfIntentions(view)).toEqual([]);
  });

  it("is registered with the Python context actions", () => {
    const intentions = languageSemantics("python")!.intentions!(mount("if a |and b:\n    x()\n"));
    expect(intentions.map((intention) => intention.label)).toContain(SPLIT);
  });
});
