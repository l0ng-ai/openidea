/**
 * External tokens of `gsp.grammar`: the runs the GSP layer leaves to HTML and
 * Groovy, and the comments.
 */
import { ExternalTokenizer, type InputStream } from "@lezer/lr";
import { BraceScriptletCode, Comment, DeclarationCode, ExpressionCode, ScriptletCode, Text } from "./parser.terms";

const BANG = 33,
  DOUBLE_QUOTE = 34,
  DOLLAR = 36,
  PERCENT = 37,
  SINGLE_QUOTE = 39,
  DASH = 45,
  LT = 60,
  GT = 62,
  AT = 64,
  BACKSLASH = 92,
  BRACE_L = 123,
  BRACE_R = 125;

/** Whether `${` starts `offset` code units ahead. */
function expressionStart(input: InputStream, offset = 0): boolean {
  return input.peek(offset) == DOLLAR && input.peek(offset + 1) == BRACE_L;
}

/** Whether `<%`, `%{`, `!{`, `@{` or `${` starts here. */
function elementStart(input: InputStream): boolean {
  const ch = input.next;
  if (ch == LT) return input.peek(1) == PERCENT;
  return (ch == DOLLAR || ch == PERCENT || ch == BANG || ch == AT) && input.peek(1) == BRACE_L;
}

/** `%{-- … --}%` and `<%-- … --%>`, to the end of the page when unterminated. */
export const comment = new ExternalTokenizer((input) => {
  const brace = input.next == PERCENT && input.peek(1) == BRACE_L;
  if (!brace && !(input.next == LT && input.peek(1) == PERCENT)) return;
  if (input.peek(2) != DASH || input.peek(3) != DASH) return;
  const [close, last] = brace ? [BRACE_R, PERCENT] : [PERCENT, GT];
  input.advance(4);
  while (input.next >= 0) {
    if (input.next == DASH && input.peek(1) == DASH && input.peek(2) == close && input.peek(3) == last) {
      input.advance(4);
      break;
    }
    input.advance();
  }
  input.acceptToken(Comment);
});

/** Template text: up to an element. An escaped expression (`\${`) is text. */
export const text = new ExternalTokenizer((input) => {
  const start = input.pos;
  while (input.next >= 0 && !elementStart(input)) {
    input.advance(input.next == BACKSLASH && expressionStart(input, 1) ? 2 : 1);
  }
  if (input.pos > start) input.acceptToken(Text);
});

/** The code up to `first` followed by one of `second`, wherever that is: the scanner reads no strings here. */
function codeUntil(term: number, first: number, ...second: number[]): ExternalTokenizer {
  return new ExternalTokenizer((input) => {
    const start = input.pos;
    while (input.next >= 0 && !(input.next == first && second.includes(input.peek(1)))) input.advance();
    if (input.pos > start) input.acceptToken(term);
  });
}

export const scriptletCode = codeUntil(ScriptletCode, PERCENT, GT);
export const braceScriptletCode = codeUntil(BraceScriptletCode, BRACE_R, PERCENT);
export const declarationCode = codeUntil(DeclarationCode, BRACE_R, BANG, PERCENT);

/** An expression's code: up to the `}` closing it, past nested braces and strings. */
export const expressionCode = new ExternalTokenizer((input) => {
  const start = input.pos;
  let depth = 0;
  for (let ch; (ch = input.next) >= 0; input.advance()) {
    if (ch == BRACE_R) {
      if (!depth) break;
      depth--;
    } else if (ch == BRACE_L) {
      depth++;
    } else if (ch == DOUBLE_QUOTE || ch == SINGLE_QUOTE) {
      const quoted = (offset: number) => input.peek(offset) == ch && input.peek(offset + 1) == ch;
      const triple = quoted(1);
      input.advance(triple ? 3 : 1);
      while (input.next >= 0 && !(input.next == ch && (!triple || quoted(1)))) {
        input.advance(input.next == BACKSLASH ? 2 : 1);
      }
      if (input.next < 0) break;
      if (triple) input.advance(2);
    }
  }
  if (input.pos > start) input.acceptToken(ExpressionCode);
});
