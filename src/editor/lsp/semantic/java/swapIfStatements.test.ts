import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { swapIfStatementsChange } from "./swapIfStatements";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");

afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** A Java editor with the caret at `|`, or the text between two of them selected. */
function editor(marked: string, { readOnly = false } = {}): EditorView {
  const [before, selected, after] = marked.split("|") as [string, string, string?];
  const ctx: EditorDocContext = { doc: 3, path: "/p/A.java", language: "java", uiMode: "java", readOnly };
  const state = EditorState.create({
    doc: before + selected + (after ?? ""),
    selection: { anchor: before.length, head: before.length + (after === undefined ? 0 : selected.length) },
    extensions: [lspDoc.of(ctx), javaWithInjections(), history()],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const intention = (view: EditorView) =>
  languageSemantics("java")!.intentions!(view).find((i) => i.id === "java.swapIfStatements");

/** The document after running the intention at `|`, or null when it isn't offered. */
function swapped(marked: string, options?: Parameters<typeof editor>[1]): string | null {
  const view = editor(marked, options);
  const found = intention(view);
  if (!found) return null;
  void found.run();
  return view.state.doc.toString();
}

/** `code` with the caret in the middle of its `n`-th `else`. */
function markElse(code: string, n = 1): string {
  let at = -1;
  for (let i = 0; i < n; i++) at = code.indexOf("else", at + 1);
  return `${code.slice(0, at + 2)}|${code.slice(at + 2)}`;
}

describe("Swap 'if' statements", () => {
  it("swaps the conditions and then-branches of an else-if chain, and undoes in one step", () => {
    const source = "if (a) {\n    A();\n} |else if (b) {\n    B();\n} else {\n    C();\n}";
    const view = editor(source);
    const found = intention(view)!;
    expect(found).toMatchObject({ id: "java.swapIfStatements", label: "Swap 'if' statements", icon: "bulb" });
    void found.run();
    expect(view.state.doc.toString()).toBe("if (b) {\n    B();\n} else if (a) {\n    A();\n} else {\n    C();\n}");
    undo(view);
    expect(view.state.doc.toString()).toBe(source.replace("|", ""));
  });

  it("keeps the final else with the inner if, and works without one", () => {
    expect(swapped("if (a) a(); el|se if (b) b(); else c();")).toBe("if (b) b(); else if (a) a(); else c();");
    expect(swapped("if (a) a(); el|se if (b) b();")).toBe("if (b) b(); else if (a) a();");
  });

  it("isn't offered when the else would move to an if inside the branch", () => {
    expect(swapped("if (a) a(); el|se if (b) if (c) c();")).toBeNull();
    expect(swapped("if (a) a(); el|se if (b) for (;;) if (c) c();")).toBeNull();
    expect(swapped("if (a) a(); el|se if (b) if (c) c(); else d();")).toBe(
      "if (b) if (c) c(); else d(); else if (a) a();",
    );
    expect(swapped("if (a) a(); el|se if (b) { if (c) c(); }")).toBe("if (b) { if (c) c(); } else if (a) a();");
  });

  it("swaps blocks with single statements", () => {
    expect(swapped("if (a) { a(); } el|se if (b) b();")).toBe("if (b) b(); else if (a) { a(); }");
    expect(swapped("if (a) a(); el|se if (b) { b(); }")).toBe("if (b) { b(); } else if (a) a();");
    expect(swapped("if (a) a(); el|se if (b) ;")).toBe("if (b) ; else if (a) a();");
  });

  it("keeps the layout of multi-line branches and the whitespace inside parentheses", () => {
    const source = ["if (a) {", "    a();", "} el|se if (b) {", "    b();", "} else {", "    c();", "}"].join("\n");
    expect(swapped(source)).toBe(
      ["if (b) {", "    b();", "} else if (a) {", "    a();", "} else {", "    c();", "}"].join("\n"),
    );
    expect(swapped("if (a)\n    a();\nel|se if (b)\n    b();")).toBe("if (b)\n    b();\nelse if (a)\n    a();");
    expect(swapped("if ( a ) { a(); } el|se if (b) { b(); }")).toBe("if ( b ) { b(); } else if (a) { a(); }");
  });

  it("swaps each adjacent pair in a chain of else-ifs", () => {
    const chain = "if (a) a(); else if (b) b(); else if (c) c(); else d();";
    expect(swapped(markElse(chain, 1))).toBe("if (b) b(); else if (a) a(); else if (c) c(); else d();");
    expect(swapped(markElse(chain, 2))).toBe("if (a) a(); else if (c) c(); else if (b) b(); else d();");
    expect(swapped("if (a) { a(); } el|se if (b) { b(); } else if (c) { c(); } else { d(); }")).toBe(
      "if (b) { b(); } else if (a) { a(); } else if (c) { c(); } else { d(); }",
    );
    expect(swapped("if (a) { a(); } else if (b) { b(); } el|se if (c) { c(); } else { d(); }")).toBe(
      "if (a) { a(); } else if (c) { c(); } else if (b) { b(); } else { d(); }",
    );
  });

  it("is offered on the else keyword and not in the surrounding whitespace", () => {
    expect(swapped("if (a) a(); |else if (b) b();")).toBe("if (b) b(); else if (a) a();");
    expect(swapped("if (a) a(); else| if (b) b();")).toBe("if (b) b(); else if (a) a();");
    expect(swapped("if (a) a(); | else if (b) b();")).toBeNull();
    expect(swapped("if (a) a(); else |if (b) b();")).toBeNull();
  });

  it("is not offered on the if, the conditions or the branches", () => {
    expect(swapped("i|f (a) a(); else if (b) b(); else c();")).toBeNull();
    expect(swapped("if (|a) a(); else if (b) b(); else c();")).toBeNull();
    expect(swapped("if (a|) a(); else if (b) b(); else c();")).toBeNull();
    expect(swapped("if (a) a(|); else if (b) b(); else c();")).toBeNull();
    expect(swapped("if (a) a(); else i|f (b) b(); else c();")).toBeNull();
    expect(swapped("if (a) a(); else if (|b) b(); else c();")).toBeNull();
    expect(swapped("if (a) a(); else if (b|) b(); else c();")).toBeNull();
    expect(swapped("if (a) a(); else if (b) b(|); else c();")).toBeNull();
    expect(swapped("if (a) a(); else if (b) b(); else c(|);")).toBeNull();
  });

  it("is not offered on a final else, an else block or a plain else branch", () => {
    expect(swapped("if (a) a(); el|se b();")).toBeNull();
    expect(swapped("if (a) a(); el|se { b(); }")).toBeNull();
    expect(swapped("if (a) a(); el|se { if (b) b(); }")).toBeNull();
    expect(swapped("if (a) a(); else if (b) b(); el|se c();")).toBeNull();
    expect(swapped("if (a) a(); else if (b) b(); el|se { c(); }")).toBeNull();
  });

  it("is not offered on the else of a dangling else with a plain branch, but still on an else-if", () => {
    expect(swapped("if (a) if (b) x(); el|se y();")).toBeNull();
    expect(swapped("if (a) if (b) x(); el|se if (c) y();")).toBe("if (a) if (c) y(); else if (b) x();");
  });

  it("keeps comments with the conditions and branches they are in", () => {
    // `||` cannot appear here: `editor` splits the marked source on `|`.
    expect(swapped("if (a /* outer */ && x) a(); el|se if (b /* inner */ && y) b();")).toBe(
      "if (b /* inner */ && y) b(); else if (a /* outer */ && x) a();",
    );
    expect(swapped("if (a) { // A\n    a();\n} el|se if (b) { /* B */ b(); }")).toBe(
      "if (b) { /* B */ b(); } else if (a) { // A\n    a();\n}",
    );
    expect(swapped("if (a) x(/* c */); el|se if (b) y();")).toBe("if (b) y(); else if (a) x(/* c */);");
  });

  it("moves a comment beside the condition with it", () => {
    expect(swapped("if (/* A */ a) a(); el|se if (b) b();")).toBe("if (b) b(); else if (/* A */ a) a();");
    expect(swapped("if (a) a(); el|se if (/* B */ b /* C */) b();")).toBe(
      "if (/* B */ b /* C */) b(); else if (a) a();",
    );
    expect(swapped("if (/* A */ a) a(); el|se if (/* B */ b) b();")).toBe(
      "if (/* B */ b) b(); else if (/* A */ a) a();",
    );
  });

  it("moves a comment between the condition and the branch with the branch", () => {
    expect(swapped("if (a) /* A */ a(); el|se if (b) b();")).toBe("if (b) b(); else if (a) /* A */ a();");
    expect(swapped("if (a) // A\n    a();\nel|se if (b) { // B\n    b();\n}")).toBe(
      "if (b) { // B\n    b();\n}\nelse if (a) // A\n    a();",
    );
    expect(swapped("if (a) { a(); } el|se if (b) // B\n{ b(); }")).toBe("if (b) // B\n{ b(); } else if (a) { a(); }");
  });

  it("keeps the closing parenthesis out of a line comment", () => {
    expect(swapped("if (a // A\n    ) a(); el|se if (b) b();")).toBe("if (b) b(); else if (a // A\n    ) a();");
    expect(swapped("if (a) a(); el|se if ( // B\n    b) b();")).toBe("if (// B\n    b) b(); else if ( a) a();");
  });

  it("isn't offered when a pattern variable of one condition is used by the other if", () => {
    expect(swapped("if (!(o instanceof String s)) a(); el|se if (s.isEmpty()) b();")).toBeNull();
    expect(swapped("if (!(o instanceof String s)) a(); el|se if (b) b(s);")).toBeNull();
    // Swapped, `s` in the second `if` would be the pattern variable instead of the field.
    expect(swapped("if (s == null) a(); el|se if (!(o instanceof String s)) b();")).toBeNull();
    expect(swapped("if (o instanceof A s) a(s); el|se if (!(p instanceof B s)) b();")).toBeNull();
  });

  it("is still offered when the pattern variables stay with their own if", () => {
    expect(swapped("if (o instanceof A x) a(x); el|se if (o instanceof B x) b(x);")).toBe(
      "if (o instanceof B x) b(x); else if (o instanceof A x) a(x);",
    );
    expect(swapped("if (n == 0 /* n */ && x) a(); el|se if (!(o instanceof String s)) b(); else c(s);")).toBe(
      "if (!(o instanceof String s)) b(); else if (n == 0 /* n */ && x) a(); else c(s);",
    );
    expect(swapped("if (!(o instanceof A _)) a(); el|se if (!(p instanceof B _)) b();")).toBe(
      "if (!(p instanceof B _)) b(); else if (!(o instanceof A _)) a();",
    );
    expect(swapped("if (!(o instanceof A x)) a(); el|se if (b) f(B::x);")).toBe(
      "if (b) f(B::x); else if (!(o instanceof A x)) a();",
    );
    expect(swapped("if (!(o instanceof A x)) a(); el|se if (b) f(x::y);")).toBeNull();
    expect(swapped("if (!(o instanceof A x)) a(); el|se if (b.x) x();")).toBe(
      "if (b.x) x(); else if (!(o instanceof A x)) a();",
    );
    expect(swapped("if (!(o instanceof A x) && c) a(); el|se if (x) b();")).toBe(
      "if (x) b(); else if (!(o instanceof A x) && c) a();",
    );
  });

  it("follows pattern variables through or, not and parentheses", () => {
    // `editor` splits the marked source on `|`.
    const change = (source: string) => {
      const state = EditorState.create({ doc: source, extensions: [javaWithInjections()] });
      ensureSyntaxTree(state, state.doc.length, 5000);
      return swapIfStatementsChange(state, source.indexOf("else") + 2);
    };
    expect(change("if (!(!(o instanceof A x && c))) a(); else if (x) b();")).not.toBeNull();
    expect(change("if (c || !(o instanceof A x)) a(); else if (x.ok()) b();")).toBeNull();
    expect(change("if (c || /* no */ (!(o instanceof A x))) a(); else if (d) b(x);")).toBeNull();
    expect(change("if (c || o instanceof A x) a(); else if (x) b();")).not.toBeNull();
  });

  it("is not offered while the parse has errors", () => {
    expect(swapped("if (a) { x(; } el|se if (b) y();")).toBeNull();
    expect(swapped("if (a) { x(); } el|se if (b) { y(; }")).toBeNull();
    expect(swapped("if (a + ) { x(); } el|se if (b) y();")).toBeNull();
  });

  it("is not offered for a selection or in a read-only editor", () => {
    expect(intention(editor("if (a) a(); el|se| if (b) b();"))).toBeUndefined();
    expect(intention(editor("if (a) a(); |else| if (b) b();"))).toBeUndefined();
    expect(swapped("if (a) a(); el|se if (b) b();", { readOnly: true })).toBeNull();
  });

  it("keeps the caret on the else keyword", () => {
    const view = editor("if (cond) doIt(); el|se if (b) b();");
    void intention(view)!.run();
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("if (b) b(); el");
    expect(view.state.sliceDoc(head)).toBe("se if (cond) doIt();");
  });

  it("does nothing when the else-if is gone by the time it runs", () => {
    const view = editor("if (a) a(); el|se if (b) b();");
    const found = intention(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "int n = 1;" } });
    void found.run();
    expect(view.state.doc.toString()).toBe("int n = 1;");
  });
});
