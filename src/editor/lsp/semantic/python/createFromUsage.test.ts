import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { createForAttribute, createForName, type CreateFix } from "./createFromUsage";

async function parse(source: string) {
  const support = await loadSupport(findLanguageDescription("Python", "demo.py")!);
  const state = EditorState.create({ doc: source, extensions: [support!] });
  return { doc: state.doc, tree: completedSyntaxTree(state) };
}

function applied(source: string, fix: CreateFix): string {
  const { from, text } = fix.insert;
  return source.slice(0, from) + text + source.slice(from);
}

const at = (source: string, needle: string) => source.indexOf(needle);

describe("Python create from usage", () => {
  it("creates a function above the top-level statement with parameters from the call", async () => {
    const source =
      "import os\n\n\ndef main():\n    r = make(count, label=x, *rest, **opts)\n    make2(1, a.b, count, count)\n";
    const { doc, tree } = await parse(source);
    const [fn, cls] = createForName(tree, doc, at(source, "make("), "    ");
    expect(fn!.kind).toBe("function");
    expect(applied(source, fn!)).toBe(
      "import os\n\n\ndef make(count, *args, label, **kwargs):\n    pass\n\n\ndef main():\n" +
        "    r = make(count, label=x, *rest, **opts)\n    make2(1, a.b, count, count)\n",
    );
    expect(fn!.insert.text.slice(fn!.body, fn!.body + 4)).toBe("pass");
    expect(cls!.insert.text).toBe(
      "class make:\n    def __init__(self, count, *args, label, **kwargs):\n        pass\n\n\n",
    );
    expect(cls!.insert.text.slice(cls!.body, cls!.body + 4)).toBe("pass");

    const [fn2] = createForName(tree, doc, at(source, "make2"), "    ");
    expect(fn2!.insert.text).toMatch(/^def make2\(param1, param2, count, count1\):/);
  });

  it("offers only a class for a name that is not called", async () => {
    const source = "x = isinstance(y, Widget)\n";
    const { doc, tree } = await parse(source);
    const fixes = createForName(tree, doc, at(source, "Widget"), "  ");
    expect(fixes.map((f) => f.kind)).toEqual(["class"]);
    expect(fixes[0]!.insert.text).toBe("class Widget:\n  pass\n\n\n");
  });

  it("creates a method at the end of the class for self and cls calls", async () => {
    const source =
      "class Greeter:\n    def greet(self, name):\n        self.helper(name, 3)\n\n    @classmethod\n" +
      "    def make(cls):\n        return cls.build()\n\n\nprint(1)\n";
    const { doc, tree } = await parse(source);
    const [method] = createForAttribute(tree, doc, at(source, "helper"), "    ");
    expect(method!.owner).toBe("Greeter");
    const result = applied(source, method!);
    expect(result).toContain(
      "        return cls.build()\n\n    def helper(self, name, param1):\n        pass\n\n\nprint(1)\n",
    );
    expect(method!.insert.text.slice(method!.body, method!.body + 4)).toBe("pass");

    const [classMethod] = createForAttribute(tree, doc, at(source, "build"), "    ");
    expect(classMethod!.insert.text).toBe("\n\n    @classmethod\n    def build(cls):\n        pass");
  });

  it("offers no method for another receiver or an attribute that is not called", async () => {
    const source = "class A:\n    def f(self, other):\n        other.g()\n        self.h\n";
    const { doc, tree } = await parse(source);
    expect(createForAttribute(tree, doc, at(source, "g()"), "    ")).toEqual([]);
    expect(createForAttribute(tree, doc, at(source, "h\n"), "    ")).toEqual([]);
  });

  it("never repeats a name: the receiver and keywords win, positional and starred names are renamed", async () => {
    const source =
      "def run():\n    f(args, *rest)\n    g(kwargs, **o)\n    h(x, x=1)\n    k(a,  # note\n      label=1)\n" +
      "    panel = Panel(self)\n";
    const { doc, tree } = await parse(source);
    const head = (needle: string, kind = 0) =>
      createForName(tree, doc, at(source, needle), "    ")[kind]!.insert.text.split("\n")[0];
    expect(head("f(")).toBe("def f(args, *args1):");
    expect(head("g(")).toBe("def g(kwargs, **kwargs1):");
    expect(head("h(")).toBe("def h(x1, x):");
    expect(head("k(")).toBe("def k(a, label):");
    expect(createForName(tree, doc, at(source, "Panel"), "    ")[1]!.insert.text).toMatch(
      /^class Panel:\n {4}def __init__\(self, self1\):/,
    );
  });

  it("follows the calling method's decorators, not the receiver's name", async () => {
    const source =
      "class A:\n    def f(self):\n        self.register(self)\n\n    @classmethod\n    def make(klass):\n" +
      "        return klass.build()\n\n    @staticmethod\n    def s(x):\n        x.g()\n";
    const { doc, tree } = await parse(source);
    const text = (needle: string) =>
      createForAttribute(tree, doc, at(source, needle), "    ").map((f) => f.insert.text);
    expect(text("register")).toEqual(["\n\n    def register(self, self1):\n        pass"]);
    expect(text("build")).toEqual(["\n\n    @classmethod\n    def build(klass):\n        pass"]);
    expect(text("g()")).toEqual([]);
  });
  it("keeps receiver keywords and makes normalized parameter names unique", async () => {
    const source = "def run(K):\n    work(K, K, 1, param1)\n    return Widget(self=1)\n";
    const { doc, tree } = await parse(source);
    expect(createForName(tree, doc, at(source, "work"), "    ")[0]!.insert.text).toMatch(
      /^def work\(K, K1, param2, param1\):/,
    );
    expect(createForName(tree, doc, at(source, "Widget"), "    ")[1]!.insert.text).toMatch(
      /^class Widget:\n {4}def __init__\(self1, self\):/,
    );
  });

  it("creates async functions and methods for awaited calls, including grouped calls", async () => {
    const source =
      "async def run():\n    await (work(1))\n\nclass A:\n    @builtins.classmethod\n" +
      "    async def run(cls):\n        await (cls.load)(cls=1)\n\n" +
      "    @builtins.staticmethod\n    def other(x):\n        x.missing()\n";
    const { doc, tree } = await parse(source);
    expect(createForName(tree, doc, at(source, "work"), "    ")[0]!.insert.text).toMatch(/^async def work\(param1\):/);
    expect(createForAttribute(tree, doc, at(source, "load"), "    ")[0]!.insert.text).toContain(
      "    @classmethod\n    async def load(cls1, cls):",
    );
    expect(createForAttribute(tree, doc, at(source, "missing"), "    ")).toEqual([]);
  });

  it.each([
    ["__new__", "    def __new__(cls):\n"],
    ["a decorated __new__", "    @staticmethod\n    def __new__(cls):\n"],
    ["__init_subclass__", "    def __init_subclass__(cls, **kwargs):\n"],
    ["__class_getitem__", "    def __class_getitem__(cls, key):\n"],
  ])("creates a class method from %s", async (_, header) => {
    const source = `class A:\n${header}        cls.register(1)\n`;
    const { doc, tree } = await parse(source);
    expect(createForAttribute(tree, doc, at(source, "register"), "    ").map((f) => f.insert.text)).toEqual([
      "\n\n    @classmethod\n    def register(cls, param1):\n        pass",
    ]);
  });

  it.each(["__init_subclass__", "__class_getitem__"])(
    "offers no method for the argument of a static %s",
    async (name) => {
      const source = `class A:\n    @staticmethod\n    def ${name}(item):\n        item.missing()\n`;
      const { doc, tree } = await parse(source);
      expect(createForAttribute(tree, doc, at(source, "missing"), "    ")).toEqual([]);
    },
  );

  it("creates an ordinary method from a method of a metaclass", async () => {
    const source = "class Meta(type):\n    def make(cls):\n        cls.register(1)\n";
    const { doc, tree } = await parse(source);
    expect(createForAttribute(tree, doc, at(source, "register"), "    ")[0]!.insert.text).toBe(
      "\n\n    def register(cls, param1):\n        pass",
    );
  });

  it.each([
    ["x for a, x in xs", "param1"],
    ["x async for a, x in xs", "param1"],
    ["(a, x) for a, x in xs for b, c in x if b", "param1"],
    ["(x for a, x in xs), 2", "param1, param2"],
    ["y := 1, 2", "y, param1"],
    ["y := 1, y=2", "y1, y"],
  ])("creates the parameters of a call with (%s)", async (args, params) => {
    const source = `work(${args})\n`;
    const { doc, tree } = await parse(source);
    expect(createForName(tree, doc, 0, "    ")[0]!.insert.text).toBe(`def work(${params}):\n    pass\n\n\n`);
  });

  it.each([
    ["above the statement's comments", "import os\n\n", "# Runs it.\n# Twice.\ndef main():\n    work()\n"],
    ["below a comment apart from the statement", "import os\n# about os\n\n", "work()\n"],
    ["below the comments of the previous body", "def a():\n    pass\n    # still a\n", "# Runs it.\nwork()\n"],
    ["below a string that looks like a comment", 'text = """\n# title"""\n', "work()\n"],
    ["below the head of the file", "#!/usr/bin/env python\n# -*- coding: utf-8 -*-\n", "work()\n"],
    ["below a cell marker", "x = 1\n# %%\n", "# Runs it.\nwork()\n"],
    ["below the end of a region", "x = 1\n# endregion\n", "work()\n"],
    ["below the end of a region in another case", "x = 1\n#EndRegion\n", "work()\n"],
    ["below the end of an editor fold", "x = 1\n# </editor-fold>\n", "work()\n"],
    ["below a formatter switch", "x = 1\n# fmt: on\n", "work()\n"],
  ])("creates a function %s", async (_, before, after) => {
    const source = before + after;
    const { doc, tree } = await parse(source);
    expect(applied(source, createForName(tree, doc, at(source, "work"), "    ")[0]!)).toBe(
      `${before}def work():\n    pass\n\n\n${after}`,
    );
  });

  it.each([
    ["comments that end the class", "\n        # done\n\n    # endregion", "\n\n# Next.\nb = 1\n"],
    ["a comment on the last line", "  # why", "\n# Next.\nb = 1\n"],
    ["a comment that ends the file", "\n    # last", ""],
  ])("creates a method below %s", async (_, comments, after) => {
    const before = `class A:\n    def a(self):\n        self.work()${comments}`;
    const source = before + after;
    const { doc, tree } = await parse(source);
    expect(applied(source, createForAttribute(tree, doc, at(source, "work"), "    ")[0]!)).toBe(
      `${before}\n\n    def work(self):\n        pass${after}`,
    );
  });
});
