/**
 * Python "Implement abstract methods" and "Override Methods": Python servers
 * (pyright, basedpyright) offer no such code actions. The bases of the class at
 * the caret are resolved with Go to Declaration; implemented abstract methods get
 * `pass` stubs, overrides call `super()`, at the end of the class body.
 */
import { indentUnit } from "@codemirror/language";
import type { ChangeSpec, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { commands } from "@/platform/ipc";
import type { ContributedIntention } from "@/editor/api";
import { docOf, lspRequest, reportLspError } from "../../lsp";
import { readFileLines, withDocument } from "../../files";
import { showHint } from "../../hint";
import { chooseMembers } from "../../memberChooser";
import { PYTHON_TOKEN, importChanges, importedFrom, neededImports, topLevelBindings } from "./imports";

/** A Python identifier (letters of any script). */
export const ID = "[\\p{L}_][\\p{L}\\p{N}_]*";
const CLASS_HEADER = new RegExp(`^(\\s*)class\\s+${ID}\\s*\\(([\\s\\S]*)\\)\\s*:$`, "u");
const CLASS = /^\s*class\s/;
const CLASS_NAME = new RegExp(`class\\s+(${ID})`, "u");
const DEF = new RegExp(`^\\s*(?:async\\s+)?def\\s+(${ID})`, "u");
const BASE = new RegExp(`(?:^|,)\\s*(${ID}(?:\\.${ID})*)\\s*(?=,|$|\\[)`, "gu");
const PARAM = new RegExp(`^(\\*{0,2})(${ID})`, "u");

export const indentOf = (line: string) => line.length - line.trimStart().length;
export const isPython = (view: EditorView) => docOf(view)?.uiMode === "Python";

const lineCache = new WeakMap<Text, readonly string[]>();

/** The document's lines, materialized once per `Text` snapshot. */
function docLines(doc: Text): readonly string[] {
  let lines = lineCache.get(doc);
  if (!lines) lineCache.set(doc, (lines = doc.toJSON()));
  return lines;
}

/**
 * 1-based number of the class header line enclosing `line` (or on it); null unless it has bases
 * (or, with `any`, unless there is one).
 */
export function enclosingClass(lines: readonly string[], line: number, any = false): number | null {
  // A blank line belongs to the block above it.
  let at = line;
  while (at > 1 && !lines[at - 1]!.trim()) at--;
  // The nearest class above whose header or body holds the line (a header may span lines).
  for (let n = at; n >= 1; n--) {
    if (!CLASS.test(lines[n - 1]!) || bodyEnd(lines, n) < at) continue;
    return any || CLASS_HEADER.test(classHeader(lines, n).text) ? n : null;
  }
  return null;
}

/** How many lines a class header may span. */
const MAX_HEADER_LINES = 30;

/**
 * The header of the class starting at line `header` (1-based), up to its closing `:`: its text
 * (lines joined by `\n`), last line and the index of the `:` in that line (-1 when unclosed).
 */
export function classHeader(lines: readonly string[], header: number): { text: string; end: number; colon: number } {
  const parts: string[] = [];
  for (let n = header; n <= Math.min(lines.length, header + MAX_HEADER_LINES); n++) {
    parts.push(lines[n - 1]!);
    const joined = parts.join("\n");
    const colon = headerColon(joined, false);
    if (colon >= 0)
      return { text: joined.slice(0, colon + 1), end: n, colon: colon - (joined.length - lines[n - 1]!.length) };
  }
  return { text: lines[header - 1]!, end: header, colon: -1 };
}

interface BodyLine {
  /** 1-based. */
  n: number;
  text: string;
  /** The rest of a string, bracket or `\` line above. */
  continued: boolean;
  /** Starts a statement: neither blank nor a comment nor `continued`. */
  code: boolean;
}

/** Each file's text and where its lines start: looking for a class reads the bodies of all those above. */
const sources = new WeakMap<readonly string[], { text: string; starts: number[] }>();

function sourceOf(lines: readonly string[]) {
  let source = sources.get(lines);
  if (!source) {
    let at = 0;
    const starts = lines.map((line) => (at += line.length + 1) - line.length - 1);
    sources.set(lines, (source = { text: lines.join("\n"), starts }));
  }
  return source;
}

/** A line that never stands inside brackets: the bracket above it isn't closed yet. */
const BLOCK = /[ \t]*(?:(?:async\s+)?def\s|class\s|@\w)/y;
const CLOSING: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function startsBlock(source: string, at: number): boolean {
  BLOCK.lastIndex = at;
  return BLOCK.test(source);
}

/** The end of the bracket `open` whose content starts at `from`, or null when it isn't closed. */
function bracketEnd(source: string, open: string, from: number): number | null {
  const closing = [CLOSING[open]!];
  const tokens = new RegExp(PYTHON_TOKEN);
  tokens.lastIndex = from;
  for (let match = tokens.exec(source); match; match = tokens.exec(source)) {
    const token = match[0];
    if (CLOSING[token]) closing.push(CLOSING[token]);
    else if (/^[)\]}]$/.test(token)) {
      if (closing.pop() !== token) return null;
      if (!closing.length) return tokens.lastIndex;
    } else if (token.endsWith("\n") && startsBlock(source, tokens.lastIndex)) return null;
  }
  return null;
}

/** The lines below the header of the class headed at `header` (1-based) up to the last one of its body. */
function classBody(lines: readonly string[], header: number): BodyLine[] {
  const indent = indentOf(lines[header - 1]!);
  const { end } = classHeader(lines, header);
  const body: BodyLine[] = [];
  let length = 0;
  const { text: source, starts } = sourceOf(lines);
  const tokens = new RegExp(PYTHON_TOKEN);
  tokens.lastIndex = starts[end - 1]! + lines[end - 1]!.length;
  for (let match = tokens.exec(source); match; match = tokens.exec(source)) {
    let token = match[0];
    if (CLOSING[token]) {
      const to = bracketEnd(source, token, tokens.lastIndex);
      if (to === null) continue;
      tokens.lastIndex = to;
      token = source.slice(match.index, to);
    }
    const separate = token === "\n" || (token === "\\\n" && startsBlock(source, tokens.lastIndex));
    for (let breaks = token.split("\n").length - 1; breaks > 0; breaks--) {
      const n = end + body.length + 1;
      const text = lines[n - 1]!;
      const continued = !separate;
      const code = separate && /^\s*[^\s#]/.test(text);
      const inside = !!text.trim() && indentOf(text) > indent;
      if (code && !inside) return body.slice(0, length);
      body.push({ n, text, continued, code });
      // A comment may stand left of the body: it is part of the class only when more of the body follows.
      if (continued || inside) length = body.length;
    }
  }
  return body.slice(0, length);
}

/** Body lines of the class headed at `header` (1-based) that start a statement, with their numbers. */
export function codeLines(lines: readonly string[], header: number): Array<{ n: number; text: string }> {
  return classBody(lines, header).filter((line) => line.code);
}

/** Last 1-based line of the body of the class headed at `header`. */
export function bodyEnd(lines: readonly string[], header: number): number {
  return classBody(lines, header).at(-1)?.n ?? classHeader(lines, header).end;
}

export interface PythonMember {
  name: string;
  abstract: boolean;
  /** Decorators (without `@abstractmethod`) and the signature, dedented. */
  lines: string[];
  /** Decorated `@overload` / `@final`: not something to override. */
  hidden?: boolean;
  /** An `async def` whose own body has a `yield` (one in a nested function doesn't count). */
  asyncGenerator?: boolean;
}

/** Whether `code` has a `yield` outside its strings and comments. */
const yieldsIn = (code: string) =>
  code.includes("yield") &&
  /(?:^|[^\p{L}\p{N}_.])yield(?![\p{L}\p{N}_])/u.test(
    code.replace(PYTHON_TOKEN, (token) => (/^["'#]/.test(token) ? "" : token)),
  );

/** Methods declared directly in the class headed at `header` (1-based). */
export function classMembers(lines: readonly string[], header: number): PythonMember[] {
  const end = bodyEnd(lines, header);
  const out: PythonMember[] = [];
  let memberIndent = -1;
  let decorators: string[] = [];
  let decorated = 0;
  /** Each `async def` and the lines of its own body, without nested functions and classes. */
  const coroutines: Array<{ member: PythonMember; own: string[]; from: number }> = [];
  let coroutine: (typeof coroutines)[number] | null = null;
  /** Indentation of the function or class nested in `coroutine` being read. */
  let nested = Infinity;
  for (const { n, text, continued, code } of classBody(lines, header)) {
    // A decorator spanning lines is left out rather than copied in part.
    if (continued && n === decorated + 1) decorators.pop();
    const indent = indentOf(text);
    if (code) {
      if (memberIndent < 0) memberIndent = indent;
      if (indent === memberIndent) coroutine = null;
      else if (indent <= nested) nested = DEF.test(text) || CLASS.test(text) ? indent : Infinity;
    }
    if (coroutine && n >= coroutine.from && nested === Infinity) coroutine.own.push(text);
    if (!code || indent !== memberIndent) continue;
    const trimmed = text.trim();
    if (trimmed.startsWith("@")) {
      decorators.push(trimmed);
      decorated = n;
      continue;
    }
    const def = DEF.exec(text);
    if (def) {
      // The signature may span lines: up to the `:` closing it; a body on the same line
      // (`def f(self) -> int: ...`, `def go(self): return 1`) is left out.
      const sig: string[] = [];
      let inline = "";
      let from = n + 1;
      for (let m = n; m <= end; m++) {
        const part = lines[m - 1]!;
        sig.push(part.slice(Math.min(memberIndent, indentOf(part))));
        const joined = sig.join("\n");
        const colon = headerColon(joined);
        if (colon >= 0) {
          inline = joined.slice(colon + 1);
          from = m + 1;
          sig[sig.length - 1] = sig[sig.length - 1]!.slice(
            0,
            colon + 1 - (joined.length - sig[sig.length - 1]!.length),
          );
          break;
        }
      }
      const abstract = decorators.some((d) => /^@(abc\.)?abstract(method|property)\b/.test(d));
      const member: PythonMember = {
        name: def[1]!,
        abstract,
        hidden: decorators.some((d) => /^@(typing\.|typing_extensions\.)?(overload|final)\b/.test(d)),
        lines: [
          ...decorators
            .filter((d) => !/^@(abc\.)?abstractmethod\b/.test(d))
            .map((d) => d.replace(/^@(abc\.)?abstractproperty\b/, "@property")),
          ...sig,
        ],
      };
      out.push(member);
      if (/^\s*async\s/.test(text)) {
        coroutines.push((coroutine = { member, own: [inline], from }));
        nested = Infinity;
      }
    }
    decorators = [];
  }
  for (const { member, own } of coroutines) if (yieldsIn(own.join("\n"))) member.asyncGenerator = true;
  return out;
}

/**
 * A class header with its comments, strings and what brackets inside the argument list hold
 * (`K, V, T` of `Generic[K, V, T]`) blanked to spaces, keeping lines and columns.
 */
function ownArguments(header: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  let out = "";
  let depth = 0;
  let pos = 0;
  for (const { 0: token, index } of header.matchAll(PYTHON_TOKEN)) {
    const before = header.slice(pos, index);
    out += depth > 1 ? blank(before) : before;
    const closes = /^[)\]}]$/.test(token);
    if (closes) depth--;
    out += (closes || CLOSING[token]) && depth <= 1 ? token : blank(token);
    if (CLOSING[token]) depth++;
    pos = index + token.length;
  }
  return out + header.slice(pos);
}

/** Base class names of the class headed at `header` (1-based) and where each starts (0-based line, column). */
export function classBases(
  lines: readonly string[],
  header: number,
): Array<{ name: string; line: number; col: number }> {
  const text = ownArguments(classHeader(lines, header).text);
  const m = CLASS_HEADER.exec(text);
  if (!m) return [];
  const start = text.indexOf("(") + 1;
  const out: Array<{ name: string; line: number; col: number }> = [];
  for (const b of m[2]!.matchAll(BASE)) {
    const name = b[1]!;
    if (name === "object" || name.includes("=")) continue;
    // The last segment of `abc.ABC`: that's what Go to Declaration resolves.
    const at = start + b.index! + b[0].indexOf(name) + name.lastIndexOf(".") + 1;
    const before = text.slice(0, at);
    const row = before.split("\n").length - 1;
    out.push({ name, line: header - 1 + row, col: at - (before.lastIndexOf("\n") + 1) });
  }
  return out;
}

/** Stub text for `members`, indented by `indent`. */
export function memberStubs(members: readonly PythonMember[], indent: string, unit: string): string {
  return members.map((m) => [...m.lines.map((l) => indent + l), `${indent}${unit}pass`].join("\n")).join("\n\n");
}

async function abstractMembersOfBases(view: EditorView, header: number): Promise<PythonMember[]> {
  const doc = docOf(view)!;
  const out = new Map<string, PythonMember>();
  // Bases resolve independently; merge in declaration order so the first base declaring a name still wins.
  const perBase = await Promise.all(
    classBases(docLines(view.state.doc), header).map(async (base) => {
      const pos = { line: base.line, col: base.col };
      const [loc] = await lspRequest(() => commands.lspGoto(doc.doc, pos, "definition", true));
      if (!loc) return [];
      const lines = await readFileLines(loc.path);
      if (!lines) return [];
      const target = enclosingClass(lines, loc.range.start.line + 1);
      return target ? classMembers(lines, target) : [];
    }),
  );
  for (const members of perBase) for (const m of members) if (m.abstract && !out.has(m.name)) out.set(m.name, m);
  return [...out.values()];
}

/** ⌃I / the intention: stubs for the abstract methods of the bases the class lacks. */
export async function implementPythonAbstractMethods(view: EditorView): Promise<boolean> {
  if (!isPython(view)) return false;
  const text = view.state.doc;
  const lines = docLines(text);
  const header = enclosingClass(lines, view.state.doc.lineAt(view.state.selection.main.head).number);
  if (!header) return false;
  let abstract: PythonMember[];
  try {
    abstract = await abstractMembersOfBases(view, header);
  } catch (e) {
    reportLspError(view, e, true);
    return true;
  }
  if (!view.state.doc.eq(text)) return true;
  const own = new Set(classMembers(lines, header).map((m) => m.name));
  const missing = abstract.filter((m) => !own.has(m.name));
  if (!missing.length) {
    showHint(view, "No abstract methods to implement");
    return true;
  }
  insertMembers(view, lines, header, (indent, unit) => memberStubs(missing, indent, unit));
  return true;
}

/**
 * Inserts `text(indent, unit)` at the end of the body of the class headed at `header` (1-based),
 * or with `beforeMethods`, before its first method (after its fields), along with `extra` changes.
 */
export function insertMembers(
  view: EditorView,
  lines: readonly string[],
  header: number,
  text: (indent: string, unit: string) => string,
  imports: readonly string[] = [],
  beforeMethods = false,
  extra: readonly ChangeSpec[] = [],
) {
  const state = view.state;
  const end = bodyEnd(lines, header);
  const unit = state.facet(indentUnit) || "    ";
  const head = classHeader(lines, header);
  const bodyLines = [];
  for (let n = head.end + 1; n <= end; n++) if (lines[n - 1]!.trim()) bodyLines.push(n);
  const code = codeLines(lines, header);
  // A body without statements is comments, the last of which is indented.
  const first = code[0]?.text ?? (bodyLines.length ? lines[end - 1]! : null);
  const indent = first
    ? first.slice(0, indentOf(first))
    : lines[header - 1]!.slice(0, indentOf(lines[header - 1]!)) + unit;
  const stubs = text(indent, unit);
  // A body on the header line (`class C: pass`) moves to a line of its own, unless only `pass` / `...`.
  const headerEnd = state.doc.line(head.end);
  const inline = head.colon < 0 ? "" : headerEnd.text.slice(head.colon + 1).trim();
  const inlineBody = inline && !inline.startsWith("#") && !/^(pass|\.\.\.)\s*(#.*)?$/.test(inline) ? inline : "";
  // A body that is only `pass` / `...` is replaced.
  const placeholder = bodyLines.length === 1 && /^\s*(pass|\.\.\.)\s*$/.test(first!);
  // The first method outside the docstring (whose Epytext `@ivar` lines look like decorators).
  const method = (beforeMethods ? code : []).find(
    ({ text }) => indentOf(text) === indentOf(code[0]!.text) && /^\s*(@|(async\s+)?def\s)/.test(text),
  )?.n;
  const changes = method
    ? { from: state.doc.line(method).from, insert: `${stubs}\n\n` }
    : !bodyLines.length
      ? inline && !inline.startsWith("#")
        ? {
            from: headerEnd.from + head.colon + 1,
            to: headerEnd.to,
            insert: `\n${inlineBody ? `${indent}${inlineBody}\n\n` : ""}${stubs}`,
          }
        : { from: headerEnd.to, insert: `\n${stubs}` }
      : placeholder
        ? { from: state.doc.line(bodyLines[0]!).from, to: state.doc.line(end).to, insert: stubs }
        : { from: state.doc.line(end).to, insert: `\n\n${stubs}` };
  view.dispatch({
    changes: [...importChanges(state.doc, imports), ...extra, changes],
    userEvent: "input.complete",
    scrollIntoView: true,
  });
}

/** A base class of the class at the caret and the methods it declares. */
export interface PythonBase {
  name: string;
  members: PythonMember[];
  /** Lines of the file declaring it. */
  lines: readonly string[];
  /** Where its file's own definitions are imported from; "" for the current file, null when unknown. */
  module: string | null;
}

/** How many ancestor classes are looked at (typeshed hierarchies run deep). */
const MAX_ANCESTORS = 30;

/**
 * The C3 linearization (Python's MRO) of `root` given each class's direct bases, without `root`;
 * null when the bases admit none (Python rejects such a class) or loop.
 */
export function linearize(root: string, parents: (key: string) => readonly string[]): string[] | null {
  const memo = new Map<string, string[] | null>();
  const visiting = new Set<string>();
  const visit = (key: string): string[] | null => {
    if (memo.has(key)) return memo.get(key)!;
    if (visiting.has(key)) return null;
    visiting.add(key);
    const direct = parents(key);
    const seqs: string[][] = [];
    for (const p of direct) {
      const mro = visit(p);
      if (!mro) return null;
      seqs.push([...mro]);
    }
    seqs.push([...direct]);
    visiting.delete(key);
    const out = [key];
    for (;;) {
      const live = seqs.filter((s) => s.length);
      if (!live.length) break;
      // The first head that is in no other sequence's tail.
      const head = live.map((s) => s[0]!).find((h) => !live.some((s) => s.indexOf(h, 1) > 0));
      if (head === undefined) {
        memo.set(key, null);
        return null;
      }
      out.push(head);
      for (const s of live) if (s[0] === head) s.shift();
    }
    memo.set(key, out);
    return out;
  };
  return visit(root)?.slice(1) ?? null;
}

/**
 * Ancestors of the class headed at `header`, in its MRO (breadth-first when it has none), via Go to
 * Declaration.
 */
async function ancestors(view: EditorView, header: number): Promise<PythonBase[]> {
  const doc = docOf(view)!;
  const root = "";
  const queue: Array<{
    key: string;
    path: string | null;
    lines: readonly string[];
    header: number;
    module: string | null;
  }> = [{ key: root, path: null, lines: docLines(view.state.doc), header, module: "" }];
  const found = new Map<string, PythonBase>();
  const parents = new Map<string, string[]>();
  while (queue.length && found.size < MAX_ANCESTORS) {
    const cls = queue.shift()!;
    const direct: string[] = [];
    parents.set(cls.key, direct);
    for (const base of classBases(cls.lines, cls.header)) {
      const pos = { line: base.line, col: base.col };
      const goto = (id: number) => lspRequest(() => commands.lspGoto(id, pos, "definition", true));
      // oxlint-disable-next-line no-await-in-loop -- bases resolve breadth-first into shared found/parents MRO state
      const [loc] = cls.path ? await withDocument(cls.path, goto) : await goto(doc.doc);
      if (!loc) continue;
      const key = `${loc.path}:${loc.range.start.line}`;
      if (found.has(key)) {
        direct.push(key);
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- read the resolved base's lines before updating found and queue
      const lines = await readFileLines(loc.path);
      const target = lines && enclosingClass(lines, loc.range.start.line + 1, true);
      if (!lines || !target) continue;
      const name = CLASS_NAME.exec(lines[target - 1]!)?.[1];
      if (!name || name === "object") continue;
      // Imported in the file naming it, else declared in that file (and imported from where it is).
      const from = importedFrom(cls.lines, base.name);
      const module = from === null ? cls.module : cls.path && from.startsWith(".") ? null : from;
      found.set(key, { name, members: classMembers(lines, target), lines, module });
      direct.push(key);
      queue.push({ key, path: loc.path, lines, header: target, module });
    }
  }
  const mro = linearize(root, (key) => parents.get(key) ?? []);
  return (mro ?? [...found.keys()]).map((key) => found.get(key)!).filter(Boolean);
}

/** Index of the quote closing the string literal that opens at `i` of `text`, or `text.length`. */
export function skipString(text: string, i: number): number {
  const quote = text[i]!;
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") j++;
    else if (text[j] === quote) return j;
  }
  return text.length;
}

/**
 * Index of the `:` that closes a `def` header in `text` (outside brackets, strings and comments), or -1;
 * with `bracketed` false, of a `class` header, which needs no brackets.
 */
export function headerColon(text: string, bracketed = true): number {
  let depth = 0;
  let opened = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'") i = skipString(text, i);
    else if (c === "#") {
      const nl = text.indexOf("\n", i);
      if (nl < 0) return -1;
      i = nl;
    } else if ("([{".includes(c)) {
      depth++;
      opened = true;
    } else if (")]}".includes(c)) depth--;
    else if (c === ":" && depth === 0 && (opened || !bracketed)) return i;
  }
  return -1;
}

/**
 * The parameters of `signature` (a `def`, possibly joined from several lines), trimmed; null when
 * unclosed. Commas in strings, brackets and between a `lambda` and its `:` do not split.
 */
export function signatureParams(signature: string): string[] | null {
  const open = signature.indexOf("(");
  if (open < 0) return null;
  const params: string[] = [];
  let depth = 0;
  let start = open + 1;
  let lambda = false;
  for (let i = open; i < signature.length; i++) {
    const c = signature[i]!;
    if (c === '"' || c === "'") i = skipString(signature, i);
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && --depth === 0) {
      params.push(signature.slice(start, i));
      return params.map((p) => p.trim()).filter(Boolean);
    } else if (depth === 1 && /^lambda\b/.test(signature.slice(i, i + 7)) && !/[\p{L}\p{N}_]/u.test(signature[i - 1]!))
      lambda = true;
    else if (c === ":" && depth === 1 && lambda) lambda = false;
    else if (c === "," && depth === 1 && !lambda) {
      params.push(signature.slice(start, i));
      start = i + 1;
    }
  }
  return null;
}

/** The `def` of `member` without its decorators, comments and `\` line breaks. */
const signatureOf = (member: PythonMember) =>
  member.lines
    .filter((l) => !l.startsWith("@"))
    .join("\n")
    .replace(PYTHON_TOKEN, (token) => (token.startsWith("#") ? "" : token === "\\\n" ? " " : token));

/**
 * The names an override copied from `member` uses besides its own and its parameters': in its
 * decorators, annotations, defaults and return annotation (string annotations included).
 */
export function signatureNames(member: PythonMember): string[] {
  const decorators = member.lines.filter((l) => l.startsWith("@"));
  const joined = signatureOf(member);
  const parts = [...decorators.map((d) => d.slice(1))];
  for (const p of signatureParams(joined) ?? []) parts.push(p.replace(PARAM, ""));
  const close = joined.lastIndexOf(")", headerColon(joined));
  parts.push(joined.slice(close + 1));
  return [...new Set(parts.join(" ").match(new RegExp(ID, "gu")) ?? [])];
}

/**
 * The argument list passing the parameters of `signature` on, as the `super()` call of an
 * override: keyword-only parameters by keyword. The first one, whatever its name, is dropped when the
 * method is `bound`: `super()` passes it.
 */
export function forwardedArgs(signature: string, bound = true): string | null {
  const params = signatureParams(signature);
  if (!params) return null;
  let keyword = false;
  const args: string[] = [];
  for (const [i, raw] of params.entries()) {
    if (raw === "/") continue;
    if (raw === "*") {
      keyword = true;
      continue;
    }
    const m = PARAM.exec(raw);
    if (!m) continue;
    if (i === 0 && bound && !m[1]) continue;
    if (m[1] === "*") keyword = true;
    // `def f(*args)` takes `self` as `args[0]`.
    if (i === 0 && bound && m[1] === "*") args.push(`*${m[2]}[1:]`);
    else args.push(m[1] ? m[1] + m[2] : keyword ? `${m[2]}=${m[2]}` : m[2]!);
  }
  return args.join(", ");
}

/**
 * An override of `member` in the class named `owner`: its decorators and signature, and a body
 * calling the base; null when the signature cannot be read.
 */
export function overrideText(member: PythonMember, owner: string, indent: string, unit: string): string | null {
  const decorators = member.lines.filter((l) => l.startsWith("@"));
  const signature = signatureOf(member);
  const isStatic = decorators.some((d) => /^@((builtins|abc)\.)?(abstract)?staticmethod\b/.test(d));
  const isProperty = decorators.some((d) => /^@((builtins|functools)\.)?(property|cached_property)\b/.test(d));
  const context = decorators.map((d) => /^@(?:contextlib\.)?(async)?contextmanager\b/.exec(d)).find(Boolean);
  // Python makes `__new__` static, so `super()` doesn't pass its class on.
  const args = forwardedArgs(signature, !isStatic && member.name !== "__new__");
  if (!isProperty && args === null) return null;
  const first = PARAM.exec(signatureParams(signature)?.[0] ?? "");
  // ponytail: a static method has no `self` for `super()`; a nested class needs `Outer.Owner` here.
  const target = isStatic
    ? `super(${owner}, ${owner})`
    : first?.[1] === "*"
      ? `super(__class__, ${first[2]}[0])`
      : "super()";
  const call = isProperty ? `${target}.${member.name}` : `${target}.${member.name}(${args})`;
  const isAsync = /^\s*async\s/.test(signature);
  const returns = member.name !== "__init__" && !/->\s*None\s*:\s*$/.test(signature);
  const body = context
    ? [`${context[1] ? "async " : ""}with ${call} as value:`, `${unit}yield value`]
    : member.asyncGenerator
      ? [`async for value in ${call}:`, `${unit}yield value`]
      : [`${returns ? "return " : ""}${isAsync ? "await " : ""}${call}`];
  // A stub may declare an `@asynccontextmanager` with a plain `def`; one with a body is `async`.
  const header = context?.[1] && !isAsync ? member.lines.map((l) => l.replace(/^def\b/, "async def")) : member.lines;
  return [...header, ...body.map((l) => unit + l)].map((l) => indent + l).join("\n");
}

/**
 * The methods `bases` (in MRO order) offer to override in a class declaring `own`: of each name, the
 * definition first in the MRO, which `super()` calls; none when that one is `@final`, only
 * `@overload`s, name-mangled or unreadable.
 */
export function overrideChoices(
  bases: readonly PythonBase[],
  own: readonly PythonMember[],
): Array<{ base: PythonBase; member: PythonMember }> {
  const taken = new Set(own.map((m) => m.name));
  const choices: Array<{ base: PythonBase; member: PythonMember }> = [];
  for (const base of bases) {
    const here = new Set<string>();
    for (const member of base.members) {
      if (taken.has(member.name)) continue;
      here.add(member.name);
      // `__x` is name-mangled: a subclass cannot override it.
      if (member.hidden || /^__[\p{L}\p{N}_]*[^_]_?$/u.test(member.name)) continue;
      if (overrideText(member, "C", "", "") === null) continue;
      taken.add(member.name);
      choices.push({ base, member });
    }
    for (const name of here) taken.add(name);
  }
  return choices;
}

/** ⌃O: the base classes' methods the class does not define, chosen in a dialog, as overrides calling `super()`. */
export async function overridePythonMethods(view: EditorView): Promise<boolean> {
  if (!isPython(view)) return false;
  const text = view.state.doc;
  const lines = docLines(text);
  const header = enclosingClass(lines, view.state.doc.lineAt(view.state.selection.main.head).number, true);
  if (!header) return false;
  let found: PythonBase[];
  try {
    found = await ancestors(view, header);
  } catch (e) {
    reportLspError(view, e, true);
    return true;
  }
  const choices = overrideChoices(found, classMembers(lines, header));
  if (!choices.length) {
    showHint(view, "No methods to override");
    return true;
  }
  const ids = await chooseMembers(view, {
    title: "Select Methods to Override",
    members: choices.map(({ base, member }, i) => {
      const sig = member.lines.filter((l) => !l.startsWith("@")).join(" ");
      return {
        id: String(i),
        label: member.name,
        detail: sig.slice(sig.indexOf("(")).replace(/:\s*$/, ""),
        icon: member.abstract ? "gutter-implemented" : "gutter-overridden",
        group: base.name,
      };
    }),
  });
  if (!ids?.length) return true;
  if (!view.state.doc.eq(text)) return true;
  const chosen = ids.map((id) => choices[Number(id)]!);
  const current = topLevelBindings(lines);
  const imports = new Set<string>();
  for (const { base, member } of chosen)
    for (const i of neededImports(signatureNames(member), current, topLevelBindings(base.lines), base.module))
      imports.add(i);
  const owner = CLASS_NAME.exec(lines[header - 1]!)![1]!;
  insertMembers(
    view,
    lines,
    header,
    (indent, unit) => chosen.map(({ member }) => overrideText(member, owner, indent, unit)!).join("\n\n"),
    [...imports],
  );
  return true;
}

/** The bulb on a Python class header with bases. */
export function pythonMemberIntentions(view: EditorView): ContributedIntention[] {
  if (!isPython(view)) return [];
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  if (!CLASS.test(line.text) || !classBases(docLines(view.state.doc), line.number).length) return [];
  return [
    {
      id: "python.implementAbstract",
      label: "Implement abstract methods",
      icon: "bulb",
      run: () => void implementPythonAbstractMethods(view),
    },
  ];
}
