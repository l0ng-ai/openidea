import type { Tree } from "@lezer/common";
import { ContextTracker, ExternalTokenizer, type InputStream, type Stack } from "@lezer/lr";
import * as terms from "./parser.terms";

const CAN_END = 1;

const TAB = 9,
  NEWLINE = 10,
  CARRIAGE_RETURN = 13,
  SPACE = 32,
  CLOSE_PAREN = 41,
  STAR = 42,
  SLASH = 47,
  CLOSE_BRACE = 125;

function commentEndsLine(input: InputStream, offset: number): boolean {
  let next = input.peek(offset);
  if (next !== STAR) return next === SLASH;
  for (;;) {
    next = input.peek(++offset);
    if (next < 0 || next === NEWLINE) return true;
    if (next === STAR && input.peek(offset + 1) === SLASH) return false;
  }
}

export const semicolon = new ExternalTokenizer(
  (input, stack) => {
    for (let scan = 0, next = input.next; ;) {
      if (
        (stack.context & CAN_END &&
          (next < 0 || next === NEWLINE || (next === SLASH && commentEndsLine(input, scan + 1)))) ||
        next === CLOSE_PAREN ||
        next === CLOSE_BRACE
      )
        input.acceptToken(terms.insertedSemi);
      if (next !== SPACE && next !== TAB && next !== CARRIAGE_RETURN) break;
      next = input.peek(++scan);
    }
  },
  { contextual: true },
);

const skipped = new Set<number>([
  terms.space,
  terms.LineComment,
  terms.blockCommentStart,
  terms.blockCommentContent,
  terms.blockCommentNewline,
  terms.blockCommentEnd,
]);

const tracked = new Set<number>([
  terms.IncDecOp,
  terms.identifier,
  terms.Rune,
  terms.String,
  terms.Number,
  terms.boolToken,
  terms.nilToken,
  terms.make,
  terms._new,
  terms._break,
  terms._continue,
  terms._return,
  terms.fallthrough,
  terms.closeParen,
  terms.closeBracket,
  terms.closeBrace,
]);

// Anonymous repeats have no exported terms. --names preserves their grammar expressions.
export const TOP_LEVEL_ITEMS = '((statement | FunctionDecl | MethodDecl) semi | ";")+';
const identifiers = new Set(["Bool", "Nil", "VariableName", "DefName", "TypeName", "FieldName", "LabelName"]);

function endOfTree(context: number, tree: Tree, stack: Stack): number {
  if (!tree.length || tree.type.isSkipped) return context & CAN_END;
  // Lists ending in semi or semiSep consume a separator that the tree may not show.
  if (tree.type.isAnonymous && stack.parser.getName(tree.type.id).includes(" semi")) return 0;
  const cursor = tree.cursor();
  // An identifier can contain a trailing comment but no node for the identifier itself.
  while (!identifiers.has(cursor.name) && cursor.lastChild()) {
    while (cursor.type.isSkipped || cursor.from === cursor.to) {
      if (!cursor.prevSibling()) return context & CAN_END;
    }
  }
  return tracked.has(cursor.type.id) || identifiers.has(cursor.name) ? CAN_END : 0;
}

// Only the recovery count enters the hash. Fixing an error invalidates later nodes in the same declaration.
function recovery(context: number, stack: Stack, reduced?: number): number {
  // Lezer keeps the recovery counter on the active parse, outside the public Stack interface.
  const { recovering } = (stack as Stack & { p: { recovering: number } }).p;
  if (recovering) return (((context >> 1) % 0xfffffff) + 1) << 1;
  if (context > CAN_END && reduced !== undefined && stack.parser.getName(reduced) === TOP_LEVEL_ITEMS) return 0;
  return context & ~CAN_END;
}

export const trackTokens = new ContextTracker<number>({
  start: 0,
  shift(context, term, stack) {
    return recovery(context, stack) | (skipped.has(term) ? context & CAN_END : Number(tracked.has(term)));
  },
  reduce: (context, term, stack) => recovery(context, stack, term) | (context & CAN_END),
  reuse: (context, tree, stack) => recovery(context, stack) | endOfTree(context, tree, stack),
  hash: (context) => context & ~CAN_END,
});
