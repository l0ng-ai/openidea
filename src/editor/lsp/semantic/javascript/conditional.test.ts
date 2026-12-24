import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, readOnly = false, language: Extension = javascript({ typescript: true, jsx: true })) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/a.tsx", language: "typescript", uiMode: "typescript", readOnly };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [lspDoc.of(ctx), language],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const actionsOf = (view: EditorView) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).filter((i) =>
    ["javascript.ifToConditional", "javascript.conditionalToIf"].includes(i.id),
  );

/** The code after the action at `¦`, with the new caret as `¦`, or null when none is offered. */
function rewritten(marked: string, language?: Extension): string | null {
  const view = mount(marked, false, language);
  const [action] = actionsOf(view);
  if (!action) return null;
  void action.run();
  const { head } = view.state.selection.main;
  return `${view.state.sliceDoc(0, head)}¦${view.state.sliceDoc(head)}`;
}

describe("Replace 'if else' with '?:'", () => {
  it.each([
    ["¦if (a) { return 1; } else { return 2; }", "return a ¦? 1 : 2;"],
    ["if (¦a) return 1; else return 2;", "return a ¦? 1 : 2;"],
    ["if (a¦) x = 1; else { x = 2; }", "x = a ¦? 1 : 2;"],
    ["¦if (a) x += 1; else x += 2;", "x += a ¦? 1 : 2;"],
    ["¦if (f()) this.x = 1; else this.x = 2;", "this.x = f() ¦? 1 : 2;"],
    ["¦if (f()) x = 1; else x = 2;", "x = f() ¦? 1 : 2;"],
    ["¦if (a.b) o.list[i] = 1; else o.list[i] = 2;", "o.list[i] = a.b ¦? 1 : 2;"],
    ["if (a) return 0; else ¦if (b) return 1; else return 2;", "if (a) return 0; else return b ¦? 1 : 2;"],
  ])("rewrites %s", (code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it.each([
    ["¦if (x = f()) return 1; else return 2;", "return (x = f()) ¦? 1 : 2;"],
    ["¦if (a ? b : c) return 1; else return 2;", "return (a ? b : c) ¦? 1 : 2;"],
    ["¦if (a, b) return 1; else return 2;", "return (a, b) ¦? 1 : 2;"],
    ["¦if (a as T) return 1; else return 2;", "return (a as T) ¦? 1 : 2;"],
    ["¦if (a && b as T) return -1; else return 2;", "return (a && b as T) ¦? -1 : 2;"],
    ["¦if (a ?? b) return 1; else return 2;", "return a ?? b ¦? 1 : 2;"],
    ["¦if (a) return b, c; else return d, e;", "return a ¦? (b, c) : (d, e);"],
    ["¦if (a) return () => 1; else return x = 2;", "return a ¦? () => 1 : x = 2;"],
  ])("adds the parentheses %s needs", (code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it("keeps the style without semicolons, unless the next line would continue the statement", () => {
    expect(rewritten("¦if (a) {\n  x = 1\n} else {\n  x = 2\n}\nfoo()")).toBe("x = a ¦? 1 : 2\nfoo()");
    expect(rewritten("¦if (a) {\n  x = 1\n} else {\n  x = 2\n}\n(foo)()")).toBe("x = a ¦? 1 : 2;\n(foo)()");
    expect(rewritten("¦if (a) {\n  x = 1\n} else {\n  x = 2\n} foo()")).toBe("x = a ¦? 1 : 2; foo()");
  });

  it("moves the lines of a value to the indentation of the statement, but not those of a string", () => {
    expect(rewritten("  ¦if (a) {\n    return f({\n      b,\n    });\n  } else {\n    return `x\n      y`;\n  }")).toBe(
      "  return a ¦? f({\n    b,\n  }) : `x\n      y`;",
    );
  });

  it.each([
    ["no else", "¦if (a) return 1;"],
    ["different targets", "¦if (a) x = 1; else y = 2;"],
    ["different operators", "¦if (a) x = 1; else x += 2;"],
    ["a return and an assignment", "¦if (a) return 1; else x = 2;"],
    ["a return without a value", "¦if (a) return; else return 2;"],
    ["more statements", "¦if (a) { f(); return 1; } else return 2;"],
    ["an empty branch", "¦if (a) {} else return 2;"],
    ["calls", "¦if (a) f(); else g();"],
    ["a comment in a branch", "¦if (a) {\n  // why\n  return 1;\n} else return 2;"],
    ["a comment in front of a value", "¦if (a) return /* b */ 1; else return 2;"],
    ["a condition that may change the target", "¦if (next()) list[i] = 1; else list[i] = 2;"],
    ["a condition that may change the old value", "¦if (next()) x += 1; else x += 2;"],
    ["a condition that may not be evaluated", "¦if (o.y) x ??= 1; else x ??= 2;"],
    ["a target that may change the condition", "¦if (a) list[i++] = 1; else list[i++] = 2;"],
    ["a target that could continue the line above", "¦if (a) (b as T).x = 1; else (b as T).x = 2;"],
    ["a destructuring target", "¦if (a) [x] = b; else [x] = c;"],
    ["the caret in a branch", "if (a) { ¦return 1; } else { return 2; }"],
    ["a syntax error", "¦if (a) return 1 +; else return 2;"],
  ])("isn't offered with %s", (_, code) => {
    expect(rewritten(code)).toBeNull();
  });

  it("keeps a comment inside a value", () => {
    expect(rewritten("¦if (a) return f(/* b */ 1); else return 2;")).toBe("return a ¦? f(/* b */ 1) : 2;");
  });
});

describe("Replace '?:' with 'if else'", () => {
  it.each([
    ["return a ¦? 1 : 2;", "¦if (a) {\n  return 1;\n} else {\n  return 2;\n}"],
    ["return a ? 1 ¦: 2;", "¦if (a) {\n  return 1;\n} else {\n  return 2;\n}"],
    ["return (a) ?¦ 1 : 2", "¦if (a) {\n  return 1\n} else {\n  return 2\n}"],
    ["o.x += a ¦? 1 : 2;", "¦if (a) {\n  o.x += 1;\n} else {\n  o.x += 2;\n}"],
    ["const x: T = a ¦? 1 : 2;", "let x: T;\n¦if (a) {\n  x = 1;\n} else {\n  x = 2;\n}"],
    ["let x: T | null = a ¦? 1 : 2;", "let x: T | null;\n¦if (a) {\n  x = 1;\n} else {\n  x = 2;\n}"],
    ["var x = a ¦? 1 : 2", "var x\n¦if (a) {\n  x = 1\n} else {\n  x = 2\n}"],
    ["a ¦? f() : g();", "¦if (a) {\n  f();\n} else {\n  g();\n}"],
    ["return a ¦? 1 : b ? 2 : 3;", "¦if (a) {\n  return 1;\n} else {\n  return b ? 2 : 3;\n}"],
    ["return (\n  a ¦? 1 : 2\n);", "¦if (a) {\n  return 1;\n} else {\n  return 2;\n}"],
    [
      "switch (a) {\n  case 1:\n    return b ¦? 1 : 2;\n}",
      "switch (a) {\n  case 1:\n    ¦if (b) {\n      return 1;\n    } else {\n      return 2;\n    }\n}",
    ],
  ])("rewrites %s", (code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it("puts the statement in braces when it is the body of another one", () => {
    expect(rewritten("if (a) return b ¦? 1 : 2;\nelse f();")).toBe(
      "if (a) {\n  ¦if (b) {\n    return 1;\n  } else {\n    return 2;\n  }\n}\nelse f();",
    );
  });

  it("doesn't start a statement with a brace, a function or a class", () => {
    expect(rewritten("a ¦? {}.b() : function () {}();")).toBe(
      "¦if (a) {\n  ({}.b());\n} else {\n  (function () {}());\n}",
    );
  });

  it("aligns values that take several lines", () => {
    expect(rewritten("  return a\n    ¦? f({\n        b,\n      })\n    : c\n        .d()\n        .e();")).toBe(
      "  ¦if (a) {\n    return f({\n      b,\n    });\n  } else {\n    return c\n      .d()\n      .e();\n  }",
    );
    expect(rewritten("return a ¦? (\n  <b>\n    {c}\n  </b>\n) : null;")).toBe(
      "¦if (a) {\n  return (\n    <b>\n      {c}\n    </b>\n  );\n} else {\n  return null;\n}",
    );
    expect(rewritten("x = a ¦? f(`\nb`, {\n    c,\n  }) : 2;")).toBe(
      "¦if (a) {\n  x = f(`\nb`, {\n    c,\n  });\n} else {\n  x = 2;\n}",
    );
  });

  it("aligns a condition that takes several lines", () => {
    expect(rewritten("  const x =\n    a &&\n    b\n      ¦? 1\n      : 2;")).toBe(
      "  let x;\n  ¦if (a &&\n    b) {\n    x = 1;\n  } else {\n    x = 2;\n  }",
    );
  });

  it.each([
    ["an argument", "f(a ¦? 1 : 2);"],
    ["an operand", "return 1 + (a ¦? 1 : 2);"],
    ["the inner of two", "return a ? 1 : b ¦? 2 : 3;"],
    ["an arrow function's value", "const f = () => a ¦? 1 : 2;"],
    ["one of several variables", "let x = a ¦? 1 : 2, y;"],
    ["an exported variable", "export const x = a ¦? 1 : 2;"],
    ["a variable of a for", "for (let i = a ¦? 1 : 2; ; ) {}"],
    ["a destructured value", "const { x } = a ¦? b : c;"],
    ["an assignment inside an expression", "f(x = a ¦? 1 : 2);"],
    ["a condition that may change the target", "list[i] = next() ¦? 1 : 2;"],
    ["a condition that may not be evaluated", "x ??= o.y ¦? 1 : 2;"],
    ["a yielded value", "function* f() { yield a ¦? 1 : 2; }"],
    ["an assigned yield", "function* f() { x = yield a ¦? 1 : 2; }"],
    ["a comment next to an operator", "return a // why\n  ¦? 1 : 2;"],
    ["a comment in front of a value", "return a ¦? /* b */ 1 : 2;"],
    ["the caret elsewhere", "return a ? ¦1 : 2;"],
    ["an optional property", "type A = { b¦?: string };"],
    ["a conditional type", "type A = B extends C ¦? D : E;"],
    ["a syntax error", "return a ¦? 1 : ;"],
  ])("isn't offered for %s", (_, code) => {
    expect(rewritten(code)).toBeNull();
  });
});

describe("in a Svelte component", () => {
  it.each([
    "<p>{a ¦? b : c}</p>",
    "<p class={a ¦? 'x' : 'y'}></p>",
    "{#if a ¦? b : c}x{/if}",
    "{@const x = a ¦? 1 : 2}",
    "<script>$: x = a ¦? 1 : 2;</script>",
  ])("leaves %s alone", (code) => {
    expect(rewritten(code, svelteLanguage)).toBeNull();
  });

  it("rewrites statements in the script and in event handlers", () => {
    const after = "¦if (a) {\n  x = 1;\n} else {\n  x = 2;\n}";
    expect(rewritten("<script>x = a ¦? 1 : 2;</script>", svelteLanguage)).toBe(`<script>${after}</script>`);
    expect(rewritten("<b on:click={() => { x = a ¦? 1 : 2; }} />", svelteLanguage)).toBe(
      `<b on:click={() => { ${after} }} />`,
    );
  });
});

it("turns an if-else into a conditional expression and back", () => {
  const code = "¦if (a) {\n  x = 1;\n} else {\n  x = 2;\n}";
  expect(rewritten(rewritten(code)!)).toBe(code);
});

it("needs a caret in a file that can be edited", () => {
  expect(actionsOf(mount("return a ¦? 1 : 2;", true))).toEqual([]);
  expect(actionsOf(mount("return a ¦? 1¦ : 2;"))).toEqual([]);
  expect(actionsOf(mount("return a ¦? 1 : 2;")).map((a) => a.label)).toEqual(["Replace '?:' with 'if else'"]);
  expect(actionsOf(mount("¦if (a) return 1; else return 2;")).map((a) => a.label)).toEqual([
    "Replace 'if else' with '?:'",
  ]);
});
