/**
 * JetBrains' "Redundant measure unit" inspection (`CssRedundantUnit`): a zero length written with
 * its unit, such as `margin: 0px`. Alt+Enter's "Remove unit" writes `0`. Only values that mean the
 * same without the unit are reported: not custom properties, `calc()`, Sass and Less arithmetic
 * and variables, or properties such as `flex`, where a plain `0` is a number.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { tx } from "@/platform/i18n";
import { CSS_REDUNDANT_UNIT_INSPECTION, CSS_REDUNDANT_UNIT_PRODUCER } from "@/platform/inspections";
import { iterateStyles, MAX_LENGTH, styleInspection } from "./styleInspection";

const ZERO_LENGTH =
  /^((?:0+(?:\.0+)?|\.0+))(?:r?(?:em|ex|ch|cap|ic|lh)|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|px|cm|mm|q|in|pc|pt)$/i;

/**
 * Properties where `0` isn't the length `0px`: a flex factor in `flex`, a number in `line-height`, `tab-size` and
 * the border images (it doesn't animate to a length), nothing valid in `overflow-clip-margin`. The descriptors
 * `initial-value` and `result` (of `@function`) give their value to other declarations. The Less grammar leaves
 * the `-` of `-webkit-flex` out of the name.
 */
const NEEDS_UNIT =
  /^-?(?:(?:webkit|moz|ms|o)-)?(?:flex|line-height|tab-size|(?:border-image|mask-border|mask-box-image)(?:-.+)?|overflow-clip-margin|initial-value|result)$/i;

/** Functions that read `0` as a length. In math functions it is a number; others may be Sass or Less ones. */
const LENGTH_FUNCTIONS = new Set([
  "translate",
  "translatex",
  "translatey",
  "translatez",
  "translate3d",
  "perspective",
  "minmax",
  "fit-content",
  "repeat",
  "blur",
  "drop-shadow",
  "inset",
  "circle",
  "ellipse",
  "polygon",
  "rect",
  "xywh",
  "linear-gradient",
  "radial-gradient",
  "repeating-linear-gradient",
  "repeating-radial-gradient",
]);

export interface RedundantUnitFinding {
  /** The whole number: `0px`. */
  from: number;
  to: number;
  /** Where its unit starts. */
  unit: number;
}

/** The declaration whose value has `number` as an item, directly or in functions that take lengths. */
function declarationOf(state: EditorState, number: SyntaxNode, own: ReadonlySet<string>): SyntaxNode | null {
  let node = number.parent;
  while (node?.name === "ArgList" && node.parent?.name === "CallExpression") {
    const callee = node.parent.firstChild!;
    const name = state.sliceDoc(callee.from, callee.to).toLowerCase();
    if (!LENGTH_FUNCTIONS.has(name) || own.has(name)) return null;
    node = node.parent.parent;
  }
  return node?.name === "Declaration" ? node : null;
}

/** Whether `declaration` sets a CSS property, not a variable, a Less map's key or a CSS Modules export. */
function setsProperty(state: EditorState, declaration: SyntaxNode, read: ReadonlySet<string>): boolean {
  const node = declaration.firstChild;
  if (node?.name !== "PropertyName") return false;
  const name = state.sliceDoc(node.from, node.to);
  if (NEEDS_UNIT.test(name) || read.has(name)) return false;
  // PostCSS variables: the CSS grammar leaves the `$` out of the name.
  if (/[$@]/.test(state.sliceDoc(Math.max(0, node.from - 1), node.from))) return false;
  const block = declaration.parent;
  if (block?.name === "Styles") return true;
  const owner = block?.name === "Block" ? block.parent : null;
  if (!block || !owner || owner.name === "DetachedRuleSet" || owner.name === "Declaration") return false;
  const header = state.sliceDoc(owner.from, block.from);
  // A block after `(` or `,` is an argument in Less: `each({ a: 0px }, …)`.
  return !/^:(?:export|import)\b|[(,]\s*$/.test(header);
}

const namesIn = (text: string, pattern: RegExp) => new Set(Array.from(text.matchAll(pattern), (m) => m[1]!));

/** Zero lengths with a unit in the style sheet code of `state`, in source order. */
export function redundantUnitFindings(state: EditorState, language: string): RedundantUnitFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const text = state.doc.toString();
  /** Functions of the file itself, which may have the name of a CSS one. */
  const own = namesIn(text.toLowerCase(), /@function\s+([\w-]+)/g);
  /** Properties whose value Less code reads: `$width`, `.mixin[width]`. */
  const read = namesIn(language === "less" ? text : "", /[$[]\$?([\w-]+)/g);
  const findings: RedundantUnitFinding[] = [];
  iterateStyles(tree, ({ name, from, to, node }) => {
    if (name !== "NumberLiteral") return;
    const number = ZERO_LENGTH.exec(state.sliceDoc(from, to))?.[1];
    // Glued to something else, such as `#{$x}` or the `\9` of old browser hacks, it's not a number of its own.
    if (!number || !/[\s:(,]/.test(state.sliceDoc(from - 1, from))) return;
    if (!/^(?:[\s;,)}!"']|$)/.test(state.sliceDoc(to, to + 1))) return;
    const declaration = declarationOf(state, node, own);
    if (declaration && setsProperty(state, declaration, read)) findings.push({ from, to, unit: from + number.length });
  });
  return findings;
}

/** Reports zero lengths with a unit as local diagnostics, with Remove unit as quick fix. */
export const cssRedundantUnitExtension = styleInspection<RedundantUnitFinding>({
  id: CSS_REDUNDANT_UNIT_INSPECTION,
  producer: CSS_REDUNDANT_UNIT_PRODUCER,
  find: redundantUnitFindings,
  message: () => tx`Redundant measure unit`,
  quickFix: {
    id: "css.redundantUnit",
    label: () => tx`Remove unit`,
    changes: (_state, { unit, to }) => ({ from: unit, to }),
  },
});
