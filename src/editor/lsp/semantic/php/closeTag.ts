/**
 * Statements that end at a `?>`: PHP reads the tag as the `;`, so moving such a statement in front of
 * a `}` has to write one. The parser also puts the `?>…<?php` that follows an `if` without an `else`,
 * and the comments before that tag, inside the `if`, although the HTML is printed after it.
 */
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

const FOLLOWING = new Set(["TextInterpolation", "LineComment", "BlockComment"]);
/** Last children of a statement that need no `;` after them. */
const CLOSED = new Set([";", "}", "Block"]);

/** Whether `node` is a statement; `global $a;` and `static $a;` are declarations in the tree. */
export const isStatement = (node: SyntaxNode): boolean => /(?:Statement|Declaration)$/.test(node.name);

/** The last piece of `statement` itself, without what only follows it. */
function lastOf(statement: SyntaxNode): SyntaxNode {
  let last = statement.lastChild;
  while (last && FOLLOWING.has(last.name)) last = last.prevSibling;
  if (!last) return statement;
  return isStatement(last) ? lastOf(last) : last;
}

/** Where the code of `statement` ends. */
export const codeEnd = (statement: SyntaxNode): number => lastOf(statement).to;

/** The code of `statement`, ending in a `;` or `}` also when a `?>` ended it. */
export function closedCode(state: EditorState, statement: SyntaxNode): string {
  const last = lastOf(statement);
  return state.sliceDoc(statement.from, last.to) + (CLOSED.has(last.name) ? "" : ";");
}

/** Whether the parser put a `?>…<?php` that follows `statement` inside it. */
export function holdsCloseTag(statement: SyntaxNode): boolean {
  for (let last = statement.lastChild; last; last = last.prevSibling) {
    if (last.name === "TextInterpolation") return true;
    if (!FOLLOWING.has(last.name)) return isStatement(last) && holdsCloseTag(last);
  }
  return false;
}

/**
 * Whether `node` is or ends at the `?>` in `if ($a) f() ?>⏎<?php else g();` or before the `while` of a
 * `do`. PHP allows only a line break between those tags, and no `}` in front of them.
 */
export function continuesAfterTag(node: SyntaxNode): boolean {
  let tag = node.name === "TextInterpolation";
  for (let at: SyntaxNode | null = node; at && at.name !== "ColonBlock"; at = at.parent) {
    let after = at.nextSibling;
    for (; after && FOLLOWING.has(after.name); after = after.nextSibling) tag ||= after.name === "TextInterpolation";
    if (after) return tag && (after.name === "else" || after.name === "elseif" || after.name === "while");
  }
  return false;
}
