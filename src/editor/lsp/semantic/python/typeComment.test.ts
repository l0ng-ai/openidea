import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { useProject } from "@/platform/project";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { clearRequiresPythonCache } from "./pyproject";
import { pythonTypeCommentIntentions } from "./typeComment";
import "./index";

const files = vi.hoisted(() => ({ readFileLines: vi.fn() }));
vi.mock("../../files", async (orig) => ({ ...(await orig<typeof import("../../files")>()), ...files }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const views: EditorView[] = [];

const requirePython = (version: string) => {
  files.readFileLines.mockResolvedValue([`requires-python = ">=${version}"`]);
  clearRequiresPythonCache();
};

beforeEach(() => {
  useProject.setState({ project: { root: "/p" } } as never);
  requirePython("3.10");
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, ctx: Partial<EditorDocContext> = {}, stateReadOnly = false) {
  const parts = marked.split("¦");
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: anchor + (parts.length > 2 ? parts[1]!.length : 0) },
    extensions: [
      python,
      lspDoc.of({ doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false, ...ctx }),
      EditorState.readOnly.of(stateReadOnly),
    ],
  });
  const view = new EditorView({ state: completedSyntaxState(state) });
  views.push(view);
  return view;
}

const actionOf = async (view: EditorView, signal = new AbortController().signal) =>
  (await pythonTypeCommentIntentions(view, signal))[0];

/** The code after the action at `¦`, or null when it isn't offered. */
async function converted(marked: string, ctx: Partial<EditorDocContext> = {}): Promise<string | null> {
  const view = mount(marked, ctx);
  const action = await actionOf(view);
  if (!action) return null;
  void action.run();
  return view.state.sliceDoc();
}

describe("Convert to variable annotation in Python", () => {
  it.each([
    ["¦x = 1  # type: int\ny = 2\n", "x: int = 1\ny = 2\n"],
    ["x = ¦1 # type: int", "x: int = 1"],
    ["x=¦1#type:int", "x: int = 1"],
    ["x = 1 ¦ #  type:  int  ", "x: int = 1"],
    ["x = 1  # type: int¦", "x: int = 1"],
    ["x = 1  # ty¦pe: int\n", "x: int = 1\n"],
    ["x = 1¦\t# type: int\n", "x: int = 1\n"],
    ["a = 1; b = ¦2  # type: int\n", "a = 1; b: int = 2\n"],
    ["if a: b = ¦2  # type: int\n", "if a: b: int = 2\n"],
    ["x = ¦[\n    1,\n]  # type: list[int]\ny\n", "x: list[int] = [\n    1,\n]\ny\n"],
    ["x = [\n    1,\n]  # type: list¦[int]\n", "x: list[int] = [\n    1,\n]\n"],
    ["def f(self):\n  ¦  self.x.y = {}  # type: Dict[str, A]\n", "def f(self):\n    self.x.y: Dict[str, A] = {}\n"],
    ["def f():\n    x = ¦1  # type: int", "def f():\n    x: int = 1"],
    ["def f():\n    x = 1 ¦ # type: int", "def f():\n    x: int = 1"],
    ["def f():\n    x = 1  # type: int¦", "def f():\n    x: int = 1"],
    ["x = 1, ¦2  # type: tuple[int, int]\n", "x: tuple[int, int] = (1, 2)\n"],
  ])("converts %j", async (code, expected) => {
    expect(await converted(code)).toBe(expected);
  });

  it.each([
    "int | None",
    "a.b.C[int, str]",
    "Callable[..., None]",
    "Callable[[int], 'A']",
    "Literal[-1, True, 'a # b']",
    "Tuple[()]",
    "'A'",
  ])("takes the type %s", async (type) => {
    expect(await converted(`def f():\n    x = ¦y  # type: ${type}\n`)).toBe(`def f():\n    x: ${type} = y\n`);
  });

  it("keeps a comment after the type", async () => {
    expect(await converted("x = ¦1  # type: int  # the size\n")).toBe("x: int = 1  # the size\n");
    expect(await converted("x = ¦1  # type: int # type: ignore[a]\n")).toBe("x: int = 1  # type: ignore[a]\n");
  });

  it.each([
    "x = ¦1\n",
    "x = ¦1  # int\n",
    "x = ¦1\n# type: int\n",
    "x = 1\n# type:¦ int\n",
    "x = ¦1;  # type: int\n",
    "x = ¦[  # type: list[int]\n    1,\n]\n",
    "x = ¦1  # type: ignore\n",
    "x = ¦1  # type: ignore[assignment]\n",
    "x = ¦1  # type:\n",
    "x = ¦1  # type: the size\n",
    "x = ¦1  # type: int or None\n",
    "x = ¦1  # type: int, str\n",
    "x = ¦1  # type: int) + (str\n",
    "x = ¦1  # type: f(int)\n",
    "x = ¦1  # type: int/float\n",
    "x = ¦1  # type: read-only\n",
    "x = ¦1  # type: 5\n",
    "x = ¦1  # type: [int]\n",
    "x = ¦1  # type: List[int\n",
    "x: int = ¦1  # type: int\n",
    "x = y = ¦1  # type: int\n",
    "x, y = ¦z  # type: int, str\n",
    "x, = ¦z  # type: int\n",
    "(x) = ¦z  # type: int\n",
    "x[0] = ¦z  # type: int\n",
    "x += ¦1  # type: int\n",
    "x = ¦(1  # type: int\n",
    "for x in ¦y:  # type: int\n    pass\n",
    "y = 1  # type: int\n¦\n",
  ])("is not offered on %j", async (code) => {
    expect(await converted(code)).toBeNull();
  });

  it("isn't offered for a name declared global or nonlocal", async () => {
    expect(await converted("def f():\n    global x\n    x = ¦1  # type: int\n")).toBeNull();
    expect(await converted("def f():\n    global y\n    x = ¦1  # type: int\n")).toBe(
      "def f():\n    global y\n    x: int = 1\n",
    );
    expect(await converted("def f():\n    global y, \\\n        x\n    x = ¦1  # type: int\n")).toBeNull();
    expect(await converted("class A:\n    global x\n    x = ¦1  # type: int\n")).toBeNull();
  });

  it("isn't offered where the annotation would make a field", async () => {
    expect(await converted("@dataclass\nclass A:\n    x = ¦1  # type: int\n")).toBeNull();
    expect(await converted("class A(typing.NamedTuple):\n    x = ¦1  # type: int\n")).toBeNull();
    expect(await converted("class A(msgspec.Struct):\n    x = ¦1  # type: int\n")).toBeNull();
    expect(await converted("@attr.s\nclass A:\n    x = ¦attr.ib(type=int)  # type: int\n")).toBeNull();
    expect(await converted("class A(B):\n    x = ¦1  # type: int\n")).toBe("class A(B):\n    x: int = 1\n");
    expect(await converted("@attr.s\nclass A:\n    x = ¦attr.ib()  # type: int\n")).toBe(
      "@attr.s\nclass A:\n    x: int = attr.ib()\n",
    );
    expect(await converted("@dataclass\nclass A:\n    def f(self):\n        x = ¦1  # type: int\n")).toBe(
      "@dataclass\nclass A:\n    def f(self):\n        x: int = 1\n",
    );
  });

  describe("quotes a type that can't be evaluated there", () => {
    const annotationOf = async (before: string, type: string, ctx?: Partial<EditorDocContext>) => {
      const result = await converted(`${before}x = ¦y  # type: ${type}\n`, ctx);
      return result && result.slice(before.length + "x: ".length, -" = y\n".length);
    };

    it.each([
      ["", "A", '"A"'],
      ["", "List['A']", "\"List['A']\""],
      ["", 'List["A"]', "'List[\"A\"]'"],
      ["if TYPE_CHECKING:\n    from typing import List\n", "List[int]", '"List[int]"'],
      ["from typing import *\n", "List[int]", '"List[int]"'],
      ["import a.b\n", "b.C", '"b.C"'],
      ["import a as b\n", "a.C", '"a.C"'],
      ["a.b = A\n", "A", '"A"'],
      ["import os.path as p\n", "os.PathLike", '"os.PathLike"'],
      ["A: type\n", "A", '"A"'],
      ["import A\ndel A\n", "A", '"A"'],
      ["A = None\n", "A", '"A"'],
      ["import x\n", "x", '"x"'],
      ["try:\n    from a import A\nexcept ImportError:\n    pass\n", "A", '"A"'],
      ["try:\n    import a\nexcept ImportError:\n    a = None\n", "a.A", '"a.A"'],
      ["import hashlib\n", "hashlib._Hash", '"hashlib._Hash"'],
      ["", "int | 'A'", "\"int | 'A'\""],
      ["from a import A\n", "A[int]", '"A[int]"'],
      ["def f():\n    A = 1\n", "A", '"A"'],
    ])("after %j: %s", async (before, type, expected) => {
      expect(await annotationOf(before, type)).toBe(expected);
    });

    it.each([
      ["", "'A'"],
      ["from typing import (Any, List as L)\n", "L[Any]"],
      ["import a.b, c as d, e\n", "dict[a.b.C, dict[d.E, e.F]]"],
      ["import typing, typing_extensions as t\n", "typing.List[t.Any]"],
      ["from typing import List\nA = List[int]\n", "List[A]"],
      ["try:\n    from a import A\nexcept ImportError:\n    from b import A\n", "A"],
      ["@d\nclass A: pass\n", "A"],
      ["A = int; B = str\n", "dict[A, B]"],
      ["type A = int\n", "A"],
      ["from __future__ import annotations\n", "A"],
    ])("but not after %j: %s", async (before, type) => {
      expect(await annotationOf(before, type)).toBe(type);
    });

    it("when the project supports a Python that can't evaluate it", async () => {
      requirePython("3.9");
      expect(await annotationOf("", "int | None")).toBe('"int | None"');
      expect(await annotationOf("", "list[int]")).toBe("list[int]");
      requirePython("3.8");
      expect(await annotationOf("", "list[int]")).toBe('"list[int]"');
      files.readFileLines.mockResolvedValue(null);
      expect(await annotationOf("", "list[int]")).toBe('"list[int]"');
      expect(await annotationOf("", "int")).toBe("int");
      expect(await annotationOf("from __future__ import annotations\n", "list[int]")).toBe("list[int]");
    });

    it("but not when the project needs Python 3.14, which evaluates annotations on demand", async () => {
      requirePython("3.14");
      expect(await annotationOf("", "A")).toBe("A");
    });

    it("in a class, where a name with two underscores is mangled", async () => {
      expect(await converted("class __A: pass\nclass B:\n    x = ¦y  # type: __A\n")).toBe(
        'class __A: pass\nclass B:\n    x: "__A" = y\n',
      );
    });

    it("in a class inside a function, whose locals may hide the module's names", async () => {
      expect(await converted("from a import A\ndef f():\n    class B:\n        x = ¦y  # type: A\n")).toBe(
        'from a import A\ndef f():\n    class B:\n        x: "A" = y\n',
      );
    });

    it("but not in a stub", async () => {
      expect(await annotationOf("", "A", { path: "/p/m.pyi" })).toBe("A");
    });

    it("isn't offered when the type has both kinds of quotes", async () => {
      expect(await annotationOf("", "Dict['A', \"B\"]")).toBeNull();
    });

    it("in a class body, which sees its own names but not the class", async () => {
      expect(await converted("class A:\n    x = ¦None  # type: A\n")).toBe('class A:\n    x: "A" = None\n');
      expect(await converted("class A:\n    class B: pass\n    x = ¦None  # type: B\n")).toBe(
        "class A:\n    class B: pass\n    x: B = None\n",
      );
      expect(await converted("class A:\n    def list(self): pass\n    x = ¦y  # type: list\n")).toBe(
        'class A:\n    def list(self): pass\n    x: "list" = y\n',
      );
    });
  });

  it("isn't offered when the project supports a Python without variable annotations", async () => {
    requirePython("3.5");
    expect(await converted("def f():\n    x = ¦1  # type: int\n")).toBeNull();
    requirePython("3.6");
    expect(await converted("def f():\n    x = ¦1  # type: int\n")).toBe("def f():\n    x: int = 1\n");
  });

  it("needs an editable Python file and an empty selection", async () => {
    expect((await actionOf(mount("x = ¦1  # type: int\n")))?.label).toBe("Convert to variable annotation");
    expect(await actionOf(mount("x = ¦1  # type: int\n", { readOnly: true }))).toBeUndefined();
    expect(await actionOf(mount("x = ¦1  # type: int\n", {}, true))).toBeUndefined();
    expect(await actionOf(mount("x = ¦1  # type: int\n", { uiMode: "Ruby" }))).toBeUndefined();
    expect(await actionOf(mount("¦x = 1¦  # type: int\n"))).toBeUndefined();
  });

  it("does nothing when the comment is gone by the time it runs", async () => {
    const view = mount("x = ¦1  # type: int\n");
    const action = (await actionOf(view))!;
    view.dispatch({ changes: { from: 5, to: view.state.doc.length } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x = 1");
  });

  it("is registered with the Python intentions", async () => {
    const actions = await languageSemantics("python")!.asyncIntentions!(
      mount("x = ¦1  # type: int\n"),
      new AbortController().signal,
    );
    expect(actions.map((action) => action.id)).toContain("python.typeCommentToAnnotation");
  });

  it("offers nothing once the request is aborted", async () => {
    expect(await actionOf(mount("x = ¦1  # type: int\n"), AbortSignal.abort())).toBeUndefined();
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
    // The workspace root allows only 3.8; the member allows 3.10, so the pipe syntax needs no quotes.
    expect(await converted("x = ¦y  # type: int | None\n", { path: "/ws/py310/a.py" })).toBe("x: int | None = y\n");
    expect(await converted("x = ¦y  # type: int | None\n", { path: "/ws/py310/b.py" })).toBe("x: int | None = y\n");
    expect(files.readFileLines.mock.calls.filter(([p]) => p === "/ws/py310/pyproject.toml")).toHaveLength(1);
    expect(files.readFileLines).not.toHaveBeenCalledWith("/ws/pyproject.toml");
    // A member that allows only 3.8 quotes the pipe syntax.
    expect(await converted("x = ¦y  # type: int | None\n", { path: "/ws/py38/a.py" })).toBe('x: "int | None" = y\n');
    expect(files.readFileLines.mock.calls.filter(([p]) => p === "/ws/py38/pyproject.toml")).toHaveLength(1);
  });
});
