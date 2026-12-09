import { describe, expect, it } from "vitest";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { ensureSyntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { reusableChain, syntaxCandidates, type BackendChain } from "./actions";
import { emptyStack, extendSelection, type SimpleRange } from "./model/selectionStack";

describe("reusableChain", () => {
  const chain: BackendChain = {
    counter: 3,
    pos: 10,
    ranges: [
      { from: 8, to: 14 },
      { from: 0, to: 40 },
    ],
  };

  it("reuses the backend chain while the document is unchanged and the selection covers its position", () => {
    expect(reusableChain(chain, 3, { from: 10, to: 10 })).toBe(chain.ranges);
    expect(reusableChain(chain, 3, { from: 8, to: 14 })).toBe(chain.ranges);
  });

  it("asks again after an edit or for a selection elsewhere", () => {
    expect(reusableChain(chain, 4, { from: 10, to: 10 })).toBeNull();
    expect(reusableChain(chain, 3, { from: 11, to: 20 })).toBeNull();
    expect(reusableChain(undefined, 3, { from: 10, to: 10 })).toBeNull();
  });
});

describe("syntaxCandidates", () => {
  // Backend chains from `Syntax::selection_ranges` for the same documents.
  const span = (s: string) =>
    s.split(" ").map((p) => {
      const [from, to] = p.split("-").map(Number);
      return { from: from!, to: to! };
    });

  function steps(src: string, lang: Extension, backend: SimpleRange[]) {
    const at = src.indexOf("|");
    const doc = src.replace("|", "");
    const state = EditorState.create({ doc, extensions: [lang] });
    ensureSyntaxTree(state, doc.length, 5000);
    let st = emptyStack();
    let cur = { from: at, to: at };
    const out: string[] = [];
    for (;;) {
      const r = extendSelection(st, cur, [...backend, ...syntaxCandidates(state, cur)]);
      if (!r.next) return out;
      st = r.state;
      cur = r.next;
      out.push(doc.slice(cur.from, cur.to));
    }
  }

  it("selects a block's content as whole lines, not from the brace's line end", () => {
    const got = steps(
      "class A {\n  void m() {\n    int total = compute(a + |b, c);\n    y();\n  }\n}\n",
      java(),
      span("51-52 47-52 47-55 46-56 39-56 31-56 27-57 27-66 21-70 12-70 8-72 0-72 0-73"),
    );
    expect(got.slice(6, 12)).toEqual([
      "int total = compute(a + b, c);",
      "    int total = compute(a + b, c);",
      "    int total = compute(a + b, c);\n    y();",
      "{\n    int total = compute(a + b, c);\n    y();\n  }",
      "void m() {\n    int total = compute(a + b, c);\n    y();\n  }",
      "  void m() {\n    int total = compute(a + b, c);\n    y();\n  }",
    ]);
    expect(got[12]).toBe("{\n  void m() {\n    int total = compute(a + b, c);\n    y();\n  }\n}");
  });

  it("adds IDEA's paragraph step: the statements next to the caret up to a blank line (#8473)", () => {
    const got = steps(
      "class A {\n  void save(Order order) {\n    validate(order);\n\n" +
        "    Money total = order.|total();\n    Money tax = taxes.of(total);\n" +
        "    order.setTotal(total.plus(tax));\n\n    repository.save(order);\n  }\n}\n",
      java(),
      [],
    );
    expect(got).toContain(
      "    Money total = order.total();\n    Money tax = taxes.of(total);\n    order.setTotal(total.plus(tax));",
    );
    // The blank lines keep the neighbouring statements out of the paragraph.
    const paragraph =
      "    Money total = order.total();\n    Money tax = taxes.of(total);\n    order.setTotal(total.plus(tax));";
    expect(got[got.indexOf(paragraph)]).not.toContain("validate");
  });

  it("stops at switch labels and keeps multiline statements together across internal blank lines", () => {
    const got = steps(
      "class A { void m() { switch (x) {\ncase 1:\n  a|();\n  b(\n\n    x);\ndefault:\n  c();\n} } }",
      java(),
      [],
    );
    expect(got).toContain("  a();\n  b(\n\n    x);");
    expect(got).not.toContain("case 1:\n  a();\n  b(");
    expect(got).not.toContain("  a();\n  b(");
  });

  it("keeps the paragraph inside the enclosing block", () => {
    const got = steps(
      "class A {\n  void a() {\n    x();\n    y|();\n  }\n  void b() {\n    z();\n  }\n}\n",
      java(),
      [],
    );
    const groupAt = got.indexOf("    x();\n    y();");
    expect(groupAt).toBeGreaterThanOrEqual(0);
    // Nothing from the next method is reached before the block step.
    expect(got.slice(0, groupAt + 1).some((s) => s.includes("z();"))).toBe(false);
  });

  it("trims the whitespace inside brackets without a backend", () => {
    const got = steps("function f() {\n  const t = g(\n    |a\n  );\n}\n", javascript({ typescript: true }), []);
    expect(got).toContain("a");
    expect(got).not.toContain("\n    a\n  ");
    expect(got.some((s) => s.startsWith("\n"))).toBe(false);
  });

  it("keeps the padded content for a caret in the padding, and for text that only looks bracketed", async () => {
    const sql = await languages.find((l) => l.name === "SQL")!.load();
    expect(steps("SELECT (|   1);\n", sql, []).slice(0, 2)).toEqual(["   1", "(   1)"]);
    const html = await languages.find((l) => l.name === "HTML")!.load();
    expect(steps("<pre>[  he|llo  ]</pre>\n", html, []).slice(0, 3)).toEqual(["hello", "  hello  ", "[  hello  ]"]);
    const md = await languages.find((l) => l.name === "Markdown")!.load();
    expect(steps("See [  he|llo  ](/url) now.\n", md, [])).toContain("  hello  ](/url");
  });
});
