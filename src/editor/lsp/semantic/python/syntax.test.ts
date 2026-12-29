import { beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { languages } from "@codemirror/language-data";
import type { SyntaxNode } from "@lezer/common";
import { pythonSyntax } from "./syntax";

vi.mock("@codemirror/language", async (original) => {
  const actual = await original<typeof import("@codemirror/language")>();
  return {
    ...actual,
    ensureSyntaxTree: vi.fn(actual.ensureSyntaxTree),
  };
});

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const calls = () => vi.mocked(ensureSyntaxTree).mock.calls.length;

beforeEach(() => {
  vi.mocked(ensureSyntaxTree).mockClear();
});

describe("pythonSyntax", () => {
  it("returns the same tree for repeated calls on one state", () => {
    const state = EditorState.create({ doc: "x = 1\n", extensions: [python] });
    const tree = pythonSyntax(state);
    expect(tree.length).toBe(state.doc.length);
    expect(calls()).toBe(1);
    expect(pythonSyntax(state)).toBe(tree);
    expect(pythonSyntax(state)).toBe(tree);
    expect(calls()).toBe(1);
  });

  it("parses a new state after an edit and keeps the old state's tree", () => {
    const state = EditorState.create({ doc: "x = 1\n", extensions: [python] });
    const before = pythonSyntax(state);
    const edited = state.update({
      changes: { from: 0, to: state.doc.length, insert: "def f():\n    return 1\n" },
    }).state;
    const after = pythonSyntax(edited);
    expect(after).not.toBe(before);
    expect(after.length).toBe(edited.doc.length);
    let node: SyntaxNode | null = after.resolveInner(0, 1);
    while (node && node.name !== "FunctionDefinition") node = node.parent;
    expect(node).not.toBeNull();
    expect(calls()).toBe(2);
    expect(pythonSyntax(state)).toBe(before);
    expect(calls()).toBe(2);
  });

  it("does not parse a large document again on a repeated call", () => {
    const lines = Array.from({ length: 2000 }, (_, index) => `value_${index} = ${index}`);
    const state = EditorState.create({ doc: lines.join("\n"), extensions: [python] });
    const first = pythonSyntax(state);
    expect(calls()).toBe(1);
    vi.mocked(ensureSyntaxTree).mockClear();
    const second = pythonSyntax(state);
    expect(second).toBe(first);
    expect(second.length).toBe(first.length);
    expect(ensureSyntaxTree).not.toHaveBeenCalled();
  });
});
