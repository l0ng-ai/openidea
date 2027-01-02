import { CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { expect, it } from "vitest";
import { expandAt, loadEmmet, syntaxAt } from "@/features/templates/emmet/model";
import { blade } from "./blade";

async function labels(doc: string) {
  const state = EditorState.create({ doc, extensions: [await blade()] });
  const context = new CompletionContext(state, doc.length, false);
  const sources = state.languageDataAt<CompletionSource>("autocomplete", doc.length);
  const results = await Promise.all(sources.map((source) => source(context)));
  return results.flatMap((result) => result?.options.map((option) => option.label) ?? []);
}

it("offers tags, attributes and matching end tags around Blade expressions", async () => {
  expect(await labels("@if ($ok)\n<di")).toContain("div");
  expect(await labels(`<div id="{{ $id }}" cl`)).toContain("class");
  expect(await labels("<section>{{ $value }}</")).toContain("section");
  await loadEmmet();
  const syntax = syntaxAt("blade", "@if ($ok)\nul>li");
  expect(syntax?.syntax).toBe("html");
  expect(expandAt("ul>li", 5, syntax!)?.snippet).toContain("<li>");
});

it("offers them far into a long file", async () => {
  const before = "<section>{{ $value }}\n" + "<p>@lang('text')</p>\n".repeat(2000);
  expect(await labels(before + "<di")).toContain("div");
  expect(await labels(before + "</")).toContain("section");
});

it.each(["{{ ", "{!! ", "{{-- ", "@if (foo(", "@php\n", "<?php ", "<script>", `<div onclick="`])(
  "keeps markup suggestions out of %s",
  async (prefix) => {
    expect(await labels(prefix + "<di")).toEqual([]);
    expect(syntaxAt("blade", prefix + "ul>li")).toBeNull();
  },
);
