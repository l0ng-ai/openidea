/**
 * External tokens of `twig.grammar`: the text between template elements, the comments, the
 * raw content of `verbatim`, the start of each tag, classified by its name against the blocks
 * open around it, and the words inside a tag, which mean different things in different places.
 */
import { ContextTracker, ExternalTokenizer, type InputStream, type Stack } from "@lezer/lr";
import {
  BooleanLiteral,
  BraceR,
  BuiltinVariable,
  Comment,
  Element,
  EndTagStart,
  FilterName,
  IgnoreMissing,
  InterpolationEnd,
  InterpolationStart,
  JoiningWord,
  Keyword,
  MidTagStart,
  Not,
  Null,
  OpenTagStart,
  PropertyName,
  TagEnd,
  TagName,
  TagStart,
  Text,
  VariableName,
  VerbatimBody,
  VerbatimElement,
  VerbatimTagStart,
  stringStart,
  wholeString,
} from "./parser.terms";

const QUOTE = 34,
  HASH = 35,
  PERCENT = 37,
  APOSTROPHE = 39,
  COMMA = 44,
  DASH = 45,
  EQUALS = 61,
  BACKSLASH = 92,
  BRACE_L = 123,
  BRACE_R = 125,
  TILDE = 126;

/** Block tags of Twig, its extra packages and Symfony, with the middle tags each one allows. */
export const BLOCK_TAGS: ReadonlyMap<string, readonly string[]> = new Map([
  ["apply", []],
  ["autoescape", []],
  ["block", []],
  ["cache", []],
  ["embed", []],
  ["filter", []],
  ["for", ["else"]],
  ["guard", ["else"]],
  ["if", ["elseif", "else"]],
  ["macro", []],
  ["sandbox", []],
  ["set", []],
  ["spaceless", []],
  ["stopwatch", []],
  ["trans", ["plural"]], // `plural` is Drupal's
  ["with", []],
]);

/** Operators written as words, each with the second word it needs or may have. */
const OPERATOR_WORDS: ReadonlyMap<string, { next: readonly string[]; required?: boolean }> = new Map([
  ["and", { next: [] }],
  ["or", { next: [] }],
  ["xor", { next: [] }],
  ["b-and", { next: [] }],
  ["b-or", { next: [] }],
  ["b-xor", { next: [] }],
  ["in", { next: [] }],
  ["not", { next: ["in"], required: true }],
  ["is", { next: ["not"] }],
  ["matches", { next: [] }],
  ["starts", { next: ["with"], required: true }],
  ["ends", { next: ["with"], required: true }],
  ["has", { next: ["some", "every"], required: true }],
]);

/** Words between the parts of a tag: `{% include "a" with vars only %}`. */
const CLAUSE_WORDS = new Set(["as", "from", "if", "import", "into", "only", "with"]);

/** Variables Twig defines itself. */
const BUILTIN_VARIABLES = new Set(["loop", "_self", "_context", "_charset"]);

/** The block tags open around a position, innermost first. */
class Block {
  readonly hash: number;
  constructor(
    readonly name: string,
    readonly parent: Block | null,
  ) {
    let hash = parent ? parent.hash : 0;
    for (let i = 0; i < name.length; i++) hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
    this.hash = hash;
  }
}

const isNameStart = (ch: number) => (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95 || ch >= 0x80;
const isName = (ch: number) => isNameStart(ch) || (ch >= 48 && ch <= 57);
const isSpace = (ch: number) => ch == 32 || ch == 9 || ch == 10 || ch == 13;
const isTrim = (ch: number) => ch == DASH || ch == TILDE;

/** The offset of the first character at or after `i` that is not in a space or a `# …` comment. */
function skipSpace(input: InputStream, i: number): number {
  for (let comment = false, ch; (ch = input.peek(i)) >= 0; i++) {
    if (ch == HASH) comment = true;
    else if (ch == 10) comment = false;
    else if (!comment && !isSpace(ch)) break;
  }
  return i;
}

/** The name `i` code units ahead, or "". */
function nameAt(input: InputStream, i: number): string {
  let name = "";
  for (let ch; (name ? isName : isNameStart)((ch = input.peek(i))); i++) name += String.fromCharCode(ch);
  return name;
}

/** The length of a `{%` or `{{` with its whitespace control: `{%-`, `{{~`. */
const startLength = (input: InputStream) => (isTrim(input.peek(2)) ? 3 : 2);

const tagName = (input: InputStream) => nameAt(input, skipSpace(input, startLength(input)));

const tagAt = (input: InputStream) => input.next == BRACE_L && input.peek(1) == PERCENT;

/** Whether `{{`, `{%` or `{#` starts here. */
function elementStart(input: InputStream): boolean {
  if (input.next != BRACE_L) return false;
  const next = input.peek(1);
  return next == BRACE_L || next == PERCENT || next == HASH;
}

/** The length of the `close` + `}` here with its whitespace control (`%}`, `-}}`), or 0. */
function endLength(input: InputStream, close: number): number {
  const i = isTrim(input.next) ? 1 : 0;
  return input.peek(i) == close && input.peek(i + 1) == BRACE_R ? i + 2 : 0;
}

export const blocks = new ContextTracker<Block | null>({
  start: null,
  shift(context, term, _stack, input) {
    return term == OpenTagStart || term == VerbatimTagStart ? new Block(tagName(input), context) : context;
  },
  reduce(context, term) {
    return (term == Element || term == VerbatimElement) && context ? context.parent : context;
  },
  hash: (context) => (context ? context.hash : 0),
  strict: false,
});

/** For tokenizers that ask the parse state which token fits. */
const CONTEXTUAL = { contextual: true };

/** `{# … #}`, over any number of lines. */
export const comment = new ExternalTokenizer((input) => {
  if (input.next != BRACE_L || input.peek(1) != HASH) return;
  input.advance(2);
  for (let ch; (ch = input.peek(0)) >= 0; input.advance()) {
    if (ch != HASH || input.peek(1) != BRACE_R) continue;
    input.advance(2);
    break;
  }
  input.acceptToken(Comment);
});

/** Template text: up to a tag, an expression or a comment. */
export const text = new ExternalTokenizer((input) => {
  const start = input.pos;
  while (input.next >= 0 && !elementStart(input)) input.advance();
  if (input.pos > start) input.acceptToken(Text);
});

/** Whether the block tag here has its content in the tag: `{% block title "Home" %}`, `{% set a = 1 %}`. */
function isInline(input: InputStream, name: string): boolean {
  let i = skipSpace(input, startLength(input)) + name.length;
  if (name == "trans") {
    const ch = input.peek(skipSpace(input, i)); // Drupal's `{% trans "Hello" %}`
    return ch == QUOTE || ch == APOSTROPHE;
  }
  if (name != "block" && name != "set") return false;
  const multiple = name == "set";
  do {
    i = skipSpace(input, multiple && input.peek(i) == COMMA ? i + 1 : i);
    i = skipSpace(input, i + nameAt(input, i).length);
  } while (multiple && input.peek(i) == COMMA);
  if (multiple) return input.peek(i) == EQUALS;
  const ch = input.peek(isTrim(input.peek(i)) ? i + 1 : i);
  return ch >= 0 && ch != PERCENT;
}

/** The `{%` of a tag, a token telling what the tag is in the blocks open around it, or the `{{` of an expression. */
export const tagStart = new ExternalTokenizer((input, stack: Stack) => {
  if (input.next == BRACE_L && input.peek(1) == BRACE_L) {
    input.acceptToken(InterpolationStart, startLength(input));
    return;
  }
  if (!tagAt(input)) return;
  const name = tagName(input);
  const open: Block | null = stack.context;
  let term = TagStart;
  if (name == "verbatim") term = VerbatimTagStart;
  else if (BLOCK_TAGS.has(name)) term = isInline(input, name) ? TagStart : OpenTagStart;
  else if (open && name == `end${open.name}`) term = EndTagStart;
  else if (open && BLOCK_TAGS.get(open.name)?.includes(name)) term = MidTagStart;
  if (!stack.canShift(term)) term = TagStart;
  if (stack.canShift(term)) input.acceptToken(term, startLength(input));
}, CONTEXTUAL);

/** The content of `verbatim`: up to its `{% endverbatim`. */
export const verbatimBody = new ExternalTokenizer((input) => {
  const start = input.pos;
  while (input.next >= 0 && !(tagAt(input) && tagName(input) == "endverbatim")) input.advance();
  if (input.pos > start) input.acceptToken(VerbatimBody);
});

/** What can follow a string over several lines. Any other character is the text of the next string: a quote is missing. */
const AFTER_STRING = /[\s)[\]},:|~?=!<>+*%-]/;

/**
 * The offset after the string here, or, negated, where to end it when its closing quote is missing: before the end
 * of the tag or of the line. With `nested`, the quotes in a `#{…}` belong to it, and 0 means one is unfinished.
 */
function stringEnd(input: InputStream, nested: boolean): number {
  const quote = input.next;
  let lineEnd = 0;
  let tagEnd = 0;
  // The quotes and braces open around `i`.
  const open = [quote];
  for (let i = 1; ; i++) {
    const ch = input.peek(i);
    const next = input.peek(i + 1);
    const inner = open[open.length - 1]!;
    const isTagEnd = (ch == PERCENT || ch == BRACE_R) && next == BRACE_R;
    if (ch == 10) lineEnd ||= i;
    if (inner == BRACE_L) {
      if (ch < 0 || (ch == PERCENT && next == BRACE_R) || (ch == BRACE_L && next == PERCENT)) return 0;
      if (ch == QUOTE || ch == APOSTROPHE || ch == BRACE_L) open.push(ch);
      else if (ch == BRACE_R) open.pop();
      if (open.length == 1 && isTagEnd) tagEnd ||= i;
    } else if (open.length > 1 && (ch < 0 || ch == 10)) {
      return 0;
    } else if (ch < 0 || (ch == quote && open.length == 1)) {
      if (ch == quote && (!lineEnd || next < 0 || AFTER_STRING.test(String.fromCharCode(next)))) return i + 1;
      return -(tagEnd && (!lineEnd || tagEnd < lineEnd) ? tagEnd : lineEnd || i);
    } else if (ch == inner) {
      open.pop();
    } else if (ch == BACKSLASH) {
      if (next >= 0) i++;
    } else if (nested && inner == QUOTE && ch == HASH && next == BRACE_L) {
      open.push(BRACE_L);
      i++;
    } else if (open.length == 1 && isTagEnd) {
      tagEnd ||= i;
    }
  }
}

/** A string, or the opening quote of one with `#{…}` in it. */
export const string = new ExternalTokenizer((input) => {
  if (input.next != QUOTE && input.next != APOSTROPHE) return;
  const end = stringEnd(input, true);
  if (end > 0 && input.next == QUOTE) input.acceptToken(stringStart, 1);
  else input.acceptToken(wholeString, Math.abs(end || stringEnd(input, false)));
});

/** The length of the word operator `word` here, second word included, or 0. */
function operatorLength(input: InputStream, word: string): number {
  if (word == "b" && input.peek(1) == DASH) word += `-${nameAt(input, 2)}`;
  const operator = OPERATOR_WORDS.get(word);
  if (!operator) return 0;
  const second = skipSpace(input, word.length);
  const next = nameAt(input, second);
  if (operator.next.includes(next)) return second + next.length;
  return operator.required ? 0 : word.length;
}

/** The token for `word`, which starts here, and its length. */
function wordToken(input: InputStream, stack: Stack, word: string): [term: number, length: number] {
  for (const term of [TagName, PropertyName, FilterName]) if (stack.canShift(term)) return [term, word.length];
  const clause = CLAUSE_WORDS.has(word);
  if (stack.canShift(JoiningWord)) {
    const length = clause ? word.length : operatorLength(input, word);
    if (length) return [JoiningWord, length];
  }
  const second = skipSpace(input, word.length);
  if (word == "ignore" && nameAt(input, second) == "missing" && stack.canShift(IgnoreMissing))
    return [IgnoreMissing, second + "missing".length];
  if (clause) {
    // `{% trans from "app" %}`: before a string or a mapping, it can't be a name either.
    const next = input.peek(second);
    if (next == QUOTE || next == APOSTROPHE || next == BRACE_L) return [Keyword, word.length];
  }
  if (word == "not") return [Not, word.length];
  if (/^(?:true|false)$/i.test(word)) return [BooleanLiteral, word.length];
  if (/^(?:null|none)$/i.test(word)) return [Null, word.length];
  if (BUILTIN_VARIABLES.has(word)) return [BuiltinVariable, word.length];
  return [VariableName, word.length];
}

/** The end of a tag or an expression, and the words in it. */
export const inTag = new ExternalTokenizer((input, stack: Stack) => {
  // A tag that starts here or ends inside a bracket leaves the one it is in unfinished: the parser recovers.
  const tagEnd = endLength(input, PERCENT);
  if (tagEnd) return input.acceptToken(TagEnd, tagEnd);
  if (tagAt(input)) return input.acceptToken(TagStart, startLength(input));
  if (input.next == BRACE_L && input.peek(1) == BRACE_L)
    return input.acceptToken(InterpolationStart, startLength(input));
  const end = endLength(input, BRACE_R);
  // `{{ {a: {b: 1}} }}`: the first `}}` closes the mappings.
  if (end && !stack.canShift(BraceR)) return input.acceptToken(InterpolationEnd, end);
  const word = nameAt(input, 0);
  if (word) input.acceptToken(...wordToken(input, stack, word));
}, CONTEXTUAL);
