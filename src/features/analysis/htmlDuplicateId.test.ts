import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { duplicateIds, htmlDuplicateIdExtension } from "./htmlDuplicateId";

/** The text up to each reported id's end, cut to the id and what precedes it on its tag. */
const check = (source: string) =>
  duplicateIds(EditorState.create({ doc: source }).doc).map(
    ({ from, to }) => `${source.slice(source.lastIndexOf("<", from), from)}[${source.slice(from, to)}]`,
  );

describe("duplicate ids", () => {
  it("reports every use, whatever the quotes, the case of the attribute and the nesting", () => {
    expect(check(`<div id="a"><p ID='a'></p></div><br id=a><i id="b"></i>`)).toEqual([
      '<div id="[a]',
      "<p ID='[a]",
      "<br id=[a]",
    ]);
  });

  it("reports two ids in source order", () => {
    expect(check('<a id="x"></a><a id="y"></a><a id="y"></a><a id="x"></a>')).toEqual([
      '<a id="[x]',
      '<a id="[y]',
      '<a id="[y]',
      '<a id="[x]',
    ]);
  });

  it("reports ids that name an Object member", () => {
    expect(check('<p id="constructor"></p>')).toEqual([]);
    expect(check('<p id="constructor"></p><p id="constructor"></p>')).toHaveLength(2);
  });

  it.each([
    ["ids that differ in case", '<p id="a"></p><p id="A"></p>'],
    ["empty and blank ids", '<p id=""></p><p id=""></p><p id=" "></p><p id=" "></p><p id></p><p id></p>'],
    ["other attributes", '<p id="a" name="a" data-id="a" :id="a"></p><label for="a"></label><p data-id="a"></p>'],
    ["an id written twice on one tag", '<p id="a" id="a"></p>'],
    ["comments, scripts and text areas", '<p id="a"></p><!-- <p id="a"> --><textarea><p id="a"></textarea>'],
    ["a template in a script", '<p id="a"></p><script type="text/template"><p id="a"></p></script>'],
    ["an id still being typed", '<p id="a"></p><p id="a'],
    ["ids a template fills in", '<p id="{{ x }}"></p><p id="{{ x }}"></p><p id="${y}"></p><p id="${y}"></p>'],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("checks each <template> on its own", () => {
    expect(check('<p id="a"></p><template><p id="a"></p></template><template><p id="a"></p></template>')).toEqual([]);
    expect(check('<template><p id="a"></p><b id="a"></b></template><p id="a"></p>')).toEqual([
      '<p id="[a]',
      '<b id="[a]',
    ]);
    // The outer content goes on after a nested template.
    expect(check('<template><p id="a"></p><template><i id="a"></i></template><b id="a"></b></template>')).toEqual([
      '<p id="[a]',
      '<b id="[a]',
    ]);
  });

  it.each([
    ["<ng-template>", '<ng-template #x><p id="a"></p></ng-template><ng-template #y><p id="a"></p></ng-template>'],
    ["<noscript>", '<img id="a" data-src="x.jpg"><noscript><img id="a" src="x.jpg"></noscript>'],
    [
      "a Thymeleaf fragment",
      '<form th:fragment="in"><i id="a"></i></form><form data-th-fragment="up"><i id="a"></i></form>',
    ],
    ["a Thymeleaf fragment with the id itself", '<p th:fragment="x" id="a"></p><p th:fragment="y" id="a"></p>'],
  ])("checks the content of %s on its own", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it.each([
    ["Vue", '<p v-if="x" id="a"></p><p v-else id="a"></p>'],
    ["Angular", '<p *ngIf="x" id="a"></p><p *ngIf="!x" id="a"></p>'],
    ["AngularJS", '<p ng-if="x" id="a"></p><p data-ng-if="!x" id="a"></p>'],
    ["Thymeleaf", '<p th:if="${x}" id="a"></p><p th:unless="${x}" id="a"></p>'],
    ["nested content", '<div v-if="x"><p><b id="a"></b></p></div><div v-else><b id="a"></b></div>'],
  ])("leaves elements shown on a condition alone: %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("takes what follows a self-closing conditional component as shown", () => {
    expect(check('<app-x *ngIf="x" id="a" /><p id="a"></p><b id="a"></b>')).toEqual(['<p id="[a]', '<b id="[a]']);
  });

  it("goes on after a conditional element", () => {
    expect(check('<div v-if="x"><p v-if="y" id="a"></p><i id="a"></i></div><p id="a"></p><b id="a"></b>')).toEqual([
      '<p id="[a]',
      '<b id="[a]',
    ]);
  });

  it.each([
    "{% if x %}",
    "{%- if x %}",
    "<% if (x) { %>",
    "<?php if ($x): ?>",
    "<?= $x ?>",
    "{{#if x}}",
    "{{^x}}",
    "{{ if .X }}",
    "{{- range .X }}",
    "@if (x) {",
    "@defer {",
    '<!--#if expr="$x" -->',
    "<#if x>",
    "[#if x]",
  ])("leaves a file with %s alone", (tag) => {
    expect(check(`${tag}<p id="a"></p><p id="a"></p>`)).toEqual([]);
  });

  it.each([
    "{{ name }}",
    "{{ iffy }}",
    "{{ range.start }}",
    "<!-- #if -->",
    "@media print {",
    '<?xml version="1.0"?>',
    "me@if.example.com",
  ])("still checks a file with %s", (text) => {
    expect(check(`${text}<p id="a"></p><p id="a"></p>`)).toHaveLength(2);
  });
});

describe("the editor plugin", () => {
  const PATH = "/p/index.html";
  const views: EditorView[] = [];
  const open = (doc: string, ctx: Partial<EditorDocContext> = {}) => {
    const context = { doc: 1, path: PATH, language: "html", uiMode: "HTML", readOnly: false, ...ctx };
    const view = new EditorView({ state: EditorState.create({ doc, extensions: htmlDuplicateIdExtension(context) }) });
    views.push(view);
    return view;
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    vi.useRealTimers();
  });

  it("marks the ids as errors, follows edits and clears them on close", () => {
    const view = open('<p id="a"></p>\n<p id="a"></p>');
    expect(diagnosticsFor(PATH)).toMatchObject([
      { severity: "error", message: "Duplicate id reference", range: { start: { line: 0, col: 7 } } },
      { range: { start: { line: 1, col: 7 }, end: { line: 1, col: 8 } } },
    ]);
    view.dispatch({ changes: { from: 7, to: 8, insert: "b" } });
    vi.advanceTimersByTime(1000);
    expect(diagnosticsFor(PATH)).toEqual([]);
    view.dispatch({ changes: { from: 7, to: 8, insert: "a" } });
    vi.advanceTimersByTime(1000);
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    views.pop()!.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("leaves other languages, read-only and library files alone", () => {
    const source = '<p id="a"></p><p id="a"></p>';
    open(source, { language: "vue" });
    open(source, { readOnly: true });
    open(source, { virtual: true });
    open(source, { doc: -1 });
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("leaves a very long file alone", () => {
    open('<p id="a"></p><p id="a"></p>' + " ".repeat(200_000));
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
