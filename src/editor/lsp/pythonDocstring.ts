/**
 * Structured rendering of Python docstring sections (reStructuredText/Sphinx,
 * Google, NumPy and Epytext) and Sphinx roles for Quick Documentation.
 */
import type { MarkedExtension, Tokens } from "marked";
import { tx, useI18n } from "@/platform/i18n";
import { externalDocsMappings } from "@/platform/externalDocsSettings";
import { mathPlaceholder } from "./markdownMath";
import { resolvePythonExternalDoc } from "./semantic/python/externalDocs";

export type PythonDocstringFormat = "plain" | "rest" | "epytext" | "google" | "numpy";

const PYTHON_LANGUAGES = new Set(["python", "py", "python3"]);

export function isPythonLanguage(language: string | null | undefined): boolean {
  return !!language && PYTHON_LANGUAGES.has(language.trim().toLowerCase());
}

const MAX_DEPTH = 8;

function leadingSpaces(line: string): number {
  let n = 0;
  while (line[n] === " ") n++;
  return n;
}

/** A Markdown indented code block line: four spaces or a leading tab. */
function isIndentedCodeLine(line: string): boolean {
  return leadingSpaces(line) >= 4 || line.startsWith("\t");
}

function dedentLines(lines: readonly string[]): string[] {
  let min = Infinity;
  for (const line of lines) if (line.trim()) min = Math.min(min, leadingSpaces(line));
  if (!Number.isFinite(min) || min === 0) return lines.slice();
  return lines.map((line) => (line.trim() ? line.slice(min) : ""));
}

function trimBlankLines(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start]!.trim()) start++;
  while (end > start && !lines[end - 1]!.trim()) end--;
  return lines.slice(start, end);
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function codeSpan(raw: string): string {
  const value = raw.replace(/\r?\n/g, " ").trim();
  if (!value) return "";
  const runs = [...value.matchAll(/`+/g)].map((m) => m[0]!.length);
  const fence = "`".repeat(Math.max(1, ...runs.map((n) => n + 1)));
  const pad = value.startsWith("`") || value.endsWith("`") ? " " : "";
  return `${fence}${pad}${value}${pad}${fence}`;
}

function codeFenceLines(lines: readonly string[], language = ""): string[] {
  let longest = 0;
  for (const line of lines) {
    for (const match of line.matchAll(/`+/g)) longest = Math.max(longest, match[0]!.length);
  }
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`${fence}${language}`, ...lines, fence];
}

function sectionBlock(heading: string, content: readonly string[]): string[] {
  const clean = trimBlankLines(content);
  return clean.length ? [`#### ${heading}`, "", ...clean] : [`#### ${heading}`];
}

type Fence = { ch: string; len: number };

function openFence(line: string): Fence | null {
  const m = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  if (m[1]![0] === "`" && m[2]!.includes("`")) return null;
  return { ch: m[1]![0]!, len: m[1]!.length };
}

function closeFence(line: string, fence: Fence): boolean {
  const m = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && m[1]![0] === fence.ch && m[1]!.length >= fence.len;
}

function collectIndentedBlock(
  lines: readonly string[],
  start: number,
  baseIndent: number,
): { body: string[]; next: number } {
  let first = start;
  while (first < lines.length && !lines[first]!.trim()) first++;
  if (first >= lines.length || leadingSpaces(lines[first]!) <= baseIndent) return { body: [], next: start };
  let last = first;
  let minIndent = Infinity;
  let j = first;
  while (j < lines.length) {
    const line = lines[j]!;
    if (!line.trim()) {
      j++;
      continue;
    }
    const indent = leadingSpaces(line);
    if (indent <= baseIndent) break;
    minIndent = Math.min(minIndent, indent);
    last = j;
    j++;
  }
  const body = lines
    .slice(first, last + 1)
    .map((line) => (line.trim() ? line.slice(Math.min(minIndent, leadingSpaces(line))) : ""));
  return { body, next: j };
}

/* -------------------------------------------------------------------------- */
/* reStructuredText / Epytext field lists                                    */
/* -------------------------------------------------------------------------- */

const REST_FIELD = /^(\s*):([A-Za-z][A-Za-z0-9_-]*)(?:\s+([^:\s][^:]*?))?:\s*(.*)$/;
const EPYTEXT_FIELD = /^(\s*)@([A-Za-z][A-Za-z0-9_-]*)(?:\s+([^:\s][^:]*?))?:\s*(.*)$/;

const FIELD_NAMES = new Set([
  "param",
  "parameter",
  "arg",
  "argument",
  "key",
  "keyword",
  "kwarg",
  "kwparam",
  "type",
  "paramtype",
  "argtype",
  "vartype",
  "rtype",
  "returntype",
  "ivar",
  "var",
  "cvar",
  "attribute",
  "attr",
  "return",
  "returns",
  "retval",
  "yield",
  "yields",
  "ytype",
  "raise",
  "raises",
  "except",
  "exception",
  "note",
  "notes",
  "warn",
  "warning",
  "see",
  "seealso",
  "todo",
  "deprecated",
]);

type FieldStyle = "rest" | "epytext";

interface RawFieldLine {
  style: FieldStyle;
  name: string;
  arg: string;
  desc: string;
}

function parseFieldLine(line: string): RawFieldLine | null {
  if (startsWithSphinxRole(line)) return null;
  const rest = REST_FIELD.exec(line);
  if (rest) {
    const name = rest[2]!.toLowerCase();
    if (FIELD_NAMES.has(name)) return { style: "rest", name, arg: (rest[3] ?? "").trim(), desc: rest[4] ?? "" };
  }
  const epy = EPYTEXT_FIELD.exec(line);
  if (epy) {
    const name = epy[2]!.toLowerCase();
    if (FIELD_NAMES.has(name)) return { style: "epytext", name, arg: (epy[3] ?? "").trim(), desc: epy[4] ?? "" };
  }
  return null;
}

type FieldGroupKey =
  | "parameters"
  | "attributes"
  | "returns"
  | "yields"
  | "raises"
  | "note"
  | "warning"
  | "seealso"
  | "todo"
  | "deprecated";

interface FieldBlockEntry {
  name: string;
  arg: string;
  lines: string[];
}

interface RenderedItem {
  label: string;
  desc: string[];
}

interface FieldGroup {
  items: RenderedItem[];
}

function fieldHeading(key: FieldGroupKey): string {
  switch (key) {
    case "parameters":
      return tx("Parameters");
    case "attributes":
      return tx("Attributes");
    case "returns":
      return tx("Returns");
    case "yields":
      return tx("Yields");
    case "raises":
      return tx("Raises");
    case "note":
      return tx("Note");
    case "warning":
      return tx("Warning");
    case "seealso":
      return tx("See Also");
    case "todo":
      return tx("Todo");
    case "deprecated":
      return tx("Deprecated");
  }
}

function renderListItems(items: readonly RenderedItem[], depth: number): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const desc = trimBlankLines(transformNested(item.desc, depth));
    const first = item.label ? (desc.length ? `${item.label}: ${desc[0]!}` : item.label) : (desc[0] ?? "");
    lines.push(`- ${first}`.trimEnd());
    for (let i = 1; i < desc.length; i++) lines.push(desc[i]!.trim() ? `    ${desc[i]!}` : "");
  }
  return lines;
}

function renderProse(descs: readonly string[][], depth: number): string[] {
  const out: string[] = [];
  for (const desc of descs) {
    const clean = trimBlankLines(transformNested(trimBlankLines(desc), depth));
    if (!clean.length) continue;
    if (out.length) out.push("");
    out.push(...clean);
  }
  return out;
}

function combineDescs(descs: readonly string[][]): string[] {
  const out: string[] = [];
  for (const desc of descs) {
    const clean = trimBlankLines(desc);
    if (!clean.length) continue;
    if (out.length) out.push("");
    out.push(...clean);
  }
  return out;
}

const TYPE_FIELDS = new Set(["type", "paramtype", "argtype", "vartype", "rtype", "returntype", "ytype"]);

function fieldText(entry: FieldBlockEntry): string {
  return (
    entry.lines
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" ") || entry.arg
  );
}

function namedFieldLabel(arg: string, types: ReadonlyMap<string, string>): string {
  const trimmed = arg.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/\s+/);
  const last = parts[parts.length - 1]!;
  const inlineType = parts.slice(0, -1).join(" ");
  const hasInlineType = !!inlineType && !inlineType.endsWith(",") && /^\*{0,2}[\p{L}_][\p{L}\p{N}_]*$/u.test(last);
  const name = hasInlineType ? last : trimmed;
  const type = types.get(name) ?? (hasInlineType ? inlineType : "");
  return `${codeSpan(name)}${type ? ` (${codeSpan(type)})` : ""}`;
}

function fieldDesc(entry: FieldBlockEntry): string[] {
  const lines = trimBlankLines(entry.lines);
  if (lines.length) return lines;
  return entry.arg ? [entry.arg] : [];
}

function renderFieldGroups(entries: readonly FieldBlockEntry[], depth: number): string[] {
  const types = new Map<string, string>();
  let returnType = "";
  let yieldType = "";
  for (const entry of entries) {
    if (!TYPE_FIELDS.has(entry.name)) continue;
    if (entry.name === "type" || entry.name === "paramtype" || entry.name === "argtype" || entry.name === "vartype") {
      if (entry.arg) types.set(entry.arg.trim(), fieldText(entry));
    } else if (entry.name === "rtype" || entry.name === "returntype") {
      returnType = fieldText(entry);
    } else {
      yieldType = fieldText(entry);
    }
  }

  const groups = new Map<FieldGroupKey, FieldGroup>();
  const order: FieldGroupKey[] = [];
  const group = (key: FieldGroupKey): FieldGroup => {
    let found = groups.get(key);
    if (!found) {
      found = { items: [] };
      groups.set(key, found);
      order.push(key);
    }
    return found;
  };
  const returnDescs: string[][] = [];
  const yieldDescs: string[][] = [];

  for (const entry of entries) {
    if (TYPE_FIELDS.has(entry.name)) continue;
    switch (entry.name) {
      case "param":
      case "parameter":
      case "arg":
      case "argument":
      case "key":
      case "keyword":
      case "kwarg":
      case "kwparam": {
        group("parameters").items.push({ label: namedFieldLabel(entry.arg, types), desc: entry.lines });
        break;
      }
      case "ivar":
      case "var":
      case "cvar":
      case "attribute":
      case "attr": {
        group("attributes").items.push({ label: namedFieldLabel(entry.arg, types), desc: entry.lines });
        break;
      }
      case "return":
      case "returns":
      case "retval":
        group("returns");
        returnDescs.push(entry.lines);
        break;
      case "yield":
      case "yields":
        group("yields");
        yieldDescs.push(entry.lines);
        break;
      case "raise":
      case "raises":
      case "except":
      case "exception":
        group("raises").items.push({ label: entry.arg ? codeSpan(entry.arg) : "", desc: entry.lines });
        break;
      case "note":
      case "notes":
        group("note").items.push({ label: "", desc: fieldDesc(entry) });
        break;
      case "warn":
      case "warning":
        group("warning").items.push({ label: "", desc: fieldDesc(entry) });
        break;
      case "see":
      case "seealso":
        group("seealso").items.push({ label: "", desc: fieldDesc(entry) });
        break;
      case "todo":
        group("todo").items.push({ label: "", desc: fieldDesc(entry) });
        break;
      case "deprecated":
        group("deprecated").items.push({ label: "", desc: fieldDesc(entry) });
        break;
      default:
        break;
    }
  }

  if (returnDescs.length || returnType) {
    const target = group("returns");
    if (returnType) target.items.push({ label: codeSpan(returnType), desc: combineDescs(returnDescs) });
    else for (const desc of returnDescs) target.items.push({ label: "", desc });
  }
  if (yieldDescs.length || yieldType) {
    const target = group("yields");
    if (yieldType) target.items.push({ label: codeSpan(yieldType), desc: combineDescs(yieldDescs) });
    else for (const desc of yieldDescs) target.items.push({ label: "", desc });
  }

  const out: string[] = [];
  for (const key of order) {
    const found = groups.get(key)!;
    if (out.length) out.push("");
    out.push(`#### ${fieldHeading(key)}`);
    const list = found.items.some((item) => item.label);
    const content = list
      ? renderListItems(found.items, depth)
      : renderProse(
          found.items.map((item) => item.desc),
          depth,
        );
    if (content.length) out.push("", ...content);
  }
  return out;
}

function parseFieldBlock(lines: readonly string[], start: number, depth: number): MarkdownBlock | null {
  const first = parseFieldLine(lines[start]!);
  if (!first) return null;
  const indent = leadingSpaces(lines[start]!);
  const entries: FieldBlockEntry[] = [];
  let current = { name: first.name, arg: first.arg, first: first.desc, cont: [] as string[] };
  let blankRun = 0;
  let j = start + 1;
  const finish = () => {
    const cont = dedentLines(current.cont);
    const lines = trimBlankLines([current.first, ...cont]);
    entries.push({ name: current.name, arg: current.arg, lines: lines.length ? lines : [""] });
  };
  while (j < lines.length) {
    const line = lines[j]!;
    if (!line.trim()) {
      blankRun++;
      j++;
      continue;
    }
    const lineIndent = leadingSpaces(line);
    if (lineIndent === indent) {
      const nextField = parseFieldLine(line);
      if (nextField) {
        finish();
        current = { name: nextField.name, arg: nextField.arg, first: nextField.desc, cont: [] };
        blankRun = 0;
        j++;
        continue;
      }
    }
    if (lineIndent > indent) {
      for (let n = 0; n < blankRun; n++) current.cont.push("");
      blankRun = 0;
      current.cont.push(line);
      j++;
      continue;
    }
    break;
  }
  finish();
  const markdown = renderFieldGroups(entries, depth);
  return { markdown: markdown.length ? markdown : [...lines.slice(start, j)], next: j };
}

/* -------------------------------------------------------------------------- */
/* Google and NumPy sections                                                 */
/* -------------------------------------------------------------------------- */

interface ParsedSection {
  name: string;
  kind: "list" | "returns" | "prose" | "example";
  body: string[];
  next: number;
}

const GOOGLE_LIST = new Set([
  "args",
  "arguments",
  "params",
  "parameters",
  "keyword args",
  "keyword arguments",
  "other params",
  "other parameters",
  "attributes",
  "methods",
  "raises",
  "exceptions",
  "warns",
]);
const GOOGLE_RETURNS = new Set(["returns", "yields", "receives"]);
const GOOGLE_PROSE = new Set(["notes", "note", "see also", "warnings", "warning", "references", "todo"]);
const GOOGLE_EXAMPLES = new Set(["examples", "example"]);

function googleKind(key: string): ParsedSection["kind"] | null {
  if (GOOGLE_LIST.has(key)) return "list";
  if (GOOGLE_RETURNS.has(key)) return "returns";
  if (GOOGLE_EXAMPLES.has(key)) return "example";
  if (GOOGLE_PROSE.has(key)) return "prose";
  return null;
}

const GOOGLE_HEADER = /^(\s*)([A-Za-z][A-Za-z ]*?):\s*$/;

function googleHeaderAt(line: string | undefined): { name: string; kind: ParsedSection["kind"] } | null {
  if (!line) return null;
  const m = GOOGLE_HEADER.exec(line);
  if (!m) return null;
  const name = m[2]!.trim();
  const kind = googleKind(name.toLowerCase().replace(/\s+/g, " "));
  if (!kind) return null;
  return { name, kind };
}

/** Whether `start` begins with blank lines followed by a Markdown four-space indented code block. */
function startsIndentedCodeBlock(lines: readonly string[], start: number): boolean {
  let i = start;
  while (i < lines.length && !lines[i]!.trim()) i++;
  return i > start && i < lines.length && isIndentedCodeLine(lines[i]!);
}

function parseGoogleSectionAt(lines: readonly string[], start: number): ParsedSection | null {
  const header = googleHeaderAt(lines[start]);
  if (!header) return null;
  // A blank line followed by a four-space block is Markdown code, not a section body.
  if (startsIndentedCodeBlock(lines, start + 1)) return null;
  const block = collectIndentedBlock(lines, start + 1, leadingSpaces(lines[start]!));
  if (!block.body.length) return null;
  return { name: header.name, kind: header.kind, body: block.body, next: block.next };
}

const NUMPY_LIST = new Set([
  "parameters",
  "other parameters",
  "attributes",
  "returns",
  "yields",
  "receives",
  "raises",
  "warns",
  "methods",
]);
const NUMPY_PROSE = new Set(["notes", "note", "see also", "warnings", "warning", "references", "todo"]);
const NUMPY_EXAMPLES = new Set(["examples", "example"]);

function numpyKind(key: string): ParsedSection["kind"] | null {
  if (NUMPY_LIST.has(key)) return "list";
  if (NUMPY_EXAMPLES.has(key)) return "example";
  if (NUMPY_PROSE.has(key)) return "prose";
  return null;
}

function numpyHeaderAt(lines: readonly string[], i: number): { name: string; kind: ParsedSection["kind"] } | null {
  const line = lines[i];
  if (!line || !line.trim()) return null;
  const m = /^(\s*)([A-Za-z][A-Za-z ]*?)\s*$/.exec(line);
  if (!m) return null;
  const name = m[2]!.trim();
  const kind = numpyKind(name.toLowerCase().replace(/\s+/g, " "));
  if (!kind) return null;
  const underline = lines[i + 1];
  if (!underline || !/^\s*-{3,}\s*$/.test(underline)) return null;
  return { name, kind };
}

/** A setext-style heading: a non-blank line at `indent` underlined by `---` or `===` at the same indent. */
function setextHeadingAt(lines: readonly string[], i: number, indent: number): boolean {
  const line = lines[i];
  if (!line || !line.trim() || leadingSpaces(line) !== indent) return false;
  const underline = lines[i + 1];
  if (!underline) return false;
  const m = /^(\s*)(?:-{3,}|={3,})\s*$/.exec(underline);
  return !!m && m[1]!.length === indent;
}

function parseNumpySectionAt(lines: readonly string[], start: number): ParsedSection | null {
  const header = numpyHeaderAt(lines, start);
  if (!header) return null;
  const indent = leadingSpaces(lines[start]!);
  let first = -1;
  let last = -1;
  let minIndent = Infinity;
  let j = start + 2;
  while (j < lines.length) {
    const line = lines[j]!;
    if (!line.trim()) {
      j++;
      continue;
    }
    const lineIndent = leadingSpaces(line);
    if (lineIndent < indent) break;
    if (
      lineIndent === indent &&
      (numpyHeaderAt(lines, j) || setextHeadingAt(lines, j, indent) || DIRECTIVE_RE.test(line) || googleHeaderAt(line))
    )
      break;
    if (first < 0) first = j;
    last = j;
    minIndent = Math.min(minIndent, lineIndent);
    j++;
  }
  if (first < 0) return null;
  const body = lines
    .slice(first, last + 1)
    .map((line) => (line.trim() ? line.slice(Math.min(minIndent, leadingSpaces(line))) : ""));
  return { name: header.name, kind: header.kind, body, next: j };
}

function matchingOpenParen(text: string): number {
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === ")") depth++;
    else if (text[i] === "(") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text: string, separator: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === separator && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

function isGoogleNames(text: string): boolean {
  return splitTopLevel(text, ",").every((part) =>
    /^\*{0,2}[\p{L}_][\p{L}\p{N}_.]*(?:\[[\p{L}\p{N}_. ,[\]|?]*\])?$/u.test(part.trim()),
  );
}

function looksLikeTypeExpression(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^\*{0,2}[\p{L}_][\p{L}\p{N}_.]*(?:\[[\p{L}\p{N}_. ,[\]|?]*\])?$/u.test(trimmed)) return true;
  if (/^[\p{L}\p{N}_. ,[\]|?()]+$/u.test(trimmed) && /[|[\]()]/.test(trimmed)) return true;
  return /^[A-Za-z_][\w.]*\s+or\s+[A-Za-z_][\w.]*$/.test(trimmed);
}

function parseGoogleLeft(left: string): { names: string; type?: string } | null {
  const trimmed = left.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith(")")) {
    const open = matchingOpenParen(trimmed);
    if (open > 0) {
      const names = trimmed.slice(0, open).trim();
      const type = trimmed.slice(open + 1, -1).trim();
      if (names && type && isGoogleNames(names)) return { names, type };
    }
  }
  return isGoogleNames(trimmed) ? { names: trimmed } : null;
}

function isGoogleMethodSignature(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.endsWith(")")) return false;
  const open = matchingOpenParen(trimmed);
  if (open <= 0) return false;
  return /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(trimmed.slice(0, open));
}

function googleLabel(names: string, type?: string): string {
  const rendered = splitTopLevel(names, ",")
    .map((name) => codeSpan(name.trim()))
    .join(", ");
  return type ? `${rendered} (${codeSpan(type)})` : rendered;
}

function splitEntryColon(line: string): { left: string; right: string } | null {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === ":" && depth === 0 && (i + 1 === line.length || /\s/.test(line[i + 1]!))) {
      return { left: line.slice(0, i).trim(), right: line.slice(i + 1).trimStart() };
    }
  }
  return null;
}

interface ParsedGoogleEntries {
  entries: RenderedItem[];
  structured: boolean;
}

interface GoogleEntryOptions {
  allowTypeLeft?: boolean;
  signatures?: boolean;
}

function parseGoogleEntries(body: readonly string[], options: GoogleEntryOptions = {}): ParsedGoogleEntries {
  const { allowTypeLeft = false, signatures = false } = options;
  const raw: { label: string; first: string; cont: string[] }[] = [];
  let current: { label: string; first: string; cont: string[] } | null = null;
  let seenContent = false;
  let firstStructured = false;
  for (const line of body) {
    if (!line.trim()) {
      current?.cont.push("");
      continue;
    }
    if (leadingSpaces(line) === 0) {
      const split = splitEntryColon(line);
      if (signatures) {
        const signature = split ? split.left : line;
        if (isGoogleMethodSignature(signature)) {
          if (!seenContent) {
            seenContent = true;
            firstStructured = true;
          }
          if (current) raw.push(current);
          current = {
            label: codeSpan(signature.trim()),
            first: split ? split.right : "",
            cont: [],
          };
          continue;
        }
      }
      const left = split ? parseGoogleLeft(split.left) : null;
      const typeOnly = split && !left && allowTypeLeft && looksLikeTypeExpression(split.left);
      const bareType = !split && allowTypeLeft && !/[.!?]$/.test(line.trim()) && looksLikeTypeExpression(line);
      if ((split && (left || typeOnly)) || bareType) {
        if (!seenContent) {
          seenContent = true;
          firstStructured = true;
        }
        if (current) raw.push(current);
        current = {
          label: left ? googleLabel(left.names, left.type) : split ? codeSpan(split.left) : codeSpan(line.trim()),
          first: split ? split.right : "",
          cont: [],
        };
        continue;
      }
    }
    if (!seenContent) seenContent = true;
    if (current) current.cont.push(line);
    else current = { label: "", first: line.trim(), cont: [] };
  }
  if (current) raw.push(current);
  const entries = raw.map((entry) => ({
    label: entry.label,
    desc: trimBlankLines([entry.first, ...dedentLines(entry.cont)]),
  }));
  return { structured: firstStructured, entries };
}

function numpyEntryLabel(text: string): string {
  const colon = text.indexOf(":");
  if (colon > 0) {
    const left = text.slice(0, colon).trim();
    const right = text.slice(colon + 1).trim();
    if (left && right) return `${codeSpan(left)} (${codeSpan(right)})`;
  }
  return codeSpan(text);
}

function parseNumpyEntries(body: readonly string[]): RenderedItem[] {
  const raw: { label: string; desc: string[] }[] = [];
  let current: { label: string; desc: string[] } | null = null;
  for (const line of body) {
    if (!line.trim()) {
      current?.desc.push("");
      continue;
    }
    if (leadingSpaces(line) === 0) {
      if (current) raw.push(current);
      current = { label: numpyEntryLabel(line.trim()), desc: [] };
    } else if (current) current.desc.push(line);
    else current = { label: "", desc: [line] };
  }
  if (current) raw.push(current);
  return raw.map((entry) => ({ label: entry.label, desc: trimBlankLines(dedentLines(entry.desc)) }));
}

const EXAMPLE_CODE_LINE =
  /^\s*(?:\.\.\.|def |class |import |from |[A-Za-z_][\w.]*\s*=|(?:[A-Za-z_][\w.]*\.)?[A-Za-z_][\w.]*\()/;

function renderExampleBody(body: readonly string[], depth: number): string[] {
  const clean = trimBlankLines(body);
  if (!clean.length) return [];
  if (clean.some((line) => openFence(line) || /^\s*\.\.\s+[A-Za-z][\w-]*::/.test(line))) {
    return transformNested(clean, depth);
  }
  const codeStart = clean.findIndex((line) => line.trimStart().startsWith(">>>"));
  if (codeStart < 0) {
    if (clean.some((line) => EXAMPLE_CODE_LINE.test(line))) return codeFenceLines(clean, "python");
    return transformNested(clean, depth);
  }
  const code = trimBlankLines(clean.slice(codeStart));
  const before = clean.slice(0, codeStart);
  const out: string[] = [];
  if (before.length) out.push(...transformNested(before, depth));
  if (out.length) out.push("");
  out.push(...codeFenceLines(code, "python"));
  return out;
}

function renderGoogleSection(section: ParsedSection, depth: number): string[] {
  let content: string[];
  switch (section.kind) {
    case "example":
      content = renderExampleBody(section.body, depth);
      break;
    case "prose":
      content = transformNested(section.body, depth);
      break;
    default: {
      const parsed = parseGoogleEntries(section.body, {
        allowTypeLeft: section.kind === "returns",
        signatures: section.name.trim().toLowerCase() === "methods",
      });
      content = parsed.structured ? renderListItems(parsed.entries, depth) : renderProse([section.body], depth);
      break;
    }
  }
  return sectionBlock(section.name, content);
}

function renderNumpySection(section: ParsedSection, depth: number): string[] {
  let content: string[];
  switch (section.kind) {
    case "example":
      content = renderExampleBody(section.body, depth);
      break;
    case "prose":
      content = transformNested(section.body, depth);
      break;
    default:
      content = renderListItems(parseNumpyEntries(section.body), depth);
      break;
  }
  return sectionBlock(section.name, content);
}

/* -------------------------------------------------------------------------- */
/* reStructuredText directives and literal blocks                            */
/* -------------------------------------------------------------------------- */

const DIRECTIVE_RE = /^(\s*)\.\.\s+([A-Za-z][\w-]*)::(?:\s+(.*))?\s*$/;
const CODE_OPTION_RE =
  /^:(?:linenos|lineno-start|emphasize-lines|caption|name|class|dedent|force|number-lines|lines|language):(?:\s|$)/;
const MATH_OPTION_RE = /^:(?:label|name|class|nowrap):(?:\s|$)/;
const ADMONITION_DIRECTIVES = new Set([
  "note",
  "warning",
  "important",
  "tip",
  "caution",
  "danger",
  "attention",
  "error",
  "hint",
  "todo",
  "seealso",
  "deprecated",
]);

type DirectiveKind = "code" | "math" | "admonition" | "version" | "note";

function directiveKind(name: string): DirectiveKind | null {
  if (name === "code-block" || name === "code" || name === "sourcecode") return "code";
  if (name === "math") return "math";
  if (name === "admonition") return "admonition";
  if (name === "versionadded" || name === "versionchanged") return "version";
  if (ADMONITION_DIRECTIVES.has(name)) return "note";
  return null;
}

function directiveHeading(name: string): string {
  switch (name) {
    case "note":
      return tx("Note");
    case "warning":
      return tx("Warning");
    case "important":
      return tx("Important");
    case "tip":
      return tx("Tip");
    case "caution":
      return tx("Caution");
    case "danger":
      return tx("Danger");
    case "attention":
      return tx("Attention");
    case "error":
      return tx("Error");
    case "hint":
      return tx("Hint");
    case "todo":
      return tx("Todo");
    case "seealso":
      return tx("See Also");
    case "deprecated":
      return tx("Deprecated");
    case "versionadded":
      return tx("Version Added");
    case "versionchanged":
      return tx("Version Changed");
    default:
      return tx("Note");
  }
}

interface MarkdownBlock {
  markdown: string[];
  next: number;
}

/** Removes leading directive option lines such as `:linenos:` or `:label: eq`. */
function stripOptionLines(lines: readonly string[], option: RegExp): string[] {
  let rest = trimBlankLines(lines);
  while (rest.length && option.test(rest[0]!)) rest = trimBlankLines(rest.slice(1));
  return rest;
}

function parseDirective(lines: readonly string[], start: number, depth: number): MarkdownBlock | null {
  const m = DIRECTIVE_RE.exec(lines[start]!);
  if (!m) return null;
  const name = m[2]!.toLowerCase();
  const kind = directiveKind(name);
  if (!kind) return null;
  const arg = (m[3] ?? "").trim();
  const block = collectIndentedBlock(lines, start + 1, leadingSpaces(lines[start]!));
  const { body, next } = block;

  if (kind === "code") {
    const code = stripOptionLines(body, CODE_OPTION_RE);
    if (!code.length) return { markdown: [], next };
    const lang = (arg.split(/\s+/)[0] ?? "").replace(/[^\w#+.-]/g, "");
    return { markdown: codeFenceLines(code, lang), next };
  }
  if (kind === "math") {
    const math = trimBlankLines([...(arg ? [arg] : []), ...stripOptionLines(body, MATH_OPTION_RE)]);
    if (!math.length) return { markdown: [], next };
    return { markdown: codeFenceLines(math, "math"), next };
  }
  if (kind === "admonition") {
    const title = arg || tx("Note");
    return { markdown: sectionBlock(title, transformNested(body, depth)), next };
  }
  const heading = directiveHeading(name);
  if (kind === "version") {
    const content: string[] = [];
    if (arg) content.push(arg);
    const nested = transformNested(body, depth);
    if (nested.length) {
      if (content.length) content.push("");
      content.push(...nested);
    }
    return { markdown: sectionBlock(heading, content), next };
  }
  const content = transformNested(arg ? [arg, ...body] : body, depth);
  return { markdown: sectionBlock(heading, content), next };
}

function isLiteralIntro(line: string): boolean {
  const trimmed = line.trimEnd();
  if (!trimmed.endsWith("::")) return false;
  if (line.trimStart().startsWith("..")) return false;
  return trimmed === "::" || trimmed.slice(0, -2).trim().length > 0;
}

function parseLiteralBlock(lines: readonly string[], start: number): MarkdownBlock | null {
  const line = lines[start]!;
  if (!isLiteralIntro(line)) return null;
  const block = collectIndentedBlock(lines, start + 1, leadingSpaces(line));
  if (!block.body.length) return null;
  const trimmed = line.trim();
  const intro = trimmed === "::" ? "" : trimmed.slice(0, -1).trimEnd();
  const language = block.body.some((l) => l.trimStart().startsWith(">>>")) ? "python" : "";
  const markdown = intro.trim()
    ? [intro, "", ...codeFenceLines(block.body, language)]
    : codeFenceLines(block.body, language);
  return { markdown, next: block.next };
}

/* -------------------------------------------------------------------------- */
/* Line transformer                                                          */
/* -------------------------------------------------------------------------- */

function appendBlock(out: string[], block: readonly string[]): void {
  if (!block.length) return;
  if (out.length && out[out.length - 1]!.trim() !== "") out.push("");
  out.push(...block);
  out.push("");
}

function transformNested(lines: readonly string[], depth: number): string[] {
  if (!lines.length) return [];
  if (depth >= MAX_DEPTH) return lines.slice();
  return transformLines(lines, depth + 1) ?? lines.slice();
}

function transformLines(lines: readonly string[], depth: number): string[] | null {
  let changed = false;
  const out: string[] = [];
  let fence: Fence | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (fence) {
      out.push(line);
      if (closeFence(line, fence)) fence = null;
      i++;
      continue;
    }
    // Markdown indented code blocks are literal content, not docstring structure.
    if (isIndentedCodeLine(line)) {
      out.push(line);
      i++;
      continue;
    }
    const opened = openFence(line);
    if (opened) {
      out.push(line);
      fence = opened;
      i++;
      continue;
    }
    if (depth < MAX_DEPTH) {
      const fields = parseFieldBlock(lines, i, depth);
      if (fields) {
        appendBlock(out, fields.markdown);
        changed = true;
        i = fields.next;
        continue;
      }
      const directive = parseDirective(lines, i, depth);
      if (directive) {
        appendBlock(out, directive.markdown);
        changed = true;
        i = directive.next;
        continue;
      }
      const google = parseGoogleSectionAt(lines, i);
      if (google) {
        appendBlock(out, renderGoogleSection(google, depth));
        changed = true;
        i = google.next;
        continue;
      }
      const numpy = parseNumpySectionAt(lines, i);
      if (numpy) {
        appendBlock(out, renderNumpySection(numpy, depth));
        changed = true;
        i = numpy.next;
        continue;
      }
      const literal = parseLiteralBlock(lines, i);
      if (literal) {
        appendBlock(out, literal.markdown);
        changed = true;
        i = literal.next;
        continue;
      }
    }
    out.push(line);
    i++;
  }
  if (!changed) return null;
  return trimBlankLines(out);
}

const PREPROCESSED_LIMIT = 64;
// Headings go through `tx()`, so the key includes the locale to stay correct after a locale switch.
const preprocessed = new Map<string, string>();

export function preprocessPythonDocstring(markdown: string): string {
  const key = `${useI18n.getState().locale}\u0000${markdown}`;
  const cached = preprocessed.get(key);
  if (cached !== undefined) return cached;
  let result = markdown;
  if (detectPythonDocstringFormat(markdown) !== "plain") {
    const eol = markdown.includes("\r\n") ? "\r\n" : markdown.includes("\r") ? "\r" : "\n";
    const transformed = transformLines(markdown.split(/\r\n?|\n/), 0);
    if (transformed) result = transformed.join(eol);
  }
  if (preprocessed.size >= PREPROCESSED_LIMIT) preprocessed.clear();
  preprocessed.set(key, result);
  return result;
}

/* -------------------------------------------------------------------------- */
/* Sphinx roles                                                              */
/* -------------------------------------------------------------------------- */

const TARGET_ROLES = new Set([
  "class",
  "func",
  "function",
  "meth",
  "method",
  "attr",
  "attribute",
  "data",
  "const",
  "mod",
  "module",
  "exc",
  "exception",
  "obj",
  "object",
  "type",
  "classmethod",
  "staticmethod",
  "property",
  "decorator",
  "member",
  "var",
  "variable",
]);
const REFERENCE_ROLES = new Set(["ref", "term", "doc", "download", "numref", "any", "pep", "rfc", "keyword"]);
const CODE_ROLES = new Set([
  "code",
  "literal",
  "file",
  "samp",
  "kbd",
  "command",
  "option",
  "envvar",
  "program",
  "regexp",
  "makevar",
  "mailheader",
  "mimetype",
  "newsgroup",
  "manpage",
  "guilabel",
  "menuselection",
  "dfn",
  "title-reference",
  "title",
  "subscript",
  "superscript",
  "sub",
  "sup",
  "emphasis",
  "strong",
]);

interface RoleInfo {
  kind: "target" | "reference" | "code" | "math";
  foreign: boolean;
}

function roleInfo(roleName: string): RoleInfo | null {
  const parts = roleName.toLowerCase().split(":");
  const base = parts[parts.length - 1]!;
  const domain = parts.length > 1 ? parts.slice(0, -1).join(":") : "";
  const foreign = domain !== "" && domain !== "py" && domain !== "python" && domain !== "std";
  if (base === "math") return { kind: "math", foreign };
  if (TARGET_ROLES.has(base)) return { kind: "target", foreign };
  if (REFERENCE_ROLES.has(base)) return { kind: "reference", foreign };
  if (CODE_ROLES.has(base)) return { kind: "code", foreign };
  return null;
}

const SPHINX_ROLE = /^:([A-Za-z][\w-]*(?::[A-Za-z][\w-]*)*):`([^`\n]+)`/;

interface MatchedRole {
  raw: string;
  role: string;
  content: string;
}

function matchSphinxRole(src: string): MatchedRole | null {
  const m = SPHINX_ROLE.exec(src);
  if (!m) return null;
  const role = m[1]!;
  if (!roleInfo(role)) return null;
  const content = m[2]!;
  if (!content.trim()) return null;
  return { raw: m[0], role, content };
}

function lineHasSphinxRole(line: string): boolean {
  for (let i = line.indexOf(":"); i !== -1; i = line.indexOf(":", i + 1)) {
    if (matchSphinxRole(line.slice(i))) return true;
  }
  return false;
}

function startsWithSphinxRole(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith(":") && !!matchSphinxRole(trimmed);
}

function parseRoleContent(content: string): { target: string; display: string } {
  const trimmed = content.trim();
  const explicit = /^([\s\S]+?)\s*<([^<>]+)>$/.exec(trimmed);
  if (explicit) {
    const title = explicit[1]!.trim();
    const target = explicit[2]!.trim();
    if (title && target) return { target, display: title };
  }
  return { target: trimmed, display: "" };
}

function displayTarget(target: string): string {
  if (target.startsWith("~")) {
    const name = target.slice(1);
    const dot = name.lastIndexOf(".");
    return dot >= 0 ? name.slice(dot + 1) : name;
  }
  return target;
}

function resolveTarget(target: string): string {
  let name = target.trim();
  if (name.startsWith("~")) name = name.slice(1);
  if (name.endsWith("()")) name = name.slice(0, -2);
  return name;
}

function renderRole(raw: string, role: string, content: string): string {
  const info = roleInfo(role);
  if (!info) return escapeHtml(raw);
  if (info.kind === "math") return mathPlaceholder(content.trim(), false, false);
  if (info.kind === "code") return `<code class="cm-lsp-doc-role">${escapeHtml(content.trim())}</code>`;
  const { target, display } = parseRoleContent(content);
  const shown = display || displayTarget(target);
  if (info.kind === "target" && !info.foreign) {
    const url = resolvePythonExternalDoc(resolveTarget(target), externalDocsMappings());
    if (url) return `<a href="${escapeHtml(url)}" class="cm-lsp-doc-role">${escapeHtml(shown)}</a>`;
  }
  return `<code class="cm-lsp-doc-role" title="${escapeHtml(raw)}">${escapeHtml(shown)}</code>`;
}

interface PythonRoleToken extends Tokens.Generic {
  type: "pythonRole";
  raw: string;
  text: string;
  role: string;
  content: string;
}

export function pythonDocstringExtension(): MarkedExtension {
  return {
    extensions: [
      {
        name: "pythonRole",
        level: "inline",
        start(src) {
          for (let i = src.indexOf(":"); i !== -1; i = src.indexOf(":", i + 1)) {
            if (matchSphinxRole(src.slice(i))) return i;
          }
          return undefined;
        },
        tokenizer(src): PythonRoleToken | undefined {
          const match = matchSphinxRole(src);
          if (!match) return undefined;
          return {
            type: "pythonRole",
            raw: match.raw,
            text: match.content,
            role: match.role,
            content: match.content,
          };
        },
        renderer(token) {
          const role = token as PythonRoleToken;
          return renderRole(role.raw, role.role, role.content);
        },
      },
    ],
  };
}

/* -------------------------------------------------------------------------- */
/* Format detection                                                          */
/* -------------------------------------------------------------------------- */

export function detectPythonDocstringFormat(markdown: string): PythonDocstringFormat {
  const lines = markdown.split(/\r\n?|\n/);
  let fence: Fence | null = null;
  let hasRest = false;
  let hasEpytext = false;
  let hasGoogle = false;
  let hasNumpy = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      if (closeFence(line, fence)) fence = null;
      continue;
    }
    const opened = openFence(line);
    if (opened) {
      fence = opened;
      continue;
    }
    if (isIndentedCodeLine(line)) continue;
    const field = parseFieldLine(line);
    if (field) {
      if (field.style === "epytext") hasEpytext = true;
      else hasRest = true;
    }
    if (!hasGoogle && parseGoogleSectionAt(lines, i)) hasGoogle = true;
    if (!hasNumpy && numpyHeaderAt(lines, i)) hasNumpy = true;
    if (!hasRest && (/^(\s*)\.\.\s+[A-Za-z][\w-]*::/.test(line) || lineHasSphinxRole(line))) hasRest = true;
    if (!hasRest && isLiteralIntro(line) && collectIndentedBlock(lines, i + 1, leadingSpaces(line)).body.length)
      hasRest = true;
  }
  if (hasNumpy) return "numpy";
  if (hasGoogle) return "google";
  if (hasEpytext) return "epytext";
  if (hasRest) return "rest";
  return "plain";
}
