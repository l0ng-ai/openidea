import { afterEach, describe, expect, it, vi } from "vitest";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { vueLanguage } from "@/editor/core/cm/vue";
import type { SassMember } from "@/platform/ipc";
import { setInvokeRoute } from "@/platform/tauriCore";
import { lspDoc } from "./lsp";
import { declaresSassMember, sassDeclaration, sassMemberSource, sassPrefixAt, sassReferenceAt } from "./sassMembers";

const member = (kind: SassMember["kind"], name: string, detail = "", namespace: string | null = null): SassMember => ({
  kind,
  name,
  namespace,
  detail,
  location: { path: "/p/main.scss", range: { start: { line: 0, col: 1 }, end: { line: 0, col: 2 } }, uri: null },
});

const MEMBERS = [
  member("function", "calcSize", "$val"),
  member("variable", "gap", "4px"),
  member("mixin", "card"),
  member("mixin", "size", "$w"),
  member("function", "calcSize", "$val", "utils"),
];

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.unstubAllGlobals();
});

/** A view of `marked` with the caret at `|`. */
function open(marked: string, language = "scss") {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  setInvokeRoute((cmd) => Promise.resolve(cmd === "web_sass_members" ? MEMBERS : null));
  const state = EditorState.create({
    doc: marked.replace("|", ""),
    selection: { anchor: marked.indexOf("|") },
    extensions: [
      language === "vue" ? vueLanguage() : [],
      lspDoc.of({ doc: 1, path: `/p/a.${language}`, language, uiMode: language, readOnly: false }),
    ],
  });
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const at = (marked: string) => sassReferenceAt(marked.replace("|", ""), marked.indexOf("|"));

describe("Sass member references", () => {
  it.each([
    ["width: calc|Size(16);", { kind: "function", namespace: null, name: "calcSize" }],
    ["width: utils.calcSize|(16);", { kind: "function", namespace: "utils", name: "calcSize" }],
    ["margin: -$ga|p;", { kind: "variable", namespace: null, name: "gap" }],
    ["margin: 0 theme.$g|ap;", { kind: "variable", namespace: "theme", name: "gap" }],
    [".a-#{$ga|p} {", { kind: "variable", namespace: null, name: "gap" }],
    ["$sizes: ($ga|p: 1px);", { kind: "variable", namespace: null, name: "gap" }],
    ["$sizes: (1px: 2px, $ga|p: 1px);", { kind: "variable", namespace: null, name: "gap" }],
    ["@include ca|rd;", { kind: "mixin", namespace: null, name: "card" }],
    ["@include m.size|(1px);", { kind: "mixin", namespace: "m", name: "size" }],
  ])("reads %s", (line, expected) => expect(at(line)).toEqual(expected));

  it.each([
    "$ga|p: 4px;",
    "@include size($ga|p: 4px);",
    "@include size(1px, $ga|p: 4px);",
    "@function calc|Size($v) {",
    "@mixin ca|rd {",
    "// $ga|p",
    "col|or: red;",
    ".ca|rd {",
  ])("leaves %s alone", (line) => expect(at(line)).toBeNull());

  it("tells what the file declares itself", () => {
    const fn = { kind: "function", namespace: null, name: "calc-size" } as const;
    expect(declaresSassMember("@function calc_size($v) {}", fn)).toBe(true);
    expect(declaresSassMember("@function calc-size-2($v) {}", fn)).toBe(false);
    const variable = { kind: "variable", namespace: null, name: "v" } as const;
    expect(declaresSassMember("@function f($a, $v) {}", variable)).toBe(true);
    expect(declaresSassMember("@each $v in $list {}", variable)).toBe(true);
    expect(declaresSassMember(".a { width: $v }", variable)).toBe(false);
  });

  const v = { kind: "variable", namespace: null, name: "v" } as const;

  it.each([
    "$v: 1px;",
    ".a { $v : 1px !default }",
    "@mixin m($a: f(1, (2 3)), $v) {}",
    "@mixin m(\n  $a: 1px, // (first\n  $v: 2px,\n) {}",
    "@function f($v...) {}",
    "@include m($a: 1) using ($k, $v) {}",
    "=m($v: 1px)\n  width: $v",
    "@each $k, $v in (a: 1) {}",
    "@for $v from 1 through 3 {}",
    ".a { background: url(//cdn.test/a.png) } $v: 1px;",
    '$a: "it\'s // not a comment"; $v: 1px;',
    ".a-#{f($b)} { $v: 1px }",
    "@function asset-url($v) {}",
    "@mixin größe($v) {}",
    ".a { background: url(//cdn.test/#{f(1)}/a.png) } $v: 1px;",
    "@mixin m($v { width: 1px }",
  ])("takes %j for a declaration of $v", (text) => expect(declaresSassMember(text, v)).toBe(true));

  it.each([
    "@include m($v: 1px);",
    "@include m(\n  $a: 1px,\n  $v: $v\n);",
    ".a { width: f($v: 1px) }",
    '@use "theme" with ($v: 1px);',
    "$map: (a: (b: $v), $v: 1);",
    "@mixin m($a: $v, $b: f($v)) {}",
    "@each $k in $v {}",
    "@for $i from 1 through $v {}",
    "// $v: 1px;",
    "/* @mixin m($v) {} */",
    '.a { content: "$v: 1px" }',
    "@mixin m($v-2) {}",
  ])("takes %j for no declaration of $v", (text) => expect(declaresSassMember(text, v)).toBe(false));

  it("skips a function or a mixin that is commented out", () => {
    expect(declaresSassMember("// @function v() {}", { ...v, kind: "function" })).toBe(false);
    expect(declaresSassMember("/*\n@mixin v {}\n*/", { ...v, kind: "mixin" })).toBe(false);
  });
});

describe("Go to Declaration of a Sass member", () => {
  const goto = (marked: string, language?: string) => {
    const view = open(marked, language);
    return sassDeclaration(view, view.state.selection.main.head);
  };

  it("finds the member another file declares", async () => {
    expect(await goto(".a { width: calc|Size(1) }")).toBe(MEMBERS[0]);
    expect(await goto(".a { width: utils.calc|Size(1) }")).toBe(MEMBERS[4]);
    expect(await goto(`<style lang="scss">\n.a { width: calc|Size(1) }\n</style>`, "vue")).toBe(MEMBERS[0]);
  });

  it("follows a variable passed to an argument of the same name", async () => {
    expect(await goto("@include size($gap: $ga|p);")).toBe(MEMBERS[1]);
    expect(await goto("@include size(\n  $gap: $ga|p\n);")).toBe(MEMBERS[1]);
    expect(await goto("@include size($ga|p: $gap);")).toBeNull();
    expect(await goto("@mixin b($gap) { width: $ga|p }")).toBeNull();
  });

  it("reads the component's own style block for declarations", async () => {
    const component = (style: string) =>
      `<template><code>image/*</code></template>\n<style lang="scss">\n${style}\n</style>\n<style>/* $gap: 1px; */</style>`;
    expect(await goto(component("$gap: 1px; /* x */ .a { width: $ga|p }"), "vue")).toBeNull();
    expect(await goto(component(".a { width: $ga|p }"), "vue")).toBe(MEMBERS[1]);
  });

  it("leaves the file's own members, other languages and a component's script to their servers", async () => {
    expect(await goto("@function calcSize($v) {}\n.a { width: calc|Size(1) }")).toBeNull();
    expect(await goto(".a { width: calc|Size(1) }", "less")).toBeNull();
    expect(await goto(`<script>\ncalc|Size(1);\n</script>`, "vue")).toBeNull();
  });
});

describe("Sass member completion", () => {
  const complete = async (marked: string, explicit = false) => {
    const view = open(marked);
    const pos = view.state.selection.main.head;
    const result = await sassMemberSource(new CompletionContext(view.state, pos, explicit, view));
    return { view, pos, result, labels: result?.options.map((o) => `${o.label}${o.detail ?? ""}`) };
  };

  it("offers what fits the place", async () => {
    expect((await complete(".a { width: calc|")).labels).toEqual(["calcSize($val)", "$gap"]);
    expect((await complete(".a { width: $|")).labels).toEqual(["$gap"]);
    expect((await complete(".a { width: utils.|")).labels).toEqual(["calcSize($val)"]);
    expect((await complete("@include |", true)).labels).toEqual(["card", "size($w)"]);
    expect(sassPrefixAt("  col")).toBeNull();
    expect(sassPrefixAt("@use 'a")).toBeNull();
    expect(sassPrefixAt("width: 1px; // calc")).toBeNull();
  });

  it("inserts the call with the caret between its parentheses", async () => {
    const { view, pos, result } = await complete(".a { width: calc|");
    const option = result!.options[0]!;
    if (typeof option.apply === "function") option.apply(view, option, result!.from, pos);
    expect(view.state.doc.toString()).toBe(".a { width: calcSize()");
    expect(view.state.selection.main.head).toBe(view.state.doc.length - 1);
  });
});
