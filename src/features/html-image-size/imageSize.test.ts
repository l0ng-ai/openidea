import { history, undo } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { angular } from "@/editor/core/cm/angular";
import { svelte } from "@/editor/core/cm/svelte";
import { vueLanguage } from "@/editor/core/cm/vue";
import { useProject } from "@/platform/project";
import { parsedState } from "@/test/parsedState";
import { imagePaths, imageSizeIntentions } from ".";

/** Image files by path: their size, the text of an SVG, or why they can't be read. */
let files: Record<string, [number, number] | string | Error>;
const asked: string[] = [];

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<object>()),
  call: (result: Promise<unknown>) => result,
  commands: {
    fsImageSize: async (path: string) => {
      asked.push(path);
      const file = files[path];
      if (!file) throw Object.assign(new Error("not found"), { kind: "notFound" });
      if (file instanceof Error) throw file;
      return typeof file === "string" ? null : file;
    },
    fsReadText: async (path: string) => files[path],
  },
}));

const php = await languages.find((l) => l.name === "PHP")!.load();
const PAGE = "/p/site/blog/post.html";
const views: EditorView[] = [];

beforeEach(() => {
  files = { "/p/site/blog/a.png": [600, 400] };
  asked.length = 0;
  useProject.setState({ project: { root: "/p" } as never });
});
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useProject.setState({ project: null });
});

function editor(text: string, grammar: Extension = html(), extra: Extension = []) {
  const state = parsedState({
    doc: text.replace("|", ""),
    selection: { anchor: text.indexOf("|") },
    extensions: [grammar, history(), extra],
  });
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const offered = (view: EditorView, language = "html", signal = new AbortController().signal) =>
  imageSizeIntentions(view, { path: PAGE, language }, signal);

/** The action's label and the text it leaves; null when it is not offered. */
async function applied(text: string, language = "html", grammar?: Extension) {
  const view = editor(text, grammar);
  const [action, ...rest] = await offered(view, language);
  expect(rest).toEqual([]);
  if (!action) return null;
  await action.run();
  return [action.label, view.state.doc.toString()];
}

const INSERT = "Insert image size";
const UPDATE = "Update image size";

describe("the attributes written", () => {
  it.each([
    ["no size", '<img src="a.png"|>', INSERT, '<img src="a.png" width="600" height="400">'],
    ["caret before the tag", '|<img src="a.png">', INSERT, '<img src="a.png" width="600" height="400">'],
    ["caret after the tag", '<img src="a.png">|', INSERT, '<img src="a.png" width="600" height="400">'],
    [
      "caret between two tags",
      '<img src="a.png">|<p></p>',
      INSERT,
      '<img src="a.png" width="600" height="400"><p></p>',
    ],
    ["a self-closing tag", '<img| src="a.png" />', INSERT, '<img src="a.png" width="600" height="400" />'],
    [
      "attributes after src",
      '<img |src="a.png" alt="A">',
      INSERT,
      '<img src="a.png" alt="A" width="600" height="400">',
    ],
    ["single quotes", "<img |src='a.png'>", INSERT, "<img src='a.png' width='600' height='400'>"],
    ["no quotes", "<img |src=a.png>", INSERT, '<img src=a.png width="600" height="400">'],
    ["upper case", '<IMG |SRC="a.png" WIDTH="1">', UPDATE, '<IMG SRC="a.png" WIDTH="600" height="400">'],
    ["both wrong", '<img |src="a.png" width="1" height=\'2\'>', UPDATE, '<img src="a.png" width="600" height=\'400\'>'],
    ["one wrong", '<img |src="a.png" width="600" height="2">', UPDATE, '<img src="a.png" width="600" height="400">'],
    ["one missing", '<img |height="400" src="a.png">', UPDATE, '<img height="400" src="a.png" width="600">'],
    ["an unquoted last value", "<img |src=a.png width=1>", UPDATE, '<img src=a.png width=600 height="400">'],
    [
      "an empty value",
      '<img |src="a.png" width="" height="400">',
      UPDATE,
      '<img src="a.png" width="600" height="400">',
    ],
    ["no value", '<img |width src="a.png" height>', UPDATE, '<img width="600" src="a.png" height="400">'],
    ["a percentage", '<img |src="a.png" width="600%">', UPDATE, '<img src="a.png" width="600" height="400">'],
    [
      "an attribute per line",
      '<img\n  src="a.png"\n  alt="A"|\n>',
      INSERT,
      '<img\n  src="a.png"\n  alt="A"\n  width="600"\n  height="400"\n>',
    ],
    [
      "the first of two",
      '<img |src="a.png" src="b.png">',
      INSERT,
      '<img src="a.png" src="b.png" width="600" height="400">',
    ],
  ])("%s", async (_name, text, label, expected) => {
    expect(await applied(text)).toEqual([label, expected]);
  });

  it.each([
    ["the size is right", '<img |src="a.png" width="600" height="400">'],
    ["the size is right in px", '<img |src="a.png" width="600px" height=" 400 ">'],
    ["the file is missing", '<img |src="b.png">'],
    ["src is missing", "<img |alt>"],
    ["src is empty", '<img |src="">'],
    ["the caret is in another tag", '<p|><img src="a.png"></p>'],
    ["the caret is in the text", '<p>te|xt<img src="a.png"></p>'],
    ["the tag is commented out", '<!-- <img |src="a.png"> -->'],
    ["the tag is not an image", '<source |src="a.png">'],
    ["the tag is not finished", '<img |src="a.png"'],
    ["src has a template", '<img |src="{{ base }}a.png">'],
    ["the width has a template", '<img |src="a.png" width="{{ w }}">'],
    ["the height comes from the server", '<img |src="a.png" height="<%= h %>">'],
  ])("is not offered when %s", async (_name, text) => {
    expect(await applied(text)).toBeNull();
  });

  it("works in Vue, Svelte, Angular and PHP files", async () => {
    const tag = '<img |src="a.png">';
    const sized = '<img src="a.png" width="600" height="400">';
    const cases: [string, Extension, string, string][] = [
      ["vue", vueLanguage(), "<template>\n  ", "\n</template>"],
      ["svelte", svelte(), "{#if ok}", "{/if}"],
      ["html", angular(), "@if (ok) {", "}"],
      ["php", php, "<?php $a = 1; ?>\n<p>", "</p>\n<?= $a ?>"],
    ];
    for (const [language, grammar, before, after] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- one editor at a time
      expect(await applied(before + tag + after, language, grammar)).toEqual([INSERT, before + sized + after]);
    }
  });

  it("leaves sizes and addresses that a framework computes alone", async () => {
    const vue = (attributes: string) => applied(`<template><img |${attributes}></template>`, "vue", vueLanguage());
    expect(await vue('src="a.png" :width="w"')).toBeNull();
    expect(await vue('src="a.png" v-bind:height="h"')).toBeNull();
    expect(await vue(':src="a.png"')).toBeNull();
    expect(await applied('<img |src="a.png" {width}>', "svelte", svelte())).toBeNull();
    expect(await applied('<img |src="a.png" width={w}>', "svelte", svelte())).toBeNull();
    expect(await applied("<img |src={a}>", "svelte", svelte())).toBeNull();
    expect(await applied('<img |src="a.png" [width]="w">', "html", angular())).toBeNull();
    expect(await applied('<img |src="a.png" [attr.height]="h">', "html", angular())).toBeNull();
    expect(await applied('<img |src="<?= $a ?>.png">', "php", php)).toBeNull();
    expect(await applied('<img |src="a.png" width="<?= $w ?>">', "php", php)).toBeNull();
    expect(await vue('src="a.png" v-bind="props"')).toBeNull();
    expect(await vue('src="a.png" :="props"')).toBeNull();
    expect(await vue('src="a.png" :src="photo"')).toBeNull();
    expect(await applied('<img |src="a.png" th:attr="src=@{${photo}}">')).toBeNull();
    expect(await applied('<img |src="a.png" data-th-attr="src=@{${photo}}">')).toBeNull();
    expect(await applied('<img |src="a.png" { width }>', "svelte", svelte())).toBeNull();
    expect(await applied('<img |src="a.png" {...props}>', "svelte", svelte())).toBeNull();
    expect(await applied('<img |src="a.png" { ...props }>', "svelte", svelte())).toBeNull();
    expect(await applied('<img |src="a.png" [src]="photo">', "html", angular())).toBeNull();
    expect(await applied('<img |src="blank.gif" data-src="a.png">')).toBeNull();
    expect(await applied('<img |src="a.png" {{ attrs }}>')).toBeNull();
    expect(await applied('<img |src="a.png" <?= $size ?>>', "php", php)).toBeNull();
    const conditional = '<img |src="a.png" <?php if ($big): ?>class="big"<?php endif; ?>>';
    expect(await applied(conditional, "php", php)).toBeNull();
    // Other bound attributes don't matter.
    expect(await vue('src="a.png" :alt="alt" :srcset="set"')).not.toBeNull();
    expect(await applied('<img |src="a.png" {alt} class={c}>', "svelte", svelte())).not.toBeNull();
    // A component, not the element.
    expect(await applied('<template><Img |src="a.png" /></template>', "vue", vueLanguage())).toBeNull();
  });
});

describe("the image file", () => {
  it("reads the size of an SVG from its text", async () => {
    files["/p/site/blog/a.svg"] = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24.4 12"></svg>';
    expect(await applied('<img |src="a.svg">')).toEqual([INSERT, '<img src="a.svg" width="24" height="12">']);
  });

  it.each([
    ['<svg width="30" height="20" viewBox="0 0 3 2">', "30", "20"],
    ['<svg width="1in" viewBox="0 0 3 2">', "96", "64"],
    ['<svg height="20" viewBox="0 0 3 2">', "30", "20"],
    ['<svg width="100%" height="100%" viewBox="0 0 3 2">', "3", "2"],
    ['<svg width="1em" height="1.5rem" viewBox="0 0 24 24">', "16", "24"],
    ['<svg width="1000" height="1000" style="max-width: 500px">', "1000", "1000"],
    ['<?xml version="1.0"?>\n<!-- <svg width="1" height="1"> -->\n<svg width="5" height="6">', "5", "6"],
  ])("sizes %s as browsers do", async (svg, w, h) => {
    files["/p/site/blog/b.svg"] = svg;
    expect(await applied('<img |src="b.svg">')).toEqual([INSERT, `<img src="b.svg" width="${w}" height="${h}">`]);
  });

  it.each([
    "<svg>",
    '<svg width="2ex" height="2ex" viewBox="0 0 3 2">',
    '<svg width="100">',
    '<svg height="100">',
    "not an image",
  ])("knows no size of %s", async (svg) => {
    files["/p/site/blog/b.svg"] = svg;
    expect(await applied('<img |src="b.svg">')).toBeNull();
  });

  it("finds a path from the site's root in the nearest folder that has it", async () => {
    files = { "/p/img/x.png": [1, 1], "/p/site/img/x.png": [2, 2] };
    expect(await applied('<img |src="/img/x.png">')).toEqual([INSERT, '<img src="/img/x.png" width="2" height="2">']);
    files = { "/p/x.png": [1, 1], "/p/public/x.png": [3, 3] };
    expect(await applied('<img |src="/x.png">')).toEqual([INSERT, '<img src="/x.png" width="3" height="3">']);
    // The nearest file is the one shown, even when its size can't be told.
    files = { "/p/site/x.svg": "<svg></svg>", "/p/x.svg": '<svg viewBox="0 0 24 24"></svg>' };
    expect(await applied('<img |src="/x.svg">')).toBeNull();
    files = { "/p/site/x.png": Object.assign(new Error("denied"), { kind: "permissionDenied" }), "/p/x.png": [1, 1] };
    expect(await applied('<img |src="/x.png">')).toBeNull();
  });

  it("looks up to the root of the page's project in a workspace", async () => {
    useProject.setState({ project: { root: "/state/ws", workspace: { projects: ["/p/site"] } } as never });
    files = { "/p/site/img/x.png": [2, 2] };
    expect(await applied('<img |src="/img/x.png">')).toEqual([INSERT, '<img src="/img/x.png" width="2" height="2">']);
  });

  it.each([
    ["../a.png?v=2#x", ["/p/site/a.png"]],
    ["./my%20photo%23.png", ["/p/site/blog/my photo#.png"]],
    ["100%.png", ["/p/site/blog/100%.png"]],
    ["фото.png", ["/p/site/blog/фото.png"]],
    ["https://example.com/a.png", []],
    ["//example.com/a.png", []],
    ["data:image/png;base64,AA==", []],
    ["C:/a.png", []],
    ["%5C%5Cserver%5Cshare%5Ca.png", []],
    ["%2F%2Fserver/share/a.png", []],
    ["?v=2", []],
  ])("looks for %s", (src, paths) => {
    expect(imagePaths(src, PAGE, "/p")).toEqual(paths);
  });

  it("stays in the page's folder outside the project", () => {
    expect(imagePaths("/a.png", "/tmp/x/b.html", "/p")).toEqual([
      "/tmp/x/public/a.png",
      "/tmp/x/static/a.png",
      "/tmp/x/a.png",
    ]);
    expect(imagePaths("/a.png", "C:/p/b/c.html", "C:/p")).toContain("C:/p/a.png");
  });

  it("decodes &amp; in the address", async () => {
    files["/p/site/blog/a&b.png"] = [5, 6];
    expect(await applied('<img |src="a&amp;b.png">')).toEqual([INSERT, '<img src="a&amp;b.png" width="5" height="6">']);
  });
});

describe("the action", () => {
  it("is undone in one step", async () => {
    const view = editor('<img |src="a.png" width="1">');
    await (await offered(view))[0]!.run();
    undo(view);
    expect(view.state.doc.toString()).toBe('<img src="a.png" width="1">');
  });

  it("does nothing once the text has changed", async () => {
    const view = editor('<img |src="a.png">');
    const [action] = await offered(view);
    view.dispatch({ changes: { from: 0, insert: "<p>" } });
    await action!.run();
    expect(view.state.doc.toString()).toBe('<p><img src="a.png">');
  });

  it("is not offered after the caret moved on, with a selection or in a read-only editor", async () => {
    expect(await offered(editor('<img |src="a.png">'), "html", AbortSignal.abort())).toEqual([]);
    expect(await offered(editor('<img |src="a.png">', html(), EditorState.readOnly.of(true)))).toEqual([]);
    const view = editor('<img |src="a.png">');
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    expect(await offered(view)).toEqual([]);
  });

  it("reads no file while the caret is outside an image", async () => {
    await offered(editor('<p>|</p><img src="a.png">'));
    expect(asked).toEqual([]);
  });
});
