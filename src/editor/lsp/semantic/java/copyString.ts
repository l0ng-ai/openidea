/**
 * Copy String Concatenation Text to the Clipboard and Copy String Literal Text to the Clipboard:
 * the text a string concatenation at the caret builds, with `?` for each operand that isn't a
 * literal, or the value of the string literal at the caret.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";

const STRINGS = new Set(["StringLiteral", "TextBlock"]);

/** What the intention at `pos` copies: a concatenation's text or a literal's value. */
export function copiedString(state: EditorState, pos: number): { concatenation: boolean; text: string } | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    const at = tree.resolveInner(pos, side);
    const concat = concatenationAt(state, at);
    if (concat) return { concatenation: true, text: concatenationText(state, concat) };
    const literal = enclosing(at, (n) => STRINGS.has(n.name));
    if (literal && pos > literal.from && pos < literal.to)
      return { concatenation: false, text: literalValue(state, literal) ?? "" };
  }
  return null;
}

export function javaCopyStringIntentions(view: EditorView): ContributedIntention[] {
  const { main } = view.state.selection;
  if (!main.empty) return [];
  const copied = copiedString(view.state, main.head);
  if (!copied) return [];
  return [
    {
      id: copied.concatenation ? "java.copyConcatenatedString" : "java.copyStringLiteral",
      label: copied.concatenation
        ? tx("Copy string concatenation text to the clipboard")
        : tx("Copy string literal text to the clipboard"),
      icon: "bulb",
      run: () => writeClipboardText(copied.text),
    },
  ];
}

function enclosing(node: SyntaxNode | null, test: (n: SyntaxNode) => boolean): SyntaxNode | null {
  for (let n = node; n; n = n.parent) {
    if (test(n)) return n;
    if (/Statement$|Declaration$|^Block$|^LambdaExpression$/.test(n.name)) return null;
  }
  return null;
}

const isPlus = (state: EditorState, n: SyntaxNode) => n.name === "BinaryExpression" && operatorOf(state, n) === "+";

function nextCodeSibling(node: SyntaxNode | null): SyntaxNode | null {
  let next = node?.nextSibling ?? null;
  while (next?.name === "BlockComment" || next?.name === "LineComment") next = next.nextSibling;
  return next;
}

function operatorOf(state: EditorState, n: SyntaxNode): string | null {
  const op = nextCodeSibling(n.firstChild);
  return op ? state.sliceDoc(op.from, op.to) : null;
}

/** The whole `a + b + …` chain at `at` when one of its operands is a string literal. */
function concatenationAt(state: EditorState, at: SyntaxNode): SyntaxNode | null {
  let chain = enclosing(at, (n) => isPlus(state, n));
  if (!chain) return null;
  while (chain.parent && isPlus(state, chain.parent)) chain = chain.parent;
  return operands(state, chain).some((o) => STRINGS.has(unparenthesized(o).name)) ? chain : null;
}

function unparenthesized(node: SyntaxNode): SyntaxNode {
  while (node.name === "ParenthesizedExpression") {
    const inner = nextCodeSibling(node.firstChild);
    if (!inner?.nextSibling) break;
    node = inner;
  }
  return node;
}

function operands(state: EditorState, chain: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  let n: SyntaxNode | null = chain;
  while (n && isPlus(state, n)) {
    const right = n.lastChild;
    if (right) out.unshift(right);
    n = n.firstChild;
  }
  if (n) out.unshift(n);
  return out;
}

function concatenationText(state: EditorState, chain: SyntaxNode): string {
  let out = "";
  let prev: SyntaxNode | null = null;
  for (const operand of operands(state, chain)) {
    // An operand on a new line starts a new line of the text, unless the text already did.
    if (prev && state.sliceDoc(prev.to, operand.from).includes("\n") && out && !out.endsWith("\n")) out += "\n";
    out += literalValue(state, operand) ?? "?";
    prev = operand;
  }
  return out;
}

/** The value of a literal operand, or null when it isn't one. */
function literalValue(state: EditorState, operand: SyntaxNode): string | null {
  const node = unparenthesized(operand);
  const text = state.sliceDoc(node.from, node.to);
  switch (node.name) {
    case "StringLiteral":
      return text.length >= 2 && text.endsWith('"') ? unescape(text.slice(1, -1)) : null;
    case "CharacterLiteral":
      return text.length >= 3 && text.endsWith("'") ? unescape(text.slice(1, -1)) : null;
    case "TextBlock":
      return textBlockValue(text);
    case "BooleanLiteral":
    case "null":
      return text;
    case "IntegerLiteral":
      return /^(0|[1-9][0-9]*)$/.test(text) ? text : null;
    default:
      return null;
  }
}

/** What `String.stripIndent` takes for white space: also the ideographic space, but no no-break space. */
const SPACE = "[\\t\\v\\f\\x1c-\\x20\\u1680\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000]";
const LEADING_SPACE = new RegExp(`^${SPACE}*`);
const TRAILING_SPACE = new RegExp(`${SPACE}+$`);

/** A text block's lines as written, escapes included, without incidental indentation and trailing spaces. */
export function textBlockLines(text: string): string[] | null {
  const open = /^"""[ \t\f]*(\r\n|\r|\n)/.exec(text);
  if (!open || !text.endsWith('"""') || text.length < open[0].length + 3) return null;
  const lines = text.slice(open[0].length, -3).split(/\r\n|\r|\n/);
  const indentOf = (line: string) => LEADING_SPACE.exec(line)![0].length;
  const last = lines.length - 1;
  const indent = Math.min(...lines.filter((line, i) => i === last || indentOf(line) < line.length).map(indentOf));
  return lines.map((line) => line.slice(indent).replace(TRAILING_SPACE, ""));
}

/** A text block's value: its lines with the escapes interpreted. */
export function textBlockValue(text: string): string | null {
  // Unicode escapes can introduce line breaks and incidental whitespace before indentation is stripped.
  const lines = textBlockLines(translateUnicodeEscapes(text));
  return lines && unescapeCharacters(lines.join("\n"));
}

const ESCAPES: Record<string, string> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  s: " ",
  '"': '"',
  "'": "'",
  "\\": "\\",
};

/** A Unicode escape can supply the backslash of a string escape (JLS 3.3). */
function translateUnicodeEscapes(text: string): string {
  if (!text.includes("\\u")) return text;
  let oddBackslashes = false;
  let afterUnicode = false;
  return text.replace(/\\(?:u+([0-9a-fA-F]{4}))?|[^\\]+/g, (raw, hex: string | undefined) => {
    // A raw backslash after a translated escape is always eligible, even after a translated backslash.
    const translated = hex && (afterUnicode || !oddBackslashes) ? String.fromCharCode(parseInt(hex, 16)) : null;
    const value = translated ?? raw;
    afterUnicode = translated !== null;
    oddBackslashes = value === "\\" && !oddBackslashes;
    return value;
  });
}

/** Java escape sequences, including octal, unicode and (in text blocks) line continuations. */
export function unescape(text: string): string {
  return unescapeCharacters(translateUnicodeEscapes(text));
}

function unescapeCharacters(text: string): string {
  return text.replace(/\\([0-3][0-7]{0,2}|[4-7][0-7]?|\n|.)/g, (all, e: string) => {
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    if (e === "\n") return "";
    return ESCAPES[e] ?? all;
  });
}
