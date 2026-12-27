/**
 * WebStorm's Use nullish coalescing and Expand nullish coalescing: `x != null ? x : y` becomes
 * `x ?? y`, and `a ?? b` becomes `a != null ? a : b`.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { hasEffects, parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { COMMENTS, content, unclear, type Source } from "./flipIf";

/** Expressions that bind looser than `??`, or need parentheses as its operands. */
const LOOSER = new Set([
  "ArrowFunction",
  "AssignmentExpression",
  "ConditionalExpression",
  "SequenceExpression",
  "YieldExpression",
]);

/** Parents in which `??` or a conditional expression can stand without parentheses. */
const LOOSE_PARENTS = new Set([
  "ParenthesizedExpression",
  "ExpressionStatement",
  "ReturnStatement",
  "ArrowFunction",
  "ArgList",
  "ArrayExpression",
  "Property",
  "PropertyDefinition",
  "PropertyDeclaration",
  "JSXEscape",
  "SequenceExpression",
  "VariableDeclaration",
]);

type NullishTarget = "null" | "undefined";

interface Comparison {
  ref: SyntaxNode;
  target: NullishTarget;
  operator: string;
}

function logicSymbol(node: SyntaxNode, source: Source): string | null {
  const operator = node.name === "BinaryExpression" ? node.getChild("LogicOp") : null;
  return operator ? source(operator.from, operator.to) : null;
}

/** Whether `node` is a `??` binary expression. */
function isNullishBinary(node: SyntaxNode | null | undefined, source: Source): boolean {
  if (!node || node.name !== "BinaryExpression") return false;
  return logicSymbol(node, source) === "??";
}

const textOf = (node: SyntaxNode, source: Source) => source(node.from, node.to).trim();

function withoutParens(node: SyntaxNode): SyntaxNode {
  while (node.name === "ParenthesizedExpression") node = content(node);
  return node;
}

function hasCommentOrError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name, type }) => {
    if (COMMENTS.includes(name) || type.isError) found = true;
  });
  return found;
}

/** Whether the caret is in a comment, which is not part of the expression it sits in. */
function inComment(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const)
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent)
      if (COMMENTS.includes(node.name) && node.from <= pos && pos <= node.to) return true;
  return false;
}

function candidateNodes(state: EditorState, pos: number, name: string): SyntaxNode[] {
  const tree = syntaxTree(state);
  const found: SyntaxNode[] = [];
  const seen = new Set<string>();
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== name || pos < node.from || pos > node.to) continue;
      const key = `${node.from}:${node.to}`;
      if (!seen.has(key)) {
        seen.add(key);
        found.push(node);
      }
    }
  }
  return found;
}

/** `new A ?? b` and `<T>a ?? b` are read with the operator inside the `new` or the cast. */
function parentMisread(node: SyntaxNode): boolean {
  let parent = node.parent;
  while (parent && (parent.name === "BinaryExpression" || parent.name === "ConditionalExpression"))
    parent = parent.parent;
  return parent?.name === "NewExpression" || parent?.name === "PrefixCast";
}

function nullishTarget(node: SyntaxNode, source: Source): NullishTarget | null {
  if (node.name === "null") return "null";
  if (node.name === "VariableName" && source(node.from, node.to) === "undefined") return "undefined";
  return null;
}

/** Whether `node` compares a reference with `null` or `undefined`; null when it is something else. */
function compareCheck(node: SyntaxNode, source: Source): Comparison | null {
  if (node.name !== "BinaryExpression") return null;
  const operator = node.getChild("CompareOp");
  if (!operator) return null;
  const symbol = source(operator.from, operator.to);
  if (!["==", "!=", "===", "!=="].includes(symbol)) return null;
  const left = node.firstChild;
  const right = node.lastChild;
  if (!left || !right || left.name === "CompareOp" || right.name === "CompareOp") return null;
  const leftTarget = nullishTarget(left, source);
  const rightTarget = nullishTarget(right, source);
  // Comparing `null` with `undefined` has no reference to coalesce.
  if (leftTarget && rightTarget) return null;
  if (rightTarget) return { ref: left, target: rightTarget, operator: symbol };
  if (leftTarget) return { ref: right, target: leftTarget, operator: symbol };
  return null;
}

/** A fallback that would be read as part of the condition, or mixed with `??` where the language forbids it. */
function needsFallbackParens(node: SyntaxNode, source: Source): boolean {
  if (LOOSER.has(node.name)) return true;
  const symbol = logicSymbol(node, source);
  return symbol === "&&" || symbol === "||";
}

/** Whether the replacement of the conditional needs parentheses in its parent. */
function conditionalNeedsParens(node: SyntaxNode, source: Source): boolean {
  const parent = node.parent;
  if (!parent) return true;
  if (parent.name === "AssignmentExpression") return node.from <= parent.firstChild!.to;
  if (parent.name === "BinaryExpression") return logicSymbol(parent, source) !== "??";
  return !LOOSE_PARENTS.has(parent.name);
}

/** The edit that turns the conditional at `node` into `x ?? y`. */
function conditionalRewrite(state: EditorState, node: SyntaxNode, source: Source): Rewrite | null {
  const rawCondition = node.firstChild;
  const operators = node.getChildren("LogicOp");
  if (!rawCondition || operators.length !== 2) return null;
  if (!parsedTo(state, node.to) || hasCommentOrError(node) || unclear(node, rawCondition, source)) return null;
  if (parentMisread(node)) return null;
  const [question, colon] = operators;
  const yes = question!.nextSibling;
  const no = colon!.nextSibling;
  if (!yes || !no || yes.name === "LogicOp" || no.name === "LogicOp") return null;

  const test = withoutParens(rawCondition);
  let reference: SyntaxNode;
  let returned: SyntaxNode;
  let fallback: SyntaxNode;
  let refs: SyntaxNode[] = [];
  const check = compareCheck(test, source);
  if (check && (check.operator === "==" || check.operator === "!=")) {
    const notNullish = check.operator === "!=";
    reference = check.ref;
    refs = [reference];
    returned = notNullish ? yes : no;
    fallback = notNullish ? no : yes;
  } else {
    const label = logicSymbol(test, source);
    if (test.name !== "BinaryExpression" || (label !== "&&" && label !== "||")) return null;
    const firstSide = test.firstChild;
    const secondSide = test.lastChild;
    if (!firstSide || !secondSide) return null;
    const comparisons = [firstSide, secondSide].map((side) => compareCheck(withoutParens(side), source));
    if (comparisons.some((comparison) => !comparison)) return null;
    const first = comparisons[0];
    const second = comparisons[1];
    if (!first || !second) return null;
    const expected = label === "&&" ? "!==" : "===";
    if (first.operator !== expected || second.operator !== expected) return null;
    if (first.target === second.target) return null;
    if (textOf(first.ref, source) !== textOf(second.ref, source)) return null;
    reference = first.ref;
    refs = [first.ref, second.ref];
    const notNullish = label === "&&";
    returned = notNullish ? yes : no;
    fallback = notNullish ? no : yes;
  }
  if (textOf(returned, source) !== textOf(reference, source)) return null;
  if (refs.some((ref) => hasEffects(ref, source))) return null;

  const fallbackText = textOf(fallback, source);
  const right = needsFallbackParens(fallback, source) ? `(${fallbackText})` : fallbackText;
  const insert = `${textOf(reference, source)} ?? ${right}`;
  const parent = node.parent;
  // `a ?? (x != null ? x : y)` needs no parentheses around `x ?? y`.
  if (
    parent?.name === "ParenthesizedExpression" &&
    isNullishBinary(parent.parent, source) &&
    source(parent.from, node.from).trim() === "(" &&
    source(node.to, parent.to).trim() === ")"
  ) {
    return { from: parent.from, to: parent.to, insert, caret: parent.from };
  }
  const text = conditionalNeedsParens(node, source) ? `(${insert})` : insert;
  return { from: node.from, to: node.to, insert: text, caret: node.from };
}

/** Whether the left side of `??` needs parentheses as the left side of `!=`. */
function needsConditionParens(node: SyntaxNode, source: Source): boolean {
  if (LOOSER.has(node.name) || node.name === "FunctionExpression" || node.name === "ClassExpression") return true;
  if (node.name !== "BinaryExpression") return false;
  if (node.getChild("LogicOp")) return true;
  const bit = node.getChild("BitOp");
  return !!bit && /^[&^|]$/.test(source(bit.from, bit.to));
}

/** Whether the replacement of the `??` expression needs parentheses in its parent. */
function expandNeedsParens(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return true;
  if (parent.name === "ConditionalExpression")
    return node.from === parent.firstChild!.from && node.to === parent.firstChild!.to;
  if (parent.name === "AssignmentExpression") return node.from <= parent.firstChild!.to;
  if (parent.name === "BinaryExpression") return true;
  return !LOOSE_PARENTS.has(parent.name);
}

/** The edit that turns the `??` expression at `node` into `a != null ? a : b`. */
function expandRewrite(state: EditorState, node: SyntaxNode, source: Source): Rewrite | null {
  if (logicSymbol(node, source) !== "??") return null;
  if (!parsedTo(state, node.to) || hasCommentOrError(node) || unclear(node, node, source)) return null;
  if (parentMisread(node)) return null;
  const left = node.firstChild;
  const right = node.lastChild;
  if (!left || !right || left.name === "LogicOp" || right.name === "LogicOp") return null;
  if (hasEffects(left, source)) return null;

  let leftText = source(left.from, left.to);
  if (needsConditionParens(left, source)) leftText = `(${leftText})`;
  const insert = `${leftText} != null ? ${leftText} : ${source(right.from, right.to)}`;
  const text = expandNeedsParens(node) ? `(${insert})` : insert;
  return { from: node.from, to: node.to, insert: text, caret: node.from };
}

type RewriteAt = (state: EditorState, node: SyntaxNode, source: Source) => Rewrite | null;

function rewriteAt(state: EditorState, pos: number, name: string, rewrite: RewriteAt): Rewrite | null {
  if (inComment(state, pos)) return null;
  const source: Source = (from, to) => state.sliceDoc(from, to);
  for (const node of candidateNodes(state, pos, name)) {
    const edit = rewrite(state, node, source);
    if (edit) return edit;
  }
  return null;
}

function conditionalAt(state: EditorState, pos: number): Rewrite | null {
  return rewriteAt(state, pos, "ConditionalExpression", conditionalRewrite);
}

function expandAt(state: EditorState, pos: number): Rewrite | null {
  return rewriteAt(state, pos, "BinaryExpression", expandRewrite);
}

export function nullishCoalescingIntentions(view: EditorView): ContributedIntention[] {
  return [
    ...rewriteIntention(view, "javascript.nullishCoalescing", tx`Use nullish coalescing`, conditionalAt),
    ...rewriteIntention(view, "javascript.expandNullishCoalescing", tx`Expand nullish coalescing`, expandAt),
  ];
}
