import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { languages } from "@codemirror/language-data";
import { angular } from "@/editor/core/cm/angular";
import { astro } from "@/editor/core/cm/astro";
import { django } from "@/editor/core/cm/django";
import { freemarker } from "@/editor/core/cm/freemarker";
import { goHtml } from "@/editor/core/cm/gohtml";
import { jinjaHtml } from "@/editor/core/cm/jinja";
import { gsp } from "@/editor/core/cm/gsp";
import { jsp } from "@/editor/core/cm/jsp";
import { razor } from "@/editor/core/cm/razor";
import { svelte } from "@/editor/core/cm/svelte";
import { twig } from "@/editor/core/cm/twig";
import { vueLanguage } from "@/editor/core/cm/vue";
import { completedSyntaxState } from "@/test/syntax";
import { editPointFrom, moveToEditPoint } from "../emmet/editPoints";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const xml = () => languages.find((l) => l.name === "XML")!.load();
const tsx = javascript({ jsx: true, typescript: true });

/** `text` with `|` at every edit point, found going forward; going back must find the same ones. */
function marked(text: string, language: Extension): string {
  const state = completedSyntaxState(EditorState.create({ doc: text, extensions: language }));
  const walk = (from: number, dir: 1 | -1) => {
    const points: number[] = [];
    for (let p = editPointFrom(state, from, dir); p !== null; p = editPointFrom(state, p, dir)) points.push(p);
    return points;
  };
  const points = walk(0, 1);
  expect(walk(text.length, -1).reverse()).toEqual(points);
  return points.reduceRight((t, p) => `${t.slice(0, p)}|${t.slice(p)}`, text);
}

/** Presses the action with carets at `|`; returns the document with the carets after it. */
function press(text: string, dir: 1 | -1): string {
  const parts = text.split("|");
  const doc = parts.join("");
  let at = 0;
  const carets = parts.slice(0, -1).map((part) => EditorSelection.cursor((at += part.length)));
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(carets),
      extensions: [html(), EditorState.allowMultipleSelections.of(true)],
    }),
  });
  views.push(view);
  moveToEditPoint(dir)(view);
  return view.state.selection.ranges.reduceRight((t, r) => `${t.slice(0, r.head)}|${t.slice(r.head)}`, doc);
}

describe("emmet edit points", () => {
  it("are empty attribute values, adjacent tags and blank lines between tags", () => {
    expect(marked(`<ul class="" id=''>\n  \n  <li></li><li>a</li>\n\n</ul>`, html())).toBe(
      `<ul class="|" id='|'>\n  |\n  <li>|</li>|<li>a</li>\n|\n</ul>`,
    );
  });

  it("leave out filled values, self-closing tags, comments, scripts and styles", () => {
    const text = [
      `<p title="a" lang=' '>it's "" and ''</p>`,
      `<br/><b>x</b>`,
      `<!--`,
      ``,
      `<i></i> a="" -->`,
      `<script>`,
      ``,
      `const a = "", b = "<i></i>";`,
      `</script>`,
      `<style>`,
      ``,
      `a::before { content: ""; }`,
      `</style>`,
    ].join("\n");
    expect(marked(text, html())).toBe(text);
  });

  it("work in XML", async () => {
    expect(marked(`<a x="">\n\n  <b></b><c/><d>1</d>\n  <![CDATA[<e></e>]]>\n</a>`, await xml())).toBe(
      `<a x="|">\n|\n  <b>|</b>|<c/><d>1</d>\n  <![CDATA[<e></e>]]>\n</a>`,
    );
  });

  it("work in JSX, not in the code around it", () => {
    const text = [
      `const a = "";`,
      ``,
      `const b = f<A<B>>(<ul className="" x={""}>`,
      ``,
      `  <li></li><Item/><b>x</b>`,
      `  {a}<></>`,
      `</ul>);`,
      ``,
      `const c = 1;`,
    ].join("\n");
    expect(marked(text, tsx)).toBe(
      text
        .replace(`className=""`, `className="|"`)
        .replace(`>\n\n`, `>\n|\n`)
        .replace(`<li></li><Item`, `<li>|</li>|<Item`)
        .replace(`<></>`, `<>|</>`),
    );
  });

  it.each<[string, () => Extension]>([
    ["Angular", angular],
    ["Astro", astro],
    ["Django", django],
    ["FreeMarker", freemarker],
    ["Go", goHtml],
    ["GSP", gsp],
    ["Jinja", jinjaHtml],
    ["JSP", jsp],
    ["Razor", razor],
    ["Svelte", svelte],
    ["Twig", twig],
  ])("work in %s templates", (_name, language) => {
    expect(marked(`<ul class="">\n\n  <li></li>\n</ul>`, language())).toBe(`<ul class="|">\n|\n  <li>|</li>\n</ul>`);
  });

  it.each<[string, () => Extension, string]>([
    ["JSP", jsp, `<%\n  String a = "";\n\n  int b = 2;\n%>\n`],
    ["GSP", gsp, `<%\n  def a = ""\n\n  def b = 2\n%>\${""}\n`],
    ["Twig", twig, `{% if x == "" %}{{ "" }}\n`],
    ["Django", django, `{% if x == "" %}{{ "" }}\n`],
    ["Jinja", jinjaHtml, `{% if x == "" %}{{ "" }}\n`],
    ["Go", goHtml, `{{ if eq .X "" }}{{ "" }}\n`],
    ["FreeMarker", freemarker, `<#if x == "">\${""}\n`],
  ])("are found after %s code with empty strings or blank lines", (_name, language, code) => {
    expect(marked(`${code}<p class="">a</p>\n<script>\n\nlet b = "";\n</script>`, language())).toBe(
      `${code}<p class="|">a</p>\n<script>\n\nlet b = "";\n</script>`,
    );
  });

  it("include blank lines inside text", () => {
    expect(marked(`<p>one\n\ntwo</p>`, html())).toBe(`<p>one\n|\ntwo</p>`);
  });

  it("work in Vue templates, bound attributes included", async () => {
    const text = `<template>\n  <p :title="" @click=""></p>{{ "" }}\n</template>\n<script>\n\nlet a = "";\n</script>`;
    expect(marked(text, await vueLanguage())).toBe(
      text.replace(`:title="" @click=""></p>`, `:title="|" @click="|">|</p>`),
    );
  });
});

describe("Next / Previous Emmet Edit Point", () => {
  it("moves the caret and stays at the last one", () => {
    expect(press(`|<p id=""></p>`, 1)).toBe(`<p id="|"></p>`);
    expect(press(`<p id="|"></p>`, 1)).toBe(`<p id="">|</p>`);
    expect(press(`<p id="">|</p>`, 1)).toBe(`<p id="">|</p>`);
    expect(press(`<p id="">|</p>`, -1)).toBe(`<p id="|"></p>`);
    expect(press(`<p id="|"></p>`, -1)).toBe(`<p id="|"></p>`);
  });

  it("goes to the end of an indented blank line", () => {
    expect(press(`<p>\n|    \n</p>`, 1)).toBe(`<p>\n    |\n</p>`);
    expect(press(`<p>\n    \n</p>|`, -1)).toBe(`<p>\n    |\n</p>`);
  });

  it("moves every caret, keeping one that has nowhere to go", () => {
    expect(press(`<p>|a</p>\n<i></i>\n<p>|b</p>`, 1)).toBe(`<p>a</p>\n<i>|</i>\n<p>|b</p>`);
    expect(press(`<p>a|</p>\n<i></i>\n<p>|b</p>`, -1)).toBe(`<p>a|</p>\n<i>|</i>\n<p>b</p>`);
    // Two carets before the same point meet there.
    expect(press(`<p>|a|</p>\n<i></i>\n<b>|</b>`, 1)).toBe(`<p>a</p>\n<i>|</i>\n<b>|</b>`);
  });

  it("scans the document once, however many carets there are", () => {
    const lines = 2000;
    const view = new EditorView({
      state: EditorState.create({
        doc: "a\n".repeat(lines),
        selection: EditorSelection.create(Array.from({ length: lines }, (_, i) => EditorSelection.cursor(i * 2))),
        extensions: [html(), EditorState.allowMultipleSelections.of(true)],
      }),
    });
    views.push(view);
    const read = vi.spyOn(Object.getPrototypeOf(view.state.doc) as { line: (n: number) => unknown }, "line");
    for (const dir of [1, -1] as const) {
      expect(moveToEditPoint(dir)(view)).toBe(false);
      expect(read.mock.calls.length).toBeLessThan(lines * 3);
      read.mockClear();
    }
    read.mockRestore();
  });
});
