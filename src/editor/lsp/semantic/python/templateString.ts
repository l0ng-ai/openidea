/**
 * PyCharm's "Convert f-string to t-string" and "Convert t-string to f-string" (PEP 750, Python 3.14+):
 * only the prefix letters change, from `f` to `t` (keeping `r`/`R` and letter order), and the quotes,
 * raw flag, body and replacement fields stay byte for byte. Template strings need Python 3.14, so the
 * action is offered only when `requires-python` or the selected interpreter allows it.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention, EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { readFileLines } from "../../files";
import { docOf } from "../../lsp";
import { hasError } from "./deMorgan";
import { afterCutTemplate, templatePrefix } from "./quotes";
import { requiredMinor } from "./typeHints";

export type TemplateStringDirection = "fToT" | "tToF";

export interface TemplateStringConversion {
  direction: TemplateStringDirection;
  /** The start of the prefix, including its `r`/`R` when present. */
  from: number;
  prefix: string;
  replacement: string;
}

const F_PREFIX = /^(?:[fF]|[rR][fF]|[fF][rR])$/;
const T_PREFIX = /^(?:[tT]|[rR][tT]|[tT][rR])$/;
const STRING_START = /^(?:[rubft]{1,2})?(?:"""|'''|"|')/i;
const WORD_OR_DOT = /[\p{L}\p{N}\p{M}_.]/u;

function flipPrefix(prefix: string, target: "f" | "t"): string {
  const upper = target.toUpperCase();
  return prefix.replace(/[ft]/gi, (ch) => (ch === ch.toUpperCase() ? upper : target));
}

/** The string prefix letters immediately before a quote inside a replacement field, if any. */
function stringPrefixBefore(text: string, quoteAt: number): string {
  let start = quoteAt;
  while (start > 0 && quoteAt - start < 2 && /[A-Za-z]/.test(text[start - 1]!)) start--;
  if (start === quoteAt) return "";
  if (start > 0 && WORD_OR_DOT.test(text[start - 1]!)) return "";
  return text.slice(start, quoteAt);
}

/** The end of the string starting at `quoteAt`, or -1 when it isn't terminated. */
function skipString(text: string, quoteAt: number): number {
  const quote = text[quoteAt]!;
  const triple = text.startsWith(quote.repeat(3), quoteAt);
  const delimiter = triple ? quote.repeat(3) : quote;
  let i = quoteAt + delimiter.length;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (triple ? text.startsWith(delimiter, i) : ch === quote) return i + delimiter.length;
    if (!triple && (ch === "\n" || ch === "\r")) return -1;
    i++;
  }
  return -1;
}

/** Whether a template string's body has balanced fields, closed strings and a terminated literal. */
function scanTemplateBody(body: string, singleLine: boolean, raw: boolean, forbidNestedF: boolean): boolean {
  const length = body.length;
  const skipComment = (start: number) => {
    let i = start;
    while (i < length && body[i] !== "\n" && body[i] !== "\r") i++;
    return i;
  };
  /** Index just past the field's closing `}`, or -1 when the field is malformed. */
  const field = (start: number): number => {
    let i = start;
    let brackets = 0;
    while (i < length) {
      const ch = body[i]!;
      if (ch === "'" || ch === '"') {
        if (forbidNestedF && /f/i.test(stringPrefixBefore(body, i))) return -1;
        const end = skipString(body, i);
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (ch === "#") {
        i = skipComment(i + 1);
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        brackets++;
        i++;
        continue;
      }
      if (ch === ")" || ch === "]") {
        if (brackets === 0) return -1;
        brackets--;
        i++;
        continue;
      }
      if (ch === "}") {
        if (brackets === 0) return i + 1;
        brackets--;
        i++;
        continue;
      }
      if (ch === ":" && brackets === 0) return formatSpec(i + 1);
      if (ch === "\\") {
        if (i + 1 >= length) return -1;
        i += body[i + 1] === "\r" && body[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (singleLine && (ch === "\n" || ch === "\r")) return -1;
      i++;
    }
    return -1;
  };
  /** Index just past the enclosing field's closing `}` after a format spec, or -1 when malformed. */
  const formatSpec = (start: number): number => {
    let i = start;
    while (i < length) {
      const ch = body[i]!;
      if (ch === "}") return i + 1;
      if (ch === "{") {
        const end = field(i + 1);
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= length) return -1;
        i += body[i + 1] === "\r" && body[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (singleLine && (ch === "\n" || ch === "\r")) return -1;
      i++;
    }
    return -1;
  };

  let i = 0;
  while (i < length) {
    const ch = body[i]!;
    if (ch === "\\") {
      let end = i;
      while (end < length && body[end] === "\\") end++;
      const next = body[end];
      if (next === "\n" || next === "\r") {
        const slashes = end - i;
        if (singleLine && (raw || slashes % 2 === 0)) return false;
        let j = end + 1;
        if (next === "\r" && body[j] === "\n") j++;
        i = j;
      } else {
        // Keep the character after a backslash active: in an f-string `\{` still opens a field.
        i = end;
      }
      continue;
    }
    if (ch === "{") {
      if (body[i + 1] === "{") i += 2;
      else {
        const end = field(i + 1);
        if (end < 0) return false;
        i = end;
      }
      continue;
    }
    if (ch === "}") {
      if (body[i + 1] !== "}") return false;
      i += 2;
      continue;
    }
    if (singleLine && (ch === "\n" || ch === "\r")) return false;
    i++;
  }
  return true;
}

/** Whether `quoted` (starting at the opening quote) is one complete template string literal. */
function validTemplate(quoted: string, raw: boolean, forbidNestedF: boolean): boolean {
  const quote = quoted[0];
  if (quote !== '"' && quote !== "'") return false;
  const triple = quoted.startsWith(quote.repeat(3));
  const delimiter = triple ? quote.repeat(3) : quote;
  if (quoted.length < delimiter.length * 2 || !quoted.endsWith(delimiter)) return false;
  const close = quoted.length - delimiter.length;
  let slashes = 0;
  for (let i = close - 1; i >= delimiter.length && quoted[i] === "\\"; i--) slashes++;
  if (slashes % 2 === 1) return false;
  return scanTemplateBody(quoted.slice(delimiter.length, close), !triple, raw, forbidNestedF);
}

/** The string, format string or comment whose span contains `pos`, if any. */
function enclosingLiteralOrComment(tree: Tree, pos: number): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    for (; node; node = node.parent) {
      if (
        (node.name === "String" || node.name === "FormatString" || node.name === "Comment") &&
        node.from <= pos &&
        pos < node.to
      )
        return node;
    }
  }
  return null;
}

function enclosingComment(tree: Tree, pos: number): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    for (; node; node = node.parent) {
      if (node.name === "Comment" && node.from <= pos && pos < node.to) return node;
    }
  }
  return null;
}

function caretInComment(tree: Tree, pos: number): boolean {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    for (; node; node = node.parent) {
      if (node.name === "Comment" && node.from <= pos && pos <= node.to) return true;
    }
  }
  return false;
}

/** How far back an open bracket is looked for: every character is checked against the tree. */
const BRACKET_LOOKBACK = 10_000;

/** Whether `pos` is inside brackets still open before it. */
function insideBrackets(state: EditorState, tree: Tree, before: number): boolean {
  let depth = 0;
  for (let i = before - 1; i >= Math.max(0, before - BRACKET_LOOKBACK); i--) {
    const literal = enclosingLiteralOrComment(tree, i);
    if (literal) {
      i = literal.from;
      continue;
    }
    const ch = state.sliceDoc(i, i + 1);
    if (ch === ")" || ch === "]" || ch === "}") depth++;
    else if (ch === "(" || ch === "[" || ch === "{") {
      if (depth === 0) return true;
      depth--;
    }
  }
  return false;
}

/** Whether another string literal follows `end` across only trivia (an implicit concatenation). */
function stringFollows(state: EditorState, tree: Tree, end: number): boolean {
  const doc = state.doc;
  let pos = end;
  while (pos < doc.length) {
    const ch = state.sliceDoc(pos, pos + 1);
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      pos++;
      continue;
    }
    if (ch === "\\") {
      let j = pos + 1;
      if (state.sliceDoc(j, j + 1) === "\r") j++;
      if (state.sliceDoc(j, j + 1) === "\n") {
        pos = j + 1;
        continue;
      }
      return false;
    }
    if (ch === "#") {
      pos = doc.lineAt(pos).to;
      continue;
    }
    if (ch === "\n") {
      if (!insideBrackets(state, tree, pos)) return false;
      pos++;
      continue;
    }
    break;
  }
  if (pos >= doc.length) return false;
  return STRING_START.test(state.sliceDoc(pos, Math.min(doc.length, pos + 5)));
}

/** Whether another string literal precedes `start` across only trivia (an implicit concatenation). */
function stringPrecedes(state: EditorState, tree: Tree, start: number): boolean {
  let pos = start;
  while (pos > 0) {
    const comment = enclosingComment(tree, pos - 1);
    if (comment) {
      pos = Math.min(pos, comment.from);
      continue;
    }
    const ch = state.sliceDoc(pos - 1, pos);
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      pos--;
      continue;
    }
    if (ch === "\n") {
      let slash = pos - 2;
      if (slash >= 0 && state.sliceDoc(slash, slash + 1) === "\r") slash--;
      if (slash >= 0 && state.sliceDoc(slash, slash + 1) === "\\") {
        pos = slash;
        continue;
      }
      if (!insideBrackets(state, tree, pos - 1)) return false;
      pos--;
      continue;
    }
    if (ch === '"' || ch === "'") return true;
    return false;
  }
  return false;
}

function hasAdjacentString(state: EditorState, tree: Tree, start: number, end: number): boolean {
  return stringPrecedes(state, tree, start) || stringFollows(state, tree, end);
}

/** The nearest scope (`Script` or `Body`) containing `start`, if it can own a docstring. */
function docstringOwner(tree: Tree, start: number): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(start, side);
    while (node && node.name !== "Script" && node.name !== "Body") node = node.parent;
    if (!node) continue;
    if (node.name === "Body")
      return /^(?:FunctionDefinition|ClassDefinition)$/.test(node.parent?.name ?? "") ? node : null;
    return node;
  }
  return null;
}

/**
 * Whether the literal `[start, end)` sits in docstring position (the first statement of a module,
 * class or function, comments and colons ignored, possibly parenthesized). Template and f-string
 * literals are included, as are the split parse trees the parser makes of template strings.
 */
function isDocstringPosition(state: EditorState, tree: Tree, start: number, end: number): boolean {
  const owner = docstringOwner(tree, start);
  if (!owner) return false;
  let open = 0;
  let i = owner.from;
  while (i < start) {
    const ch = state.sliceDoc(i, i + 1);
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i++;
      continue;
    }
    if (ch === "\\") {
      let j = i + 1;
      if (state.sliceDoc(j, j + 1) === "\r") j++;
      if (state.sliceDoc(j, j + 1) !== "\n") return false;
      i = j + 1;
      continue;
    }
    if (ch === ":") {
      i++;
      continue;
    }
    if (ch === "#") {
      i = state.doc.lineAt(i).to;
      continue;
    }
    if (ch === "(") {
      open++;
      i++;
      continue;
    }
    return false;
  }
  let parens = open;
  const length = state.doc.length;
  i = end;
  while (i < length) {
    const ch = state.sliceDoc(i, i + 1);
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      i++;
      continue;
    }
    if (ch === "\\") {
      let j = i + 1;
      if (state.sliceDoc(j, j + 1) === "\r") j++;
      if (state.sliceDoc(j, j + 1) !== "\n") return false;
      i = j + 1;
      continue;
    }
    if (ch === "#") {
      i = state.doc.lineAt(i).to;
      continue;
    }
    if (ch === ")") {
      if (parens === 0) return false;
      parens--;
      i++;
      continue;
    }
    if (ch === ";") return parens === 0;
    if (ch === "\n") {
      if (parens > 0) {
        i++;
        continue;
      }
      return true;
    }
    return false;
  }
  return parens === 0;
}

function inContinuedString(node: SyntaxNode): boolean {
  for (let n = node.parent; n; n = n.parent) if (n.name === "ContinuedString") return true;
  return false;
}

function hasFormatStringAncestor(node: SyntaxNode): boolean {
  for (let n = node.parent; n; n = n.parent) if (n.name === "FormatString") return true;
  return false;
}

/** The outermost format string containing `pos`, so a nested f-string converts only the outer prefix. */
function formatStringAt(tree: Tree, pos: number): SyntaxNode | null {
  let best: SyntaxNode | null = null;
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    for (; node; node = node.parent) {
      if (
        node.name === "FormatString" &&
        node.from <= pos &&
        pos <= node.to &&
        (!best || node.from < best.from || (node.from === best.from && node.to > best.to))
      )
        best = node;
    }
  }
  return best;
}

function fToTConversion(state: EditorState, tree: Tree, pos: number): TemplateStringConversion | null {
  const node = formatStringAt(tree, pos);
  if (!node) return null;
  const text = state.sliceDoc(node.from, node.to);
  const prefix = /^[A-Za-z]*/.exec(text)![0];
  if (!F_PREFIX.test(prefix)) return null;
  if (hasError(node) || inContinuedString(node) || afterCutTemplate(state, node)) return null;
  if (!validTemplate(text.slice(prefix.length), /r/i.test(prefix), false)) return null;
  if (hasAdjacentString(state, tree, node.from, node.to)) return null;
  if (isDocstringPosition(state, tree, node.from, node.to)) return null;
  return { direction: "fToT", from: node.from, prefix, replacement: flipPrefix(prefix, "t") };
}

interface TemplateLiteral {
  node: SyntaxNode;
  prefix: string;
  from: number;
}

/** The template string literal at `pos`, including when the caret is on its split-off prefix. */
function templateLiteralAt(state: EditorState, tree: Tree, pos: number): TemplateLiteral | null {
  const found: SyntaxNode[] = [];
  const add = (node: SyntaxNode | null) => {
    if (node && !found.some((n) => n.from === node.from && n.to === node.to)) found.push(node);
  };
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && node.name !== "String") node = node.parent;
    add(node);
  }
  for (let at = pos; at <= pos + 2 && at < state.doc.length; at++) {
    const ch = state.sliceDoc(at, at + 1);
    if (ch !== '"' && ch !== "'") continue;
    let node: SyntaxNode | null = tree.resolveInner(at, 1);
    while (node && node.name !== "String") node = node.parent;
    if (node?.from === at) add(node);
  }
  let best: TemplateLiteral | null = null;
  for (const node of found) {
    const prefix = templatePrefix(state, node);
    if (!prefix || !T_PREFIX.test(prefix)) continue;
    const from = node.from - prefix.length;
    if (from < 0 || state.sliceDoc(from, node.from) !== prefix) continue;
    if (from > pos || pos > node.to) continue;
    if (from > 0 && WORD_OR_DOT.test(state.sliceDoc(from - 1, from))) continue;
    if (!best || from < best.from) best = { node, prefix, from };
  }
  return best;
}

function tToFConversion(state: EditorState, tree: Tree, pos: number): TemplateStringConversion | null {
  const literal = templateLiteralAt(state, tree, pos);
  if (!literal) return null;
  const { node, prefix, from } = literal;
  if (inContinuedString(node) || hasFormatStringAncestor(node) || afterCutTemplate(state, node)) return null;
  if (!validTemplate(state.sliceDoc(node.from, node.to), /r/i.test(prefix), true)) return null;
  if (hasAdjacentString(state, tree, from, node.to)) return null;
  if (isDocstringPosition(state, tree, from, node.to)) return null;
  return { direction: "tToF", from, prefix, replacement: flipPrefix(prefix, "f") };
}

/** The f-string or t-string prefix conversion offered at `pos`, or null when none applies. */
export function templateStringConversion(state: EditorState, pos: number): TemplateStringConversion | null {
  if (pos < 0 || pos > state.doc.length) return null;
  const tree = syntaxTree(state);
  if (caretInComment(tree, pos)) return null;
  return fToTConversion(state, tree, pos) ?? tToFConversion(state, tree, pos);
}

function conversionAt(view: EditorView, offset?: number): TemplateStringConversion | null {
  const { state } = view;
  const selection = state.selection.main;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !selection.empty) return null;
  return templateStringConversion(state, offset ?? selection.head);
}

const CACHE_MS = 30_000;
const cache = new Map<string, { at: number; value: Promise<unknown> }>();

function cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.value as Promise<T>;
  if (hit) cache.delete(key);
  if (cache.size > 512) {
    for (const [k, entry] of cache) if (now - entry.at >= CACHE_MS) cache.delete(k);
  }
  const value = compute();
  cache.set(key, { at: now, value });
  return value;
}

export function clearTemplateStringCache(): void {
  cache.clear();
}

useProject.subscribe(() => clearTemplateStringCache());

function pyprojectMinor(root: string): Promise<number> {
  return cached(`pyproject:${root}`, async () => {
    const lines = await readFileLines(`${root}/pyproject.toml`).catch(() => null);
    return lines ? requiredMinor(lines) : 0;
  });
}

/** The Python 3 minor version in a version string; 99 for a newer major, null when unknown. */
export function pythonMinor(version: string | null | undefined): number | null {
  if (!version) return null;
  const m = /^\s*(?:Python\s+)?(\d+)\.(\d+)/i.exec(version);
  if (!m) return null;
  const major = Number(m[1]);
  if (major > 3) return 99;
  return major === 3 ? Number(m[2]) : null;
}

function interpreterMinor(python: string): Promise<number | null> {
  return cached(`python:${python}`, async () => {
    const sdk = await call(commands.sdkPythonInterpreter(python)).catch(() => null);
    return pythonMinor(sdk?.version);
  });
}

async function templatesSupported(doc: EditorDocContext, live: () => boolean): Promise<boolean> {
  const root = useProject.getState().project?.root;
  if (root) {
    const minor = await pyprojectMinor(root);
    if (!live()) return false;
    if (minor > 0) return minor >= 14;
  }
  if (!live()) return false;
  const python = await call(commands.sdkPythonEffective(doc.path)).catch(() => null);
  if (!live() || !python) return false;
  const minor = await interpreterMinor(python);
  return live() && minor !== null && minor >= 14;
}

export async function pythonTemplateStringIntentions(
  view: EditorView,
  signal: AbortSignal,
): Promise<ContributedIntention[]> {
  if (signal.aborted) return [];
  const state = view.state;
  const doc = docOf(view);
  const listed = conversionAt(view);
  if (!listed || !doc) return [];
  const live = () =>
    !signal.aborted && view.state.doc === state.doc && docOf(view)?.doc === doc.doc && docOf(view)?.path === doc.path;
  if (!(await templatesSupported(doc, live)) || !live()) return [];
  const current = conversionAt(view);
  if (!current) return [];
  const offset = view.state.selection.main.head;
  const fToT = current.direction === "fToT";
  return [
    {
      id: fToT ? "python.fStringToTString" : "python.tStringToFString",
      label: fToT ? tx`Convert f-string to t-string` : tx`Convert t-string to f-string`,
      icon: "bulb",
      run: () => {
        const nowDoc = docOf(view);
        if (nowDoc?.doc !== doc.doc || nowDoc?.path !== doc.path) return;
        const now = conversionAt(view, offset);
        if (!now || now.direction !== current.direction || now.from !== current.from || now.prefix !== current.prefix)
          return;
        view.dispatch({
          changes: {
            from: now.from,
            to: now.from + now.prefix.length,
            insert: now.replacement,
          },
          selection: view.state.selection,
          userEvent: "input",
        });
      },
    },
  ];
}
