/**
 * Jinja2 template locals: the variables in lexical scope at the caret complete inside `{{ … }}`
 * and tag expressions — `{% for %}` targets and `loop` (with its properties after `loop.`),
 * `{% set %}` (inline, tuple and block), `{% with %}` variables, and `{% macro %}` parameters
 * and name. Comments, raw and `{% comment %}` blocks, strings, filter and tag names, end tags
 * and HTML outside the template delimiters get nothing.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";

/** The properties of Jinja's `loop` object, as Jinja documents them. */
const LOOP_PROPERTIES = [
  "index",
  "index0",
  "revindex",
  "revindex0",
  "first",
  "last",
  "length",
  "depth",
  "depth0",
  "previtem",
  "nextitem",
  "cycle",
  "changed",
] as const;

const VALID_FOR = /^\w*$/;
const KEYWORD = /^([A-Za-z_]\w*)/;
const IDENTIFIER = /^[A-Za-z_]\w*$/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const RAW_OPEN = /^\s*[-+]?\s*raw\s*[-+]?\s*$/;
const COMMENT_OPEN = /^\s*[-+]?\s*comment\s*[-+]?\s*$/;
const END_RAW = /\{%[-+]?\s*endraw\s*[-+]?%\}/;
const END_COMMENT = /\{%[-+]?\s*endcomment\s*[-+]?%\}/;

interface JinjaToken {
  /** Offset of `{%` or `{{`. */
  start: number;
  /** Offset just past the opening delimiter. */
  contentStart: number;
  /** Offset of the closing delimiter, or the end of the text when unclosed. */
  contentEnd: number;
  /** Offset past the closing delimiter when closed, else the end of the text. */
  end: number;
  closed: boolean;
}

interface JinjaScan {
  tags: JinjaToken[];
  expressions: JinjaToken[];
}

type BlockKind = "root" | "for" | "if" | "with" | "macro" | "setBlock";

interface Binding {
  name: string;
  /** Offset from which the name is in scope. */
  from: number;
}

interface Block {
  kind: BlockKind;
  bindings: Binding[];
  /** For a `for` block: offset of the `{% else %}` tag once the branch started. */
  elseStart?: number;
  inElse?: boolean;
}

interface Scope {
  names: string[];
  /** The `loop` object of an enclosing `{% for %}` body is in scope. */
  loop: boolean;
}

interface Part {
  text: string;
  /** Offset of the part's first character in the document. */
  start: number;
  /** Offset just past the part's last character in the document. */
  end: number;
}

interface WithItem extends Part {
  /** Index of the item's `=`, or -1. */
  eq: number;
}

interface ExpressionContext {
  /** Offset where the expression around the caret starts. */
  start: number;
  /** Names bound earlier in the same tag (the `{% with %}` items before the caret). */
  extra?: readonly string[];
}

function nextDelimiter(text: string, from: number): number {
  let best = -1;
  for (const open of ["{{", "{%", "{#"]) {
    const at = text.indexOf(open, from);
    if (at >= 0 && (best < 0 || at < best)) best = at;
  }
  return best;
}

/** Offset of `close` from `from`, skipping quoted strings; -1 when unclosed. */
function closeOf(text: string, from: number, close: string): number {
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (text.startsWith(close, i)) {
      return i;
    }
  }
  return -1;
}

/** Whether a Jinja string literal is open between `from` and `at`. */
function inString(text: string, from: number, at: number): boolean {
  let quote: string | null = null;
  for (let i = from; i < at && i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    }
  }
  return quote !== null;
}

/** The `{% %}` tags and `{{ }}` expressions of a template, skipping comments and raw/comment blocks. */
function scanJinja(text: string): JinjaScan {
  const tags: JinjaToken[] = [];
  const expressions: JinjaToken[] = [];
  let i = 0;
  while (i < text.length) {
    const at = nextDelimiter(text, i);
    if (at < 0) break;
    const open = text.slice(at, at + 2);
    if (open === "{#") {
      const close = text.indexOf("#}", at + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    const close = closeOf(text, at + 2, open === "{{" ? "}}" : "%}");
    const token: JinjaToken = {
      start: at,
      contentStart: at + 2,
      contentEnd: close < 0 ? text.length : close,
      end: close < 0 ? text.length : close + 2,
      closed: close >= 0,
    };
    if (open === "{{") {
      expressions.push(token);
      i = token.end;
      continue;
    }
    const content = text.slice(token.contentStart, token.contentEnd);
    const raw = RAW_OPEN.test(content);
    if (raw || COMMENT_OPEN.test(content)) {
      if (close < 0) break;
      const endTag = raw ? END_RAW : END_COMMENT;
      const end = endTag.exec(text.slice(close + 2));
      i = end ? close + 2 + end.index + end[0].length : text.length;
      continue;
    }
    tags.push(token);
    if (close < 0) break;
    i = token.end;
  }
  return { tags, expressions };
}

/** The trimmed tag content after the opening delimiter and any whitespace controls, with its offset. */
function tagBody(raw: string, contentStart: number): { body: string; start: number } {
  const lead = /^\s*[-+]?\s*/.exec(raw)![0].length;
  const end = raw.endsWith("-") || raw.endsWith("+") ? raw.length - 1 : raw.length;
  return { body: raw.slice(lead, end).trimEnd(), start: contentStart + lead };
}

/** Index of the next top-level `target` character from the start, skipping strings and brackets; -1 when absent. */
function findTopLevel(s: string, target: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      if (depth > 0) depth--;
      continue;
    }
    if (depth || c !== target) continue;
    if (target === "=") {
      // `==`, `!=`, `<=`, `>=` and `=>` are not the assignment operator.
      const prev = s[i - 1] ?? "";
      const next = s[i + 1] ?? "";
      if (next === "=" || next === ">" || "=!<>".includes(prev)) continue;
    }
    return i;
  }
  return -1;
}

/** Index of the top-level word `word` in `s`, respecting strings and brackets; -1 when absent. */
function findTopLevelWord(s: string, word: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      if (depth > 0) depth--;
      continue;
    }
    if (depth || !s.startsWith(word, i)) continue;
    const before = s[i - 1] ?? "";
    const after = s[i + word.length] ?? "";
    if (WORD_CHAR.test(before) || WORD_CHAR.test(after)) continue;
    return i;
  }
  return -1;
}

/** Split at top-level commas, keeping document offsets. */
function splitTopLevel(s: string, base: number): Part[] {
  const parts: Part[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  const push = (end: number) => {
    parts.push({ text: s.slice(start, end), start: base + start, end: base + end });
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "(" || c === "[" || c === "{") {
      depth++;
    } else if (c === ")" || c === "]" || c === "}") {
      if (depth > 0) depth--;
    } else if (c === "," && depth === 0) {
      push(i);
      start = i + 1;
    }
  }
  push(s.length);
  return parts;
}

/** Index of the `)` matching the `(` at `from`, or -1. */
function closingParen(s: string, from: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Target names in a `for` or `set` target list, ignoring malformed entries. */
function parseTargets(s: string): string[] {
  let inner = s.trim();
  if (inner.startsWith("(") && inner.endsWith(")") && closingParen(inner, 0) === inner.length - 1) {
    inner = inner.slice(1, -1);
  }
  const names: string[] = [];
  for (const part of splitTopLevel(inner, 0)) {
    const name = part.text.trim();
    if (IDENTIFIER.test(name)) names.push(name);
  }
  return names;
}

/** The targets of a `{% for %}` tag: the names before `in`. */
function forTargets(body: string): string[] {
  const rest = body.slice("for".length);
  const at = findTopLevelWord(rest, "in");
  const targets = parseTargets(at >= 0 ? rest.slice(0, at) : rest);
  return targets.filter((name) => name !== "recursive");
}

/** A `{% set %}` tag: `{% set x = 1 %}`, `{% set a, b = … %}` or block `{% set x %}…{% endset %}`. */
function parseSet(body: string): { names: string[]; inline: boolean } {
  const rest = body.slice("set".length);
  const eq = findTopLevel(rest, "=");
  if (eq >= 0) return { names: parseTargets(rest.slice(0, eq)), inline: true };
  return { names: parseTargets(rest), inline: false };
}

/** `{% with name=value, … %}` assignments with document offsets. */
function withItems(body: string, bodyStart: number): WithItem[] {
  const base = bodyStart + "with".length;
  return splitTopLevel(body.slice("with".length), base).map((part) => ({
    ...part,
    eq: findTopLevel(part.text, "="),
  }));
}

function withTargets(body: string, bodyStart: number): string[] {
  return withItems(body, bodyStart)
    .filter((item) => item.eq >= 0)
    .flatMap((item) => parseTargets(item.text.slice(0, item.eq)));
}

/** The names a `{% macro name(params) %}` tag binds in its body: the macro's name and its parameters. */
function macroBindings(body: string): string[] {
  const rest = body.slice("macro".length);
  const name = /^\s*([A-Za-z_]\w*)/.exec(rest)?.[1];
  const names = name ? [name] : [];
  const open = rest.indexOf("(");
  if (open < 0) return names;
  const close = closingParen(rest, open);
  const params = rest.slice(open + 1, close < 0 ? rest.length : close);
  for (const part of splitTopLevel(params, 0)) {
    const eq = findTopLevel(part.text, "=");
    const param = (eq >= 0 ? part.text.slice(0, eq) : part.text).trim();
    if (IDENTIFIER.test(param)) names.push(param);
  }
  return names;
}

/** The expression around the caret in a tag, or null when the caret is not in one of its expressions. */
function tagExpressionAt(body: string, bodyStart: number, pos: number): ExpressionContext | null {
  const keyword = KEYWORD.exec(body);
  if (!keyword) return null;
  const afterKeyword = bodyStart + keyword[0].length;
  // Right after `{%` (tag names): no expressions here.
  if (pos <= afterKeyword) return null;
  const rest = body.slice(keyword[0].length);
  switch (keyword[1]) {
    case "if":
    case "elif":
    case "include":
    case "extends":
      return { start: afterKeyword };
    case "for": {
      const at = findTopLevelWord(rest, "in");
      if (at < 0) return null;
      const start = afterKeyword + at + "in".length;
      return pos < start ? null : { start };
    }
    case "set": {
      const eq = findTopLevel(rest, "=");
      if (eq < 0) return null;
      const start = afterKeyword + eq + 1;
      return pos < start ? null : { start };
    }
    case "with": {
      const items = withItems(body, bodyStart);
      let earlier: string[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        if (i === items.length - 1 || pos <= item.end) {
          if (item.eq < 0) return null;
          const start = item.start + item.eq + 1;
          return pos < start ? null : { start, extra: earlier };
        }
        if (item.eq >= 0) earlier = earlier.concat(parseTargets(item.text.slice(0, item.eq)));
      }
      return null;
    }
    case "call": {
      const trimmed = rest.trimStart();
      let start = afterKeyword;
      if (trimmed.startsWith("(")) {
        const close = closingParen(rest, rest.length - trimmed.length);
        if (close < 0) return null;
        start = afterKeyword + close + 1;
        if (pos < start) return null;
      }
      return { start };
    }
    default:
      return null;
  }
}

/** Register a `{% set %}` binding in the innermost block that scopes variables (`if` does not scope). */
function addBinding(stack: Block[], name: string, from: number): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    const block = stack[i]!;
    if (block.kind === "if") continue;
    block.bindings.push({ name, from });
    return;
  }
}

function popTo(stack: Block[], kind: BlockKind): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i]!.kind !== kind) continue;
    stack.length = i;
    return;
  }
}

function applyTag(stack: Block[], text: string, tag: JinjaToken): void {
  const { body, start } = tagBody(text.slice(tag.contentStart, tag.contentEnd), tag.contentStart);
  const keyword = KEYWORD.exec(body)?.[1] ?? "";
  switch (keyword) {
    case "for": {
      const names = [...forTargets(body), "loop"];
      stack.push({ kind: "for", bindings: names.map((name) => ({ name, from: tag.end })) });
      break;
    }
    case "else": {
      const top = stack[stack.length - 1];
      if (top?.kind === "for" && top.elseStart === undefined) {
        top.elseStart = tag.start;
        top.inElse = true;
      }
      break;
    }
    case "endfor":
      popTo(stack, "for");
      break;
    case "if":
      stack.push({ kind: "if", bindings: [] });
      break;
    case "endif":
      popTo(stack, "if");
      break;
    case "set": {
      const set = parseSet(body);
      for (const name of set.names) addBinding(stack, name, tag.end);
      if (!set.inline) stack.push({ kind: "setBlock", bindings: [] });
      break;
    }
    case "endset":
      popTo(stack, "setBlock");
      break;
    case "with":
      stack.push({
        kind: "with",
        bindings: withTargets(body, start).map((name) => ({ name, from: tag.end })),
      });
      break;
    case "endwith":
      popTo(stack, "with");
      break;
    case "macro":
      stack.push({
        kind: "macro",
        bindings: macroBindings(body).map((name) => ({ name, from: tag.end })),
      });
      break;
    case "endmacro":
      popTo(stack, "macro");
      break;
    default:
      break;
  }
}

/** The blocks open at `pos`, from the root down to the innermost one. */
function activeScopes(text: string, tags: readonly JinjaToken[], pos: number): Block[] {
  const stack: Block[] = [{ kind: "root", bindings: [] }];
  for (const tag of tags) {
    if (!tag.closed || tag.end > pos) break;
    applyTag(stack, text, tag);
  }
  return stack;
}

/** The names in scope at `pos` and whether a `loop` object is. */
function visibleAt(stack: readonly Block[], pos: number): Scope {
  const names = new Set<string>();
  let loop = false;
  for (const block of stack) {
    if (block.kind === "for" && !block.inElse) loop = true;
    for (const binding of block.bindings) {
      if (binding.from > pos) continue;
      // Loop targets and `loop` end at `{% else %}`; sets made in the else branch stay.
      if (block.kind === "for" && block.inElse && block.elseStart !== undefined && binding.from <= block.elseStart) {
        continue;
      }
      names.add(binding.name);
    }
  }
  return { names: [...names], loop };
}

/** Completion in the expression starting at `start`: locals, or `loop`'s properties after `loop.`. */
function expressionCompletion(
  text: string,
  start: number,
  pos: number,
  scope: Scope,
  extra: readonly string[] = [],
): CompletionResult | null {
  if (inString(text, start, pos)) return null;
  const before = text.slice(start, pos);
  const typed = /\w*$/.exec(before)![0];
  const wordFrom = pos - typed.length;
  const head = before.slice(0, before.length - typed.length).replace(/\s+$/, "");
  // Filter names are not template variables.
  if (head.endsWith("|")) return null;
  if (head.endsWith(".")) {
    const receiver = /(?:^|[^.\w])([A-Za-z_]\w*)$/.exec(head.slice(0, -1))?.[1];
    if (receiver !== "loop" || !scope.loop) return null;
    return {
      from: wordFrom,
      validFor: VALID_FOR,
      options: LOOP_PROPERTIES.map((label) => ({ label, type: "property" })),
    };
  }
  const all = new Set<string>(scope.names);
  for (const name of extra) all.add(name);
  if (!all.size) return null;
  return {
    from: wordFrom,
    validFor: VALID_FOR,
    options: [...all].sort().map((label) => ({ label, type: "variable" })),
  };
}

/** Completion source for the template locals in scope at the caret. */
export function variableCompletion(ctx: CompletionContext): CompletionResult | null {
  const { pos } = ctx;
  const text = ctx.state.doc.toString();
  const scan = scanJinja(text);
  const expr = scan.expressions.find((token) => pos >= token.contentStart && pos <= token.contentEnd);
  const tag = expr ? undefined : scan.tags.find((token) => pos >= token.contentStart && pos <= token.contentEnd);
  if (!expr && !tag) return null;
  const scope = visibleAt(activeScopes(text, scan.tags, pos), pos);
  if (expr) return expressionCompletion(text, expr.contentStart, pos, scope);
  if (!tag) return null;
  const { body, start } = tagBody(text.slice(tag.contentStart, tag.contentEnd), tag.contentStart);
  const context = tagExpressionAt(body, start, pos);
  return context ? expressionCompletion(text, context.start, pos, scope, context.extra) : null;
}

export function variableCompletionExtension(doc: EditorDocContext): Extension {
  if ((doc.language !== "jinja" && doc.language !== "jinja-html") || doc.virtual || doc.readOnly) return [];
  return EditorState.languageData.of(() => [{ openideaCompletion: variableCompletion }]);
}
