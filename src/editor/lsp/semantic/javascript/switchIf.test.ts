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
    ["javascript.switchToIf", "javascript.ifToSwitch"].includes(i.id),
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

const lines = (...text: string[]) => text.join("\n");

describe("Replace 'switch' with 'if'", () => {
  it("turns the cases into tests and the default into an else", () => {
    const code = lines(
      "  ¦switch (a.kind) {",
      "    case 1:",
      "    case 'x':",
      "      one();",
      "",
      "      two({",
      "        b,",
      "      });",
      "      break;",
      "    case C.D: {",
      "      return 3;",
      "    }",
      "    default:",
      "      four();",
      "  }",
    );
    const expected = lines(
      "  ¦if (a.kind === 1 || a.kind === 'x') {",
      "    one();",
      "",
      "    two({",
      "      b,",
      "    });",
      "  } else if (a.kind === C.D) {",
      "    return 3;",
      "  } else {",
      "    four();",
      "  }",
    );
    expect(rewritten(code)).toBe(expected);
  });

  it.each([
    ["the keyword", "swi¦tch (a) { case 1: b(); }"],
    ["the subject", "switch (a¦) { case 1: b(); }"],
  ])("is offered with the caret on %s", (_, code) => {
    expect(rewritten(code)).toBe("¦if (a === 1) {\n  b();\n}");
  });

  it.each([
    [
      "¦switch (a) { case 1: { const b = 1; c(b); break; } case 2: { const b = 2; c(b); } }",
      "¦if (a === 1) {\n  const b = 1; c(b);\n} else if (a === 2) {\n  const b = 2; c(b);\n}",
    ],
    ["¦switch (a) { default: c(); break; case 1: b(); }", "¦if (a === 1) {\n  b();\n} else {\n  c();\n}"],
    ["¦switch (a) { case 1: b(); break; case 2: default: c(); }", "¦if (a === 1) {\n  b();\n} else {\n  c();\n}"],
    ["¦switch (a) { case 1: b(); break; default: break; }", "¦if (a === 1) {\n  b();\n}"],
    [
      "¦switch (a) { case 1: { b(); break; } case 2: { c(); } break; }",
      "¦if (a === 1) {\n  b();\n} else if (a === 2) {\n  c();\n}",
    ],
    [
      "¦switch (a) { case 1: if (b) return 1; else throw c; case 2: }",
      "¦if (a === 1) {\n  if (b) return 1; else throw c;\n} else if (a === 2) {\n}",
    ],
    [
      "¦switch (a) { case 1: for (;;) { break; } break; case 2: c() }",
      "¦if (a === 1) {\n  for (;;) { break; }\n} else if (a === 2) {\n  c()\n}",
    ],
  ])("rewrites %s", (code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it.each([
    ["a ?? b", "1", "(a ?? b) === 1"],
    ["a as T", "b ? 1 : 2", "(a as T) === (b ? 1 : 2)"],
    ["a & 1", "b === c", "(a & 1) === (b === c)"],
    ["typeof a", "-1", "typeof a === -1"],
    ["a % 2", "b + 1", "a % 2 === b + 1"],
    ["true", "a > b", "a > b"],
    ["true", "!a && b in c", "!a && b in c"],
    ["true", "a", "true === a"],
    ["true", "a && b > 1", "true === (a && b > 1)"],
    ["next()", "1", "next() === 1"],
  ])("compares %s with %s", (subject, value, test) => {
    expect(rewritten(`¦switch (${subject}) { case ${value}: d(); }`)).toBe(`¦if (${test}) {\n  d();\n}`);
  });

  it("keeps the comments, those above a label with its code", () => {
    const code = lines(
      "¦switch (a) {",
      "  // First",
      "  case 1: // one",
      "    b(); // b",
      "    break; // done",
      "",
      "  // Second",
      "  case 2:",
      "    // two",
      "    c();",
      "}",
    );
    const expected = lines(
      "¦if (a === 1) {",
      "  // First",
      "  // one",
      "  b(); // b",
      "  // done",
      "} else if (a === 2) {",
      "  // Second",
      "  // two",
      "  c();",
      "}",
    );
    expect(rewritten(code)).toBe(expected);
  });

  it("leaves the lines of a template string alone", () => {
    expect(rewritten("¦switch (a) {\n    case 1:\n        b(`\n        c`);\n}")).toBe(
      "¦if (a === 1) {\n  b(`\n        c`);\n}",
    );
  });

  it.each([
    ["a case that falls through", "¦switch (a) { case 1: b(); case 2: c(); }"],
    ["a break in the middle of a case", "¦switch (a) { case 1: if (b) break; c(); }"],
    ["a subject that may differ the next time", "¦switch (f()) { case 1: b(); break; case 2: c(); }"],
    ["a value that may change the subject", "¦switch (a) { case a++: b(); break; case 2: c(); }"],
    ["a call that is no longer made", "¦switch (a) { case 1: b(); break; case f(): default: c(); }"],
    ["a value next to a default above others", "¦switch (a) { case b: default: c(); break; case 1: d(); }"],
    ["a variable another case uses", "¦switch (a) { case 1: let b = 1; break; case 2: b = 2; }"],
    ["a function another case calls", "¦switch (a) { case 1: f(); break; case 2: function f() {} }"],
    ["a shorthand property of such a variable", "¦switch (a) { case 1: const b = 1; break; case 2: c({ b }); }"],
    ["a labeled function another case calls", "¦switch (a) { case 1: c: function f() {} break; case 2: f(); }"],
    ["a component another case uses", "¦switch (a) { case 1: return <B />; default: function B() {} }"],
    ["a value declared in a case", "¦switch (a) { case b: const b = 1; }"],
    ["only a default", "¦switch (a) { default: b(); }"],
    ["no cases", "¦switch (a) {}"],
    ["a comment next to the subject", "¦switch (a /* b */) { case 1: c(); }"],
    ["a comment next to a value", "¦switch (a) { case 1 /* b */: c(); }"],
    ["a label", "b: ¦switch (a) { case 1: for (;;) break b; }"],
    ["an else that would become its own", "if (b) ¦switch (a) { case 1: c(); } else d();"],
    ["code with an error", "¦switch (a) { case 1: b(; }"],
    ["the caret in a case", "switch (a) { case 1: ¦b(); }"],
    ["a selection", "¦switch¦ (a) { case 1: b(); }"],
  ])("isn't offered for %s", (_, code) => {
    expect(rewritten(code)).toBeNull();
  });

  it("isn't offered in a read-only file", () => {
    expect(actionsOf(mount("¦switch (a) { case 1: b(); }", true))).toEqual([]);
  });

  it("works in a Svelte script", () => {
    expect(rewritten("<script>\n¦switch (a) { case 1: b(); }\n</script>", svelteLanguage)).toBe(
      "<script>\n¦if (a === 1) {\n  b();\n}\n</script>",
    );
  });
});

describe("Replace 'if' with 'switch'", () => {
  it("turns the tests into cases and the else into the default", () => {
    const code = lines(
      "  ¦if (a.kind === 1 || ('x' === a.kind)) {",
      "    one();",
      "",
      "    // two",
      "    two();",
      "  } else if (a.kind === C.D) {",
      "    return 3;",
      "  } else {",
      "    four();",
      "  }",
    );
    const expected = lines(
      "  ¦switch (a.kind) {",
      "    case 1:",
      "    case 'x':",
      "      one();",
      "",
      "      // two",
      "      two();",
      "      break;",
      "    case C.D:",
      "      return 3;",
      "    default:",
      "      four();",
      "      break;",
      "  }",
    );
    expect(rewritten(code)).toBe(expected);
  });

  it.each([
    [
      "¦if (a === 1) b(); else if (a === 2) c()",
      "¦switch (a) {\n  case 1:\n    b();\n    break;\n  case 2:\n    c()\n    break\n}",
    ],
    ["¦if (a === 1 || a === 2) {} else {}", "¦switch (a) {\n  case 1:\n  case 2:\n    break;\n}"],
    ["¦if (1 === a || b === a) c();", "¦switch (a) {\n  case 1:\n  case b:\n    c();\n    break;\n}"],
    [
      "¦if (a === 1 || a === 2) { const b = 1; c(b); }",
      "¦switch (a) {\n  case 1:\n  case 2: {\n    const b = 1; c(b);\n    break;\n  }\n}",
    ],
    [
      "¦if (typeof a === 'x' || typeof a === 'y') for (;;) break;",
      "¦switch (typeof a) {\n  case 'x':\n  case 'y':\n    for (;;) break;\n    break;\n}",
    ],
  ])("rewrites %s", (code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it.each([
    ["a single comparison", "¦if (a === 1) b(); else c();"],
    ["a loose comparison", "¦if (a == 1) b(); else if (a == 2) c();"],
    ["another condition", "¦if (a === 1) b(); else if (a === 2 && d) c();"],
    ["different subjects", "¦if (a === 1) b(); else if (c === 2) d();"],
    ["a subject with a call", "¦if (f() === 1) b(); else if (f() === 2) c();"],
    ["a value with a call", "¦if (a === f()) b(); else if (a === 2) c();"],
    ["a break of the loop around it", "for (;;) { ¦if (a === 1) break; else if (a === 2) c(); }"],
    ["a comment in front of a branch", "¦if (a === 1) // b\n  c();\nelse if (a === 2) d();"],
    ["a comment after an else", "¦if (a === 1) b(); else if (a === 2) c(); else /* d */ if (a === 3) e();"],
    ["a comment between the branches", "¦if (a === 1) { b(); } // c\nelse if (a === 2) d();"],
    ["the caret on an else if", "if (a === 1) b(); else ¦if (a === 2) c(); else if (a === 3) d();"],
    ["code with an error", "¦if (a === 1) b(; else if (a === 2) c();"],
  ])("isn't offered for %s", (_, code) => {
    expect(rewritten(code)).toBeNull();
  });
});
