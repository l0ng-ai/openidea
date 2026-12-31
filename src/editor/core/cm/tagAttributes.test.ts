import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions } from "@/editor/api";
import { validateEditorExtras } from "@/platform/editorSettings";
import { astro } from "./astro";
import { django } from "./django";
import { prefsExtension } from "./prefs";
import { razor } from "./razor";
import { svelte } from "./svelte";
import { tagAttributes } from "./tagAttributes";
import { twig } from "./twig";
import { vueLanguage } from "./vue";

const SPLIT = "Put attributes on separate lines";
const JOIN = "Put attributes on one line";
const jsx = () => javascript({ jsx: true, typescript: true });
const load = (name: string) => languages.find((l) => l.name === name)!.load();

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An editor on `text`, the caret at `|`. */
function editor(text: string, language: Extension = html(), extra: Extension = []): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: text.indexOf("|") },
      extensions: [language, tagAttributes, history(), extra],
    }),
  });
  views.push(view);
  return view;
}

const labels = (view: EditorView) => contributedIntentions(view).map((i) => i.label);

/** The text after running the intention, the caret marked again. */
function apply(view: EditorView, label: string): string {
  void contributedIntentions(view)
    .find((i) => i.label === label)!
    .run();
  const { doc, selection } = view.state;
  return `${doc.sliceString(0, selection.main.head)}|${doc.sliceString(selection.main.head)}`;
}

describe("Put attributes on separate lines", () => {
  // IDEA's own test case.
  it("lines the attributes up under the first one", () => {
    const view = editor('<div cl|ass="test" about="test2" title=""></div>');
    expect(labels(view)).toEqual([SPLIT]);
    expect(apply(view, SPLIT)).toBe('<div cl|ass="test"\n     about="test2"\n     title=""></div>');
    expect(labels(view)).toEqual([JOIN]);
    undo(view);
    expect(view.state.doc.toString()).toBe('<div class="test" about="test2" title=""></div>');
  });

  it("keeps the indentation of a first attribute on its own line", () => {
    const view = editor('  <a\n    id="1" |b="2"  c="3"\n  >x</a>');
    expect(labels(view)).toEqual([SPLIT, JOIN]);
    expect(apply(view, SPLIT)).toBe('  <a\n    id="1"\n    |b="2"\n    c="3"\n  >x</a>');
  });

  it("aligns attributes that are already on other lines", () => {
    expect(apply(editor('<a |x="1" y="2"\n\n z="3">'), SPLIT)).toBe('<a |x="1"\n   y="2"\n   z="3">');
  });

  it("indents with the line's tabs and aligns with spaces", () => {
    expect(apply(editor('\t\t<a |x="1" y="2">'), SPLIT)).toBe('\t\t<a |x="1"\n\t\t   y="2">');
  });

  it("counts wide characters before the tag as two columns", () => {
    expect(apply(editor('<p>日本<a |x="1" y="2">'), SPLIT)).toBe(`<p>日本<a |x="1"\n${" ".repeat(10)}y="2">`);
  });

  it("leaves the lines inside a value alone", () => {
    const view = editor("<B a onClick|={() => {\n  go();\n}} c />", jsx());
    expect(labels(view)).toEqual([SPLIT]);
    expect(apply(view, SPLIT)).toBe("<B a\n   onClick|={() => {\n  go();\n}}\n   c />");
  });

  it("keeps the line separator of the document", () => {
    const view = editor('<a |x="1" y="2">', html(), EditorState.lineSeparator.of("\r\n"));
    apply(view, SPLIT);
    expect(view.state.doc.lines).toBe(2);
    expect(view.state.sliceDoc()).toBe('<a x="1"\r\n   y="2">');
  });
});

describe("Put attributes on one line", () => {
  it.each([
    ["aligned attributes", '<div cl|ass="a"\n     id="b"></div>', '<div cl|ass="a" id="b"></div>'],
    ["breaks around the attributes", '<div\n  class="a"\n\n  i|d="b"\n></div>', '<div class="a" i|d="b"></div>'],
    ["a single attribute", '<div\n  i|d="b"\n></div>', '<div i|d="b"></div>'],
    ["an unquoted value before />", "<img\n  a|lt=x\n  src=y\n/>", "<img a|lt=x src=y />"],
  ])("joins %s", (_name, text, expected) => {
    const view = editor(text);
    expect(labels(view)).toEqual([JOIN]);
    expect(apply(view, JOIN)).toBe(expected);
  });

  it("joins a JSX element laid out by Prettier", () => {
    const view = editor("const a = (\n  <Foo\n    a={1}\n    {...r|est}\n    on\n  />\n);", jsx());
    expect(apply(view, JOIN)).toBe("const a = (\n  <Foo a={1} {...r|est} on />\n);");
  });

  it("is not offered when a value spans lines", () => {
    expect(labels(editor('<a\n  cl|ass="b\n  c"\n  id="d">'))).toEqual([]);
  });

  it("works in a document with CRLF line separators", () => {
    const view = editor('<a |x="1"\r\n   y="2">', html(), EditorState.lineSeparator.of("\r\n"));
    expect(apply(view, JOIN)).toBe('<a |x="1" y="2">');
  });
});

describe("neither is offered", () => {
  it.each<[string, string, Extension?]>([
    ["on the tag name", '<di|v a="1" b="2">'],
    ["in the text", '<div a="1" b="2">te|xt</div>'],
    ["for a single attribute on the tag's line", '<div |a="1">'],
    ["around a JSX comment", "const a = <B |a /* why */ b />;", jsx()],
    ["around a JSX line comment", "const a = <B\n  |a // why\n  b\n/>;", jsx()],
    ["after a comment behind the tag name", "const a = <B // why\n  |a\n  b\n/>;", jsx()],
    ["before a JSX comment", "const a = <B\n  |a\n  b // why\n/>;", jsx()],
    ["in a handler's statements", "const a = <B a on={() => { g|o(); }} />;", jsx()],
    ["around a template tag", '<div |a="1" {% if x %}b="2"{% endif %} c="3">', django()],
    ["in an unfinished tag", '<div |a="1" b="2"\n<p>'],
  ])("%s", (_name, text, language) => {
    expect(labels(editor(text, language))).toEqual([]);
  });

  it("with a selection", () => {
    const view = editor('<div |a="1" b="2">');
    view.dispatch({ selection: { anchor: 5, head: 8 } });
    expect(labels(view)).toEqual([]);
  });

  it.each(["#[\n  F|oo(1, 2)\n]\nclass A {}", "#[F|oo, Bar]\nclass A {}"])("on the PHP attribute %j", async (code) => {
    expect(labels(editor(`<?php\n${code}`, await load("PHP")))).toEqual([]);
  });

  it("in a read-only editor", () => {
    expect(labels(editor('<div |a="1" b="2">', html(), EditorState.readOnly.of(true)))).toEqual([]);
  });
});

it("takes the innermost JSX tag", () => {
  const view = editor("const a = <B x={<i c|={1} d={2} />} y />;", jsx());
  expect(apply(view, SPLIT)).toBe(`const a = <B x={<i c|={1}\n${" ".repeat(19)}d={2} />} y />;`);
});

it.each<[string, () => Extension | Promise<Extension>, string, string]>([
  ["XML", () => load("XML"), '<a |x="1" n:y="2"/>', '<a |x="1"\n   n:y="2"/>'],
  ["PHP", () => load("PHP"), '<a |x="<?= $y ?>" b>', '<a |x="<?= $y ?>"\n   b>'],
  ["Vue", () => vueLanguage(), "<template><a |:x='y' @b='c' #d /></template>", ""],
  [
    "Svelte",
    () => svelte(),
    "<a |x={y} {b} {...c} on:d={() => e(1)}>",
    "<a |x={y}\n   {b}\n   {...c}\n   on:d={() => e(1)}>",
  ],
  ["Astro", () => astro(), "<a |x={y} {...c} />", "<a |x={y}\n   {...c} />"],
  ["a script tag", () => html(), '<script |src="a" defer></script>', '<script |src="a"\n        defer></script>'],
  ["Twig", () => twig(), '<a |x="{{ y }}" b="c">', '<a |x="{{ y }}"\n   b="c">'],
  ["Razor", () => razor(), '<a |x="@y" @onclick="Go">', '<a |x="@y"\n   @onclick="Go">'],
])("splits and joins in %s", async (name, language, text, expected) => {
  const view = editor(text, await language());
  const pad = " ".repeat("<template><a ".length);
  expect(apply(view, SPLIT)).toBe(
    name === "Vue" ? `<template><a |:x='y'\n${pad}@b='c'\n${pad}#d /></template>` : expected,
  );
  expect(apply(view, JOIN)).toBe(text);
});

it.each([
  ["html", false, [SPLIT]],
  ["typescriptreact", false, [SPLIT]],
  ["html", true, []],
  ["markdown", false, []],
])("is part of the editor for %s (read-only: %s)", (language, readOnly, expected) => {
  const view = new EditorView({
    state: EditorState.create({
      doc: '<a x="1" y="2">',
      selection: { anchor: 3 },
      extensions: [
        html(),
        prefsExtension({
          prefs: validateEditorExtras({}),
          path: "",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly,
          language,
        }),
      ],
    }),
  });
  views.push(view);
  expect(labels(view)).toEqual(expected);
});
