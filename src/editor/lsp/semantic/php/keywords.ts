import type { EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";

/** What a statement in a `switch` or after a `try` can follow. */
const STATEMENT_ENDS = new Set([";", "{", "}", ":"]);
/** What closes an operand, except the condition of a statement. */
const CLOSED = new Set(["ArgList", "ParenthesizedExpression", "SubscriptExpression"]);
const TEXT = /Comment$|String$|^Heredoc$/;
const CONDITIONAL = /^(?:If|While|For|Foreach|Switch|Declare)Statement$/;

/**
 * Keywords that fit at `from`, where a word starts, but that Phoxite never lists: they continue a
 * statement or an expression begun before.
 */
export function phpMissingKeywords(state: EditorState, from: number): string[] {
  const tree = syntaxTree(state);
  if (tree.resolveInner(from, -1).name === "LineComment") return [];
  for (let at: SyntaxNode | null = tree.resolveInner(from, 1); at; at = at.parent)
    if (TEXT.test(at.name) && at.from < from) return [];
  let end = trimmedEnd(state, from);
  let node = tree.resolveInner(end, -1);
  while (/Comment$/.test(node.name) && node.from < end) {
    end = trimmedEnd(state, node.from);
    node = tree.resolveInner(end, -1);
  }
  const last = state.sliceDoc(end - 1, end);
  if (!last) return [];
  const parent = node.parent;
  if (!parent) return [];
  if (STATEMENT_ENDS.has(last) && node.name === last) {
    const found = inSwitch(node) ? ["case", "default"] : [];
    if (last === "}" && parent.name === "Block" && parent.parent?.name === "TryStatement")
      found.push(...(afterFinally(parent) ? [] : ["catch", "finally"]));
    return found;
  }
  if (end === from) return [];
  return endsOperand(node, parent) ? ["instanceof"] : [];
}

function endsOperand(node: SyntaxNode, parent: SyntaxNode): boolean {
  if (node.name === ")" || node.name === "]")
    return CLOSED.has(parent.name) && !CONDITIONAL.test(parent.parent?.name ?? "");
  // `$a`, not one being declared.
  if (node.name === "VariableName") return !/Param|Declar|Global|Catch/.test(parent.name);
  return node.name === "Name" && /^(?:Member|Scoped)Expression$/.test(parent.name);
}

/** Where the text before `pos` ends, without the whitespace after it. */
function trimmedEnd(state: EditorState, pos: number): number {
  const before = state.sliceDoc(Math.max(0, pos - 1000), pos);
  return pos - (before.length - before.trimEnd().length);
}

/** Whether a statement after `node`, which ends or opens one, is directly in the braces of a `switch`. */
function inSwitch(node: SyntaxNode): boolean {
  // `}` ends the block it is in.
  let at = node.name === "}" ? node.parent?.parent : node.parent;
  for (; at; at = at.parent) {
    if (at.name === "Block" || at.name === "ColonBlock") return at.parent?.name === "SwitchStatement";
    if (/(?:Body|DeclarationList)$/.test(at.name)) return false;
  }
  return false;
}

function afterFinally(block: SyntaxNode): boolean {
  let before = block.prevSibling;
  while (before && /Comment$/.test(before.name)) before = before.prevSibling;
  return before?.name === "finally";
}
