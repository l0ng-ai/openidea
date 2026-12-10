import { describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { ExpressionAt, Range } from "@/bindings";

const text = "class A {\n  void f() {\n    model.call(msg);\n    return msg;\n    a(); b();\n  }\n}";
const doc = Text.of(text.split("\n"));
const off = (p: { line: number; col: number }) => doc.line(p.line + 1).from + p.col;
const rng = (from: number, to: number): Range => {
  const a = doc.lineAt(from);
  const b = doc.lineAt(to);
  return { start: { line: a.number - 1, col: from - a.from }, end: { line: b.number - 1, col: to - b.from } };
};
const node = (from: number, to: number) => ({
  kind: "x",
  range: rng(from, to),
  field: null,
  named: true,
  error: false,
  missing: false,
  hasError: false,
});

/** Exact expressions of the test text, each with its statement. */
const EXPRESSIONS: Array<[string, string]> = [
  ["model.call(msg)", "model.call(msg);"],
  ["msg", "return msg;"],
];

vi.mock("@/editor/structure", () => ({
  structure: {
    expressionAt: vi.fn(async (_doc: number, range: Range): Promise<ExpressionAt> => {
      const from = off(range.start);
      const to = off(range.end);
      const hit = EXPRESSIONS.find(([e]) => text.slice(from, to) === e && text.indexOf(e, from) === from);
      if (!hit)
        return {
          expression: null,
          exact: false,
          candidates: [],
          statement: null,
          block: null,
          functionBoundary: null,
          hasError: false,
        };
      const s = text.lastIndexOf(hit[1], from + hit[0].length);
      return {
        expression: node(from, to),
        exact: true,
        candidates: [],
        statement: node(s, s + hit[1].length),
        block: null,
        functionBoundary: null,
        hasError: false,
      };
    }),
  },
}));
vi.mock("@/editor/lsp/lsp", async (orig) => ({
  ...(await orig<typeof import("@/editor/lsp/lsp")>()),
  docOf: () => ({ doc: 1, path: "/p/A.java", language: "java", readOnly: false }),
}));

const { selectStatementExpression } = await import("./refactorThis");

async function narrowed(selected: string, nth = 0): Promise<string> {
  let from = -1;
  for (let i = 0; i <= nth; i++) from = text.indexOf(selected, from + 1);
  const view = new EditorView({
    state: EditorState.create({ doc: text, selection: { anchor: from, head: from + selected.length } }),
  });
  await selectStatementExpression(view);
  const sel = view.state.selection.main;
  view.destroy();
  return text.slice(sel.from, sel.to);
}

describe("selectStatementExpression", () => {
  it("selects the expression of a selected expression or return statement", async () => {
    expect(await narrowed("model.call(msg);")).toBe("model.call(msg)");
    expect(await narrowed("    model.call(msg);\n")).toBe("model.call(msg)");
    expect(await narrowed("return msg;")).toBe("msg");
  });

  it("leaves other selections alone", async () => {
    expect(await narrowed("model.call(msg)")).toBe("model.call(msg)");
    expect(await narrowed("a(); b();")).toBe("a(); b();");
    // Part of a statement, not all of it.
    expect(await narrowed("msg);")).toBe("msg);");
  });
});
