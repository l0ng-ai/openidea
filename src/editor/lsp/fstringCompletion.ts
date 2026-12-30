/**
 * Completion inside an ordinary Python string literal as if it were an f-string
 * (PyCharm: typing `{` in `"hello {|"` completes names and accepting turns the
 * literal into `f"hello {name}"`). Detection and virtual-document coordinates
 * are pure so they can be tested without an editor server.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { CompletionItem, Pos, Range } from "@/bindings";
import { escapeLength, fStringPrefix } from "./semantic/python/stringFormat";

/** Prefixes Python accepts before a string quote (lowercase). */
const VALID_PREFIXES = new Set(["r", "u", "b", "f", "t", "br", "rb", "fr", "rf", "tr", "rt", "ur", "ru"]);

/** Characters `occurrenceIn` reads after a literal to spot a `.format(...)` call. */
const FORMAT_LOOKAHEAD = 200;

/** How long completion waits for syntax parsing to reach the caret before scanning the document. */
const TREE_PARSE_TIMEOUT_MS = 50;

interface ScannedLiteral {
  start: number;
  quoteStart: number;
  quote: string;
  prefix: string;
  bodyStart: number;
  bodyEnd: number;
  end: number;
  closed: boolean;
  fstring: boolean;
  bytes: boolean;
  raw: boolean;
}

/** The string prefix ending at `quotePos`, if any. */
function prefixAt(text: string, quotePos: number): { start: number; prefix: string } {
  for (let length = 2; length >= 1; length--) {
    if (quotePos < length) continue;
    const candidate = text.slice(quotePos - length, quotePos);
    if (!/^[A-Za-z]+$/.test(candidate) || !VALID_PREFIXES.has(candidate.toLowerCase())) continue;
    const before = quotePos - length - 1 >= 0 ? text[quotePos - length - 1]! : "";
    if (before && /[A-Za-z0-9_]/.test(before)) continue;
    return { start: quotePos - length, prefix: candidate };
  }
  return { start: quotePos, prefix: "" };
}

function quoteAt(text: string, at: number): string {
  if (text.startsWith('"""', at)) return '"""';
  if (text.startsWith("'''", at)) return "'''";
  return text[at] === '"' ? '"' : "'";
}

function scanStringLiteral(text: string, start: number, prefix: string, quote: string): ScannedLiteral {
  const quoteStart = start + prefix.length;
  const bodyStart = quoteStart + quote.length;
  const lower = prefix.toLowerCase();
  const fstring = lower.includes("f");
  const bytes = lower.includes("b");
  const raw = lower.includes("r");
  const triple = quote.length === 3;
  const quoteChar = quote[0]!;
  const literal = (bodyEnd: number, closed: boolean, end: number): ScannedLiteral => ({
    start,
    quoteStart,
    quote,
    prefix,
    bodyStart,
    bodyEnd,
    end,
    closed,
    fstring,
    bytes,
    raw,
  });

  let i = bodyStart;
  if (!fstring) {
    while (i < text.length) {
      const c = text[i]!;
      if (c === "\\") {
        i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (c === quoteChar && text.startsWith(quote, i)) return literal(i, true, i + quote.length);
      if (!triple && (c === "\n" || c === "\r")) return literal(i, false, i);
      i++;
    }
    return literal(text.length, false, text.length);
  }

  while (i < text.length) {
    const c = text[i]!;
    if (c === "\\") {
      i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (c === quoteChar && text.startsWith(quote, i)) return literal(i, true, i + quote.length);
    if (!triple && (c === "\n" || c === "\r")) return literal(i, false, i);
    if (c === "{") {
      if (text[i + 1] === "{") {
        i += 2;
        continue;
      }
      const expression = scanFStringExpression(text, i + 1, triple);
      if (!expression.ok) return literal(expression.at, false, expression.at);
      i = expression.next;
      continue;
    }
    if (c === "}" && text[i + 1] === "}") {
      i += 2;
      continue;
    }
    i++;
  }
  return literal(text.length, false, text.length);
}

/** Skips an f-string replacement field starting after `{`; returns where scanning continues or where it broke. */
function scanFStringExpression(
  text: string,
  start: number,
  outerTriple: boolean,
): { ok: true; next: number } | { ok: false; at: number } {
  let depth = 1;
  let i = start;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\\") {
      i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const { start: literalStart, prefix } = prefixAt(text, i);
      const literal = scanStringLiteral(text, literalStart, prefix, quoteAt(text, i));
      i = literal.end > i ? literal.end : i + 1;
      continue;
    }
    if (c === "#") {
      const newline = text.indexOf("\n", i);
      if (newline < 0) return { ok: false, at: text.length };
      if (!outerTriple) return { ok: false, at: newline };
      i = newline + 1;
      continue;
    }
    if (c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === "}") {
      depth--;
      if (depth === 0) return { ok: true, next: i + 1 };
      i++;
      continue;
    }
    if (!outerTriple && (c === "\n" || c === "\r")) return { ok: false, at: i };
    i++;
  }
  return { ok: false, at: text.length };
}

/** The offset of the unescaped `{` whose expression contains the caret, and whether its `}` exists. */
interface OpenExpression {
  exprStart: number;
  hasClosingBrace: boolean;
}

function hasClosingBraceFrom(body: string, from: number, depth: number): boolean {
  let i = from;
  while (i < body.length) {
    const c = body[i]!;
    if (c === "'" || c === '"') {
      const { start, prefix } = prefixAt(body, i);
      const literal = scanStringLiteral(body, start, prefix, quoteAt(body, i));
      i = literal.end > i ? literal.end : i + 1;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return true;
    }
    i++;
  }
  return false;
}

function openExpressionAt(body: string, caret: number, raw: boolean): OpenExpression | null {
  let i = 0;
  let depth = 0;
  let exprStart = -1;
  while (i < caret) {
    if (depth === 0) {
      const escape = raw ? 0 : escapeLength(body, i);
      if (escape) {
        if (i + escape > caret) return null;
        i += escape;
        continue;
      }
      const c = body[i]!;
      if (c === "{") {
        if (body[i + 1] === "{") {
          i += 2;
          continue;
        }
        depth = 1;
        exprStart = i;
        i++;
        continue;
      }
      if (c === "}" && body[i + 1] === "}") {
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    const c = body[i]!;
    if (c === "'" || c === '"') {
      const { start, prefix } = prefixAt(body, i);
      const literal = scanStringLiteral(body, start, prefix, quoteAt(body, i));
      const end = literal.end > i ? literal.end : i + 1;
      if (caret < end) {
        i = caret;
        break;
      }
      i = end;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        exprStart = -1;
        i++;
        continue;
      }
    }
    i++;
  }
  if (depth === 0 || exprStart < 0) return null;
  if (/[\r\n]/.test(body.slice(exprStart + 1, caret))) return null;
  return { exprStart, hasClosingBrace: hasClosingBraceFrom(body, caret, depth) };
}

export interface PythonFStringOccurrence {
  /** Offset where the literal starts, including its prefix letters. */
  literalStart: number;
  /** Offset of the opening quote (the end of the old prefix). */
  quoteStart: number;
  quote: string;
  prefix: string;
  /** Prefix of the f-string the literal becomes (`f`, `fr`, `fR`). */
  fPrefix: string;
  bodyStart: number;
  bodyEnd: number;
  caret: number;
  /** Offset of the unclosed `{` that starts the expression at the caret. */
  exprStart: number;
  /** Whether a `}` closing that expression is already in the literal after the caret. */
  hasClosingBrace: boolean;
}

function occurrenceIn(literal: ScannedLiteral, text: string, pos: number): PythonFStringOccurrence | null {
  if (literal.fstring || literal.bytes) return null;
  // The fields of `"{name}".format(name=x)` are the call's arguments, not names in scope.
  if (
    literal.closed &&
    /^[\s)]*\.\s*format(?:_map)?\s*\(/.test(text.slice(literal.end, literal.end + FORMAT_LOOKAHEAD))
  )
    return null;
  const fPrefix = fStringPrefix(literal.prefix);
  if (!fPrefix) return null;
  const body = text.slice(literal.bodyStart, literal.bodyEnd);
  const caret = pos - literal.bodyStart;
  const expression = openExpressionAt(body, caret, literal.raw);
  if (!expression) return null;
  return {
    literalStart: literal.start,
    quoteStart: literal.quoteStart,
    quote: literal.quote,
    prefix: literal.prefix,
    fPrefix,
    bodyStart: literal.bodyStart,
    bodyEnd: literal.bodyEnd,
    caret: pos,
    exprStart: literal.bodyStart + expression.exprStart,
    hasClosingBrace: expression.hasClosingBrace,
  };
}

/** The plain Python string expression at `pos` that f-string completion can turn into an f-string. */
export function pythonFStringOccurrence(text: string, pos: number): PythonFStringOccurrence | null {
  if (pos < 0 || pos > text.length) return null;
  let i = 0;
  while (i < pos) {
    let next = -1;
    for (const ch of ['"', "'", "#"]) {
      const at = text.indexOf(ch, i);
      if (at >= 0 && (next < 0 || at < next)) next = at;
    }
    if (next < 0 || next >= pos) return null;
    if (text[next] === "#") {
      const newline = text.indexOf("\n", next + 1);
      if (newline < 0 || newline >= pos) return null;
      i = newline + 1;
      continue;
    }
    const { start, prefix } = prefixAt(text, next);
    const literal = scanStringLiteral(text, start, prefix, quoteAt(text, next));
    if (pos >= literal.bodyStart && pos <= literal.bodyEnd) return occurrenceIn(literal, text, pos);
    i = literal.end > next ? literal.end : next + 1;
  }
  return null;
}

const docTextCache = new WeakMap<Text, string>();
const docLineStartsCache = new WeakMap<Text, readonly number[]>();

/** The text of an immutable document snapshot, converted once per snapshot. */
export function documentText(doc: Text): string {
  let text = docTextCache.get(doc);
  if (text === undefined) {
    text = doc.toString();
    docTextCache.set(doc, text);
  }
  return text;
}

/** Offsets where each line of an immutable document snapshot starts, computed once per snapshot. */
export function documentLineStarts(doc: Text): readonly number[] {
  let starts = docLineStartsCache.get(doc);
  if (starts === undefined) {
    starts = lineStartsOf(documentText(doc));
    docLineStartsCache.set(doc, starts);
  }
  return starts;
}

/** The syntax tree covering `pos`, or null when parsing has not reached it. */
function syntaxTreeAt(state: EditorState, pos: number): Tree | null {
  if (state.doc.length === 0) return null;
  const target = Math.min(state.doc.length, pos + 1);
  const current = syntaxTree(state);
  if (current.length >= target) return current;
  const parsed = ensureSyntaxTree(state, target, TREE_PARSE_TIMEOUT_MS);
  return parsed && parsed.length >= target ? parsed : null;
}

interface PlainStringNode {
  node: SyntaxNode | null;
  /** The tree could not decide at `pos` (parse error or no covering node), so the document scan must. */
  fallback: boolean;
}

/** The innermost plain `String` node at `pos`; f-strings and comments do not qualify. */
function plainStringNodeAt(tree: Tree, pos: number): PlainStringNode {
  let sawError = false;
  for (const side of [-1, 1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    let plain: SyntaxNode | null = null;
    let failed = false;
    for (; node; node = node.parent) {
      if (node.name === "FormatString") return { node: null, fallback: false };
      if (node.type.isError) {
        failed = true;
        break;
      }
      if (node.name === "String" && !plain) plain = node;
    }
    if (failed) {
      sawError = true;
      continue;
    }
    if (plain) return { node: plain, fallback: false };
  }
  return { node: null, fallback: sawError };
}

/** The string prefix ending at `quotePos` in `doc`, if any. */
function prefixAtDoc(doc: Text, quotePos: number): { start: number; prefix: string } {
  const from = Math.max(0, quotePos - 3);
  const before = doc.sliceString(from, quotePos);
  const found = prefixAt(before, before.length);
  return { start: from + found.start, prefix: found.prefix };
}

function quoteAtDoc(doc: Text, at: number): string {
  const next = doc.sliceString(at, Math.min(doc.length, at + 3));
  if (next.startsWith('"""')) return '"""';
  if (next.startsWith("'''")) return "'''";
  return next[0] === '"' ? '"' : "'";
}

/**
 * The occurrence found through the syntax tree at `pos`: `null` when the tree shows the caret is
 * not inside a convertible plain string, or `undefined` when the tree cannot decide and the
 * document-wide scan must.
 */
function occurrenceByTree(state: EditorState, pos: number): PythonFStringOccurrence | null | undefined {
  const tree = syntaxTreeAt(state, pos);
  if (!tree) return undefined;
  const candidate = plainStringNodeAt(tree, pos);
  if (candidate.fallback) return undefined;
  if (!candidate.node) return null;
  const node = candidate.node;
  const doc = state.doc;
  const raw = doc.sliceString(node.from, node.to);
  const quoteOffset = raw.search(/['"]/);
  if (quoteOffset < 0) return undefined;
  const quotePos = node.from + quoteOffset;
  const { start, prefix } = prefixAtDoc(doc, quotePos);
  const quote = quoteAtDoc(doc, quotePos);
  const text = doc.sliceString(start, Math.min(doc.length, node.to + FORMAT_LOOKAHEAD));
  const literal = scanStringLiteral(text, 0, prefix, quote);
  // The node and the old scan must describe the same literal; if parsing recovered differently
  // (or the scan found a longer literal than the parser did), let the document scan decide.
  if (start + literal.end !== node.to) return undefined;
  const localCaret = pos - start;
  if (localCaret < literal.bodyStart || localCaret > literal.bodyEnd) return null;
  const local = occurrenceIn(literal, text, localCaret);
  if (!local) return null;
  return {
    ...local,
    literalStart: start + local.literalStart,
    quoteStart: start + local.quoteStart,
    bodyStart: start + local.bodyStart,
    bodyEnd: start + local.bodyEnd,
    caret: pos,
    exprStart: start + local.exprStart,
  };
}

/**
 * The plain Python string expression at `pos` in `state` that f-string completion can turn into
 * an f-string. Uses the syntax tree at the caret when it has parsed there and falls back to the
 * document-wide scan when the tree is unavailable or incomplete.
 */
export function pythonFStringOccurrenceInState(state: EditorState, pos: number): PythonFStringOccurrence | null {
  if (pos < 0 || pos > state.doc.length) return null;
  const found = occurrenceByTree(state, pos);
  if (found !== undefined) return found;
  return pythonFStringOccurrence(documentText(state.doc), pos);
}

/** The real-document changes that turn the plain literal into an f-string when accepting. */
export interface FStringCompletionInfo {
  prefixFrom: number;
  prefixTo: number;
  insertPrefix: string;
  /** Where a missing `}` is inserted, or null when the expression is already closed. */
  closeAt: number | null;
}

export interface FStringVirtualRequest {
  text: string;
  pos: Pos;
  info: FStringCompletionInfo;
  mapItem(item: CompletionItem): CompletionItem;
}

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

/**
 * Line starts of the virtual document derived from the real ones: the virtual text swaps the
 * prefix range [literalStart, quoteStart) for `fPrefix` (length delta) and may insert one `}`
 * at `bodyEnd`, which never adds or removes a newline. Returns null when a newline falls in the
 * replaced prefix range, so the caller has to scan the virtual text.
 */
function virtualLineStarts(
  realStarts: readonly number[],
  literalStart: number,
  quoteStart: number,
  bodyEnd: number,
  delta: number,
  insertClose: boolean,
): number[] | null {
  const starts = new Array<number>(realStarts.length);
  starts[0] = 0;
  const tailShift = delta + (insertClose ? 1 : 0);
  for (let k = 1; k < realStarts.length; k++) {
    const newline = realStarts[k]! - 1;
    if (newline < literalStart) starts[k] = realStarts[k]!;
    else if (newline < quoteStart) return null;
    else if (newline < bodyEnd) starts[k] = realStarts[k]! + delta;
    else starts[k] = realStarts[k]! + tailShift;
  }
  return starts;
}

function lineColToOffset(starts: readonly number[], length: number, pos: Pos): number {
  if (pos.line < 0) return 0;
  if (pos.line >= starts.length) return length;
  const start = starts[pos.line]!;
  const end = pos.line + 1 < starts.length ? starts[pos.line + 1]! - 1 : length;
  return start + Math.max(0, Math.min(pos.col, end - start));
}

function offsetToLineCol(starts: readonly number[], offset: number): Pos {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid]! <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low, col: offset - starts[low]! };
}

/**
 * The virtual f-string document for a completion at `occurrence`, its caret position and how
 * item ranges map back to the real document. The closing `}` is added to the virtual literal
 * when the real one lacks it, so the server sees a complete field.
 */
function buildFStringVirtualRequestFor(
  docText: string,
  realStarts: readonly number[],
  occurrence: PythonFStringOccurrence,
): FStringVirtualRequest {
  const { literalStart, quoteStart, prefix, fPrefix, bodyEnd, caret } = occurrence;
  const delta = fPrefix.length - prefix.length;
  const insertClose = !occurrence.hasClosingBrace;
  const text =
    docText.slice(0, literalStart) +
    fPrefix +
    docText.slice(quoteStart, bodyEnd) +
    (insertClose ? "}" : "") +
    docText.slice(bodyEnd);
  const virtualPos = caret + delta;
  const virtualStarts =
    virtualLineStarts(realStarts, literalStart, quoteStart, bodyEnd, delta, insertClose) ?? lineStartsOf(text);

  const toReal = (value: number): number => {
    const v = Math.max(0, Math.min(value, text.length));
    if (v <= literalStart) return Math.min(v, docText.length);
    let real = v - delta;
    if (insertClose && real > bodyEnd) real--;
    return Math.max(0, Math.min(real, docText.length));
  };
  const mapPos = (pos: Pos): Pos =>
    offsetToLineCol(realStarts, toReal(lineColToOffset(virtualStarts, text.length, pos)));
  const mapRange = (range: Range): Range => ({ start: mapPos(range.start), end: mapPos(range.end) });

  return {
    text,
    pos: offsetToLineCol(virtualStarts, virtualPos),
    info: {
      prefixFrom: literalStart,
      prefixTo: quoteStart,
      insertPrefix: fPrefix,
      closeAt: insertClose ? bodyEnd : null,
    },
    mapItem: (item) => ({
      ...item,
      replaceRange: item.replaceRange ? mapRange(item.replaceRange) : null,
      replaceRangeTab: item.replaceRangeTab ? mapRange(item.replaceRangeTab) : null,
      additionalEdits: item.additionalEdits.map((edit) => ({ ...edit, range: mapRange(edit.range) })),
    }),
  };
}

export function buildFStringVirtualRequest(
  docText: string,
  occurrence: PythonFStringOccurrence,
): FStringVirtualRequest {
  return buildFStringVirtualRequestFor(docText, lineStartsOf(docText), occurrence);
}

/** The virtual request for `occurrence` in `doc`, reusing the snapshot's cached text and line starts. */
export function buildFStringVirtualRequestFromDoc(
  doc: Text,
  occurrence: PythonFStringOccurrence,
): FStringVirtualRequest {
  return buildFStringVirtualRequestFor(documentText(doc), documentLineStarts(doc), occurrence);
}
