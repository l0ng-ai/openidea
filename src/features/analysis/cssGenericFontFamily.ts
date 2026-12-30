/**
 * JetBrains' "Missing generic font family name" inspection (`CssNoGenericFontName`): a list of fonts without one that
 * every system has, such as `sans-serif`, so the browser's default font shows where none of them is installed. There
 * is no quick fix: which generic family suits a font isn't known.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { tx } from "@/platform/i18n";
import { CSS_GENERIC_FONT_FAMILY_INSPECTION, CSS_GENERIC_FONT_FAMILY_PRODUCER } from "@/platform/inspections";
import { hasProperties, readDeclaration } from "./cssOverwrittenProperty";
import { iterateStyles, MAX_LENGTH, styleInspection } from "./styleInspection";

/** Generic families, and the keywords that take the font from elsewhere. */
const GENERIC =
  /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-(?:serif|sans-serif|monospace|rounded)|math|emoji|fangsong|inherit|initial|unset|revert|revert-layer)$/;

/** Fonts of symbols: no generic family has their characters. */
const SYMBOLS = /ico(?:n|moon)|awesome|glyph|symbol|emoji/i;

/** The families in `font` follow the size. A size of `0` hides the text, so its font doesn't matter. */
const BEFORE_FAMILIES =
  /^(?:.*? )??(?:(?:\d*\.)?\d+(?:%|[a-z]+)|(?:xx?-)?(?:small|large)|xxx-large|medium|smaller|larger)(?: ?\/ ?[\w.%]+)? (?=\S)/;

export interface GenericFontFamilyFinding {
  from: number;
  to: number;
}

/** Whether the lower-case `value` of `property` lists fonts, none of them generic. */
function lacksGeneric(property: string, value: string): boolean {
  // Variables and functions may stand for a generic family.
  if (/[$@(]/.test(value.replace(/"[^"]*"|'[^']*'/g, ""))) return false;
  const start = property === "font" ? BEFORE_FAMILIES.exec(value)?.[0].length : 0;
  if (start === undefined) return false;
  const families = value.slice(start).match(/(?:"[^"]*"|'[^']*'|[^,])+/g) ?? [];
  return !families.some((family) => GENERIC.test(family.trim()) || SYMBOLS.test(family));
}

/** The values of `font-family` and `font` without a generic family in the style sheet code of `state`. */
export function genericFontFamilyFindings(state: EditorState): GenericFontFamilyFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const findings: GenericFontFamilyFinding[] = [];
  iterateStyles(tree, ({ node }) => {
    if (!hasProperties(state, node)) return;
    const indented = node.name === "Block" && node.firstChild?.name !== "{";
    for (const child of node.getChildren("Declaration")) {
      const declaration = readDeclaration(state, child, indented);
      if (!declaration || !/^font(?:-family)?$/.test(declaration.name)) continue;
      if (!lacksGeneric(declaration.name, declaration.value)) continue;
      const text = state.sliceDoc(declaration.from, declaration.to);
      findings.push({
        from: declaration.from + /^[^:]*:\s*/.exec(text)![0].length,
        to: declaration.from + text.replace(/\s*!\s*important$/i, "").length,
      });
    }
  });
  return findings.sort((a, b) => a.from - b.from);
}

/** Reports fonts without a generic family as local diagnostics. */
export const cssGenericFontFamilyExtension = styleInspection<GenericFontFamilyFinding>({
  id: CSS_GENERIC_FONT_FAMILY_INSPECTION,
  producer: CSS_GENERIC_FONT_FAMILY_PRODUCER,
  find: genericFontFamilyFindings,
  message: () => tx`Missing generic font family name`,
});
