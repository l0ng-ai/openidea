import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import type { PromptInputOptions } from "@/workbench/inputDialogs";
import { completedSyntaxState } from "@/test/syntax";

const promptInput = vi.hoisted(() => vi.fn<(options: PromptInputOptions) => Promise<string | null>>());
vi.mock("@/workbench/inputDialogs", async (orig) => ({
  ...(await orig<typeof import("@/workbench/inputDialogs")>()),
  promptInput,
}));

const { lspDoc } = await import("../../lsp");
const { languageSemantics } = await import("../languages");
await import("./index");

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  promptInput.mockReset();
});

function mount(marked: string, ctx: Partial<EditorDocContext> = {}, complete = true) {
  const created = EditorState.create({
    doc: marked.replace("¦", ""),
    selection: { anchor: marked.indexOf("¦") },
    extensions: [
      python,
      lspDoc.of({ doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false, ...ctx }),
    ],
  });
  const view = new EditorView({ state: complete ? completedSyntaxState(created) : created });
  views.push(view);
  return view;
}

async function actionOf(view: EditorView, id: string) {
  const found = await languageSemantics("python")!.asyncIntentions!(view, new AbortController().signal);
  return found.find((intention) => intention.id === id);
}

/** The label and the code after giving the import at `¦` the alias, or null when it isn't offered. */
async function added(marked: string, alias: string, ctx?: Partial<EditorDocContext>) {
  const view = mount(marked, ctx);
  const action = await actionOf(view, "python.addImportAlias");
  if (!action) return null;
  promptInput.mockResolvedValue(alias);
  await action.run();
  return [action.label, view.state.doc.toString()];
}

async function removed(marked: string, ctx?: Partial<EditorDocContext>) {
  const view = mount(marked, ctx);
  const action = await actionOf(view, "python.removeImportAlias");
  if (!action) return null;
  await action.run();
  return [action.label, view.state.doc.toString()];
}

/** What the alias dialog starts with, and what it says about `value`. */
async function dialogFor(marked: string, value: string) {
  const action = (await actionOf(mount(marked), "python.addImportAlias"))!;
  promptInput.mockResolvedValue(null);
  await action.run();
  const options = promptInput.mock.calls[0]![0];
  return { initial: options.initial, error: options.validate!(value) };
}

describe("add an import alias", () => {
  it.each([
    [
      "a module and every use",
      "import ¦numpy\nx = numpy.zeros(3)\nprint(numpy)\nnumpy.seterr = f\ny.numpy = g(numpy=numpy)\n",
      "np",
      "Add alias for 'numpy'…",
      "import numpy as np\nx = np.zeros(3)\nprint(np)\nnp.seterr = f\ny.numpy = g(numpy=np)\n",
    ],
    [
      "a dotted module",
      '¦import a.b  # c\n@a.b.d\ndef f(x: a.b.T = a.b): return f"{a.b.c!r}"\n',
      "z",
      "Add alias for 'a.b'…",
      'import a.b as z  # c\n@z.d\ndef f(x: z.T = z): return f"{z.c!r}"\n',
    ],
    [
      "one of several names",
      "from a import (\n    b,  # one\n    ¦c,\n)\nb(c)\n",
      "d",
      "Add alias for 'c'…",
      "from a import (\n    b,  # one\n    c as d,\n)\nb(d)\n",
    ],
    [
      "one of several modules",
      "import os, ¦sys\nos, sys\n",
      "s",
      "Add alias for 'sys'…",
      "import os, sys as s\nos, s\n",
    ],
    ["a relative import", "from . import ¦a\na.b()\n", "c", "Add alias for 'a'…", "from . import a as c\nc.b()\n"],
    ["an import nothing uses yet", "import numpy¦\n", "np", "Add alias for 'numpy'…", "import numpy as np\n"],
    [
      "an import in a function",
      "import a\ndef f(x=lambda: a, *y: [a for _ in z]):\n    import ¦a\n    return lambda: a\n",
      "b",
      "Add alias for 'a'…",
      "import a\ndef f(x=lambda: a, *y: [a for _ in z]):\n    import a as b\n    return lambda: b\n",
    ],
    [
      "a name like a builtin, always imported before its uses",
      "from io import ¦open\nopen(a)\n",
      "io_open",
      "Add alias for 'open'…",
      "from io import open as io_open\nio_open(a)\n",
    ],
  ])("to %s", async (_, marked, alias, label, text) => {
    expect(await added(marked, alias)).toEqual([label, text]);
  });

  it.each([
    ["an import that has one", "import ¦a as b\nb\n"],
    ["a star import", "from a import ¦*\n"],
    ["a file with another star import", "import ¦a\nfrom b import *\n"],
    ["from __future__", "from __future__ import ¦annotations\n"],
    ["several names with the caret on none", "¦from a import b, c\nb, c\n"],
    ["a name bound again", "import ¦a\ntry:\n    a.b\nexcept E as a: pass\n"],
    ["a module imported twice", "import ¦a\nimport a.b\na.b.c\n"],
    ["two modules of a package", "import ¦a.b, a.c\na.b.d\n"],
    ["only the package used", "import ¦a.b\na.c\n"],
    ["a global statement", "import ¦a\ndef f():\n    global a\n    a = 1\n"],
    ["a deleted name", "import ¦a\ndel a\n"],
    ["an f-string that prints the code", 'import ¦a\nf"{a.b=}"\n'],
    ["a quoted type", 'import ¦a\ndef f(x: "a.C"): pass\n'],
    ["a use after a backslash in an f-string", 'import ¦a\nrf"x\\{a.b}"\n'],
    ["an exported name", 'from a import ¦b\n__all__ = ["b"]\n'],
    ["a try block", "try:\n    import ¦a\nexcept ImportError:\n    a = None\n"],
    ["a class body", "class C:\n    import ¦a\n"],
    ["a missing comma", "from a import ¦b c\nb()\n"],
    ["a private name", "from a import ¦__b\nclass C:\n    x = __b\n"],
    ["a comment", "import a  # ¦b\n"],
    ["a comment inside a use", "import ¦a.b\nx = (a  # one\n  .b)\n"],
    ["a use of the module", "import a\na¦.b\n"],
    ["a name that can be the builtin", "if x:\n    from io import ¦open\nopen(a)\n"],
    ["a builtin used above the import", "open(a)\nfrom io import ¦open\n"],
    ["a name bound by := in a call", "import ¦a\nf(a := 1)\na.b\n"],
    ["a use the parser skips", "import ¦a\n@x or a.b\ndef f(): a\n"],
    ["a name spelled in two ways", "import ﬁ¦x\nfix.y\n"],
  ])("isn't offered for %s", async (_, marked) => {
    expect(await added(marked, "zz")).toBeNull();
  });

  it("suggests the usual alias when it is free", async () => {
    expect((await dialogFor("import ¦numpy\n", "np")).initial).toBe("np");
    promptInput.mockReset();
    expect((await dialogFor("import ¦matplotlib.pyplot\n", "plt")).initial).toBe("plt");
    promptInput.mockReset();
    expect((await dialogFor("import ¦numpy\nnp = 1\n", "np")).initial).toBe("");
    promptInput.mockReset();
    expect((await dialogFor("import ¦os\n", "o")).initial).toBe("");
  });

  it.each([
    ["", "Value must not be empty"],
    ["1a", "'1a' is not a valid alias"],
    ["a b", "'a b' is not a valid alias"],
    ["class", "'class' is not a valid alias"],
    ["__x", "'__x' is not a valid alias"],
    ["ﬁ", "'ﬁ' is not a valid alias"],
    ["a௰", "'a௰' is not a valid alias"],
    ["os", "'os' is already used in this file"],
    ["sys", "'sys' is already used in this file"],
    ["x", "'x' is already used in this file"],
    ["open", "'open' is already used in this file"],
    ["T", "'T' is already used in this file"],
    ["w", "'w' is already used in this file"],
    ["attr", null],
    [" имя ", null],
  ])("checks the alias %j", async (alias, error) => {
    const code = "import ¦os, sys\ndef f(x: 'T'): open(os.attr, w := 1)\n";
    expect((await dialogFor(code, alias)).error).toBe(error);
  });

  it("changes nothing when the dialog is cancelled or the file changed meanwhile", async () => {
    const view = mount("import ¦a\na.b\n");
    const action = (await actionOf(view, "python.addImportAlias"))!;
    promptInput.mockResolvedValue(null);
    await action.run();
    expect(view.state.doc.toString()).toBe("import a\na.b\n");
    promptInput.mockImplementation(() => {
      view.dispatch({ changes: { from: 0, insert: "# x\n" } });
      return Promise.resolve("c");
    });
    await action.run();
    expect(view.state.doc.toString()).toBe("# x\nimport a\na.b\n");
  });
});

describe("remove an import alias", () => {
  it.each([
    [
      "a module and every use",
      "import numpy as n¦p\nx = np.zeros(3)\nf(np=np)\n",
      "Remove alias 'np'",
      "import numpy\nx = numpy.zeros(3)\nf(np=numpy)\n",
    ],
    [
      "a dotted module",
      "¦import a.b as c\n@c.d\ndef f(x=c): del c.e\n",
      "Remove alias 'c'",
      "import a.b\n@a.b.d\ndef f(x=a.b): del a.b.e\n",
    ],
    [
      "one of several names",
      "from .a import (b as c, ¦d as e)\nc(e)\n",
      "Remove alias 'e'",
      "from .a import (b as c, d)\nc(d)\n",
    ],
    ["a line that goes on", "import a \\\n    as ¦b\nb.c\n", "Remove alias 'b'", "import a\na.c\n"],
  ])("from %s", async (_, marked, label, text) => {
    expect(await removed(marked)).toEqual([label, text]);
  });

  it.each([
    ["an import without one", "import ¦a\na\n"],
    ["a name renamed to itself", "from a import ¦b as b\n"],
    ["a name used for something else", "from codecs import ¦open as copen\ncopen(a)\nopen(b)\n"],
    ["a dotted module whose package is used", "import ¦a.b as c\na = 1\nc.d\n"],
    ["a name the statement imports too", "from a import b, ¦b as c\nb(c)\n"],
    ["an alias bound in another branch", "if x:\n    import ¦a as c\nelse:\n    import b as c\nc.d\n"],
    ["a parameter with the alias's name", "import ¦a as b\ndef f(b): return b\n"],
    ["a case that would compare", "from a import ¦b as c\nmatch x:\n    case c.D: pass\n"],
    ["a comment before the alias", "from a import (¦b  # one\n  as c)\nc\n"],
    ["a private name", "from a import ¦__b as b\nclass C:\n    x = b\n"],
    ["a quoted type", 'import ¦a as b\nx: "b.C" = 1\n'],
    ["an alias that can be the builtin", "if x:\n    from itertools import ¦izip as zip\nzip(a)\n"],
    ["an alias that can be a builtin exception", "if x:\n    from a import ¦T as TimeoutError\nTimeoutError\n"],
    ["a name bound by := in a call", "from m import ¦a as b\nf(a := 1)\nb\n"],
  ])("isn't offered for %s", async (_, marked) => {
    expect(await removed(marked)).toBeNull();
  });
});

describe("where the import alias actions are offered", () => {
  it.each<[string, Partial<EditorDocContext>]>([
    ["a read-only file", { readOnly: true }],
    ["a notebook cell", { path: "vscode-notebook-cell:/p/a.ipynb#c1" }],
    ["a package's __init__.py", { path: "/p/__init__.py" }],
  ])("not in %s", async (_, ctx) => {
    expect(await added("import ¦a\n", "b", ctx)).toBeNull();
    expect(await removed("import ¦a as b\n", ctx)).toBeNull();
  });

  it("finds uses below the part of a long file parsed so far", async () => {
    const filler = "x = [1, 2, 3]\n".repeat(20_000);
    const view = mount(`import ¦a as b\n${filler}b.c()\n`, {}, false);
    await (await actionOf(view, "python.removeImportAlias"))!.run();
    expect(view.state.doc.toString()).toBe(`import a\n${filler}a.c()\n`);
  });
});
