/**
 * WebStorm's DeMorgan Law: rewrites the `a && b` at the caret as `!(!a || !b)` and `!(a && b)` as
 * `!a || !b`, and the same for `||`.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { NEGATED_OPERATOR, content, negated, unclear, type Source } from "./flipIf";

/** Where `a || b` can stand without parentheses, besides an operand of `||`. */
const LOOSE = new Set([
  "ParenthesizedExpression",
  "VariableDeclaration",
  "AssignmentExpression",
  "ConditionalExpression",
  "ArrowFunction",
  "ReturnStatement",
  "ExpressionStatement",
  "ArgList",
  "ArrayExpression",
  "Property",
  "ForSpec",
  "Interpolation",
  "JSXEscape",
]);

/** `&&` or `||` when `node` is such an expression. */
export function logicalOperator(node: SyntaxNode | null, source: Source): string | null {
  const operator = node?.name === "BinaryExpression" ? node.getChild("LogicOp") : null;
  const symbol = operator && source(operator.from, operator.to);
  return symbol === "&&" || symbol === "||" ? symbol : null;
}

const isNot = (node: SyntaxNode, source: Source) =>
  node.name === "UnaryExpression" && source(node.from, node.from + 1) === "!";

/** The whole `a && b && c` whose operator, or the `!` in front of its parentheses, is at `pos`. */
function expressionAt(state: EditorState, pos: number, source: Source): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    const token = syntaxTree(state).resolveInner(pos, side);
    let node = token.name === "LogicOp" ? token.parent : null;
    if (node && isNot(node, source) && node.lastChild!.name === "ParenthesizedExpression")
      node = content(node.lastChild!);
    const symbol = logicalOperator(node, source);
    if (!node || !symbol) continue;
    while (logicalOperator(node.parent, source) === symbol) node = node.parent!;
    return node;
  }
  return null;
}

/** Whether the value of `node` is always `true` or `false`; with `opposite`, whether that of its `negated` source is. */
export function isBoolean(node: SyntaxNode, source: Source, opposite = false): boolean {
  if (node.name === "ParenthesizedExpression") return isBoolean(content(node), source, opposite);
  if (logicalOperator(node, source))
    return isBoolean(node.firstChild!, source, opposite) && isBoolean(node.lastChild!, source, opposite);
  // The opposite of `!a` is `a`; that of anything else starts with a `!` or is a comparison.
  if (opposite) return !isNot(node, source) || isBoolean(node.lastChild!, source);
  if (node.name === "BinaryExpression")
    return ["CompareOp", "in", "instanceof"].some((operator) => node.getChild(operator));
  return node.name === "BooleanLiteral" || isNot(node, source);
}

/** Whether only the truthiness of `node` counts, as in a condition; null when the tree can't be trusted around it. */
function isCondition(node: SyntaxNode, source: Source): boolean | null {
  let not = false;
  let parent = node.parent!;
  while (parent.name === "ParenthesizedExpression" || logicalOperator(parent, source) || isNot(parent, source)) {
    not ||= isNot(parent, source);
    node = parent;
    parent = node.parent!;
  }
  // `new A && b` is read as `new (A && b)`, `<T>a && b` as `<T>(a && b)`.
  if (unclear(node, node, source) || parent.name === "NewExpression" || parent.name === "PrefixCast") return null;
  if (not) return true;
  if (["IfStatement", "WhileStatement", "DoStatement"].includes(parent.name)) return true;
  if (parent.name === "ConditionalExpression") return parent.firstChild!.from === node.from;
  return parent.name === "ForSpec" && node.prevSibling!.name !== "(" && node.nextSibling?.name === ";";
}

interface Rewrite {
  from: number;
  to: number;
  insert: string;
  /** The operator that goes. */
  symbol: string;
}

/** The edit that applies De Morgan's law at `pos`, or null when there is nothing to apply it to. */
function deMorganAt(state: EditorState, pos: number): Rewrite | null {
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const node = expressionAt(state, pos, source);
  if (!node) return null;
  // The rest of a long file may not be parsed yet.
  const parsed = syntaxTree(state).length;
  if (node.to >= parsed && parsed < state.doc.length) return null;
  const symbol = logicalOperator(node, source)!;
  const not = node.parent!.name === "ParenthesizedExpression" ? node.parent!.parent! : null;

  if (!not || !isNot(not, source)) {
    const condition = isCondition(node, source);
    if (condition === null || (!condition && !isBoolean(node, source))) return null;
    return { from: node.from, to: node.to, insert: `!(${negated(node, source)})`, symbol };
  }

  const condition = isCondition(not, source);
  if (condition === null || (!condition && !isBoolean(node, source, true))) return null;
  // A comment next to the parentheses would have no place to go.
  if (source(not.from, node.from).replace(/\s/g, "") !== "!(" || source(node.to, not.to).trim() !== ")") return null;
  const parent = not.parent!;
  const outer = logicalOperator(parent, source);
  const loose = LOOSE.has(parent.name) || outer === "||" || (outer === "&&" && symbol === "||");
  const text = negated(node, source);
  // A comment in front may have a line break, which would end a `return`.
  const bare = loose && !text.startsWith("/");
  // `return!(!a && b)`
  const space = bare && /[\w$]/.test(source(not.from - 1, not.from)) ? " " : "";
  return { from: not.from, to: not.to, insert: bare ? space + text : `(${text})`, symbol };
}

export function deMorganIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const symbol = deMorganAt(state, state.selection.main.head)?.symbol;
  if (!symbol) return [];
  return [
    {
      id: "javascript.deMorgan",
      label: tx`Replace '${symbol}' with '${NEGATED_OPERATOR[symbol]!}'`,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const caret = view.state.selection.main.head;
        const rewrite = deMorganAt(view.state, caret);
        if (!rewrite) return;
        const { from, to, insert } = rewrite;
        view.dispatch({
          changes: { from, to, insert },
          selection: { anchor: Math.min(caret, from + insert.length) },
          userEvent: "input",
          scrollIntoView: true,
        });
      },
    },
  ];
}
