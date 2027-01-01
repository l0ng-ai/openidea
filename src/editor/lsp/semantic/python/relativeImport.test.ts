import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";

const ipc = vi.hoisted(() => ({ navPythonModule: vi.fn() }));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, ...ipc } };
});

const { clearRelativeImportCache, pythonImportStyleIntentions } = await import("./relativeImport");
const { lspDoc } = await import("../../lsp");
const { languageSemantics } = await import("../languages");
await import("./index");

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const defaultModule = "one.two.test";
const ctx: EditorDocContext = {
  doc: 3,
  path: "/p/one/two/test.py",
  language: "python",
  uiMode: "Python",
  readOnly: false,
};
const pathCtx = (path: string): EditorDocContext => ({ ...ctx, path });
const ok = (data: string | null) => Promise.resolve({ status: "ok", data });
const views: EditorView[] = [];

beforeEach(() => {
  clearRelativeImportCache();
  ipc.navPythonModule.mockResolvedValue(ok(defaultModule));
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ project: null });
  vi.clearAllMocks();
});

function mount(marked: string, context: EditorDocContext = ctx, stateReadOnly = false) {
  const anchor = marked.indexOf("|");
  const state = completedSyntaxState(
    EditorState.create({
      doc: marked.slice(0, anchor) + marked.slice(anchor + 1),
      selection: { anchor },
      extensions: [python, lspDoc.of(context), ...(stateReadOnly ? [EditorState.readOnly.of(true)] : [])],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

async function convert(marked: string, context: EditorDocContext = ctx, module: string | null = defaultModule) {
  ipc.navPythonModule.mockResolvedValue(ok(module));
  const view = mount(marked, context);
  const found = await pythonImportStyleIntentions(view, new AbortController().signal);
  expect(found).toHaveLength(1);
  const intention = found[0]!;
  await intention.run();
  return { id: intention.id, label: intention.label, text: view.state.doc.toString() };
}

async function offered(marked: string, context: EditorDocContext = ctx, module: string | null = defaultModule) {
  ipc.navPythonModule.mockResolvedValue(ok(module));
  const view = mount(marked, context);
  return (await pythonImportStyleIntentions(view, new AbortController().signal)).length > 0;
}

describe("Python import style intentions", () => {
  it.each([
    ["from .three import fo|o\n", "from one.two.three import foo\n"],
    ["from ..three import fo|o\n", "from one.three import foo\n"],
    ["from . import fo|o\n", "from one.two import foo\n"],
    ["from .three import (a, |b)\n", "from one.two.three import (a, b)\n"],
    ["from .three import foo as |f, bar\n", "from one.two.three import foo as f, bar\n"],
    ["from .three import fo|o  # c\n", "from one.two.three import foo  # c\n"],
  ])("converts %j to an absolute import", async (marked, text) => {
    expect(await convert(marked)).toEqual({
      id: "python.relativeImportToAbsolute",
      label: "Convert relative import to absolute",
      text,
    });
  });

  it.each([
    ["/p/pkg/__init__.py", "pkg", "from .lib import fo|o\n", "from pkg.lib import foo\n"],
    ["/p/pkg/__init__.pyi", "pkg", "from .lib import fo|o\n", "from pkg.lib import foo\n"],
    ["/p/src/pkg/sub/mod.py", "pkg.sub.mod", "from .x import |y\n", "from pkg.sub.x import y\n"],
  ])("converts relative imports in %s", async (path, module, marked, text) => {
    expect((await convert(marked, pathCtx(path), module)).text).toBe(text);
  });

  it.each([
    ["from one.two.three import fo|o\n", "from .three import foo\n"],
    ["from one.two.imported import |x\n", "from .imported import x\n"],
    ["from one.two import fo|o\n", "from . import foo\n"],
    ["from one.other import |x\n", "from ..other import x\n"],
    ["from one import |x\n", "from .. import x\n"],
  ])("converts %j to a relative import", async (marked, text) => {
    expect(await convert(marked)).toEqual({
      id: "python.absoluteImportToRelative",
      label: "Convert absolute import to relative",
      text,
    });
  });

  it.each([
    ["/p/pkg/__init__.py", "pkg", "from pkg.lib import fo|o\n", "from .lib import foo\n"],
    ["/p/pkg/sub/__init__.py", "pkg.sub", "from pkg.sub.x import |y\n", "from .x import y\n"],
    ["/p/pkg/sub/__init__.py", "pkg.sub", "from pkg.sub import |x\n", "from . import x\n"],
    ["/p/pkg/test.py", "pkg.test", "from pkg import |x\n", "from . import x\n"],
  ])("converts absolute imports in %s", async (path, module, marked, text) => {
    expect((await convert(marked, pathCtx(path), module)).text).toBe(text);
  });

  it("counts three leading dots as three levels", async () => {
    const deep = pathCtx("/p/a/b/c/d.py");
    expect((await convert("from ...three import fo|o\n", deep, "a.b.c.d")).text).toBe("from a.three import foo\n");
    expect((await convert("from ... import fo|o\n", deep, "a.b.c.d")).text).toBe("from a import foo\n");
  });

  it.each([
    "|from .three import foo\n",
    "from |.three import foo\n",
    "from .|three import foo\n",
    "from .thr|ee import foo\n",
    "from .three |import foo\n",
    "from .three import |foo\n",
    "from .three import fo|o\n",
    "x = 1  # note\n|from .three import foo\n",
  ])("is offered with the caret on %j", async (marked) => {
    expect(await offered(marked)).toBe(true);
  });

  it("converts an import statement inside a nested block", async () => {
    expect((await convert("def f():\n    from .three import fo|o\n")).text).toBe(
      "def f():\n    from one.two.three import foo\n",
    );
  });

  it("converts the statement the caret is in", async () => {
    expect((await convert("from one.x import y\nfrom .three imp|ort foo\n")).text).toBe(
      "from one.x import y\nfrom one.two.three import foo\n",
    );
  });

  it.each([
    "import |os\n",
    "from __future__ import |annotations\n",
    "from ...three import fo|o\n",
    "from one . two import |x\n",
    "from .. three import fo|o\n",
    "from .class import |x\n",
    "from one.two.test import |x\n",
    "from one.two.test.sub import |x\n",
    "x = |1\n",
    "from .three import foo\nx = |1\n",
    "from .three import foo  # ca|ret\n",
    "from .three import foo  # caret|\n",
  ])("declines %j", async (marked) => {
    expect(await offered(marked)).toBe(false);
  });

  it("declines absolute imports outside the file's package", async () => {
    const pkgTest = pathCtx("/p/pkg/test.py");
    expect(await offered("from foo.bar import |baz\n", pkgTest, "pkg.test")).toBe(false);
    expect(await offered("from collections import Ordered|Dict\n", pkgTest, "pkg.test")).toBe(false);
    expect(await offered("from pkg.test import |x\n", pkgTest, "pkg.test")).toBe(false);
  });

  it("declines imports with no package to be relative to", async () => {
    const root = pathCtx("/p/test.py");
    expect(await offered("from .x import |y\n", root, "test")).toBe(false);
    expect(await offered("from test.x import |y\n", root, "test")).toBe(false);
  });

  it.each([null, ""])("declines when navPythonModule answers %j", async (module) => {
    ipc.navPythonModule.mockResolvedValue(ok(module));
    const view = mount("from .three import fo|o\n");
    expect(await pythonImportStyleIntentions(view, new AbortController().signal)).toEqual([]);
  });

  it("declines when the module name request fails", async () => {
    ipc.navPythonModule.mockRejectedValue(new Error("no project"));
    const view = mount("from .three import fo|o\n");
    expect(await pythonImportStyleIntentions(view, new AbortController().signal)).toEqual([]);
  });

  it("caches the module name per file and forgets it on clear or project change", async () => {
    expect(await offered("from .three import fo|o\n")).toBe(true);
    expect(await offered("from .three import foo|o\n")).toBe(true);
    expect(ipc.navPythonModule).toHaveBeenCalledTimes(1);
    expect(ipc.navPythonModule).toHaveBeenCalledWith("/p/one/two/test.py");

    clearRelativeImportCache();
    expect(await offered("from .three import fo|o\n")).toBe(true);
    expect(ipc.navPythonModule).toHaveBeenCalledTimes(2);

    useProject.setState({ project: { root: "/p" } } as never);
    expect(await offered("from .three import fo|o\n")).toBe(true);
    expect(ipc.navPythonModule).toHaveBeenCalledTimes(3);
  });

  it("does not cache a failed module name request", async () => {
    ipc.navPythonModule.mockRejectedValueOnce(new Error("no project"));
    const view = mount("from .three import fo|o\n");
    expect(await pythonImportStyleIntentions(view, new AbortController().signal)).toEqual([]);
    expect(ipc.navPythonModule).toHaveBeenCalledTimes(1);
    expect(await offered("from .three import fo|o\n")).toBe(true);
    expect(ipc.navPythonModule).toHaveBeenCalledTimes(2);
  });

  it("is absent outside Python, in read-only documents and with a selection", async () => {
    const java = mount("from .three import fo|o\n", { ...ctx, uiMode: "Java" });
    const readOnly = mount("from .three import fo|o\n", { ...ctx, readOnly: true });
    const stateReadOnly = mount("from .three import fo|o\n", ctx, true);
    const selected = mount("from .three import fo|o\n");
    selected.dispatch({ selection: { anchor: 5, head: 10 } });
    const signal = new AbortController().signal;
    const answers = await Promise.all(
      [java, readOnly, stateReadOnly, selected].map((view) => pythonImportStyleIntentions(view, signal)),
    );
    expect(answers).toEqual([[], [], [], []]);
    expect(ipc.navPythonModule).not.toHaveBeenCalled();
  });

  it("does nothing when the signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const view = mount("from .three import fo|o\n");
    expect(await pythonImportStyleIntentions(view, controller.signal)).toEqual([]);
    expect(ipc.navPythonModule).not.toHaveBeenCalled();
  });

  it("does nothing when the document changed while the module was looked up", async () => {
    const view = mount("from .three import fo|o\n");
    ipc.navPythonModule.mockImplementation(async () => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x = 1\n" } });
      return { status: "ok", data: defaultModule };
    });
    expect(await pythonImportStyleIntentions(view, new AbortController().signal)).toEqual([]);
  });

  it("does nothing when the document changed before the intention ran", async () => {
    const view = mount("from .three import fo|o\n");
    const [intention] = await pythonImportStyleIntentions(view, new AbortController().signal);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x = 1\n" } });
    intention!.run();
    expect(view.state.doc.toString()).toBe("from .three import foo\nx = 1\n");
  });

  it("is registered among Python semantic intentions", async () => {
    const view = mount("from .three import fo|o\n");
    const found = await languageSemantics("python")!.asyncIntentions!(view, new AbortController().signal);
    expect(found.map((intention) => intention.id)).toContain("python.relativeImportToAbsolute");
  });
});
