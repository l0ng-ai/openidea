import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { InlayHint } from "@/bindings";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";

const ipc = vi.hoisted(() => ({ lspInlayHints: vi.fn(), lspHover: vi.fn() }));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
const files = vi.hoisted(() => ({ readFileLines: vi.fn() }));
vi.mock("../../files", () => files);

const { annotationTarget, builtinHoverType, minorNeeded, requiredMinor, pythonTypeHintIntentions } =
  await import("./typeHints");
const { lspDoc } = await import("../../lsp");
const { useProject } = await import("@/platform/project");

const support = await loadSupport(findLanguageDescription("Python", "demo.py")!);

async function targetAt(source: string, marker: string, delta = 0) {
  const state = EditorState.create({ doc: source, extensions: [support!] });
  const target = annotationTarget(completedSyntaxTree(state), state.doc, source.indexOf(marker) + delta);
  if (target?.kind !== "function")
    return target && { kind: target.kind, end: source.slice(0, target.slot.end), evaluated: target.evaluated };
  return {
    kind: target.kind,
    name: target.name,
    returns: target.returns && source.slice(0, target.returns.end),
    params: target.params.map((p) => source.slice(0, p.end).split(/\W/).pop()),
  };
}

describe("Python type annotation targets", () => {
  const source =
    "class A:\n    def run(self, path, limit=10, *rest, flag: bool = False, mode='r', **kw):\n" +
    "        count = len(path)\n        a = b = 1\n        x, y = 1, 2\n        typed: int = 3\n        return count\n";

  it("finds a plain assignment target, with the caret on either side of the name", async () => {
    expect(await targetAt(source, "count =")).toEqual({
      kind: "variable",
      end: source.slice(0, source.indexOf("count =") + 5),
      evaluated: false,
    });
    expect((await targetAt(source, "count =", 5))?.kind).toBe("variable");
    expect((await targetAt("total = 0\n", "total"))?.evaluated).toBe(true);
  });

  it("skips chained, tuple and annotated targets and other statements", async () => {
    expect(await targetAt(source, "a = b")).toBeNull();
    expect(await targetAt(source, "x, y")).toBeNull();
    expect(await targetAt(source, "typed")).toBeNull();
    expect(await targetAt(source, "return count", 3)).toBeNull();
  });

  it("skips class attributes and names declared global or nonlocal", async () => {
    expect(await targetAt("@dataclass\nclass C:\n    retries = 3\n", "retries")).toBeNull();
    expect(await targetAt("def f():\n    global hits, total\n    total = 1\n", "total =")).toBeNull();
    expect(
      await targetAt("def f():\n    x = 0\n    def g():\n        nonlocal x\n        x = 1\n", "x = 1"),
    ).toBeNull();
    expect(await targetAt("def f():\n    global hits\n    total = 1\n", "total =")).not.toBeNull();
    expect(await targetAt("total = 0\n\ndef f():\n    global total\n    total = 1\n", "total = 0")).not.toBeNull();
    expect(await targetAt("def f():\n    x = 0\n    def g():\n        nonlocal x\n", "x = 0")).not.toBeNull();
  });

  it("finds global or nonlocal declared inside nested blocks", async () => {
    const sources = [
      "def f(flag):\n    if flag:\n        global y\n    y = 1\n",
      "def f(flag):\n    if flag:\n        pass\n    elif flag:\n        global y\n    y = 1\n",
      "def f(flag):\n    if flag:\n        pass\n    else:\n        global y\n    y = 1\n",
      "def f():\n    if True: global y\n    y = 1\n",
      "def f(items):\n    for item in items:\n        global y\n    y = 1\n",
      "def f():\n    while True:\n        global y\n    y = 1\n",
      "def f(path):\n    with open(path) as fh:\n        global y\n    y = 1\n",
      "def f():\n    try:\n        global y\n    except Exception:\n        pass\n    y = 1\n",
      "def f():\n    try:\n        pass\n    except Exception:\n        global y\n    y = 1\n",
      "def f():\n    try:\n        pass\n    except Exception:\n        pass\n    else:\n        global y\n    y = 1\n",
      "def f():\n    try:\n        pass\n    finally:\n        global y\n    y = 1\n",
      "def f(value):\n    match value:\n        case 1:\n            global y\n    y = 1\n",
      "def f():\n    x = 1; global y\n    y = 1\n",
      "def outer():\n    y = 0\n    def inner():\n        if True:\n            nonlocal y\n        y = 1\n",
    ];
    // oxlint-disable-next-line no-await-in-loop -- each case mounts its own editor view
    for (const source of sources) expect(await targetAt(source, "y = 1")).toBeNull();
  });

  it("does not pick up declarations from a nested or decorated function", async () => {
    expect(
      await targetAt("def f():\n    x = 0\n    @decorator\n    def g():\n        nonlocal x\n    x = 1\n", "x = 1"),
    ).not.toBeNull();
    expect(
      await targetAt("def f():\n    @decorator\n    def g():\n        global y\n    y = 1\n", "y = 1"),
    ).not.toBeNull();
  });

  it("still finds a declaration before a later syntax error such as an unclosed parenthesis", async () => {
    expect(await targetAt("def f():\n    global y\n    y = (1\n", "y = (")).toBeNull();
  });

  it("finds a function header with its unannotated defaulted parameters", async () => {
    expect(await targetAt(source, "def run", 5)).toEqual({
      kind: "function",
      name: "run",
      returns: source.slice(0, source.indexOf("**kw)") + 5),
      params: ["limit", "mode"],
    });
    expect((await targetAt('def connect(host="localhost", port=8080):\n    pass\n', "connect"))?.params).toEqual([
      "host",
      "port",
    ]);
    expect((await targetAt("def f() -> int:\n    pass\n", "f("))?.returns).toBeNull();
  });
});

describe("annotation syntax by Python version", () => {
  it("knows which types need 3.9 or 3.10 when evaluated", () => {
    expect(minorNeeded(": str | None")).toBe(10);
    expect(minorNeeded("-> list[int]")).toBe(9);
    expect(minorNeeded(": List[int]")).toBe(0);
    expect(minorNeeded(": int")).toBe(0);
  });

  it("reads the lowest version from requires-python", () => {
    expect(requiredMinor(["[project]", 'requires-python = ">=3.10"'])).toBe(10);
    expect(requiredMinor(["requires-python = '~=3.8'"])).toBe(8);
    expect(requiredMinor(["[project]", 'name = "x"'])).toBe(0);
  });
});

describe("builtinHoverType", () => {
  it("keeps types made of builtins only", () => {
    expect(builtinHoverType("```python\n(parameter) limit: int\n```")).toBe("int");
    expect(builtinHoverType("```python\n(variable) names: list[str]\n```")).toBe("list[str]");
    expect(builtinHoverType("```python\n(parameter) mode: str | None\n```")).toBe("str | None");
    expect(builtinHoverType("```python\n(parameter) p: Path\n```")).toBeNull();
    expect(builtinHoverType("```python\n(parameter) x: None\n```")).toBeNull();
    expect(builtinHoverType("```python\n(variable) v: Unknown\n```")).toBeNull();
  });
});

describe("pythonTypeHintIntentions", () => {
  const ctx = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
  const views: EditorView[] = [];
  const range = (line: number, col: number) => ({ start: { line, col }, end: { line, col } });
  const hint = (line: number, col: number, label: string, edits: [number, number, string][]): InlayHint => ({
    position: { line, col },
    label,
    kind: "type",
    paddingLeft: false,
    paddingRight: false,
    tooltip: null,
    parts: [],
    textEdits: edits.map(([l, c, text]) => ({ range: range(l, c), new_text: text })),
  });
  const hover = (text: string) => ({
    status: "ok",
    data: { contents: { kind: "markdown", value: text }, range: null },
  });

  function mount(doc: string, caret: string, delta = 0, path = ctx.path) {
    const state = completedSyntaxState(
      EditorState.create({
        doc,
        selection: { anchor: doc.indexOf(caret) + delta },
        extensions: [support!, lspDoc.of({ ...ctx, path })],
      }),
    );
    const view = new EditorView({ state, parent: document.body });
    views.push(view);
    return view;
  }

  async function run(view: EditorView, label: string) {
    const found = await pythonTypeHintIntentions(view, new AbortController().signal);
    await found.find((i) => i.label === label)!.run();
    return { labels: found.map((i) => i.label), text: view.state.doc.toString() };
  }

  afterEach(() => {
    for (const v of views.splice(0)) v.destroy();
    vi.clearAllMocks();
    useProject.setState({ project: null });
  });

  it("skips the inlay-hint request for a fully annotated function signature", async () => {
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [] });
    const view = mount("def f(x: int) -> int:\n    pass\n", "f(");
    expect(await pythonTypeHintIntentions(view, new AbortController().signal)).toEqual([]);
    expect(ipc.lspInlayHints).not.toHaveBeenCalled();
  });

  it("still asks for a signature missing its return annotation or with a defaulted parameter", async () => {
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [] });
    ipc.lspHover.mockResolvedValue(hover("(parameter) host: str"));
    const missingReturn = mount("def f(x: int):\n    pass\n", "f(");
    expect(await pythonTypeHintIntentions(missingReturn, new AbortController().signal)).toEqual([]);
    expect(ipc.lspInlayHints).toHaveBeenCalledTimes(1);
    const defaulted = mount('def f(host="h") -> int:\n    pass\n', "f(");
    expect((await pythonTypeHintIntentions(defaulted, new AbortController().signal)).map((i) => i.label)).toEqual([
      "Add type hints for function 'f'",
    ]);
    expect(ipc.lspInlayHints).toHaveBeenCalledTimes(2);
  });

  it("inserts a variable's hint with its import edit", async () => {
    ipc.lspInlayHints.mockResolvedValue({
      status: "ok",
      data: [
        hint(3, 9, ": Any", [
          [3, 9, ": Any"],
          [0, 0, "from typing import Any\n"],
        ]),
      ],
    });
    const view = mount("import os\n\ndef f():\n    chart = make()\n", "chart");
    // A local's annotation never runs, so no version lookup.
    expect(await run(view, "Add type annotation ': Any'")).toEqual({
      labels: ["Add type annotation ': Any'"],
      text: "from typing import Any\nimport os\n\ndef f():\n    chart: Any = make()\n",
    });
    expect(files.readFileLines).not.toHaveBeenCalled();
  });

  it("merges the return hint with hovered parameter types, once per import", async () => {
    files.readFileLines.mockResolvedValue(['requires-python = ">=3.10"']);
    useProject.setState({ project: { root: "/p" } } as never);
    ipc.lspInlayHints.mockResolvedValue({
      status: "ok",
      data: [hint(0, 29, "-> str | None", [[0, 29, " -> str | None"]])],
    });
    ipc.lspHover.mockImplementation(async (_id: number, _doc: number, pos: { col: number }) =>
      hover(pos.col < 20 ? "(parameter) host: str" : "(parameter) port: int"),
    );
    const view = mount('def connect(host="h", port=1):\n    return None\n', "connect");
    expect(await run(view, "Add type hints for function 'connect'")).toEqual({
      labels: ["Add return type annotation '-> str | None'", "Add type hints for function 'connect'"],
      text: 'def connect(host: str = "h", port: int = 1) -> str | None:\n    return None\n',
    });
  });

  it("declines 3.10 syntax in an evaluated annotation for an older or unknown Python", async () => {
    files.readFileLines.mockResolvedValue(['requires-python = ">=3.8"']);
    useProject.setState({ project: { root: "/p" } } as never);
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [hint(0, 5, ": str | None", [[0, 5, ": str | None"]])] });
    ipc.lspHover.mockResolvedValue(hover("(variable) maybe: str | None"));
    const old = await pythonTypeHintIntentions(mount("maybe = find()\n", "maybe"), new AbortController().signal);
    expect(old).toEqual([]);
    const future = mount("from __future__ import annotations\nmaybe = find()\n", "maybe");
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [hint(1, 5, ": str | None", [[1, 5, ": str | None"]])] });
    expect((await run(future, "Add type annotation ': str | None'")).text).toContain("maybe: str | None = find()");
  });

  it("only postpones annotation evaluation for an actual future import of annotations", async () => {
    files.readFileLines.mockResolvedValue(['requires-python = ">=3.8"']);
    useProject.setState({ project: { root: "/p" } } as never);
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [] });
    ipc.lspHover.mockResolvedValue(hover("(variable) maybe: str | None"));
    await Promise.all(
      [
        '"""\nfrom __future__ import annotations\n"""',
        "from __future__ import division as annotations",
        "from __future__ import division # annotations",
      ].map(async (prefix) => {
        const view = mount(`${prefix}\nmaybe = find()\n`, "maybe");
        expect(await pythonTypeHintIntentions(view, new AbortController().signal)).toEqual([]);
      }),
    );
    await Promise.all(
      ["from __future__ import (\n    annotations,\n)", "from __future__ import annotations; pass"].map(
        async (prefix) => {
          const view = mount(`${prefix}\nmaybe = find()\n`, "maybe");
          expect((await run(view, "Add type annotation ': str | None'")).text).toContain("maybe: str | None = find()");
        },
      ),
    );
  });

  it("falls back to hover for older servers returning hints without insertion edits", async () => {
    ipc.lspInlayHints.mockResolvedValue({
      status: "ok",
      data: [{ ...hint(0, 5, ": int", []), textEdits: undefined }],
    });
    ipc.lspHover.mockResolvedValue(hover("(variable) count: int"));
    const view = mount("count = 1\n", "count");
    expect((await run(view, "Add type annotation ': int'")).text).toEqual("count: int = 1\n");
  });

  it("reads requires-python from the file's workspace member and caches it per member", async () => {
    useProject.setState({
      project: {
        root: "/ws",
        workspace: { version: 1, name: "ws", projects: ["/ws", "/ws/py310", "/ws/py38"] },
      },
    } as never);
    files.readFileLines.mockImplementation(async (path: string) => {
      if (path === "/ws/pyproject.toml") return ['requires-python = ">=3.8"'];
      if (path === "/ws/py310/pyproject.toml") return ['requires-python = ">=3.10"'];
      if (path === "/ws/py38/pyproject.toml") return ['requires-python = ">=3.8"'];
      return null;
    });
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [hint(0, 5, ": str | None", [[0, 5, ": str | None"]])] });
    // The workspace root allows only 3.8; the member allows 3.10, so the pipe syntax is offered.
    const modern = mount("maybe = find()\n", "maybe", 0, "/ws/py310/a.py");
    expect((await run(modern, "Add type annotation ': str | None'")).text).toBe("maybe: str | None = find()\n");
    // A second file in the same member reuses the cached pyproject.toml read.
    const sibling = mount("maybe = find()\n", "maybe", 0, "/ws/py310/b.py");
    expect((await run(sibling, "Add type annotation ': str | None'")).text).toBe("maybe: str | None = find()\n");
    expect(files.readFileLines).toHaveBeenCalledWith("/ws/py310/pyproject.toml");
    expect(files.readFileLines).not.toHaveBeenCalledWith("/ws/pyproject.toml");
    expect(files.readFileLines).toHaveBeenCalledTimes(1);
    // A member that allows only 3.8 lacks the pipe syntax.
    const legacy = mount("maybe = find()\n", "maybe", 0, "/ws/py38/a.py");
    expect(await pythonTypeHintIntentions(legacy, new AbortController().signal)).toEqual([]);
    expect(files.readFileLines).toHaveBeenCalledTimes(2);
  });

  it("reuses hovered parameter types for the same document text", async () => {
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [] });
    ipc.lspHover.mockImplementation(async (_id: number, _doc: number, pos: { col: number }) =>
      hover(pos.col < 20 ? "(parameter) host: str" : "(parameter) port: int"),
    );
    const source = 'def connect(host="h", port=1):\n    return None\n';
    const view = mount(source, "connect");
    const first = await pythonTypeHintIntentions(view, new AbortController().signal);
    expect(first.map((i) => i.label)).toEqual(["Add type hints for function 'connect'"]);
    expect(ipc.lspHover).toHaveBeenCalledTimes(2);
    // Moving the caret within the same header keeps the Text snapshot, so the hover answers are reused.
    view.dispatch({ selection: { anchor: source.indexOf("port") } });
    expect(await run(view, "Add type hints for function 'connect'")).toEqual({
      labels: ["Add type hints for function 'connect'"],
      text: 'def connect(host: str = "h", port: int = 1):\n    return None\n',
    });
    expect(ipc.lspHover).toHaveBeenCalledTimes(2);
  });

  it("asks again after a while, as an edit in another file can change the type", async () => {
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [] });
    ipc.lspHover.mockResolvedValue(hover("(parameter) host: str"));
    const view = mount('def connect(host="h"):\n    return None\n', "connect");
    await pythonTypeHintIntentions(view, new AbortController().signal);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
    await pythonTypeHintIntentions(view, new AbortController().signal);
    now.mockRestore();
    expect(ipc.lspHover).toHaveBeenCalledTimes(2);
  });

  it("stops remaining parameter hovers when the signal aborts during the first one", async () => {
    const controller = new AbortController();
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [hint(0, 40, "-> str", [[0, 40, " -> str"]])] });
    ipc.lspHover.mockImplementation(async () => {
      controller.abort();
      return hover("(parameter) host: str");
    });
    const view = mount('def connect(host="h", port=1, retries=3):\n    return None\n', "connect");
    expect(await pythonTypeHintIntentions(view, controller.signal)).toEqual([]);
    expect(ipc.lspHover).toHaveBeenCalledTimes(1);
  });

  it("requests parameter hovers again after a document edit", async () => {
    ipc.lspInlayHints.mockResolvedValue({ status: "ok", data: [] });
    ipc.lspHover.mockImplementation(async (_id: number, _doc: number, pos: { col: number }) =>
      hover(pos.col < 20 ? "(parameter) host: str" : "(parameter) port: int"),
    );
    const source = 'def connect(host="h", port=1):\n    return None\n';
    const view = mount(source, "connect");
    const first = await pythonTypeHintIntentions(view, new AbortController().signal);
    expect(first.map((i) => i.label)).toEqual(["Add type hints for function 'connect'"]);
    expect(ipc.lspHover).toHaveBeenCalledTimes(2);
    // An edit produces a new Text snapshot: the cache does not carry over.
    view.dispatch({ changes: { from: source.length, insert: "# edited\n" } });
    const edited = await pythonTypeHintIntentions(view, new AbortController().signal);
    expect(edited.map((i) => i.label)).toEqual(["Add type hints for function 'connect'"]);
    expect(ipc.lspHover).toHaveBeenCalledTimes(4);
  });
});
