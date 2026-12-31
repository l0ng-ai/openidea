/**
 * PyCharm's "Convert triple-quoted string to single-quoted string" on the string at the caret:
 * the quotes drop to one character, multi-line strings split into adjacent strings joined with
 * newline escapes inside parentheses, and raw strings split into chunks with alternating quotes.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasError } from "./deMorgan";
import { isDocstring, templatePrefix } from "./quotes";

const STRINGS = new Set(["String", "FormatString"]);

interface PartInfo {
  node: SyntaxNode;
  prefix: string;
  quote: string;
  triple: boolean;
  contentFrom: number;
  content: string;
  raw: boolean;
  format: boolean;
  fields: SyntaxNode[];
}

export interface TripleQuotedConversion {
  from: number;
  to: number;
  insert: string;
}

/** The string or implicit concatenation at the caret, with nested field strings replaced by the outer f-string. */
function stringElement(tree: Tree, pos: number, side: 1 | -1): SyntaxNode | null {
  let nearest: SyntaxNode | null = null;
  for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
    if (STRINGS.has(node.name)) {
      nearest = node;
      break;
    }
  }
  if (!nearest) return null;
  let insideField = false;
  for (let node: SyntaxNode | null = nearest.parent; node; node = node.parent) {
    if (node.name === "FormatReplacement") {
      insideField = true;
      break;
    }
  }
  let element = nearest;
  if (insideField) {
    let outer: SyntaxNode | null = null;
    for (let node: SyntaxNode | null = nearest.parent; node; node = node.parent) {
      if (node.name === "FormatString") outer = node;
    }
    if (outer) element = outer;
  }
  return element.parent?.name === "ContinuedString" ? element.parent : element;
}

/** The prefix, quote, delimiters and content of a string part, or null when it can't be converted. */
function partInfo(state: EditorState, node: SyntaxNode): PartInfo | null {
  if (!STRINGS.has(node.name)) return null;
  const text = state.sliceDoc(node.from, node.to);
  const prefix = /^[A-Za-z]*/.exec(text)![0];
  const quote = text[prefix.length];
  if (quote !== "'" && quote !== '"') return null;
  const triple = text.startsWith(quote.repeat(3), prefix.length);
  const delimiter = triple ? 3 : 1;
  if (text.length < prefix.length + delimiter * 2 || !text.endsWith(quote.repeat(delimiter))) return null;
  const contentFrom = node.from + prefix.length + delimiter;
  const contentTo = node.to - delimiter;
  if (contentTo < contentFrom) return null;
  const format = node.name === "FormatString";
  const fields = format ? node.getChildren("FormatReplacement") : [];
  const raw = /r/i.test(prefix);
  // A raw f-string can't keep its replacement fields when the delimiter changes.
  if (format && raw && fields.length) return null;
  if (format && !raw) {
    for (const field of fields) {
      const fieldText = state.sliceDoc(field.from, field.to);
      // Fields are kept verbatim: a newline or the target quote inside would break the converted literal.
      if (/[\r\n]/.test(fieldText) || fieldText.includes(quote)) return null;
    }
  }
  return {
    node,
    prefix,
    quote,
    triple,
    contentFrom,
    content: state.sliceDoc(contentFrom, contentTo),
    raw,
    format,
    fields,
  };
}

function splitContent(content: string): { lines: string[]; lastLineExcluded: boolean } {
  const lines = content.split("\n");
  const lastLineExcluded = lines.length > 1 && lines[lines.length - 1] === "";
  if (lastLineExcluded) lines.pop();
  return { lines, lastLineExcluded };
}

/** `line` with a backslash before each target quote that isn't escaped already. */
function escapeTargetQuote(line: string, quote: string): string {
  let out = "";
  let backslashes = 0;
  for (const ch of line) {
    if (ch === "\\") {
      backslashes++;
      out += ch;
    } else if (ch === quote) {
      if (backslashes % 2 === 0) out += "\\";
      out += ch;
      backslashes = 0;
    } else {
      out += ch;
      backslashes = 0;
    }
  }
  return out;
}

/** The prefix for the non-raw `'\n'` separator next to a raw chunk: `br` -> `b`, `fr` -> `f`, `r` -> ``. */
const separatorPrefix = (prefix: string) => prefix.replace(/[rR]/g, "");

/** Whether `text` ends with an odd number of backslashes, which escapes a following quote or newline. */
function endsWithOddBackslashes(text: string): boolean {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i--) count++;
  return count % 2 === 1;
}

/** One raw line split into chunks whose delimiters avoid the quotes inside each chunk (PyCharm's algorithm). */
function splitRawLine(line: string, info: PartInfo): string | null {
  // A raw chunk cannot end in an odd number of backslashes: the closing quote would be escaped.
  if (endsWithOddBackslashes(line)) return null;
  let out = "";
  let chunkStart = 0;
  let firstChunk = true;
  let singleQuoteUsed = false;
  let doubleQuoteUsed = false;
  let backslashes = 0;
  for (let k = 0; k <= line.length; k++) {
    const ch = k < line.length ? line[k]! : "";
    if (ch === "\\") {
      backslashes++;
      continue;
    }
    // A quote escaped by an odd run of backslashes is part of the value, not a delimiter.
    const escaped = (ch === "'" || ch === '"') && backslashes % 2 === 1;
    backslashes = 0;
    if (escaped) continue;
    if (ch === "'") singleQuoteUsed = true;
    else if (ch === '"') doubleQuoteUsed = true;
    let chunkQuote: string;
    if (ch === "'" && doubleQuoteUsed) {
      chunkQuote = "'";
      doubleQuoteUsed = false;
    } else if (ch === '"' && singleQuoteUsed) {
      chunkQuote = '"';
      singleQuoteUsed = false;
    } else if (k === line.length) {
      if (doubleQuoteUsed) {
        chunkQuote = "'";
        doubleQuoteUsed = false;
      } else if (singleQuoteUsed) {
        chunkQuote = '"';
        singleQuoteUsed = false;
      } else {
        chunkQuote = info.quote;
      }
    } else {
      continue;
    }
    if (endsWithOddBackslashes(line.slice(chunkStart, k))) return null;
    if (!firstChunk) out += " ";
    out += `${info.prefix}${chunkQuote}${line.slice(chunkStart, k)}${chunkQuote}`;
    firstChunk = false;
    chunkStart = k;
  }
  return out;
}

function buildRawPart(info: PartInfo, inLastNode: boolean): string | null {
  const { lines, lastLineExcluded } = splitContent(info.content);
  let out = "";
  for (let j = 0; j < lines.length; j++) {
    const line = lines[j]!;
    const inLastLine = j === lines.length - 1;
    const chunks = splitRawLine(line, info);
    if (chunks === null) return null;
    out += chunks;
    if (!inLastLine || lastLineExcluded) {
      out += ` ${separatorPrefix(info.prefix)}${info.quote}\\n${info.quote}`;
    }
    if (!(inLastNode && inLastLine)) out += "\n";
  }
  return out;
}

function buildPlainPart(info: PartInfo, inLastNode: boolean): string {
  const { lines, lastLineExcluded } = splitContent(info.content);
  let out = "";
  for (let j = 0; j < lines.length; j++) {
    const line = lines[j]!;
    const inLastLine = j === lines.length - 1;
    const boundary = !inLastLine || lastLineExcluded;
    // A backslash before the line break joins the lines in Python; drop it and don't add "\n".
    const continued = boundary && endsWithOddBackslashes(line);
    const content = continued ? line.slice(0, -1) : line;
    const text = info.triple ? escapeTargetQuote(content, info.quote) : content;
    const newline = boundary && !continued;
    out += `${info.prefix}${info.quote}${text}${newline ? "\\n" : ""}${info.quote}`;
    if (!(inLastNode && inLastLine)) out += "\n";
  }
  return out;
}

function escapeLiteral(text: string, info: PartInfo): string {
  return info.triple ? escapeTargetQuote(text, info.quote) : text;
}

/** The literal text after the last replacement field on a line, used to spot backslash continuations. */
function trailingFormatLiteral(state: EditorState, info: PartInfo, lineStart: number, lineEnd: number): string {
  let at = lineStart;
  for (const field of info.fields) {
    if (field.from < lineStart || field.from >= lineEnd) continue;
    at = field.to;
  }
  return state.sliceDoc(at, lineEnd);
}

/** One line of a non-raw f-string, keeping replacement fields verbatim and escaping only the literal text. */
function buildFormatLine(state: EditorState, info: PartInfo, lineStart: number, lineEnd: number): string {
  let out = "";
  let at = lineStart;
  for (const field of info.fields) {
    if (field.from < lineStart || field.from >= lineEnd) continue;
    out += escapeLiteral(state.sliceDoc(at, field.from), info);
    out += state.sliceDoc(field.from, field.to);
    at = field.to;
  }
  return out + escapeLiteral(state.sliceDoc(at, lineEnd), info);
}

function buildFormatPart(state: EditorState, info: PartInfo, inLastNode: boolean): string {
  const { lines, lastLineExcluded } = splitContent(info.content);
  let out = "";
  let lineStart = info.contentFrom;
  for (let j = 0; j < lines.length; j++) {
    const line = lines[j]!;
    const inLastLine = j === lines.length - 1;
    const lineEnd = lineStart + line.length;
    const boundary = !inLastLine || lastLineExcluded;
    const continued = boundary && endsWithOddBackslashes(trailingFormatLiteral(state, info, lineStart, lineEnd));
    const text = buildFormatLine(state, info, lineStart, continued ? lineEnd - 1 : lineEnd);
    const newline = boundary && !continued;
    out += `${info.prefix}${info.quote}${text}${newline ? "\\n" : ""}${info.quote}`;
    if (!(inLastNode && inLastLine)) out += "\n";
    lineStart = lineEnd + 1;
  }
  return out;
}

function buildConversion(state: EditorState, infos: PartInfo[]): string | null {
  if (!infos.length) return null;
  let result = "";
  for (let i = 0; i < infos.length; i++) {
    const info = infos[i]!;
    const inLastNode = i === infos.length - 1;
    if (info.raw) {
      const part = buildRawPart(info, inLastNode);
      if (part === null) return null;
      result += part;
    } else if (info.format) result += buildFormatPart(state, info, inLastNode);
    else result += buildPlainPart(info, inLastNode);
  }
  return result;
}

/** Whether existing parentheses around `literal` already allow the generated multi-line expression. */
function canUnwrap(literal: SyntaxNode): boolean {
  const parent = literal.parent;
  if (!parent) return false;
  if (parent.name === "ParenthesizedExpression" || parent.name === "TupleExpression") return true;
  if (parent.name !== "ArgList") return false;
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.name === "(" || child.name === "Comment") continue;
    return child.from === literal.from && child.to === literal.to;
  }
  return false;
}

function convertElement(
  state: EditorState,
  tree: Tree,
  element: SyntaxNode,
  pos: number,
): TripleQuotedConversion | null {
  // The rest of a long file may not be parsed yet.
  if (element.to >= tree.length && tree.length < state.doc.length) return null;
  if (hasError(element)) return null;
  let parts: SyntaxNode[];
  if (element.name === "ContinuedString") {
    parts = [];
    for (let child = element.firstChild; child; child = child.nextSibling) {
      // Replacing the whole element would drop comments between the parts.
      if (!STRINGS.has(child.name)) return null;
      parts.push(child);
    }
    if (!parts.length) return null;
  } else if (STRINGS.has(element.name)) {
    parts = [element];
  } else {
    return null;
  }
  if (isDocstring(state, element)) return null;
  for (const part of parts) if (templatePrefix(state, part)) return null;
  const infos: PartInfo[] = [];
  for (const part of parts) {
    const info = partInfo(state, part);
    if (!info) return null;
    infos.push(info);
  }
  // The caret has to be inside a triple-quoted part, though all parts convert once it is.
  if (!infos.some((info) => info.triple && pos >= info.node.from && pos <= info.node.to)) return null;
  const body = buildConversion(state, infos);
  if (body === null) return null;
  let insert = body;
  if (body.includes("\n") && !canUnwrap(element)) insert = `(${body})`;
  return { from: element.from, to: element.to, insert };
}

/** The conversion of the triple-quoted literal at `pos`, or null when it isn't offered. */
export function tripleQuotedConversion(state: EditorState, pos: number): TripleQuotedConversion | null {
  const tree = syntaxTree(state);
  const seen = new Set<string>();
  for (const side of [1, -1] as const) {
    const element = stringElement(tree, pos, side);
    if (!element) continue;
    const key = `${element.from}:${element.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const conversion = convertElement(state, tree, element, pos);
    if (conversion) return conversion;
  }
  return null;
}

function conversionAt(view: EditorView): TripleQuotedConversion | null {
  const { state } = view;
  const selection = state.selection.main;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !selection.empty) return null;
  return tripleQuotedConversion(state, selection.head);
}

export function pythonTripleQuotedIntentions(view: EditorView): ContributedIntention[] {
  const listed = conversionAt(view);
  if (!listed) return [];
  return [
    {
      id: "python.tripleQuotedString",
      label: tx`Convert triple-quoted string to single-quoted string`,
      icon: "bulb",
      run: () => {
        // Recompute from the current state: the document or caret may have moved while the list was shown.
        const now = conversionAt(view);
        if (!now || now.from !== listed.from) return;
        view.dispatch({
          changes: { from: now.from, to: now.to, insert: now.insert },
          userEvent: "input",
          scrollIntoView: true,
        });
      },
    },
  ];
}
