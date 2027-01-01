import { syntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { describe, expect, it, vi } from "vitest";
import { completedSyntaxState } from "@/test/syntax";
import { nodesNamed } from "./pythonNodes";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const treeOf = (source: string): Tree =>
  syntaxTree(completedSyntaxState(EditorState.create({ doc: source, extensions: [python] })));

const SOURCE = [
  "x = 1",
  "def outer():",
  "    y = 2",
  "    def inner():",
  "        z = 3",
  "    return inner",
  "",
  "class C:",
  "    a = 4",
  "    def method(self):",
  "        self.b = 5",
].join("\n");

/** The nodes of `name` in `tree`, collected the way the inspections used to walk it. */
function walkNamed(tree: Tree, name: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name === name) out.push(ref.node);
    },
  });
  return out;
}

const positions = (nodes: readonly SyntaxNode[]) => nodes.map((node) => [node.name, node.from, node.to]);

describe("nodesNamed", () => {
  it("returns the same nodes in the same pre-order as a filtered tree walk", () => {
    const tree = treeOf(SOURCE);
    for (const name of ["AssignStatement", "FunctionDefinition", "ClassDefinition", "VariableName"]) {
      expect(positions(nodesNamed(tree, name))).toEqual(positions(walkNamed(tree, name)));
    }
    expect(nodesNamed(tree, "AssignStatement").map((node) => SOURCE.slice(node.from, node.to))).toEqual([
      "x = 1",
      "y = 2",
      "z = 3",
      "a = 4",
      "self.b = 5",
    ]);
    const functions = nodesNamed(tree, "FunctionDefinition");
    expect(functions.map((node) => SOURCE.slice(node.from, node.to).trimStart().split("\n")[0])).toEqual([
      "def outer():",
      "def inner():",
      "def method(self):",
    ]);
  });

  it("returns an empty array for a name that occurs nowhere", () => {
    const tree = treeOf(SOURCE);
    expect(nodesNamed(tree, "DecoratedStatement")).toEqual([]);
  });

  it("walks each tree once across names and once per tree", () => {
    const tree = treeOf(SOURCE);
    const other = treeOf("y = 2\n");
    const spy = vi.spyOn(tree, "iterate");
    nodesNamed(tree, "AssignStatement");
    nodesNamed(tree, "FunctionDefinition");
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();

    const otherSpy = vi.spyOn(other, "iterate");
    nodesNamed(other, "AssignStatement");
    expect(otherSpy).toHaveBeenCalledTimes(1);
    nodesNamed(other, "VariableName");
    expect(otherSpy).toHaveBeenCalledTimes(1);
    otherSpy.mockRestore();
  });
});
