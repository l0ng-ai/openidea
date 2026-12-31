/**
 * Go Change Signature support through gopls: gopls rewrites a function's declaration and
 * every call when `textDocument/rename` is sent to the `func` keyword with the new
 * function type (`func(path string) (T, error)`) as the new name. It supports reordering
 * and removing parameters; adding parameters, changing types or results are refused.
 *
 * This module finds the declaration and reads its header from the source.
 */
import type { SignatureParameter } from "@/bindings";

export interface GoDeclarationHeader {
  name: string;
  parameters: SignatureParameter[];
  /** Results as written after the parameter list: `(Result, error)`, `error`, or empty. */
  returnType: string;
  /** Whether the parameter list has comments; gopls keeps only some of those inside struct types. */
  hasComments: boolean;
}

const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const TYPE_KEYWORDS = new Set(["chan", "func", "interface", "map", "struct"]);

export function isGoIdentifier(name: string): boolean {
  return /^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(name);
}

function isIdentStart(ch: string): boolean {
  return ch === "_" || /[\p{L}]/u.test(ch);
}

function isIdentPart(ch: string): boolean {
  return ch === "_" || /[\p{L}\p{Nd}]/u.test(ch);
}

function readIdentifier(text: string, i: number): number {
  if (i >= text.length || !isIdentStart(text[i]!)) return -1;
  let j = i + 1;
  while (j < text.length && isIdentPart(text[j]!)) j++;
  return j;
}

function hasWord(text: string, i: number, word: string): boolean {
  if (!text.startsWith(word, i)) return false;
  const before = i > 0 ? text[i - 1]! : "";
  const after = text[i + word.length] ?? "";
  return !(before && isIdentPart(before)) && !(after && isIdentPart(after));
}

function skipTrivia(text: string, start: number): number {
  let i = start;
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (text.startsWith("//", i)) {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    return i;
  }
}

/** Skips spaces, tabs and single-line block comments; a newline ends a Go declaration. */
function skipInlineTrivia(text: string, start: number): number {
  let i = start;
  for (;;) {
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end < 0 || text.slice(i, end).includes("\n")) return i;
      i = end + 2;
      continue;
    }
    return i;
  }
}

function skipString(text: string, start: number): number {
  const quote = text[start]!;
  let i = start + 1;
  while (i < text.length) {
    if (quote !== "`" && text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i++;
  }
  return text.length;
}

/** Index after the bracket matching `text[start]`, or -1. */
function scanBalanced(text: string, start: number): number {
  if (!CLOSERS[text[start]!]) return -1;
  const stack: string[] = [];
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipString(text, i);
      continue;
    }
    if (text.startsWith("//", i)) {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (CLOSERS[ch]) {
      stack.push(CLOSERS[ch]!);
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (stack.pop() !== ch) return -1;
      i++;
      if (stack.length === 0) return i;
      continue;
    }
    i++;
  }
  return -1;
}

function splitTopLevel(text: string, separator: string): string[] {
  const items: string[] = [];
  const stack: string[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipString(text, i);
      continue;
    }
    if (text.startsWith("//", i)) {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (CLOSERS[ch]) {
      stack.push(CLOSERS[ch]!);
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      stack.pop();
      i++;
      continue;
    }
    if (ch === separator && stack.length === 0) {
      items.push(text.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  items.push(text.slice(start));
  return items;
}

/** `text` with every comment replaced by the space or line break Go reads it as. */
function withoutComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    let end = i + 1;
    if (ch === '"' || ch === "'" || ch === "`") end = skipString(text, i);
    else if (text.startsWith("//", i)) {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? text.length : nl;
      continue;
    } else if (text.startsWith("/*", i)) {
      const close = text.indexOf("*/", i + 2);
      end = close === -1 ? text.length : close + 2;
      out += text.slice(i, end).includes("\n") ? "\n" : " ";
      i = end;
      continue;
    }
    out += text.slice(i, end);
    i = end;
  }
  return out;
}

/** End index of one Go type starting at `start`, or -1. */
function scanType(text: string, start: number): number {
  let i = skipTrivia(text, start);
  if (i >= text.length) return -1;
  if (text.startsWith("...", i)) return scanType(text, i + 3);
  if (text[i] === "*") return scanType(text, i + 1);
  if (text[i] === "<" && text[i + 1] === "-") {
    i = skipTrivia(text, i + 2);
    if (!hasWord(text, i, "chan")) return -1;
    return scanType(text, i + 4);
  }
  if (hasWord(text, i, "chan")) {
    i = skipTrivia(text, i + 4);
    if (text[i] === "<" && text[i + 1] === "-") i = skipTrivia(text, i + 2);
    return scanType(text, i);
  }
  if (hasWord(text, i, "map")) {
    i = skipTrivia(text, i + 3);
    if (text[i] !== "[") return -1;
    const keyEnd = scanBalanced(text, i);
    return keyEnd < 0 ? -1 : scanType(text, keyEnd);
  }
  if (hasWord(text, i, "func")) {
    i = skipTrivia(text, i + 4);
    if (text[i] !== "(") return -1;
    let end = scanBalanced(text, i);
    if (end < 0) return -1;
    end = skipTrivia(text, end);
    if (text[end] === "(") {
      const resultsEnd = scanBalanced(text, end);
      return resultsEnd < 0 ? -1 : resultsEnd;
    }
    if (
      end < text.length &&
      text[end] !== "{" &&
      text[end] !== "}" &&
      text[end] !== ")" &&
      text[end] !== "," &&
      text[end] !== ";" &&
      text[end] !== "\n"
    ) {
      const resultEnd = scanType(text, end);
      if (resultEnd > end) return resultEnd;
    }
    return end;
  }
  if (hasWord(text, i, "struct") || hasWord(text, i, "interface")) {
    const length = text.startsWith("struct", i) ? 6 : 9;
    i = skipTrivia(text, i + length);
    if (text[i] !== "{") return -1;
    return scanBalanced(text, i);
  }
  if (text[i] === "[") {
    const end = scanBalanced(text, i);
    return end < 0 ? -1 : scanType(text, end);
  }
  if (text[i] === "(") {
    const end = scanBalanced(text, i);
    return end < 0 ? -1 : end;
  }
  const identEnd = readIdentifier(text, i);
  if (identEnd < 0) return -1;
  let end = identEnd;
  if (text[end] === ".") {
    const next = readIdentifier(text, end + 1);
    if (next > 0) end = next;
  }
  if (text[end] === "[") {
    const argsEnd = scanBalanced(text, end);
    if (argsEnd < 0) return -1;
    end = argsEnd;
  }
  return end;
}

type ParamPart = { name: string; type: string } | "pending" | "unnamed";

function paramPart(item: string): ParamPart | null {
  const trimmed = item.trim();
  if (!trimmed) return null;
  const end = readIdentifier(trimmed, 0);
  if (end < 0) return "unnamed";
  const head = trimmed.slice(0, end);
  if (TYPE_KEYWORDS.has(head)) return "unnamed";
  const rest = trimmed.slice(end);
  if (!rest) return "pending";
  if (!/^\s/.test(rest)) return "unnamed";
  const type = rest.trim();
  return type ? { name: head, type } : "pending";
}

/** Parameter rows of a Go parameter list, with blank names numbered like gopls does. */
export function parseGoParameters(paramsText: string): SignatureParameter[] | null {
  const items = splitTopLevel(withoutComments(paramsText), ",").map((item) => item.trim());
  while (items.length && items[items.length - 1] === "") items.pop();
  if (!items.length) return [];
  if (items.some((item) => !item)) return null;
  const parts = items.map(paramPart);
  if (parts.some((part) => part === null)) return null;
  const named = parts.some((part) => typeof part === "object");
  const rows: { name: string; type: string }[] = [];
  if (!named) {
    for (const item of items) rows.push({ name: "", type: item });
  } else {
    const pending: string[] = [];
    for (let i = 0; i < items.length; i++) {
      const part = parts[i]!;
      if (part === "unnamed") return null;
      if (part === "pending") {
        pending.push(items[i]!);
        continue;
      }
      for (const name of pending) rows.push({ name, type: part.type });
      pending.length = 0;
      rows.push(part);
    }
    if (pending.length) return null;
  }
  const used = new Set(rows.map((row) => row.name).filter((name) => name && name !== "_"));
  let blank = 0;
  return rows.map((row, index) => {
    let name = row.name;
    if (!name || name === "_") {
      do name = `_${blank++}`;
      while (used.has(name));
      used.add(name);
    }
    return { type: row.type, name, defaultValue: "", originalIndex: index };
  });
}

/** Reads the function declaration starting at `funcOffset`. */
export function parseGoDeclarationHeader(text: string, funcOffset: number): GoDeclarationHeader | null {
  if (!hasWord(text, funcOffset, "func")) return null;
  let i = skipTrivia(text, funcOffset + 4);
  if (text[i] === "(") {
    const receiverEnd = scanBalanced(text, i);
    if (receiverEnd < 0) return null;
    i = skipTrivia(text, receiverEnd);
  }
  const nameEnd = readIdentifier(text, i);
  if (nameEnd < 0) return null;
  const name = text.slice(i, nameEnd);
  i = skipTrivia(text, nameEnd);
  if (text[i] === "[") {
    const typeParamsEnd = scanBalanced(text, i);
    if (typeParamsEnd < 0) return null;
    i = skipTrivia(text, typeParamsEnd);
  }
  if (text[i] !== "(") return null;
  const paramsEnd = scanBalanced(text, i);
  if (paramsEnd < 0) return null;
  const paramsText = text.slice(i + 1, paramsEnd - 1);
  const parameters = parseGoParameters(paramsText);
  if (!parameters) return null;
  i = skipInlineTrivia(text, paramsEnd);
  let returnType = "";
  if (i < text.length && !/[{;\r\n]/.test(text[i]!) && !text.startsWith("//", i)) {
    if (text[i] === "(") {
      const resultsEnd = scanBalanced(text, i);
      if (resultsEnd < 0) return null;
      returnType = text.slice(i, resultsEnd).trim();
    } else {
      const resultEnd = scanType(text, i);
      if (resultEnd <= i) return null;
      returnType = text.slice(i, resultEnd).trim();
    }
  }
  return { name, parameters, returnType, hasComments: withoutComments(paramsText) !== paramsText };
}

/** Offset of the `func` keyword before a declared function name, or null. */
export function goFuncKeywordBefore(text: string, nameOffset: number): number | null {
  let i = nameOffset;
  while (i > 0 && /\s/.test(text[i - 1]!)) i--;
  if (text[i - 1] === ")") {
    let depth = 0;
    let j = i - 1;
    for (; j >= 0; j--) {
      const ch = text[j]!;
      if (ch === ")") depth++;
      else if (ch === "(") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0 || j < 0) return null;
    i = j;
    while (i > 0 && /\s/.test(text[i - 1]!)) i--;
  }
  if (i >= 4 && text.slice(i - 4, i) === "func") {
    const before = i > 4 ? text[i - 5]! : "";
    if (!before || !isIdentPart(before)) return i - 4;
  }
  return null;
}

/** Offset of the `func` keyword when the caret is on it or on the declared function's name. */
export function goDeclarationAtCaret(text: string, offset: number): number | null {
  for (let start = Math.max(0, offset - 4); start <= Math.min(offset, text.length - 4); start++) {
    if (text.slice(start, start + 4) !== "func") continue;
    const before = start > 0 ? text[start - 1]! : "";
    const after = text[start + 4] ?? "";
    if ((before && isIdentPart(before)) || (after && isIdentPart(after))) continue;
    if (offset >= start && offset <= start + 4) return start;
  }
  let start = offset;
  let end = offset;
  while (start > 0 && isIdentPart(text[start - 1]!)) start--;
  while (end < text.length && isIdentPart(text[end]!)) end++;
  if (end === start) return null;
  return goFuncKeywordBefore(text, start);
}

/** The new function type gopls expects as the new name of a rename on `func`. */
export function goNewSignature(parameters: readonly SignatureParameter[], returnType: string): string {
  const params = parameters.map((p) => `${p.name} ${p.type}`.trim()).join(", ");
  const results = returnType.trim();
  return `func(${params})${results ? ` ${results}` : ""}`;
}
