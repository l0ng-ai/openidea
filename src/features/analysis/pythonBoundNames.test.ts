import { languages } from "@codemirror/language-data";
import { EditorState, type Text } from "@codemirror/state";
import type { Tree } from "@lezer/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { fileBoundNames, importNames } from "./pythonBoundNames";
import { collectBindings } from "./pythonShadowingBuiltins";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/editor/lsp/lsp", async () => {
  const { Facet } = await import("@codemirror/state");
  return { lspRequest: (run: () => Promise<unknown>) => run(), lspDoc: Facet.define() };
});
vi.mock("@/editor/lsp/rename", () => ({ startRename: vi.fn() }));
vi.mock("@/editor/lsp/hint", () => ({ showHint: vi.fn() }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [python] }));

const SOURCE = [
  "import os",
  "import sys as system",
  "from x import (a, b)",
  "from pkg import (alpha, beta as b,  # comment",
  "                  gamma)",
  "from pkg.mod import delta as d, epsilon",
  "match value:",
  "    case capture:",
  "        pass",
  "type Alias = int",
  "type Generic[T] = list[T]",
  "def f[U](arg: U) -> U:",
  "    return arg",
  "class C[V]:",
  "    pass",
].join("\n");

/** The bound names the inspections collected by walking the whole tree per inspection. */
function referenceBoundNames(tree: Tree, doc: Text): Set<string> {
  const names = new Set<string>();
  for (const binding of collectBindings(tree, doc)) names.add(binding.name);
  tree.iterate({
    enter: (ref) => {
      if (ref.name === "ImportStatement") {
        for (const name of importNames(ref.node, doc)) names.add(name);
      } else if (ref.name === "VariableName") {
        const parent = ref.node.parent?.name;
        if (parent === "CapturePattern" || parent === "TypeParam" || parent === "TypeDefinition")
          names.add(doc.sliceString(ref.from, ref.to));
      }
    },
  });
  return names;
}

describe("fileBoundNames", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("matches the reference walk over imports, aliases, captures, type aliases and type params", () => {
    const state = stateOf(SOURCE);
    const tree = completedSyntaxTree(state);
    const names = fileBoundNames(tree, state.doc);
    const expected = referenceBoundNames(tree, state.doc);
    expect([...names].sort()).toEqual([...expected].sort());
  });

  it("collects imports, aliases, match captures, type aliases, type params and bindings", () => {
    const state = stateOf(SOURCE);
    const names = fileBoundNames(completedSyntaxTree(state), state.doc);
    expect([...names].sort()).toEqual([
      "Alias",
      "C",
      "Generic",
      "T",
      "U",
      "V",
      "a",
      "alpha",
      "arg",
      "b",
      "capture",
      "d",
      "epsilon",
      "f",
      "gamma",
      "int",
      "os",
      "system",
    ]);
    // Read-only names, module names and the original names of aliased imports are not bound.
    for (const name of ["value", "beta", "delta", "list", "x", "pkg", "mod", "sys"]) {
      expect(names.has(name)).toBe(false);
    }
  });

  it("returns the same names for the same tree and fresh names for a new parse", () => {
    const source = "import os\nfrom mod import (set, other)\n";
    const state = stateOf(source);
    const tree = completedSyntaxTree(state);
    const names = fileBoundNames(tree, state.doc);
    expect([...names].sort()).toEqual(["os", "other", "set"]);
    expect(fileBoundNames(tree, state.doc)).toBe(names);

    const fresh = stateOf(source);
    const freshTree = completedSyntaxTree(fresh);
    expect(freshTree).not.toBe(tree);
    const freshNames = fileBoundNames(freshTree, fresh.doc);
    expect(freshNames).not.toBe(names);
    expect([...freshNames].sort()).toEqual([...names].sort());
  });

  it("skips the walks on a cache hit and walks again for a new parse", () => {
    const source = "import os\n";
    const state = stateOf(source);
    const tree = completedSyntaxTree(state);
    const iterate = vi.spyOn(tree, "iterate");
    const slice = vi.spyOn(state.doc, "sliceString");
    expect(fileBoundNames(tree, state.doc).has("os")).toBe(true);
    const iterateCalls = iterate.mock.calls.length;
    const sliceCalls = slice.mock.calls.length;
    expect(iterateCalls).toBeGreaterThan(0);
    expect(sliceCalls).toBeGreaterThan(0);
    fileBoundNames(tree, state.doc);
    expect(iterate).toHaveBeenCalledTimes(iterateCalls);
    expect(slice).toHaveBeenCalledTimes(sliceCalls);

    const fresh = stateOf(source);
    const freshTree = completedSyntaxTree(fresh);
    const freshIterate = vi.spyOn(freshTree, "iterate");
    const freshSlice = vi.spyOn(fresh.doc, "sliceString");
    expect(fileBoundNames(freshTree, fresh.doc).has("os")).toBe(true);
    expect(freshIterate.mock.calls.length).toBeGreaterThan(0);
    expect(freshSlice.mock.calls.length).toBeGreaterThan(0);
  });
});
