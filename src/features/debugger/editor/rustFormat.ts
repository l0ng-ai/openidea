/** Variables captured by Rust format strings: `println!("{name:>width$}")`. */
import type { Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

const FORMAT_MACRO =
  /^(?:format|format_args|e?print(?:ln)?|write(?:ln)?|panic|todo|unimplemented|unreachable|(?:debug_)?assert(?:_eq|_ne)?|log|trace|debug|info|warn|error|event|anyhow|bail|ensure)$/;
const NAME = String.raw`[\p{L}_][\p{L}\p{M}\p{N}_]*`;
const PLACEHOLDER = String.raw`\{\{|\{\s*(${NAME}|\d*)\s*(?::(?:.?[<^>])?[+-]?#?0?(?:(${NAME})\$|\d+\$?)?(?:\.(?:(${NAME})\$|\d+\$?|\*))?[\w?]*\s*)?\}`;
const IN_RAW_STRING = new RegExp(PLACEHOLDER, "dgu");
// `\u{e9}` is a character, not a placeholder.
const IN_STRING = new RegExp(String.raw`\\(?:u\{[^}]*\}|[^])|${PLACEHOLDER}`, "dgu");

/** Whether a string literal is the format string of a macro call. */
function isFormatString(literal: SyntaxNode, doc: Text): boolean {
  const bang = literal.parent?.prevSibling;
  const macro = bang?.prevSibling;
  if (!macro || doc.sliceString(bang.from, bang.to) !== "!") return false;
  const name = doc.sliceString(macro.from, macro.to).replace(/^.*::\s*/s, "");
  if (!FORMAT_MACRO.test(name)) return false;
  // The operands of `assert_eq!` come first, and they can be strings too.
  let operands = /_(?:eq|ne)$/.test(name) ? 2 : 0;
  let generics = 0;
  for (let node = literal.parent!.firstChild?.nextSibling; node; node = node.nextSibling) {
    // The comma of `collect::<HashMap<_, _>>()` separates no operands.
    const token = node.to - node.from <= 2 ? doc.sliceString(node.from, node.to) : "";
    if (/^<+$/.test(token) && (generics || node.prevSibling?.name === "::")) generics += token.length;
    else if (/^>+$/.test(token)) generics = Math.max(0, generics - token.length);
    else if (node.name === ",") operands -= generics ? 0 : 1;
    else if (operands <= 0 && isWholeArgument(node)) return node.from === literal.from;
  }
  return false;
}

function isWholeArgument(node: SyntaxNode): boolean {
  return (
    /^(?:Raw)?String$/.test(node.name) &&
    /^[,;([{]$/.test(sibling(node, "prevSibling")?.name ?? "") &&
    /^[,;)\]}]$/.test(sibling(node, "nextSibling")?.name ?? "")
  );
}

/** The next or previous token, past comments. */
function sibling(node: SyntaxNode, side: "prevSibling" | "nextSibling"): SyntaxNode | null {
  let at = node[side];
  while (at && /Comment$/.test(at.name)) at = at[side];
  return at;
}

/** Names the call defines itself: `println!("{x}", x = 1)`. */
function namedArguments(literal: SyntaxNode, doc: Text): Set<string> {
  const names = new Set<string>();
  for (let node = literal.nextSibling; node; node = node.nextSibling) {
    const name = node.name === "," ? sibling(node, "nextSibling") : null;
    if (name && sibling(name, "nextSibling")?.name === "=") names.add(doc.sliceString(name.from, name.to));
  }
  return names;
}

export function formatStringVariables(literal: SyntaxNode, doc: Text): { name: string; from: number }[] {
  if (!/^(?:Raw)?String$/.test(literal.name) || !isFormatString(literal, doc)) return [];
  const named = namedArguments(literal, doc);
  const found: { name: string; from: number }[] = [];
  const text = doc.sliceString(literal.from, literal.to);
  for (const match of text.matchAll(literal.name === "RawString" ? IN_RAW_STRING : IN_STRING)) {
    for (let group = 1; group <= 3; group++) {
      const name = match[group];
      if (name && !/^\d/.test(name) && !named.has(name))
        found.push({ name, from: literal.from + match.indices![group]![0] });
    }
  }
  return found;
}
