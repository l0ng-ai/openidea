/**
 * WebStorm's split and join of `if` statements. Splitting at an `&&` nests the right operand in its own
 * `if`; at an `||` it becomes an `else if` with a copy of the body. Joining turns an `if` that holds
 * nothing but another `if` into one `&&` condition.
 */
import { indentUnit, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { logicalOperator } from "./deMorgan";
import {
  COMMENTS,
  SIMPLE,
  content,
  endsStatement,
  ifStatementAt,
  inBraces,
  indentAt,
  insideString,
  unclear,
  type Source,
} from "./flipIf";

interface Range {
  from: number;
  to: number;
}

interface If {
  node: SyntaxNode;
  /** With its parentheses. */
  condition: SyntaxNode;
  /** The condition without any parentheses around it. */
  expression: SyntaxNode;
  body: SyntaxNode;
  hasElse: boolean;
}

/** Expressions that need parentheses as an operand of `&&`, besides `||` and `??`. */
const LOOSER = new Set([
  "ArrowFunction",
  "AssignmentExpression",
  "ConditionalExpression",
  "SequenceExpression",
  "YieldExpression",
]);

function withoutParentheses(node: SyntaxNode): SyntaxNode {
  while (node.name === "ParenthesizedExpression") node = content(node);
  return node;
}

function partsOf(node: SyntaxNode): If | null {
  const condition = node.getChild("ParenthesizedExpression");
  const elseKeyword = node.getChild("else");
  let body = elseKeyword ? elseKeyword.prevSibling : node.lastChild;
  while (body && COMMENTS.includes(body.name)) body = body.prevSibling;
  if (!condition || !body || body.from < condition.to) return null;
  return { node, condition, expression: withoutParentheses(condition), body, hasElse: elseKeyword !== null };
}

/** Whether a comment between `from` and `to` is outside the `kept` ranges, and would get lost. */
function losesComment(node: SyntaxNode, from: number, to: number, kept: Range[]): boolean {
  let found = false;
  node.cursor().iterate((at) => {
    if (!COMMENTS.includes(at.name) || at.from < from || at.to > to) return;
    if (!kept.some((range) => range.from <= at.from && at.to <= range.to)) found = true;
  });
  return found;
}

/** The starts of the lines below that of `from`, up to `to`, without blank ones and those that start in a string. */
function lineStarts(state: EditorState, node: SyntaxNode, from: number, to: number): number[] {
  const inString = insideString(node);
  const starts = [];
  for (let n = state.doc.lineAt(from).number + 1; n <= state.doc.lineAt(to).number; n++) {
    const line = state.doc.line(n);
    if (line.text.trim() && !inString(line.from)) starts.push(line.from);
  }
  return starts;
}

function splitChanges(state: EditorState, statement: If, pos: number, source: Source): ChangeSpec[] | null {
  const { node, condition, expression, body, hasElse } = statement;
  const symbol = logicalOperator(expression, source);
  if (!symbol) return null;
  let operation: SyntaxNode | null = expression;
  while (operation && logicalOperator(operation, source) === symbol) {
    const operator = operation.getChild("LogicOp")!;
    if (operator.from <= pos && pos <= operator.to) break;
    operation = operation.firstChild;
  }
  if (!operation || logicalOperator(operation, source) !== symbol) return null;
  const left = withoutParentheses(operation.firstChild!);
  const last = operation.lastChild!;
  const right = operation === expression ? withoutParentheses(last) : { from: last.from, to: expression.to };
  if (losesComment(node, node.from, body.from, [left, right])) return null;

  const indent = indentAt(state, node.from);
  const open = { from: condition.from, to: left.from, insert: "(" };
  if (symbol === "||") {
    const header = [open, { from: left.to, to: condition.to, insert: ")" }];
    const orElse = `else if (${source(right.from, right.to)})`;
    if (body.name !== "Block") {
      const block = inBraces(state, body, indent);
      return [...header, { from: condition.to, to: body.to, insert: ` ${block} ${orElse} ${block}` }];
    }
    const gap = source(condition.to, body.from);
    const before = gap.includes("\n") ? `\n${indent}` : " ";
    return [...header, { from: body.to, insert: before + orElse + gap + source(body.from, body.to) }];
  }

  // The `else` would run for the left operand only.
  if (hasElse) return null;
  const unit = state.facet(indentUnit);
  return [
    open,
    { from: left.to, to: right.from, insert: `) {\n${indent}${unit}if (` },
    { from: right.to, to: condition.to, insert: ")" },
    ...lineStarts(state, node, right.from, node.to)
      .filter((from) => from < right.to || from > condition.to)
      .map((from) => ({ from, insert: unit })),
    { from: node.to, insert: `\n${indent}}` },
  ];
}

/** The only statement of an `if`, when that is another `if`. */
function nestedIf({ body }: If): If | null {
  let node: SyntaxNode | null = body;
  if (body.name === "Block") {
    const statements = [];
    for (let child = body.firstChild!.nextSibling; child && child.name !== "}"; child = child.nextSibling)
      if (!COMMENTS.includes(child.name)) statements.push(child);
    node = statements.length === 1 ? statements[0]! : null;
  }
  return node?.name === "IfStatement" ? partsOf(node) : null;
}

/** Whether `statement` ends with one that a `;` ends, and doesn't have it. */
function lacksSemicolon(statement: SyntaxNode, source: Source): boolean {
  let last = statement;
  while (["IfStatement", "ForStatement", "WhileStatement", "LabeledStatement"].includes(last.name))
    last = last.lastChild!;
  return (SIMPLE.has(last.name) || last.name === "VariableDeclaration") && source(last.to - 1, last.to) !== ";";
}

function joinChanges(state: EditorState, outer: If, source: Source): ChangeSpec[] | null {
  const inner = nestedIf(outer);
  if (!inner || outer.hasElse || inner.hasElse) return null;
  const { node } = outer;
  const [left, right, body] = [outer.expression, inner.expression, inner.body];
  if (losesComment(node, node.from, node.to, [left, right, body])) return null;

  const parentheses = (operand: SyntaxNode) => {
    const looser =
      operand.name === "BinaryExpression" && operand.getChild("LogicOp") && logicalOperator(operand, source) !== "&&";
    return looser || LOOSER.has(operand.name) ? ["(", ")"] : ["", ""];
  };
  const [leftOpen, leftClose] = parentheses(left);
  const [rightOpen, rightClose] = parentheses(right);
  const [base, indent] = [indentAt(state, node.from), indentAt(state, inner.node.from)];
  const dedented = indent.startsWith(base)
    ? lineStarts(state, node, right.from, body.to).filter(
        (from) => (from < right.to || from > inner.condition.to) && source(from, from + indent.length) === indent,
      )
    : [];
  // Without the brace after it, a line that starts with `(` or `[` could continue the statement.
  const after = source(node.to, Math.min(state.doc.length, node.to + 200));
  const end = lacksSemicolon(body, source) && !endsStatement(after) ? ";" : "";
  return [
    { from: outer.condition.from, to: left.from, insert: `(${leftOpen}` },
    { from: left.to, to: right.from, insert: `${leftClose} && ${rightOpen}` },
    { from: right.to, to: inner.condition.to, insert: `${rightClose})` },
    ...dedented.map((from) => ({ from: from + base.length, to: from + indent.length })),
    ...(body.to < node.to ? [{ from: body.to, to: node.to, insert: end }] : []),
  ];
}

type Kind = "split" | "join";

function changesAt(view: EditorView, kind: Kind): ChangeSpec[] | null {
  const { state } = view;
  const { head, empty } = state.selection.main;
  if (state.readOnly || docOf(view)?.readOnly || !empty) return null;
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const node = ifStatementAt(state, head);
  if (!node) return null;

  const usable = (statement: If | null, condition = statement?.condition) => {
    if (!statement || !condition || unclear(statement.node, condition, source)) return false;
    // The rest of a long file may not be parsed yet.
    const parsed = syntaxTree(state).length;
    return statement.node.to < parsed || parsed >= state.doc.length;
  };
  const statement = partsOf(node);
  if (kind === "split") return usable(statement) ? splitChanges(state, statement!, head, source) : null;

  // The caret may be on either `if`.
  const parent = node.parent?.name === "Block" ? node.parent.parent : node.parent;
  for (const outer of [statement, parent?.name === "IfStatement" ? partsOf(parent) : null]) {
    const inner = outer && nestedIf(outer);
    const changes = inner && usable(outer, inner.condition) ? joinChanges(state, outer, source) : null;
    if (changes) return changes;
  }
  return null;
}

/** Split with the caret on an `&&` or `||` of the condition, join with it on the keyword or condition of either `if`. */
export function splitIfIntentions(view: EditorView): ContributedIntention[] {
  return (["split", "join"] as const)
    .filter((kind) => changesAt(view, kind))
    .map((kind) => ({
      id: `javascript.${kind}If`,
      label: kind === "split" ? tx`Split into 2 'if' statements` : tx`Join two 'if' statements`,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = changesAt(view, kind);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    }));
}
