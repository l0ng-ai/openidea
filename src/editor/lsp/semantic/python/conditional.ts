/**
 * PyCharm's "Transform conditional expression into if/else statement" and "Replace 'if' statement
 * with conditional expression": `x = a if c else b` and `return a if c else b` become an `if` with
 * an assignment or `return` in each branch, and back.
 */
import { indentUnit } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasSyntaxError } from "./invertIf";
import { pythonSyntax } from "./syntax";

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
  const tree = pythonSyntax(state);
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

/** Expressions that need parentheses as an operand or the condition of a conditional expression. */
const NEEDS_PARENS = new Set(["ConditionalExpression", "LambdaExpression", "NamedExpression"]);

/** `node` as an operand of a conditional expression, in parentheses when the grammar needs them. */
function conditionalOperand(state: EditorState, node: SyntaxNode): string {
  const raw = state.sliceDoc(node.from, node.to);
  const text = operandText(state, node);
  // `operandText` already wraps a multi-line operand in parentheses.
  return NEEDS_PARENS.has(node.name) && text === raw ? `(${text})` : text;
}

interface BranchAssignment {
  /** The target, annotation and `=` of the branch, without the trailing space before the value. */
  head: string;
  target: string;
  annotation: string | null;
  value: SyntaxNode;
}

function assignmentBranch(state: EditorState, statement: SyntaxNode): BranchAssignment | null {
  if (statement.name !== "AssignStatement") return null;
  const parts = childrenOf(statement).filter((child) => child.name !== "Comment");
  if (parts.length < 3) return null;
  const target = parts[0]!;
  if (target.name !== "VariableName" && target.name !== "MemberExpression") return null;
  let at = 1;
  const annotation = parts[at]?.name === "TypeDef" ? parts[at]! : null;
  if (annotation) at++;
  const operator = parts[at++];
  const value = parts[at++];
  // Chained assignments and tuples have more children.
  if (!operator || operator.name !== "AssignOp" || !value || at !== parts.length) return null;
  if (value.name === "YieldExpression") return null;
  return {
    head: state.sliceDoc(statement.from, operator.from).trimEnd(),
    target: state.sliceDoc(target.from, target.to),
    annotation: annotation ? state.sliceDoc(annotation.from, annotation.to) : null,
    value,
  };
}

function returnBranch(state: EditorState, statement: SyntaxNode): SyntaxNode | null {
  if (statement.name !== "ReturnStatement") return null;
  const parts = childrenOf(statement).filter((child) => child.name !== "Comment");
  if (parts.length !== 2 || state.sliceDoc(parts[0]!.from, parts[0]!.to) !== "return") return null;
  // `return a, b` and `return *a` have more children.
  const value = parts[1]!;
  return value.name === "YieldExpression" ? null : value;
}

/** The innermost `if` statement at `pos`. */
function ifAt(tree: Tree, pos: number): SyntaxNode | null {
  let found: SyntaxNode | null = null;
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== "IfStatement") continue;
      if (!found || node.from >= found.from) found = node;
    }
  }
  return found;
}

function ifPlanAt(view: EditorView): Plan | null {
  const { state } = view;
  const doc = docOf(view);
  const { empty, head } = state.selection.main;
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !empty) return null;
  const tree = pythonSyntax(state);
  const statement = ifAt(tree, head);
  if (!statement || !/^(?:Script|Body)$/.test(statement.parent?.name ?? "")) return null;
  if (hasSyntaxError(statement)) return null;
  // A stray `else`/`elif` after the statement is an error sibling, not part of it.
  const next = statement.nextSibling;
  if (next?.type.isError && /^(?:else|elif)\b/.test(state.sliceDoc(next.from, next.to))) return null;

  // The `if` must start its line, and the line before it cannot continue into it.
  const firstLine = state.doc.lineAt(statement.from);
  const indent = state.sliceDoc(firstLine.from, statement.from);
  if (indent.trim() || continuesLine(state, statement)) return null;

  const textOf = (node: SyntaxNode) => state.sliceDoc(node.from, node.to);
  const parts = childrenOf(statement).filter((child) => child.name !== "Comment");
  const thenBodyIndex = parts.findIndex((child) => child.name === "Body");
  // `if condition: Body else Body`, with one node for the condition and no `elif`.
  if (thenBodyIndex !== 2 || textOf(parts[0]!) !== "if" || parts.length !== thenBodyIndex + 3) return null;
  const condition = parts[1]!;
  const thenBody = parts[thenBodyIndex]!;
  const elseKeyword = parts[thenBodyIndex + 1]!;
  const elseBody = parts[thenBodyIndex + 2]!;
  if (textOf(elseKeyword) !== "else" || elseBody.name !== "Body") return null;

  const thenColon = thenBody.firstChild;
  const elseColon = elseBody.firstChild;
  if (!thenColon || thenColon.name !== ":" || !elseColon || elseColon.name !== ":") return null;
  const thenColonLine = state.doc.lineAt(thenColon.from);
  const elseLine = state.doc.lineAt(elseKeyword.from);
  const elseColonLine = state.doc.lineAt(elseColon.from);
  // The headers must end their lines, and `else` must sit at the same indentation as `if`.
  if (!/^[ \t]*$/.test(state.sliceDoc(thenColon.to, thenColonLine.to))) return null;
  if (state.sliceDoc(elseLine.from, elseKeyword.from) !== indent) return null;
  if (elseColonLine.number !== elseLine.number) return null;
  if (!/^[ \t]*$/.test(state.sliceDoc(elseColon.to, elseColonLine.to))) return null;

  const statementsOf = (body: SyntaxNode) =>
    childrenOf(body).filter((child) => child.name !== ":" && child.name !== "Comment");
  const thenStatements = statementsOf(thenBody);
  const elseStatements = statementsOf(elseBody);
  if (thenStatements.length !== 1 || elseStatements.length !== 1) return null;
  const thenStatement = thenStatements[0]!;
  const elseStatement = elseStatements[0]!;
  if (state.doc.lineAt(thenStatement.from).number <= thenColonLine.number) return null;
  if (state.doc.lineAt(elseStatement.from).number <= elseColonLine.number) return null;

  // The then branch ends its line; the else branch may end with a trailing comment.
  const thenEndLine = state.doc.lineAt(thenStatement.to);
  if (!/^[ \t]*$/.test(state.sliceDoc(thenStatement.to, thenEndLine.to))) return null;
  const elseEndLine = state.doc.lineAt(elseStatement.to);
  const tail = /^[ \t]*(#.*)?$/.exec(state.sliceDoc(elseStatement.to, elseEndLine.to));
  if (!tail) return null;
  const note = tail[1] ? `  ${tail[1]}` : "";

  // Any comment inside the statement would have no place to go, apart from the trailing one.
  let blocked = false;
  tree.iterate({
    from: statement.from,
    to: elseEndLine.to,
    enter(node) {
      if (node.type.isError) blocked = true;
      if (node.name !== "Comment") return;
      const trailing =
        node.from >= elseStatement.to &&
        node.to <= elseEndLine.to &&
        /^[ \t]*$/.test(state.sliceDoc(elseStatement.to, node.from));
      if (!trailing) blocked = true;
    },
  });
  // A comment indented under the else branch below its statement is inside it too.
  if (!blocked) {
    for (let n = elseEndLine.number + 1; n <= state.doc.lines; n++) {
      const line = state.doc.line(n);
      if (!line.text.trim()) continue;
      const leading = /^[ \t]*/.exec(line.text)![0];
      if (!line.text.trimStart().startsWith("#") || leading.length <= indent.length) break;
      blocked = true;
      break;
    }
  }
  if (blocked) return null;

  let headText: string;
  let thenValue: SyntaxNode;
  let elseValue: SyntaxNode;
  if (thenStatement.name === "AssignStatement" || elseStatement.name === "AssignStatement") {
    const thenAssign = assignmentBranch(state, thenStatement);
    const elseAssign = assignmentBranch(state, elseStatement);
    if (!thenAssign || !elseAssign || thenAssign.target !== elseAssign.target) return null;
    if (thenAssign.annotation && elseAssign.annotation && thenAssign.annotation !== elseAssign.annotation) return null;
    const target = thenAssign.annotation ? thenAssign.head : elseAssign.annotation ? elseAssign.head : thenAssign.head;
    headText = `${target} = `;
    thenValue = thenAssign.value;
    elseValue = elseAssign.value;
  } else {
    const thenReturn = returnBranch(state, thenStatement);
    const elseReturn = returnBranch(state, elseStatement);
    if (!thenReturn || !elseReturn) return null;
    headText = "return ";
    thenValue = thenReturn;
    elseValue = elseReturn;
  }

  const thenText = conditionalOperand(state, thenValue);
  const elseText = conditionalOperand(state, elseValue);
  const conditionText = conditionalOperand(state, condition);
  return {
    from: statement.from,
    to: elseEndLine.to,
    insert: `${headText}${thenText} if ${conditionText} else ${elseText}${note}`,
    caret: statement.from + state.toText(headText).length,
  };
}

export function pythonConditionalIntentions(view: EditorView): ContributedIntention[] {
  const listed = planAt(view);
  const listedIf = ifPlanAt(view);
  const intentions: ContributedIntention[] = [];
  if (listed)
    intentions.push({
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
    });
  if (listedIf)
    intentions.push({
      id: "python.ifToConditional",
      label: tx`Replace 'if' statement with conditional expression`,
      icon: "bulb",
      run: () => {
        // The document or caret may have moved since the list was shown.
        const now = ifPlanAt(view);
        if (now?.from !== listedIf.from) return;
        const { from, to, insert, caret } = now;
        view.dispatch({ changes: { from, to, insert }, selection: { anchor: caret }, userEvent: "input" });
      },
    });
  return intentions;
}
