/** PyCharm's Flip comparison: swaps the operands of the `a < b` at the caret, which becomes `b > a`. */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasError } from "./deMorgan";

const FLIPPED: Record<string, string> = {
  "==": "==",
  "!=": "!=",
  "<>": "<>",
  "<": ">",
  ">": "<",
  "<=": ">=",
  ">=": "<=",
};

const WORD_END = /[\w\P{ASCII}]$/u;

interface Flip {
  changes: ChangeSpec[];
  operator: string;
  flipped: string;
}

const isComparison = (node: SyntaxNode | null) =>
  node?.name === "BinaryExpression" && ["CompareOp", "is", "in", "not"].some((name) => node.getChild(name));

/** Whether `node` is in a field like `{a < b=}`, which prints its own source. */
export function isPrintedAsSource(node: SyntaxNode): boolean {
  for (let up = node.parent; up; up = up.parent)
    if (up.name === "FormatReplacement" && up.getChild("FormatSelfDoc")) return true;
  return false;
}

/** Whether `user` has a name that `binder` assigns, as in `(n := f()) > n // 2`. */
function usesNameBoundIn(state: EditorState, binder: SyntaxNode, user: SyntaxNode): boolean {
  const bound = new Set<string>();
  binder.cursor().iterate(({ name, from, to, node }) => {
    const target = name === "AssignOp" && state.sliceDoc(from, to) === ":=" ? node.prevSibling : null;
    if (target) bound.add(state.sliceDoc(target.from, target.to));
  });
  let used = false;
  if (bound.size)
    user.cursor().iterate(({ name, from, to }) => {
      used ||= name === "VariableName" && bound.has(state.sliceDoc(from, to));
    });
  return used;
}

/** The innermost comparison around `node` that has an operator to flip. */
function comparisonAround(node: SyntaxNode | null): SyntaxNode | null {
  for (; node; node = node.parent) if (node.name === "BinaryExpression" && node.getChild("CompareOp")) return node;
  return null;
}

/** Whether what follows `node` is parsed: `a < b` may turn out to be the start of `a < b < c`. */
export function isParsedPast(state: EditorState, node: SyntaxNode): boolean {
  const parsed = syntaxTree(state).length;
  return parsed >= state.doc.length || /\S/.test(state.sliceDoc(node.to, parsed));
}

/** The innermost `a < b` at `pos`, unless its operator can't be changed on its own. */
export function comparisonAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  const node = comparisonAround(tree.resolveInner(pos, 1)) ?? comparisonAround(tree.resolveInner(pos, -1));
  if (!node || hasError(node) || !isParsedPast(state, node)) return null;
  // The parser reads `match (a) < b:` as an annotation of `match (a) < b`.
  if (node.parent?.name === "AssignStatement" && node.nextSibling?.name === "TypeDef") return null;
  // `a < b < c` compares `b` twice, so neither half can be changed alone.
  if (isComparison(node.firstChild) || isComparison(node.parent) || isPrintedAsSource(node)) return null;
  return node;
}

/** The changes that flip the comparison at `pos`, or null when there is none to flip. */
function flipAt(state: EditorState, pos: number): Flip | null {
  const node = comparisonAt(state, pos);
  if (!node) return null;
  const left = node.firstChild!;
  const right = node.lastChild!;
  // The other order would read the name before it is assigned, or assign it before it is read.
  if (usesNameBoundIn(state, left, right) || usesNameBoundIn(state, right, left)) return null;

  const { from, to } = node.getChild("CompareOp")!;
  const operator = state.sliceDoc(from, to);
  const flipped = FLIPPED[operator];
  if (!flipped) return null;
  let first = state.sliceDoc(right.from, right.to);
  let last = state.sliceDoc(left.from, left.to);
  // `if(a)<b` would become `ifb>(a)`, and `{{` in an f-string is a brace.
  const before = state.sliceDoc(Math.max(0, left.from - 1), left.from);
  if ((WORD_END.test(before) && /^[\w\P{ASCII}]/u.test(first)) || (before === "{" && first.startsWith("{")))
    first = ` ${first}`;
  if (WORD_END.test(last) && /^\w/.test(state.sliceDoc(right.to, right.to + 1))) last += " ";
  return {
    changes: [
      { from: left.from, to: left.to, insert: first },
      { from, to, insert: flipped },
      { from: right.from, to: right.to, insert: last },
    ],
    operator,
    flipped,
  };
}

export function pythonFlipComparisonIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !state.selection.main.empty) return [];
  const flip = flipAt(state, state.selection.main.head);
  if (!flip) return [];
  const { operator, flipped } = flip;
  return [
    {
      id: "python.flipComparison",
      label: operator === flipped ? tx`Flip '${operator}'` : tx`Flip '${operator}' to '${flipped}'`,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = flipAt(view.state, view.state.selection.main.head)?.changes;
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
