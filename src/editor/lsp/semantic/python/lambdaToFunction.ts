/**
 * PyCharm's "Convert lambda to function": `f = lambda x: x + 1` becomes `def f(x):`, and a lambda
 * anywhere else becomes a `def` above its statement, with the new name selected in both places.
 */
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { continuesLine, operandText } from "./conditional";
import { hasSyntaxError } from "./invertIf";

/** Statements whose parts run repeatedly, conditionally or after others have bound names. */
const STAGED = /^(?:(?:If|While|With|Match|Try)Statement|StatementGroup)$/;
const LITERAL = /^(?:Number|String|None|Boolean|Ellipsis)$/;

/** The innermost lambda at `pos`, which may be at either end of it. */
function lambdaAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  let found: SyntaxNode | null = null;
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && node.name !== "LambdaExpression") node = node.parent;
    if (node && (!found || node.from > found.from)) found = node;
  }
  return found;
}

function statementOf(node: SyntaxNode): SyntaxNode | null {
  let statement: SyntaxNode | null = node;
  while (statement?.parent && !/^(?:Script|Body)$/.test(statement.parent.name)) statement = statement.parent;
  return statement?.parent ? statement : null;
}

function namesIn(state: EditorState, node: SyntaxNode, names: Set<string>) {
  node.cursor().iterate((n) => {
    if (n.name === "VariableName") names.add(state.sliceDoc(n.from, n.to));
  });
}

/** The names only visible inside `statement` around `lambda`, and whether another lambda or a comprehension holds it. */
function surroundingsOf(state: EditorState, lambda: SyntaxNode, statement: SyntaxNode) {
  const names = new Set<string>();
  let nested = false;
  for (let node = lambda.parent; node && node.to <= statement.to && node.from >= statement.from; node = node.parent) {
    if (/^(?:Script|Body)$/.test(node.name)) break;
    const typeParams = node.getChild("TypeParamList");
    if (typeParams) namesIn(state, typeParams, names);
    if (node.name === "LambdaExpression") {
      nested = true;
      namesIn(state, node.getChild("ParamList")!, names);
    }
    if (!node.getChild("for") || node.name === "ForStatement") continue;
    nested = true;
    let target = false;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "for" || child.name === "in") target = child.name === "for";
      else if (target) namesIn(state, child, names);
    }
  }
  return { names, nested };
}

function isInClassBody(statement: SyntaxNode): boolean {
  let scope = statement.parent;
  while (scope && !/^(?:Function|Class)Definition$/.test(scope.name)) scope = scope.parent;
  return scope?.name === "ClassDefinition";
}

/** Whether the lambda means the same in a `def` above `statement`, which evaluates its default values earlier. */
function canMoveAbove(state: EditorState, lambda: SyntaxNode, params: SyntaxNode, statement: SyntaxNode): boolean {
  const { names, nested } = surroundingsOf(state, lambda, statement);
  const rest = state.sliceDoc(statement.from, lambda.from) + state.sliceDoc(lambda.to, statement.to);
  const assigns = rest.includes(":=");
  for (const { nextSibling: value } of params.getChildren("AssignOp")) {
    if (!value) return false;
    if (LITERAL.test(value.name)) continue;
    if (value.name !== "VariableName" || nested || assigns || STAGED.test(statement.name)) return false;
  }
  // Lambdas and comprehensions don't see the names of the class body they are in.
  if (nested && (assigns || isInClassBody(statement))) return false;
  const used = new Set<string>();
  namesIn(state, lambda, used);
  return ![...names].some((name) => used.has(name));
}

const WORD = /[\p{L}\p{N}_]/u;

function isWordChar(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  const start = code >= 0xdc00 && code <= 0xdfff && index > 0 ? index - 1 : index;
  return WORD.test(String.fromCodePoint(text.codePointAt(start)!));
}

/** Whether `name` occurs as a whole word at or after `from`. */
function wordUsed(state: EditorState, name: string, from = 0): boolean {
  const first = state.doc.lineAt(from);
  let at = from - first.from;
  for (const text of state.doc.iterLines(first.number)) {
    if (text.includes(name, at)) {
      for (let found = text.indexOf(name, at); found >= 0; found = text.indexOf(name, found + 1)) {
        if (!isWordChar(text, found - 1) && !isWordChar(text, found + name.length)) return true;
      }
    }
    at = 0;
  }
  return false;
}

function unusedName(state: EditorState): string {
  let name = "function";
  for (let n = 1; wordUsed(state, name); n++) name = `function${n}`;
  return name;
}

/** `f` of the statement `f = lambda: …`. */
function assignedName(state: EditorState, lambda: SyntaxNode, statement: SyntaxNode): string | null {
  const target = statement.firstChild;
  if (statement.name !== "AssignStatement" || target?.name !== "VariableName") return null;
  if (target.nextSibling?.name !== "AssignOp" || lambda.to !== statement.to) return null;
  const value = target.nextSibling.nextSibling;
  return value?.name === "LambdaExpression" && value.from === lambda.from
    ? state.sliceDoc(target.from, target.to)
    : null;
}

function conversionAt(view: EditorView): TransactionSpec | null {
  const { state } = view;
  const { head, empty } = state.selection.main;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !empty) return null;
  const lambda = lambdaAt(state, head);
  const statement = lambda && statementOf(lambda);
  if (!statement || hasSyntaxError(statement)) return null;
  const params = lambda.getChild("ParamList");
  const body = lambda.lastChild;
  if (!params || !body) return null;

  // The `def` needs a line of its own.
  const indent = state.sliceDoc(state.doc.lineAt(statement.from).from, statement.from);
  if (indent.trim() || continuesLine(state, statement)) return null;
  // A comment between the parameters and the body would have no place to go.
  let hasComment = false;
  lambda.cursor().iterate((node) => {
    if (node.name === "Comment" && node.from < body.from) hasComment = true;
  });
  if (hasComment) return null;

  const definition = (name: string) =>
    `def ${name}(${state.sliceDoc(params.from, params.to).trim()}):${state.lineBreak}` +
    `${indent}${state.facet(indentUnit)}return ${operandText(state, body)}`;
  const { from } = statement;
  const nameFrom = from + "def ".length;

  const assigned = assignedName(state, lambda, statement);
  if (assigned)
    return {
      changes: { from, to: statement.to, insert: definition(assigned) },
      selection: { anchor: nameFrom },
    };

  if (!canMoveAbove(state, lambda, params, statement)) return null;
  const name = unusedName(state);
  const insert = state.toText(definition(name) + state.lineBreak + indent);
  const useFrom = lambda.from + insert.length;
  return {
    changes: [
      { from, insert },
      { from: lambda.from, to: lambda.to, insert: name },
    ],
    selection: EditorSelection.create(
      [EditorSelection.range(nameFrom, nameFrom + name.length), EditorSelection.range(useFrom, useFrom + name.length)],
      1,
    ),
  };
}

export function pythonLambdaIntentions(view: EditorView): ContributedIntention[] {
  if (!conversionAt(view)) return [];
  return [
    {
      id: "python.lambdaToFunction",
      label: tx`Convert lambda to function`,
      icon: "bulb",
      run: () => {
        const now = conversionAt(view);
        if (now) view.dispatch({ ...now, userEvent: "input" });
      },
    },
  ];
}
