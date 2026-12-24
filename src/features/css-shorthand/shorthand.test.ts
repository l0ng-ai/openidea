import { afterEach, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { css, cssLanguage } from "@codemirror/lang-css";
import { less } from "@codemirror/lang-less";
import { sass } from "@codemirror/lang-sass";
import { html } from "@codemirror/lang-html";
import { javascriptWithTemplates } from "@/editor/core/cm/templateLanguages";
import { vueLanguage } from "@/editor/core/cm/vue";
import { replaceWithShorthandIntentions } from ".";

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

/** What the action makes of `text` with the caret at `|`; null when it isn't offered. */
function replaced(text: string, language = "css", extensions: Extension = []): string | null {
  view?.destroy();
  view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: text.indexOf("|") },
      extensions: [SYNTAX[language]!(), history(), extensions],
    }),
  });
  const [action] = replaceWithShorthandIntentions(view);
  if (!action) return null;
  void action.run();
  return view.state.sliceDoc();
}

const inline = (declarations: string, language = "css") =>
  replaced(`a { |${declarations} }`, language)?.slice("a { ".length, -" }".length) ?? null;

const padding = (top: string, right: string, bottom: string, left: string) =>
  `padding-top: ${top}; padding-right: ${right}; padding-bottom: ${bottom}; padding-left: ${left}`;

it("writes the fewest values", () => {
  expect(inline(padding("1px", "2%", "3em", "0"))).toBe("padding: 1px 2% 3em 0");
  expect(inline(padding("1px", "2px", "3px", "2px"))).toBe("padding: 1px 2px 3px");
  expect(inline(padding("1px", "2px", "1px", "2px"))).toBe("padding: 1px 2px");
  expect(inline(padding("1px", "1px", "1px", "1px"))).toBe("padding: 1px");
  expect(inline(padding("1px", "1px", "1px", "2px"))).toBe("padding: 1px 1px 1px 2px");
  expect(inline("row-gap: 1px; column-gap: 2px")).toBe("gap: 1px 2px");
  expect(inline("overflow-x: hidden; overflow-y: hidden")).toBe("overflow: hidden");
});

it("takes the properties in any order, from any of them", () => {
  for (const text of ["|left: 4px; top: 1px; ", "left: 4px; t|op: 1px; "])
    expect(replaced(`a { ${text}bottom: 3px; right: 2px; }`)).toBe("a { inset: 1px 2px 3px 4px; }");
  expect(replaced("a { left: 4px; top: 1px; bottom: 3px; right: 2px|; }")).toBe("a { inset: 1px 2px 3px 4px; }");
  expect(
    inline(
      "border-top-left-radius: 1px; border-top-right-radius: 2px; border-bottom-left-radius: 4px; border-bottom-right-radius: 3px",
    ),
  ).toBe("border-radius: 1px 2px 3px 4px");
});

it("replaces the lines with one, in one undo step", () => {
  const text = "a {\n\tcolor: red;\n\tROW-GAP:0;\n\tcolumn-gap:|1px; /* why */\n}\n";
  expect(replaced(text)).toBe("a {\n\tcolor: red;\n\tgap:0 1px; /* why */\n}\n");
  undo(view!);
  expect(view!.state.sliceDoc()).toBe(text.replace("|", ""));
  expect(replaced("a {\r\n  row-gap: |0;\r\n  column-gap: 0\r\n}", "css", EditorState.lineSeparator.of("\r\n"))).toBe(
    "a {\r\n  gap: 0\r\n}",
  );
});

it("keeps !important when every property has it", () => {
  expect(inline("row-gap: 1px !important; column-gap: 2px!important")).toBe("gap: 1px 2px !important");
  expect(inline("row-gap: 1px !important; column-gap: 2px")).toBeNull();
  expect(inline("row-gap: 1px; column-gap: 2px !important")).toBeNull();
});

it("keeps calls whole", () => {
  expect(inline("row-gap: calc(1px + (2px * 3)); column-gap: var(--x, 1px)")).toBe(
    "gap: calc(1px + (2px * 3)) var(--x, 1px)",
  );
  expect(inline("row-gap: -2px; column-gap: math.div($x, 2)", "scss")).toBe("gap: -2px math.div($x, 2)");
  // Each corner may hold two radii.
  const corners = (value: string) =>
    ["top-left", "top-right", "bottom-right", "bottom-left"].map((c) => `border-${c}-radius: ${value}`).join("; ");
  expect(inline(corners("calc(1px + 2px)"))).toBe("border-radius: calc(1px + 2px)");
  expect(inline(corners("var(--r)"))).toBeNull();
});

it("offers nothing on Sass and Less variables", () => {
  // A `null` would drop out of the list and move the other sides; `1px -$x` is a subtraction.
  for (const value of ["$x", "-$x", "t.$x", "-f(1px)", "if($a, 1px, null)", "random(10)"])
    expect(inline(`row-gap: 1px; column-gap: ${value}`, "scss"), value).toBeNull();
  expect(inline("row-gap: 1px; column-gap: @x", "less")).toBeNull();
});

it("offers nothing where the names are not CSS properties", () => {
  const sides = "|top: 1px; right: 2px; bottom: 3px; left: 4px;";
  expect(replaced(`a { margin: { ${sides} } }`, "scss")).toBeNull();
  expect(replaced("a\n  margin:\n    top: |1px\n    right: 2px\n    bottom: 3px\n    left: 4px\n", "sass")).toBeNull();
  expect(replaced(`@m: { ${sides} }`, "less")).toBeNull();
  expect(replaced(`:export { ${sides} }`)).toBeNull();
});

it("doesn't put spaces into an unquoted attribute", () => {
  expect(replaced("<p style=row-gap:|1px;column-gap:2px;>", "html")).toBeNull();
});

it("works in indented Sass and the styles of markup and script files", () => {
  expect(replaced("a\n  .b\n    row-gap: 1px\n    column-gap: |2px\n    color: red\n", "sass")).toBe(
    "a\n  .b\n    gap: 1px 2px\n    color: red\n",
  );
  expect(replaced("<style>a { row-gap: |0; column-gap: 0 }</style>", "html")).toBe("<style>a { gap: 0 }</style>");
  expect(replaced('<p style="row-gap: |0; column-gap: 0; color: red">', "html")).toBe('<p style="gap: 0; color: red">');
  expect(replaced('<style lang="scss">\na { b { row-gap: |0; column-gap: 0 } }\n</style>', "vue")).toContain(
    "b { gap: 0 }",
  );
  expect(replaced("const A = styled.div`row-gap: |0; column-gap: 1px;`;", "js")).toBe(
    "const A = styled.div`gap: 0 1px;`;",
  );
});

it("offers nothing on a set that is incomplete, repeated or interrupted", () => {
  for (const text of [
    "padding-top: 1px; padding-right: 1px; padding-bottom: 1px",
    "row-gap: 1px; row-gap: 2px; column-gap: 1px",
    "row-gap: 1px; gap: 2px; column-gap: 1px",
    "row-gap: 1px; color: red; column-gap: 1px",
    "row-gap: 1px; /* why */ column-gap: 1px",
    "row-gap: 1px; b { color: red } column-gap: 1px",
  ])
    expect(inline(text), text).toBeNull();
  expect(inline("row-gap: 1px; @include m; column-gap: 1px", "scss")).toBeNull();
  expect(replaced("a { *row-gap|: 1px; column-gap: 1px }")).toBeNull();
});

it("offers nothing on values that can't be combined", () => {
  expect(inline("row-gap: inherit; column-gap: 1px")).toBeNull();
  expect(inline("row-gap: revert-rule; column-gap: 1px")).toBeNull();
  expect(inline("row-gap: null; column-gap: 1px", "scss")).toBeNull();
  expect(inline("row-gap: inherit; column-gap: inherit")).toBe("gap: inherit");
  for (const value of ["$a + 2px", "$a - $b", "$a * 2", "$a/2", "#{$a}", "1px /* c */ 2px", "1px 2px", ""])
    for (const text of [`row-gap: ${value}; column-gap: 1px;`, `row-gap: 1px; column-gap: ${value};`])
      expect(inline(text, "scss"), text).toBeNull();
  for (const value of ["${x}", "8px ${x}", "8px${x}", "-${x}", "8px /* c */ ${x}"])
    for (const text of [`row-gap: ${value}; column-gap: |1px;`, `row-gap: |1px; column-gap: ${value};`])
      expect(replaced(`const A = styled.div\`${text}\`;`, "js"), text).toBeNull();
  for (const value of ["0 {{ x }}", "0 <%= x %>", "0 @(x)"])
    expect(inline(`row-gap: 1px; column-gap: ${value};`), value).toBeNull();
});

it("offers nothing outside such declarations", () => {
  for (const text of [
    "a| { row-gap: 1px; column-gap: 1px; }",
    "a { row-gap: 1px; column-gap: 1px; | }",
    "a { row-gap: 1px; column-gap: 1px; color: |red; }",
    "/* a { row-gap: |1px; column-gap: 1px } */",
  ])
    expect(replaced(text), text).toBeNull();
  expect(replaced("const a = { top: |1, right: 1, bottom: 1, left: 1 };", "js")).toBeNull();
  expect(replaced("<p>row-gap: |1px; column-gap: 1px</p>", "html")).toBeNull();
  expect(replaced("a { row-gap: |1px; column-gap: 1px }", "css", EditorState.readOnly.of(true))).toBeNull();
});

it("leaves a document that changed since the actions were listed", () => {
  expect(replaced("a { row-gap: |0; column-gap: 0 }")).toBe("a { gap: 0 }");
  undo(view!);
  const [action] = replaceWithShorthandIntentions(view!);
  view!.dispatch({ changes: { from: 0, insert: "b, " } });
  void action!.run();
  expect(view!.state.sliceDoc()).toBe("b, a { row-gap: 0; column-gap: 0 }");
});
