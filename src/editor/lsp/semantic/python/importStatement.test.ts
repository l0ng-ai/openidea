import { beforeEach, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import type { Location } from "@/bindings";

const files = vi.hoisted(() => ({ readFileLines: vi.fn() }));
const ipc = vi.hoisted(() => ({ navPythonModule: vi.fn() }));
vi.mock("../../files", () => files);
vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  commands: ipc,
}));

const { importableNameAt, pythonImportStatement } = await import("./importStatement");

/** The statement for the symbol at `|` of `source`, declared at `|` of `declaration`. */
async function statement(
  source: string,
  declaration: string,
  module: string | null = "shop.pricing",
  file = "/shop/app.py",
) {
  const pos = source.indexOf("|");
  const at = declaration.indexOf("|");
  const before = declaration.slice(0, at).split("\n");
  const start = { line: before.length - 1, col: before.at(-1)!.length };
  files.readFileLines.mockResolvedValue(declaration.replace("|", "").split("\n"));
  ipc.navPythonModule.mockResolvedValue({ status: "ok", data: module });
  const loc: Location = { path: "/shop/pricing.py", range: { start, end: start } };
  return pythonImportStatement(file, source.replace("|", ""), pos, async () => loc);
}

beforeEach(() => vi.clearAllMocks());

describe("import statement of a documented Python symbol", () => {
  it("names the module this file imports the symbol from", async () => {
    expect(await statement("from shop import total\nto|tal(1)", "def |total(x): ...")).toBe("from shop import total");
    expect(await statement("from shop import total as t\n|t(1)", "def |total(x): ...")).toBe("from shop import total");
    expect(await statement("import numpy as np\nnp.arr|ay([1])", "def |array(x): ...")).toBe("from numpy import array");
    expect(await statement("import os\nos.path.jo|in('a')", "if sys.platform:\n    def |join(a): ...")).toBe(
      "from os.path import join",
    );
    expect(ipc.navPythonModule).not.toHaveBeenCalled();
  });

  it("names the project module that declares it otherwise", async () => {
    expect(await statement("def to|tal(x): ...", "def |total(x): ...")).toBe("from shop.pricing import total");
    expect(await statement("from .pricing import total\nto|tal(1)", "async def |total(x): ...")).toBe(
      "from shop.pricing import total",
    );
    expect(await statement("from shop.pricing import *\nRA|TE", "|RATE: float = 0.2")).toBe(
      "from shop.pricing import RATE",
    );
    expect(await statement("from .pricing import total as t\n|t(1)", "def |total(x): ...")).toBe(
      "from shop.pricing import total",
    );
    expect(await statement("from . import pricing\npricing.to|tal(1)", "def |total(x): ...")).toBe(
      "from shop.pricing import total",
    );
    expect(ipc.navPythonModule).toHaveBeenCalledWith("/shop/pricing.py");
  });

  it("does not take an import of the same name for the declared symbol", async () => {
    const fallback = "try:\n    from fastlib import total\nexcept ImportError:\n    def |total(x): ...";
    expect(await statement(fallback, fallback, "shop.pricing", "/shop/pricing.py")).toBe(
      "from shop.pricing import total",
    );
    // Which of the two the server resolved is not known.
    const either = "try:\n    from tomllib import loads\nexcept ImportError:\n    from tomli import loads\nlo|ads('')";
    expect(await statement(either, "def |loads(s): ...", null)).toBeNull();
    expect(await statement(either.replaceAll("tomli ", "tomllib "), "def |loads(s): ...", null)).toBe(
      "from tomllib import loads",
    );
  });

  it("is absent for a symbol no project module declares", async () => {
    expect(await statement("pri|nt(1)", "def |print(x): ...", null)).toBeNull();
  });

  it("is absent for modules, members, parameters and unresolved names", async () => {
    // The definition of a module is the start of its file, whatever stands there.
    expect(await statement("import shop\nsh|op.total(1)", "|RATE = 1")).toBeNull();
    expect(await statement("from shop import pricing\npric|ing.total(1)", "|RATE = 1")).toBeNull();
    expect(await statement("import total\nto|tal.x", "|total = 1")).toBeNull();
    expect(await statement("order.to|tal()", "class Order:\n    def |total(self): ...")).toBeNull();
    expect(await statement("def f(ra|te): ...", "def f(|rate): ...")).toBeNull();
    expect(await pythonImportStatement("/a.py", "total", 1, async () => null)).toBeNull();
    expect(await pythonImportStatement("/a.py", "1 + 2", 1, async () => null)).toBeNull();
  });

  it("parses a document snapshot's imports once across repeated resolutions", async () => {
    const source = Text.of(["from shop import total", "total(1)"]);
    const pos = source.toString().indexOf("total(1)") + 2;
    files.readFileLines.mockResolvedValue(["def total(x): ..."]);
    const loc: Location = { path: "/shop/pricing.py", range: { start: { line: 0, col: 4 }, end: { line: 0, col: 4 } } };
    const scans = vi.spyOn(Text.prototype, "iterLines");
    try {
      expect(await pythonImportStatement("/shop/app.py", source, pos, async () => loc)).toBe("from shop import total");
      expect(await pythonImportStatement("/shop/app.py", source, pos, async () => loc)).toBe("from shop import total");
      expect(files.readFileLines).toHaveBeenCalledTimes(1);
      expect(scans).toHaveBeenCalledTimes(1);
    } finally {
      scans.mockRestore();
    }
  });

  it("parses imports again after the document snapshot changes", async () => {
    const before = Text.of(["from shop import total", "total(1)"]);
    const after = Text.of(["from other import total", "total(1)"]);
    const pos = before.toString().indexOf("total(1)") + 2;
    files.readFileLines.mockResolvedValue(["def total(x): ..."]);
    const loc: Location = { path: "/shop/pricing.py", range: { start: { line: 0, col: 4 }, end: { line: 0, col: 4 } } };
    const scans = vi.spyOn(Text.prototype, "iterLines");
    try {
      expect(await pythonImportStatement("/shop/app.py", before, pos, async () => loc)).toBe("from shop import total");
      expect(await pythonImportStatement("/shop/app.py", after, pos, async () => loc)).toBe("from other import total");
      expect(scans).toHaveBeenCalledTimes(2);
    } finally {
      scans.mockRestore();
    }
  });
});

describe("importable declarations", () => {
  const at = (text: string) => {
    const before = text.slice(0, text.indexOf("|")).split("\n");
    return importableNameAt(text.replace("|", "").split("\n"), before.length - 1, before.at(-1)!.length);
  };

  it.each([
    ["class |Order(Base):", "Order"],
    ["|def total():", "total"],
    ["type |Rows = list[int]", "Rows"],
    ["|type = 1", "type"],
    ["|größe = 1", "größe"],
    ["try:\n    import a\nexcept ImportError:\n\n    # none\n    |a = None", "a"],
    ["if A:\n    x = 1\nelse:\n    if B:\n        def |f(): ...", "f"],
  ])("finds the name of %j", (text, name) => expect(at(text)).toBe(name));

  it.each([
    "def f():\n    |x = 1",
    "def f(\n    |x: int,\n): ...",
    "class A:\n    if B:\n        def |f(self): ...",
    "if __name__ == '__main__':\n    |args = 1",
    "|x == 1",
    "|print(1)",
    "from a import |b",
    "",
  ])("rejects %j", (text) => expect(at(text)).toBeNull());
});
