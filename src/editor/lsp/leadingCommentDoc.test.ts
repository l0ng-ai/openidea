import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import type { Extension } from "@codemirror/state";
import { astro } from "@/editor/core/cm/astro";
import { vueLanguage } from "@/editor/core/cm/vue";
import { leadingCommentDoc, requestHoverWithCommentDocs } from "./hover";
import * as lsp from "./lsp";

function doc(text: string) {
  return EditorState.create({ doc: text }).doc;
}

describe("leadingCommentDoc", () => {
  it("collects consecutive `//` lines above the declaration", () => {
    const d = doc("const a = 1;\n\n// one\n// two\nfykUsage: 'x',");
    expect(leadingCommentDoc(d, 4)).toBe("one\ntwo");
  });

  it("strips markers from a plain block comment", () => {
    const d = doc("/* 2023-9-11 note */\nssoKey: 'x',");
    expect(leadingCommentDoc(d, 1)).toBe("2023-9-11 note");
  });

  it("reads a multi-line plain block comment in order", () => {
    const d = doc("/* first\n* second\n*/\nfoo: 1,");
    expect(leadingCommentDoc(d, 3)).toBe("first\nsecond");
  });

  it("yields nothing for a JSDoc block (the server already documents it)", () => {
    const d = doc("/** jsdoc */\nssoKey: 'x',");
    expect(leadingCommentDoc(d, 1)).toBeNull();
  });

  it("yields nothing when the line above is code", () => {
    const d = doc("const a = 1;\nfykUsage: 'x',");
    expect(leadingCommentDoc(d, 1)).toBeNull();
  });

  it("stops at a blank line", () => {
    const d = doc("// far above\n\n// near\nfykUsage: 'x',");
    expect(leadingCommentDoc(d, 3)).toBe("near");
  });
});

const property = "// local comment\nfield: 1,";
const object = `const example = {\n${property}\n};`;
const cases: [string, string, string, Extension, boolean][] = [
  [".ts", "typescript", object, javascript({ typescript: true }), true],
  [".js", "javascript", object, javascript(), true],
  [".tsx", "typescriptreact", object, javascript({ typescript: true, jsx: true }), true],
  [".jsx", "javascriptreact", object, javascript({ jsx: true }), true],
  [".java", "java", "class Example {\n// local comment\nfield() {}\n}", [], false],
  [".rs", "rust", "struct Example {\n// local comment\nfield: i32,\n}", [], false],
  [".vue", "vue", `<script lang="ts">\n${object}\n</script>`, vueLanguage(), true],
  [".svelte", "svelte", `<script>\n${object}\n</script>`, html(), true],
  [".astro", "astro", `---\n${object}\n---`, astro(), true],
  [".vue template", "vue", `<template>\n${property}\n</template>`, vueLanguage(), false],
  [".svelte markup", "svelte", `<div>\n${property}\n</div>`, html(), false],
  [".astro style", "astro", `<style>\n${property}\n</style>`, astro(), false],
];

it.each(cases)("scopes the LSP hover fallback in %s", async (suffix, language, text, support, expected) => {
  const server = vi.spyOn(lsp, "lspRequest").mockResolvedValue({ contents: { kind: "markdown", value: "signature" } });
  const view = new EditorView({
    doc: text,
    extensions: [
      support,
      lsp.lspDoc.of({ doc: 1, path: `/p/example${suffix.split(" ")[0]}`, language, uiMode: null, readOnly: false }),
    ],
  });
  try {
    const hover = await requestHoverWithCommentDocs(view, text.indexOf("field") + 1);
    expect(hover?.contents.value).toBe(expected ? "signature\n\n---\n\nlocal comment" : "signature");
  } finally {
    view.destroy();
    server.mockRestore();
  }
});
