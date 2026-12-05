/**
 * External tokens of `freemarker.grammar`: the text between template elements, the
 * comments, the raw content of `noparse`, the start of each tag, classified by its name
 * against the blocks open around it, the tag's name and the delimiters that end tags
 * and interpolations, which depend on the tag syntax.
 */
import { ContextTracker, ExternalTokenizer, type InputStream, type Stack } from "@lezer/lr";
import {
  Comment,
  DirectiveName,
  Element,
  EndTagStart,
  InterpolationEnd,
  InterpolationStart,
  MacroName,
  MidTagStart,
  OpenTagStart,
  RawBody,
  RawElement,
  RawTagStart,
  SelfCloseEnd,
  StrayEndTagStart,
  TagEnd,
  TagStart,
  Text,
} from "./parser.terms";

const LT = 60,
  GT = 62,
  SLASH = 47,
  HASH = 35,
  AT = 64,
  DOLLAR = 36,
  EQ = 61,
  BRACE_L = 123,
  BRACE_R = 125,
  BRACKET_L = 91,
  BRACKET_R = 93,
  PAREN_L = 40,
  PAREN_R = 41,
  DASH = 45,
  QUOTE = 34,
  APOS = 39,
  BACKSLASH = 92,
  BANG = 33;

/** Block directives, with the middle tags each one allows. */
export const BLOCK_DIRECTIVES: ReadonlyMap<string, readonly string[]> = new Map([
  ["attempt", ["recover"]],
  ["autoesc", []],
  ["compress", []],
  ["escape", []],
  ["function", []],
  ["if", ["elseif", "else"]],
  ["items", []],
  ["list", ["else"]],
  ["macro", []],
  ["noautoesc", []],
  ["noescape", []],
  ["outputformat", []],
  ["switch", ["case", "default", "on"]],
]);

/** `<#assign x>…</#assign>`: these capture their content when they have no `=`. */
export const CAPTURING: ReadonlySet<string> = new Set(["assign", "global", "local"]);

/** Directives whose content FreeMarker doesn't parse. */
export const RAW_DIRECTIVES: ReadonlySet<string> = new Set(["noparse", "comment"]);

/** Every built-in directive, for completion. */
export const DIRECTIVES = [
  "assign",
  "attempt",
  "autoesc",
  "break",
  "case",
  "compress",
  "continue",
  "default",
  "else",
  "elseif",
  "escape",
  "fallback",
  "flush",
  "ftl",
  "function",
  "global",
  "if",
  "import",
  "include",
  "items",
  "list",
  "local",
  "lt",
  "macro",
  "nested",
  "noautoesc",
  "noescape",
  "noparse",
  "nt",
  "on",
  "outputformat",
  "recover",
  "recurse",
  "return",
  "rt",
  "sep",
  "setting",
  "stop",
  "switch",
  "t",
  "visit",
];

/** The blocks open around a position, innermost first, and the tag syntax (`null`: not fixed yet). */
class Context {
  readonly hash: number;
  constructor(
    /** `#if`, `@badge`. */
    readonly name: string | null,
    readonly parent: Context | null,
    readonly square: boolean | null,
  ) {
    let hash = parent ? parent.hash : square === null ? 1 : square ? 2 : 3;
    for (let i = 0; name && i < name.length; i++) hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
    this.hash = hash;
  }
}

const TOP = new Context(null, null, null);

const isNameStart = (ch: number) => (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95;
const isName = (ch: number) => isNameStart(ch) || (ch >= 48 && ch <= 57);
/** User-defined directive names may be qualified (`lib.badge`) or carry `:` and `-`. */
const isMacroName = (ch: number) => isName(ch) || ch == 46 || ch == 58 || ch == DASH;

/** A tag opening `offset` code units ahead: its kind, sigil and name. */
interface TagHead {
  /** Code units up to the name. */
  length: number;
  end: boolean;
  sigil: "#" | "@";
  name: string;
  square: boolean;
}

function tagHead(input: InputStream, offset: number, square: boolean | null): TagHead | null {
  const open = input.peek(offset);
  if (open == LT ? square === true : open == BRACKET_L ? square === false : true) return null;
  let i = offset + 1;
  const end = input.peek(i) == SLASH;
  if (end) i++;
  const sigil = input.peek(i);
  if (sigil != HASH && sigil != AT) return null;
  i++;
  let name = "";
  const accept = sigil == HASH ? isName : isMacroName;
  for (let ch; accept((ch = input.peek(i))); i++) {
    if (!name && !isNameStart(ch)) break;
    name += String.fromCharCode(ch);
  }
  // `<#--` is a comment, `</@>` ends the innermost call; anything else needs a name.
  if (!name && !(end && sigil == AT)) return null;
  return { length: i - offset - name.length, end, sigil: sigil == HASH ? "#" : "@", name, square: open == BRACKET_L };
}

const commentAt = (input: InputStream, offset: number, square: boolean | null) => {
  const open = input.peek(offset);
  return (
    (open == LT ? square !== true : open == BRACKET_L && square !== false) &&
    input.peek(offset + 1) == HASH &&
    input.peek(offset + 2) == DASH &&
    input.peek(offset + 3) == DASH
  );
};

const interpolationAt = (input: InputStream, offset: number, square: boolean | null) => {
  const ch = input.peek(offset);
  return (
    (ch == DOLLAR && input.peek(offset + 1) == BRACE_L) ||
    (square === true && ch == BRACKET_L && input.peek(offset + 1) == EQ)
  );
};

/** Whether a comment, a tag or an interpolation starts `offset` code units ahead. */
function elementStart(input: InputStream, offset: number, square: boolean | null): boolean {
  const ch = input.peek(offset);
  if (ch != LT && ch != BRACKET_L && ch != DOLLAR) return false;
  return interpolationAt(input, offset, square) || commentAt(input, offset, square) || !!tagHead(input, offset, square);
}

/** How far a tag scan looks for the tag's end. */
const MAX_TAG = 4000;

/**
 * The rest of a tag after its name: whether it ends with `/>` (`/]`) and whether it has an
 * assignment `=` outside brackets, skipping strings and brackets.
 */
function tagTail(input: InputStream, offset: number, square: boolean): { selfClosing: boolean; assigns: boolean } {
  const close = square ? BRACKET_R : GT;
  let depth = 0;
  let assigns = false;
  for (let i = offset; i < offset + MAX_TAG; i++) {
    const ch = input.peek(i);
    if (ch < 0) break;
    if (ch == QUOTE || ch == APOS) {
      for (i++; ; i++) {
        const c = input.peek(i);
        if (c < 0 || c == ch) break;
        if (c == BACKSLASH) i++;
      }
      continue;
    }
    if (ch == PAREN_L || ch == BRACE_L || ch == BRACKET_L) {
      depth++;
      continue;
    }
    if (depth > 0 && (ch == PAREN_R || ch == BRACE_R || ch == BRACKET_R)) {
      depth--;
      continue;
    }
    if (depth == 0 && ch == close) return { selfClosing: input.peek(i - 1) == SLASH, assigns };
    if (depth == 0 && ch == EQ) {
      const before = input.peek(i - 1);
      const after = input.peek(i + 1);
      if (after != EQ && before != EQ && before != BANG && before != LT && before != GT) assigns = true;
    }
  }
  return { selfClosing: false, assigns };
}

export const blocks = new ContextTracker<Context>({
  start: TOP,
  shift(context, term, _stack, input) {
    const opens = term == OpenTagStart || term == RawTagStart;
    const tag = opens || term == MidTagStart || term == EndTagStart || term == StrayEndTagStart || term == TagStart;
    if (!tag) return context;
    const square = context.square ?? input.next == BRACKET_L;
    if (!opens) return square === context.square ? context : fixSyntax(context, square);
    const head = tagHead(input, 0, square);
    const base = square === context.square ? context : fixSyntax(context, square);
    return new Context(head ? head.sigil + head.name : null, base, square);
  },
  reduce(context, term) {
    return (term == Element || term == RawElement) && context.parent ? context.parent : context;
  },
  hash: (context) => context.hash,
  strict: false,
});

/** `context` with the tag syntax fixed, for the blocks around it too. */
function fixSyntax(context: Context, square: boolean): Context {
  return context.parent
    ? new Context(context.name, fixSyntax(context.parent, square), square)
    : new Context(null, null, square);
}

/** `<#-- … -->` (`[#-- … --]`), to the end of the document when unterminated. */
export const comment = new ExternalTokenizer((input, stack: Stack) => {
  const context: Context = stack.context;
  if (!commentAt(input, 0, context.square)) return;
  const close = input.next == BRACKET_L ? BRACKET_R : GT;
  input.advance(4);
  for (let ch; (ch = input.next) >= 0;) {
    if (ch == DASH && input.peek(1) == DASH && input.peek(2) == close) {
      input.advance(3);
      break;
    }
    input.advance();
  }
  input.acceptToken(Comment);
});

/** Template text: up to a tag, an interpolation or a comment. */
export const text = new ExternalTokenizer((input, stack: Stack) => {
  const square = (stack.context as Context).square;
  const start = input.pos;
  while (input.next >= 0 && !elementStart(input, 0, square)) input.advance();
  if (input.pos > start) input.acceptToken(Text);
});

/** The opening delimiter of a tag or an interpolation, a token telling what it is in the blocks open around it. */
export const tagStart = new ExternalTokenizer((input, stack: Stack) => {
  const context: Context = stack.context;
  if (interpolationAt(input, 0, context.square)) {
    if (stack.canShift(InterpolationStart)) input.acceptToken(InterpolationStart, 2);
    return;
  }
  const head = tagHead(input, 0, context.square);
  if (!head) return;
  const open = context.name;
  const name = head.sigil + head.name;
  let term = TagStart;
  if (head.end) {
    term =
      open && (name == open || (head.sigil == "@" && !head.name && open.startsWith("@")))
        ? EndTagStart
        : StrayEndTagStart;
  } else if (head.sigil == "#" && RAW_DIRECTIVES.has(head.name)) {
    term = RawTagStart;
  } else if (open?.startsWith("#") && BLOCK_DIRECTIVES.get(open.slice(1))?.includes(head.name)) {
    term = MidTagStart;
  } else if (head.sigil == "@" || BLOCK_DIRECTIVES.has(head.name) || CAPTURING.has(head.name)) {
    const tail = tagTail(input, head.length + head.name.length, head.square);
    const block = !tail.selfClosing && (!CAPTURING.has(head.name) || !tail.assigns);
    if (block) term = OpenTagStart;
  }
  if (!stack.canShift(term)) term = term == EndTagStart ? StrayEndTagStart : TagStart;
  if (stack.canShift(term)) input.acceptToken(term, head.length);
});

/** A tag's name: a directive's (`if`) or a user-defined directive's (`lib.badge`). */
export const tagName = new ExternalTokenizer((input) => {
  const sigil = input.peek(-1);
  if (sigil != HASH && sigil != AT) return;
  const accept = sigil == HASH ? isName : isMacroName;
  if (!isNameStart(input.next)) return;
  while (accept(input.next)) input.advance();
  input.acceptToken(sigil == HASH ? DirectiveName : MacroName);
});

/** `>` / `/>` (`]` / `/]`) ending a tag, `}` (`]`) ending an interpolation. */
export const tagEnd = new ExternalTokenizer((input, stack: Stack) => {
  const square = (stack.context as Context).square === true;
  const close = square ? BRACKET_R : GT;
  if (input.next == SLASH && input.peek(1) == close) {
    if (stack.canShift(SelfCloseEnd)) input.acceptToken(SelfCloseEnd, 2);
    return;
  }
  if (input.next == close && stack.canShift(TagEnd)) {
    input.acceptToken(TagEnd, 1);
    return;
  }
  if ((input.next == BRACE_R || (square && input.next == BRACKET_R)) && stack.canShift(InterpolationEnd)) {
    input.acceptToken(InterpolationEnd, 1);
  }
});

/** The content of `noparse` or `comment`: up to the end tag closing it. */
export const rawBody = new ExternalTokenizer((input, stack: Stack) => {
  const context: Context = stack.context;
  const name = context.name;
  if (!name) return;
  const start = input.pos;
  for (; input.next >= 0; input.advance()) {
    const head = (input.next == LT || input.next == BRACKET_L) && tagHead(input, 0, context.square);
    if (head && head.end && head.sigil + head.name == name) break;
  }
  if (input.pos > start) input.acceptToken(RawBody);
});
