/**
 * Move Element Left / Right (⌥⇧⌘← / →): swaps the element at the caret with its
 * neighbour in the enclosing comma-separated list — call arguments, parameters,
 * array and object literal entries.
 */
import { EditorSelection, type EditorState } from "@codemirror/state";
import type { Command } from "@codemirror/view";
import { language, syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { sqlListRange } from "./sqlClauses";

const OPEN = "([{";
const CLOSE = ")]}";
const NOT_CODE = /String|Comment|Reg[Ee]xp|Char|Template|^Escape/;
/** Strings, characters and regular expressions. */
const LITERAL = /string|regexp|^char|rune|textblock|quoted|heredoc|nowdoc|templatetype/i;
/** Text whose quotes, commas and brackets are not the list's: comments, a Rust lifetime (`'a`), Markdown's `\(`. */
const NOT_LIST = /lifetime|comment|^escape/i;
const COMMENT = /comment/i;
/** The start of a comment that ends with its line, not `--[[` (Lua) or `#=` (Julia). */
const LINE_COMMENT = /^(?:\/\/|#(?!=)|--(?!\[=*\[)|['!%;])/;
const COMMENT_CLOSE = /(?:\*\/|\*\)|-\}|\]=*\]|=#|#>)$/;
/** Parser nodes whose brackets hold statements or members, not a comma list. */
const CODE_NODE =
  /^(?!Match)\w*Block$|^(?:Class|Interface|Record|Struct|Constructor|Module|AnnotationType|Switch)Body$|^(?:DeclarationList|SpecList)$/;
/** The start of a C# type or namespace, not the variable in `record with { … }`. */
const TYPE_DECLARATION = /^\s*(?:\[[^\]]*\]\s*)*(?:\w+\s+)*(?:namespace|class|struct|interface|record)\s+(?!with\b)\w/m;
/** Lists longer than this are not scanned. */
const MAX_SCAN = 20_000;

/** Whether `node` is a literal, not the divisions in `w / 2, h / 2` that a stream parser takes for a regular expression. */
function isLiteral(state: EditorState, node: SyntaxNode): boolean {
  if (node.type.isTop || !LITERAL.test(node.name)) return false;
  if (!/special|^regexp/.test(node.name) || state.sliceDoc(node.from, node.from + 1) !== "/") return true;
  return !/[\p{L}\p{N}_)\]}"'!?][ \t]*$/u.test(state.sliceDoc(Math.max(0, node.from - 20), node.from));
}

/** Whether `node` is a literal from quote to quote, not a line or a part around `${…}`, which stream parsers have nodes for. */
function isWholeLiteral(state: EditorState, node: SyntaxNode): boolean {
  if (!isLiteral(state, node)) return false;
  if (/^[A-Z]/.test(node.name)) return true;
  if (/[\w}]/.test(state.sliceDoc(Math.max(0, node.from - 1), node.from))) return false;
  const quote = /^[@$]{0,2}(["'`])/.exec(state.sliceDoc(node.from, node.from + 3));
  return !!quote && node.to - node.from > quote[0].length && state.sliceDoc(node.to - 1, node.to) === quote[1];
}

/** Whether a bracket at `pos` counts; one in a stream parser's comment or a literal does when that reaches `until`. */
function inCode(state: EditorState, pos: number, until: number): boolean {
  const tree = syntaxTree(state);
  const node = tree.resolveInner(pos, 1);
  // The document node is code even when named like a string (PHP's `Template`).
  if (!tree.length || node.type.isTop) return true;
  if (NOT_CODE.test(node.name)) return false;
  return node.to >= until || !(COMMENT.test(node.name) || isWholeLiteral(state, node));
}

/** The end of the string, character or regular expression at `pos`, or -1. */
function literalEnd(state: EditorState, pos: number): number {
  let node = syntaxTree(state).resolveInner(pos, 1);
  // An opening quote may have a node of its own.
  while (!isLiteral(state, node) && node.parent?.from === pos) node = node.parent;
  return isLiteral(state, node) ? node.to : -1;
}

/** Whether the quote at `pos` is part of a word: a C++ `1'000`, a Haskell `x'`, a YAML `it's`. */
function inWord(state: EditorState, pos: number): boolean {
  const node = syntaxTree(state).resolveInner(pos, 1);
  return /^\w[\w']*$/.test(state.sliceDoc(Math.max(node.from, pos - 50), pos));
}

/** `[open, close]` offsets of the innermost bracket pair around `pos` that holds a comma list. */
function enclosingList(state: EditorState, pos: number): [number, number] | null {
  const doc = state.doc;
  const min = Math.max(0, pos - MAX_SCAN);
  const stack: string[] = [];
  for (let p = pos - 1; p >= min; p--) {
    const ch = doc.sliceString(p, p + 1);
    const close = CLOSE.indexOf(ch);
    const open = OPEN.indexOf(ch);
    if (close < 0 && open < 0) continue;
    if (!inCode(state, p, pos)) continue;
    if (close >= 0) stack.push(OPEN[close]!);
    else if (stack.length) {
      if (stack.pop() !== ch) return null;
    } else {
      const end = matchingClose(state, p, ch);
      if (end != null && end >= pos) return [p, end];
    }
  }
  return null;
}

function matchingClose(state: EditorState, open: number, ch: string): number | null {
  const doc = state.doc;
  const want = CLOSE[OPEN.indexOf(ch)]!;
  const node = syntaxTree(state).resolveInner(open, 1);
  // A list in a comment or literal ends in it.
  const text = COMMENT.test(node.name) || isWholeLiteral(state, node);
  const max = Math.min(text ? node.to : doc.length, open + MAX_SCAN);
  const until = text ? open : Infinity;
  let depth = 0;
  for (let p = open + 1; p < max; p++) {
    const c = doc.sliceString(p, p + 1);
    if (c === ch && inCode(state, p, until)) depth++;
    else if (c === want && inCode(state, p, until)) {
      if (depth === 0) return p;
      depth--;
    }
  }
  return null;
}

/**
 * The end of the type arguments (`<String, Integer>`) or JSX element that `<` at `pos` opens, or -1
 * for a comparison. The text decides, as stream parsers (Kotlin, C#) have no node for type arguments
 * and others read `a < b, c > (d)` as some: type arguments have no space inside their brackets, start
 * with no number, hold no spaced operator, and no operand follows them directly.
 */
function angleEnd(state: EditorState, pos: number, to: number): number {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1);
  const parsed = !!node.parent && !node.parent.type.isTop;
  let jsx = -1;
  let typed = false;
  for (; node?.from === pos && !node.type.isTop; node = node.parent) {
    if (/^JSX/.test(node.name)) jsx = node.to;
    typed ||= node.to > pos + 1 && state.sliceDoc(node.to - 1, node.to) === ">";
  }
  if (jsx > pos + 1 && jsx <= to) return jsx;
  const text = state.sliceDoc(pos, to);
  if (parsed ? !typed : !/[\w>]/.test(state.sliceDoc(pos - 1, pos))) return -1;
  if (/^<[ \t<=\d]/.test(text)) return -1;
  const open: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "<" || c === "(" || c === "[") open.push(c);
    else if (c === ")" || c === "]") {
      if (open.pop() !== OPEN[CLOSE.indexOf(c)]) return -1;
      // `->` and `=>` belong to a function type.
    } else if (c === ">" && !/[-=]/.test(text[i - 1]!)) {
      if (open.pop() !== "<") return -1;
      if (!open.length) {
        const operator = /\s(?:&&|\|\||[-+*/%])\s|[ \t]$/.test(text.slice(0, i));
        return operator || !/^[\s),.?:[(&*\]]?$/.test(text[i + 1] ?? "") ? -1 : pos + i + 1;
      }
    } else if (!parsed && /[;{}"]/.test(c)) return -1;
  }
  return -1;
}

/** `pos` moved over whitespace and comments, no further than `limit`. */
function skipTrivia(state: EditorState, pos: number, limit: number): number {
  const side = limit < pos ? -1 : 1;
  while (pos !== limit) {
    const node = syntaxTree(state).resolveInner(pos, side);
    if (/\s/.test(state.sliceDoc(Math.min(pos, pos + side), Math.max(pos, pos + side)))) pos += side;
    else if (!COMMENT.test(node.name)) break;
    else pos = side < 0 ? Math.max(node.from, limit) : Math.min(node.to, limit);
  }
  return pos;
}

/** The start of the first line comment in the whitespace and comments between `from` and `to`, or -1. */
function lineCommentStart(state: EditorState, from: number, to: number): number {
  // Stream parsers have a node for each line of a block comment.
  let open = false;
  for (let pos = from; pos < to;) {
    const end = Math.min(syntaxTree(state).resolveInner(pos, 1).to, to);
    if (/\s/.test(state.sliceDoc(pos, pos + 1))) pos++;
    else {
      const text = state.sliceDoc(pos, end);
      if (!open && LINE_COMMENT.test(text)) return pos;
      open = !COMMENT_CLOSE.test(text);
      pos = end;
    }
  }
  return -1;
}

/**
 * The element between two commas, null when there are only comments. A line comment at the end of a line stays
 * there: moved along, `b // last` would take the comma after it into the comment. Others belong to the element.
 */
function withoutLineComments(state: EditorState, from: number, to: number): { from: number; to: number } | null {
  const codeFrom = skipTrivia(state, from, to);
  if (codeFrom === to) return null;
  const codeTo = skipTrivia(state, to, codeFrom);
  const before = lineCommentStart(state, from, codeFrom);
  const after = lineCommentStart(state, codeTo, to);
  if (before >= 0 && !state.sliceDoc(from, before).includes("\n")) from = state.doc.lineAt(before).to;
  return { from, to: after < 0 ? to : after };
}

/** Calls `visit` for each character between `from` and `to` outside literals and nested brackets. */
function scanTopLevel(state: EditorState, from: number, to: number, visit: (c: string, pos: number) => void): void {
  const text = state.sliceDoc(from, to);
  const inComment = startsInComment(state, from);
  const inString = from > 0 && isLiteral(state, syntaxTree(state).resolveInner(from - 1, 1));
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (/["'`,;<()[\]{}]/.test(c) && !inComment) {
      if (NOT_LIST.test(syntaxTree(state).resolveInner(from + i, 1).name)) continue;
      const end = inString ? -1 : literalEnd(state, from + i);
      if (end >= 0) {
        i = end - from - 1;
        continue;
      }
    }
    // Quotes the tree has no literal for, as in Markdown code.
    if (c === '"' || c === "`" || (c === "'" && !inWord(state, from + i))) quote = c;
    else if (c === "<") {
      const end = angleEnd(state, from + i, to);
      if (end > 0) i = end - from - 1;
    } else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth === 0) visit(c, from + i);
  }
}

/** Whether a list from `from` is inside a stream parser's comment: there everything is comment. */
function startsInComment(state: EditorState, from: number): boolean {
  return from > 0 && NOT_LIST.test(syntaxTree(state).resolveInner(from - 1, 1).name);
}

/** Whether `node` is a Python comprehension, or the arguments that are a generator: `f(a for a, b in c)`. */
function isComprehension(node: SyntaxNode): boolean {
  return /Comprehension/.test(node.name) || (node.name === "ArgList" && !!node.getChild("for"));
}

/**
 * The comma list without brackets that `node` has at `pos`: the parameters of a Python lambda or a Rust closure,
 * the targets of a comprehension (`for a, b in c`), the Go names that share a type (`a, b int`).
 */
function ownList(node: SyntaxNode, pos: number): { from: number; to: number } | null {
  let first = node.firstChild;
  let last = node.lastChild;
  if (isComprehension(node)) {
    first = node.getChildren("for").findLast((child) => child.to <= pos)?.nextSibling ?? null;
    last = node.getChildren("in").find((child) => first && child.from > first.from)?.prevSibling ?? null;
  } else if (node.name === "ParamList" && node.parent?.name === "ClosureExpression") {
    // Without the `|` on both sides.
    first = first?.nextSibling ?? null;
    last = last?.prevSibling ?? null;
  } else if (node.name === "Parameter" || node.name === "TypeParam") {
    last = node.getChildren(",").at(-1)?.nextSibling ?? null;
    while (last && COMMENT.test(last.name)) last = last.nextSibling;
  } else if (node.name !== "ParamList" || node.parent?.name !== "LambdaExpression") return null;
  if (!first || !last || pos < first.from || pos > last.to) return null;
  const list = { from: first.from, to: last.to };
  return node.getChildren(",").some((comma) => comma.from > list.from && comma.to <= list.to) ? list : null;
}

/** The innermost list without brackets around `pos`, or null. */
function enclosingOwnList(state: EditorState, pos: number): { from: number; to: number } | null {
  let found: { from: number; to: number } | null = null;
  for (const side of [-1, 1] as const) {
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side); node; node = node.parent) {
      const list = ownList(node, pos);
      if (!list) continue;
      if (!found || list.from > found.from) found = list;
      break;
    }
  }
  return found;
}

/** The trimmed top-level elements between `from` and `to`. */
export function listElements(state: EditorState, from: number, to: number): { from: number; to: number }[] {
  const inComment = startsInComment(state, from);
  const out: { from: number; to: number }[] = [];
  let start = from;
  const push = (end: number) => {
    const whole = { from: start, to: end };
    const item = inComment ? whole : withoutLineComments(state, whole.from, whole.to);
    if (!item) return;
    const raw = state.sliceDoc(item.from, item.to);
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (trimmed) out.push({ from: item.from + lead, to: item.from + lead + trimmed.length });
  };
  scanTopLevel(state, from, to, (c, pos) => {
    if (c !== ",") return;
    const parent = syntaxTree(state).resolveInner(pos, 1).parent;
    const own = parent && parent.from >= from ? ownList(parent, pos) : null;
    // A comma between the parameters of a lambda belongs to the element that the lambda is in.
    if (own && (own.from > from || own.to < to)) return;
    push(pos);
    start = pos + 1;
  });
  push(to);
  return out;
}

/** The text before the bracket at `open`, from the end of the statement or block before it. */
function headOf(state: EditorState, open: number): string {
  return /[^;{}]*$/.exec(state.sliceDoc(Math.max(0, open - 1000), open))![0];
}

/** Whether the braces from `from` hold code, in a language whose parser has no node for a block; `head` is the text before them. */
function isBlock(state: EditorState, from: number, to: number, head: string): boolean {
  const start = skipTrivia(state, from, to);
  const text = state.sliceDoc(start, Math.min(to, start + 200));
  switch (state.facet(language)?.name) {
    case "kotlin":
      return !/\benum\s/.test(head);
    case "groovy":
      // An array is a list: `int[] a = {1, 2}`, `@A({b, c})`.
      return !/\benum\s|\]\s*(?:\w+\s*=\s*)?$|@[\w.]+\s*\((?:[^()]*=)?\s*$/.test(head);
    case "scala":
      return !/\.\s*$/.test(head);
    case "swift":
    case "powershell":
    case "r":
      return true;
    case "csharp":
      return TYPE_DECLARATION.test(head.slice(head.lastIndexOf("=") + 1)) || TYPE_DECLARATION.test(text);
    case "ruby":
      // A hash has a key first: `a: 1`, `"a" => 1`, `**a`.
      if (/^\|/.test(text)) return true;
      return (
        /[\w)?!]\s*$/.test(head) && !/\breturn\s*$/.test(head) && !/^(?:\*\*|[^,\n]*(?:=>|[\w"']:(?!:)))/.test(text)
      );
    case "perl":
      return (
        !/^(?:\$?\w+|"[^"\n]*"|'[^'\n]*')\s*=>/.test(text) && /(?:\)|\b(?:sub(?:\s+\w+)?|else|do|eval))\s*$/.test(head)
      );
    case "shell":
      // `{a,b}` is an expansion.
      return /\s/.test(state.sliceDoc(from, from + 1));
    default:
      return false;
  }
}

/** Whether a block that the JavaScript parser read is an object: `{ "a": 1, b: 2 }` where a statement may start. */
function isObject(state: EditorState, block: SyntaxNode): boolean {
  const first = block.firstChild?.nextSibling;
  if (!first || !/^(?:Labeled|Expression)Statement$/.test(first.name)) return false;
  const text = state.sliceDoc(first.from, block.to);
  return /^(?:"[^"\n]*"|'[^'\n]*'|[\w$]+)\s*[:,]/.test(text) && !text.includes(";");
}

/** The values of the CSS declaration at `pos` in `block`: `transition: a 1s, b 2s`. */
function declaredValues(state: EditorState, block: SyntaxNode, pos: number): [number, number] | null {
  const declaration = block.getChildren("Declaration").find((d) => d.from <= pos && pos <= d.to);
  const colon = declaration?.getChild(":");
  if (!declaration || !colon || pos < colon.to) return null;
  const end = declaration.getChild("Important")?.from ?? declaration.to;
  return [colon.to, state.sliceDoc(end - 1, end) === ";" ? end - 1 : end];
}

/** The part of the brackets at `open` and `close` that is a comma list around `pos`, or null when they hold code. */
function listRange(state: EditorState, open: number, close: number, pos: number): [number, number] | null {
  const bracket = state.sliceDoc(open, open + 1);
  let node = syntaxTree(state).resolveInner(open, 1);
  if (node.name === bracket && node.parent) node = node.parent;
  if (node.from === open && CODE_NODE.test(node.name) && !isObject(state, node))
    return declaredValues(state, node, pos);
  if (isComprehension(node)) return null;
  // Only the SQL parser has a node with this name.
  if (node.name === "Parens" && node.from === open) return sqlListRange(state, node, open, close, pos);
  const name = state.facet(language)?.name ?? "";
  const head = headOf(state, open);
  const loop = bracket === "(" && /\bfor(?:each)?(?:\s+await)?\s*$/.test(head);
  let from = open + 1;
  let to = close;
  scanTopLevel(state, open + 1, close, (c, at) => {
    if (c !== ";" || name === "yaml" || name === "properties") return;
    // The end of `&nbsp;`, which not every parser has a node for; `&a;` may be an address in code.
    if (/Entity|CharacterReference|^JSXEscape/.test(syntaxTree(state).resolveInner(at, -1).name)) return;
    if (bracket !== "{" && !loop && /&#?\w+$/.test(state.sliceDoc(Math.max(from, at - 12), at))) return;
    if (at < pos) from = at + 1;
    else to = Math.min(to, at);
  });
  const first = from === open + 1;
  const whole = first && to === close;
  // The start of a `for (int i = 0, j = 1; …)` declares; its last part is a list.
  if (bracket === "(") return !whole && first && loop ? null : [from, to];
  // Text in a string or comment, and rows of a table: `{1, 2; 3, 4}`.
  const inText = startsInComment(state, open + 1) || isLiteral(state, syntaxTree(state).resolveInner(open, 1));
  if (bracket === "[" || inText || /^(?:octave|lua)$/.test(name)) return [from, to];
  // A TypeScript type may have both separators.
  if (node.name === "ObjectType") return [from, to];
  // Only the constants of an enum end with a `;`.
  if (!whole && !(first && (/^Enum/.test(node.name) || /\benum\s/.test(head)))) return null;
  return isBlock(state, open + 1, close, head) ? null : [from, to];
}

/** The swap Move Element would make at `pos`, or null when there is no neighbour. */
export function elementSwap(
  state: EditorState,
  pos: number,
  dir: -1 | 1,
): { a: { from: number; to: number }; b: { from: number; to: number }; caret: number } | null {
  // The innermost list with more than one element: in `f(g(x), y)` at `x`, `g(x)` moves.
  let items: { from: number; to: number }[] = [];
  for (let at = pos, depth = 0; items.length < 2; depth++) {
    const list = depth < 16 ? enclosingList(state, at) : null;
    const own = enclosingOwnList(state, at);
    if (own && own.from > (list?.[0] ?? -1)) items = listElements(state, own.from, own.to);
    if (items.length > 1) break;
    if (!list) return null;
    const range = listRange(state, list[0], list[1], at);
    items = range ? listElements(state, ...range) : [];
    at = list[0];
  }
  // The last element starting at or before the caret (the one before a comma it follows).
  let i = 0;
  items.forEach((it, k) => {
    if (it.from <= pos) i = k;
  });
  const j = i + dir;
  if (j < 0 || j >= items.length) return null;
  const cur = items[i]!;
  const other = items[j]!;
  const offset = Math.max(0, Math.min(pos - cur.from, cur.to - cur.from));
  // Where the moved element starts once both are swapped.
  const start = dir === 1 ? other.to - (cur.to - cur.from) : other.from;
  return { a: cur, b: other, caret: start + offset };
}

function moveElement(dir: -1 | 1): Command {
  return (view) => {
    const { state } = view;
    if (state.readOnly || state.selection.ranges.length > 1) return false;
    const swap = elementSwap(state, state.selection.main.head, dir);
    if (!swap) return false;
    const { a, b } = swap;
    view.dispatch({
      changes: [
        { from: a.from, to: a.to, insert: state.sliceDoc(b.from, b.to) },
        { from: b.from, to: b.to, insert: state.sliceDoc(a.from, a.to) },
      ],
      selection: EditorSelection.cursor(swap.caret),
      scrollIntoView: true,
      userEvent: "move.element",
    });
    return true;
  };
}

export const moveElementLeft = moveElement(-1);
export const moveElementRight = moveElement(1);
