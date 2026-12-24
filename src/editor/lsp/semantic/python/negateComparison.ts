/**
 * PyCharm's Negate comparison: rewrites the `a < b` at the caret as `not a >= b`, and
 * `not (a == b)` as `a != b`.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasError } from "./deMorgan";

const NEGATED: Record<string, string> = {
  "==": "!=",
  "!=": "==",
  "<>": "==",
  "<": ">=",
  ">": "<=",
  "<=": ">",
  ">=": "<",
};

const WORD_END = /[\w\P{ASCII}]$/u;
const WORD_START = /^[\w\P{ASCII}]/u;

interface Negate {
  changes: ChangeSpec[];
  operator: string;
  negated: string;
}

const isComparison = (node: SyntaxNode | null) =>
  node?.name === "BinaryExpression" && ["CompareOp", "is", "in", "not"].some((name) => node.getChild(name));

/** Whether `node` is in a field like `{a < b=}`, which prints its own source. */
function isPrintedAsSource(node: SyntaxNode): boolean {
  for (let up = node.parent; up; up = up.parent)
    if (up.name === "FormatReplacement" && up.getChild("FormatSelfDoc")) return true;
  return false;
}

/** The innermost comparison around `node` that has an operator to negate. */
function comparisonAround(node: SyntaxNode | null): SyntaxNode | null {
  for (; node; node = node.parent) if (node.name === "BinaryExpression" && node.getChild("CompareOp")) return node;
  return null;
}

/** Whether deleting [from, to) would drop a comment. */
function hasComment(tree: Tree, from: number, to: number): boolean {
  if (from >= to) return false;
  let found = false;
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (node.name === "Comment" && node.from < to && node.to > from) found = true;
      return !found;
    },
  });
  return found;
}

/** The unary `not` around `comparison`, through parentheses, if there is one. */
function notAround(comparison: SyntaxNode): SyntaxNode | null {
  let parent = comparison.parent;
  while (parent?.name === "ParenthesizedExpression") parent = parent.parent;
  return parent?.name === "UnaryExpression" && parent.firstChild?.name === "not" ? parent : null;
}

/** The changes that negate the comparison at `pos`, or null when there is none to negate. */
function negateAt(state: EditorState, pos: number): Negate | null {
  const tree = syntaxTree(state);
  const node = comparisonAround(tree.resolveInner(pos, 1)) ?? comparisonAround(tree.resolveInner(pos, -1));
  // The rest of a long file may not be parsed yet.
  if (!node || hasError(node) || (node.to >= tree.length && tree.length < state.doc.length)) return null;
  const left = node.firstChild!;
  // `a < b < c` compares `b` twice, so no part of it can be negated alone.
  if (isComparison(left) || isComparison(node.parent) || isPrintedAsSource(node)) return null;

  const { from: opFrom, to: opTo } = node.getChild("CompareOp")!;
  const operator = state.sliceDoc(opFrom, opTo);
  const negated = NEGATED[operator];
  if (!negated) return null;

  const not = notAround(node);
  if (!not) {
    // `if(a)<b` would become `ifnot (a)<b`.
    const before = state.sliceDoc(Math.max(0, node.from - 1), node.from);
    const prefix = WORD_END.test(before) ? " not " : "not ";
    return {
      changes: [
        { from: node.from, to: node.from, insert: prefix },
        { from: opFrom, to: opTo, insert: negated },
      ],
      operator,
      negated,
    };
  }

  // Deleting the `not` and parentheses must not drop a comment, join two words, or
  // remove the parentheses around a comparison that spans lines.
  if (hasComment(tree, not.from, node.from) || hasComment(tree, node.to, not.to)) return null;
  if (node.parent?.name === "ParenthesizedExpression" && state.sliceDoc(node.from, node.to).includes("\n")) return null;
  const before = state.sliceDoc(Math.max(0, not.from - 1), not.from);
  const after = state.sliceDoc(not.to, not.to + 1);
  const leading = WORD_END.test(before) ? " " : "";
  const trailing = WORD_START.test(after) ? " " : "";
  return {
    changes: [
      { from: not.from, to: node.from, insert: leading },
      { from: opFrom, to: opTo, insert: negated },
      { from: node.to, to: not.to, insert: trailing },
    ],
    operator,
    negated,
  };
}

export function pythonNegateComparisonIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !state.selection.main.empty) return [];
  const negate = negateAt(state, state.selection.main.head);
  if (!negate) return [];
  const { operator, negated } = negate;
  return [
    {
      id: "python.negateComparison",
      label: tx`Negate '${operator}' to '${negated}'`,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = negateAt(view.state, view.state.selection.main.head)?.changes;
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
