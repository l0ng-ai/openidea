/**
 * IntelliJ's Replace 'if else' with '?:' and the reverse, for a conditional expression that is
 * returned, assigned, the value of a declared variable or a statement of its own.
 */
import { indentUnit, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import {
  COMMENTS,
  content,
  endsStatement,
  ifStatementAt,
  indentAt,
  insideString,
  reindented,
  unclear,
  type Source,
} from "./flipIf";

export interface Rewrite {
  from: number;
  to: number;
  insert: string;
  caret: number;
}

/** Expressions that need parentheses in front of a `?`. */
const LOOSER = new Set([
  "ArrowFunction",
  "AssignmentExpression",
  "ConditionalExpression",
  "SequenceExpression",
  "YieldExpression",
]);

const EFFECTS = new Set([
  "AssignmentExpression",
  "AwaitExpression",
  "CallExpression",
  "DynamicImport",
  "NewExpression",
  "TaggedTemplateExpression",
  "YieldExpression",
]);

/** `a ??= b ? c : d` evaluates `b` only if it assigns. */
const LOGICAL = new Set(["??=", "||=", "&&="]);

/** Whether evaluating `node` may change what a variable or a property holds. */
export function hasEffects(node: SyntaxNode, source: Source): boolean {
  let found = false;
  node.cursor().iterate(({ name, from, to }) => {
    if (EFFECTS.has(name)) found = true;
    else if (name === "PostfixExpression") found ||= /(\+\+|--)$/.test(source(from, to));
    else if (name === "UnaryExpression") found ||= /^(\+\+|--|delete\b)/.test(source(from, to));
  });
  return found;
}

/**
 * Whether `target` and `condition` can be evaluated in either order: `target = a ? b : c` evaluates
 * the target first, `if (a) target = b` last.
 */
function independent(target: SyntaxNode, operator: SyntaxNode, condition: SyntaxNode, source: Source): boolean {
  if (operator.name === "Equals") {
    if (target.name === "VariableName") return true;
    if (target.firstChild!.name === "this" && target.lastChild!.name.endsWith("PropertyName")) return true;
  }
  if (LOGICAL.has(source(operator.from, operator.to))) return false;
  return !hasEffects(condition, source) && !hasEffects(target, source);
}

/** Whether `node` has a comment outside the `kept` nodes, which would get lost. */
function losesComment(node: SyntaxNode, kept: readonly SyntaxNode[]): boolean {
  let found = false;
  node.cursor().iterate(({ name, from, to }) => {
    // A comment in front of a value is taken for the value.
    if (COMMENTS.includes(name) && !kept.some((k) => !COMMENTS.includes(k.name) && k.from <= from && to <= k.to))
      found = true;
  });
  return found;
}

/** Whether `node` ends with a cast; `a as T ? b : c` may be read as the type `T?`. */
function endsWithCast(node: SyntaxNode): boolean {
  for (let n = node; n.name === "BinaryExpression"; n = n.lastChild!)
    if (n.getChild("as") ?? n.getChild("satisfies")) return true;
  return false;
}

export function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** The rest of a long file may not be parsed yet. */
export function parsedTo(state: EditorState, pos: number): boolean {
  const parsed = syntaxTree(state).length;
  return pos < parsed || parsed >= state.doc.length;
}

interface Branch {
  /** The source in front of the value: `return` or `a.b =`. */
  head: string;
  value: SyntaxNode;
  assignment: SyntaxNode | null;
}

/** The value a branch of an `if` returns or assigns, when it does nothing else. */
function branchOf(node: SyntaxNode, source: Source): Branch | null {
  let statement: SyntaxNode | null = node;
  if (node.name === "Block") {
    statement = node.firstChild!.nextSibling;
    if (!statement || statement.nextSibling?.name !== "}") return null;
  }
  if (statement.name === "ReturnStatement") {
    const value = statement.firstChild!.nextSibling;
    return value && value.name !== ";" ? { head: "return", value, assignment: null } : null;
  }
  const assignment = statement.name === "ExpressionStatement" ? statement.firstChild! : null;
  if (assignment?.name !== "AssignmentExpression") return null;
  const [target, value] = [assignment.firstChild!, assignment.lastChild!];
  // A line that starts with `(` or `[` could continue the statement above it.
  if (
    !["VariableName", "MemberExpression"].includes(target.name) ||
    !/^[\p{L}\w$]/u.test(source(target.from, target.to))
  )
    return null;
  const operator = target.nextSibling!;
  return { head: `${source(target.from, target.to)} ${source(operator.from, operator.to)}`, value, assignment };
}

/** The edit that turns the `if` statement at `pos` into a conditional expression. */
function ifToConditional(state: EditorState, pos: number): Rewrite | null {
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const node = ifStatementAt(state, pos);
  const parentheses = node?.getChild("ParenthesizedExpression");
  const elseKeyword = node?.getChild("else");
  if (!node || !parentheses || !elseKeyword || !parsedTo(state, node.to)) return null;
  if (unclear(node, parentheses, source)) return null;
  const condition = content(parentheses);
  const yes = branchOf(elseKeyword.prevSibling!, source);
  const no = branchOf(elseKeyword.nextSibling!, source);
  if (!yes || !no || yes.head !== no.head || losesComment(node, [condition, yes.value, no.value])) return null;
  const { assignment } = yes;
  if (assignment && !independent(assignment.firstChild!, assignment.firstChild!.nextSibling!, condition, source))
    return null;

  const indent = indentAt(state, node.from);
  const operand = (value: SyntaxNode) => {
    const text = reindented(state, value, indentAt(state, value.from), indent);
    return value.name === "SequenceExpression" ? `(${text})` : text;
  };
  const test = source(condition.from, condition.to);
  const start = `${yes.head} ${LOOSER.has(condition.name) || endsWithCast(condition) ? `(${test})` : test} `;
  const semicolon =
    [yes, no].some(({ value, assignment: a }) => (a ?? value).nextSibling?.name === ";") ||
    !endsStatement(source(node.to, Math.min(state.doc.length, node.to + 200)));
  return {
    from: node.from,
    to: node.to,
    insert: `${start}? ${operand(yes.value)} : ${operand(no.value)}${semicolon ? ";" : ""}`,
    caret: node.from + start.length,
  };
}

/** Nodes that hold a list of statements. */
const LISTS = new Set(["Script", "Block", "SwitchBody"]);

/** Whether an `if` can stand in place of `statement`, and mean the same. */
export function holdsStatements(statement: SyntaxNode, source: Source): boolean {
  const parent = statement.parent!;
  // The code of a Svelte tag, `{a ? b : c}`, is a script of its own.
  if (parent.name === "Script") return !parent.parent?.name.startsWith("Svelte");
  // Svelte declares the variable of `$: x = …`, but not of an assignment in a block.
  return parent.name !== "LabeledStatement" || source(parent.from, parent.firstChild!.to) !== "$";
}

/** Where an expression can't start a statement: it would be read as a block or a declaration. */
const NOT_A_STATEMENT = /^(?:\{|(?:function|class|let|async\s+function)\b)/;

/** `value` on a line indented by `indent`; its later lines follow, wherever they were aligned to. */
function placed(state: EditorState, value: SyntaxNode, indent: string): string {
  const inString = insideString(value);
  const indents: string[] = [];
  for (let pos = state.doc.lineAt(value.from).to + 1; pos <= value.to;) {
    const line = state.doc.lineAt(pos);
    if (line.text.trim() && !inString(pos)) indents.push(indentAt(state, pos));
    pos = line.to + 1;
  }
  const outer = indents.reduce((a, b) => (b.length < a.length ? b : a), indents[0] ?? "");
  // `foo({ … })` ends at the indentation of its first line, `foo⏎.bar()` one level deeper.
  const closed = /^\s*(?:[)\]}]|<\/|\/>)/.test(state.doc.lineAt(value.to).text);
  return reindented(state, value, outer, closed ? indent : indent + state.facet(indentUnit));
}

/** The edit that turns the conditional expression whose `?` or `:` is at `pos` into an `if` statement. */
function conditionalToIf(state: EditorState, pos: number): Rewrite | null {
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const tree = syntaxTree(state);
  const conditional = ([1, -1] as const)
    .map((side) => tree.resolveInner(pos, side))
    .find((token) => token.name === "LogicOp" && token.parent!.name === "ConditionalExpression")?.parent;
  if (!conditional) return null;
  let value = conditional;
  while (value.parent!.name === "ParenthesizedExpression") value = value.parent!;

  const owner = value.parent!;
  let statement = owner;
  /** The source in front of the value in each branch. */
  let head = "";
  let declaration = "";
  if (owner.name === "ReturnStatement") head = "return ";
  else if (owner.name === "AssignmentExpression") {
    const [target, operator] = [owner.firstChild!, owner.firstChild!.nextSibling!];
    if (value.from < operator.to || owner.parent!.name !== "ExpressionStatement") return null;
    if (!independent(target, operator, conditional.firstChild!, source)) return null;
    statement = owner.parent!;
    head = `${source(target.from, operator.to)} `;
  } else if (owner.name === "VariableDeclaration") {
    const [keyword, name] = [owner.firstChild!, owner.firstChild!.nextSibling!];
    if (!["const", "let", "var"].includes(keyword.name) || name.name !== "VariableDefinition") return null;
    // `const a = …, b = …`; an exported variable, or the one of a `for`, has to stay where it is.
    if (owner.getChild(",") || !LISTS.has(owner.parent!.name)) return null;
    const equals = owner.getChild("Equals")!;
    head = `${source(name.from, name.to)} = `;
    const kind = keyword.name === "const" ? "let" : keyword.name;
    declaration = kind + source(keyword.to, equals.from).trimEnd();
  } else if (owner.name !== "ExpressionStatement") return null;
  if (!parsedTo(state, statement.to) || hasError(statement)) return null;
  if (unclear(conditional, conditional.firstChild!, source) || !holdsStatements(statement, source)) return null;

  const [question, colon] = conditional.getChildren("LogicOp");
  const condition = conditional.firstChild!;
  const [yes, no] = [question!.nextSibling!, conditional.lastChild!];
  // The language reads `yield a ? b : c` as `yield (a ? b : c)`.
  if (!colon || condition.name === "YieldExpression" || losesComment(statement, [condition, yes, no])) return null;

  const unit = state.facet(indentUnit);
  const outer = indentAt(state, statement.from);
  // The body of an `if` or a loop without braces gets them.
  const bare = !LISTS.has(statement.parent!.name);
  const indent = bare ? outer + unit : outer;
  const semicolon = statement.lastChild!.name === ";" ? ";" : "";
  const branch = (node: SyntaxNode) => {
    const text = placed(state, node, indent + unit);
    return `{\n${indent}${unit}${head}${!head && NOT_A_STATEMENT.test(text) ? `(${text})` : text}${semicolon}\n${indent}}`;
  };
  const test = placed(state, condition, indent);
  const before = (bare ? `{\n${indent}` : "") + (declaration && `${declaration}${semicolon}\n${indent}`);
  return {
    from: statement.from,
    to: statement.to,
    insert:
      `${before}if ${condition.name === "ParenthesizedExpression" ? test : `(${test})`} ` +
      `${branch(yes)} else ${branch(no)}${bare ? `\n${outer}}` : ""}`,
    caret: statement.from + before.length,
  };
}

/** The action that makes the edit `rewrite` finds at the caret, or none when it finds none. */
export function rewriteIntention(
  view: EditorView,
  id: string,
  label: string,
  rewrite: (state: EditorState, pos: number) => Rewrite | null,
): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  if (!rewrite(state, state.selection.main.head)) return [];
  const run = () => {
    // The document may have changed while the popup waited for the language server.
    const edit = rewrite(view.state, view.state.selection.main.head);
    if (!edit) return;
    const { from, to, insert, caret } = edit;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: caret },
      userEvent: "input",
      scrollIntoView: true,
    });
  };
  return [{ id, label, icon: "bulb", run }];
}

export function conditionalIntentions(view: EditorView): ContributedIntention[] {
  return [
    ...rewriteIntention(view, "javascript.ifToConditional", tx`Replace '${"if else"}' with '${"?:"}'`, ifToConditional),
    ...rewriteIntention(view, "javascript.conditionalToIf", tx`Replace '${"?:"}' with '${"if else"}'`, conditionalToIf),
  ];
}
