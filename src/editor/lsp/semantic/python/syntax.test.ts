import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { SyntaxNode } from "@lezer/common";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../../lsp";
import { pythonDocstringIntentions } from "./docstring";
import { pythonDocstringTypeIntentions } from "./docstringTypes";
import { pythonForToComprehensionIntentions } from "./forToComprehension";
import { pythonLambdaIntentions } from "./lambdaToFunction";
import { pythonSyntax } from "./syntax";
import "./index";

vi.mock("@codemirror/language", async (original) => {
  const actual = await original<typeof import("@codemirror/language")>();
  return {
    ...actual,
    ensureSyntaxTree: vi.fn(actual.ensureSyntaxTree),
  };
});

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const calls = () => vi.mocked(ensureSyntaxTree).mock.calls.length;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

beforeEach(() => {
  vi.mocked(ensureSyntaxTree).mockClear();
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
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

  it("parses the full document once across the Python intention providers", () => {
    const state = EditorState.create({
      doc: "def f():\n    return 1\n",
      selection: { anchor: 4 },
      extensions: [python, lspDoc.of(ctx)],
    });
    const view = new EditorView({ state });
    views.push(view);
    pythonForToComprehensionIntentions(view);
    pythonLambdaIntentions(view);
    pythonDocstringTypeIntentions(view);
    pythonDocstringIntentions(view);
    const fullParses = vi.mocked(ensureSyntaxTree).mock.calls.filter(([, upto]) => upto === state.doc.length);
    expect(fullParses).toHaveLength(1);
    // The docstring provider's caret-bounded probe is the only other call.
    expect(calls()).toBe(2);
  });
});
