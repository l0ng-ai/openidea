/**
 * External tokens of `gohtml.grammar`: the text between actions, the comments, and the
 * start of each action, classified by the word after it.
 */
import { ContextTracker, ExternalTokenizer, type InputStream } from "@lezer/lr";
import {
  Block,
  BlockElseBrace,
  BlockEndBrace,
  BlockStartBrace,
  Comment,
  InterpolationBrace,
  StatementBrace,
  Text,
} from "./parser.terms";

const BRACE_L = 123,
  BRACE_R = 125,
  DASH = 45,
  SLASH = 47,
  STAR = 42;

const BRACES = new Map([
  ["if", BlockStartBrace],
  ["range", BlockStartBrace],
  ["with", BlockStartBrace],
  ["define", BlockStartBrace],
  ["block", BlockStartBrace],
  ["else", BlockElseBrace],
  ["end", BlockEndBrace],
  ["template", StatementBrace],
  ["break", StatementBrace],
  ["continue", StatementBrace],
]);

const isSpace = (ch: number) => ch == 32 || ch == 9 || ch == 10 || ch == 13;
const isLetter = (ch: number) => ch >= 97 && ch <= 122;
const isName = (ch: number) =>
  isLetter(ch) || (ch >= 65 && ch <= 90) || (ch >= 48 && ch <= 57) || ch == 95 || ch >= 0xa1;

const actionAt = (input: InputStream) => input.next == BRACE_L && input.peek(1) == BRACE_L;

/** The length of the `{{`, or of the `{{-` that trims the text before it: a space follows that one. */
const startLength = (input: InputStream) => (input.peek(2) == DASH && isSpace(input.peek(3)) ? 3 : 2);

/** The offset of the first character after the action's start and the space there. */
function contentOffset(input: InputStream): number {
  let i = startLength(input);
  while (isSpace(input.peek(i))) i++;
  return i;
}

/** How many blocks are open. `end` and `else` are read differently outside of one: that is the hash. */
export const blocks = new ContextTracker<number>({
  start: 0,
  shift: (depth, term) => (term == BlockStartBrace ? depth + 1 : depth),
  reduce: (depth, term) => (term == Block && depth ? depth - 1 : depth),
  hash: (depth) => (depth ? 1 : 0),
});

/** An action's comment: from its start to the `}}` after the comment's end. */
export const comment = new ExternalTokenizer((input) => {
  if (!actionAt(input)) return;
  const start = contentOffset(input);
  if (input.peek(start) != SLASH || input.peek(start + 1) != STAR) return;
  input.advance(start + 2);
  while (input.next >= 0) {
    if (input.next == STAR && input.peek(1) == SLASH) {
      let end = 2;
      while (isSpace(input.peek(end))) end++;
      if (input.peek(end) == DASH) end++;
      if (input.peek(end) == BRACE_R && input.peek(end + 1) == BRACE_R) {
        input.advance(end + 2);
        break;
      }
    }
    input.advance();
  }
  input.acceptToken(Comment);
});

/** Template text: up to an action or a comment. */
export const text = new ExternalTokenizer((input) => {
  const start = input.pos;
  while (input.next >= 0 && !actionAt(input)) input.advance();
  if (input.pos > start) input.acceptToken(Text);
});

/** The `{{` of an action, a token telling what the action is. */
export const openBrace = new ExternalTokenizer((input, stack) => {
  if (!actionAt(input)) return;
  let i = contentOffset(input);
  let name = "";
  for (let ch; isLetter((ch = input.peek(i))) && name.length < 9; i++) name += String.fromCharCode(ch);
  let term = (!isName(input.peek(i)) && BRACES.get(name)) || InterpolationBrace;
  if ((term == BlockElseBrace || term == BlockEndBrace) && !stack.canShift(term)) term = StatementBrace;
  if (stack.canShift(term)) input.acceptToken(term, startLength(input));
});
