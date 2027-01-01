/**
 * IntelliJ's Swap 'if' statements: on the `else` of an `else if`, swaps the conditions and
 * then-branches of the two `if` statements, keeping the final `else` where it is.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** The `else` keyword token at `pos`. */
function elseAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    const node = tree.resolveInner(pos, side);
    if (node.name === "else" && node.from <= pos && pos <= node.to) return node;
  }
  return null;
}

const isComment = (node: SyntaxNode) => node.name === "LineComment" || node.name === "BlockComment";

function skipComments(node: SyntaxNode | null): SyntaxNode | null {
  let next = node;
  while (next && isComment(next)) next = next.nextSibling;
  return next;
}

interface Part {
  /** The condition or the then-branch itself. */
  node: SyntaxNode;
  /** The text to move: the node with the comments next to it. */
  from: number;
  to: number;
}

/** The condition inside the parentheses of `ifNode` and its then-branch, each with its comments. */
function partsOf(ifNode: SyntaxNode, limit: number): { condition: Part; then: Part } | null {
  const parentheses = ifNode.getChild("ParenthesizedExpression");
  const open = parentheses?.firstChild;
  const close = parentheses?.lastChild;
  if (!parentheses || open?.name !== "(" || close?.name !== ")") return null;
  const first = open.nextSibling;
  const last = close.prevSibling;
  const condition = skipComments(first);
  if (!first || !last || !condition || condition.name === ")" || condition.from >= condition.to) return null;
  const start = parentheses.nextSibling;
  const then = skipComments(start);
  if (!start || !then || then.name === "else" || then.to > limit || then.from >= then.to) return null;
  return {
    // A line comment moves with its line break, or it would comment out the `)`.
    condition: { node: condition, from: first.from, to: last.name === "LineComment" ? close.from : last.to },
    then: { node: then, from: start.from, to: then.to },
  };
}

/** Names of the pattern variables that `condition` introduces when it is `value`. */
function patternVariables(state: EditorState, condition: SyntaxNode | null, value: boolean): string[] {
  if (!condition) return [];
  switch (condition.name) {
    case "ParenthesizedExpression":
      return patternVariables(state, skipComments(condition.firstChild?.nextSibling ?? null), value);
    case "UnaryExpression":
      if (state.sliceDoc(condition.from, condition.from + 1) !== "!") return [];
      return patternVariables(state, condition.lastChild, !value);
    case "BinaryExpression": {
      const operator = condition.getChild("LogicOp");
      if (!operator || state.sliceDoc(operator.from, operator.to) !== (value ? "&&" : "||")) return [];
      return [
        ...patternVariables(state, condition.firstChild, value),
        ...patternVariables(state, condition.lastChild, value),
      ];
    }
    case "InstanceofExpression": {
      const name = value ? condition.getChild("TypePattern")?.getChild("Definition") : null;
      const text = name ? state.sliceDoc(name.from, name.to) : "_";
      // `_` declares nothing.
      return text === "_" ? [] : [text];
    }
    default:
      return [];
  }
}

/** Whether `node` reads or declares a variable with one of `names`. */
function mentions(state: EditorState, node: SyntaxNode, names: readonly string[]): boolean {
  if (!names.length) return false;
  let found = false;
  node.cursor().iterate((ref) => {
    if (found) return false;
    if (ref.name === "MethodName") return false;
    if (ref.name !== "Identifier" && ref.name !== "Definition") return;
    // The member in `a.name` and `A::name`.
    const previous = ref.node.prevSibling;
    if (previous?.name === "." || (previous && ref.node.parent?.name === "MethodReference")) return;
    found = names.includes(state.sliceDoc(ref.from, ref.to));
  });
  return found;
}

/** Whether an `else` after `statement` would belong to an `if` that ends it: `if (a) b();`. */
function takesElse(statement: SyntaxNode): boolean {
  if (statement.name === "IfStatement" && !statement.getChild("else")) return true;
  const last = statement.lastChild;
  return statement.name.endsWith("Statement") && !!last && last.name.endsWith("Statement") && takesElse(last);
}

/**
 * Changes that swap the outer condition and then-branch of the `else if` whose `else` is at `pos`
 * with the inner condition and then-branch; null when `pos` is not on such an `else`.
 */
export function swapIfStatementsChange(state: EditorState, pos: number): ChangeSpec[] | null {
  const elseToken = elseAt(state, pos);
  if (!elseToken) return null;
  const outer = elseToken.parent;
  if (!outer || outer.name !== "IfStatement") return null;
  const keyword = outer.getChild("else");
  if (!keyword || keyword.from !== elseToken.from || keyword.to !== elseToken.to) return null;
  const tree = syntaxTree(state);
  // The rest of a long file may not be parsed yet.
  if (outer.to >= tree.length && tree.length < state.doc.length) return null;
  if (hasError(outer)) return null;

  const outerParts = partsOf(outer, elseToken.from);
  if (!outerParts) return null;
  const nested = elseToken.nextSibling;
  if (!nested || nested.name !== "IfStatement" || nested.from < elseToken.to || nested.to > outer.to) return null;
  const nestedParts = partsOf(nested, nested.to);
  if (!nestedParts) return null;

  const { condition: outerCondition, then: outerThen } = outerParts;
  const { condition: nestedCondition, then: nestedThen } = nestedParts;
  if (takesElse(nestedThen.node)) return null;
  // `if (!(o instanceof String s)) … else if (s.isEmpty())`: a pattern variable of one condition is
  // in scope in the `else`, so the other `if` can't trade places with it when it uses that name.
  const introduced = patternVariables(state, outerCondition.node, false);
  if (mentions(state, nestedCondition.node, introduced) || mentions(state, nestedThen.node, introduced)) return null;
  const captured = patternVariables(state, nestedCondition.node, false);
  if (mentions(state, outerCondition.node, captured) || mentions(state, outerThen.node, captured)) return null;

  const outerConditionText = state.sliceDoc(outerCondition.from, outerCondition.to);
  const nestedConditionText = state.sliceDoc(nestedCondition.from, nestedCondition.to);
  const outerThenText = state.sliceDoc(outerThen.from, outerThen.to);
  const nestedThenText = state.sliceDoc(nestedThen.from, nestedThen.to);

  return [
    { from: outerCondition.from, to: outerCondition.to, insert: nestedConditionText },
    { from: outerThen.from, to: outerThen.to, insert: nestedThenText },
    { from: nestedCondition.from, to: nestedCondition.to, insert: outerConditionText },
    { from: nestedThen.from, to: nestedThen.to, insert: outerThenText },
  ];
}

export function javaSwapIfStatementsIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  if (!swapIfStatementsChange(state, state.selection.main.head)) return [];
  return [
    {
      id: "java.swapIfStatements",
      label: tx("Swap 'if' statements"),
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = swapIfStatementsChange(view.state, view.state.selection.main.head);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
