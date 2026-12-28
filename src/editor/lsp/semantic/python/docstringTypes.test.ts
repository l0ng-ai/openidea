import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { useI18n } from "@/platform/i18n";
import zh from "@/platform/locales/text/zh.json";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonDocstringTypeIntentions } from "./docstringTypes";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];
const initialI18n = useI18n.getState();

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

function apply(view: EditorView): string {
  const found = pythonDocstringTypeIntentions(view);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ id: "python.addTypesFromDocstring", label: "Add type hints from the docstring" });
  found[0]!.run();
  return view.state.doc.toString();
}

function converted(doc: string, marker = "f", ctxOverrides: Partial<EditorDocContext> = {}): string | null {
  const view = mount(doc, marker, ctxOverrides);
  const action = actionOf(view);
  if (!action) return null;
  action.run();
  return view.state.doc.toString();
}

describe("Add type hints from the docstring", () => {
  it("copies reStructuredText types into the function signature", () => {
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
    expect(converted(doc, "area")).toBe(
      doc.replace("def area(width, height):", "def area(width: float, height: float) -> float:"),
    );
  });

  it.each(["param", "parameter", "arg", "argument", "key", "keyword"])(
    "reads an inline reStructuredText :%s TYPE NAME tag",
    (tag) => {
      const doc = [
        "def f(width):",
        '    """',
        `    :${tag} float width: The width.`,
        "    :rtype: float",
        '    """',
        "",
      ].join("\n");
      expect(apply(mount(doc))).toBe(doc.replace("def f(width):", "def f(width: float) -> float:"));
    },
  );

  it("copies Epytext types into the function signature", () => {
    const doc = [
      "def area(width, height):",
      '    """',
      "    @type width: float",
      "    @param float height: The height.",
      "    @rtype: float",
      '    """',
      "",
    ].join("\n");
    expect(apply(mount(doc, "area"))).toBe(
      doc.replace("def area(width, height):", "def area(width: float, height: float) -> float:"),
    );
  });

  it("copies Google Args and Returns types into the function signature", () => {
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
    expect(apply(mount(doc, "area"))).toBe(
      doc.replace("def area(width, height):", "def area(width: float, height: float) -> float:"),
    );
  });

  it.each(["Args", "Arguments", "Parameters", "Params", "Keyword Args", "Keyword Arguments"])(
    "reads a Google %s section",
    (section) => {
      const doc = [
        "def f(width):",
        '    """',
        `    ${section}:`,
        "        width (float): The width.",
        '    """',
        "",
      ].join("\n");
      expect(apply(mount(doc))).toBe(doc.replace("def f(width):", "def f(width: float):"));
    },
  );

  it("reads Google optional types and named Return entries", () => {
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
    expect(apply(mount(doc))).toBe(doc.replace("def f(width):", "def f(width: list[int]) -> list[int]:"));
  });

  it("copies NumPy Parameters and Returns types into the function signature", () => {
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
    expect(apply(mount(doc, "area"))).toBe(
      doc.replace("def area(width, height):", "def area(width: float, height: float) -> float:"),
    );
  });

  it("reads NumPy Other Parameters and optional entries, and does not take Yields for the return type", () => {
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
    expect(apply(mount(doc, "gen"))).toBe(doc.replace("def gen(width, height):", "def gen(width, height: float):"));
  });

  it.each([
    [":type x: list[int]", "list[int]"],
    [":type x: int | None", "int | None"],
    [":type x: dict[str, int]", "dict[str, int]"],
    [":type x: Callable[[int], 'A']", "Callable[[int], 'A']"],
    [":type x: Tuple[()]", "Tuple[()]"],
    [":type x: tuple[int, ...]", "tuple[int, ...]"],
    [":type x: float , optional", "float"],
  ])("normalises the docstring type %s", (line, type) => {
    const doc = ["def f(x):", '    """', `    ${line}`, '    """', ""].join("\n");
    expect(apply(mount(doc))).toBe(doc.replace("def f(x):", `def f(x: ${type}):`));
  });

  it.each([
    ":type x: int, str",
    ":type x: int or None",
    ":type x: the width of the rectangle",
    ":type x: list[int",
    ":type x: list[int])",
    ":type x: a: b",
    ":type x:",
  ])("skips the implausible docstring type %j", (line) => {
    const doc = ["def f(x):", '    """', `    ${line}`, '    """', ""].join("\n");
    expect(converted(doc)).toBeNull();
  });

  it("skips self, starred and already annotated parameters", () => {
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
    expect(apply(mount(doc))).toBe(
      doc.replace(
        "def f(self, x, y: int, z=1, *args, **kwargs) -> str:",
        "def f(self, x: str, y: int, z: int = 1, *args, **kwargs) -> str:",
      ),
    );
  });

  it("skips a first cls parameter", () => {
    const doc = 'def f(cls, x):\n    """:type cls: type\n    :type x: int"""\n';
    expect(apply(mount(doc))).toBe(doc.replace("def f(cls, x):", "def f(cls, x: int):"));
  });

  it("puts spaces around = when adding a type to a defaulted parameter", () => {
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
    expect(apply(mount(doc))).toBe(
      doc.replace("def f(a=1, b = 2, c= 3, d =4):", "def f(a: int = 1, b: int = 2, c: int = 3, d: int = 4):"),
    );
  });

  it("adds only the return type when parameters are already annotated", () => {
    const doc = 'def f(x: int):\n    """:rtype: float"""\n';
    expect(converted(doc)).toBe(doc.replace("def f(x: int):", "def f(x: int) -> float:"));
  });

  it("adds only a parameter when the return annotation exists", () => {
    const doc = 'def f(x) -> int:\n    """:type x: float\n    :rtype: str"""\n';
    expect(converted(doc)).toBe(doc.replace("def f(x) -> int:", "def f(x: float) -> int:"));
  });

  it("adds only a parameter when the docstring has no return type", () => {
    const doc = 'def f(x):\n    """:type x: int"""\n';
    expect(converted(doc)).toBe(doc.replace("def f(x):", "def f(x: int):"));
  });

  it("reads prefixed, single-quoted and triple-single-quoted docstrings", () => {
    const raw = 'def f(x):\n    R""":type x: int"""\n';
    expect(converted(raw)).toBe(raw.replace("def f(x):", "def f(x: int):"));
    const single = 'def f(x):\n    ":type x: int"\n';
    expect(converted(single)).toBe(single.replace("def f(x):", "def f(x: int):"));
    const triple = "def f(x):\n    '''\n    @type x: int\n    '''\n";
    expect(converted(triple)).toBe(triple.replace("def f(x):", "def f(x: int):"));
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
  ])("is not offered for %j", (doc) => {
    expect(converted(doc)).toBeNull();
  });

  it("needs an editable Python document with an empty selection on the function name", () => {
    const doc = 'def f(x):\n    """:type x: int"""\n';
    expect(converted(doc, "f", { readOnly: true })).toBeNull();
    expect(converted(doc, "f", { uiMode: "Ruby" })).toBeNull();
    expect(actionOf(mount(doc, "f", {}, true))).toBeUndefined();
    expect(actionOf(mount('def f(value):\n    """:type value: int"""\n', "value"))).toBeUndefined();
    const view = mount(doc);
    const at = view.state.doc.line(1).text.lastIndexOf("f");
    view.dispatch({ selection: { anchor: at, head: at + 1 } });
    expect(actionOf(view)).toBeUndefined();
  });

  it("does nothing when the docstring is gone by the time it runs", () => {
    const view = mount('def f(x):\n    """:type x: int"""\n');
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "def f(x): pass\n" } });
    action.run();
    expect(view.state.doc.toString()).toBe("def f(x): pass\n");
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
