import { afterEach, describe, expect, it } from "vitest";
import { history, insertNewlineAndIndent, undo } from "@codemirror/commands";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { closeBrackets } from "@codemirror/autocomplete";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { validateEditorExtras } from "@/platform/editorSettings";
import { findLanguageDescription, loadSupport } from "./languages";
import { prefsExtension } from "./prefs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const MODES: Record<string, [mode: string, language: string]> = {
  html: ["HTML", "html"],
  xml: ["XML", "xml"],
  vue: ["Vue", "vue"],
  svelte: ["Svelte", "svelte"],
  astro: ["Astro", "astro"],
  php: ["PHP", "php"],
  twig: ["Twig", "twig"],
  tsx: ["TSX", "typescriptreact"],
  jsx: ["JSX", "javascriptreact"],
};

/** An editor for `text` with the caret at `|`, with the language support and settings of a file `a.<ext>`. */
async function editor(ext: string, text: string, extra: Extension = []) {
  const [mode, language] = MODES[ext]!,
    path = `/p/a.${ext}`,
    at = text.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: EditorSelection.cursor(at),
      extensions: [
        extra,
        (await loadSupport(findLanguageDescription(mode, path)!))!,
        history(),
        closeBrackets(),
        prefsExtension({
          prefs: validateEditorExtras({}),
          path,
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly: false,
          language,
        }),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function shown(v: EditorView): string {
  const doc = v.state.doc.toString(),
    { head } = v.state.selection.main;
  return `${doc.slice(0, head)}|${doc.slice(head)}`;
}

/** Types `text` key by key through the input handlers; a line break is Enter. */
function type(v: EditorView, text: string): string {
  for (const ch of text) {
    if (ch === "\n") {
      insertNewlineAndIndent(v);
      continue;
    }
    const { from, to } = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, from, to, ch, insert))) v.dispatch(insert());
  }
  return shown(v);
}

const typed = async (ext: string, text: string, keys: string) => type(await editor(ext, text), keys);

describe("a closing tag typed in full", () => {
  it.each([
    ["html", "|"],
    ["html", "<p>|</p>"],
    ["xml", "<p>|</p>"],
    ["vue", "<template>|</template>"],
    ["svelte", "<p>|</p>"],
    ["astro", "<p>|</p>"],
    ["php", "<p>|</p>"],
    ["tsx", "const a = |;"],
    ["tsx", "const a = <p>|</p>;"],
    ["jsx", "const a = |;"],
  ])("isn't doubled in %s: %s", async (ext, text) => {
    const tags = ["<div></div>", "<div>a</div>", "<div><b>a</b> c</div>", '<div id="x">a</div>'];
    const results = await Promise.all(tags.map((keys) => typed(ext, text, keys)));
    expect(results).toEqual(tags.map((keys) => text.replace("|", `${keys}|`)));
  });

  it("isn't doubled for an element that had no closing tag", async () => {
    expect(await typed("html", "<p><div>x|</p>", "</div>")).toBe("<p><div>x</div>|</p>");
    expect(await typed("tsx", "const a = (<p><Foo.Bar>x|</p>);", "</Foo.Bar>")).toBe(
      "const a = (<p><Foo.Bar>x</Foo.Bar>|</p>);",
    );
  });

  it("isn't doubled for a fragment", async () => {
    expect(await typed("tsx", "const a = |;", "<>a</>")).toBe("const a = <>a</>|;");
  });

  it("isn't doubled for a Svelte block", async () => {
    expect(await typed("svelte", "{#if a}x|", "{/if}")).toBe("{#if a}x{/if}|");
    expect(await typed("svelte", "{#if a}{#each b as c}x|{/if}", "{/each}")).toBe(
      "{#if a}{#each b as c}x{/each}|{/if}",
    );
  });

  it("is the added one after Enter", async () => {
    expect(await typed("html", "  |", "<div>\na\n</")).toBe("  <div>\n    a\n  </div>|");
    expect(await typed("html", "  |", "<div>\na\n</div>")).toBe("  <div>\n    a\n  </div>|");
    expect(await typed("html", "|", "<div>\na</div>b")).toBe("<div>\n  a</div>b|");
  });

  it("follows the opening tag's new name", async () => {
    const v = await editor("html", "|");
    type(v, "<div>a");
    v.dispatch({ changes: { from: 1, to: 4, insert: "span" }, userEvent: "input.type" });
    expect(shown(v)).toBe("<span>a|</span>");
    expect(type(v, "</span>")).toBe("<span>a</span>|");
  });

  it("keeps the text typed after a completed tag", async () => {
    expect(await typed("html", "|", "<b>a</b>bold")).toBe("<b>a</b>bold|");
    expect(await typed("html", "<b>a|", "</bold")).toBe("<b>a</b>bold|");
    expect(await typed("html", "<b>a|", "</ b>")).toBe("<b>a</b> b>|");
    expect(await typed("html", "<b>a|", "</div>")).toBe("<b>a</b>div>|");
  });

  it("stays where the added tag closes another element", async () => {
    const v = await editor("html", "|");
    type(v, "<div>");
    v.dispatch({
      changes: { from: 5, insert: "<div>x" },
      selection: EditorSelection.cursor(11),
      userEvent: "input.paste",
    });
    expect(shown(v)).toBe("<div><div>x|</div>");
    expect(type(v, "</div>")).toBe("<div><div>x</div>|</div>");
  });

  it.each(["html", "xml", "vue"])("closes the unclosed element inside the added tag's one in %s", async (ext) => {
    const [before, after] = ext === "vue" ? ["<template>", "</template>"] : ["", ""];
    const v = await editor(ext, `${before}|${after}`);
    type(v, "<div>");
    const { head } = v.state.selection.main;
    v.dispatch({
      changes: { from: head, insert: "<b>x" },
      selection: EditorSelection.cursor(head + 4),
      userEvent: "input.paste",
    });
    expect(type(v, "</b>")).toBe(`${before}<div><b>x</b>|</div>${after}`);
    expect(type(v, "</div>")).toBe(`${before}<div><b>x</b></div>|${after}`);
  });

  it("leaves a closing tag that wasn't added", async () => {
    expect(await typed("html", "<div>|</div>", "</div>")).toBe("<div></div>|</div>");
  });

  it("comes back in parts with undo", async () => {
    const v = await editor("html", "<div>a|");
    type(v, "</div>");
    expect(shown(v)).toBe("<div>a</div>|");
    undo(v);
    expect(v.state.doc.toString()).not.toContain("</div>div>");
  });

  it("is left to Vim, whose `.` repeats the keys", async () => {
    const v = await editor("html", "<b>x|\n<b>y", [
        vim(),
        EditorView.editorAttributes.of({ "data-openidea-vim": "true" }),
      ]),
      cm = getCM(v)!;
    Vim.handleKey(cm, "A", "user");
    type(v, "</");
    for (const key of ["<Esc>", "j", "."]) Vim.handleKey(cm, key, "user");
    expect(v.state.doc.toString()).toBe("<b>x</b>\n<b>y</b>");
    Vim.handleKey(cm, "A", "user");
    expect(type(v, "b>")).toBe("<b>x</b>\n<b>y</b>b>|");
  });

  it("isn't doubled after a Twig block", async () => {
    expect(await typed("twig", "|", "<b>{% if a %}{% endif %}</b>")).toBe("<b>{% if a %}{% endif %}</b>|");
  });

  it("keeps a non-breaking space before the added tag", async () => {
    const v = await editor("html", "|");
    type(v, "<td>");
    v.dispatch({ changes: { from: 4, insert: "\u00a0" }, selection: EditorSelection.cursor(4) });
    expect(type(v, "</")).toContain("\u00a0</td>");
  });
});
