/**
 * JetBrains' "Overwritten property" inspection (`CssOverwrittenProperties`): a declaration without effect, because
 * another one in its rule sets the same property, or a shorthand of it, and wins. Alt+Enter's "Remove overwritten
 * declaration" deletes it. A value may precede a newer one for browsers that don't know the latter (`100vh` before
 * `100dvh`), so the winner has to be one that no browser drops while it takes the other.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { tx } from "@/platform/i18n";
import { CSS_OVERWRITTEN_PROPERTY_INSPECTION, CSS_OVERWRITTEN_PROPERTY_PRODUCER } from "@/platform/inspections";
import { isKnownValue, shorthandsOf } from "./cssPropertyValues";
import { iterateStyles, MAX_LENGTH, styleInspection } from "./styleInspection";

interface Declaration {
  from: number;
  to: number;
  /** Lower-case, except for a custom property. */
  name: string;
  /** Lower-case outside strings and `url()`, with single spaces. */
  value: string;
  important: boolean;
  /** Calls no functions but those of CSS. */
  css: boolean;
}

export interface OverwrittenFinding {
  from: number;
  to: number;
  name: string;
  /** The property of the declaration that wins, and where that is. */
  by: string;
  winner: number;
}

/** Blocks whose declarations all apply together; not those of `@font-face`, which lists its `src` for old browsers. */
const OWNERS = new Set([
  "RuleSet",
  "MixinStatement",
  "IncludeStatement",
  "IfStatement",
  "MediaStatement",
  "SupportsStatement",
]);

export function hasProperties(state: EditorState, block: SyntaxNode): boolean {
  if (block.name === "Styles") return true;
  const owner = block.name === "Block" ? block.parent : null;
  if (!owner || !OWNERS.has(owner.name)) return false;
  // Not CSS Modules' `:export`, nor an argument in Less: `each({ a: 1 }, …)`.
  return !/^:(?:export|import)\b|[(,]\s*$/.test(state.sliceDoc(owner.from, block.from));
}

/** Functions of CSS whose arguments may differ. What others return, such as Sass ones, depends on the arguments. */
const FUNCTIONS =
  /^(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|var|calc|min|max|clamp|(?:repeating-)?(?:linear|radial|conic)-gradient|translate(?:3d|[xyz])?|scale(?:3d|[xyz])?|rotate(?:3d|[xyz])?|skew[xy]?|cubic-bezier|steps|blur|brightness|contrast|drop-shadow|grayscale|saturate|sepia|url)$/;

/** Whether `value` calls only functions of CSS, and none that the file defines with the name of one. */
const callsCss = (value: string, own: ReadonlySet<string>) =>
  Array.from(value.replace(/"[^"]*"|'[^']*'/g, "").matchAll(/([\w.-]*)\(/g)).every(
    ([, name]) => !name || (FUNCTIONS.test(name.toLowerCase()) && !own.has(name)),
  );

/** One spelling for values that mean the same. Arguments of Sass functions and names of variables are case-sensitive. */
const normalized = (value: string, css: boolean) =>
  value
    .replace(/\/\*[^]*?\*\//g, " ")
    .replace(
      /("[^"]*"|'[^']*'|url\([^)]*\)|[$@][\w-]+)|[^"'\s]/gi,
      (text, kept?: string) => kept ?? (css ? text.toLowerCase() : text),
    )
    .replace(
      /("[^"]*"|'[^']*')|\s*(,)\s*|\s+/g,
      (_text, string?: string, comma?: string) => string ?? (comma ? ", " : " "),
    )
    .trim();

/** Null for what isn't a plain declaration of a property. */
export function readDeclaration(
  state: EditorState,
  node: SyntaxNode,
  indented: boolean,
  own: ReadonlySet<string> = new Set(),
): Declaration | null {
  const property = node.firstChild;
  if (property?.name !== "PropertyName" && property?.name !== "VariableName") return null;
  // `*zoom` for old browsers, `$name` of PostCSS, and names that the grammar starts too late.
  if (/[^\s;{}"'/]/.test(state.sliceDoc(Math.max(0, node.from - 1), node.from))) return null;
  let next = node.nextSibling;
  while (next?.name === "Comment" || next?.name === "LineComment") next = next.nextSibling;
  // Something the grammar left out follows, such as the placeholder of a template.
  if (next && next.name !== ";" && next.name !== "}" && !indented) return null;
  const text = state.sliceDoc(node.from, node.to).trimEnd();
  const [, name, value, important] = /^([\w-]+)\s*:\s*([^]*?)\s*(!\s*important)?$/i.exec(text) ?? [];
  // CSS Modules adds up the classes of all of them.
  if (/^(?:composes|compose-with)$/i.test(name ?? "")) return null;
  // Interpolation, old hacks and flags of Sass or Less.
  if (!name || !value || /[{}\\!`~]|\/\//.test(value.replace(/"[^"]*"|'[^']*'|url\([^)]*\)/gi, ""))) return null;
  if (/[#@$]\{/.test(value)) return null;
  const css = callsCss(value, own);
  return {
    from: node.from,
    to: node.from + text.length,
    name: name.startsWith("--") ? name : name.toLowerCase(),
    value: name.startsWith("--") ? value : normalized(value, css),
    important: !!important,
    css,
  };
}

/** `value` without what doesn't matter to whether a browser takes it: digits of colors, variables, amounts of a unit. */
const shape = (value: string): string =>
  value
    .replace(/\brgba?\((?:(?:[\d.]+, ){2}|(?:[\d.]+%, ){2}[\d.]+%, )[\d.]+(?:, [\d.]+)?\)/g, "rgb()")
    .replace(/\bhsla?\([\d.]+, [\d.]+%, [\d.]+%(?:, [\d.]+)?\)/g, "hsl()")
    // Plain numbers and strings stay: `rotate(0)` is valid and `rotate(45)` isn't.
    .replace(
      /"[^"]*"|'[^']*'|[$@][\w-]+|(url\()[^)]*|#([\da-f]+)\b|(--)[\w-]+|(?:\d*\.)?\d+(%|[a-z]+)|[\w.-]+/g,
      (token, url?: string, hex?: string, variable?: string, unit?: string) =>
        url ?? (hex && `#${hex.length}`) ?? variable ?? (unit && `1${unit}`) ?? token,
    );

/** Whether each browser that takes the value of `loser` takes the one of `winner` too. */
function replaces(state: EditorState, winner: Declaration, loser: Declaration): boolean {
  if (winner.name.startsWith("--")) return true;
  if (winner.name === loser.name) {
    if (winner.value === loser.value) {
      // A Sass variable may have got another value in between.
      const between = state.sliceDoc(Math.min(winner.to, loser.to), Math.max(winner.from, loser.from));
      return !winner.value.includes("$") || !/\$[\w-]+\s*:/.test(between);
    }
    if (winner.css && shape(winner.value) === shape(loser.value)) return true;
  }
  // `-webkit-box` and the like before `flex` are there for old browsers.
  return !/(?:^|[\s,(])-[a-z]/.test(loser.value) && isKnownValue(winner.name, winner.value);
}

/** The declarations of `block` that another one overwrites. */
function overwritten(state: EditorState, block: SyntaxNode, own: ReadonlySet<string>): OverwrittenFinding[] {
  const indented = block.name === "Block" && block.firstChild?.name !== "{";
  const byName = new Map<string, Declaration[]>();
  for (const node of block.getChildren("Declaration")) {
    const declaration = readDeclaration(state, node, indented, own);
    if (!declaration) continue;
    const same = byName.get(declaration.name);
    if (same) same.push(declaration);
    else byName.set(declaration.name, [declaration]);
  }
  const findings: OverwrittenFinding[] = [];
  for (const [name, losers] of byName) {
    const winners = [name, ...shorthandsOf(name)].flatMap((other) => byName.get(other) ?? []);
    if (winners.length < 2) continue;
    for (const loser of losers) {
      const wins = (d: Declaration) => (d.important === loser.important ? d.from > loser.from : d.important);
      const winner = winners.findLast((d) => d !== loser && wins(d) && replaces(state, d, loser));
      if (winner) findings.push({ from: loser.from, to: loser.to, name, by: winner.name, winner: winner.from });
    }
  }
  return findings;
}

/** Declarations without effect in the style sheet code of `state`, in source order. */
export function overwrittenFindings(state: EditorState): OverwrittenFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const own = new Set(Array.from(state.sliceDoc().matchAll(/@function\s+([\w-]+)/g), (m) => m[1]!));
  const findings: OverwrittenFinding[] = [];
  const errors: number[] = [];
  iterateStyles(tree, ({ node, type, from }) => {
    if (type.isError) errors.push(from);
    else if (hasProperties(state, node)) findings.push(...overwritten(state, node, own));
  });
  // Between two branches of a template, such as `{% if %}`, only one of the declarations may be there.
  const together = ({ from, winner }: OverwrittenFinding) =>
    !errors.some((at) => at >= Math.min(from, winner) && at <= Math.max(from, winner));
  return findings.filter(together).sort((a, b) => a.from - b.from);
}

/** The change that deletes a declaration, with its line when nothing else is on it. */
function removal({ doc }: EditorState, { from, to }: OverwrittenFinding) {
  const line = doc.lineAt(from);
  const last = doc.lineAt(to);
  const rest = doc.sliceString(to, last.to);
  const tail = /^\s*;?[^\S\r\n]*/.exec(rest)![0];
  if (tail.length < rest.length || doc.sliceString(line.from, from).trim()) return { from, to: to + tail.length };
  return last.to < doc.length
    ? { from: line.from, to: last.to + 1 }
    : { from: Math.max(0, line.from - 1), to: last.to };
}

/** Reports declarations without effect as local diagnostics, with a quick fix that removes them. */
export const cssOverwrittenPropertyExtension = styleInspection<OverwrittenFinding>({
  id: CSS_OVERWRITTEN_PROPERTY_INSPECTION,
  producer: CSS_OVERWRITTEN_PROPERTY_PRODUCER,
  find: overwrittenFindings,
  message: ({ name, by }) => tx`'${name}' is overwritten by '${by}' in the same rule`,
  quickFix: {
    id: "css.overwrittenProperty",
    label: () => tx`Remove overwritten declaration`,
    changes: removal,
  },
});
