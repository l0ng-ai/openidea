/**
 * Settings › Editor › General › Appearance › Show CSS color preview as background (IDEA's option):
 * in style sheets and the style blocks of markup files, every color the gutter shows a swatch for
 * (literals and resolved `var()` usages) is also painted behind its own text, which turns black or
 * white, whichever reads on it.
 */
import { Prec, RangeSetBuilder, type EditorState, type Extension } from "@codemirror/state";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { colorPreviewBackground } from "@/editor/core/cm/localAppearance";
import { inlineBackground } from "@/editor/core/cm/inlineBg";
import type { EditorDocContext } from "@/editor/api";
import { isMarkupLanguage, STYLE_SHEETS, type Rgba } from "./colors";
import { lineSwatches, parsedFurther, rgbaOf } from "./gutter";
import { setVars } from "./varColors";

/** `fill` as sRGB: the computed style keeps modern spaces (`oklch()`, `color-mix()`) as written, a canvas pixel doesn't. */
function srgbOf(fill: string): Rgba | null {
  const rgba = rgbaOf(fill);
  if (rgba) return rgba;
  // Only for fills the computed style doesn't give as rgb, once each (`textOn` caches the result).
  const el = document.createElement("canvas");
  el.width = el.height = 1;
  const canvas = el.getContext("2d", { willReadFrequently: true });
  if (!canvas) return null;
  // An invalid color leaves the transparent fill in place.
  canvas.fillStyle = "#0000";
  canvas.fillStyle = fill;
  canvas.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!, a! / 255];
}

const texts = new Map<string, string | null>();
/** The text color on `fill`: IDEA's `ColorUtil.isDark` brightness; none when the fill is mostly see-through. */
export function textOn(fill: string): string | null {
  let text = texts.get(fill);
  if (text === undefined) {
    const rgba = srgbOf(fill);
    text =
      !rgba || rgba[3] < 0.5
        ? null
        : (rgba[0] * 299 + rgba[1] * 587 + rgba[2] * 114) / 1000 < 128
          ? "#ffffff"
          : "#000000";
    // Every value typed on the way to a color is a new key.
    if (texts.size >= 1000) texts.clear();
    texts.set(fill, text);
  }
  return text;
}

/** Whether `pos` is in style sheet code: the file is one, or the markup's syntax puts it in a style. */
function inStyle(state: EditorState, language: string, pos: number): boolean {
  if (STYLE_SHEETS.has(language)) return true;
  // The furthest tree parsed so far, as `lineSwatches` reads it.
  const tree = ensureSyntaxTree(state, pos, 0) ?? syntaxTree(state);
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node; node = node.parent)
    if (node.name === "StyleSheet" || node.name === "Styles") return true;
  return false;
}

/** The end of the call whose arguments start at `from` (after its closing parenthesis), null when the line has none. */
function closingParen(text: string, from: number): number | null {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i + 1;
  }
  return null;
}

const theme = EditorView.baseTheme({
  ".cm-openidea-colorBackground": inlineBackground("var(--openidea-color-preview-bg)"),
  ".cm-openidea-colorBackground-text": {
    color: "var(--openidea-color-preview-fg)",
    WebkitTextFillColor: "var(--openidea-color-preview-fg)",
  },
  // Selected text inside is painted on the selection's fill: it takes the selection foreground,
  // or the editor's when the scheme sets none, as in a find match.
  ".cm-openidea-colorBackground .cm-openidea-selected": {
    color: "var(--fg-editor-selection, var(--fg-editor))",
    WebkitTextFillColor: "var(--fg-editor-selection, var(--fg-editor))",
  },
});

function backgrounds(view: EditorView, language: string): DecorationSet {
  const state = view.state;
  if (!state.facet(colorPreviewBackground)) return Decoration.none;
  const out = new RangeSetBuilder<Decoration>();
  let last = 0;
  for (const { from, to } of view.visibleRanges) {
    for (let line = state.doc.lineAt(from); ; line = state.doc.line(line.number + 1)) {
      // Visible ranges split by a fold can share a line.
      if (line.number > last) {
        last = line.number;
        let end = 0;
        for (const s of lineSwatches(state, line.from, language, Infinity)) {
          // A fallback inside a painted `var()` is not the value.
          if (s.from < end || !inStyle(state, language, line.from + s.from)) continue;
          end = s.to;
          if (line.text.startsWith("var(", s.from)) end = closingParen(line.text, s.from + 4) ?? end;
          const text = textOn(s.fill);
          out.add(
            line.from + s.from,
            line.from + end,
            Decoration.mark({
              class: text
                ? "cm-openidea-colorBackground cm-openidea-colorBackground-text"
                : "cm-openidea-colorBackground",
              attributes: {
                style: `--openidea-color-preview-bg: ${s.fill}${text ? `; --openidea-color-preview-fg: ${text}` : ""}`,
              },
            }),
          );
        }
      }
      if (line.to >= to) break;
    }
  }
  return out.finish();
}

export function colorPreviewBackgrounds(ctx: EditorDocContext): Extension {
  // XML's parser has no style sheets.
  if (!STYLE_SHEETS.has(ctx.language) && (!isMarkupLanguage(ctx.language) || ctx.language === "xml")) return [];
  return [
    theme,
    // Inside the syntax token spans, so its text color wins over theirs; the selection mark stays innermost.
    Prec.highest(
      ViewPlugin.define(
        (view) => ({
          decorations: backgrounds(view, ctx.language),
          update(u: ViewUpdate) {
            if (
              u.docChanged ||
              u.viewportChanged ||
              u.startState.facet(colorPreviewBackground) !== u.state.facet(colorPreviewBackground) ||
              u.transactions.some((tr) => tr.effects.some((e) => e.is(setVars))) ||
              parsedFurther(u)
            )
              this.decorations = backgrounds(u.view, ctx.language);
          },
        }),
        { decorations: (v) => v.decorations },
      ),
    ),
  ];
}
