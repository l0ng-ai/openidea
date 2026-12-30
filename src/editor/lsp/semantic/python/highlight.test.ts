import "./index";
import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { pythonSyntaxRanges, pythonFallbackRanges, pythonSymbolKinds, pythonRangesIn } from "./highlight";
import { languageSemantics, rainbowIndex, semanticRanges } from "../index";
import type { SemanticRange } from "../languages";

async function parse(source: string) {
  const support = await loadSupport(findLanguageDescription("Python", "demo.py")!);
  const state = EditorState.create({ doc: source, extensions: [support!] });
  return { doc: state.doc, tree: completedSyntaxTree(state) };
}

describe("Python PyCharm categories", () => {
  it.each(["async def ():\n    ", "def ():\n    ", "class :\n    "])(
    "does not color zero-width recovery nodes in %j",
    async (source) => {
      const { tree, doc } = await parse(source);
      const windowed = pythonRangesIn(tree, doc, [{ from: 0, to: doc.length }]);
      const ranges = [
        ...pythonSyntaxRanges(tree, doc),
        ...pythonFallbackRanges(tree, doc),
        ...windowed.syntax,
        ...windowed.fallback,
      ];
      expect(ranges.filter((range) => range.from >= range.to)).toEqual([]);
    },
  );

  it("uses the completed tree when initial parsing exceeds its time budget", async () => {
    await parse("");
    // Exceed the initial 20 ms parse budget, but stay within ensureSyntaxTree's budget.
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 25));
    try {
      const state = await parse("def f(self):\n    value = b'bytes'\n    self.run(whatever=1)\n");
      expect(state.tree.length).toBe(state.doc.length);
      const styles = pythonSyntaxRanges(state.tree, state.doc).map((r) => [
        state.doc.sliceString(r.from, r.to),
        r.className,
      ]);
      expect(styles).toContainEqual(["whatever", "cm-sem-python-keyword-arg"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("distinguishes definitions, nested definitions, docstrings, self, bytes and keyword arguments", async () => {
    const state = await parse(`"""module doc"""
def outer(x):
    """function doc"""
    def nested(y):
        return y
    nested(x)
class Foo:
    """class doc"""
    def __init__(self):
        value = b"bytes\\n"
        self.run(whatever=1)
        print(self.__doc__)
`);
    const ranges = pythonSyntaxRanges(state.tree, state.doc);
    const styles = ranges.map((r) => [state.doc.sliceString(r.from, r.to), r.className]);
    expect(styles).toContainEqual(["outer", "cm-sem-python-definition"]);
    expect(styles).toContainEqual(["nested", "cm-sem-python-nested"]);
    expect(styles).toContainEqual(["__init__", "cm-sem-python-predefined-definition"]);
    expect(styles).toContainEqual(["whatever", "cm-sem-python-keyword-arg"]);
    expect(styles).toContainEqual(["__doc__", "cm-sem-python-predefined-usage"]);
    expect(styles.filter(([, c]) => c === "cm-sem-python-docstring")).toHaveLength(3);
    expect(styles.filter(([, c]) => c === "cm-sem-self")).toHaveLength(3);
    expect(styles).toContainEqual(['b"bytes\\n"', "cm-sem-python-bytes"]);
    expect(styles).toContainEqual(["\\n", "cm-sem-python-escape"]);
  });

  it("does not treat a locally shadowed builtin as a library symbol", async () => {
    const state = await parse("def f(print):\n    print(1)\nlen([1])");
    const ranges = pythonFallbackRanges(state.tree, state.doc);
    const print = ranges.filter((r) => state.doc.sliceString(r.from, r.to) === "print");
    expect(print.map((r) => r.className)).toEqual(["cm-sem-parameter", "cm-sem-parameter"]);
    expect(ranges.find((r) => state.doc.sliceString(r.from, r.to) === "len")?.className).toContain(
      "cm-sem-python-builtin",
    );
  });

  it("marks unused parameters and highlights type and f-string keywords", async () => {
    const state = await parse(`type Alias = list[int]
s = f"value={1}"
def used(x):
    return x
def unused(param):
    return 1
def skipped(self, _hidden):
    return 1
`);
    const tree = state.tree;
    const kinds = pythonSymbolKinds(tree, state.doc);
    const kindOf = (name: string) =>
      [...kinds]
        .filter(([range]) => {
          const [from, to] = range.split(":").map(Number);
          return state.doc.sliceString(from!, to!) === name;
        })
        .map(([, kind]) => kind);
    expect(kindOf("param")).toEqual(["unusedParameter"]);
    expect(kindOf("x")).toEqual(["parameter", "parameter"]);
    expect(kindOf("self")).toEqual(["parameter"]);
    expect(kindOf("_hidden")).toEqual(["parameter"]);

    // Signatures dictated elsewhere: stubs, abstract / overloaded methods, dunders, overrides.
    const stubs = await parse(`from abc import abstractmethod
class Plain:
    def method(self, unused_a):
        return 1
    def stub(self, stub_a):
        """Doc."""
        ...
    def todo(self, todo_a):
        raise NotImplementedError
    def nothing(self, pass_a): pass
    @abstractmethod
    def abstract(self, abstract_a):
        return 1
    def __exit__(self, exc_type, exc, tb):
        return None
class Child(Plain):
    def method(self, override_a):
        return 2
`);
    const stubKinds = pythonSymbolKinds(stubs.tree, stubs.doc);
    const stubKindOf = (name: string) =>
      [...stubKinds]
        .filter(([range]) => {
          const [from, to] = range.split(":").map(Number);
          return stubs.doc.sliceString(from!, to!) === name;
        })
        .map(([, kind]) => kind);
    expect(stubKindOf("unused_a")).toEqual(["unusedParameter"]);
    for (const name of ["stub_a", "todo_a", "pass_a", "abstract_a", "exc_type", "tb", "override_a"])
      expect(stubKindOf(name), name).toEqual(["parameter"]);

    const ranges = pythonSyntaxRanges(tree, state.doc, kinds);
    const styles = ranges.map((r) => [state.doc.sliceString(r.from, r.to), r.className]);
    expect(styles).toContainEqual(["param", "cm-sem-parameter cm-sem-unused"]);
    expect(styles).toContainEqual(["type", "cm-sem-keyword"]);
    const fstring = ranges.filter((r) => r.className === "cm-sem-python-fstring");
    expect(fstring.length).toBeGreaterThan(0);
    expect(fstring.some((r) => state.doc.sliceString(r.from, r.to).includes("value="))).toBe(true);
  });

  it("lets server classification override the local builtin guess", async () => {
    const state = await parse("print(1)");
    const ranges = semanticRanges(
      state.doc,
      { tokenTypes: ["variable"], tokenModifiers: [], data: [0, 0, 5, 0, 0] },
      false,
      "python",
      state.tree,
    );
    expect(ranges.some((r) => r.className.includes("python-builtin"))).toBe(false);
  });

  it("keeps calls yellow when Pyrefly omits declaration modifiers", async () => {
    const state = await parse("def outer(x):\n    outer(x)");
    const result = semanticRanges(
      state.doc,
      {
        tokenTypes: ["function"],
        tokenModifiers: [],
        data: [0, 4, 5, 0, 0, 1, 4, 5, 0, 0],
      },
      false,
      "python",
      state.tree,
    );
    expect(result.filter((r) => state.doc.sliceString(r.from, r.to) === "outer").map((r) => r.className)).toEqual([
      "cm-sem-python-definition",
      "cm-sem-function",
    ]);
  });

  it("does not misclassify ordinary strings, later expressions, bytes or f strings as docstrings", async () => {
    const state = await parse(
      'x = "ordinary"\n"later"\ndef f():\n    b"bytes"\n    "later"\ndef g():\n    f"format {x}"',
    );
    expect(pythonSyntaxRanges(state.tree, state.doc).some((r) => r.className === "cm-sem-python-docstring")).toBe(
      false,
    );
  });

  it("honours Pyrefly selfParameter modifiers without applying rainbow colours", async () => {
    const state = await parse("self arg");
    const result = semanticRanges(
      state.doc,
      {
        tokenTypes: ["parameter"],
        tokenModifiers: ["selfParameter"],
        data: [0, 0, 4, 0, 1, 0, 5, 3, 0, 0],
      },
      true,
      "python",
    );
    expect(result[0]?.className).toBe("cm-sem-parameter cm-sem-self");
    expect(result[1]?.className).toContain("cm-sem-rainbow-");
  });

  it("classifies Python variables, attributes, properties, constants and type parameters", async () => {
    const state = await parse(`MAX_SIZE: Final = 10
name = "x"
T = TypeVar("T")
type Alias[U] = list[U]

class Box[T]:
    count = 0
    ICON: Final = "box"

    def __init__(self, value: T):
        self.value = value
        local = 1
        self.count
        self.value
        self.size

    @property
    def size(self) -> T:
        return self.value

    def read(self) -> T:
        return Box.count + Box.ICON
`);
    const tree = state.tree;
    const kinds = pythonSymbolKinds(tree, state.doc);
    const kindOf = (name: string) =>
      [...kinds]
        .filter(([range]) => {
          const [from, to] = range.split(":").map(Number);
          return state.doc.sliceString(from!, to!) === name;
        })
        .map(([, kind]) => kind);
    expect(kindOf("local")).toEqual(["localVariable"]);
    expect(kindOf("name")).toEqual(["globalVariable"]);
    expect(kindOf("MAX_SIZE")).toEqual(["constant"]);
    expect(kindOf("value")).toContain("instanceAttribute");
    expect(kindOf("count")).toContain("classAttribute");
    expect(kindOf("ICON")).toContain("constant");
    expect(kindOf("size")).toContain("property");
    expect(kindOf("T")).toEqual(expect.arrayContaining(["typeParameter"]));
    expect(kindOf("U")).toEqual(["typeParameter", "typeParameter"]);

    const syntax = pythonSyntaxRanges(tree, state.doc, kinds);
    const syntaxClass = (name: string) =>
      syntax.filter((range) => state.doc.sliceString(range.from, range.to) === name).map((range) => range.className);
    expect(syntaxClass("size")).toContain("cm-sem-property cm-sem-python-property");
    expect(syntaxClass("T")).toContain("cm-sem-typeParameter cm-sem-python-type-parameter");
  });

  it("keeps Pyrefly tokens but applies the finer Python category", async () => {
    const state = await parse("MAX_SIZE: Final = 10\ndef f(x):\n    local = x\n    return local");
    const result = semanticRanges(
      state.doc,
      {
        tokenTypes: ["variable"],
        tokenModifiers: [],
        data: [0, 0, 8, 0, 0, 2, 4, 5, 0, 1, 3, 11, 5, 0, 2],
      },
      true,
      "python",
      state.tree,
    );
    const classOf = (name: string) =>
      result.filter((range) => state.doc.sliceString(range.from, range.to) === name).map((range) => range.className);
    expect(classOf("MAX_SIZE")).toEqual(["cm-sem-constant cm-sem-python-constant"]);
    expect(classOf("local")[0]).toContain("cm-sem-variable cm-sem-python-local-variable cm-sem-rainbow-");
    expect(classOf("local")[1]).toContain("cm-sem-python-local-variable");
    expect(classOf("MAX_SIZE")[0]).not.toContain("cm-sem-rainbow-");
  });
});

describe("Python docstring markup formats", () => {
  async function markup(format: string, source: string) {
    const state = await parse(source);
    return pythonSyntaxRanges(state.tree, state.doc, undefined, format)
      .filter((r) => r.className.startsWith("cm-sem-python-docstring-"))
      .map((r) => [state.doc.sliceString(r.from, r.to), r.className]);
  }

  it("highlights reStructuredText fields and directives", async () => {
    const styles = await markup(
      "rest",
      `"""Load things.

:param x: name to load
:returns: loaded value
.. note:: results are cached
"""`,
    );
    expect(styles).toContainEqual(["param", "cm-sem-python-docstring-tag"]);
    expect(styles).toContainEqual(["x", "cm-sem-python-docstring-keyword"]);
    expect(styles).toContainEqual(["returns", "cm-sem-python-docstring-tag"]);
    expect(styles).toContainEqual(["note::", "cm-sem-python-docstring-tag"]);
  });

  it("highlights Epytext fields", async () => {
    const styles = await markup(
      "epytext",
      `"""Load things.

@param x: name to load
@type x: str
@return: loaded value
"""`,
    );
    expect(styles).toContainEqual(["param", "cm-sem-python-docstring-tag"]);
    expect(styles).toContainEqual(["x", "cm-sem-python-docstring-keyword"]);
    expect(styles).toContainEqual(["type", "cm-sem-python-docstring-tag"]);
    expect(styles).toContainEqual(["return", "cm-sem-python-docstring-tag"]);
  });

  it("highlights Google sections and entries", async () => {
    const styles = await markup(
      "google",
      `"""Load things.

Args:
    x (int): first
    y: second

Returns:
    Nothing.
"""`,
    );
    expect(styles).toContainEqual(["Args", "cm-sem-python-docstring-tag"]);
    expect(styles).toContainEqual(["x", "cm-sem-python-docstring-keyword"]);
    expect(styles).toContainEqual(["y", "cm-sem-python-docstring-keyword"]);
    expect(styles).toContainEqual(["Returns", "cm-sem-python-docstring-tag"]);
  });

  it("highlights NumPy sections and entries", async () => {
    const styles = await markup(
      "numpy",
      `"""Load things.

Parameters
----------
x : int
    name to load

Returns
-------
str
    loaded value.
"""`,
    );
    expect(styles).toContainEqual(["Parameters", "cm-sem-python-docstring-tag"]);
    expect(styles).toContainEqual(["x", "cm-sem-python-docstring-keyword"]);
    expect(styles).toContainEqual(["Returns", "cm-sem-python-docstring-tag"]);
  });

  it("leaves docstrings unmarked when the format is plain", async () => {
    const styles = await markup(
      "plain",
      `"""Load things.

:param x: name to load
"""`,
    );
    expect(styles).toEqual([]);
  });

  it.each(["rest", "epytext"])("highlights %s fields on the opening line in UTF-16 coordinates", async (format) => {
    const marker = format === "rest" ? ":" : "@";
    const source = `# 😀\ndef f():\n    r"""${marker}param 名称: 😀 description"""\n`;
    const state = await parse(source);
    const ranges = pythonSyntaxRanges(state.tree, state.doc, undefined, format);
    for (const [value, suffix] of [
      ["param", "tag"],
      ["名称", "keyword"],
    ]) {
      const from = source.indexOf(value!);
      expect(ranges).toContainEqual({
        from,
        to: from + value!.length,
        className: `cm-sem-python-docstring-${suffix}`,
        source: "syntax",
      });
    }
  });

  it.each(["b", "br", "rb", "B", "Rb", "f", "fr", "rf"])("never marks %s strings as docstrings", async (prefix) => {
    expect(await markup("rest", `${prefix}"""Description.\n:param x: value\n"""`)).toEqual([]);
  });

  it("restricts markup to the first statement of modules, classes and functions", async () => {
    const source = `# 😀 module\n"""Description.\n:param module: value\n"""
class C:
    # comment
    """Description.
    :param cls: value
    """
    def f(self):
        """Description.
        :param func: value
        """
        value = """Description.
        :param assigned: value
        """
        """Description.
        :param later: value
        """
if True:
    """Description.
    :param conditional: value
    """
`;
    const styles = await markup("rest", source);
    expect(styles.filter(([, c]) => c?.endsWith("-keyword")).map(([value]) => value)).toEqual([
      "module",
      "cls",
      "func",
    ]);
  });

  it("requires indented content after a Google section heading", async () => {
    expect(await markup("google", '"""Description.\nArgs:\nNot a section.\nNotes:\n"""')).toEqual([]);
  });

  it.each([
    ["google", "Args:\n    𐐀名称 (int): value"],
    ["numpy", "Parameters\n----------\n𐐀名称 : int\n    value"],
  ])("keeps %s keyword ranges in UTF-16 for Unicode names", async (format, content) => {
    const source = `"""😀 Description.\n${content}\n"""`;
    const state = await parse(source);
    const from = source.indexOf("𐐀名称");
    expect(pythonSyntaxRanges(state.tree, state.doc, undefined, format)).toContainEqual({
      from,
      to: from + "𐐀名称".length,
      className: "cm-sem-python-docstring-keyword",
      source: "syntax",
    });
  });

  it.each(["rest", "epytext", "google", "numpy"])("handles long unfinished %s fields", async (format) => {
    const source = `"""Description.\n:param ${" ".repeat(2000)}unfinished\nArgs:\nParameters\n----------\nx${" ".repeat(2000)}unfinished\n"""`;
    expect(await markup(format, source)).not.toContainEqual(["unfinished", "cm-sem-python-docstring-keyword"]);
  });
});

const WINDOW_SOURCE = `"""Module doc.

:param module: ignored
"""
from typing import Final, TypeVar

MAX_COUNT: Final = 10
T = TypeVar("T")
type Alias[U] = list[U]


def top(a, b=1, *args, **kwargs):
    """Top docstring.

    Args:
        a: first
    """
    local = a + b + MAX_COUNT
    limit = T
    label = f"value {local}"
    raw = b"bytes\\n"
    items = [i * 2 for i in range(4)]
    fn = lambda x, y=local: x + y
    fn_label = fn.label
    with context() as handle:
        total = handle
    return helper(local) + len(items) + fn(1)


def helper(value):
    return value


class Box[T]:
    """Box docstring."""
    CACHE: Final = {}
    plain = 1

    def __init__(self, value):
        self.value = value
        self.size = len(value)

    @property
    def label(self) -> str:
        return str(self.value)

    def first(self) -> T:
        return self.value

    def read(self, key, unused_key):
        match key:
            case {"name": name}:
                return name
            case [first, *rest]:
                return first
            case _:
                return Box.CACHE

    @staticmethod
    def make(kind, flag):
        @decorated
        def inner(item):
            return item + kind
        return inner


def unused_all(unused_param):
    return 3
`;

function restricted(ranges: SemanticRange[], windows: ReadonlyArray<{ from: number; to: number }>) {
  return ranges.filter((range) => windows.some((w) => range.from <= w.to && range.to >= w.from));
}

describe("Python windowed parse-tree ranges", () => {
  it("counts a lambda's parameter as used when the lambda is a default value", async () => {
    const source = "def show(rows, star=lambda name: '*' + name, other=lambda left: 1):\n    return star(rows)\n";
    const { doc, tree } = await parse(source);
    const unused = (ranges: SemanticRange[]) =>
      ranges
        .filter((range) => range.className?.includes("cm-sem-unused"))
        .map((range) => doc.sliceString(range.from, range.to));
    expect(unused(pythonFallbackRanges(tree, doc))).toEqual(["other", "left"]);
    expect(unused(pythonRangesIn(tree, doc, [{ from: 0, to: doc.length }]).fallback)).toEqual(["other", "left"]);
  });

  it("matches the whole-document passes restricted to the windows", async () => {
    const { doc, tree } = await parse(WINDOW_SOURCE);
    const lines = WINDOW_SOURCE.split("\n");
    const lineOf = (needle: string) => {
      const index = lines.findIndex((line) => line.includes(needle));
      if (index < 0) throw new Error(`missing source line: ${needle}`);
      return index + 1;
    };
    const win = (start: string, end = start) => ({
      from: doc.line(lineOf(start)).from,
      to: doc.line(lineOf(end)).to,
    });
    const lineEdge = { from: doc.line(1).from, to: doc.line(1).to };
    const lastEdge = { from: doc.line(doc.lines).from, to: doc.line(doc.lines).to };
    const wholeDoc = { from: 0, to: doc.length };
    const windowSets: Array<Array<{ from: number; to: number }>> = [
      [lineEdge],
      [lastEdge],
      [wholeDoc],
      [win(":param module: ignored")],
      [win("from typing import", "T = TypeVar")],
      [win("MAX_COUNT: Final", "type Alias[U] = list[U]")],
      [win("top(a", "return helper(local)")],
      [win("local = a + b + MAX_COUNT", 'label = f"value {local}"')],
      [win("items = [", "return helper(local)")],
      [win("fn = lambda", "fn_label = fn.label")],
      [win("with context() as handle", "total = handle")],
      [win("class Box[T]:", "plain = 1")],
      [win("@property", "return str(self.value)")],
      [win("def first(self) -> T:", "return self.value")],
      [win("match key:", "return Box.CACHE")],
      [win("@staticmethod", "return inner")],
      [win("def unused_all", "return 3")],
      [win("def helper(value):", "return value"), win("return Box.CACHE")],
      [win('"""Module doc.', ":param module: ignored"), win("@property")],
    ];
    const rainbows: Array<((name: string) => string) | undefined> = [
      undefined,
      (name) => `cm-sem-rainbow-${rainbowIndex(name)}`,
    ];
    const symbols = pythonSymbolKinds(tree, doc);
    for (const format of ["rest", "epytext", "google", "numpy", "plain"]) {
      const wholeSyntax = pythonSyntaxRanges(tree, doc, symbols, format);
      for (const rainbow of rainbows) {
        const wholeFallback = pythonFallbackRanges(tree, doc, rainbow, symbols);
        for (const windows of windowSets) {
          const result = pythonRangesIn(tree, doc, windows, rainbow, format);
          expect(result.syntax, `${format} syntax ${JSON.stringify(windows)}`).toEqual(
            restricted(wholeSyntax, windows),
          );
          expect(result.fallback, `${format} fallback ${JSON.stringify(windows)}`).toEqual(
            restricted(wholeFallback, windows),
          );
        }
      }
    }
  });

  it("looks up the names of the whole file once for the windows of a tree", async () => {
    const classes = Array.from({ length: 50 }, (_, i) => [
      `class Shape${i}:`,
      "    @property",
      `    def area${i}(self): return self.size`,
      `    def grow(self, by): return by.area${i} + Shape${i}.SIZE`,
    ]);
    const { tree, doc } = await parse(classes.flat().join("\n") + "\n");
    const windows = Array.from({ length: 10 }, (_, i) => ({
      from: doc.line(i * 20 + 1).from,
      to: doc.line(i * 20 + 20).to,
    }));
    const name = doc.toString().indexOf("Shape0");
    const slice = vi.spyOn(doc, "sliceString");
    const reads = () => slice.mock.calls.filter(([from]) => from === name).length;
    const first = pythonRangesIn(tree, doc, [windows[1]!]);
    const once = reads();
    expect(once).toBeGreaterThan(0);
    const ranges = [first, ...windows.slice(2).map((w) => pythonRangesIn(tree, doc, [w]))];
    // `Shape0` is above all these windows: only the file-wide lookup reads it.
    expect(reads()).toBe(once);
    slice.mockRestore();
    const whole = pythonRangesIn(tree, doc, [{ from: windows[1]!.from, to: doc.length }]);
    expect(ranges.flatMap((r) => r.syntax)).toEqual(whole.syntax);
    expect(ranges.flatMap((r) => r.fallback)).toEqual(whole.fallback);
    // The next version of the text has its own names.
    const edited = await parse(doc.toString().replace("@property", "#roperty"));
    const kinds = (state: typeof edited) =>
      pythonRangesIn(state.tree, state.doc, [{ from: 0, to: state.doc.line(4).to }]).fallback.map((r) => r.className);
    expect(kinds(edited)).not.toEqual(kinds({ tree, doc }));
  });

  it("classifies self attributes the same in windows and whole-file passes", async () => {
    const source = `class Outer:
    x = 1

    def first(self):
        self.value = 1
        return self.value

    def second(self):
        self.size = 2
        return self.size

    def third(self):
        self.extra = 3
        return self.extra

    def read(self):
        total = self.x + self.missing
        return total

    class Inner:
        def setup(self):
            self.x = 2
            return self.x
`;
    const { doc, tree } = await parse(source);
    const lines = source.split("\n");
    const lineOf = (needle: string) => {
      const index = lines.findIndex((line) => line.includes(needle));
      if (index < 0) throw new Error(`missing source line: ${needle}`);
      return index + 1;
    };
    const win = (needle: string) => ({ from: doc.line(lineOf(needle)).from, to: doc.line(lineOf(needle)).to });
    const windows: Array<Array<{ from: number; to: number }>> = [
      [win("self.value = 1")],
      [win("self.size = 2")],
      [win("self.extra = 3")],
      [win("return self.value")],
      [win("return self.size")],
      [win("return self.extra")],
      [win("self.x + self.missing")],
      [win("self.x = 2")],
      [win("return self.x")],
      [win("class Outer:")],
      [win("self.value = 1"), win("return self.extra")],
      [{ from: 0, to: doc.length }],
    ];
    const wholeSyntax = pythonSyntaxRanges(tree, doc);
    const wholeFallback = pythonFallbackRanges(tree, doc);
    for (const windowSet of windows) {
      const result = pythonRangesIn(tree, doc, windowSet);
      expect(result.syntax, JSON.stringify(windowSet)).toEqual(restricted(wholeSyntax, windowSet));
      expect(result.fallback, JSON.stringify(windowSet)).toEqual(restricted(wholeFallback, windowSet));
    }
    const outerX = source.indexOf("self.x + self.missing") + "self.".length;
    const innerX = source.indexOf("return self.x") + "return self.".length;
    const classAt = (ranges: SemanticRange[], from: number) =>
      ranges.find((range) => range.from === from && range.to === from + 1)?.className;
    const outerRead = pythonRangesIn(tree, doc, [win("self.x + self.missing")]);
    expect(classAt(outerRead.fallback, outerX)).toBe("cm-sem-property cm-sem-python-class-attribute");
    const innerRead = pythonRangesIn(tree, doc, [win("return self.x")]);
    expect(classAt(innerRead.fallback, innerX)).toBe("cm-sem-property cm-sem-python-instance-attribute");
  });

  it("scans each class's self attributes once per pass across windows", async () => {
    const source = `class Widget:
    def first(self):
        self.alpha = 1

    def second(self):
        self.beta = 2

    def third(self):
        self.gamma = 3

    def read_one(self):
        return self.alpha

    def read_two(self):
        return self.beta

    def read_three(self):
        return self.gamma
`;
    const { doc, tree } = await parse(source);
    const lines = source.split("\n");
    const lineOf = (needle: string) => {
      const index = lines.findIndex((line) => line.includes(needle));
      if (index < 0) throw new Error(`missing source line: ${needle}`);
      return index + 1;
    };
    const win = (needle: string) => ({ from: doc.line(lineOf(needle)).from, to: doc.line(lineOf(needle)).to });
    const gamma = source.indexOf("self.gamma = 3") + "self.".length;
    const slice = vi.spyOn(doc, "sliceString");
    const gammaSlices = () => slice.mock.calls.filter(([from]) => from === gamma).length;
    pythonRangesIn(tree, doc, [win("return self.alpha")]);
    const scanned = gammaSlices();
    expect(scanned).toBeGreaterThan(0);
    pythonRangesIn(tree, doc, [win("return self.beta")]);
    pythonRangesIn(tree, doc, [win("return self.gamma")]);
    expect(gammaSlices()).toBe(scanned);
    slice.mockRestore();
  });

  it("does not scan the bodies of methods whose parameters are not checked", async () => {
    const source = `from abc import abstractmethod
class Plain:
    def method(self, used_a):
        return used_a

    def __exit__(self, exc_type, exc, tb):
        return body_exit

    @abstractmethod
    def abstract(self, abstract_a):
        return body_abstract

class Child(Plain):
    def override(self, override_a):
        return body_override

def loose(unused_a):
    return body_loose
`;
    const { doc, tree } = await parse(source);
    const lines = source.split("\n");
    const lineOf = (needle: string) => {
      const index = lines.findIndex((line) => line.includes(needle));
      if (index < 0) throw new Error(`missing source line: ${needle}`);
      return index + 1;
    };
    const win = (needle: string) => ({ from: doc.line(lineOf(needle)).from, to: doc.line(lineOf(needle)).to });
    const slice = vi.spyOn(doc, "sliceString");
    const bodySlices = (token: string) => {
      const from = source.indexOf(token);
      return slice.mock.calls.filter(([start]) => start === from).length;
    };
    for (const signature of ["def __exit__", "def abstract", "def override"]) {
      const result = pythonRangesIn(tree, doc, [win(signature)]);
      expect(result.fallback.some((range) => range.className?.includes("cm-sem-unused"))).toBe(false);
    }
    expect(bodySlices("body_exit")).toBe(0);
    expect(bodySlices("body_abstract")).toBe(0);
    expect(bodySlices("body_override")).toBe(0);
    const loose = pythonRangesIn(tree, doc, [win("def loose")]);
    expect(
      loose.fallback
        .filter((range) => range.className?.includes("cm-sem-unused"))
        .map((range) => doc.sliceString(range.from, range.to)),
    ).toEqual(["unused_a"]);
    slice.mockRestore();
  });

  it("slices large strings only for the docstring markup that needs them", async () => {
    const body = "line of text\n".repeat(300);
    const docLiteral = `"""${body}:param alpha: value\n"""`;
    const payloadLiteral = `"""${body}"""`;
    const blobLiteral = `b"""${body}"""`;
    const source = `${docLiteral}\npayload = ${payloadLiteral}\nblob = ${blobLiteral}\n`;
    const { doc, tree } = await parse(source);
    const docTo = docLiteral.length;
    const payloadFrom = source.indexOf(payloadLiteral);
    const payloadTo = payloadFrom + payloadLiteral.length;
    const blobFrom = source.indexOf(blobLiteral);
    const blobTo = blobFrom + blobLiteral.length;
    const symbols = pythonSymbolKinds(tree, doc);
    for (const format of ["rest", "plain"]) {
      const whole = pythonSyntaxRanges(tree, doc, symbols, format);
      const windowed = pythonRangesIn(tree, doc, [{ from: 0, to: doc.length }], undefined, format);
      expect(windowed.syntax, format).toEqual(whole);
      expect(windowed.fallback, format).toEqual(pythonFallbackRanges(tree, doc, undefined, symbols));
      const docstrings = whole.filter((range) => range.className === "cm-sem-python-docstring");
      expect(docstrings, format).toEqual([
        { from: 0, to: docTo, className: "cm-sem-python-docstring", source: "syntax" },
      ]);
      expect(whole.some((range) => range.from === payloadFrom && range.to === payloadTo)).toBe(false);
      expect(whole, format).toContainEqual({
        from: blobFrom,
        to: blobTo,
        className: "cm-sem-python-bytes",
        source: "syntax",
      });
      const markup = whole.filter((range) => range.className?.startsWith("cm-sem-python-docstring-"));
      if (format === "plain") {
        expect(markup).toEqual([]);
      } else {
        expect(markup.map((range) => doc.sliceString(range.from, range.to))).toEqual(["param", "alpha"]);
      }
    }
    const slice = vi.spyOn(doc, "sliceString");
    const fullSlices = (from: number, to: number) =>
      slice.mock.calls.filter(([start, end]) => start === from && end === to).length;
    pythonSyntaxRanges(tree, doc, symbols, "rest");
    expect(fullSlices(0, docTo)).toBe(1);
    expect(fullSlices(payloadFrom, payloadTo)).toBe(0);
    expect(fullSlices(blobFrom, blobTo)).toBe(0);
    slice.mockClear();
    pythonSyntaxRanges(tree, doc, symbols, "plain");
    expect(fullSlices(0, docTo)).toBe(0);
    expect(fullSlices(payloadFrom, payloadTo)).toBe(0);
    expect(fullSlices(blobFrom, blobTo)).toBe(0);
    slice.mockRestore();
  });

  it("does not slice brackets, escapes or type keywords", async () => {
    const source = "type Alias[T] = list[T]\nx = [1, 2]\ns = 'a\\nb'\n";
    const { doc, tree } = await parse(source);
    const symbols = pythonSymbolKinds(tree, doc);
    const slice = vi.spyOn(doc, "sliceString");
    const ranges = pythonSyntaxRanges(tree, doc, symbols);
    const sliced = (from: number, to: number) => slice.mock.calls.some(([start, end]) => start === from && end === to);
    const bracket = source.indexOf("[");
    const closing = source.indexOf("]");
    const escape = source.indexOf("\\n");
    expect(sliced(0, 4)).toBe(false);
    expect(sliced(bracket, bracket + 1)).toBe(false);
    expect(sliced(closing, closing + 1)).toBe(false);
    expect(sliced(escape, escape + 2)).toBe(false);
    slice.mockRestore();
    expect(ranges).toContainEqual({ from: 0, to: 4, className: "cm-sem-keyword", source: "syntax" });
    expect(ranges).toContainEqual({
      from: bracket,
      to: bracket + 1,
      className: "cm-sem-python-brackets",
      source: "syntax",
    });
    expect(ranges).toContainEqual({
      from: escape,
      to: escape + 2,
      className: "cm-sem-python-escape",
      source: "syntax",
    });
  });

  it("is registered with a forward reach for decorator and docstring dependencies", () => {
    const python = languageSemantics("python")!;
    expect(python.rangesIn).toBeTypeOf("function");
    expect(python.rangesReach).toBeGreaterThan(0);
  });
});
