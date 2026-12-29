/**
 * PyCharm's "Dictionary contains duplicate keys" inspection (`PyDictDuplicateKeysInspection`):
 * a dictionary literal or `dict(...)` call that lists the same statically known key more than
 * once. Syntax only: string and number literals are normalised by value, simple names and
 * attribute chains are compared by their source text, and other key expressions are skipped.
 * Alt+Enter removes a duplicate entry from a dictionary literal.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  inspectionControlProviders,
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { inspectionsAt } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  inspectionProfile,
  PYTHON_DUPLICATE_DICT_KEYS_INSPECTION,
  PYTHON_DUPLICATE_DICT_KEYS_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { collectBindings } from "./pythonShadowingBuiltins";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxInspection,
  pythonSyntaxExtensions,
} from "./pythonSyntaxRunner";

const PYTHON_SOURCE = "Python";

export interface DuplicateDictKeyChange {
  from: number;
  to: number;
}

export interface DuplicateDictKeyFinding {
  /** The key expression node. */
  from: number;
  to: number;
  /** The unquoted key value shown in the message. */
  key: string;
  /** Edits removing the entry from a dictionary literal, or null when there is no safe fix. */
  changes: DuplicateDictKeyChange[] | null;
}

interface KeyInfo {
  /** Identity used to group duplicate keys, separate for strings, bytes, numbers and references. */
  canonical: string;
  /** The unquoted key value shown in the message. */
  display: string;
}

interface KeyOccurrence {
  from: number;
  to: number;
  key: KeyInfo;
  changes: DuplicateDictKeyChange[] | null;
}

interface DictEntry {
  keyNode: SyntaxNode;
  valueNode: SyntaxNode;
  precedingComma: SyntaxNode | null;
  followingComma: SyntaxNode | null;
}

function rawChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  return rawChildren(node).filter((child) => child.name !== "Comment");
}

function hasError(node: SyntaxNode): boolean {
  if (node.type.isError) return true;
  let error = false;
  node.cursor().iterate((n) => {
    if (n.type.isError) error = true;
    return !error;
  });
  return error;
}

function hasComment(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "Comment") {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

/** The nodes between the opening and closing brackets of `node`, or null when they are missing. */
function bracketed(node: SyntaxNode, open: string, close: string, doc: Text): SyntaxNode[] | null {
  const first = node.firstChild;
  const last = node.lastChild;
  if (!first || !last || first.from >= last.from) return null;
  if (doc.sliceString(first.from, first.to) !== open || doc.sliceString(last.from, last.to) !== close) return null;
  const out: SyntaxNode[] = [];
  for (let child = first.nextSibling; child && child.from < last.from; child = child.nextSibling) out.push(child);
  return out;
}

/** The content of a parenthesized expression, or null when it is not a single parenthesized node. */
function unwrapParentheses(node: SyntaxNode, doc: Text): SyntaxNode | null {
  let current = node;
  while (current.name === "ParenthesizedExpression") {
    if (hasError(current)) return null;
    const inner = bracketed(current, "(", ")", doc);
    if (!inner) return null;
    const meaningful = inner.filter((child) => child.name !== "Comment");
    if (meaningful.length !== 1) return null;
    current = meaningful[0]!;
  }
  return current;
}

// --- string literals -------------------------------------------------------

interface DecodedString {
  kind: "str" | "bytes";
  /** Decoded text; for bytes each character code is one byte (0..255). */
  value: string;
}

type StringPrefix = { raw: boolean; bytes: boolean; format: boolean };

const STRING_PREFIXES: Record<string, StringPrefix> = {
  "": { raw: false, bytes: false, format: false },
  r: { raw: true, bytes: false, format: false },
  u: { raw: false, bytes: false, format: false },
  b: { raw: false, bytes: true, format: false },
  f: { raw: false, bytes: false, format: true },
  rb: { raw: true, bytes: true, format: false },
  br: { raw: true, bytes: true, format: false },
  rf: { raw: true, bytes: false, format: true },
  fr: { raw: true, bytes: false, format: true },
};

const SIMPLE_ESCAPES: Record<string, number> = {
  "\\": 92,
  "'": 39,
  '"': 34,
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
};

function hexValue(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

/** Decodes a Python string or bytes literal to its value, or null when it cannot be decoded reliably. */
function parseStringLiteral(text: string): DecodedString | null {
  const letters = /^[A-Za-z]*/.exec(text)![0];
  const prefix = STRING_PREFIXES[letters.toLowerCase()];
  if (!prefix) return null;
  const rest = text.slice(letters.length);
  let delimiter = "";
  if (rest.startsWith('"""') || rest.startsWith("'''")) delimiter = rest.slice(0, 3);
  else if (rest.startsWith('"') || rest.startsWith("'")) delimiter = rest.slice(0, 1);
  else return null;
  if (rest.length < delimiter.length * 2 || !rest.endsWith(delimiter)) return null;
  const triple = delimiter.length === 3;
  const body = rest.slice(delimiter.length, rest.length - delimiter.length).replace(/\r\n?/g, "\n");
  const kind: "str" | "bytes" = prefix.bytes ? "bytes" : "str";

  if (prefix.raw) {
    if (prefix.format) {
      let value = "";
      for (let i = 0; i < body.length;) {
        const ch = body[i]!;
        if (ch === "{") {
          if (body[i + 1] !== "{") return null;
          value += "{";
          i += 2;
        } else if (ch === "}") {
          if (body[i + 1] !== "}") return null;
          value += "}";
          i += 2;
        } else if (ch === "\\") {
          value += "\\";
          i += 1;
          if (i < body.length) {
            value += body[i]!;
            i += 1;
          }
        } else {
          value += ch;
          i += 1;
        }
      }
      if (kind === "bytes" && [...value].some((ch) => ch.charCodeAt(0) > 127)) return null;
      return { kind, value };
    }
    if (kind === "bytes" && [...body].some((ch) => ch.charCodeAt(0) > 127)) return null;
    return { kind, value: body };
  }

  let out = "";
  const appendChar = (ch: string): boolean => {
    if (kind === "bytes") {
      if (ch.length !== 1) return false;
      const code = ch.charCodeAt(0);
      if (code > 255) return false;
    }
    out += ch;
    return true;
  };
  const appendCode = (code: number): boolean => {
    if (code < 0 || code > 0x10ffff) return false;
    if (kind === "bytes") return code <= 255 && appendChar(String.fromCharCode(code));
    if (code <= 0xffff) return appendChar(String.fromCharCode(code));
    return appendChar(String.fromCodePoint(code));
  };

  for (let i = 0; i < body.length;) {
    const ch = body[i]!;
    if (ch === "\\") {
      i += 1;
      if (i >= body.length) return null;
      const esc = body[i]!;
      if (esc === "\n") {
        i += 1;
        continue;
      }
      const simple = SIMPLE_ESCAPES[esc];
      if (simple !== undefined) {
        if (!appendCode(simple)) return null;
        i += 1;
        continue;
      }
      if (esc >= "0" && esc <= "7") {
        let digits = esc;
        let j = i + 1;
        while (j < body.length && digits.length < 3 && body[j]! >= "0" && body[j]! <= "7") {
          digits += body[j]!;
          j += 1;
        }
        const code = parseInt(digits, 8);
        if (kind === "bytes" && code > 255) return null;
        if (!appendCode(code)) return null;
        i = j;
        continue;
      }
      if (esc === "x") {
        if (i + 2 >= body.length) return null;
        const high = hexValue(body[i + 1]!);
        const low = hexValue(body[i + 2]!);
        if (high < 0 || low < 0) return null;
        if (!appendCode(high * 16 + low)) return null;
        i += 3;
        continue;
      }
      if (kind === "str" && (esc === "u" || esc === "U")) {
        const length = esc === "u" ? 4 : 8;
        if (i + length >= body.length) return null;
        let code = 0;
        for (let k = 1; k <= length; k++) {
          const digit = hexValue(body[i + k]!);
          if (digit < 0) return null;
          code = code * 16 + digit;
        }
        if (!appendCode(code)) return null;
        i += 1 + length;
        continue;
      }
      // `\N{...}` needs a Unicode name table; bytes literals keep `\u`, `\U` and `\N` as written.
      if (kind === "str" && esc === "N") return null;
      if (!appendChar("\\") || !appendChar(esc)) return null;
      i += 1;
      continue;
    }
    if (prefix.format) {
      if (ch === "{") {
        if (body[i + 1] !== "{") return null;
        if (!appendChar("{")) return null;
        i += 2;
        continue;
      }
      if (ch === "}") {
        if (body[i + 1] !== "}") return null;
        if (!appendChar("}")) return null;
        i += 2;
        continue;
      }
    }
    if (!triple && (ch === "\n" || ch === "\r")) return null;
    if (kind === "bytes" && ch.charCodeAt(0) > 127) return null;
    if (!appendChar(ch)) return null;
    i += 1;
  }
  return { kind, value: out };
}

function decodeStringNode(node: SyntaxNode, doc: Text): DecodedString | null {
  if (node.name === "ContinuedString") {
    const parts = rawChildren(node);
    if (!parts.length) return null;
    let kind: "str" | "bytes" | null = null;
    let value = "";
    for (const part of parts) {
      if (part.name !== "String" && part.name !== "FormatString") return null;
      if (part.name === "FormatString" && part.firstChild) return null;
      const decoded = parseStringLiteral(doc.sliceString(part.from, part.to));
      if (!decoded) return null;
      if (kind && decoded.kind !== kind) return null;
      kind = decoded.kind;
      value += decoded.value;
    }
    return kind ? { kind, value } : null;
  }
  if (node.name === "FormatString" && node.firstChild) return null;
  return parseStringLiteral(doc.sliceString(node.from, node.to));
}

function normalizeString(node: SyntaxNode, doc: Text): KeyInfo | null {
  const decoded = decodeStringNode(node, doc);
  if (!decoded) return null;
  const namespace = decoded.kind === "bytes" ? "b:" : "s:";
  return { canonical: namespace + decoded.value, display: decoded.value };
}

// --- numeric literals ------------------------------------------------------

type RealValue = { kind: "int"; value: bigint } | { kind: "float"; value: number };
type NumericValue = { kind: "real"; value: RealValue } | { kind: "complex"; real: number; imag: number };

const FLOAT_LITERAL = /^(?:(?:[0-9]+\.[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|[0-9]+[eE][+-]?[0-9]+)$/;

const isDecimalDigit = (ch: string) => ch >= "0" && ch <= "9";
const isHexDigit = (ch: string) => isDecimalDigit(ch) || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
const isOctDigit = (ch: string) => ch >= "0" && ch <= "7";
const isBinDigit = (ch: string) => ch === "0" || ch === "1";

function validUnderscores(text: string, isDigit: (ch: string) => boolean): boolean {
  if (!text.length || text.startsWith("_") || text.endsWith("_")) return false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "_") continue;
    const previous = text[i - 1];
    const next = text[i + 1];
    if (!previous || !next || previous === "_" || next === "_") return false;
    if (!isDigit(previous) || !isDigit(next)) return false;
  }
  return true;
}

function parseBasedInteger(text: string, radix: number, isDigit: (ch: string) => boolean): RealValue | null {
  let rest = text.slice(2);
  if (rest.startsWith("_")) rest = rest.slice(1);
  if (!rest || !validUnderscores(rest, isDigit)) return null;
  const clean = rest.replace(/_/g, "");
  if (!clean || ![...clean].every(isDigit)) return null;
  const prefix = radix === 16 ? "0x" : radix === 8 ? "0o" : "0b";
  return { kind: "int", value: BigInt(prefix + clean) };
}

function parseRealNumber(text: string): RealValue | null {
  if (text.startsWith("0x") || text.startsWith("0X")) return parseBasedInteger(text, 16, isHexDigit);
  if (text.startsWith("0o") || text.startsWith("0O")) return parseBasedInteger(text, 8, isOctDigit);
  if (text.startsWith("0b") || text.startsWith("0B")) return parseBasedInteger(text, 2, isBinDigit);
  if (!validUnderscores(text, isDecimalDigit)) return null;
  const clean = text.replace(/_/g, "");
  if (/^[0-9]+$/.test(clean)) {
    if (clean.length > 1 && clean.startsWith("0")) return null;
    return { kind: "int", value: BigInt(clean) };
  }
  if (!FLOAT_LITERAL.test(clean)) return null;
  const value = Number(clean);
  if (Number.isNaN(value)) return null;
  return { kind: "float", value };
}

function parseNumberText(text: string): NumericValue | null {
  if (text.endsWith("j") || text.endsWith("J")) {
    const base = text.slice(0, -1);
    if (!base || !validUnderscores(base, isDecimalDigit)) return null;
    const clean = base.replace(/_/g, "");
    if (/^[0-9]+$/.test(clean)) {
      if (clean.length > 1 && clean.startsWith("0")) return null;
    } else if (!FLOAT_LITERAL.test(clean)) {
      return null;
    }
    const imag = Number(clean);
    if (!Number.isFinite(imag)) return null;
    return { kind: "complex", real: 0, imag };
  }
  const real = parseRealNumber(text);
  return real ? { kind: "real", value: real } : null;
}

function canonicalFloat(value: number): string {
  if (value === Infinity) return "inf";
  if (value === -Infinity) return "-inf";
  if (Number.isNaN(value)) return "nan";
  if (value === 0) return "0";
  if (Number.isInteger(value)) return BigInt(value).toString();
  return String(value);
}

function canonicalReal(value: RealValue): string {
  return value.kind === "int" ? value.value.toString() : canonicalFloat(value.value);
}

function negateNumeric(value: NumericValue): NumericValue {
  if (value.kind === "complex") return { kind: "complex", real: -value.real, imag: -value.imag };
  if (value.value.kind === "int") return { kind: "real", value: { kind: "int", value: -value.value.value } };
  return { kind: "real", value: { kind: "float", value: -value.value.value } };
}

function realDoubleFromNode(node: SyntaxNode, doc: Text): number | null {
  const value = numericFromNode(node, doc);
  if (!value || value.kind !== "real") return null;
  const number = value.value.kind === "int" ? Number(value.value.value) : value.value.value;
  return Number.isFinite(number) ? number : null;
}

function imaginaryFromNode(node: SyntaxNode, doc: Text): number | null {
  if (node.name === "Number") {
    const value = parseNumberText(doc.sliceString(node.from, node.to));
    return value && value.kind === "complex" ? value.imag : null;
  }
  if (node.name === "UnaryExpression") {
    if (hasError(node) || hasComment(node)) return null;
    const parts = childrenOf(node);
    if (parts.length !== 2 || parts[0]!.name !== "ArithOp") return null;
    const op = doc.sliceString(parts[0]!.from, parts[0]!.to);
    if (op !== "+" && op !== "-") return null;
    const inner = imaginaryFromNode(parts[1]!, doc);
    if (inner === null) return null;
    return op === "-" ? -inner : inner;
  }
  return null;
}

function numericFromNode(node: SyntaxNode, doc: Text): NumericValue | null {
  if (node.name === "Number") return parseNumberText(doc.sliceString(node.from, node.to));
  if (node.name === "UnaryExpression") {
    if (hasError(node) || hasComment(node)) return null;
    const parts = childrenOf(node);
    if (parts.length !== 2 || parts[0]!.name !== "ArithOp") return null;
    const op = doc.sliceString(parts[0]!.from, parts[0]!.to);
    if (op !== "+" && op !== "-") return null;
    const inner = numericFromNode(parts[1]!, doc);
    if (!inner) return null;
    return op === "-" ? negateNumeric(inner) : inner;
  }
  if (node.name === "BinaryExpression") {
    if (hasError(node) || hasComment(node)) return null;
    const parts = childrenOf(node);
    if (parts.length !== 3 || parts[1]!.name !== "ArithOp") return null;
    const op = doc.sliceString(parts[1]!.from, parts[1]!.to);
    if (op !== "+" && op !== "-") return null;
    const real = realDoubleFromNode(parts[0]!, doc);
    if (real === null) return null;
    const imag = imaginaryFromNode(parts[2]!, doc);
    if (imag === null) return null;
    return { kind: "complex", real, imag: op === "-" ? -imag : imag };
  }
  return null;
}

function normalizeNumber(node: SyntaxNode, doc: Text): KeyInfo | null {
  const value = numericFromNode(node, doc);
  if (!value) return null;
  if (value.kind === "real") {
    const text = canonicalReal(value.value);
    return { canonical: `n:${text}`, display: text };
  }
  if (value.imag === 0) {
    const text = canonicalFloat(value.real);
    return { canonical: `n:${text}`, display: text };
  }
  const real = canonicalFloat(value.real);
  const imag = canonicalFloat(value.imag);
  const text = real === "0" ? `${imag}j` : `${real}${imag.startsWith("-") ? "" : "+"}${imag}j`;
  return { canonical: `n:${text}`, display: text };
}

// --- other keys ------------------------------------------------------------

function isPlainReference(node: SyntaxNode): boolean {
  if (node.name === "VariableName") return !hasError(node);
  if (node.name !== "MemberExpression" || hasError(node) || hasComment(node)) return false;
  const parts = childrenOf(node);
  if (parts.length !== 3) return false;
  return parts[1]!.name === "." && parts[2]!.name === "PropertyName" && isPlainReference(parts[0]!);
}

/** The normalised key of a dictionary key expression, or null when it is not statically known. */
function normalizeKey(node: SyntaxNode, doc: Text): KeyInfo | null {
  if (hasError(node)) return null;
  switch (node.name) {
    case "String":
    case "FormatString":
    case "ContinuedString":
      return normalizeString(node, doc);
    case "Number":
    case "UnaryExpression":
    case "BinaryExpression":
      return normalizeNumber(node, doc);
    case "Boolean": {
      const text = doc.sliceString(node.from, node.to);
      if (text !== "True" && text !== "False") return null;
      return { canonical: `lit:${text}`, display: text };
    }
    case "None": {
      if (doc.sliceString(node.from, node.to) !== "None") return null;
      return { canonical: "lit:None", display: "None" };
    }
    case "VariableName":
    case "MemberExpression": {
      if (!isPlainReference(node)) return null;
      const text = doc.sliceString(node.from, node.to);
      return { canonical: `ref:${text}`, display: text };
    }
    default:
      return null;
  }
}

// --- dictionary literals ---------------------------------------------------

function lineBreakEnd(doc: Text, lineEnd: number): number {
  if (lineEnd >= doc.length) return lineEnd;
  const next = doc.sliceString(lineEnd, Math.min(doc.length, lineEnd + 2));
  if (next.startsWith("\r\n")) return lineEnd + 2;
  if (next.startsWith("\n") || next.startsWith("\r")) return lineEnd + 1;
  return lineEnd;
}

function commentRanges(node: SyntaxNode): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  node.cursor().iterate((n) => {
    if (n.name === "Comment") out.push({ from: n.from, to: n.to });
  });
  return out;
}

function removalChanges(
  doc: Text,
  entry: DictEntry,
  comments: readonly { from: number; to: number }[],
): DuplicateDictKeyChange[] | null {
  if (hasError(entry.keyNode) || hasError(entry.valueNode)) return null;
  const entryFrom = entry.keyNode.from;
  const entryTo = entry.valueNode.to;
  const keyLine = doc.lineAt(entryFrom);
  const endLine = doc.lineAt(entryTo);
  if (keyLine.number !== endLine.number) return null;
  if (hasComment(entry.keyNode) || hasComment(entry.valueNode)) return null;
  if (comments.some((comment) => comment.from < keyLine.to && comment.to > keyLine.from)) return null;
  const prefix = doc.sliceString(keyLine.from, entryFrom);
  const suffix = doc.sliceString(entryTo, keyLine.to);
  let changes: DuplicateDictKeyChange[];

  if (entry.followingComma) {
    const comma = entry.followingComma;
    if (doc.lineAt(comma.from).number !== keyLine.number || comma.to > keyLine.to) return null;
    const between = doc.sliceString(entryTo, comma.from);
    if (between.trim() !== "" || between.includes("\n") || between.includes("\r")) return null;
    const afterComma = doc.sliceString(comma.to, keyLine.to);
    if (/^[ \t]*$/.test(prefix) && /^[ \t]*$/.test(afterComma)) {
      changes = [{ from: keyLine.from, to: lineBreakEnd(doc, keyLine.to) }];
    } else {
      let end = comma.to;
      while (end < keyLine.to) {
        const ch = doc.sliceString(end, end + 1);
        if (ch !== " " && ch !== "\t") break;
        end += 1;
      }
      changes = [{ from: entryFrom, to: end }];
    }
  } else {
    const comma = entry.precedingComma;
    if (!comma) return null;
    if (/^[ \t]*$/.test(prefix) && /^[ \t]*$/.test(suffix)) {
      changes = [
        { from: comma.from, to: comma.to },
        { from: keyLine.from, to: lineBreakEnd(doc, keyLine.to) },
      ].sort((a, b) => a.from - b.from);
    } else {
      changes = [{ from: comma.from, to: entryTo }];
    }
  }

  for (const change of changes) {
    if (change.from >= change.to) return null;
    if (comments.some((comment) => comment.from < change.to && comment.to > change.from)) return null;
  }
  return changes;
}

function parseDictEntry(segment: readonly SyntaxNode[], doc: Text): DictEntry | null {
  const meaningful = segment.filter((child) => child.name !== "Comment");
  if (meaningful.length !== 3) return null;
  const [keyNode, colon, valueNode] = meaningful;
  if (!keyNode || !colon || !valueNode || colon.name !== ":") return null;
  if (hasError(keyNode) || hasError(valueNode)) return null;
  if (!normalizeKey(keyNode, doc)) return null;
  return { keyNode, valueNode, precedingComma: null, followingComma: null };
}

function dictionaryLiteralOccurrences(node: SyntaxNode, doc: Text): KeyOccurrence[] {
  const all = rawChildren(node);
  if (all.length < 2) return [];
  if (doc.sliceString(all[0]!.from, all[0]!.to) !== "{") return [];
  if (doc.sliceString(all[all.length - 1]!.from, all[all.length - 1]!.to) !== "}") return [];
  const comments = commentRanges(node);
  const entries: DictEntry[] = [];
  let segment: SyntaxNode[] = [];
  let precedingComma: SyntaxNode | null = null;
  const flush = (followingComma: SyntaxNode | null) => {
    if (segment.length) {
      const entry = parseDictEntry(segment, doc);
      if (entry) {
        entry.precedingComma = precedingComma;
        entry.followingComma = followingComma;
        entries.push(entry);
      }
    }
    segment = [];
  };
  for (let i = 1; i < all.length - 1; i++) {
    const child = all[i]!;
    if (child.name === ",") {
      flush(child);
      precedingComma = child;
    } else {
      segment.push(child);
    }
  }
  flush(null);
  const out: KeyOccurrence[] = [];
  for (const entry of entries) {
    const key = normalizeKey(entry.keyNode, doc);
    if (!key) continue;
    out.push({
      from: entry.keyNode.from,
      to: entry.keyNode.to,
      key,
      changes: removalChanges(doc, entry, comments),
    });
  }
  return out;
}

// --- dict(...) calls -------------------------------------------------------

function importNames(statement: SyntaxNode, doc: Text): string[] {
  const children = childrenOf(statement);
  let importAt = -1;
  let fromImport = false;
  for (let i = 0; i < children.length; i++) {
    const text = doc.sliceString(children[i]!.from, children[i]!.to);
    if (text === "from") fromImport = true;
    else if (text === "import") {
      importAt = i;
      break;
    }
  }
  if (importAt < 0) return [];
  const segments: SyntaxNode[][] = [[]];
  for (let i = importAt + 1; i < children.length; i++) {
    const child = children[i]!;
    if (doc.sliceString(child.from, child.to) === ",") {
      segments.push([]);
      continue;
    }
    if (child.name === "Comment") continue;
    segments[segments.length - 1]!.push(child);
  }
  const out: string[] = [];
  for (const segment of segments) {
    if (!segment.length) continue;
    const asAt = segment.findIndex((child) => doc.sliceString(child.from, child.to) === "as");
    if (asAt >= 0) {
      const alias = segment.slice(asAt + 1).find((child) => child.name === "VariableName");
      if (alias) out.push(doc.sliceString(alias.from, alias.to));
      continue;
    }
    if (fromImport || segment.some((child) => child.name === "VariableName")) {
      const first = segment.find((child) => child.name === "VariableName");
      if (first) out.push(doc.sliceString(first.from, first.to));
    }
  }
  return out;
}

/** Names the file binds anywhere, including imports, so calls to them are not treated as builtins. */
function shadowedNames(tree: Tree, doc: Text): Set<string> {
  const names = new Set<string>();
  for (const binding of collectBindings(tree, doc)) names.add(binding.name);
  tree.iterate({
    enter: (ref) => {
      if (ref.name === "ImportStatement") {
        for (const name of importNames(ref.node, doc)) names.add(name);
      } else if (ref.name === "VariableName") {
        const parent = ref.node.parent?.name;
        if (parent === "CapturePattern" || parent === "TypeParam" || parent === "TypeDefinition")
          names.add(doc.sliceString(ref.from, ref.to));
      }
    },
  });
  return names;
}

/** The comma-separated expressions of a list or tuple literal, or null when it is not bracketed so. */
function literalElements(container: SyntaxNode, doc: Text): SyntaxNode[] | null {
  const open = container.name === "ArrayExpression" ? "[" : "(";
  const close = container.name === "ArrayExpression" ? "]" : ")";
  const inner = bracketed(container, open, close, doc);
  if (!inner) return null;
  const out: SyntaxNode[] = [];
  let segment: SyntaxNode[] = [];
  let malformed = false;
  const flush = () => {
    const meaningful = segment.filter((child) => child.name !== "Comment");
    if (meaningful.length === 1) out.push(meaningful[0]!);
    else if (meaningful.length > 1) malformed = true;
    segment = [];
  };
  for (const child of inner) {
    if (child.name === ",") flush();
    else segment.push(child);
  }
  flush();
  return malformed ? null : out;
}

function pairKey(node: SyntaxNode, doc: Text): KeyOccurrence | null {
  if (hasError(node)) return null;
  const tuple = unwrapParentheses(node, doc);
  if (!tuple || tuple.name !== "TupleExpression") return null;
  const elements = literalElements(tuple, doc);
  if (!elements || elements.length !== 2) return null;
  const keyNode = elements[0]!;
  const key = normalizeKey(keyNode, doc);
  if (!key) return null;
  return { from: keyNode.from, to: keyNode.to, key, changes: null };
}

function dictCallOccurrences(node: SyntaxNode, doc: Text): KeyOccurrence[] {
  if (hasError(node)) return [];
  const parts = childrenOf(node);
  if (parts.length !== 2) return [];
  const [callee, args] = parts;
  if (callee!.name !== "VariableName" || doc.sliceString(callee!.from, callee!.to) !== "dict") return [];
  if (args!.name !== "ArgList") return [];
  const inner = bracketed(args!, "(", ")", doc);
  if (!inner) return [];
  const segments: SyntaxNode[][] = [[]];
  for (const child of inner) {
    if (child.name === ",") segments.push([]);
    else if (child.name !== "Comment") segments[segments.length - 1]!.push(child);
  }
  const positional: (SyntaxNode | null)[] = [];
  const out: KeyOccurrence[] = [];
  for (const segment of segments) {
    if (!segment.length) continue;
    const first = segment[0]!;
    if (first.name === "*" || first.name === "**") {
      if (first.name === "*") positional.push(null);
      continue;
    }
    if (segment.length >= 2 && first.name === "VariableName" && segment[1]!.name === "AssignOp") {
      if (doc.sliceString(segment[1]!.from, segment[1]!.to) === "=") {
        const name = doc.sliceString(first.from, first.to);
        out.push({
          from: first.from,
          to: first.to,
          key: { canonical: `s:${name}`, display: name },
          changes: null,
        });
        continue;
      }
    }
    if (segment.length === 1) positional.push(first);
    else positional.push(null);
  }
  if (positional.length === 1 && positional[0]) {
    const container = unwrapParentheses(positional[0]!, doc);
    if (container && (container.name === "ArrayExpression" || container.name === "TupleExpression")) {
      const elements = literalElements(container, doc);
      if (elements) {
        for (const element of elements) {
          const occurrence = pairKey(element, doc);
          if (occurrence) out.push(occurrence);
        }
      }
    }
  }
  return out;
}

function collectOccurrences(occurrences: readonly KeyOccurrence[], out: DuplicateDictKeyFinding[]): void {
  const groups = new Map<string, KeyOccurrence[]>();
  for (const occurrence of occurrences) {
    const list = groups.get(occurrence.key.canonical);
    if (list) list.push(occurrence);
    else groups.set(occurrence.key.canonical, [occurrence]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const occurrence of group) {
      out.push({
        from: occurrence.from,
        to: occurrence.to,
        key: occurrence.key.display,
        changes: occurrence.changes,
      });
    }
  }
}

/** Duplicate keys of dictionary literals and `dict(...)` calls in `state`, in source order. */
export function duplicateDictKeyFindings(state: EditorState, tree?: Tree): DuplicateDictKeyFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const shadowed = shadowedNames(tree, doc);
  const out: DuplicateDictKeyFinding[] = [];
  tree.iterate({
    enter(ref) {
      const node = ref.node;
      if (node.name === "DictionaryExpression") {
        collectOccurrences(dictionaryLiteralOccurrences(node, doc), out);
        return;
      }
      if (node.name === "CallExpression" && !shadowed.has("dict")) {
        collectOccurrences(dictCallOccurrences(node, doc), out);
      }
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_DUPLICATE_DICT_KEYS_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_DUPLICATE_DICT_KEYS_INSPECTION);

function sameChanges(a: DuplicateDictKeyChange[] | null, b: DuplicateDictKeyChange[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((change, i) => change.from === b[i]!.from && change.to === b[i]!.to);
}

/** Reports duplicate dictionary keys in Python documents and removes a duplicate from `Alt+Enter`. */
export function pythonDuplicateDictKeysExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonDuplicateDictKeysInspection]);
}

export const pythonDuplicateDictKeysInspection = pythonSyntaxInspection<DuplicateDictKeyFinding>({
  producer: PYTHON_DUPLICATE_DICT_KEYS_PRODUCER,
  debugName: "pythonDuplicateDictKeys",
  isOn,
  find: (state, tree) => duplicateDictKeyFindings(state, tree),
  report: (doc: Text, findings: readonly DuplicateDictKeyFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: DuplicateDictKeyFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Dictionary contains duplicate keys \`${finding.key}\``,
        source: PYTHON_SOURCE,
        code: PYTHON_DUPLICATE_DICT_KEYS_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  keepFactsOnSchedule: true,
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_DUPLICATE_DICT_KEYS_INSPECTION);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<DuplicateDictKeyFinding>(view, PYTHON_DUPLICATE_DICT_KEYS_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const { doc } = current;
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        if (!finding.changes || !finding.changes.length) continue;
        if (from > finding.to || to < finding.from) continue;
        const pos = Math.max(finding.from, Math.min(finding.to, from));
        if (!reports(doc, pos)) continue;
        out.push({
          id: `python.duplicateDictKeys:${finding.from}:${finding.to}`,
          label: tx`Remove this key`,
          quickFix: true,
          run: () => {
            // The document or profile may have changed while the popup was open.
            if (view.state.readOnly || view.state.doc !== doc) return;
            const now = inspectionProfile();
            if (!isOn(now)) return;
            const still = duplicateDictKeyFindings(view.state).find(
              (f) =>
                f.from === finding.from &&
                f.to === finding.to &&
                f.key === finding.key &&
                sameChanges(f.changes, finding.changes),
            );
            if (!still || !still.changes || !reports(view.state.doc, still.from)) return;
            const changes = still.changes;
            view.dispatch({ changes, userEvent: "input" });
          },
        });
      }
      return out;
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_DUPLICATE_DICT_KEYS_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => fixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  },
});
