import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import type { Location, Pos } from "@/platform/ipc";
import { completedSyntaxState } from "@/test/syntax";

const ipc = vi.hoisted(() => ({ lspGotos: vi.fn(), files: new Map<string, string>() }));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, lspGotos: ipc.lspGotos } };
});
vi.mock("../../files", async (orig) => ({
  ...(await orig<typeof import("../../files")>()),
  readFileLines: (path: string) => Promise.resolve(ipc.files.get(path)?.split("\n") ?? null),
}));

const { lspDoc } = await import("../../lsp");
const { languageSemantics } = await import("../languages");
await import("./index");

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  ipc.files.clear();
  vi.clearAllMocks();
});

interface Options extends Partial<EditorDocContext> {
  /** Where a name is defined, as `path` (a module) or `path:line`; other names are in `/lib/x.py:9`. */
  defined?: Record<string, string>;
  complete?: boolean;
}

function mount(marked: string, { defined = {}, complete = true, ...ctx }: Options = {}) {
  const anchor = marked.indexOf("¦");
  const doc = marked.replace("¦", "");
  const created = EditorState.create({
    doc,
    selection: { anchor },
    extensions: [
      python,
      lspDoc.of({ doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false, ...ctx }),
    ],
  });
  const view = new EditorView({ state: complete ? completedSyntaxState(created) : created });
  views.push(view);
  ipc.lspGotos.mockImplementation((_request: number, _doc: number, _kind: string, positions: Pos[]) => {
    const data = positions.map((pos): Location[] => {
      const name = /^[\p{L}\p{N}_]+/u.exec(view.state.doc.line(pos.line + 1).text.slice(pos.col))![0];
      const target = defined[name] ?? "/lib/x.py:9";
      if (!target) return [];
      const [path, line] = target.split(":");
      const at = { line: Number(line ?? 0), col: 0 };
      return [{ path: path!, range: { start: at, end: at } } as Location];
    });
    return Promise.resolve({ status: "ok", data });
  });
  return view;
}

async function actionOf(view: EditorView) {
  const found = await languageSemantics("python")!.asyncIntentions!(view, new AbortController().signal);
  return found.find((intention) => intention.id === "python.convertImportForm");
}

/** The label and the code after the action at `¦`, or null when it isn't offered. */
async function converted(marked: string, options?: Options) {
  const view = mount(marked, options);
  const action = await actionOf(view);
  if (!action) return null;
  await action.run();
  return [action.label, view.state.doc.toString()];
}

describe("import X → from X import …", () => {
  it.each([
    [
      "a name read on every platform and in a branch",
      'import ¦os\nos.sep\nif sys.platform == "win32":\n    print(os.sep)\n',
      "Convert to 'from os import …'",
      'from os import sep\nsep\nif sys.platform == "win32":\n    print(sep)\n',
    ],
    [
      "a line that ends in a backslash",
      "import ¦a \\\n\nx = 1\na.b\n",
      "Convert to 'from a import …'",
      "from a import b \\\n\nx = 1\nb\n",
    ],
    ["a statement before another", "import ¦a; a.b()\n", "Convert to 'from a import …'", "from a import b; b()\n"],
    [
      "every name the code reads",
      "import ¦os\n\nprint(os.getcwd(), os.path.join('a', os.sep))\n",
      "Convert to 'from os import …'",
      "from os import getcwd, path, sep\n\nprint(getcwd(), path.join('a', sep))\n",
    ],
    [
      "an alias",
      "import numpy as n¦p\nx = np.zeros(3)\n",
      "Convert to 'from numpy import …'",
      "from numpy import zeros\nx = zeros(3)\n",
    ],
    [
      "a dotted module",
      "import ¦xml.etree.ElementTree  # xml\nxml.etree.ElementTree.parse(f)\n",
      "Convert to 'from xml.etree.ElementTree import …'",
      "from xml.etree.ElementTree import parse  # xml\nparse(f)\n",
    ],
    [
      "a name like the module's",
      "import ¦tqdm\ntqdm.tqdm(x)\n",
      "Convert to 'from tqdm import …'",
      "from tqdm import tqdm\ntqdm(x)\n",
    ],
    [
      "decorators, base classes, annotations and f-strings",
      '¦import a\n@a.b.c(1)\nclass C(a.D):\n    def m(self, x: a.E = a.f) -> a.G:\n        return f"{a.h!r:>{a.i}}"\n',
      "Convert to 'from a import …'",
      'from a import D, E, G, b, f, h, i\n@b.c(1)\nclass C(D):\n    def m(self, x: E = f) -> G:\n        return f"{h!r:>{i}}"\n',
    ],
    [
      "a module imported in a function",
      "def f(path):\n    import ¦os\n    return os.sep\ndef g():\n    import os\n    return os\n",
      "Convert to 'from os import …'",
      "def f(path):\n    from os import sep\n    return sep\ndef g():\n    import os\n    return os\n",
    ],
    [
      "keyword arguments of the same name",
      "import ¦a\nf(b=a.b)\n",
      "Convert to 'from a import …'",
      "from a import b\nf(b=b)\n",
    ],
    [
      "a use that spans lines",
      "import ¦a\nx = (a\n  .b)\n",
      "Convert to 'from a import …'",
      "from a import b\nx = (b)\n",
    ],
  ])("converts %s", async (_, marked, label, text) => {
    expect(await converted(marked)).toEqual([label, text]);
  });

  it.each([
    ["from __future__", "import ¦__future__\nprint(__future__.annotations)\n"],
    ["a t-string", 'import ¦a\na.b()\nt"{a.c}"\n'],
    ["a use after a backslash in an f-string", 'import ¦a\na.b()\nrf"x\\{a.c}"\n'],
    ["a t-string beside another string", 'import ¦a\na.b()\nf"{x}" rt"{a.c}"\n'],
    ["a mock of a name by its path", 'import ¦os\n@patch("os.getcwd")\ndef test(m): os.getcwd()\n'],
    ["a doctest", 'import ¦a\ndef f():\n    """\n    >>> a.b(3)\n    """\n    a.c()\n'],
    ["a replaceable output stream", "import ¦sys\nsys.stdout.write(x)\n"],
    ["a type only type checkers know", "import ¦csv\ndef f(w: csv._writer): csv.reader(w)\n"],
    [
      "a function that returns early",
      'import ¦os\ndef f(p):\n    if sys.platform != "win32":\n        return\n    os.startfile(p)\n',
    ],
    ["a test skipped on some platforms", 'import ¦os\n@skipif(sys.platform == "win32")\ndef test(): os.fork()\n'],
    ["any exception handled", "import ¦os\ntry:\n    os.getuid()\nexcept:\n    pass\n"],
    ["a name read only on some platforms", 'import ¦os\nos.sep\nif sys.platform == "win32":\n    os.startfile(x)\n'],
    ["a name whose absence is handled", "import ¦os\ntry:\n    n = os.getuid()\nexcept AttributeError:\n    n = 0\n"],
    ["a type in a cast", 'import ¦a\ncast("a.C", a.b)\n'],
    ["nothing read from it", "import ¦os\n"],
    ["the module itself used", "import ¦os\nos.getcwd()\nprint(os)\n"],
    ["only the package of a dotted module used", "import ¦a.b\na.b.c()\na.d()\n"],
    ["several modules", "import ¦os, sys\nos.getcwd()\n"],
    ["a name taken by a variable", "import ¦os\ndef f(path):\n    return os.path.exists(path)\n"],
    ["a name that hides a builtin in use", "import ¦codecs\ncodecs.open(a)\nopen(b)\n"],
    ["the module's own names", "import ¦os\nprint(os.__name__)\n"],
    ["an assigned attribute", "import ¦sys\nsys.stdout = x\n"],
    ["an attribute changed in place", "import ¦a\na.n += 1\n"],
    ["a deleted attribute", "import ¦a\ndel a.n\n"],
    ["a loop over an attribute", "import ¦a\nfor a.n in x: pass\n"],
    ["the module bound twice", "import ¦os\nos.getcwd()\ndef f(os): pass\n"],
    ["a case with the attribute", "import ¦a\nmatch v:\n    case a.K: pass\n"],
    ["an f-string that prints the code", 'import ¦a\nf"{a.b=}"\n'],
    ["a quoted annotation", 'import ¦a\na.b()\ndef f(x: "a.C"): pass\n'],
    ["a type comment", "import ¦a\na.b()\nx = []  # type: a.C\n"],
    ["the module exported", 'import ¦a\na.b()\n__all__ = ["a"]\n'],
    ["a star import", "import ¦a\nfrom b import *\na.b()\n"],
    ["a try block", "try:\n    import ¦a\nexcept ImportError:\n    pass\na.b()\n"],
    ["a class body", "class C:\n    import ¦a\n    x = a.b\n"],
    ["a comment inside a use", "import ¦a\nx = (a  # one\n  .b)\n"],
    ["a use the parser skips", "import ¦a\na.c()\n@x or a.b\ndef f(): pass\n"],
    ["a new name bound by := in a call", "import ¦a\na.b()\nf(b := 1)\n"],
    ["a name spelled in two ways", "import ¦a\na.fi()\nﬁ = 1\n"],
  ])("isn't offered with %s", async (_, marked) => {
    expect(await converted(marked)).toBeNull();
  });
});

describe("from X import a → import X", () => {
  it.each([
    [
      "a dictionary key of the same name",
      "from a import ¦b\nx['b'] = b\n",
      "Convert to 'import a'",
      "import a\nx['b'] = a.b\n",
    ],
    [
      "every use",
      "from os import ¦getcwd, sep as s\n\nprint(getcwd(), s)\n",
      "Convert to 'import os'",
      "import os\n\nprint(os.getcwd(), os.sep)\n",
    ],
    [
      "names in parentheses",
      "from a.b import (\n    c,\n    ¦d,\n)\nc(d)\n",
      "Convert to 'import a.b'",
      "import a.b\na.b.c(a.b.d)\n",
    ],
    ["a relative import", "from .x import ¦a\na()\n", "Convert to 'from . import x'", "from . import x\nx.a()\n"],
    [
      "a deeper relative import",
      "from ...x.y import ¦a\na()\n",
      "Convert to 'from ...x import y'",
      "from ...x import y\ny.a()\n",
    ],
    [
      "a name like the module's",
      "from tqdm import ¦tqdm\ntqdm(x)\n",
      "Convert to 'import tqdm'",
      "import tqdm\ntqdm.tqdm(x)\n",
    ],
    [
      "a module imported already",
      "import a.b\nfrom a import ¦c\na.b.d(c)\n",
      "Convert to 'import a'",
      "import a.b\nimport a\na.b.d(a.c)\n",
    ],
    [
      "keyword arguments and class patterns' labels",
      "from a import ¦b\nf(b=b)\nx.b = b\n",
      "Convert to 'import a'",
      "import a\nf(b=a.b)\nx.b = a.b\n",
    ],
    [
      "a decorator",
      "from a import ¦b\n@b.c\ndef f(): pass\n@x.b\ndef g(): pass\n",
      "Convert to 'import a'",
      "import a\n@a.b.c\ndef f(): pass\n@x.b\ndef g(): pass\n",
    ],
  ])("converts %s", async (_, marked, label, text) => {
    expect(await converted(marked)).toEqual([label, text]);
  });

  it.each([
    ["a t-string", 'from a import ¦b\nb()\nt"{b}"\n'],
    ["a module passed on", "from a import ¦b\nimport a\nb()\npatch.object(a, 'b')\n"],
    ["a deleted module", "from a import ¦b\nimport a\nb()\ndel a\n"],
    ["a quoted type argument", "from a import ¦B\nclass C(G['B']): y = B\n"],
    ["a quoted type alias", "from a import ¦B\nX: TypeAlias = 'B | None'\nB()\n"],
    ["a missing comma", "from a import ¦b c\nb()\n"],
    ["a name that can be the builtin", "if x:\n    from a import ¦open\nopen(b)\n"],
    ["a name bound by := in a call", "from a import ¦b\nf(b := 1)\nb()\n"],
    ["an attribute the file replaces", "from a import ¦b\nimport a\ndef f(): b()\na.b = f\n"],
    ["a star import", "from a import ¦*\nb()\n"],
    ["from __future__", "from __future__ import ¦annotations\nannotations\n"],
    ["only dots", "from . import ¦a\na.b()\n"],
    ["a name nothing reads", "from a import ¦b, c\nb()\n"],
    ["a name renamed to itself", "from a import ¦b as b\nb()\n"],
    ["a name bound again", "from a import ¦b\nb()\nb = 1\n"],
    ["a name declared global", "from a import ¦b\ndef f():\n    global b\n    b()\n"],
    ["a variable with the module's name", "from a import ¦b\ndef f(a):\n    return b(a)\n"],
    ["a different module with that name", "from a import ¦b\nimport c as a\nb(a)\n"],
    ["a relative module's name in use", "import x\nfrom .x import ¦a\na(x)\n"],
    ["a comment among the names", "from a import (\n    ¦b,  # noqa\n)\nb()\n"],
    ["a quoted annotation", "from a import ¦B\ndef f(x: 'B') -> B: pass\n"],
  ])("isn't offered for %s", async (_, marked) => {
    expect(await converted(marked)).toBeNull();
  });

  it("isn't offered when a name is a module, which importing the package may not load", async () => {
    const code = "from concurrent import ¦futures\nfutures.wait(x)\n";
    expect(await converted(code, { defined: { futures: "/lib/concurrent/futures/__init__.pyi" } })).toBeNull();
    expect(await converted(code, { defined: { futures: "/lib/concurrent/futures.py" } })).toBeNull();
    expect(await converted(code, { defined: { futures: "" } })).toBeNull();
  });

  it("isn't offered when the package gives the module's name to something else", async () => {
    ipc.files.set("/p/__init__.py", "from .config import config\n");
    expect(await converted("from .config import ¦load\nload()\n")).toBeNull();
    ipc.files.set("/p/__init__.py", "from .config import *\n");
    expect(await converted("from .config import ¦load\nload()\n")).toBeNull();
    ipc.files.set("/p/__init__.py", "from . import other as config\n");
    expect(await converted("from .config import ¦load\nload()\n")).toBeNull();
    ipc.files.set("/p/__init__.py", "from . import config\nfrom .config import load\n");
    expect(await converted("from .config import ¦load\nload()\n")).not.toBeNull();
    ipc.files.set("/lib/a/__init__.py", "from a.b import b\n");
    expect(await converted("from a.b import ¦c\nc()\n", { defined: { a: "/lib/a/__init__.py" } })).toBeNull();
  });

  it("isn't offered without an answer from the language server", async () => {
    const view = mount("from a import ¦b\nb()\n");
    ipc.lspGotos.mockResolvedValue({ status: "error", error: { kind: "unavailable", message: "" } });
    expect(await actionOf(view)).toBeUndefined();
  });
});

describe("where the import form action is offered", () => {
  it("not in read-only files, notebook cells and packages' __init__.py", async () => {
    const code = "import ¦os\nos.getcwd()\n";
    expect(await converted(code, { readOnly: true })).toBeNull();
    expect(await converted(code, { path: "vscode-notebook-cell:/p/a.ipynb#c1" })).toBeNull();
    expect(await converted(code, { path: "/p/__init__.py" })).toBeNull();
    expect(await converted("import os  # ¦x\nos.getcwd()\n")).toBeNull();
    expect(await converted("import os\nos.¦getcwd()\n")).toBeNull();
  });

  it("finds uses below the part of a long file parsed so far", async () => {
    const filler = "x = [1, 2, 3]\n".repeat(20_000);
    const result = await converted(`import ¦os\n${filler}os.getcwd()\n`, { complete: false });
    expect(result?.[1]).toBe(`from os import getcwd\n${filler}getcwd()\n`);
  });

  it("stays quick in a file with a large literal", async () => {
    const entries = Array.from({ length: 8000 }, (_, i) => `'k${i}': v${i}`).join(", ");
    const started = performance.now();
    expect(await converted(`import ¦os\nx = {${entries}}\nos.getcwd()\n`)).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("doesn't change a document edited since", async () => {
    const view = mount("import ¦os\nos.getcwd()\n");
    const action = (await actionOf(view))!;
    view.dispatch({ changes: { from: 0, insert: "# x\n" } });
    await action.run();
    expect(view.state.doc.toString()).toBe("# x\nimport os\nos.getcwd()\n");
  });
});
