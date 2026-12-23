/**
 * PyCharm's DeMorgan Law: rewrites the `a and b` at the caret as `not (not a or not b)` and
 * `not (a and b)` as `not a or not b`, and the same for `or`.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

type Operator = "and" | "or";

/**
 * A condition grouped as Python groups it. The parser can't be asked for that: it reads
 * `not a and b` as `not (a and b)`.
 */
type Expr = { from: number; to: number; parent?: Expr } & (
  | { kind: Operator; operators: SyntaxNode[]; parts: Expr[] }
  | { kind: "not"; keyword: SyntaxNode; operand: Expr }
  | { kind: "parens"; inner: Expr }
  | { kind: "operand"; node: SyntaxNode }
);
type Logical = Extract<Expr, { parts: Expr[] }>;

const OPPOSITE: Record<Operator, Operator> = { and: "or", or: "and" };
const COMPARISONS = new Set(["CompareOp", "is", "in", "not"]);
const NEGATED_COMPARISON: Record<string, string> = {
  "==": "!=",
  "!=": "==",
  "<>": "==",
  is: "is not",
  "is not": "is",
  in: "not in",
  "not in": "in",
};

const isOperator = (node: SyntaxNode) => node.name === "and" || node.name === "or";
const isNot = (node: SyntaxNode) => node.name === "UnaryExpression" && node.firstChild!.name === "not";
const isLogical = (node: SyntaxNode) =>
  isNot(node) || (node.name === "BinaryExpression" && !!(node.getChild("and") ?? node.getChild("or")));

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling)
    if (child.name !== "Comment") children.push(child);
  return children;
}

/** The operands and the `and`, `or` and `not` between them, in the order they are written. */
const tokensOf = (node: SyntaxNode): SyntaxNode[] =>
  isLogical(node) ? childrenOf(node).flatMap((child) => tokensOf(child)) : [node];

function read(node: SyntaxNode): Expr {
  const tokens = tokensOf(node);
  let at = 0;
  const unary = (): Expr => {
    const token = tokens[at++]!;
    if (token.name === "not") {
      const operand = unary();
      return adopt({ kind: "not", keyword: token, operand, from: token.from, to: operand.to }, operand);
    }
    const { from, to } = token;
    if (token.name !== "ParenthesizedExpression") return { kind: "operand", node: token, from, to };
    const inner = read(childrenOf(token)[1]!);
    return adopt({ kind: "parens", inner, from, to }, inner);
  };
  const chain = (kind: Operator, next: () => Expr): Expr => {
    const parts = [next()];
    const operators: SyntaxNode[] = [];
    while (tokens[at]?.name === kind) {
      operators.push(tokens[at++]!);
      parts.push(next());
    }
    if (!operators.length) return parts[0]!;
    return adopt({ kind, operators, parts, from: parts[0]!.from, to: parts.at(-1)!.to }, ...parts);
  };
  return chain("or", () => chain("and", unary));
}

function adopt(parent: Expr, ...children: Expr[]): Expr {
  for (const child of children) child.parent = parent;
  return parent;
}

const isChain = (expr: Expr | undefined): expr is Logical => expr?.kind === "and" || expr?.kind === "or";

export function hasError(node: SyntaxNode): boolean {
  if (node.nextSibling?.type.isError || node.prevSibling?.type.isError) return true;
  let error = false;
  node.cursor().iterate((n) => {
    error ||= n.type.isError;
    return !error;
  });
  return error;
}

/** The `a and b and c` with the operator at `pos`, or in the parentheses after the `not` at `pos`. */
function chainAt(expr: Expr, token: SyntaxNode): Logical | null {
  switch (expr.kind) {
    case "operand":
      return null;
    case "parens":
      return chainAt(expr.inner, token);
    case "not": {
      if (expr.keyword.from !== token.from) return chainAt(expr.operand, token);
      const inner = expr.operand.kind === "parens" ? expr.operand.inner : undefined;
      return isChain(inner) ? inner : null;
    }
    default:
      if (expr.operators.some((operator) => operator.from === token.from)) return expr;
      return expr.parts.map((part) => chainAt(part, token)).find(Boolean) ?? null;
  }
}

/** The tokens of the comparison `node` is, as `[a, is, not, b]`; empty for anything else. */
function comparison(node: SyntaxNode): SyntaxNode[] {
  const children = node.name === "BinaryExpression" ? childrenOf(node) : [];
  return children.length > 2 && COMPARISONS.has(children[1]!.name) ? children : [];
}

/**
 * Whether the value is always `True` or `False`; with `opposite`, whether that of its `negate`d form is.
 * `==` and `<` may give an array or an SQL clause, which has no truth value, so they count only where
 * the code asks for it already (`tested`), as for all but the last part of an `and`.
 */
function isBoolean(expr: Expr, opposite = false, tested = false): boolean {
  switch (expr.kind) {
    case "parens":
      return isBoolean(expr.inner, opposite, tested);
    case "not":
      return !opposite || isBoolean(expr.operand, false, true);
    case "operand": {
      if (opposite || expr.node.name === "Boolean") return true;
      const operator = comparison(expr.node)[1]?.name;
      return !!operator && (tested || operator !== "CompareOp");
    }
    default:
      return expr.parts.every((part, i) => isBoolean(part, opposite, tested || i < expr.parts.length - 1));
  }
}

/** Whether only the truthiness of `expr`, which is part of `outermost`, counts, as in a condition. */
function isCondition(expr: Expr, outermost: SyntaxNode): boolean {
  for (let up = expr.parent; up; up = up.parent) if (up.kind === "not") return true;
  return /^(?:if|elif|while|assert)$/.test(outermost.prevSibling?.name ?? "");
}

interface Edit {
  from: number;
  to: number;
  insert: string;
}

const insertion = (at: number, insert: string): Edit => ({ from: at, to: at, insert });

/** `edits` in document order, with a space where two words would meet, as in `(a)and(b)`. */
function spaced(state: EditorState, edits: Edit[]): Edit[] {
  const sorted = [...edits].sort((a, b) => a.from - b.from || a.to - b.to);
  return sorted.map((edit, i) => {
    const previous = sorted[i - 1];
    const before =
      previous?.insert && previous.to === edit.from
        ? previous.insert
        : state.sliceDoc(Math.max(0, edit.from - 1), edit.from);
    return /\w$/.test(before) && /^\w/.test(edit.insert) ? { ...edit, insert: ` ${edit.insert}` } : edit;
  });
}

/** From the `not` to what it negates; a comment or line break in between stays. */
function dropNot(state: EditorState, keyword: SyntaxNode): Edit {
  const space = /^[ \t]*/.exec(state.sliceDoc(keyword.to, state.doc.lineAt(keyword.to).to))![0];
  return { from: keyword.from, to: keyword.to + space.length, insert: "" };
}

/** The edits that turn `expr` into its opposite. */
function negate(state: EditorState, expr: Expr): Edit[] {
  switch (expr.kind) {
    case "not":
      return [dropNot(state, expr.keyword)];
    case "parens":
      if (expr.inner.kind === "operand" && !comparison(expr.inner.node).length) return [insertion(expr.from, "not ")];
      return negate(state, expr.inner);
    case "operand": {
      const [left, first, ...rest] = comparison(expr.node);
      const right = rest.pop();
      const last = rest.pop() ?? first;
      const opposite = first && last && NEGATED_COMPARISON[state.sliceDoc(first.from, last.to).replace(/\s+/g, " ")];
      // `a < b` isn't the opposite of `a >= b` for sets or NaN, and `a == b == c` has none.
      if (!opposite || comparison(left!).length || comparison(right!).length) return [insertion(expr.from, "not ")];
      return [{ from: first.from, to: last.to, insert: opposite }];
    }
    default:
      return [
        ...expr.operators.map(({ from, to }) => ({ from, to, insert: OPPOSITE[expr.kind] })),
        ...expr.parts.flatMap((part) => {
          const edits = negate(state, part);
          // The `and` in `a and b or c` becomes the looser operator.
          if (part.kind !== "and") return edits;
          return [insertion(part.from, "("), ...edits, insertion(part.to, ")")];
        }),
      ];
  }
}

/** The edits that take the `not` and, where they aren't needed, the parentheses off `chain`. */
function unwrap(state: EditorState, not: Expr & { kind: "not" }, chain: Logical): Edit[] {
  const { from, to } = not.operand;
  const before = state.sliceDoc(from + 1, chain.from);
  const after = state.sliceDoc(chain.to, to - 1);
  const outer = not.parent?.kind;
  const edits = [dropNot(state, not.keyword)];
  // Without them, a line break would end the statement, and `{{` in an f-string is a brace.
  const braces = state.sliceDoc(not.from - 1, not.from) + state.sliceDoc(chain.from, chain.from + 1) === "{{";
  const needed = braces || /\S/.test(before + after) || state.sliceDoc(from, to).includes("\n");
  if (needed || outer === "not" || (outer === "and" && chain.kind === "and")) return edits;
  // `not (a and b)if c else d`
  const space = /\w/.test(state.sliceDoc(to, to + 1)) ? " " : "";
  return [...edits, { from, to: chain.from, insert: "" }, { from: chain.to, to, insert: space }];
}

interface Rewrite {
  edits: Edit[];
  /** The operator that goes. */
  operator: Operator;
}

/** The edits that apply De Morgan's law at `pos`, or null when there is nothing to apply it to. */
function deMorganAt(state: EditorState, pos: number): Rewrite | null {
  const tree = syntaxTree(state);
  const token = ([1, -1] as const)
    .map((side) => tree.resolveInner(pos, side))
    .find((node) => (isOperator(node) || node.name === "not") && isLogical(node.parent!));
  if (!token) return null;
  let outermost = token.parent!;
  while (outermost.parent && (isLogical(outermost.parent) || outermost.parent.name === "ParenthesizedExpression"))
    outermost = outermost.parent;
  // The rest of a long file may not be parsed yet.
  if (hasError(outermost) || (outermost.to >= tree.length && tree.length < state.doc.length)) return null;

  const chain = chainAt(read(outermost), token);
  if (!chain) return null;
  const operator = chain.kind;
  const not = chain.parent?.kind === "parens" ? chain.parent.parent : undefined;
  if (not?.kind === "not") {
    if (!isCondition(not, outermost) && !isBoolean(chain, true)) return null;
    return { edits: spaced(state, [...unwrap(state, not, chain), ...negate(state, chain)]), operator };
  }
  if (!isCondition(chain, outermost) && !isBoolean(chain)) return null;
  const edits = [insertion(chain.from, "not ("), ...negate(state, chain), insertion(chain.to, ")")];
  return { edits: spaced(state, edits), operator };
}

export function pythonDeMorganIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !state.selection.main.empty) return [];
  const operator = deMorganAt(state, state.selection.main.head)?.operator;
  if (!operator) return [];
  return [
    {
      id: "python.deMorgan",
      label: tx`Replace '${operator}' with '${OPPOSITE[operator]}'`,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const edits = deMorganAt(view.state, view.state.selection.main.head)?.edits;
        if (edits) view.dispatch({ changes: edits, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
