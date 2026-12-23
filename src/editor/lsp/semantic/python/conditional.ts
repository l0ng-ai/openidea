/**
 * PyCharm's "Transform conditional expression into if/else statement": `x = a if c else b` and
 * `return a if c else b` become an `if` with an assignment or `return` in each branch.
 */
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

interface Plan {
  from: number;
  to: number;
  insert: string;
  /** Where the new `if` starts. */
  caret: number;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

/** The children of `node` without its brackets, keywords and comments. */
const operandsOf = (node: SyntaxNode) =>
  childrenOf(node).filter(({ name }) => !/^(?:[()]|if|else|Comment)$/.test(name));

/** Whether the line break at `pos` is inside brackets or a string of `operand`. */
function breakIsEnclosed(operand: SyntaxNode, pos: number): boolean {
  for (let node: SyntaxNode | null = operand.resolveInner(pos); node && node.from >= operand.from; node = node.parent) {
    if (node.to > operand.to) break;
    if (/^(?:Format)?String$/.test(node.name)) return true;
    if (childrenOf(node).some((child) => /^[([{]$/.test(child.name) && child.to <= pos)) return true;
  }
  return false;
}

/** The operand as written, in parentheses when it only spans lines thanks to the ones around the conditional. */
export function operandText(state: EditorState, operand: SyntaxNode): string {
  const text = state.sliceDoc(operand.from, operand.to);
  const last = state.doc.lineAt(operand.to).number;
  for (let n = state.doc.lineAt(operand.from).number; n < last; n++)
    if (!breakIsEnclosed(operand, state.doc.line(n).to)) return `(${text})`;
  return text;
}

/** Whether a backslash joins the line before `statement` to it, as in `if z: \`. */
export function continuesLine(state: EditorState, statement: SyntaxNode): boolean {
  const { from } = state.doc.lineAt(statement.from);
  if (from === 0 || state.sliceDoc(from - 2, from - 1) !== "\\") return false;
  let root = statement;
  while (root.parent) root = root.parent;
  return root.resolveInner(from - 1, -1).name !== "Comment";
}

/** The assignment or `return` around `pos`. */
function statementAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  for (const side of [1, -1] as const)
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent)
      if (/^(?:Assign|Return)Statement$/.test(node.name)) return node;
  return null;
}

function planAt(view: EditorView): Plan | null {
  const { state } = view;
  const doc = docOf(view);
  const { empty, head } = state.selection.main;
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !empty) return null;
  const statement = statementAt(state, head);
  if (!statement) return null;

  // Only a value that is the conditional and nothing else: `a if c else b, d` is a tuple.
  const parts = childrenOf(statement);
  const value = parts.pop();
  const keyword = parts.pop();
  if (!value || !/^(?:AssignOp|return)$/.test(keyword?.name ?? "")) return null;
  if (head < value.from || head > value.to) return null;
  let conditional: SyntaxNode | null = value;
  while (conditional?.name === "ParenthesizedExpression") conditional = operandsOf(conditional)[0] ?? null;
  if (conditional?.name !== "ConditionalExpression") return null;
  const operands = operandsOf(conditional);
  if (operands.length !== 3) return null;

  // Comments between the operands would have no place to go.
  let blocked = false;
  statement.cursor().iterate((node) => {
    if (node.type.isError) blocked = true;
    if (node.name === "Comment" && !operands.some(({ from, to }) => node.from >= from && node.to <= to)) blocked = true;
  });
  if (blocked) return null;

  // The statement must have its lines to itself, apart from a comment at the end.
  const firstLine = state.doc.lineAt(statement.from);
  const indent = state.sliceDoc(firstLine.from, statement.from);
  const comment = /^\s*(#.*)?$/.exec(state.sliceDoc(value.to, state.doc.lineAt(value.to).to));
  if (indent.trim() || !comment || continuesLine(state, statement)) return null;

  const br = state.lineBreak;
  let target = state.sliceDoc(statement.from, keyword!.to);
  let declaration = "";
  const annotation = statement.getChild("TypeDef");
  if (annotation) {
    // `x: int` goes first: repeating it is an error to type checkers, one branch alone hides it from the other.
    const type = state.sliceDoc(annotation.from, annotation.to);
    const name = state.sliceDoc(statement.from, annotation.prevSibling!.to);
    // Python evaluates `a[f()]` in `a[f()]: int` too, so only `x` and `self.x` can be written twice.
    if (/\b(?:Final|TypeAlias)\b/.test(type) || !/^[^\s.()[\]]+(?:\.[^\s.()[\]]+)?$/.test(name)) return null;
    declaration = state.sliceDoc(statement.from, annotation.to) + br + indent;
    target = `${name} =`;
  }
  const [then, condition, otherwise] = operands.map((operand) => operandText(state, operand));
  const body = br + indent + state.facet(indentUnit) + target + " ";
  const note = comment[1] ? `  ${comment[1]}` : "";
  return {
    from: statement.from,
    to: state.doc.lineAt(value.to).to,
    insert: `${declaration}if ${condition}:${note}${body}${then}${br}${indent}else:${body}${otherwise}`,
    caret: statement.from + state.toText(declaration).length,
  };
}

export function pythonConditionalIntentions(view: EditorView): ContributedIntention[] {
  const listed = planAt(view);
  if (!listed) return [];
  return [
    {
      id: "python.conditionalToIf",
      label: tx`Transform conditional expression into if/else statement`,
      icon: "bulb",
      run: () => {
        // The document or caret may have moved since the list was shown.
        const now = planAt(view);
        if (now?.from !== listed.from) return;
        const { from, to, insert, caret } = now;
        view.dispatch({ changes: { from, to, insert }, selection: { anchor: caret }, userEvent: "input" });
      },
    },
  ];
}
