import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import type { Location } from "@/platform/ipc";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import {
  type PythonBase,
  classBases,
  classMembers,
  enclosingClass,
  forwardedArgs,
  implementPythonAbstractMethods,
  insertMembers,
  linearize,
  memberStubs,
  overrideChoices,
  overridePythonMethods,
  overrideText,
  pythonMemberIntentions,
  signatureNames,
} from "./members";

const ipc = vi.hoisted(() => {
  const lspGoto = vi.fn();
  return {
    lspGoto,
    lspGotoDefinition: async () => {
      const answer = await lspGoto();
      if (answer.status !== "ok") return answer;
      return { status: "ok" as const, data: { targets: answer.data, origin: null } };
    },
  };
});
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
const files = vi.hoisted(() => ({ readFileLines: vi.fn() }));
vi.mock("../../files", async (orig) => ({ ...(await orig<typeof import("../../files")>()), ...files }));
vi.mock("../../lsp", async (orig) => ({
  ...(await orig<typeof import("../../lsp")>()),
  lspRequest: (run: () => Promise<unknown>) => run(),
}));
// The chooser picks every member offered.
vi.mock("../../memberChooser", () => ({
  chooseMembers: async (_view: unknown, { members }: { members: Array<{ id: string }> }) => members.map((m) => m.id),
}));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.restoreAllMocks();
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

const src = `from abc import ABC, abstractmethod


class Shape(ABC):
    @property
    @abstractmethod
    def name(self) -> str: ...

    @abstractmethod
    def area(
        self, scale: float = 1.0
    ) -> float:
        """Area."""

    def describe(self) -> str:
        return self.name


class Square(Shape):
    def __init__(self, side: float):
        self.side = side
`.split("\n");

describe("python members", () => {
  it("finds the class enclosing a line", () => {
    expect(enclosingClass(src, 4)).toBe(4);
    expect(enclosingClass(src, 13)).toBe(4);
    expect(enclosingClass(src, 21)).toBe(19);
    expect(enclosingClass(src, 1)).toBeNull();
  });

  it("lists methods with their decorators and signatures", () => {
    const members = classMembers(src, 4);
    expect(members.map((m) => [m.name, m.abstract])).toEqual([
      ["name", true],
      ["area", true],
      ["describe", false],
    ]);
    expect(members[0]!.lines).toEqual(["@property", "def name(self) -> str:"]);
    expect(members[1]!.lines).toEqual(["def area(", "    self, scale: float = 1.0", ") -> float:"]);
  });

  it("stops at a nested class without bases", () => {
    const nested = ["class Outer(Base):", "    class Inner:", "        x = 1", ""];
    expect(enclosingClass(nested, 3)).toBeNull();
  });

  it("keeps a body going through an unindented string", () => {
    const lines = [
      "class A(ABC):",
      "    @abc.abstractproperty",
      "    def doc(self):",
      '        return """',
      "text",
      '"""',
      "    @abstractmethod",
      "    def run(self): ...",
      "x = 1",
    ];
    const members = classMembers(lines, 1);
    expect(members.map((m) => m.lines)).toEqual([["@property", "def doc(self):"], ["def run(self):"]]);
    expect(members.every((m) => m.abstract)).toBe(true);
  });

  it("writes stubs at the body's indentation", () => {
    const [name] = classMembers(src, 4);
    expect(memberStubs([name!], "    ", "    ")).toBe("    @property\n    def name(self) -> str:\n        pass");
  });
});

describe("python overrides", () => {
  it("passes the parameters on, keyword-only ones by keyword", () => {
    expect(forwardedArgs("def f(self, a, b: int = 2, /, c=None, *, d, **kw) -> None:")).toBe("a, b, c, d=d, **kw");
    expect(forwardedArgs("def g(cls, *args: Any, key: str = 'x') -> int:")).toBe("*args, key=key");
    expect(forwardedArgs("def h(x: dict[str, int] = {}):", false)).toBe("x");
  });

  it("calls the base through super(), without return for __init__ and None", () => {
    const [area, describe_] = classMembers(src, 4).slice(1);
    expect(overrideText(area!, "Shape", "    ", "    ")).toBe(
      "    def area(\n        self, scale: float = 1.0\n    ) -> float:\n        return super().area(scale)",
    );
    expect(overrideText(describe_!, "Shape", "    ", "    ")).toBe(
      "    def describe(self) -> str:\n        return super().describe()",
    );
    const init = classMembers(src, 19)[0]!;
    expect(overrideText(init, "Square", "", "  ")).toBe("def __init__(self, side: float):\n  super().__init__(side)");
    const [prop, stat, coro] = classMembers(
      [
        "class B:",
        "    @property",
        "    def name(self) -> str: ...",
        "    @staticmethod",
        "    def make(x) -> None: ...",
        "    async def fetch(self, url: str) -> bytes: ...",
        "    @overload",
        "    def get(self, k: int) -> int: ...",
      ],
      1,
    );
    expect(overrideText(prop!, "B", "", "    ")).toBe("@property\ndef name(self) -> str:\n    return super().name");
    expect(stat!.name).toBe("make");
    expect(overrideText(coro!, "B", "", "    ")).toBe(
      "async def fetch(self, url: str) -> bytes:\n    return await super().fetch(url)",
    );
    expect(classMembers(["class B:", "    @overload", "    def get(self) -> int: ..."], 1)[0]!.hidden).toBe(true);
  });

  it("finds a class without bases when asked", () => {
    expect(enclosingClass(["class A:", "    x = 1"], 2)).toBeNull();
    expect(enclosingClass(["class A:", "    x = 1"], 2, true)).toBe(1);
  });
});

describe("python override review cases", () => {
  it("splits parameters outside strings and lambdas", () => {
    expect(forwardedArgs('def f(self, names="a, b", x=1):')).toBe("names, x");
    expect(forwardedArgs('def f(self, close=")", later=2):')).toBe("close, later");
    expect(forwardedArgs('def f(self, open="(", y=0):')).toBe("open, y");
    expect(forwardedArgs("def f(self, key=lambda a, b: a, *, z):")).toBe("key, z=z");
  });

  it("cuts a one-line method at the colon closing its header", () => {
    const [go, repr] = classMembers(
      ["class B:", "    def go(self, x): return x + 1", '    def __repr__(self) -> str: return f"B({1}:{2})"'],
      1,
    );
    expect(go!.lines).toEqual(["def go(self, x):"]);
    expect(repr!.lines).toEqual(["def __repr__(self) -> str:"]);
    expect(overrideText(go!, "C", "", "    ")).toBe("def go(self, x):\n    return super().go(x)");
  });

  it("reads non-ASCII class, method and base names", () => {
    const src = ["class Größe(basis.Maß, Ünter):", "    def größe(self, wert: int) -> int: ..."];
    expect(enclosingClass(src, 2)).toBe(1);
    expect(classMembers(src, 1)[0]!.name).toBe("größe");
    expect(forwardedArgs("def größe(self, wert: int):")).toBe("wert");
  });

  it("calls a static method's base through the overriding class", () => {
    const [stat] = classMembers(["class B:", "    @staticmethod", "    def make(x) -> None: ..."], 1);
    expect(overrideText(stat!, "Child", "", "    ")).toBe(
      "@staticmethod\ndef make(x) -> None:\n    super(Child, Child).make(x)",
    );
  });

  it("lists the names an override's annotations, defaults and decorators use", () => {
    const [add] = classMembers(
      [
        "class B:",
        "    @functools.cache",
        "    def add(self, title: str, p: Priority = Priority.LOW, *, d: 'Date' = None) -> Task: ...",
      ],
      1,
    );
    expect(signatureNames(add!).sort()).toEqual([
      "Date",
      "LOW",
      "None",
      "Priority",
      "Task",
      "cache",
      "functools",
      "str",
    ]);
  });
});

describe("python overrides call the base with what it takes", () => {
  /** The last lines of the override of the method `method` declares: what follows its signature. */
  const body = (...method: string[]) => {
    const [member] = classMembers(["class B:", ...method.map((l) => `    ${l}`)], 1);
    const text = overrideText(member!, "C", "", "    ")!.split("\n");
    expect(text.slice(0, member!.lines.length)).toEqual(member!.lines);
    return text.slice(member!.lines.length);
  };

  it("passes the parameters around comments and continued lines", () => {
    expect(body("def f(", "    self,", "    a,  # don't drop b, c", "    # d,", "    e=')',", "):", "    ...")).toEqual(
      ["    return super().f(a, e)"],
    );
    expect(body("def f(self, a, \\", "      b='#', c=1):", "    ...")).toEqual(["    return super().f(a, b, c)"]);
    expect(body("def f(self,  # note", "      a) -> None:  # done", "    ...")).toEqual(["    super().f(a)"]);
  });

  it("reads no names from the comments of a signature", () => {
    const [f] = classMembers(["class B:", "    def f(self, a: A,  # isn't Path", "          b: B = C): ..."], 1);
    expect(signatureNames(f!)).toEqual(["A", "B", "C"]);
  });

  it("passes the class to __new__ only", () => {
    expect(body("def __new__(cls, x): ...")).toEqual(["    return super().__new__(cls, x)"]);
    expect(body("def __new__(mcs, name, bases, ns, **kw): ...")).toEqual([
      "    return super().__new__(mcs, name, bases, ns, **kw)",
    ]);
    expect(body("def __init_subclass__(cls, **kw): ...")).toEqual(["    return super().__init_subclass__(**kw)"]);
  });

  it("drops the first parameter whatever its name, but not of a static method", () => {
    expect(body("def f(this, x): ...")).toEqual(["    return super().f(x)"]);
    expect(body("@classmethod", "def f(klass, x): ...")).toEqual(["    return super().f(x)"]);
    expect(body("@staticmethod", "def f(self, x): ...")).toEqual(["    return super(C, C).f(self, x)"]);
    expect(body("@abc.abstractstaticmethod", "def f(x): ...")).toEqual(["    return super(C, C).f(x)"]);
  });

  it("takes self out of *args", () => {
    expect(body("def f(*args, key=1, **kw): ...")).toEqual([
      "    return super(__class__, args[0]).f(*args[1:], key=key, **kw)",
    ]);
    expect(body("@staticmethod", "def f(*args): ...")).toEqual(["    return super(C, C).f(*args)"]);
  });

  it("iterates over an async generator", () => {
    const loop = ["    async for value in super().f(n):", "        yield value"];
    expect(body("async def f(self, n):", "    for i in range(n):", "        yield i")).toEqual(loop);
    expect(body("async def f(self, n): yield n")).toEqual(loop);
    expect(body("async def f(self, n):", "    def g():", "        return 1", "    yield g()")).toEqual(loop);
    expect(body("async def f(self, n):", "    reply = (", "        yield n", "    )")).toEqual(loop);
    expect(body("async def f(", "    self, n", "):", "    x = 1 + \\", "        (yield n)")).toEqual(loop);
  });

  it.each([
    ["a nested function", ["    def g():", "        if n:", "            yield 1", "    return g()"]],
    ["a string or a comment", ['    log("yield")  # yield', "    return n"]],
    ["a docstring", ['    """Does not', "    yield anything.", '    """', "    return n"]],
    [
      "a call in a nested function",
      ["    def g():", "        return h(", "            (yield 1)", "        )", "    return g"],
    ],
    ["another name", ["    return n.yield_all(yields)"]],
    ["the next method", ["    return n", "def g(self):", "    yield 1"]],
  ])("awaits a coroutine with a yield in %s only", (_, lines) => {
    expect(body("async def f(self, n):", ...lines)).toEqual(["    return await super().f(n)"]);
  });

  it("makes the async context manager a stub declares with a plain def async", () => {
    const [f] = classMembers(["class B:", "    @asynccontextmanager", "    def f(self) -> AsyncIterator[int]: ..."], 1);
    expect(overrideText(f!, "C", "", "    ")!.split("\n")).toEqual([
      "@asynccontextmanager",
      "async def f(self) -> AsyncIterator[int]:",
      "    async with super().f() as value:",
      "        yield value",
    ]);
  });

  it("returns a plain generator as it is", () => {
    expect(body("def f(self):", "    yield 1")).toEqual(["    return super().f()"]);
  });

  it("enters a context manager", () => {
    expect(body("@contextmanager", "def f(self, x):", "    yield x")).toEqual([
      "    with super().f(x) as value:",
      "        yield value",
    ]);
    expect(body("@contextlib.asynccontextmanager", "async def f(self):", "    yield 1")).toEqual([
      "    async with super().f() as value:",
      "        yield value",
    ]);
  });
});

describe("python overrides follow the MRO", () => {
  const base = (name: string, src: string[]): PythonBase => ({
    name,
    members: classMembers([`class ${name}:`, ...src], 1),
    lines: [],
    module: "",
  });

  it("linearizes bases as Python does (C3)", () => {
    const parents: Record<string, string[]> = { C: ["First", "Right"], First: ["Base"], Right: ["Base"], Base: [] };
    expect(linearize("C", (k) => parents[k] ?? [])).toEqual(["First", "Right", "Base"]);
    // `class D(Base, First)` puts Base before its own subclass: Python rejects it.
    expect(linearize("D", (k) => ({ ...parents, D: ["Base", "First"] })[k] ?? [])).toBeNull();
  });

  it("copies the definition first in the MRO, the one super() calls", () => {
    const first = base("First", ["    def label(self, text: str) -> str: ..."]);
    const right = base("Right", ["    def label(self, text: str, width: int) -> str: ...", "    def size(self): ..."]);
    const choices = overrideChoices([first, right], []);
    expect(choices.map((c) => [c.base.name, c.member.lines.join(" ")])).toEqual([
      ["First", "def label(self, text: str) -> str:"],
      ["Right", "def size(self):"],
    ]);
  });

  it("offers nothing for a name whose first definition is final or only overloads", () => {
    const first = base("First", [
      "    @final",
      "    def label(self): ...",
      "    @overload",
      "    def get(self) -> int: ...",
    ]);
    const right = base("Right", ["    def label(self, x): ...", "    def get(self): ..."]);
    expect(overrideChoices([first, right], [])).toEqual([]);
    const impl = base("Impl", ["    @overload", "    def get(self) -> int: ...", "    def get(self, *a): ..."]);
    expect(overrideChoices([impl], []).map((c) => c.member.lines.join(" "))).toEqual(["def get(self, *a):"]);
  });
});

describe("python class headers spanning lines", () => {
  const src = ["class C(", "    First,  # the main one", "    pkg.Right,", "):", "    def own(self): ...", "", ""];

  it("finds the class and its body below the header", () => {
    expect(enclosingClass(src, 5)).toBe(1);
    expect(enclosingClass(src, 6)).toBe(1);
    expect(enclosingClass(src, 2)).toBe(1);
    expect(classMembers(src, 1).map((m) => m.name)).toEqual(["own"]);
  });

  it.each([
    ["class C(Generic[K, V, T], Base):", ["Generic", "Base"]],
    ["class C(Mapping[str, Item[int]]):", ["Mapping"]],
    ["class C(mixin(First, Second, Third), Base, metaclass=Meta):", ["Base"]],
    ["class C(Table['a, b, c'], Base):", ["Table", "Base"]],
  ])("takes no argument of a base for a base: %s", (line, names) => {
    const bases = classBases([line, "    pass"], 1);
    expect(bases.map((b) => b.name)).toEqual(names);
    for (const { name, col } of bases) expect(line.slice(col)).toMatch(new RegExp(`^${name}\\b`));
  });

  it("locates a base below type arguments spanning lines", () => {
    const lines = [
      "class C(",
      "    Generic[",
      "        K,",
      "        V,  # [",
      "    ],",
      "    Base,",
      "):",
      "    pass",
    ];
    expect(classBases(lines, 1)).toEqual([
      { name: "Generic", line: 1, col: 4 },
      { name: "Base", line: 5, col: 4 },
    ]);
  });

  it("locates each base on its own line", () => {
    expect(classBases(src, 1)).toEqual([
      { name: "First", line: 1, col: 4 },
      { name: "pkg.Right", line: 2, col: 8 },
    ]);
  });
});

describe("python members inserted into a one-line class", () => {
  const insert = (doc: string) => {
    const view = new EditorView({ state: EditorState.create({ doc, extensions: indentUnit.of("    ") }) });
    insertMembers(view, doc.split("\n"), 1, (indent, unit) => `${indent}def go(self):\n${indent}${unit}pass`);
    return view.state.doc.toString();
  };

  it("replaces a `pass` body on the header line", () => {
    expect(insert("class Inline(Base): pass")).toBe("class Inline(Base):\n    def go(self):\n        pass");
  });

  it("moves a statement off the header line", () => {
    expect(insert("class Inline(Base): x = 1")).toBe(
      "class Inline(Base):\n    x = 1\n\n    def go(self):\n        pass",
    );
  });

  it("inserts below a header spanning lines", () => {
    expect(insert("class C(\n    Base,\n):\n    pass")).toBe(
      "class C(\n    Base,\n):\n    def go(self):\n        pass",
    );
  });
});

describe("python members inserted at the end of a class", () => {
  const insert = (body: string[], after: string[], beforeMethods = false) => {
    const lines = ["class A:", ...body, "", "", ...after];
    const view = new EditorView({
      state: EditorState.create({ doc: lines.join("\n"), extensions: indentUnit.of("    ") }),
    });
    const text = (indent: string, unit: string) => `${indent}def go(self):\n${indent}${unit}pass`;
    insertMembers(view, lines, 1, text, [], beforeMethods);
    return view.state.doc.toString().split("\n");
  };
  const method = ["    def f(self):", "        return 1"];
  const go = ["    def go(self):", "        pass"];
  const other = ["def other():", "    return 2"];

  it.each([
    ["a triple quote in a string", ['    QUOTE = \'"""\'', ...method]],
    ["a triple quote in a comment", ['    # docstrings start with """', ...method]],
    ["the other triple quote in a docstring", ['    """Not a \'\'\' string."""', ...method]],
    ["an escaped quote in a docstring", ['    """Ends in \\""""', ...method]],
    ["a comment left of the body", ["    def f(self):", "        x = 1", "# x = 2", "        return x"]],
    ["a comment left of the body first", ["# x = 2", ...method]],
    ["a bracket closed left of the body", ["    SQL = (", "  'a'", ")", ...method]],
    ["a string continued left of the body", ["    x = 'a\\", "b'", ...method]],
    ["an expression continued left of the body", ["    x = 1 + \\", "2", ...method]],
    ["a bracket not closed yet", ["    x = (", ...method]],
  ])("goes below the whole body with %s", (_, body) => {
    expect(insert(body, other)).toEqual(["class A:", ...body, "", ...go, "", "", ...other]);
  });

  it.each([
    ["a module-level statement", ["    x = ("], ['if __name__ == "__main__":', "    main()"]],
    ["a decorated function", ["    x = ("], ["@app.route('/')", ...other]],
    ["f-strings with their own quote inside", ["    def f(self):", '        print(f"{"#" * 10}")'], ["app = A()"]],
    ["a bracket in such an f-string", ["    def f(self):", '        return f"{s.strip("(")}"'], ["app = A()"]],
  ])("stays above %s when a bracket looks open", (_, body, after) => {
    expect(insert(body, after)).toEqual(["class A:", ...body, "", ...go, "", "", ...after]);
  });

  it("goes before a decorated method below a bracket not closed yet", () => {
    const body = ["    x = (", "    @property", ...method];
    expect(insert(body, other, true).slice(1, 6)).toEqual(["    x = (", ...go, "", "    @property"]);
  });

  it("leaves comments below the class to the code they describe", () => {
    const after = ["# The other one.", ...other];
    expect(insert(method, after)).toEqual(["class A:", ...method, "", ...go, "", "", ...after]);
  });

  it("follows the indentation of the first statement, or of a lone comment", () => {
    const narrow = ["", "  def go(self):", "      pass"];
    expect(insert(["# note", "  x = 1"], other).slice(3, 6)).toEqual(narrow);
    expect(insert(["# note", "  # todo"], other).slice(3, 6)).toEqual(narrow);
  });

  it("goes before the first method, not before a line of a string", () => {
    const fields = ["    s = '''", "    def no(self):", "'''"];
    expect(insert([...fields, ...method], other, true).slice(1, 9)).toEqual([...fields, ...go, "", ...method]);
  });
});

describe("python members around strings and comments", () => {
  it("reads methods outside strings only", () => {
    const lines = ["class A:", '    """', "    def example(self): ...", '    """', "# old", "    def real(self): ..."];
    expect(classMembers(lines, 1).map((m) => m.name)).toEqual(["real"]);
    expect(enclosingClass(lines, 6, true)).toBe(1);
  });

  it("does not take a docstring line for a class around the methods below", () => {
    const doc = ['    """Options.', "", '    class Foo: the default."""'];
    const lines = ["class Real(Base):", ...doc, "    def f(self):", "        return 1"];
    expect(enclosingClass(lines, 6)).toBe(1);
  });

  it("never copies half of a decorator, and keeps the others", () => {
    const lines = [
      "class A:",
      "    @abstractmethod",
      "    @cached(1,",
      "        2)",
      "    @staticmethod",
      "    def f(): ...",
    ];
    const [f] = classMembers(lines, 1);
    expect(f).toMatchObject({ abstract: true, lines: ["@staticmethod", "def f():"] });
  });

  it("finds a method below a line continued by mistake", () => {
    const lines = ["class A:", "    x = 1 + \\", "    def f(self): ..."];
    expect(classMembers(lines, 1).map((m) => m.name)).toEqual(["f"]);
  });
});

describe("python member intentions cache", () => {
  const source = `from abc import ABC, abstractmethod


class Shape(ABC):
    @abstractmethod
    def area(self) -> float: ...


class Square(Shape):
    pass
`;

  it("materializes the document lines once per snapshot", () => {
    const view = mount(source.replace("class Square(Shape):", "|class Square(Shape):"));
    const calls = vi.spyOn(Object.getPrototypeOf(view.state.doc), "toJSON");
    expect(pythonMemberIntentions(view)).toHaveLength(1);
    expect(pythonMemberIntentions(view)).toHaveLength(1);
    expect(calls).toHaveBeenCalledTimes(1);
    view.dispatch({ changes: { from: 0, insert: " " } });
    expect(pythonMemberIntentions(view)).toHaveLength(1);
    expect(calls).toHaveBeenCalledTimes(2);
  });
});

describe("python member actions edit safety", () => {
  const square = "class Square(Shape):\n    pass\n";
  const marked = `|${square}`;
  const shapeAbstract = ["class Shape(ABC):", "    @abstractmethod", "    def area(self) -> float: ...", ""];
  const shapePlain = ["class Shape:", "    @abstractmethod", "    def area(self) -> float: ...", ""];
  const shapeLocation: Location = {
    path: "/p/shape.py",
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
  };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  it("leaves the document alone when it is edited while abstract methods load", async () => {
    const view = mount(marked);
    const goto = deferred<Location[]>();
    ipc.lspGoto.mockReturnValueOnce(goto.promise);
    files.readFileLines.mockResolvedValueOnce(shapeAbstract);
    const pending = implementPythonAbstractMethods(view);
    view.dispatch({ changes: { from: 0, insert: "# edited\n" } });
    goto.resolve([shapeLocation]);
    expect(await pending).toBe(true);
    expect(view.state.doc.toString()).toBe(`# edited\n${square}`);
    expect(ipc.lspGoto).toHaveBeenCalledTimes(1);
  });

  it("leaves the document alone when it is edited while overrides load", async () => {
    const view = mount(marked);
    const goto = deferred<Location[]>();
    ipc.lspGoto.mockReturnValueOnce(goto.promise);
    files.readFileLines.mockResolvedValueOnce(shapePlain);
    const pending = overridePythonMethods(view);
    view.dispatch({ changes: { from: 0, insert: "# edited\n" } });
    goto.resolve([shapeLocation]);
    expect(await pending).toBe(true);
    expect(view.state.doc.toString()).toBe(`# edited\n${square}`);
    expect(ipc.lspGoto).toHaveBeenCalledTimes(1);
  });
});
