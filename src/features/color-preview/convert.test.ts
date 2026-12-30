import { afterEach, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { less } from "@codemirror/lang-less";
import { sass } from "@codemirror/lang-sass";
import { html } from "@codemirror/lang-html";
import { vueLanguage } from "@/editor/core/cm/vue";
import { convertColor, type ColorFormat, type Rgba } from "./colors";
import { convertColorIntentions } from "./convert";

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
};

/** An editor on `text` with the caret at `|`. */
function open(text: string, language = "css", extensions: Extension = []) {
  view?.destroy();
  view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: text.indexOf("|") },
      extensions: [SYNTAX[language]!(), history(), extensions],
    }),
    parent: document.body,
  });
  return view;
}

const offered = (text: string, language = "css", extensions: Extension = []) =>
  convertColorIntentions(open(text, language, extensions), language).map((i) => i.id.replace("convertColor.", ""));

function converted(text: string, to: string, language = "css") {
  const v = open(text, language);
  void convertColorIntentions(v, language)
    .find((i) => i.id === `convertColor.${to}`)!
    .run();
  return v.state.doc.toString();
}

it("offers the formats a color is not written in", () => {
  expect(offered("a { color: #6|63399; }")).toEqual(["rgb", "hsl"]);
  expect(offered("a { color: rgb(1, |2, 3); }")).toEqual(["hex", "hsl"]);
  expect(offered("a { color: hsl(270 5|0% 40%); }")).toEqual(["hex", "rgb"]);
  expect(offered("a { color: re|d; }")).toEqual(["hex", "rgb", "hsl"]);
});

it("replaces only the color at the caret, in one undo step", () => {
  expect(converted("a { border: 1px solid #663399|; color: #fff; }", "hsl")).toBe(
    "a { border: 1px solid hsl(270, 50%, 40%); color: #fff; }",
  );
  undo(view!);
  expect(view!.state.doc.toString()).toBe("a { border: 1px solid #663399; color: #fff; }");
  expect(converted("a { background: linear-gradient(#fff, |#000); }", "rgb")).toBe(
    "a { background: linear-gradient(#fff, rgb(0, 0, 0)); }",
  );
});

it("converts a color with a component left out as none", () => {
  expect(converted("a { color: |rgb(none 128 0); }", "hex")).toBe("a { color: #008000; }");
  expect(converted("a { color: |hsl(none 0% 50%); }", "rgb")).toBe("a { color: rgb(128 128 128); }");
});

it("keeps the alpha and a function's separators", () => {
  expect(converted("a { color: |#66339980; }", "rgb")).toBe("a { color: rgba(102, 51, 153, 0.5); }");
  expect(converted("a { color: |#66339980; }", "hsl")).toBe("a { color: hsla(270, 50%, 40%, 0.5); }");
  expect(converted("a { color: |rgba(102, 51, 153, 0.5); }", "hex")).toBe("a { color: #66339980; }");
  expect(converted("a { color: |rgb(102 51 153 / 0.5); }", "hsl")).toBe("a { color: hsl(270 50% 40% / 0.5); }");
  expect(converted("a { color: |rgb(102 51 153); }", "hsl")).toBe("a { color: hsl(270 50% 40%); }");
});

it("works in Sass, Less and the styles of markup files", () => {
  expect(converted("$c: |#fff;", "rgb", "scss")).toBe("$c: rgb(255, 255, 255);");
  expect(converted("a { color: darken(|#fff, 10%); }", "rgb", "scss")).toBe(
    "a { color: darken(rgb(255, 255, 255), 10%); }",
  );
  expect(converted("a\n  color: |red\n", "hex", "sass")).toBe("a\n  color: #ff0000\n");
  expect(converted("@c: |hsl(270, 50%, 40%);", "hex", "less")).toBe("@c: #663399;");
  expect(converted("<style>a { color: |#fff }</style>", "rgb", "html")).toBe(
    "<style>a { color: rgb(255, 255, 255) }</style>",
  );
  expect(converted('<p style="color: |red">', "hex", "html")).toBe('<p style="color: #ff0000">');
  expect(converted('<style lang="scss">a { b { color: |#fff } }</style>', "rgb", "vue")).toContain(
    "rgb(255, 255, 255)",
  );
});

it("converts the values of Sass maps, not their keys", () => {
  expect(converted("$m: (primary: |#fff);", "rgb", "scss")).toBe("$m: (primary: rgb(255, 255, 255));");
  expect(converted('$m: ("primary": |rgb(1, 2, 3));', "hex", "scss")).toBe('$m: ("primary": #010203);');
  expect(converted("$m: (\n  a: (\n    b: |#000,\n  ),\n);", "rgb", "scss")).toContain("b: rgb(0, 0, 0),");
  expect(converted("$m: (red: #f00, blue: |#00f);", "rgb", "scss")).toBe("$m: (red: #f00, blue: rgb(0, 0, 255));");
  expect(offered("$m: (red: #f00, bl|ue: #00f);", "scss")).toEqual([]);
});

it("offers nothing on a word that is no fixed color", () => {
  for (const text of [
    "a { color: Canvas|Text; }",
    "a { background: Button|Face; }",
    "a { font-family: Sn|ow, serif; }",
    "a { grid-area: t|an; }",
    "a { -webkit-animation: r|ed 1s; }",
  ])
    expect(offered(text), text).toEqual([]);
  expect(offered("$font: r|ed;", "scss")).toEqual(["hex", "rgb", "hsl"]);
});

it("offers nothing on other functions and Less mixins named like a color", () => {
  expect(offered("a { color: my-rg|b(1, 2, 3); }", "scss")).toEqual([]);
  expect(offered("a { color: t.rg|b(1, 2, 3); }", "scss")).toEqual([]);
  expect(offered("a { color: my-rg|b(1, 2, 3); }", "less")).toEqual([]);
  for (const text of ["a { #a|dd; }", "a { #a|dd(); }", "#a|dd() { color: red; }"])
    expect(offered(text, "less"), text).toEqual([]);
});

it("offers nothing where the text is not a color value", () => {
  for (const text of [
    "a { co|lor: #fff; }",
    "a { color:| #fff; }",
    "#a|dd { color: #fff; }",
    "a { fill: url(#a|bc); }",
    'a { content: "#f|ff"; }',
    "/* color: #f|ff */",
    'a { content: "color: #f|ff"; }',
    "a { color: oklch(0.|7 0.1 200); }",
    "a { color: tran|sparent; }",
  ])
    expect(offered(text), text).toEqual([]);
  expect(offered("#a|dd { color: #fff; }", "less")).toEqual([]);
  expect(offered("// color: #f|ff", "scss")).toEqual([]);
  expect(offered("a:hover #a|dd { color: #fff; }", "scss")).toEqual([]);
  expect(offered("<p>color: #f|ff</p>", "html")).toEqual([]);
  expect(offered("a { #a|dd & { color: #fff; } }", "scss")).toEqual([]);
  expect(offered('<a href="#a|dd">#add</a>', "html")).toEqual([]);
  expect(offered('<script>const c = "#f|ff";</script>', "html")).toEqual([]);
  expect(offered("a { color: #f|ff; }", "css", EditorState.readOnly.of(true))).toEqual([]);
});

it("leaves a document that changed since the actions were listed", () => {
  const v = open("a { color: |#fff; }");
  const [toRgb] = convertColorIntentions(v, "css");
  v.dispatch({ changes: { from: 0, insert: "b, " } });
  void toRgb!.run();
  expect(v.state.doc.toString()).toBe("b, a { color: #fff; }");
});

it("writes hsl() that reads back as the same color", () => {
  const original = { from: 0, to: 4, text: "#fff", format: "hex" as ColorFormat };
  const back = (text: string) => {
    const [h, s, l] = text.match(/[\d.]+/g)!.map(Number) as [number, number, number];
    const c = (1 - Math.abs((2 * l) / 100 - 1)) * (s / 100);
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const rgb = [
      [c, x, 0],
      [x, c, 0],
      [0, c, x],
      [0, x, c],
      [x, 0, c],
      [c, 0, x],
    ][Math.floor(h / 60)]!;
    return rgb.map((v) => Math.abs(Math.round((v + l / 100 - c / 2) * 255)));
  };
  for (let r = 0; r < 256; r += 5)
    for (let g = 0; g < 256; g += 3)
      for (let b = 0; b < 256; b += 15) {
        const text = convertColor([r, g, b, 1] as Rgba, "hsl", original);
        expect(back(text), text).toEqual([r, g, b]);
      }
  expect(convertColor([255, 0, 1, 1], "hsl", original)).not.toContain("360");
});
