import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { less } from "@codemirror/lang-less";
import { sass } from "@codemirror/lang-sass";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { svelte } from "@/editor/core/cm/svelte";
import { vueLanguage } from "@/editor/core/cm/vue";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { CSS_OVERWRITTEN_PROPERTY_INSPECTION as ID, CSS_OVERWRITTEN_PROPERTY_PRODUCER } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { cssOverwrittenPropertyExtension, overwrittenFindings } from "./cssOverwrittenProperty";

const SYNTAX: Record<string, () => Extension> = {
  css,
  less,
  scss: () => sass(),
  sass: () => sass({ indented: true }),
  html: () => html(),
  vue: vueLanguage,
  svelte,
};

/** The reported declarations of `source`. */
function reported(source: string, language = "css"): string[] {
  const state = completedSyntaxState(EditorState.create({ doc: source, extensions: SYNTAX[language]!() }));
  return overwrittenFindings(state).map(({ from, to }) => state.sliceDoc(from, to));
}

describe("overwritten declarations", () => {
  it.each([
    ["the same value", "margin-bottom: 1px; margin-bottom: 1px;", ["margin-bottom: 1px"]],
    ["another value", "color: red; top: 0; color: #fff", ["color: red"]],
    ["each one before the last", "top: 1px; top: 2px; top: 3px", ["top: 1px", "top: 2px"]],
    ["a shorthand", "margin-top: 1px; margin: 0 auto", ["margin-top: 1px"]],
    [
      "a shorthand of a shorthand",
      "border-top: 0; border-left-color: red; border: 1px solid #ccc",
      ["border-top: 0", "border-left-color: red"],
    ],
    [
      "the background shorthand",
      "background-size: cover; background: url(a.png) no-repeat center",
      ["background-size: cover"],
    ],
    ["the font shorthand", "line-height: 2; font: bold 12px/1.5 Arial, sans-serif", ["line-height: 2"]],
    ["the overflow shorthand", "overflow-x: auto; overflow: hidden", ["overflow-x: auto"]],
    ["an important one before", "color: red !important; color: blue", ["color: blue"]],
    ["an important one after", "color: red; color: blue ! important", ["color: red"]],
    ["an important shorthand before", "margin: 0 !important; margin-top: 1px", ["margin-top: 1px"]],
    ["upper case", "COLOR: Red; color: BLUE", ["COLOR: Red"]],
    ["a newer value first", "height: 100dvh; height: 100vh", ["height: 100dvh"]],
    ["the same newer unit", "height: 50dvh; height: 100dvh", ["height: 50dvh"]],
    [
      "values of the same form",
      "color: rgba(0, 0, 0, .5); color: rgba(255,255,255,0.25)",
      ["color: rgba(0, 0, 0, .5)"],
    ],
    ["variables", "color: var(--a); color: var(--b)", ["color: var(--a)"]],
    ["a nested rule in between", "top: 0; &:hover { top: 1px } top: 2px", ["top: 0"]],
    ["a comment in between", "top: 0; /* color: red */ top: 2px", ["top: 0"]],
  ])("reports %s", (_name, source, expected) => {
    for (const language of ["css", "scss", "less"])
      expect(reported(`a { ${source} }`, language), language).toEqual(expected);
  });

  it.each([
    ["a newer unit", "height: 100vh; height: 100dvh"],
    ["a newer function", "width: 90%; width: min(90%, 40rem); width: clamp(1rem, 90%, 40rem)"],
    ["a newer color", "color: red; color: oklch(60% 0.2 20); background: #000; background: rgba(0, 0, 0, .5)"],
    ["a gradient", "background: #fff; background: linear-gradient(#fff, #eee)"],
    [
      "another form of a function",
      "background-image: linear-gradient(top, red, blue); background-image: linear-gradient(to bottom, red, blue)",
    ],
    ["a variable", "color: red; color: var(--text)"],
    [
      "newer keywords",
      "display: block; display: grid; position: absolute; position: sticky; overflow: hidden; overflow: clip",
    ],
    ["a newer list", "text-decoration: underline; text-decoration: underline dotted red"],
    ["alpha in a hex color", "color: #000; color: #0008"],
    [
      "a value that isn't valid",
      "width: 10px; width: 10; color: red; color: none; padding: 1px; padding: -1px; outline: 0; outline: hidden",
    ],
    ["a longhand after its shorthand", "margin: 0; margin-top: 1px; border: 0; border-top: 1px solid red"],
    ["a shorthand newer than its longhands", "top: 0; right: 0; bottom: 0; left: 0; inset: 0"],
    ["a longhand that the shorthand doesn't set", "outline-offset: 2px; outline: 0; border-radius: 2px; border: 0"],
    ["a number where a length or an angle belongs", "rotate: 0deg; transform: rotate(0); transform: rotate(45)"],
    ["a zero flex basis without a unit", "flex: 1 1 0%; flex: 1 1 0; flex-basis: 1px"],
    ["other grid areas", "grid-template-areas: 'a b' 'c d'; grid-template-areas: 'a b' 'c'"],
    ["a vendor prefix", "-webkit-transition: all 1s; transition: all 1s; -webkit-box-shadow: none; box-shadow: none"],
    ["an important longhand", "margin-top: 1px !important; margin: 0"],
    ["a newer important value", "height: 100dvh !important; height: 100vh"],
    ["hacks for old browsers", "width: 1px; width: 2px\\9; color: red; color: blue !ie"],
    ["another rule", "top: 0; b { top: 1px } @media print { top: 2px }"],
  ])("leaves %s alone", (_name, source) => {
    for (const language of ["css", "scss", "less"]) expect(reported(`a { ${source} }`, language), language).toEqual([]);
  });

  it("leaves values with a vendor prefix alone, except before another such value", () => {
    expect(reported("a { display: -webkit-box; display: -ms-flexbox; display: flex }")).toEqual([]);
    expect(reported("a { display: -webkit-box; display: -webkit-box }")).toEqual(["display: -webkit-box"]);
  });

  it("reads custom properties by their exact name", () => {
    expect(reported("a { --a: 1; --A: 2; --a: 100dvh }")).toEqual(["--a: 1"]);
    expect(reported("a { --a: x !important; --a: y }")).toEqual(["--a: y"]);
  });

  it("leaves descriptors, keyframes and CSS Modules exports alone", () => {
    for (const source of [
      "@font-face { src: url(a.eot); src: url(a.eot?#iefix) }",
      "@font-face { font-weight: 400; font-weight: 400 }",
      ":export { color: red; color: blue }",
    ])
      expect(reported(source)).toEqual([]);
  });

  it("reads @media and other blocks in a rule on their own", () => {
    expect(reported("a { top: 0; @media print { top: 1px; top: 2px } }")).toEqual(["top: 1px"]);
    expect(reported("@mixin m { top: 1px; top: 2px } a { @include m { top: 3px; top: 4px } }", "scss")).toEqual([
      "top: 1px",
      "top: 3px",
    ]);
    expect(reported("a { @if $x { top: 1px } @else { top: 2px } }", "scss")).toEqual([]);
  });

  it("reports Sass and Less variables only when both values are the same", () => {
    expect(
      reported("a { top: $a; top: $b; left: $a; left: $a; right: $a; right: $A; width: 1px; width: $w }", "scss"),
    ).toEqual(["left: $a"]);
    expect(reported("a { top: @a; top: @b; left: @a; left: @a; width: 1px; width: ~'2px' }", "less")).toEqual([
      "left: @a",
    ]);
    expect(reported("a { top: $a; top: 0; #{$p}-left: 0; left: 1px; width: #{$w}px; width: #{$v}px }", "scss")).toEqual(
      ["top: $a"],
    );
  });

  it("leaves calls of Sass, Less and Tailwind functions with other arguments alone", () => {
    for (const source of [
      "a { height: map.get($h, 'old'); height: map.get($h, 'new') }",
      "a { height: unquote('100vh'); height: unquote('100dvh') }",
      "a { height: size(1); height: size(2) }",
      "a { height: map.get($h, Small); height: map.get($h, small) }",
      "@function scale($i) { @return nth($heights, $i) } a { height: scale(1); height: scale(2) }",
    ])
      expect(reported(source, "scss"), source).toEqual([]);
    expect(reported('a { height: e("100vh"); height: e("100dvh") }', "less")).toEqual([]);
    expect(reported("a { height: theme('height.screen'); height: theme('height.dvh') }")).toEqual([]);
    expect(reported("a { height: size(1); height: size(1) }", "scss")).toEqual(["height: size(1)"]);
  });

  it("leaves Sass variables alone that get another value in between", () => {
    expect(reported("a { $h: 100vh; height: $h; $h: 100dvh; height: $h }", "scss")).toEqual([]);
    expect(reported("a { height: $--a; height: $--b }", "scss")).toEqual([]);
    expect(reported("a { $h: 1px; height: $h; top: 0; height: $h }", "scss")).toEqual(["height: $h"]);
  });

  it("leaves the classes that CSS Modules composes alone", () => {
    expect(reported("a { composes: b from './a.css'; composes: b from './b.css' }")).toEqual([]);
  });

  it("leaves Sass nested properties and maps, and Less merges, maps and arguments alone", () => {
    expect(reported("a { font: { size: 1px; size: 2px } $top: 1px; $top: 2px }", "scss")).toEqual([]);
    for (const source of [
      "a { transform+: scale(2); transform+: rotate(1deg) }",
      "@map: { top: 1px; top: 2px };",
      "each({ top: 1px; top: 2px }, { .p { left: @value } });",
    ])
      expect(reported(source, "less"), source).toEqual([]);
  });

  it("leaves declarations around the code of a template alone", () => {
    for (const source of [
      "a { {% if x %} color: red; {% else %} color: blue; {% endif %} }",
      "a { color: red; {{#if x}} color: blue; {{/if}} }",
      "a { color: red; <?php if ($x): ?> color: blue; <?php endif ?> }",
      "a { color: red; color: {{ x }} }",
    ])
      expect(reported(source), source).toEqual([]);
    expect(reported('<p style="color: red; {% if x %}color: blue{% endif %}"></p>', "html")).toEqual([]);
  });

  it("reads indented Sass and the styles of markup files", () => {
    expect(reported("a\n  top: 0\n  .b\n    top: 1px\n  top: 2px\n", "sass")).toEqual(["top: 0"]);
    expect(reported('<style>a { top: 0; top: 1px }</style>\n<p style="top: 2px; top: 3px"></p>', "html")).toEqual([
      "top: 0",
      "top: 2px",
    ]);
    expect(reported('<style lang="scss">\na { b { top: 0; top: 1px } }\n</style>', "vue")).toEqual(["top: 0"]);
    expect(reported("<p>x</p>\n<style>\na { top: 0; top: 1px }\n</style>", "svelte")).toEqual(["top: 0"]);
  });
});

const PATH = "/p/a.css";
const ctx: EditorDocContext = { doc: 7, path: PATH, language: "css", uiMode: "CSS", readOnly: false, virtual: false };
const views: EditorView[] = [];

const published = (count: number) =>
  vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });

function mount(doc: string, language = "css") {
  const extensions = [SYNTAX[language]!(), cssOverwrittenPropertyExtension({ ...ctx, language })];
  const view = new EditorView({ state: completedSyntaxState(EditorState.create({ doc, extensions })) });
  views.push(view);
  return view;
}

beforeEach(() => {
  useProject.setState({ project: null, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, CSS_OVERWRITTEN_PROPERTY_PRODUCER, []);
});

describe("the overwritten property inspection in the editor", () => {
  it("publishes the message, range, severity and code", async () => {
    mount("a {\n  margin-top: 1px;\n  margin: 0;\n}\n");
    await published(1);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 1, col: 2 }, end: { line: 1, col: 17 } },
        severity: "warning",
        message: "'margin-top' is overwritten by 'margin' in the same rule",
        source: "CSS",
        code: ID,
      },
    ]);
  });

  it.each([
    ["its line", "a {\n  top: 0;\n  top: 1px;\n}\n", "a {\n  top: 1px;\n}\n"],
    ["the first of two on a line", "a { top: 0; top: 1px }", "a { top: 1px }"],
    ["the last one", "a { top: 0 !important; top: 1px }", "a { top: 0 !important; }"],
    ["a declaration with a comment", "a {\n  top: 0; /* x */\n  top: 1px;\n}", "a {\n  /* x */\n  top: 1px;\n}"],
    ["the first one of a block on its line", "a { top: 0;\n  top: 1px;\n}", "a { \n  top: 1px;\n}"],
    ["several lines", "a {\n  font-family: a,\n    b;\n  font-family: c;\n}", "a {\n  font-family: c;\n}"],
    ["a line with Windows line breaks", "a {\r\n  top: 0;\r\n  top: 1px;\r\n}", "a {\n  top: 1px;\n}"],
  ])("removes %s", async (_name, source, expected) => {
    const view = mount(source);
    await published(1);
    const [finding] = overwrittenFindings(view.state);
    const fixes = contributedQuickFixes(view, finding!.from, finding!.to);
    expect(fixes.map((f) => f.label)).toEqual(["Remove overwritten declaration"]);
    await fixes[0]!.run();
    expect(view.state.sliceDoc()).toBe(expected);
    await published(0);
  });

  it("removes the last line of indented Sass", async () => {
    const view = mount("a\n  top: 0 !important\n  top: 1px", "sass");
    await published(1);
    const [finding] = overwrittenFindings(view.state);
    await contributedQuickFixes(view, finding!.from, finding!.to)[0]!.run();
    expect(view.state.sliceDoc()).toBe("a\n  top: 0 !important");
  });
});
