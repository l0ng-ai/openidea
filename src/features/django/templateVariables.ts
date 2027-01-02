/**
 * Django template local variables: completion and Go to Declaration for the variables bound by
 * enclosing `{% for %}` and `{% with %}` tags and by `... as var` tags (`url`, `trans`,
 * `blocktrans`, `cycle`, `regroup`, an app's own tags, ...), plus the synthetic `forloop` object and its
 * properties. Comments, `comment` / `verbatim` content, strings, filter names and end tags are
 * skipped; loop bindings and `forloop` are hidden in a loop's `{% empty %}` branch.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension, type Text } from "@codemirror/state";
import type { EditorDocContext, NavigationMatch } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { position } from "./pyscan";
import { templateText } from "./templateSnapshot";

const FORLOOP_PROPERTIES = ["counter", "counter0", "first", "last", "parentloop", "revcounter", "revcounter0"];
const FORLOOP_COUNTERS = new Set(["counter", "counter0", "revcounter", "revcounter0"]);
const EXPRESSION_TAGS = new Set([
  "if",
  "elif",
  "for",
  "with",
  "ifchanged",
  "firstof",
  "cycle",
  "url",
  "trans",
  "translate",
  "blocktrans",
  "blocktranslate",
  "regroup",
  "widthratio",
]);
const AS_BINDING_TAGS = new Set(["url", "trans", "translate", "cycle", "firstof", "regroup", "widthratio"]);
const BLOCKTRANS_TAGS = new Set(["blocktrans", "blocktranslate"]);
const IF_KEYWORDS = new Set(["and", "or", "not", "in", "is", "True", "False", "None"]);
const TRANSLATE_KEYWORDS = new Set(["noop", "trimmed", "context"]);
const BLOCKTRANS_KEYWORDS = new Set(["with", "count", "context", "trimmed", "noop", "as", "asvar", "plural"]);
const VALID_FOR = /^\w*$/;

export type TemplateVariableKind = "for" | "with" | "as";

export interface TemplateVariable {
  name: string;
  /** Offsets of the binding identifier in its tag. */
  from: number;
  to: number;
  kind: TemplateVariableKind;
  /** Offset from which the variable is bound (`Infinity` until a block tag's end tag). */
  activeFrom: number;
}

export interface TemplateScope {
  kind: "template" | "for" | "with";
  from: number;
  to: number;
  bindings: TemplateVariable[];
  /** For a `for` loop: the branch after its `{% empty %}` tag. */
  emptyFrom: number | null;
  emptyTo: number | null;
}

export interface TemplateToken {
  kind: "ident" | "string" | "number" | "punct";
  value: string;
  from: number;
  to: number;
  /** Whether a string token found its closing quote. */
  closed?: boolean;
}

export interface TemplateElement {
  kind: "tag" | "interpolation";
  from: number;
  to: number;
  contentFrom: number;
  contentTo: number;
  tokens: TemplateToken[];
  /** The tag keyword token of a tag; null for an interpolation. */
  name: TemplateToken | null;
}

export interface ParsedTemplateVariables {
  scopes: TemplateScope[];
  elements: TemplateElement[];
}

function isNameStart(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 161;
}

function isNamePart(ch: string | undefined): boolean {
  if (!ch) return false;
  return isNameStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string | undefined): boolean {
  return !!ch && ch >= "0" && ch <= "9";
}

function isPunct(token: TemplateToken | undefined, value: string): token is TemplateToken {
  return token?.kind === "punct" && token.value === value;
}

function isIdent(token: TemplateToken | undefined, value?: string): token is TemplateToken {
  return token?.kind === "ident" && (value === undefined || token.value === value);
}

function tokenize(text: string, from: number, to: number): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  let i = from;
  while (i < to) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const start = i;
    if (c === "'" || c === '"') {
      i++;
      let closed = false;
      while (i < to) {
        const ch = text[i]!;
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === c) {
          i++;
          closed = true;
          break;
        }
        if (ch === "\n") break;
        i++;
      }
      if (i > to) i = to;
      tokens.push({ kind: "string", value: text.slice(start, i), from: start, to: i, closed });
      continue;
    }
    if (isNameStart(c)) {
      i++;
      while (i < to && isNamePart(text[i])) i++;
      tokens.push({ kind: "ident", value: text.slice(start, i), from: start, to: i });
      continue;
    }
    if (isDigit(c)) {
      i++;
      while (i < to && (isDigit(text[i]) || text[i] === ".")) i++;
      tokens.push({ kind: "number", value: text.slice(start, i), from: start, to: i });
      continue;
    }
    i++;
    tokens.push({ kind: "punct", value: c, from: start, to: i });
  }
  return tokens;
}

function tagNameToken(tokens: readonly TemplateToken[]): TemplateToken | null {
  const first = tokens[0];
  return first?.kind === "ident" ? first : null;
}

interface ReadTag {
  to: number;
  contentFrom: number;
  contentTo: number;
  tokens: TemplateToken[];
  name: TemplateToken | null;
}

function readTag(text: string, start: number): ReadTag {
  let i = start + 2;
  if (text[i] === "-") i++;
  const contentFrom = i;
  let quote: string | null = null;
  while (i < text.length) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === quote || c === "\n") quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      i++;
      continue;
    }
    if (c === "%" && text[i + 1] === "}") {
      const contentTo = text[i - 1] === "-" && i - 1 >= contentFrom ? i - 1 : i;
      const tokens = tokenize(text, contentFrom, contentTo);
      return { to: i + 2, contentFrom, contentTo, tokens, name: tagNameToken(tokens) };
    }
    i++;
  }
  const newline = text.indexOf("\n", contentFrom);
  const to = newline < 0 ? text.length : newline;
  const tokens = tokenize(text, contentFrom, to);
  return { to, contentFrom, contentTo: to, tokens, name: tagNameToken(tokens) };
}

interface ReadInterpolation {
  to: number;
  contentFrom: number;
  contentTo: number;
  tokens: TemplateToken[];
}

function readInterpolation(text: string, start: number): ReadInterpolation {
  let i = start + 2;
  if (text[i] === "-") i++;
  const contentFrom = i;
  let quote: string | null = null;
  while (i < text.length) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === quote || c === "\n") quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      i++;
      continue;
    }
    if (c === "}" && text[i + 1] === "}") {
      const contentTo = text[i - 1] === "-" && i - 1 >= contentFrom ? i - 1 : i;
      const tokens = tokenize(text, contentFrom, contentTo);
      return { to: i + 2, contentFrom, contentTo, tokens };
    }
    i++;
  }
  const newline = text.indexOf("\n", contentFrom);
  const to = newline < 0 ? text.length : newline;
  return { to, contentFrom, contentTo: to, tokens: tokenize(text, contentFrom, to) };
}

function nextElementStart(text: string, from: number): number {
  let at = -1;
  for (const open of ["{{", "{%", "{#"]) {
    const found = text.indexOf(open, from);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  return at;
}

function makeVariable(token: TemplateToken, kind: TemplateVariableKind, activeFrom: number): TemplateVariable {
  return { name: token.value, from: token.from, to: token.to, kind, activeFrom };
}

function forBindings(args: readonly TemplateToken[], activeFrom: number): TemplateVariable[] {
  const inIndex = args.findIndex((token) => isIdent(token, "in"));
  if (inIndex < 0) return [];
  const out: TemplateVariable[] = [];
  for (let i = 0; i < inIndex; i++) {
    const token = args[i]!;
    if (token.kind === "ident") out.push(makeVariable(token, "for", activeFrom));
  }
  return out;
}

function withBindings(args: readonly TemplateToken[], activeFrom: number): TemplateVariable[] {
  const out: TemplateVariable[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    const token = args[i]!;
    if (isIdent(token) && isPunct(args[i + 1], "=")) out.push(makeVariable(token, "with", activeFrom));
  }
  if (out.length) return out;
  const asIndex = args.findIndex((token) => isIdent(token, "as"));
  const nameToken = asIndex >= 0 ? args[asIndex + 1] : undefined;
  if (isIdent(nameToken)) out.push(makeVariable(nameToken, "with", activeFrom));
  return out;
}

/** The name a `... as var` or `{% blocktrans asvar var %}` tag assigns to, when present. */
function asBindingName(args: readonly TemplateToken[], blocktrans: boolean): TemplateToken | null {
  for (let i = 0; i < args.length - 1; i++) {
    const token = args[i]!;
    if (!isIdent(token)) continue;
    if (token.value !== "as" && !(blocktrans && token.value === "asvar")) continue;
    const nameToken = args[i + 1];
    if (isIdent(nameToken)) return nameToken;
  }
  return null;
}

/** Parses the template's tags, variables and scopes for `{% for %}` / `{% with %}` bindings. */
export function parseTemplateVariables(text: string): ParsedTemplateVariables {
  const root: TemplateScope = {
    kind: "template",
    from: 0,
    to: text.length + 1,
    bindings: [],
    emptyFrom: null,
    emptyTo: null,
  };
  const scopes: TemplateScope[] = [root];
  const stack: TemplateScope[] = [];
  const elements: TemplateElement[] = [];
  const pendingBlocktrans: Array<{ endName: string; binding: TemplateVariable }> = [];
  const currentScope = () => stack[stack.length - 1] ?? root;
  const openEnd = text.length + 1;

  const closeScopes = (kind: "for" | "with", at: number) => {
    let index = -1;
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i]!.kind === kind) {
        index = i;
        break;
      }
    }
    if (index < 0) return;
    for (let i = stack.length - 1; i >= index; i--) {
      const scope = stack[i]!;
      scope.to = at;
      if (scope.emptyFrom !== null) scope.emptyTo = at;
    }
    stack.length = index;
  };

  let i = 0;
  while (i < text.length) {
    const start = nextElementStart(text, i);
    if (start < 0) break;
    i = start;
    if (text.startsWith("{#", i)) {
      const close = text.indexOf("#}", i + 2);
      const lineEnd = text.indexOf("\n", i + 2);
      i = close >= 0 && (lineEnd < 0 || close < lineEnd) ? close + 2 : lineEnd < 0 ? text.length : lineEnd;
      continue;
    }
    if (text.startsWith("{{", i)) {
      const interpolation = readInterpolation(text, i);
      elements.push({
        kind: "interpolation",
        from: i,
        to: interpolation.to,
        contentFrom: interpolation.contentFrom,
        contentTo: interpolation.contentTo,
        tokens: interpolation.tokens,
        name: null,
      });
      i = Math.max(interpolation.to, i + 2);
      continue;
    }
    const tagStart = i;
    const tag = readTag(text, tagStart);
    const tagName = tag.name?.value ?? "";
    if (tagName === "comment" || tagName === "verbatim") {
      const endName = `end${tagName}`;
      let end = text.length;
      let j = tag.to;
      while (j < text.length) {
        const next = text.indexOf("{%", j);
        if (next < 0) break;
        const closing = readTag(text, next);
        if (closing.name?.value === endName) {
          end = closing.to;
          break;
        }
        j = Math.max(closing.to, next + 2);
      }
      i = Math.max(end, tagStart + 2);
      continue;
    }
    elements.push({
      kind: "tag",
      from: tagStart,
      to: tag.to,
      contentFrom: tag.contentFrom,
      contentTo: tag.contentTo,
      tokens: tag.tokens,
      name: tag.name,
    });
    const args = tag.tokens.slice(1);
    const scopeFrom = tag.to;
    if (tagName === "for" || tagName === "with") {
      const bindings = tagName === "for" ? forBindings(args, scopeFrom) : withBindings(args, scopeFrom);
      const scope: TemplateScope = {
        kind: tagName,
        from: scopeFrom,
        to: openEnd,
        bindings,
        emptyFrom: null,
        emptyTo: null,
      };
      stack.push(scope);
      scopes.push(scope);
    } else if (tagName === "empty") {
      let target: TemplateScope | null = null;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.kind === "for") {
          target = stack[k]!;
          break;
        }
      }
      if (target && target.emptyFrom === null) {
        target.emptyFrom = tag.to;
        target.emptyTo = openEnd;
      }
    } else if (tagName === "endfor" || tagName === "endwith") {
      closeScopes(tagName === "endfor" ? "for" : "with", tagStart);
    } else if (BLOCKTRANS_TAGS.has(tagName)) {
      const nameToken = asBindingName(args, true);
      if (nameToken) {
        const binding = makeVariable(nameToken, "as", Number.POSITIVE_INFINITY);
        currentScope().bindings.push(binding);
        pendingBlocktrans.push({ endName: `end${tagName}`, binding });
      }
    } else if (AS_BINDING_TAGS.has(tagName)) {
      const nameToken = asBindingName(args, false);
      if (nameToken) currentScope().bindings.push(makeVariable(nameToken, "as", scopeFrom));
    } else if (tagName !== "include" && args.length > 1 && isIdent(args[args.length - 2], "as")) {
      // `static`, `now`, `get_current_language` and an app's own simple tags end with `as var`.
      const nameToken = args[args.length - 1];
      if (isIdent(nameToken)) currentScope().bindings.push(makeVariable(nameToken, "as", scopeFrom));
    }
    if (tagName === "endblocktrans" || tagName === "endblocktranslate") {
      for (let k = pendingBlocktrans.length - 1; k >= 0; k--) {
        if (pendingBlocktrans[k]!.endName === tagName) {
          pendingBlocktrans[k]!.binding.activeFrom = tag.to;
          pendingBlocktrans.splice(k, 1);
          break;
        }
      }
    }
    i = Math.max(tag.to, tagStart + 2);
  }
  return { scopes, elements };
}

const parsedByDoc = new WeakMap<Text, ParsedTemplateVariables>();

/** One scan per document snapshot, shared by the completion sources that run on the same state. */
export function parsedTemplateVariables(doc: Text): ParsedTemplateVariables {
  let parsed = parsedByDoc.get(doc);
  if (!parsed) {
    parsed = parseTemplateVariables(templateText(doc));
    parsedByDoc.set(doc, parsed);
  }
  return parsed;
}

/** Receiver identifiers of a member expression ending in the `.` at `dotIndex`, when it is a `forloop` chain. */
function receiverChain(tokens: readonly TemplateToken[], dotIndex: number): string[] | null {
  const parts: string[] = [];
  let i = dotIndex - 1;
  const first = tokens[i];
  if (!first || first.kind !== "ident") return null;
  parts.unshift(first.value);
  i--;
  while (i >= 1 && isPunct(tokens[i], ".")) {
    const ident = tokens[i - 1];
    if (!ident || ident.kind !== "ident") return null;
    parts.unshift(ident.value);
    i -= 2;
  }
  if (parts[0] !== "forloop" || parts.slice(1).some((part) => part !== "parentloop")) return null;
  return parts;
}

interface CursorScan {
  wordIndex: number;
  prevIndex: number;
  from: number;
  member: string[] | null;
}

/** The word, filter or member context at `pos` in an expression's tokens; null outside variable positions. */
function scanCursor(tokens: readonly TemplateToken[], pos: number): CursorScan | null {
  let wordIndex = -1;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "string" && pos > token.from && pos <= token.to) return null;
    if (token.kind === "number" && pos >= token.from && pos <= token.to) return null;
    if (token.kind === "ident" && token.from <= pos && pos <= token.to) wordIndex = i;
  }
  let prevIndex = wordIndex - 1;
  if (wordIndex < 0) {
    prevIndex = -1;
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (tokens[i]!.to <= pos) {
        prevIndex = i;
        break;
      }
    }
  }
  const prev = prevIndex >= 0 ? tokens[prevIndex] : undefined;
  if (isPunct(prev, "|")) return null;
  let member: string[] | null = null;
  if (isPunct(prev, ".")) {
    const chain = receiverChain(tokens, prevIndex);
    if (!chain) return null;
    member = chain;
  }
  const word = wordIndex >= 0 ? tokens[wordIndex] : undefined;
  return { wordIndex, prevIndex, from: word ? word.from : pos, member };
}

function targetIndexes(tokens: readonly TemplateToken[]): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < tokens.length - 1; i++) {
    if (isIdent(tokens[i]) && isPunct(tokens[i + 1], "=")) out.add(i);
  }
  return out;
}

function asKeywordIndex(tokens: readonly TemplateToken[], blocktrans: boolean): number {
  return tokens.findIndex(
    (token) => token.kind === "ident" && (token.value === "as" || (blocktrans && token.value === "asvar")),
  );
}

/** Whether a position in a tag's arguments is an expression slot rather than a keyword or binding name. */
function tagAllowsExpression(tag: string, tokens: readonly TemplateToken[], scan: CursorScan, pos: number): boolean {
  const { wordIndex, prevIndex } = scan;
  const word = wordIndex >= 0 ? tokens[wordIndex] : undefined;
  const prev = prevIndex >= 0 ? tokens[prevIndex] : undefined;

  if (tag === "for") {
    const inIndex = tokens.findIndex((token) => isIdent(token, "in"));
    if (inIndex < 0) return false;
    if (pos <= tokens[inIndex]!.to) return false;
    return !isIdent(word, "reversed");
  }

  if (tag === "with") {
    const asIndex = tokens.findIndex((token) => isIdent(token, "as"));
    if (asIndex >= 0 && pos >= tokens[asIndex]!.from) return false;
    const targets = targetIndexes(tokens);
    if (wordIndex >= 0) return !targets.has(wordIndex);
    const nextIndex = tokens.findIndex((token) => token.from >= pos);
    return nextIndex < 0 || !targets.has(nextIndex);
  }

  if (BLOCKTRANS_TAGS.has(tag)) {
    const asIndex = asKeywordIndex(tokens, true);
    if (asIndex >= 0 && pos >= tokens[asIndex]!.from) return false;
    const targets = targetIndexes(tokens);
    if (wordIndex >= 0) {
      if (targets.has(wordIndex)) return false;
      if (isIdent(word) && BLOCKTRANS_KEYWORDS.has(word.value)) return false;
    } else {
      const nextIndex = tokens.findIndex((token) => token.from >= pos);
      if (nextIndex >= 0 && targets.has(nextIndex)) return false;
    }
    return !isIdent(prev) || (prev.value !== "with" && prev.value !== "count" && prev.value !== "context");
  }

  if (AS_BINDING_TAGS.has(tag)) {
    const asIndex = asKeywordIndex(tokens, false);
    if (asIndex >= 0 && pos >= tokens[asIndex]!.from) return false;
    if (tag === "regroup" && isIdent(word, "by")) return false;
    if ((tag === "trans" || tag === "translate") && isIdent(word) && TRANSLATE_KEYWORDS.has(word.value)) {
      return false;
    }
    return true;
  }

  if (tag === "if" || tag === "elif") {
    return !(isIdent(word) && IF_KEYWORDS.has(word.value));
  }

  return true;
}

interface ExpressionSite {
  word: TemplateToken | null;
  from: number;
  member: string[] | null;
}

function expressionSiteAt(parsed: ParsedTemplateVariables, pos: number): ExpressionSite | null {
  for (const element of parsed.elements) {
    if (pos < element.contentFrom || pos > element.contentTo) continue;
    if (element.kind === "tag") {
      if (!element.name) return null;
      if (pos <= element.name.to) return null;
      if (!EXPRESSION_TAGS.has(element.name.value)) return null;
      const tokens = element.tokens.slice(1);
      const scan = scanCursor(tokens, pos);
      if (!scan) return null;
      if (!tagAllowsExpression(element.name.value, tokens, scan, pos)) return null;
      return {
        word: scan.wordIndex >= 0 ? (tokens[scan.wordIndex] ?? null) : null,
        from: scan.from,
        member: scan.member,
      };
    }
    const tokens = element.tokens;
    const scan = scanCursor(tokens, pos);
    if (!scan) return null;
    return {
      word: scan.wordIndex >= 0 ? (tokens[scan.wordIndex] ?? null) : null,
      from: scan.from,
      member: scan.member,
    };
  }
  return null;
}

function inEmptyBranch(scope: TemplateScope, offset: number): boolean {
  return (
    scope.kind === "for" &&
    scope.emptyFrom !== null &&
    scope.emptyTo !== null &&
    offset >= scope.emptyFrom &&
    offset < scope.emptyTo
  );
}

/** Loop bindings and `forloop` are hidden in `{% empty %}`; assignments made there stay. */
function bindingVisible(scope: TemplateScope, binding: TemplateVariable, offset: number): boolean {
  if (binding.activeFrom > offset) return false;
  if (inEmptyBranch(scope, offset) && scope.emptyFrom !== null) {
    return binding.kind !== "for" && binding.from >= scope.emptyFrom;
  }
  return true;
}

function activeScopesAt(parsed: ParsedTemplateVariables, offset: number): TemplateScope[] {
  const out: TemplateScope[] = [];
  for (const scope of parsed.scopes) {
    if (offset < scope.from || offset >= scope.to) continue;
    // An unclosed opening tag ends where its expression does: the scope starts after it.
    if (scope.kind !== "template" && offset <= scope.from) continue;
    out.push(scope);
  }
  out.sort((a, b) => b.from - a.from);
  return out;
}

type VisibleKind = TemplateVariableKind | "forloop";

interface VisibleVariable {
  name: string;
  kind: VisibleKind;
}

function visibleVariables(parsed: ParsedTemplateVariables, offset: number): VisibleVariable[] {
  const seen = new Set<string>();
  const out: VisibleVariable[] = [];
  for (const scope of activeScopesAt(parsed, offset)) {
    for (let i = scope.bindings.length - 1; i >= 0; i--) {
      const binding = scope.bindings[i]!;
      if (!bindingVisible(scope, binding, offset) || seen.has(binding.name)) continue;
      seen.add(binding.name);
      out.push({ name: binding.name, kind: binding.kind });
    }
    if (scope.kind === "for" && !inEmptyBranch(scope, offset) && !seen.has("forloop")) {
      seen.add("forloop");
      out.push({ name: "forloop", kind: "forloop" });
    }
  }
  return out;
}

function activeForDepth(parsed: ParsedTemplateVariables, offset: number): number {
  let depth = 0;
  for (const scope of activeScopesAt(parsed, offset)) {
    if (scope.kind === "for" && !inEmptyBranch(scope, offset)) depth++;
  }
  return depth;
}

function findBinding(parsed: ParsedTemplateVariables, name: string, offset: number): TemplateVariable | null {
  for (const scope of activeScopesAt(parsed, offset)) {
    for (let i = scope.bindings.length - 1; i >= 0; i--) {
      const binding = scope.bindings[i]!;
      if (binding.name === name && bindingVisible(scope, binding, offset)) return binding;
    }
  }
  return null;
}

function variableDetail(kind: VisibleKind): string {
  if (kind === "for") return tx`for loop variable`;
  if (kind === "with") return tx`with variable`;
  if (kind === "as") return tx`assigned variable`;
  return tx`loop object`;
}

/** Completion of the enclosing template variables in `{{ ... }}` and tag expressions. */
export function templateVariableCompletion(ctx: CompletionContext): CompletionResult | null {
  const parsed = parsedTemplateVariables(ctx.state.doc);
  const site = expressionSiteAt(parsed, ctx.pos);
  if (!site) return null;
  if (site.member) {
    if (activeForDepth(parsed, ctx.pos) < site.member.length) return null;
    return {
      from: site.from,
      validFor: VALID_FOR,
      options: FORLOOP_PROPERTIES.map((label) => ({
        label,
        type: "property",
        detail: FORLOOP_COUNTERS.has(label) ? tx`loop counter` : tx`loop property`,
        boost: 50,
      })),
    };
  }
  const variables = visibleVariables(parsed, ctx.pos);
  if (!variables.length) return null;
  const options = variables.map(({ name, kind }) => ({
    label: name,
    type: "variable",
    detail: variableDetail(kind),
    boost: 50,
  }));
  options.sort((a, b) => a.label.localeCompare(b.label));
  return { from: site.from, validFor: VALID_FOR, options };
}

export function djangoTemplateVariableCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "django-html" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: templateVariableCompletion }])
    : [];
}

function navigationFromParsed(
  path: string,
  text: string,
  parsed: ParsedTemplateVariables,
  offset: number,
): NavigationMatch | null {
  const site = expressionSiteAt(parsed, offset);
  if (!site || site.member || !site.word) return null;
  const binding = findBinding(parsed, site.word.value, offset);
  if (!binding) return null;
  return {
    from: site.word.from,
    to: site.word.to,
    targets: [
      {
        path,
        range: { start: position(text, binding.from), end: position(text, binding.to) },
        name: binding.name,
      },
    ],
  };
}

/** Go to Declaration from a template variable use to the identifier binding it in its tag. */
export function templateVariableNavigation(path: string, text: string, offset: number): NavigationMatch | null {
  if (offset < 0 || offset > text.length) return null;
  return navigationFromParsed(path, text, parseTemplateVariables(text), offset);
}

/** Go to Declaration from a variable use in a document snapshot, reusing the shared parse. */
export function templateVariableNavigationIn(path: string, doc: Text, offset: number): NavigationMatch | null {
  if (offset < 0 || offset > doc.length) return null;
  const text = templateText(doc);
  return navigationFromParsed(path, text, parsedTemplateVariables(doc), offset);
}
