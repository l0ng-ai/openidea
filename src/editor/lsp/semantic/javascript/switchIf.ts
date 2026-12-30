/**
 * WebStorm's Replace 'switch' with 'if' and Replace 'if' with 'switch', where every branch runs in the
 * same cases as before.
 */
import { indentUnit } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { hasEffects, holdsStatements, parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { isBoolean, logicalOperator } from "./deMorgan";
import { COMMENTS, content, ifStatementAt, indentAt, reindented, unclear, type Source } from "./flipIf";

/** Expressions that can stand next to a `===` without parentheses, besides arithmetic. */
const OPERANDS = new Set([
  "VariableName",
  "MemberExpression",
  "CallExpression",
  "ParenthesizedExpression",
  "UnaryExpression",
  "AwaitExpression",
  "TemplateString",
  "String",
  "Number",
  "BooleanLiteral",
  "null",
  "this",
]);

const LITERALS = new Set(["String", "Number", "BooleanLiteral", "null"]);

/** What an unlabeled `break` ends, and functions, which none leaves. */
const BREAKABLE = /^(?:For|While|Do|Switch)Statement$|^(?:Function|Class|Arrow)|^MethodDeclaration$/;

const isComment = (node: SyntaxNode) => COMMENTS.includes(node.name);
const isBreak = (node: SyntaxNode | undefined) => node?.name === "BreakStatement" && !node.getChild("Label");

/** The nodes between the braces of `node`. */
function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children = [];
  for (let child = node.firstChild!.nextSibling; child && child.name !== "}"; child = child.nextSibling)
    children.push(child);
  return children;
}

const lastStatement = (nodes: readonly SyntaxNode[]) => nodes.findLast((node) => !isComment(node));

/** Whether the code after `statement` never runs. */
function leaves(statement: SyntaxNode | undefined): boolean {
  if (!statement) return false;
  if (["ReturnStatement", "ThrowStatement", "ContinueStatement", "BreakStatement"].includes(statement.name))
    return true;
  if (statement.name === "Block") return leaves(lastStatement(childrenOf(statement)));
  const orElse = statement.name === "IfStatement" ? statement.getChild("else") : null;
  return orElse !== null && leaves(orElse.prevSibling!) && leaves(orElse.nextSibling!);
}

/** Whether one of `nodes` has a `break` that ends the statement around them. */
function breaksOut(nodes: readonly SyntaxNode[]): boolean {
  let found = false;
  for (const node of nodes)
    node.cursor().iterate((at) => {
      if (BREAKABLE.test(at.name)) return false;
      if (at.name === "BreakStatement") found ||= isBreak(at.node);
      return undefined;
    });
  return found;
}

/** The names that `nodes` declare for the block they are in. */
function declaredNames(nodes: readonly SyntaxNode[], source: Source): Set<string> {
  const names = new Set<string>();
  for (const child of nodes) {
    const node = child.name === "LabeledStatement" ? child.lastChild! : child;
    if (!node.name.endsWith("Declaration") || node.firstChild?.name === "var") continue;
    const nested = node.name === "VariableDeclaration" || node.name === "AmbientDeclaration";
    node.cursor().iterate(({ name, from, to }) => {
      if (name === "VariableDefinition" || name === "TypeDefinition") names.add(source(from, to));
      return nested || from === node.from;
    });
  }
  return names;
}

function mentions(nodes: readonly SyntaxNode[], names: ReadonlySet<string>, source: Source): boolean {
  let found = false;
  if (names.size)
    for (const node of nodes)
      node.cursor().iterate(({ name, from, to }) => {
        if (/(?:Name|Definition|JSXIdentifier)$/.test(name) && names.has(source(from, to))) found = true;
      });
  return found;
}

/** Whether a comment in `node` is in none of the `kept` nodes, and would get lost. */
function losesComment(node: SyntaxNode, kept: readonly SyntaxNode[]): boolean {
  let found = false;
  node.cursor().iterate(({ name, from, to }) => {
    if (COMMENTS.includes(name) && !kept.some((k) => k.from <= from && to <= k.to)) found = true;
  });
  return found;
}

/** `nodes` on lines indented by `indent`, with the blank lines between them. */
function placed(state: EditorState, nodes: readonly SyntaxNode[], indent: string): string {
  let text = "";
  nodes.forEach((node, i) => {
    const gap = i ? state.sliceDoc(nodes[i - 1]!.to, node.from) : "\n";
    if (/^[^\S\n]*$/.test(gap)) text += gap;
    else text += (i && /\n[^\S\n]*\n[^\S\n]*$/.test(gap) ? "\n\n" : "\n") + indent;
    text += reindented(state, node, indentAt(state, node.from), indent);
  });
  return text;
}

interface Group {
  /** The values of its `case` labels. */
  values: SyntaxNode[];
  isDefault: boolean;
  /** The statements and comments, without the `break` at the end. */
  body: SyntaxNode[];
  /** The names it declares for the whole `switch`, not for a block of its own. */
  names: Set<string>;
}

/** The labels of a `switch` with the code they run, or null when one falls through to the next. */
function groupsOf(state: EditorState, switchBody: SyntaxNode, source: Source): Group[] | null {
  const groups: Group[] = [{ values: [], isDefault: false, body: [], names: new Set() }];
  for (const node of childrenOf(switchBody)) {
    let group = groups.at(-1)!;
    if (node.name !== "CaseLabel" && node.name !== "DefaultLabel") {
      group.body.push(node);
      continue;
    }
    const last = lastStatement(group.body);
    if (last) {
      // Comments on the lines above a label are about that label.
      const line = state.doc.lineAt(last.to).to;
      const above = group.body.filter((other) => other.from > line);
      group.body = group.body.filter((other) => other.from <= line);
      groups.push((group = { values: [], isDefault: false, body: above, names: new Set() }));
    }
    if (node.name === "DefaultLabel") {
      if (groups.some((other) => other.isDefault)) return null;
      group.isDefault = true;
    } else {
      if (unclear(node, node, source) || losesComment(node, [])) return null;
      group.values.push(node.firstChild!.nextSibling!);
    }
  }
  for (const group of groups) {
    group.names = declaredNames(group.body, source);
    const withoutBreak = () => {
      const last = lastStatement(group.body);
      if (!isBreak(last)) return false;
      group.body = group.body.filter((node) => node !== last);
      return true;
    };
    let ends = withoutBreak();
    const statements = group.body.filter((node) => !isComment(node));
    if (statements.length === 1 && statements[0]!.name === "Block") {
      group.body = group.body.flatMap((node) => (node === statements[0] ? childrenOf(node) : node));
      ends = withoutBreak() || ends;
    }
    if (!ends && group !== groups.at(-1) && !leaves(lastStatement(group.body))) return null;
    if (breaksOut(group.body)) return null;
  }
  return groups;
}

/** The edit that turns the `switch` at `pos` into an `if` statement. */
function switchToIf(state: EditorState, pos: number): Rewrite | null {
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const node = ifStatementAt(state, pos, "SwitchStatement");
  const parentheses = node?.getChild("ParenthesizedExpression");
  const switchBody = node?.getChild("SwitchBody");
  if (!node || !parentheses || !switchBody || !parsedTo(state, node.to)) return null;
  if (unclear(node, parentheses, source) || !inList(node, source)) return null;
  const groups = groupsOf(state, switchBody, source);
  if (!groups) return null;

  const subject = content(parentheses);
  const orElse = groups.find((group) => group.isDefault);
  const branches = groups.filter((group) => group !== orElse);
  const tests = branches.flatMap((group) => group.values);
  const unused = orElse?.values ?? [];
  if (!tests.length || unused.some((value) => hasEffects(value, source))) return null;
  // A later `case` with the same value as one next to `default` would run instead.
  if (unused.length && orElse !== groups.at(-1)) return null;
  // The `if` evaluates the subject again for every test.
  if (tests.length > 1 && [subject, ...tests].some((value) => hasEffects(value, source))) return null;
  // All of a `switch` is one block, each branch of an `if` is its own.
  const labels = [...tests, ...unused];
  for (const group of groups) {
    const elsewhere = groups.flatMap((other) => (other === group ? [] : other.body));
    if (mentions([...labels, ...elsewhere], group.names, source)) return null;
  }
  if (losesComment(node, [subject, ...groups.flatMap((group) => group.body)])) return null;

  const operand = (value: SyntaxNode) => {
    const text = source(value.from, value.to);
    const arithmetic = value.name === "BinaryExpression" && value.getChild("ArithOp");
    return arithmetic || OPERANDS.has(value.name) ? text : `(${text})`;
  };
  const isTrue = source(subject.from, subject.to) === "true";
  const test = (value: SyntaxNode) =>
    isTrue && isBoolean(value, source) ? source(value.from, value.to) : `${operand(subject)} === ${operand(value)}`;
  const indent = indentAt(state, node.from);
  const block = (body: SyntaxNode[]) => `{${placed(state, body, indent + state.facet(indentUnit))}\n${indent}}`;
  const parts = branches.map((group) => `if (${group.values.map(test).join(" || ")}) ${block(group.body)}`);
  if (orElse?.body.length) parts.push(block(orElse.body));
  return { from: node.from, to: node.to, insert: parts.join(" else "), caret: node.from };
}

/** Whether `statement` is in a list of statements, where another can take its place. */
function inList(statement: SyntaxNode, source: Source): boolean {
  return ["Script", "Block", "SwitchBody"].includes(statement.parent!.name) && holdsStatements(statement, source);
}

/** The sides of every `===` in `a === b || a === c`, or null when `condition` has anything else. */
function comparisonsOf(condition: SyntaxNode, source: Source): Array<[SyntaxNode, SyntaxNode]> | null {
  if (condition.name === "ParenthesizedExpression") return comparisonsOf(content(condition), source);
  if (condition.name !== "BinaryExpression") return null;
  const [left, right] = [condition.firstChild!, condition.lastChild!];
  if (logicalOperator(condition, source) === "||") {
    const [before, after] = [comparisonsOf(left, source), comparisonsOf(right, source)];
    return before && after && [...before, ...after];
  }
  const operator = condition.getChild("CompareOp");
  return operator && source(operator.from, operator.to) === "===" ? [[left, right]] : null;
}

/** The edit that turns the `if` at `pos`, whose conditions compare one expression, into a `switch`. */
function ifToSwitch(state: EditorState, pos: number): Rewrite | null {
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const node = ifStatementAt(state, pos);
  if (!node || !parsedTo(state, node.to) || !inList(node, source)) return null;

  const branches: Array<{ comparisons: Array<[SyntaxNode, SyntaxNode]>; body: SyntaxNode }> = [];
  let orElse: SyntaxNode | null = node;
  while (orElse?.name === "IfStatement") {
    const parentheses = orElse.getChild("ParenthesizedExpression");
    if (!parentheses || unclear(orElse, parentheses, source)) return null;
    const comparisons = comparisonsOf(parentheses, source);
    const body = parentheses.nextSibling;
    if (!comparisons || !body || isComment(body)) return null;
    branches.push({ comparisons, body });
    orElse = orElse.getChild("else")?.nextSibling ?? null;
  }
  if (orElse && isComment(orElse)) return null;

  const textOf = (value: SyntaxNode) => source(value.from, value.to);
  const comparisons = branches.flatMap((branch) => branch.comparisons);
  const subject = comparisons[0]!.find(
    (side) =>
      !LITERALS.has(side.name) && comparisons.every((sides) => sides.some((other) => textOf(other) === textOf(side))),
  );
  if (!subject || comparisons.length < 2) return null;
  // The `switch` evaluates the subject once.
  if (comparisons.flat().some((side) => hasEffects(side, source))) return null;

  const bodies = [...branches.map((branch) => branch.body), ...(orElse ? [orElse] : [])];
  // A `break` for the loop around the `if` would end the `switch`.
  if (breaksOut(bodies) || losesComment(node, bodies)) return null;

  const outer = indentAt(state, node.from);
  const unit = state.facet(indentUnit);
  const clause = (labels: string[], body: SyntaxNode) => {
    const nodes = body.name === "Block" ? childrenOf(body) : [body];
    const last = lastStatement(nodes);
    const inner = outer + unit + unit;
    const end = last && !/[;}]$/.test(textOf(last)) ? "break" : "break;";
    const code = placed(state, nodes, inner) + (leaves(last) ? "" : `\n${inner}${end}`);
    const [open, close] = declaredNames(nodes, source).size ? [" {", `\n${outer}${unit}}`] : ["", ""];
    return labels.map((label) => `\n${outer}${unit}${label}:`).join("") + open + code + close;
  };
  const clauses = branches.map((branch) =>
    clause(
      branch.comparisons.map(([a, b]) => `case ${textOf(textOf(a) === textOf(subject) ? b : a)}`),
      branch.body,
    ),
  );
  if (orElse && !(orElse.name === "Block" && !childrenOf(orElse).length)) clauses.push(clause(["default"], orElse));
  return {
    from: node.from,
    to: node.to,
    insert: `switch (${textOf(subject)}) {${clauses.join("")}\n${outer}}`,
    caret: node.from,
  };
}

/** Either is offered with the caret on the keyword or what is in the parentheses after it. */
export function switchIfIntentions(view: EditorView): ContributedIntention[] {
  return [
    ...rewriteIntention(view, "javascript.switchToIf", tx`Replace '${"switch"}' with '${"if"}'`, switchToIf),
    ...rewriteIntention(view, "javascript.ifToSwitch", tx`Replace '${"if"}' with '${"switch"}'`, ifToSwitch),
  ];
}
