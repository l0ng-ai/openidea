import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { useI18n } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import zh from "@/platform/locales/text/zh.json";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonDocstringTypeIntentions } from "./docstringTypes";
import { clearRequiresPythonCache } from "./pyproject";
import "./index";

const files = vi.hoisted(() => ({ readFileLines: vi.fn() }));
vi.mock("../../files", async (orig) => ({ ...(await orig<typeof import("../../files")>()), ...files }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];
const initialI18n = useI18n.getState();

/** `null` is a project without `requires-python`. */
const requirePython = (version: string | null) => {
  files.readFileLines.mockResolvedValue(version ? [`requires-python = ">=${version}"`] : []);
  clearRequiresPythonCache();
};

beforeEach(() => {
  useProject.setState({ project: { root: "/p" } } as never);
  requirePython("3.10");
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useI18n.setState(initialI18n);
});

function mount(doc: string, marker = "f", ctxOverrides: Partial<EditorDocContext> = {}, stateReadOnly = false) {
  const declaration = doc.indexOf(`def ${marker}`);
  const markerAt = declaration >= 0 ? declaration + 4 : doc.indexOf(marker);
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      selection: { anchor: markerAt + Math.floor(marker.length / 2) },
      extensions: [python, lspDoc.of({ ...ctx, ...ctxOverrides }), EditorState.readOnly.of(stateReadOnly)],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

function actionOf(view: EditorView) {
  return pythonDocstringTypeIntentions(view)[0];
}

async function apply(view: EditorView): Promise<string> {
  const found = pythonDocstringTypeIntentions(view);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ id: "python.addTypesFromDocstring", label: "Add type hints from the docstring" });
  await found[0]!.run();
  return view.state.doc.toString();
}

async function converted(
  doc: string,
  marker = "f",
  ctxOverrides: Partial<EditorDocContext> = {},
): Promise<string | null> {
  const view = mount(doc, marker, ctxOverrides);
  const action = actionOf(view);
  if (!action) return null;
  await action.run();
  return view.state.doc.toString();
}

describe("Add type hints from the docstring", () => {
  it("copies reStructuredText types into the function signature", async () => {
    const doc = [
      "def area(width, height):",
      '    """Calculate the area.',
      "",
      "    :param width: The width.",
      "    :type width: float",
      "    :param height: The height.",
      "    :type height: float",
      "    :rtype: float",
      '    """',
      "    return width * height",
      "",
    ].join("\n");
    expect(await converted(doc, "area")).toBe(
      doc.replace("def area(width, height):", "def area(width: float, height: float) -> float:"),
    );
  });

  it.each(["param", "parameter", "arg", "argument", "key", "keyword"])(
    "reads an inline reStructuredText :%s TYPE NAME tag",
    async (tag) => {
      const doc = [
        "def f(width):",
        '    """',
        `    :${tag} float width: The width.`,
        "    :rtype: float",
        '    """',
        "",
      ].join("\n");
      expect(await apply(mount(doc))).toBe(doc.replace("def f(width):", "def f(width: float) -> float:"));
    },
  );

  it("copies Epytext types into the function signature", async () => {
    const doc = [
      "def area(width, height):",
      '    """',
      "    @type width: float",
      "    @param float height: The height.",
      "    @rtype: float",
      '    """',
      "",
    ].join("\n");
    expect(await apply(mount(doc, "area"))).toBe(
      doc.replace("def area(width, height):", "def area(width: float, height: float) -> float:"),
    );
  });

  it("copies Google Args and Returns types into the function signature", async () => {
    const doc = [
      "def area(width, height):",
      '    """Calculate the area.',
      "",
      "    Args:",
      "        width (float): The width.",
      "        height (float): The height.",
      "",
      "    Returns:",
      "        float: The area.",
      '    """',
      "",
    ].join("\n");
    expect(await apply(mount(doc, "area"))).toBe(
      doc.replace("def area(width, height):", "def area(width: float, height: float) -> float:"),
    );
  });

  it.each(["Args", "Arguments", "Parameters", "Params", "Keyword Args", "Keyword Arguments"])(
    "reads a Google %s section",
    async (section) => {
      const doc = [
        "def f(width):",
        '    """',
        `    ${section}:`,
        "        width (float): The width.",
        '    """',
        "",
      ].join("\n");
      expect(await apply(mount(doc))).toBe(doc.replace("def f(width):", "def f(width: float):"));
    },
  );

  it("reads Google optional types and named Return entries", async () => {
    const doc = [
      "def f(width):",
      '    """',
      "    Parameters:",
      "        width (list[int], optional): The items.",
      "",
      "    Return:",
      "        result (list[int]): The result.",
      '    """',
      "",
    ].join("\n");
    expect(await apply(mount(doc))).toBe(doc.replace("def f(width):", "def f(width: list[int]) -> list[int]:"));
  });

  it("copies NumPy Parameters and Returns types into the function signature", async () => {
    const doc = [
      "def area(width, height):",
      '    """Calculate the area.',
      "",
      "    Parameters",
      "    ----------",
      "    width : float",
      "        The width.",
      "    height : float",
      "        The height.",
      "",
      "    Returns",
      "    -------",
      "    float",
      "        The area.",
      '    """',
      "",
    ].join("\n");
    expect(await apply(mount(doc, "area"))).toBe(
      doc.replace("def area(width, height):", "def area(width: float, height: float) -> float:"),
    );
  });

  it("reads NumPy Other Parameters and optional entries, and does not take Yields for the return type", async () => {
    const doc = [
      "def gen(width, height):",
      '    """',
      "    Other Parameters",
      "    ----------------",
      "    height : float, optional",
      "        The height.",
      "",
      "    Yields",
      "    ------",
      "    result : int",
      "        The count.",
      '    """',
      "",
    ].join("\n");
    expect(await apply(mount(doc, "gen"))).toBe(
      doc.replace("def gen(width, height):", "def gen(width, height: float):"),
    );
  });

  it.each([
    [":type x: list[int]", "list[int]"],
    [":type x: int | None", "int | None"],
    [":type x: dict[str, int]", "dict[str, int]"],
    [":type x: tuple[()]", "tuple[()]"],
    [":type x: list['read-only']", "list['read-only']"],
    [":type x: tuple[int, ...]", "tuple[int, ...]"],
    [":type x: float , optional", "float"],
  ])("normalises the docstring type %s", async (line, type) => {
    const doc = ["def f(x):", '    """', `    ${line}`, '    """', ""].join("\n");
    expect(await apply(mount(doc))).toBe(doc.replace("def f(x):", `def f(x: ${type}):`));
  });

  it.each([
    ":type x: int, str",
    ":type x: int or None",
    ":type x: the width of the rectangle",
    ":type x: list[int",
    ":type x: list[int])",
    ":type x: a: b",
    ":type x:",
    ":type x: (int, str) -> bool",
    ":type x: int -> bool",
    ":type x: list[]",
    ":type x: int || str",
    ":type x: 2D",
    ":type x: class",
    ":type x: int()",
  ])("skips the implausible docstring type %j", async (line) => {
    const doc = ["def f(x):", '    """', `    ${line}`, '    """', ""].join("\n");
    expect(await converted(doc)).toBeNull();
  });

  it("skips self, starred and already annotated parameters", async () => {
    const doc = [
      "def f(self, x, y: int, z=1, *args, **kwargs) -> str:",
      '    """',
      "    :type self: object",
      "    :type x: str",
      "    :type y: float",
      "    :type z: int",
      "    :type args: tuple",
      "    :type kwargs: dict",
      "    :rtype: bool",
      '    """',
      "",
    ].join("\n");
    expect(await apply(mount(doc))).toBe(
      doc.replace(
        "def f(self, x, y: int, z=1, *args, **kwargs) -> str:",
        "def f(self, x: str, y: int, z: int = 1, *args, **kwargs) -> str:",
      ),
    );
  });

  it("skips a first cls parameter", async () => {
    const doc = 'def f(cls, x):\n    """:type cls: type\n    :type x: int"""\n';
    expect(await apply(mount(doc))).toBe(doc.replace("def f(cls, x):", "def f(cls, x: int):"));
  });

  it("puts spaces around = when adding a type to a defaulted parameter", async () => {
    const doc = [
      "def f(a=1, b = 2, c= 3, d =4):",
      '    """',
      "    :type a: int",
      "    :type b: int",
      "    :type c: int",
      "    :type d: int",
      '    """',
      "",
    ].join("\n");
    expect(await apply(mount(doc))).toBe(
      doc.replace("def f(a=1, b = 2, c= 3, d =4):", "def f(a: int = 1, b: int = 2, c: int = 3, d: int = 4):"),
    );
  });

  it("adds only the return type when parameters are already annotated", async () => {
    const doc = 'def f(x: int):\n    """:rtype: float"""\n';
    expect(await converted(doc)).toBe(doc.replace("def f(x: int):", "def f(x: int) -> float:"));
  });

  it("adds only a parameter when the return annotation exists", async () => {
    const doc = 'def f(x) -> int:\n    """:type x: float\n    :rtype: str"""\n';
    expect(await converted(doc)).toBe(doc.replace("def f(x) -> int:", "def f(x: float) -> int:"));
  });

  it("adds only a parameter when the docstring has no return type", async () => {
    const doc = 'def f(x):\n    """:type x: int"""\n';
    expect(await converted(doc)).toBe(doc.replace("def f(x):", "def f(x: int):"));
  });

  it("reads prefixed, single-quoted and triple-single-quoted docstrings", async () => {
    const raw = 'def f(x):\n    R""":type x: int"""\n';
    expect(await converted(raw)).toBe(raw.replace("def f(x):", "def f(x: int):"));
    const single = 'def f(x):\n    ":type x: int"\n';
    expect(await converted(single)).toBe(single.replace("def f(x):", "def f(x: int):"));
    const triple = "def f(x):\n    '''\n    @type x: int\n    '''\n";
    expect(await converted(triple)).toBe(triple.replace("def f(x):", "def f(x: int):"));
  });

  it.each([
    "def f(x):\n    pass\n",
    'def f(x):\n    y = 1\n    """:type x: int"""\n',
    'def f(x):\n    b""":type x: int"""\n',
    'def f(x):\n    f""":type x: int"""\n',
    'def f(x):\n    (":type x: int")\n',
    'def f(x):\n    """Does something."""\n',
    'def f(x):\n    """:type other: int"""\n',
    'def f(x: int):\n    """:type x: float"""\n',
    'def f(x,:\n    """:type x: int"""\n',
  ])("is not offered for %j", async (doc) => {
    expect(await converted(doc)).toBeNull();
  });

  it("needs an editable Python document with an empty selection on the function name", async () => {
    const doc = 'def f(x):\n    """:type x: int"""\n';
    expect(await converted(doc, "f", { readOnly: true })).toBeNull();
    expect(await converted(doc, "f", { uiMode: "Ruby" })).toBeNull();
    expect(actionOf(mount(doc, "f", {}, true))).toBeUndefined();
    expect(actionOf(mount('def f(value):\n    """:type value: int"""\n', "value"))).toBeUndefined();
    const view = mount(doc);
    const at = view.state.doc.line(1).text.lastIndexOf("f");
    view.dispatch({ selection: { anchor: at, head: at + 1 } });
    expect(actionOf(view)).toBeUndefined();
  });

  it("does nothing when the docstring is gone by the time it runs", async () => {
    const view = mount('def f(x):\n    """:type x: int"""\n');
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "def f(x): pass\n" } });
    await action.run();
    expect(view.state.doc.toString()).toBe("def f(x): pass\n");
  });

  const typed = (type: string) => `"""\n        :type x: ${type}\n        :rtype: ${type}\n        """`;

  it.each([
    ["its own class", "class A:\n    def f(self, x):\n        DOC\n", "A", '"A"'],
    ["its own class in a union", "class A:\n    def f(self, x):\n        DOC\n", "A | None", '"A | None"'],
    ["its own class, already in quotes", "class A:\n    def f(self, x):\n        DOC\n", "'A'", "'A'"],
    ["a built-in class", "def f(x):\n        DOC\n", "type[ValueError]", "type[ValueError]"],
    ["quotes in a union", "class A:\n    def f(self, x):\n        DOC\n", "'A' | None", "\"'A' | None\""],
    ["a class below", "def f(x):\n        DOC\nclass A: pass\n", "list[A]", '"list[A]"'],
    ["an import for type checkers", "if TYPE_CHECKING:\n    from a import A\ndef f(x):\n        DOC\n", "A", '"A"'],
    ["a name that isn't imported", "def f(x):\n        DOC\n", "Callable[[int], 'A']", "\"Callable[[int], 'A']\""],
    ["a class below in a function", "def g():\n    def f(x):\n        DOC\n    class A: pass\n", "A", '"A"'],
    [
      "a method named like the type",
      "class A:\n    def list(self): pass\n    def f(self, x):\n        DOC\n",
      "list[int]",
      '"list[int]"',
    ],
    ["a class above", "class A: pass\ndef f(x):\n        DOC\n", "A", "A"],
    [
      "an import",
      "from typing import Callable\ndef f(x):\n        DOC\n",
      "Callable[[int], 'A']",
      "Callable[[int], 'A']",
    ],
    ["a decorated function", "import a\n@a.b\ndef f(x):\n        DOC\n", "a.B", "a.B"],
    ["a class above in a function", "def g():\n    class A: pass\n    def f(x):\n        DOC\n", "A", "A"],
    ["a function named like the type", "from datetime import date as f\ndef f(x):\n        DOC\n", "f", "f"],
    ["the future import", "from __future__ import annotations\nclass A:\n    def f(self, x):\n        DOC\n", "A", "A"],
  ])("puts a type in quotes only where Python can't evaluate it: %s", async (_, code, type, expected) => {
    const doc = code.replace("DOC", typed(type));
    const at = doc.indexOf("def f(") + 4;
    const header = doc.slice(at, doc.indexOf("):", at) + 2);
    expect(await converted(doc, "f(")).toBe(
      doc.slice(0, at) + header.replace("x):", `x: ${expected}) -> ${expected}:`) + doc.slice(at + header.length),
    );
  });

  it("puts a type in quotes when its syntax is newer than the project's Python", async () => {
    const doc = 'def f(x, y):\n    """:type x: int | None\n    :type y: list[int]"""\n';
    const header = (x: string, y: string) => doc.replace("f(x, y)", `f(x: ${x}, y: ${y})`);
    expect(await converted(doc)).toBe(header("int | None", "list[int]"));
    requirePython("3.9");
    expect(await converted(doc.replace("int | None", "'int | None'"))).toContain("f(x: 'int | None', y: list[int])");
    expect(await converted(doc)).toBe(header('"int | None"', "list[int]"));
    requirePython("3.8");
    expect(await converted(doc)).toBe(header('"int | None"', '"list[int]"'));
    requirePython(null);
    expect(await converted(doc)).toBe(header("int | None", "list[int]"));
  });

  it("needs no quotes in Python 3.14 and in stubs, which evaluate no annotations", async () => {
    const doc = 'class A:\n    def f(self, x):\n        """:type x: A"""\n';
    const bare = doc.replace("x):", "x: A):");
    expect(await converted(doc, "f(", { path: "/p/m.pyi" })).toBe(bare);
    requirePython("3.14");
    expect(await converted(doc, "f(")).toBe(bare);
  });

  it("types the function it was called on when the caret moves meanwhile", async () => {
    const doc = 'def f(x):\n    """:type x: int"""\ndef g(x):\n    """:type x: str"""\n';
    const view = mount(doc);
    const done = actionOf(view)!.run();
    view.dispatch({ selection: { anchor: doc.indexOf("g(") } });
    await done;
    expect(view.state.doc.toString()).toBe(doc.replace("f(x)", "f(x: int)"));
  });

  it("adds the other types when one is invalid", async () => {
    const doc = 'def f(x, y):\n    """:type x: (int) -> str\n    :type y: int"""\n';
    expect(await converted(doc)).toBe(doc.replace("f(x, y)", "f(x, y: int)"));
  });

  it("is registered among Python semantic intentions", () => {
    const view = mount('def f(x):\n    """:type x: int"""\n');
    expect(languageSemantics("python")!.intentions!(view).map((intention) => intention.id)).toContain(
      "python.addTypesFromDocstring",
    );
  });

  it("translates the intention label through the active source-text catalog", () => {
    useI18n.setState({ locale: "zh", texts: zh });
    const found = pythonDocstringTypeIntentions(mount('def f(x):\n    """:type x: int"""\n'));
    expect(found[0]!.label).toBe(zh["Add type hints from the docstring"]);
  });
});
