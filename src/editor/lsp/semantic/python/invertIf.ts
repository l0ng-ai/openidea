/**
 * PyCharm's "Invert if statement" intention: the condition is negated with De Morgan's laws and
 * common comparisons flipped, and the `then`/`else` bodies are swapped. An `if` without `else`
 * gains a `pass` branch so the original body moves to `else`. `if`/`elif` chains are left alone:
 * swapping the outer branches around an `elif` would change which branch runs.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

const LOW = 0;
const OR = 1;
const AND = 2;
const NOT = 3;
const COMPARE = 4;
const ATOM = 5;

/** Index just after the string literal whose opening quote is at `start`. */
function stringEnd(text: string, start: number): number {
  const quote = text[start]!;
  const triple = text.startsWith(quote.repeat(3), start);
  const close = triple ? quote.repeat(3) : quote;
  let i = start + close.length;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (text.startsWith(close, i)) return i + close.length;
    if (!triple && (ch === "\n" || ch === "\r")) return i;
    i++;
  }
  return text.length;
}

/** `text` with strings, comments and bracketed contents blanked, so top-level operators can be found. */
function maskPython(text: string): string {
  const out = text.split("");
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") out[i++] = " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = stringEnd(text, i);
      for (; i < end; i++) out[i] = " ";
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      out[i++] = " ";
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      out[i++] = " ";
      continue;
    }
    if (depth > 0) {
      out[i] = " ";
    }
    i++;
  }
  return out.join("");
}

/** Whether `text` contains a Python comment outside strings. */
function hasComment(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      i = stringEnd(text, i);
      continue;
    }
    if (ch === "#") return true;
    i++;
  }
  return false;
}

function matchingParen(text: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      i = stringEnd(text, i);
      continue;
    }
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function isWrapped(text: string): boolean {
  const s = text.trim();
  return s.startsWith("(") && s.endsWith(")") && matchingParen(s, 0) === s.length - 1;
}

/** An expression without the spaces and `\` line breaks around it. */
function trimBreaks(text: string): string {
  let s = text.trim();
  while (s.startsWith("\\")) s = s.slice(1).trimStart();
  while (s.endsWith("\\")) s = s.slice(0, -1).trimEnd();
  return s;
}

function unwrapParens(text: string): string {
  let s = trimBreaks(text);
  while (isWrapped(s)) {
    const inner = trimBreaks(s.slice(1, -1));
    const masked = maskPython(inner);
    if (!inner || masked.includes(",") || masked.includes(":=") || /\blambda\b/.test(masked)) break;
    s = inner;
  }
  return s;
}

const NOT_KEYWORD = /^not(?![\p{L}\p{M}\p{N}_])/u;
const COMPARISON = /\b(?:is[\s\\]+not|not[\s\\]+in|is|in)\b|==|!=|<=|>=|<>|<|>/g;

/** Whether the masked expression binds looser than `or`: a conditional, a lambda, a `:=` or a tuple. */
const isLoose = (masked: string) =>
  masked.includes(",") || masked.includes(":=") || /\b(?:lambda|for|yield|if)\b/.test(masked);

function topPrecedence(text: string): number {
  if (isWrapped(text)) return ATOM;
  const s = text.trim();
  const masked = maskPython(s);
  if (isLoose(masked)) return LOW;
  if (/\bor\b/.test(masked)) return OR;
  if (/\band\b/.test(masked)) return AND;
  if (NOT_KEYWORD.test(s)) return NOT;
  if ([...masked.matchAll(COMPARISON)].length) return COMPARE;
  return ATOM;
}

function balancedEnd(text: string, start: number): number {
  const open = text[start]!;
  const close = open === "(" ? ")" : open === "[" ? "]" : "}";
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      i = stringEnd(text, i);
      continue;
    }
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return -1;
}

/** Whether the expression is a name, literal or postfix chain that `not` can take without parentheses. */
function isSimpleAtom(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  if (/^(?:[rRbBuUfF]{0,2})(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')$/.test(s))
    return true;
  const base = /^[A-Za-z_][A-Za-z0-9_]*|^(?:0[xXoObB][0-9a-fA-F_]+|\d[\d_]*(?:\.\d*)?(?:[eE][+-]?\d+)?)/.exec(s);
  if (!base) return false;
  let i = base[0].length;
  const skipSpace = () => {
    while (i < s.length && /\s/.test(s[i]!)) i++;
  };
  while (i < s.length) {
    skipSpace();
    if (i >= s.length) break;
    if (s[i] === ".") {
      i++;
      skipSpace();
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
      if (!name) return false;
      i += name[0].length;
    } else if (s[i] === "(" || s[i] === "[") {
      const end = balancedEnd(s, i);
      if (end < 0) return false;
      i = end;
    } else return false;
  }
  return true;
}

function flipComparison(op: string): string | null {
  switch (op.replace(/[\s\\]+/g, " ")) {
    case "==":
      return "!=";
    case "!=":
      return "==";
    case "<>":
      return "==";
    case "<":
      return ">=";
    case "<=":
      return ">";
    case ">":
      return "<=";
    case ">=":
      return "<";
    case "is":
      return "is not";
    case "is not":
      return "is";
    case "in":
      return "not in";
    case "not in":
      return "in";
    default:
      return null;
  }
}

interface Negated {
  code: string;
  prec: number;
}

function negate(text: string): Negated {
  const s = unwrapParens(text);
  const masked = maskPython(s);
  // The `or` of `a or b if c else d` belongs to the conditional: only the whole can be negated.
  if (isLoose(masked)) return { code: `not (${s})`, prec: NOT };
  for (const [word, joinWord, prec] of [
    ["or", "and", AND],
    ["and", "or", OR],
  ] as const) {
    const matches = [...masked.matchAll(new RegExp(`\\b${word}\\b`, "g"))];
    if (!matches.length) continue;
    const parts: string[] = [];
    let at = 0;
    for (const match of matches) {
      parts.push(trimBreaks(s.slice(at, match.index)));
      at = match.index! + match[0].length;
    }
    parts.push(trimBreaks(s.slice(at)));
    const negated = parts.map((part) => negate(part));
    const textOut = negated.map((part) => (part.prec < prec ? `(${part.code})` : part.code)).join(` ${joinWord} `);
    return { code: textOut, prec };
  }
  if (NOT_KEYWORD.test(s)) {
    const rest = unwrapParens(s.slice(3));
    if (!rest) return { code: "not", prec: NOT };
    const prec = topPrecedence(rest);
    return prec === LOW ? { code: `(${rest})`, prec: ATOM } : { code: rest, prec };
  }
  const comparisons = [...masked.matchAll(COMPARISON)];
  if (comparisons.length === 1) {
    const match = comparisons[0]!;
    const flipped = flipComparison(match[0]);
    if (flipped) {
      return {
        code: s.slice(0, match.index) + flipped + s.slice(match.index! + match[0].length),
        prec: COMPARE,
      };
    }
  }
  if (comparisons.length > 1) return { code: `not (${s})`, prec: NOT };
  if (isWrapped(s) || isSimpleAtom(s)) return { code: `not ${s}`, prec: NOT };
  return { code: `not (${s})`, prec: NOT };
}

/** The condition text of an `if` with its truth value inverted, as PyCharm's negation does. */
export function negatePythonCondition(condition: string): string {
  return negate(condition).code;
}

/** Whether a line of `code` ends outside brackets and strings, without a `\`. */
export const breaksLine = (code: string) => /[^\\\r]\r?\n/.test(maskPython(code));

/** The negated condition as it follows `if`: in parentheses, laid out as the original ones, when it spans lines. */
export function negatedCondition(condition: string): string {
  const code = negatePythonCondition(condition);
  if (!breaksLine(code)) return code;
  let wrapped = condition;
  while (NOT_KEYWORD.test(wrapped)) wrapped = trimBreaks(wrapped.slice(3));
  if (!isWrapped(wrapped)) return `(${code})`;
  const inner = wrapped.slice(1, -1);
  const open = inner.slice(0, inner.length - inner.trimStart().length);
  const close = inner.slice(inner.trimEnd().length);
  return `(${open}${code}${close})`;
}

interface InvertibleIf {
  node: SyntaxNode;
  ifKeyword: SyntaxNode;
  condition: { from: number; to: number };
  thenBody: SyntaxNode;
  elseKeyword: SyntaxNode | null;
  elseBody: SyntaxNode | null;
}

export function hasSyntaxError(node: SyntaxNode): boolean {
  let error = false;
  node.cursor().iterate((n) => {
    if (n.type.isError) {
      error = true;
      return false;
    }
    return true;
  });
  return error;
}

function parseIf(state: EditorState, node: SyntaxNode): InvertibleIf | null {
  if (hasSyntaxError(node)) return null;
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  const first = children[0];
  if (!first || state.sliceDoc(first.from, first.to) !== "if") return null;
  const firstBodyIndex = children.findIndex((child) => child.name === "Body");
  if (firstBodyIndex < 1) return null;
  const conditionNodes = children.slice(1, firstBodyIndex).filter((child) => child.name !== "Comment");
  if (!conditionNodes.length) return null;
  const condition = {
    from: conditionNodes[0]!.from,
    to: conditionNodes[conditionNodes.length - 1]!.to,
  };
  let elseKeyword: SyntaxNode | null = null;
  let elseBody: SyntaxNode | null = null;
  let i = firstBodyIndex + 1;
  while (i < children.length) {
    const child = children[i++]!;
    if (child.name === "Comment") continue;
    const text = state.sliceDoc(child.from, child.to);
    if (text === "elif") return null;
    if (text === "else") {
      if (elseKeyword) return null;
      elseKeyword = child;
      while (i < children.length && children[i]!.name === "Comment") i++;
      const body = children[i];
      if (!body || body.name !== "Body") return null;
      elseBody = body;
      i++;
      continue;
    }
    return null;
  }
  return {
    node,
    ifKeyword: first,
    condition,
    thenBody: children[firstBodyIndex]!,
    elseKeyword: elseKeyword && elseBody ? elseKeyword : null,
    elseBody,
  };
}

/** The line with the body's colon, or null for an inline body or an incomplete/error one. */
function bodyColonLine(state: EditorState, body: SyntaxNode): number | null {
  if (body.to <= body.from || state.sliceDoc(body.from, body.from + 1) !== ":") return null;
  const colonLine = state.doc.lineAt(body.from);
  const rest = colonLine.text.slice(body.from - colonLine.from + 1);
  if (rest.trim() && !rest.trim().startsWith("#")) return null;
  const last = state.doc.lineAt(Math.max(body.from, body.to - 1));
  if (last.number <= colonLine.number) return null;
  return colonLine.number;
}

function docLastLine(state: EditorState, node: SyntaxNode): number {
  return state.doc.lineAt(Math.max(node.from, Math.min(node.to - 1, state.doc.length))).number;
}

function lastNonBlankLine(state: EditorState, fromLine: number, toLine: number): number | null {
  let line = Math.min(toLine, state.doc.lines);
  while (line >= fromLine && state.doc.line(line).text.trim() === "") line--;
  return line >= fromLine ? line : null;
}

interface Block {
  startLine: number;
  endLine: number;
  lines: string[];
  indent: string;
}

function indentationOf(lines: string[]): string | null {
  let fallback: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = /^[ \t]*/.exec(line)![0];
    if (fallback === null) fallback = indent;
    if (!trimmed.startsWith("#")) return indent;
  }
  return fallback;
}

function readBlock(state: EditorState, fromLine: number, toLine: number): Block | null {
  let start = fromLine;
  let end = Math.min(toLine, state.doc.lines);
  while (start <= end && state.doc.line(start).text.trim() === "") start++;
  while (end >= start && state.doc.line(end).text.trim() === "") end--;
  if (start > end) return null;
  const lines: string[] = [];
  for (let n = start; n <= end; n++) lines.push(state.doc.line(n).text);
  if (!lines.some((line) => line.trim() && !line.trim().startsWith("#"))) return null;
  const indent = indentationOf(lines);
  if (indent === null) return null;
  return { startLine: start, endLine: end, lines, indent };
}

function reindent(lines: string[], source: string, target: string): string[] {
  if (source === target) return lines.slice();
  return lines.map((line) => {
    if (!line.trim()) return line;
    if (line.startsWith(source)) return target + line.slice(source.length);
    return line;
  });
}

function lineRange(state: EditorState, startLine: number, endLine: number) {
  return { from: state.doc.line(startLine).from, to: state.doc.line(endLine).to };
}

function caretAllowed(state: EditorState, head: number, info: InvertibleIf): boolean {
  const headLine = state.doc.lineAt(head).number;
  const firstLine = state.doc.lineAt(info.ifKeyword.from).number;
  if (headLine < firstLine) return false;
  if (info.elseKeyword) return headLine < state.doc.lineAt(info.elseKeyword.from).number;
  const colonLine = state.doc.lineAt(info.thenBody.from).number;
  const last = lastNonBlankLine(state, colonLine + 1, docLastLine(state, info.thenBody));
  return last !== null && headLine <= last;
}

/** One replacement in the plan; plain ranges so they can be sorted by position. */
type Edit = { from: number; to: number; insert: string };

interface InvertPlan {
  nodeFrom: number;
  changes: Edit[];
}

function planFor(state: EditorState, info: InvertibleIf): InvertPlan | null {
  const thenColonLine = bodyColonLine(state, info.thenBody);
  if (thenColonLine === null) return null;
  const conditionText = state.sliceDoc(info.condition.from, info.condition.to);
  if (hasComment(conditionText)) return null;
  const negated = negatedCondition(conditionText);
  if (!negated.trim()) return null;
  // `if(a):` needs a space once its parentheses are gone.
  const space = info.condition.from === info.ifKeyword.to && !negated.startsWith("(") ? " " : "";
  const changes: Edit[] = [{ from: info.condition.from, to: info.condition.to, insert: space + negated }];
  const baseIndent = /^[ \t]*/.exec(state.doc.lineAt(info.ifKeyword.from).text)![0];
  const br = state.lineBreak;
  if (!info.elseKeyword || !info.elseBody) {
    const last = lastNonBlankLine(state, thenColonLine + 1, docLastLine(state, info.thenBody));
    if (last === null) return null;
    const thenBlock = readBlock(state, thenColonLine + 1, last);
    if (!thenBlock) return null;
    const replacement = [thenBlock.indent + "pass", baseIndent + "else:", ...thenBlock.lines].join(br);
    const range = lineRange(state, thenBlock.startLine, thenBlock.endLine);
    changes.push({ from: range.from, to: range.to, insert: replacement });
  } else {
    const elseColonLine = bodyColonLine(state, info.elseBody);
    if (elseColonLine === null) return null;
    const elseKeywordLine = state.doc.lineAt(info.elseKeyword.from).number;
    if (elseKeywordLine <= thenColonLine) return null;
    const elseLast = lastNonBlankLine(state, elseColonLine + 1, docLastLine(state, info.elseBody));
    if (elseLast === null) return null;
    const thenBlock = readBlock(state, thenColonLine + 1, elseKeywordLine - 1);
    const elseBlock = readBlock(state, elseColonLine + 1, elseLast);
    if (!thenBlock || !elseBlock) return null;
    const thenRange = lineRange(state, thenBlock.startLine, thenBlock.endLine);
    const elseRange = lineRange(state, elseBlock.startLine, elseBlock.endLine);
    changes.push({
      from: thenRange.from,
      to: thenRange.to,
      insert: reindent(elseBlock.lines, elseBlock.indent, thenBlock.indent).join(br),
    });
    changes.push({
      from: elseRange.from,
      to: elseRange.to,
      insert: reindent(thenBlock.lines, thenBlock.indent, elseBlock.indent).join(br),
    });
  }
  changes.sort((a, b) => a.from - b.from);
  return { nodeFrom: info.node.from, changes };
}

function ifAt(tree: Tree, pos: number): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && node.name !== "IfStatement") node = node.parent;
    if (node) return node;
  }
  return null;
}

function planAt(view: EditorView): InvertPlan | null {
  const { state } = view;
  const selection = state.selection.main;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !selection.empty) return null;
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const node = ifAt(tree, selection.head);
  if (!node) return null;
  const info = parseIf(state, node);
  if (!info || !caretAllowed(state, selection.head, info)) return null;
  return planFor(state, info);
}

/** PyCharm's "Invert if statement", offered with the caret anywhere in the `if` branch. */
export function pythonInvertIfIntentions(view: EditorView): ContributedIntention[] {
  const listed = planAt(view);
  if (!listed) return [];
  return [
    {
      id: "python.invertIf",
      label: tx`Invert if statement`,
      icon: "bulb",
      run: () => {
        const now = planAt(view);
        if (!now || now.nodeFrom !== listed.nodeFrom) return;
        view.dispatch({ changes: now.changes, userEvent: "input" });
      },
    },
  ];
}
