import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import type { Extension } from "@codemirror/state";
import { astro } from "@/editor/core/cm/astro";
import { vueLanguage } from "@/editor/core/cm/vue";
import { requestHoverWithCommentDocs } from "./hover";
import * as lsp from "./lsp";
import * as files from "./files";

const property = "// local comment\nfield: 1,";
const object = `const example = {\n${property}\n};`;
const signature = "```typescript\n(property) field: number\n```";
const typescript = javascript({ typescript: true });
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

async function hoverValue(text: string, language: string, path: string, support: Extension, value = signature) {
  const server = vi.spyOn(lsp, "lspRequest").mockResolvedValue({ contents: { kind: "markdown", value } });
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [support, lsp.lspDoc.of({ doc: 1, path, language, uiMode: null, readOnly: false })],
    }),
  });
  try {
    const hover = await requestHoverWithCommentDocs(view, text.lastIndexOf("field") + 1);
    return hover?.contents.value;
  } finally {
    view.destroy();
    server.mockRestore();
  }
}

it.each(cases)("scopes the LSP hover fallback in %s", async (suffix, language, text, support, expected) => {
  expect(await hoverValue(text, language, `/p/example${suffix.split(" ")[0]}`, support)).toBe(
    expected ? `${signature}\n\n---\n\nlocal comment` : signature,
  );
});

describe("leading comment documentation", () => {
  it.each([
    ["collects consecutive line comments", "// one\n// two\nconst field = 1;", "one\ntwo"],
    ["strips block markers", "/* 2023-9-11 note */\nexport const field = 1;", "2023-9-11 note"],
    [
      "reads plain block interiors on indented members",
      "class A {\n  /* first\n     second\n   * third */\n  field = 1;\n}",
      "first\nsecond\nthird",
    ],
    ["skips JSDoc", "/** jsdoc */\nconst field = 1;", null],
    ["stops at code", "// far above\nconst a = 1;\nconst field = 1;", null],
    ["stops at a blank line", "// far above\n\n// near\nconst field = 1;", "near"],
    ["skips trailing block comments", "const a = 1; /* belongs above */\nconst field = 1;", null],
    ["skips calls", "// a call\nfield();", null],
    ["skips assignments", "// an assignment\nfield = 1;", null],
    ["skips comments in template literals", "const sample = `\n// not a comment\nfield: 1\n`;", null],
    [
      "caps line-comment runs",
      "// too far\n" + "// near\n".repeat(20) + "const field = 1;",
      Array(20).fill("near").join("\n"),
    ],
    [
      "skips a block that would exceed the line cap",
      "/* start\n" + " * interior\n".repeat(19) + " */\n// near\nconst field = 1;",
      "near",
    ],
  ])("%s", async (_, text, docs) => {
    expect(await hoverValue(text, "typescript", "/p/example.ts", typescript)).toBe(
      docs ? `${signature}\n\n---\n\n${docs}` : signature,
    );
  });

  it.each([
    `${signature}\n\nExisting server documentation.`,
    `${signature}\n\nServer docs\n\n\`\`\`ts\nexample()\n\`\`\``,
  ])("preserves server-provided documentation", async (value) => {
    expect(await hoverValue(object, "typescript", "/p/example.ts", typescript, value)).toBe(value);
  });
});

// #9066: at a use (another file, or further down the same one) the comment comes from the
// declaration the server's definition names.
describe("leading comment documentation at a use", () => {
  const keys = [
    "export default {",
    "  /** jsdoc */",
    "  sampleFlagA: 'sampleFlagA',",
    "",
    "  // 是否启用功能 B",
    "  sampleFlagB: 'sampleFlagB',",
    "}",
  ];
  const flagB = { start: { line: 5, col: 2 }, end: { line: 5, col: 13 } };

  async function useHover(text: string, path: string, target: { path: string; range: typeof flagB } | null) {
    const server = vi
      .spyOn(lsp, "lspRequest")
      .mockResolvedValueOnce({ contents: { kind: "markdown", value: signature } })
      .mockResolvedValueOnce(target ? { targets: [target], origin: null } : { targets: [], origin: null });
    const read = vi.spyOn(files, "readFileLines").mockResolvedValue(keys);
    const view = new EditorView({
      state: EditorState.create({
        doc: text,
        extensions: [
          typescript,
          lsp.lspDoc.of({ doc: 1, path, language: "typescript", uiMode: null, readOnly: false }),
        ],
      }),
      // Navigation answers only a view that is still on the page.
      parent: document.body,
    });
    try {
      return (await requestHoverWithCommentDocs(view, text.lastIndexOf("sampleFlagB") + 1))?.contents.value;
    } finally {
      view.destroy();
      server.mockRestore();
      read.mockRestore();
    }
  }

  it("reads the comment above the declaration in another file", async () => {
    const use = "import K from './keys'\nK.sampleFlagB\n";
    expect(await useHover(use, "/p/use.ts", { path: "/p/keys.ts", range: flagB })).toBe(
      `${signature}\n\n---\n\n是否启用功能 B`,
    );
  });

  it("reads it from this file's own declaration", async () => {
    const text = `${keys.join("\n")}\nconst k = {} as any;\nk.sampleFlagB;\n`;
    expect(await useHover(text, "/p/keys.ts", { path: "/p/keys.ts", range: flagB })).toBe(
      `${signature}\n\n---\n\n是否启用功能 B`,
    );
  });

  it("keeps the server's answer without a definition or for other file types", async () => {
    const use = "K.sampleFlagB\n";
    expect(await useHover(use, "/p/use.ts", null)).toBe(signature);
    expect(await useHover(use, "/p/use.ts", { path: "/p/keys.py", range: flagB })).toBe(signature);
  });
});
