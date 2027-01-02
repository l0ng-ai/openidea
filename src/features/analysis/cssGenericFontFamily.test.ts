import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { less } from "@codemirror/lang-less";
import { sass } from "@codemirror/lang-sass";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { svelte } from "@/editor/core/cm/svelte";
import { vueLanguage } from "@/editor/core/cm/vue";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { CSS_GENERIC_FONT_FAMILY_INSPECTION as ID, CSS_GENERIC_FONT_FAMILY_PRODUCER } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { cssGenericFontFamilyExtension, genericFontFamilyFindings } from "./cssGenericFontFamily";

const SYNTAX: Record<string, () => Extension> = {
  css,
  less,
  scss: () => sass(),
  sass: () => sass({ indented: true }),
  html: () => html(),
  vue: vueLanguage,
  svelte,
};

/** The reported values of `source`. */
function reported(source: string, language = "css"): string[] {
  const state = completedSyntaxState(EditorState.create({ doc: source, extensions: SYNTAX[language]!() }));
  return genericFontFamilyFindings(state).map(({ from, to }) => state.sliceDoc(from, to));
}

describe("fonts without a generic family", () => {
  it.each([
    ["one font", "font-family: Arial", "Arial"],
    ["several fonts", 'font-family: "Segoe UI", Arial;', '"Segoe UI", Arial'],
    ["a generic name in quotes", 'font-family: Arial, "sans-serif"', 'Arial, "sans-serif"'],
    ["a font named after a generic one", "font-family: MS Sans-Serif", "MS Sans-Serif"],
    ["a comma in a name", 'font-family: "a, serif"', '"a, serif"'],
    ["upper case", "FONT-FAMILY: ARIAL", "ARIAL"],
    ["an important one", "font-family: Arial ! important", "Arial"],
    ["a comment", "font-family: Arial, /* serif */ Verdana", "Arial, /* serif */ Verdana"],
    ["a font of emoji after others", 'font-family: Arial, "Apple Color Emoji"', 'Arial, "Apple Color Emoji"'],
    ["the shorthand", "font: 12px Arial", "12px Arial"],
    ["the shorthand with all parts", 'font: italic 700 1.2em/1.5 "A", B', 'italic 700 1.2em/1.5 "A", B'],
    ["the shorthand with spaces around the slash", "font: 12px / 1.5 Arial", "12px / 1.5 Arial"],
    ["the shorthand with an angle", "font: oblique 10deg 12px Arial", "oblique 10deg 12px Arial"],
    ["the shorthand with a size keyword", "font: bold x-large Arial", "bold x-large Arial"],
  ])("reports %s", (_name, declaration, value) => {
    expect(reported(`a { ${declaration} }`)).toEqual([value]);
  });

  it.each([
    ["a generic family", "font-family: Arial, sans-serif"],
    ["a generic family alone", "font-family: monospace"],
    ["a generic family before others", 'font-family: system-ui, "Noto Sans"'],
    ["a generic family in upper case", "font-family: Arial, SANS-SERIF"],
    ["a list on several lines", "font-family:\n    Arial,\n    serif"],
    ["a comment after the generic family", "font-family: Arial, serif /* x */"],
    ["the generic family of a user interface", "font-family: Menlo, ui-monospace"],
    ["the generic family of emoji", "font-family: OpenMoji, emoji"],
    ["an inherited font", "font-family: inherit"],
    ["a variable", "font-family: var(--font)"],
    ["a variable after a font", "font-family: Arial, var(--fallback)"],
    ["a font of icons", 'font-family: "Font Awesome 5 Free"'],
    ["an IcoMoon font", "font-family: icomoon"],
    ["other fonts of symbols", "font-family: fontello, Wingdings, 'Zapf Dingbats'"],
    ["a font of emoji", 'font-family: "Apple Color Emoji"'],
    ["the shorthand with a generic family", "font: 12px/1.5 Arial, sans-serif"],
    ["the shorthand with an angle", "font: oblique 10deg 12px sans-serif"],
    ["a system font", "font: caption"],
    ["an inherited shorthand", "font: inherit"],
    ["the shorthand that hides text", "font: 0/0 a"],
    ["a shorthand without a font", "font: bold 12px"],
    ["other properties", "font-weight: bold; --font-family: Arial; transition: font 1s ease"],
    ["no value", "font-family:"],
  ])("leaves %s alone", (_name, declaration) => {
    expect(reported(`a { ${declaration} }`)).toEqual([]);
  });

  it("leaves @font-face alone", () => {
    expect(reported('@font-face { font-family: Acme; src: url("a.woff2") }')).toEqual([]);
  });

  it.each([
    ["a { font-family: A; @font-face { font-family: 'Acme'; src: url('a.woff'); } }", ["A"]],
    ["@media screen { @font-face { font-family: 'Acme'; src: url('a.woff'); } } a { font-family: B }", ["B"]],
  ])("leaves a nested @font-face in Less alone: %s", (source, expected) => {
    expect(reported(source, "less")).toEqual(expected);
  });

  it("checks nested rules and rules in at-rules once", () => {
    expect(reported("@media print { a { font-family: A; b { font-family: B } } }")).toEqual(["A", "B"]);
  });

  it.each([
    ["scss", "a { font-family: $font; b { font-family: Arial, $rest } }"],
    ["scss", "a { font-family: #{$font}, Arial }"],
    ["scss", "a { font-family: vars.$font }"],
    ["scss", "a { font: { family: Arial; size: 1px } }"],
    ["scss", "$fonts: (font-family: Arial);"],
    ["less", "a { font-family: @font; b { font-family: ~'Arial' } }"],
    ["less", "a { font-family: @{font}, Arial }"],
    ["html", "<p style='font-family: {{ font }}'>"],
    ["html", '<p style="font-family: &quot;Segoe UI&quot;, sans-serif">'],
    ["html", '<p style="font: 12px Arial, &#39;Segoe UI&#39;, sans-serif">'],
    ["css", '@value primary: "Arial", sans-serif; a { font-family: primary }'],
    [
      "css",
      '@value (Main as body, other) from "./fonts.css"; a { font-family: body; b { font-family: Arial, other } }',
    ],
  ])("leaves what may stand for a generic family alone in %s: %s", (language, source) => {
    expect(reported(source, language)).toEqual([]);
  });

  it.each([
    ["scss", "@mixin m { font-family: Arial }"],
    ["sass", "a\n  font-family: Arial\n  color: red"],
    ["less", ".m() { font-family: Arial; }"],
    ["html", "<style>a { font-family: Arial }</style>"],
    ["html", '<p style="font-family: Arial">'],
    ["vue", "<template><p /></template>\n<style>a { font-family: Arial }</style>"],
    ["svelte", "<p />\n<style>a { font-family: Arial }</style>"],
  ])("reports fonts in %s: %s", (language, source) => {
    expect(reported(source, language)).toEqual(["Arial"]);
  });
});

const PATH = "/p/a.css";
const ctx: EditorDocContext = { doc: 7, path: PATH, language: "css", uiMode: "CSS", readOnly: false, virtual: false };
let view: EditorView;

describe("the missing generic font family inspection in the editor", () => {
  beforeEach(() => {
    useProject.setState({ project: null, settings: null });
    view = new EditorView({
      state: completedSyntaxState(
        EditorState.create({
          doc: "a {\n  font-family: Arial;\n}\n",
          extensions: [css(), cssGenericFontFamilyExtension(ctx)],
        }),
      ),
    });
  });

  afterEach(() => {
    view.destroy();
    setFileDiagnostics(PATH, CSS_GENERIC_FONT_FAMILY_PRODUCER, []);
  });

  it("publishes a warning on the value, without a quick fix, until a generic family is added", async () => {
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 2000 });
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 1, col: 15 }, end: { line: 1, col: 20 } },
        severity: "warning",
        message: "Missing generic font family name",
        source: "CSS",
        code: ID,
      },
    ]);
    expect(contributedQuickFixes(view, 20, 20)).toEqual([]);
    view.dispatch({ changes: { from: 24, insert: ", sans-serif" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });
});
