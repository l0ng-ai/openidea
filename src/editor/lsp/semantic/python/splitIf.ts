/**
 * PyCharm's "Split into 2 'if' statements" and "Join two 'if' statements" intentions. Splitting at
 * an `and` nests the right operand in its own `if`; at an `or` it becomes an `elif` with a copy of
 * the body. Joining turns an `if` that holds nothing but another `if` into one `and` condition.
 */
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasSyntaxError } from "./invertIf";

/** One `if` or `elif` of a statement. */
interface Branch {
  keyword: SyntaxNode;
  condition: SyntaxNode;
  body: SyntaxNode;
  /** No `elif` or `else` follows. */
  last: boolean;
}

function branchesOf(statement: SyntaxNode): Branch[] {
  const branches: Branch[] = [];
  for (let node = statement.firstChild; node; node = node.nextSibling) {
    if (node.name === "else") branches.at(-1)!.last = false;
    if (node.name !== "if" && node.name !== "elif") continue;
    if (branches.length) branches.at(-1)!.last = false;
    const condition = node.nextSibling;
    const body = condition?.nextSibling;
    if (!condition || body?.name !== "Body") return [];
    branches.push({ keyword: node, condition, body, last: true });
  }
  return branches;
}

const LOOSE = new Set(["ConditionalExpression", "LambdaExpression", "NamedExpression"]);
const TRANSPARENT = new Set(["BinaryExpression", "UnaryExpression", "AwaitExpression"]);

/**
 * The `and`/`or` tokens of a condition outside brackets, and whether it holds an operator that binds
 * looser than both. Read from the tokens, since the grammar nests `not a and b` as `not (a and b)`.
 */
function operatorsOf(node: SyntaxNode, found = { operators: [] as SyntaxNode[], loose: false }) {
  if (node.name === "and" || node.name === "or") found.operators.push(node);
  if (LOOSE.has(node.name)) found.loose = true;
  if (TRANSPARENT.has(node.name))
    for (let child = node.firstChild; child; child = child.nextSibling) operatorsOf(child, found);
  return found;
}

function hasComment(tree: Tree, from: number, to: number): boolean {
  let found = false;
  tree.iterate({ from, to, enter: (node) => void (found ||= node.name === "Comment") });
  return found;
}

/** Whether the body declares a `global` or `nonlocal` name, which can't be repeated after its use. */
function declaresScope(body: SyntaxNode): boolean {
  let found = false;
  body.cursor().iterate((node) => {
    if (node.name === "ScopeStatement") found = true;
    return node.name !== "FunctionDefinition" && node.name !== "ClassDefinition";
  });
  return found;
}

/** Whether a line break in the range is only allowed by the parentheses around it. */
function needsBrackets(state: EditorState, tree: Tree, from: number, to: number): boolean {
  let depth = 0;
  let end = from;
  let found = false;
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (node.from < from || node.to > to) return;
      const string = node.name === "String" || node.name === "FormatString";
      if (node.node.firstChild && !string) return;
      if (depth === 0 && /(?:^|[^\\])\n/.test(state.doc.sliceString(end, node.from))) found = true;
      if (/^[([{]$/.test(node.name)) depth++;
      else if (/^[)\]}]$/.test(node.name)) depth--;
      end = node.to;
      if (string) return false;
    },
  });
  return found;
}

const indentAt = (state: EditorState, pos: number) => /^[ \t]*/.exec(state.doc.lineAt(pos).text)![0];

/** The last line of a body, with the comments below it that are indented deeper than its `if`. */
function lastLineOf(state: EditorState, body: SyntaxNode, base: string): number {
  const text = state.doc.sliceString(body.from, body.to);
  let last = state.doc.lineAt(body.from + text.trimEnd().length).number;
  for (let n = last + 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n).text;
    if (!line.trim()) continue;
    if (!line.trimStart().startsWith("#") || /^[ \t]*/.exec(line)![0].length <= base.length) break;
    last = n;
  }
  return last;
}

/** The non-blank lines of a body below its colon, without those that start inside a string. */
function bodyLines(state: EditorState, tree: Tree, body: SyntaxNode, last: number) {
  const lines = [];
  for (let n = state.doc.lineAt(body.from).number + 1; n <= last; n++) {
    const line = state.doc.line(n);
    if (!line.text.trim()) continue;
    let node: SyntaxNode | null = tree.resolveInner(line.from, 1);
    while (node && !((node.name === "String" || node.name === "FormatString") && node.from < line.from))
      node = node.parent;
    if (!node) lines.push(line);
  }
  return lines;
}

/** The statements of a body, without its colon and comments. */
function statementsOf(body: SyntaxNode): SyntaxNode[] {
  const statements = [];
  for (let node = body.firstChild; node; node = node.nextSibling)
    if (node.name !== ":" && node.name !== "Comment") statements.push(node);
  return statements;
}

interface Plan {
  kind: "split" | "join";
  changes: ChangeSpec;
}

function splitPlan(state: EditorState, tree: Tree, branch: Branch, head: number): Plan | null {
  const { keyword, condition, body } = branch;
  let content = condition;
  while (content.name === "ParenthesizedExpression") content = content.firstChild!.nextSibling!;
  const { operators, loose } = operatorsOf(content);
  const operator = operators.find((node) => node.from <= head && head <= node.to);
  if (!operator || loose || hasComment(tree, condition.from, condition.to)) return null;
  const isAnd = operator.name === "and";
  if (isAnd && (!branch.last || operators.some((node) => node.name === "or"))) return null;

  const operand = (from: number, to: number) => {
    const text = state.sliceDoc(from, to);
    return needsBrackets(state, tree, from, to) ? `(${text})` : text;
  };
  const left = operand(content.from, operator.prevSibling!.to);
  const right = operand(operator.nextSibling!.from, content.to);
  const base = indentAt(state, keyword.from);
  const last = lastLineOf(state, body, base);
  const header = { from: keyword.to, to: condition.to };
  if (!isAnd) {
    if (declaresScope(body)) return null;
    const end = state.doc.line(last).to;
    const copy = `${state.lineBreak}${base}elif ${right}${state.sliceDoc(body.from, end)}`;
    return {
      kind: "split",
      changes: [
        { ...header, insert: ` ${left}` },
        { from: end, insert: copy },
      ],
    };
  }

  const first = statementsOf(body)[0];
  if (!first) return null;
  const inline = state.doc.lineAt(first.from).from === state.doc.lineAt(body.from).from;
  const indent = indentAt(state, first.from);
  if (!inline && (!indent.startsWith(base) || indent === base)) return null;
  const unit = inline ? state.facet(indentUnit) : indent.slice(base.length);
  const lines = inline ? [] : bodyLines(state, tree, body, last);
  return {
    kind: "split",
    changes: [
      { ...header, insert: ` ${left}:${state.lineBreak}${base}${unit}if ${right}` },
      ...lines.map((line) => ({ from: line.from + (line.text.startsWith(base) ? base.length : 0), insert: unit })),
    ],
  };
}

function joinPlan(state: EditorState, tree: Tree, outer: Branch, head: number): Plan | null {
  const statements = statementsOf(outer.body);
  if (!outer.last || statements.length !== 1 || statements[0]!.name !== "IfStatement") return null;
  const inner = branchesOf(statements[0]!)[0];
  if (!inner?.last) return null;
  const headerEnd = Math.min(state.doc.lineAt(inner.body.from).to, statementsOf(inner.body)[0]?.from ?? Infinity);
  if (head < outer.keyword.from || head > headerEnd) return null;
  if (hasComment(tree, outer.keyword.from, inner.body.from)) return null;

  const operand = (node: SyntaxNode) => {
    const { operators, loose } = operatorsOf(node);
    const text = state.sliceDoc(node.from, node.to);
    return loose || operators.some((operator) => operator.name === "or") ? `(${text})` : text;
  };
  const base = indentAt(state, outer.keyword.from);
  const indent = indentAt(state, inner.keyword.from);
  if (!indent.startsWith(base)) return null;
  const lines = bodyLines(state, tree, inner.body, lastLineOf(state, inner.body, base));
  return {
    kind: "join",
    changes: [
      {
        from: outer.keyword.to,
        to: inner.condition.to,
        insert: ` ${operand(outer.condition)} and ${operand(inner.condition)}`,
      },
      ...lines
        .filter((line) => line.text.startsWith(indent))
        .map((line) => ({ from: line.from + base.length, to: line.from + indent.length })),
    ],
  };
}

function plansAt(view: EditorView): Plan[] {
  const { state } = view;
  const { head, empty } = state.selection.main;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !empty) return [];
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const plans = new Map<Plan["kind"], Plan>();
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(head, side); node; node = node.parent) {
      if (node.name !== "IfStatement" || hasSyntaxError(node)) continue;
      for (const branch of branchesOf(node)) {
        for (const plan of [splitPlan(state, tree, branch, head), joinPlan(state, tree, branch, head)])
          if (plan && !plans.has(plan.kind)) plans.set(plan.kind, plan);
      }
    }
  }
  return [...plans.values()];
}

/** Split with the caret on an `and`/`or` of the condition, join with it on either `if` line. */
export function pythonSplitIfIntentions(view: EditorView): ContributedIntention[] {
  return plansAt(view).map(({ kind }) => ({
    id: `python.${kind}If`,
    label: kind === "split" ? tx`Split into 2 'if' statements` : tx`Join two 'if' statements`,
    icon: "bulb",
    run: () => {
      const now = plansAt(view).find((plan) => plan.kind === kind);
      if (now) view.dispatch({ changes: now.changes, userEvent: "input" });
    },
  }));
}
