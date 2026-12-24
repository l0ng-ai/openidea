import { afterEach, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { forceParsing } from "@codemirror/language";
import { css, cssLanguage } from "@codemirror/lang-css";
import { less } from "@codemirror/lang-less";
import { sass } from "@codemirror/lang-sass";
import { html } from "@codemirror/lang-html";
import { javascriptWithTemplates } from "@/editor/core/cm/templateLanguages";
import { vueLanguage } from "@/editor/core/cm/vue";
import { overlap } from "./overlap";
import { introduceRulesetIntentions } from ".";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

const SYNTAX: Record<string, () => Extension> = {
  css,
  less,
  scss: () => sass(),
  sass: () => sass({ indented: true }),
  html: () => html(),
  vue: vueLanguage,
  js: () => javascriptWithTemplates({}, () => cssLanguage),
};

/** What the action makes of `text` with the caret at `|` or `«…»` selected; null when it isn't offered. */
function run(text: string, language = "css", extensions: Extension = []): string | null {
  view?.destroy();
  const marks = [...text.matchAll(/[|«»]/g)].map((m, i) => m.index - i);
  view = new EditorView({
    state: EditorState.create({
      doc: text.replace(/[|«»]/g, ""),
      selection: { anchor: marks[0]!, head: marks.at(-1)! },
      extensions: [SYNTAX[language]!(), history(), extensions],
    }),
  });
  forceParsing(view, view.state.doc.length, 5000);
  const [action] = introduceRulesetIntentions(view);
  if (!action) return null;
  void action.run();
  const { head } = view.state.selection.main;
  const doc = view.state.doc.toString();
  return doc.slice(0, head) + "|" + doc.slice(head);
}

it("moves the declaration at the caret to a new rule after this one", () => {
  const text = "a,\nb > c {\n  color: red;\n  top: |0;\n  left: 0;\n}\n\nd {\n}\n";
  expect(run(text)).toBe("a,\nb > c {\n  color: red;\n  left: 0;\n}\n\na,\nb > c| {\n  top: 0;\n}\n\nd {\n}\n");
  undo(view!);
  expect(view!.state.doc.toString()).toBe(text.replace("|", ""));
  for (const caret of ["|top: 0;", "top: 0|;", "top: 0;|"])
    expect(run(text.replace("top: |0;", caret)), caret).toContain("b > c| {\n  top: 0;\n}");
});

it("moves every declaration the selection touches, with comments and nested rules", () => {
  expect(run("a {\n  color: red;\n«  /* where */\n  top: 0; /* why */\n  left: 0;\n»  width: 0;\n}")).toBe(
    "a {\n  color: red;\n  width: 0;\n}\n\na| {\n  /* where */\n  top: 0; /* why */\n  left: 0;\n}",
  );
  expect(run("a {\n  color: red;\n  t«op: 0;\n  &:hover {\n    color: blue;\n  }»\n}", "scss")).toBe(
    "a {\n  color: red;\n}\n\na| {\n  top: 0;\n  &:hover {\n    color: blue;\n  }\n}",
  );
});

it("keeps the layout of both rules", () => {
  expect(run("a { color: red; |top: 0 }")).toBe("a { color: red; }\na| { top: 0 }");
  expect(run("a{color:red;top:|0;left:0}")).toBe("a{color:red;left:0}\na|{top:0;}");
  expect(run("a {\n  |color: red;\n\n  top: 0;\n}")).toBe("a {\n  top: 0;\n}\n\na| {\n  color: red;\n}");
  expect(run("a {\n  color: red;\n\n  |top: 0;\n\n  left: 0;\n}")).toBe(
    "a {\n  color: red;\n\n  left: 0;\n}\n\na| {\n  top: 0;\n}",
  );
  expect(run("a\n{\n\tcolor: red;\n\ttop: |0\n}")).toBe("a\n{\n\tcolor: red;\n}\n\na|\n{\n\ttop: 0\n}");
  expect(run("@media print {\n  a {\n    color: red;\n    top: |0;\n  }\n}")).toBe(
    "@media print {\n  a {\n    color: red;\n  }\n\n  a| {\n    top: 0;\n  }\n}",
  );
  run("a {\r\n  color: red;\r\n  top: |0;\r\n}\r\n", "css", EditorState.lineSeparator.of("\r\n"));
  expect(view!.state.sliceDoc()).toBe("a {\r\n  color: red;\r\n}\r\n\r\na {\r\n  top: 0;\r\n}\r\n");
});

it("doesn't let a line comment swallow the brace", () => {
  expect(run("a { |top: 0; // c\n  left: 0; }", "scss")).toBe("a { left: 0; }\n\na| { top: 0; // c\n}");
  expect(run("a { top: 0; // c\n  |left: 0; }", "scss")).toBe("a { top: 0; // c\n}\n\na| {\n  left: 0; }");
});

it("puts the new rule first when a declaration that stays has to win", () => {
  expect(run("a {\n  |margin: 0;\n  margin-top: 1px;\n}")).toBe("a| {\n  margin: 0;\n}\n\na {\n  margin-top: 1px;\n}");
  expect(run("a { |color: red; @include m; }", "scss")).toBe("a| { color: red; }\na { @include m; }");
  expect(run("a { |color: red; @media print { color: blue } }", "scss")).toMatch(/^a\| /);
  expect(run("a { |color: red; & { color: blue } }", "scss")).toMatch(/^a\| /);
  for (const nested of ["&, b", "b, &", "& /* c */", "> *", "& * + *", ":where(b)", "&:is(*)"])
    expect(run(`.a { |color: red; ${nested} { color: blue } }`, "css") ?? "", nested).toMatch(
      /^\.a\| \{ color: red; \}\n/,
    );
  for (const nested of ["&--b { color: blue }", ".b { @at-root .a { color: blue } }"])
    expect(run(`.a { |color: red; ${nested} }`, "scss"), nested).toMatch(/^\.a\| /);
  expect(run("a { |color: red; & when (@m = dark) { color: blue } }", "less")).toBeNull();
  // More specific than the declaration wherever they stand.
  for (const nested of ["&:hover", "b", "> .b", "& + &", ".b &", "&.b, #c"])
    expect(run(`.a { |color: red; ${nested} { color: blue } }`, "css") ?? "", nested).toMatch(
      /\n\.a\| \{ color: red; \}$/,
    );
});

it("offers nothing when either place would change the result", () => {
  expect(run("a { margin: 0; |margin-top: 1px; margin: 2px }")).toBeNull();
  expect(run("a { @include m; |color: red; @include n; }", "scss")).toBeNull();
  expect(run("a { color: red; |top: 0; color: blue }")).toBe("a { color: red; color: blue }\na| { top: 0; }");
});

it("knows which properties set the same thing", () => {
  for (const [a, b] of [
    ["margin", "margin-top"],
    ["border-top", "border-color"],
    ["font", "line-height"],
    ["margin-left", "margin-inline-start"],
    ["left", "inset-inline"],
    ["width", "inline-size"],
    ["border-top-color", "border-block-color"],
    ["border-top-left-radius", "border-start-start-radius"],
    ["-webkit-transition", "transition"],
    ["-webkit-padding-start", "padding-left"],
    ["-moz-margin-end", "margin-inline"],
    ["-webkit-margin-before", "margin-top"],
    ["-webkit-logical-width", "width"],
    ["white-space", "text-wrap"],
    ["-x-unknown", "-x-unknown"],
    ["COLOR", "color"],
    ["all", "color"],
    ["--a", "--a"],
  ] as const) {
    expect(overlap(a, b), `${a} ${b}`).toBe(true);
    expect(overlap(b, a), `${b} ${a}`).toBe(true);
  }
  for (const [a, b] of [
    ["margin-top", "margin-bottom"],
    ["border-top", "border-bottom"],
    ["border-width", "border-color"],
    ["border-color", "border-radius"],
    ["width", "height"],
    ["width", "min-inline-size"],
    ["font-size", "font-weight"],
    ["--a", "--A"],
    ["all", "--a"],
  ] as const)
    expect(overlap(a, b), `${a} ${b}`).toBe(false);
});

it("keeps Sass and Less variables with the declarations that use them", () => {
  expect(run("a { $x: 1px; |top: $x; left: 0 }", "scss")).toBeNull();
  expect(run("a { |$x: 1px; top: #{$x}; left: 0 }", "scss")).toBeNull();
  expect(run("a { «$x: 1px; top: $x;» left: 0 }", "scss")).toBe("a { left: 0 }\na| { $x: 1px; top: $x; }");
  expect(run("a { $x: 1px; |top: $x-y; left: 0 }", "scss")).toBe("a { $x: 1px; left: 0 }\na| { top: $x-y; }");
  expect(run("a { @x: 1px; |top: @x; left: 0 }", "less")).toBeNull();
  expect(run("a { $my-var: 1px; |top: $my_var; left: 0 }", "scss")).toBeNull();
  expect(run("a { |$x: 2px !global; @include m; top: 0 }", "scss")).toBeNull();
  expect(run('a { @x: 1px; |content: "@{x}"; left: 0 }', "less")).toBeNull();
});

it("keeps what works only within one rule together", () => {
  expect(run("a { @mixin m { top: 0 } left: 0; «@include m; right: 0;» }", "scss")).toBeNull();
  expect(run("a { .m() { top: 0 } left: 0; «.m(); right: 0;» }", "less")).toBeNull();
  expect(run("a { .m(); |width: @w; }", "less")).toBeNull();
  expect(run("a { @x: 5px; top: 0; «.m(); left: 0;» }", "less")).toBeNull();
  expect(run("a { color: red; |background-color: $color; }", "less")).toBeNull();
  expect(run("a { transform+_: scale(2); |transform+_: rotate(1deg); }", "less")).toBeNull();
  expect(run("a { .m(); |width: $height; }", "less")).toBeNull();
  expect(run('a { width: 5px; |height: ~"calc(${width} + 1px)"; }', "less")).toBeNull();
  expect(run("a { @c: red; |color: @@n; top: 0 }", "less")).toBeNull();
  expect(run("a { .b { top: 0 } left: 0; «.b(); right: 0;» }", "less")).toBeNull();
  expect(run('a { @import "x"; left: 0; |top: $y; }', "scss")).toBeNull();
  expect(run("a { |top: $x; &:hover { $x: 2px; left: $x } }", "scss")).toBeNull();
  expect(run("a { .m(); |width: 0; }", "less")).toBe("a { .m(); }\na| { width: 0; }");
  expect(run("a { color: red; |background-color: $color; }", "scss")).toBe(
    "a { color: red; }\na| { background-color: $color; }",
  );
});

it("moves Sass nested properties as one declaration", () => {
  expect(run("a { color: red; font: { size: |1px; weight: bold } }", "scss")).toBe(
    "a { color: red; }\na| { font: { size: 1px; weight: bold } }",
  );
});

it("works in nested rules, indented Sass and the styles of markup and script files", () => {
  expect(run(".a {\n  &:hover {\n    color: red;\n    top: |0;\n  }\n}", "scss")).toBe(
    ".a {\n  &:hover {\n    color: red;\n  }\n\n  &:hover| {\n    top: 0;\n  }\n}",
  );
  expect(run("a\n  color: red\n  top: |0\n\nb\n  left: 0\n", "sass")).toBe(
    "a\n  color: red\n\na|\n  top: 0\n\nb\n  left: 0\n",
  );
  expect(run("a\n  .b\n    top: |0\n    // c\n    color: red\n    &:hover\n      left: 0\n", "sass")).toBe(
    "a\n  .b\n    // c\n    color: red\n    &:hover\n      left: 0\n\n  .b|\n    top: 0\n",
  );
  expect(run("a\n  |margin: 0\n  margin-top: 1px", "sass")).toBe("a|\n  margin: 0\n\na\n  margin-top: 1px");
  expect(run("<style>\n  a { color: red; top: |0; }\n</style>", "html")).toBe(
    "<style>\n  a { color: red; }\n  a| { top: 0; }\n</style>",
  );
  expect(run('<style lang="scss">\na {\n  b { color: red; top: |0 }\n}\n</style>', "vue")).toContain(
    "a {\n  b { color: red; }\n  b| { top: 0 }\n}",
  );
  expect(run("const A = styled.div`\n  a { color: red; top: |0; }\n`;", "js")).toBe(
    "const A = styled.div`\n  a { color: red; }\n  a| { top: 0; }\n`;",
  );
});

it("offers nothing where a template placeholder may be part of the rule", () => {
  for (const text of [
    "${B}:hover { color: red; top: |0; }",
    "${B},\n.b { color: red; top: |0; }",
    "a { color: red }\n${B},\n.b { color: red; top: |0; }",
    "a { color: red }\n${B} b { color: red; top: |0; }",
    "a { color: ${x}; top: |0; }",
    "a { ${x}; color: red; top: |0; }",
    "a { color: red; top: |0; ${x} }",
  ])
    expect(run(`const A = styled.div\`\n${text}\n\`;`, "js"), text).toBeNull();
  // A line break may not be allowed there.
  expect(run('// language=css\nconst s = "\\\n a { color: red; top: |0; }\\\n";', "js")).toBeNull();
  expect(run('// language=css\nconst s = "a { color: red; top: |0; }";', "js")).toBeNull();
  expect(run("const A = styled.div`a { color: red; top: |0; }`;", "js")).toBeNull();
});

it("offers nothing when there is nothing to split", () => {
  for (const text of [
    "a { top: |0; }",
    "a { /* c */ top: |0; }",
    "a { «top: 0; left: 0;» }",
    "a| { top: 0; left: 0; }",
    "a { top: 0; /* |c */\n /* d| */ left: 0; }".replace("|c", "c"),
    "a { top: 0; « » left: 0; }",
    "«a { top: 0; left: 0; }»",
    "a { top: 0; «left: 0; } b { top: 0;» left: 0; }",
    "@font-face { font-family: a; src: |url(a); }",
    "@keyframes k { 0% { top: 0; left: |0; } }",
    "a { top: 0; left: |0;",
    "a { *zoom: 1; left: |0; }",
  ])
    expect(run(text), text).toBeNull();
  expect(run("a { &:hover { top: 0 } @media print { top: |0; left: 0 } }", "scss")).toBeNull();
  expect(run("a { «&:hover { top: 0 }» left: 0 }", "scss")).toBeNull();
  // Both definitions would run, and each would call both again.
  expect(run(".m(@i) when (@i > 0) { .m(@i - 1); top: |0; left: 0 }", "less")).toBeNull();
  expect(run("const a = { top: 1, left: |2 };", "js")).toBeNull();
  expect(run("a { top: 0; left: |0; }", "css", EditorState.readOnly.of(true))).toBeNull();
});

it("leaves a document that changed since the actions were listed", () => {
  run("a { top: 0; left: |0 }");
  undo(view!);
  const [action] = introduceRulesetIntentions(view!);
  view!.dispatch({ changes: { from: 0, insert: "b, " } });
  void action!.run();
  expect(view!.state.doc.toString()).toBe("b, a { top: 0; left: 0 }");
});
