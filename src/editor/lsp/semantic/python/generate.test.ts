import { describe, expect, it, vi } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  classFields,
  generatePythonInit,
  generatePythonProperties,
  generatesOwnInit,
  initText,
  instanceAttributes,
  propertyAttributes,
  propertyText,
} from "./generate";
import { insertMembers } from "./members";

// The chooser picks every member offered.
vi.mock("../../memberChooser", () => ({
  chooseMembers: async (_view: unknown, { members }: { members: Array<{ id: string }> }) => members.map((m) => m.id),
}));

const src = `from typing import ClassVar


class Point:
    """A point.

    x = not a field
    """

    registry: ClassVar[dict] = {}
    __slots__ = ("x", "y")
    x: float
    y: float = 0.0
    label = "p"

    def __init__(self, name: str, size):
        self.name = name
        self._size: int = size
        self.cache = {}

    def move(self, dx):
        self.x += dx
        self.cache = None
`.split("\n");

describe("python generate", () => {
  it("lists the class fields, not class variables, dunders or docstring text", () => {
    expect(classFields(src, 4)).toEqual([
      { name: "x", annotation: "float", value: null, line: 12 },
      { name: "y", annotation: "float", value: "0.0", line: 13 },
      { name: "label", annotation: null, value: '"p"', line: 14 },
    ]);
  });

  it("writes __init__ with the fields that have a value last", () => {
    expect(initText(classFields(src, 4), "    ", "    ")).toBe(
      [
        '    def __init__(self, x: float, y: float = 0.0, label="p"):',
        "        self.x = x",
        "        self.y = y",
        "        self.label = label",
      ].join("\n"),
    );
    expect(initText([], "", "    ")).toBe("def __init__(self):\n    pass");
  });

  it("finds instance attributes with the annotation of the parameter they come from", () => {
    expect(instanceAttributes(src, 4)).toEqual([
      { name: "name", annotation: "str", value: null },
      { name: "_size", annotation: "int", value: null },
      { name: "cache", annotation: null, value: null },
    ]);
  });

  it("writes a property and its setter over a private field", () => {
    expect(propertyText({ name: "_size", annotation: "int", value: null }, "    ", "    ")).toBe(
      [
        "    @property",
        "    def size(self) -> int:",
        "        return self._size",
        "",
        "    @size.setter",
        "    def size(self, value: int) -> None:",
        "        self._size = value",
      ].join("\n"),
    );
    expect(propertyText({ name: "cache", annotation: null, value: null }, "", "  ")).toBe(
      "@property\ndef cache(self):\n  return self._cache\n\n@cache.setter\ndef cache(self, value):\n  self._cache = value",
    );
  });
});

describe("python generate insertion", () => {
  it("puts __init__ after the fields, before the first method", () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "class A:\n    x: int\n\n    @property\n    def y(self):\n        return 1\n",
        extensions: indentUnit.of("    "),
      }),
    });
    insertMembers(
      view,
      view.state.doc.toJSON(),
      1,
      (indent, unit) => initText(classFields(["class A:", "    x: int"], 1), indent, unit),
      [],
      true,
    );
    expect(view.state.doc.toString()).toBe(
      "class A:\n    x: int\n\n    def __init__(self, x: int):\n        self.x = x\n\n    @property\n    def y(self):\n        return 1\n",
    );
    view.destroy();
  });
});

describe("python generate review cases", () => {
  it("reads values with # in strings, skips multi-line values, reads non-ASCII names", () => {
    const lines = [
      "class Theme:",
      '    color = "#fff"  # hex',
      '    prefix: str = "#"',
      "    CHOICES = [",
      '        "a",',
      "    ]",
      '    doc = """multi',
      '    line"""',
      "    größe: int = 1",
      "    ok: bool = x == y",
    ];
    expect(classFields(lines, 1)).toEqual([
      { name: "color", annotation: null, value: '"#fff"', line: 2 },
      { name: "prefix", annotation: "str", value: '"#"', line: 3 },
      { name: "größe", annotation: "int", value: "1", line: 9 },
      { name: "ok", annotation: "bool", value: "x == y", line: 10 },
    ]);
  });

  it("keeps a name-mangled or private attribute as the property's field", () => {
    const text = propertyText({ name: "__secret", annotation: null, value: null }, "", "    ");
    expect(text).toContain("def secret(self):\n    return self.__secret");
    expect(text).toContain("    self.__secret = value");
    expect(instanceAttributes(["class A:", "    def __init__(self, maß: int):", "        self.maß = maß"], 1)).toEqual([
      { name: "maß", annotation: "int", value: null },
    ]);
  });

  it("puts __init__ before the first method, not in an Epytext docstring", () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: 'class A:\n    """Doc.\n\n    @ivar x: the x\n    """\n\n    x: int\n\n    def y(self):\n        return 1\n',
        extensions: indentUnit.of("    "),
      }),
    });
    insertMembers(
      view,
      view.state.doc.toJSON(),
      1,
      (indent, unit) => `${indent}def __init__(self):\n${indent}${unit}pass`,
      [],
      true,
    );
    expect(view.state.doc.toString()).toBe(
      'class A:\n    """Doc.\n\n    @ivar x: the x\n    """\n\n    x: int\n\n    def __init__(self):\n        pass\n\n    def y(self):\n        return 1\n',
    );
    view.destroy();
  });

  it("recognises classes that make their own __init__", () => {
    expect(generatesOwnInit(["from enum import Enum", "class C(Enum):", "    A = 1"], 2)).toBe(true);
    expect(generatesOwnInit(["class P(typing.NamedTuple):", "    x: int"], 1)).toBe(true);
    expect(generatesOwnInit(["class M(BaseModel):", "    x: int"], 1)).toBe(true);
    expect(generatesOwnInit(["@dataclass(frozen=True)", "class D:", "    x: int"], 2)).toBe(true);
    expect(generatesOwnInit(["@attrs.define", "class D:", "    x: int"], 2)).toBe(true);
    expect(generatesOwnInit(["class Plain(Base):", "    x: int"], 1)).toBe(false);
  });
});

describe("python generate fixes", () => {
  const run = async (doc: string, line: number, generate: (view: EditorView) => Promise<void>) => {
    const view = new EditorView({ state: EditorState.create({ doc, extensions: indentUnit.of("    ") }) });
    view.dispatch({ selection: { anchor: view.state.doc.line(line).from } });
    await generate(view);
    return view.state.doc.toString();
  };

  it("offers class attributes besides instance attributes, not in enums", () => {
    const lines = [
      "class Counter:",
      "    count = 0",
      "    _step: int = 1",
      "    def bump(self):",
      "        self.total = 1",
    ];
    expect(propertyAttributes(lines, 1).map((a) => a.name)).toEqual(["count", "_step", "total"]);
    expect(propertyAttributes(["class C(Enum):", "    A = 1"], 1)).toEqual([]);
  });

  it("adds an underscore to a property named like a keyword", async () => {
    const doc = "class Edge:\n    def __init__(self, start: str):\n        self._from: str = start";
    expect(await run(doc, 1, generatePythonProperties)).toBe(
      [
        doc,
        "",
        "    @property",
        "    def from_(self) -> str:",
        "        return self._from",
        "",
        "    @from_.setter",
        "    def from_(self, value: str) -> None:",
        "        self._from = value",
      ].join("\n"),
    );
    for (const [field, property] of [
      ["__class", "class_"],
      ["_None", "None_"],
      ["_match", "match"],
      ["_type", "type"],
      ["_from_", "from_"],
    ])
      expect(propertyText({ name: field!, annotation: null, value: null }, "", "  ")).toContain(
        `@property\ndef ${property}(self):\n  return self.${field}\n`,
      );
  });

  it("does not offer an attribute whose property is already there under the keyword's name", async () => {
    const doc = [
      "class Edge:",
      "    _from = None",
      "",
      "    @property",
      "    def from_(self):",
      "        return self._from",
    ].join("\n");
    expect(await run(doc, 1, generatePythonProperties)).toBe(doc);
  });

  it("does not offer an attribute whose property would take another attribute's name", async () => {
    const doc = "class Edge:\n    def __init__(self, a, b):\n        self._from = a\n        self.from_ = b";
    const out = await run(doc, 1, generatePythonProperties);
    expect(out.match(/def from_\(self\):\n.*/g)).toEqual(["def from_(self):\n        return self._from_"]);
  });

  it("does not offer attributes that leave no name for a property", async () => {
    const doc = "class Grid:\n    _ = 0\n    __ = 0\n    _2d = None";
    expect(await run(doc, 1, generatePythonProperties)).toBe(doc);
  });

  it("turns a public class attribute into the property's private field", async () => {
    const doc = [
      "class Counter:",
      "    count = 0",
      "    _step: int = 1",
      "",
      "    def bump(self):",
      "        self.count += self._step",
    ];
    expect(await run(doc.join("\n"), 2, generatePythonProperties)).toBe(
      [
        "class Counter:",
        "    _count = 0",
        "    _step: int = 1",
        "",
        "    def bump(self):",
        "        self.count += self._step",
        "",
        "    @property",
        "    def count(self):",
        "        return self._count",
        "",
        "    @count.setter",
        "    def count(self, value):",
        "        self._count = value",
        "",
        "    @property",
        "    def step(self) -> int:",
        "        return self._step",
        "",
        "    @step.setter",
        "    def step(self, value: int) -> None:",
        "        self._step = value",
      ].join("\n"),
    );
  });

  it("splits a one-line class before writing __init__", async () => {
    expect(await run("class Inline: pass", 1, generatePythonInit)).toBe(
      "class Inline:\n    def __init__(self):\n        pass",
    );
    expect(await run("class Inline:\n    x: int = 0", 1, generatePythonInit)).toBe(
      "class Inline:\n    x: int = 0\n\n    def __init__(self, x: int = 0):\n        self.x = x",
    );
  });

  it("reads the bases of a header spanning lines", () => {
    expect(generatesOwnInit(["class C(", "    Base,", "    Enum,", "):", "    A = 1"], 1)).toBe(true);
  });

  it("does not add __init__ to a class whose decorator spans lines", async () => {
    const docs = [
      "@dataclass(\n    frozen=True,\n)",
      "@dataclasses.dataclass(\n    frozen=True, slots=True)",
      '@dataclass(\n    frozen=True,  # "no (changes\n)\n@register(\n    "a)",\n    """b\n(""",\n)',
      "@register\n@dataclass(\nfrozen=True\n)\n# a comment (\n",
      "@dataclass\n\n@total_ordering",
      '@dataclass\n@doc("""a \\""" ( """)',
    ].map((decorators) => `import x\n\n${decorators}\nclass Point:\n    x: int\n    y: int = 0`);
    expect(await Promise.all(docs.map((doc) => run(doc, doc.split("\n").length, generatePythonInit)))).toEqual(docs);
    const nested = "class Outer:\n    @define(\n        slots=True,\n    )\n    class Point:\n        x: int";
    expect(await run(nested, 6, generatePythonInit)).toBe(nested);
  });

  it("does not take a decorator of the code above for the class's own", () => {
    for (const above of [
      ["@dataclass(", "    frozen=True,", ")", "class A:", "    x: int", ""],
      ["@dataclass", "class A: pass"],
      ["@dataclass(frozen=True)", "class A(", "):", "    pass"],
      ['"""', "@dataclass", '"""'],
      ['"""Use', '@dataclass"""', ""],
      ["@dataclass", "class A:", "    x: int", "", "@register(", "    1,", ")"],
      ["@register(dataclass)", "# @dataclass"],
      ["@dataclass("],
    ])
      expect(generatesOwnInit([...above, "class B:", "    y: int"], above.length + 1)).toBe(false);
  });

  it("does not offer a property for Python's own attributes", async () => {
    const doc =
      "class Record:\n    def __init__(self, data):\n        self.__dict__ = data\n        self.__doc__ = None";
    expect(await run(doc, 1, generatePythonProperties)).toBe(doc);
  });
});
