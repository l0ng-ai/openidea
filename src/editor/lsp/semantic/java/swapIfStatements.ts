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

/** The condition expression inside the parentheses and the then-branch of `ifNode`. */
function partsOf(
  state: EditorState,
  ifNode: SyntaxNode,
  limit: number,
): { condition: SyntaxNode; then: SyntaxNode } | null {
  const parentheses = ifNode.getChild("ParenthesizedExpression");
  const condition = parentheses?.firstChild?.nextSibling;
  if (!parentheses || !condition) return null;
  if (condition.from <= parentheses.from || condition.to >= parentheses.to || condition.from >= condition.to)
    return null;
  if (state.sliceDoc(parentheses.to - 1, parentheses.to) !== ")") return null;
  const then = parentheses.nextSibling;
  if (!then || then.name === "else" || then.from < parentheses.to || then.to > limit || then.from >= then.to)
    return null;
  return { condition, then };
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

  const outerParts = partsOf(state, outer, elseToken.from);
  if (!outerParts) return null;
  const nested = elseToken.nextSibling;
  if (!nested || nested.name !== "IfStatement" || nested.from < elseToken.to || nested.to > outer.to) return null;
  const nestedParts = partsOf(state, nested, nested.to);
  if (!nestedParts) return null;

  const { condition: outerCondition, then: outerThen } = outerParts;
  const { condition: nestedCondition, then: nestedThen } = nestedParts;
  if (outerCondition.to > outerThen.from || outerThen.to > nestedCondition.from || nestedCondition.to > nestedThen.from)
    return null;
  if (takesElse(nestedThen)) return null;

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
