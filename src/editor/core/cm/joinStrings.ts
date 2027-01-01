import type { EditorState, Line } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { lineLiteralAt } from "./literals";
import { documentLanguage } from "./renderedDocs";

/** Languages that join string literals with `+`. */
const PLUS = new Set([
  "java",
  "csharp",
  "kotlin",
  "groovy",
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
  "python",
  "go",
]);
/** Languages that join string literals written next to each other. */
const ADJACENT = new Set(["python", "c", "cpp"]);
/** Languages with `$name` and `${…}` in double-quoted strings. */
const DOLLAR = new Set(["kotlin", "groovy"]);
/** Languages where `'…'` is a character: `'a' + 'b'` adds numbers. */
const CHARACTERS = new Set(["java", "csharp", "kotlin", "go", "c", "cpp"]);

/** Languages where `x + "a"` may not be a string: `list + "a" + "b"` adds two elements. */
const OVERLOADED = new Set(["kotlin", "groovy", "csharp"]);

/** What stands before the first literal takes it alone: `n * "a" + "b"`. */
const BINDS_BEFORE = /(?:[*/%~!-]|\b(?:typeof|void|await))$/;
/** The end of an operand; a `+` after anything else is a sign, as in `+"1" + "2"`. */
const OPERAND_END = /[\p{L}\p{N}_$)\]}"'`]$/u;
const KEYWORD_END = /\b(?:return|case|typeof|void|await|yield|in|of|else|throw|do)$/;
/** What follows the second literal applies to it alone: `"a" + "b".length`. */
const BINDS_AFTER = /^(?:\??\.(?!\.)|\?\[|::|[[(*/%]|!(?!=)|(?:as|switch|with)\b)/;
/** A cast takes the first literal alone: `(Object) "a" + "b"`, in TypeScript `<any>"a" + "b"`. */
const CAST_BEFORE: Record<string, RegExp> = {
  java: /\)$/,
  csharp: /\)$/,
  groovy: /\)$/,
  typescript: /(?:^|[^=])>$/,
};

/** An escape that the next characters could continue: `"\0" + "1"`, `"\x1" "f"` in C. */
const OPEN_OCTAL = /(?:^|[^\\])(?:\\\\)*\\[0-7]{1,2}$/;
const OPEN_HEX = /(?:^|[^\\])(?:\\\\)*\\x[\da-f]+$/i;
const OPEN_DOLLAR = /(?:^|[^\\])(?:\\\\)*\$[\p{L}\p{N}_.]*$/u;

interface Literal {
  from: number;
  to: number;
  /** `f`, `$`, `L` …; empty for a plain string. */
  prefix: string;
  quote: string;
  body: string;
}

/** A quoted string without unescaped quotes in it, so not a line of a `"""` string; C#'s `@"…"` doubles them. */
const QUOTED = /^([A-Za-z$]*)(["'])((?:(?!\2)[^\\]|\\.)*)\2$/;
const VERBATIM = /^(\$?@\$?)(")((?:[^"]|"")*)"$/;

/** The quoted string on one line that starts (`side` 1) or ends (-1) at `pos`, in the document's own language. */
function literalAt(state: EditorState, pos: number, side: -1 | 1): Literal | null {
  let range: { from: number; to: number } | null = null;
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side); n; n = n.parent) {
    if (!range && /^(?:String|StringLiteral|FormatString)$/.test(n.name)) range = n;
    // SQL in a template string, for one, has its own `+`.
    if (n.type.isTop && n.parent) return null;
  }
  if (!range) {
    const found = lineLiteralAt(state, side < 0 ? pos - 1 : pos);
    if (found?.kind !== "string") return null;
    range = found;
  }
  const { from, to } = range;
  if ((side < 0 ? to : from) !== pos || state.doc.lineAt(from).to < to) return null;
  const text = state.sliceDoc(from, to);
  const [, prefix, quote, body] = VERBATIM.exec(text) ?? QUOTED.exec(text) ?? [];
  return quote ? { from, to, prefix: prefix!, quote, body: body! } : null;
}

/** `pos` moved over whitespace, comments and the `\` of a continued line. */
function skipTrivia(state: EditorState, pos: number, side: -1 | 1): number {
  for (;;) {
    const near = side < 0 ? state.sliceDoc(Math.max(0, pos - 200), pos) : state.sliceDoc(pos, pos + 200);
    const space = near.length - (side < 0 ? near.trimEnd() : near.trimStart()).length;
    const slash = side < 0 ? pos - 1 : pos;
    if (space) pos += side * space;
    else if (state.sliceDoc(slash, slash + 2) === "\\\n") pos += side;
    else {
      const found = near ? lineLiteralAt(state, side < 0 ? pos - 1 : pos) : null;
      if (found?.kind !== "comment") return pos;
      pos = side < 0 ? found.from : found.to;
    }
  }
}

/** Per state, whether the operands in front of a literal leave it free to merge, by the literal's start. */
const freeStarts = new WeakMap<EditorState, Map<number, boolean>>();

/** Whether what stands before the literal at `from` would also apply to it merged with the next one. */
function freeBefore(state: EditorState, from: number, language: string): boolean {
  let known = freeStarts.get(state);
  if (!known) freeStarts.set(state, (known = new Map()));
  const chain: number[] = [];
  let free: boolean | undefined;
  while ((free = known.get(from)) === undefined) {
    chain.push(from);
    const at = skipTrivia(state, from, -1);
    const before = state.sliceDoc(Math.max(0, at - 20), at);
    if (BINDS_BEFORE.test(before) || CAST_BEFORE[language]?.test(before)) free = false;
    // Python's neighbouring literals are one operand.
    else if (language === "python" && /["']$/.test(before)) free = false;
    else if (!before.endsWith("+")) free = true;
    else {
      const operand = skipTrivia(state, at - 1, -1);
      const text = state.sliceDoc(Math.max(0, operand - 20), operand);
      if (!OPERAND_END.test(text) || KEYWORD_END.test(text)) free = false;
      else if (!OVERLOADED.has(language)) free = true;
      else {
        const literal = literalAt(state, operand, -1);
        if (literal) from = literal.from;
        else free = false;
      }
    }
    if (free !== undefined) break;
  }
  for (const start of chain) known.set(start, free);
  return free;
}

/** Whether a `+` between the literals adds these two and nothing else. */
function addsOnly(state: EditorState, first: Literal, second: Literal, language: string): boolean {
  const end = skipTrivia(state, second.to, 1);
  const after = state.sliceDoc(end, end + 10);
  if (BINDS_AFTER.test(after) || (language === "python" && /^[A-Za-z]{0,2}["']/.test(after))) return false;
  return freeBefore(state, first.from, language);
}

/** Whether `second` right after `first` would be read as part of its last escape or template. */
function runsOn(first: Literal, second: Literal, language: string): boolean {
  if (OPEN_OCTAL.test(first.body) && /^\d/.test(second.body)) return true;
  if (OPEN_HEX.test(first.body) && /^[\da-f]/i.test(second.body)) return /^(?:c|cpp|csharp)$/.test(language);
  if (!DOLLAR.has(language) || first.quote === "'") return false;
  return OPEN_DOLLAR.test(first.body) && /^[\p{L}\p{N}_.{`]/u.test(second.body);
}

/**
 * What Join Lines deletes to make one literal of the string that ends `cur` and the one that starts
 * `next`, joined with `+` or, in Python and C, by standing next to each other: from the closing quote
 * of the first to the opening quote of the second. Null when there are none, or when one literal
 * would have another value.
 */
export function stringSeam(state: EditorState, cur: Line, next: Line): { from: number; to: number } | null {
  const language = state.facet(documentLanguage);
  const above = /^(.*?["'])[ \t]*(\+?)[ \t]*$/.exec(cur.text);
  const below = /^[ \t]*(\+?)[ \t]*(?=[A-Za-z@$]*["'])/.exec(next.text);
  if (!above || !below || (above[2] && below[1])) return null;
  const plus = !!(above[2] || below[1]);
  if (!(plus ? PLUS : ADJACENT).has(language)) return null;
  const first = literalAt(state, cur.from + above[1]!.length, -1);
  const second = first && literalAt(state, next.from + below[0].length, 1);
  if (!second || first.quote !== second.quote || first.prefix !== second.prefix) return null;
  if (first.quote === "'" && CHARACTERS.has(language)) return null;
  // C++ raw strings end with a delimiter of their own; `.h` files open as C.
  if (/R/.test(first.prefix) && /^c(?:pp)?$/.test(language)) return null;
  if (!second.body || runsOn(first, second, language)) return null;
  if (plus && !addsOnly(state, first, second, language)) return null;
  return { from: first.to - 1, to: second.from + second.prefix.length + 1 };
}
