/**
 * PyCharm's "Convert list/set/dictionary comprehension to for loop": `result = [x * 2 for x in items if x > 0]`
 * becomes `result = []` followed by nested `for` and `if` clauses that append to `result`; set and dictionary
 * comprehensions become `set()` with `add` and `{}` with item assignment.
 */
import { indentUnit } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { continuesLine, operandText } from "./conditional";
import { hasSyntaxError } from "./invertIf";
import { comprehensionTargets, loopVariablesClash } from "./loopVariables";
import { pythonSyntax } from "./syntax";

type Kind = "list" | "set" | "dict";
type Clause = { kind: "for"; target: string; iterable: string } | { kind: "if"; condition: string };
type Item = { kind: "list" | "set"; element: string } | { kind: "dict"; key: string; value: string };

interface Plan {
  from: number;
  to: number;
  insert: string;
  kind: Kind;
}

const KINDS: Record<string, Kind> = {
  ArrayComprehensionExpression: "list",
  SetComprehensionExpression: "set",
  DictionaryComprehensionExpression: "dict",
};
const BRACKETS: Record<Kind, { open: string; close: string }> = {
  list: { open: "[", close: "]" },
  set: { open: "{", close: "}" },
  dict: { open: "{", close: "}" },
};

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

/** Whether `name` starts a clause of a comprehension rather than belonging to its operand. */
const isClauseKeyword = (name: string) => name === "for" || name === "if" || name === "async";

/** The outermost list, set or dictionary comprehension around `pos`, if there is one. */
function comprehensionAt(tree: Tree, pos: number): SyntaxNode | null {
  let found: SyntaxNode | null = null;
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (!KINDS[node.name]) continue;
      if (!found || node.from < found.from || (node.from === found.from && node.to > found.to)) found = node;
    }
  }
  return found;
}

/** The source text of consecutive operand nodes; one split over lines gets the parentheses it now needs. */
function spanText(state: EditorState, nodes: SyntaxNode[]): string {
  if (nodes.length === 1) return operandText(state, nodes[0]!);
  const text = state.sliceDoc(nodes[0]!.from, nodes[nodes.length - 1]!.to);
  return /[\r\n]/.test(text) ? `(${text})` : text;
}

/** The item and clauses of `comprehension` in source order, or null for an unsupported shape. */
function parseComprehension(state: EditorState, comprehension: SyntaxNode): { item: Item; clauses: Clause[] } | null {
  const kind = KINDS[comprehension.name];
  if (!kind) return null;
  const brackets = BRACKETS[kind];
  const children = childrenOf(comprehension);
  if (children[0]?.name !== brackets.open || children[children.length - 1]?.name !== brackets.close) return null;
  const inner = children.slice(1, -1);
  let i = 0;
  const itemNodes: SyntaxNode[] = [];
  while (i < inner.length && !isClauseKeyword(inner[i]!.name)) itemNodes.push(inner[i++]!);
  let item: Item;
  if (kind === "dict") {
    // `{**d for d in items}` has no key to index with; only `key: value` can become `result[key] = value`.
    if (itemNodes.length !== 3 || itemNodes[1]!.name !== ":") return null;
    item = { kind, key: spanText(state, [itemNodes[0]!]), value: spanText(state, [itemNodes[2]!]) };
  } else {
    // `[*x for x in items]` and `{*x for x in items}` have a starred element; appending it would add it as one item.
    if (itemNodes.length !== 1) return null;
    item = { kind, element: spanText(state, [itemNodes[0]!]) };
  }
  const clauses: Clause[] = [];
  while (i < inner.length) {
    const keyword = inner[i++]!;
    if (keyword.name === "async") return null;
    if (keyword.name === "for") {
      const targetStart = i;
      while (i < inner.length && inner[i]!.name !== "in") {
        if (isClauseKeyword(inner[i]!.name)) return null;
        i++;
      }
      const targets = inner.slice(targetStart, i);
      if (!targets.length || inner[i]?.name !== "in") return null;
      i++;
      const iterableStart = i;
      while (i < inner.length && !isClauseKeyword(inner[i]!.name)) i++;
      const iterables = inner.slice(iterableStart, i);
      if (!iterables.length) return null;
      clauses.push({
        kind: "for",
        target: spanText(state, targets),
        iterable: spanText(state, iterables),
      });
      continue;
    }
    if (keyword.name === "if") {
      const conditionStart = i;
      while (i < inner.length && !isClauseKeyword(inner[i]!.name)) i++;
      const conditions = inner.slice(conditionStart, i);
      if (!conditions.length) return null;
      clauses.push({ kind: "if", condition: spanText(state, conditions) });
      continue;
    }
    return null;
  }
  if (!clauses.length || clauses[0]!.kind !== "for") return null;
  return { item, clauses };
}

/** Whether evaluating `target` again for every item, as the loop does, could give another result. */
function changesInLoop(
  state: EditorState,
  target: SyntaxNode,
  comprehension: SyntaxNode,
  variables: Set<string>,
): boolean {
  // `a[:]` is a copy each time it is read, so appending to it is lost.
  let changes = !!target.getChild(":");
  target.cursor().iterate(({ name, from, to }) => {
    if (/^(?:Call|Await|Yield|Named)Expression$/.test(name)) changes = true;
    if (name === "VariableName" && variables.has(state.sliceDoc(from, to))) changes = true;
  });
  // `d[k] = [f(v) for v in d.values()]` would add `k` to `d` before reading it.
  return changes || (target.lastChild?.name === "]" && usesTarget(state, comprehension, target.firstChild!));
}

/** Whether `node` uses the assignment's own target, which the loop would find emptied. */
function usesTarget(state: EditorState, node: SyntaxNode, target: SyntaxNode): boolean {
  const text = state.sliceDoc(target.from, target.to);
  let found = false;
  node.cursor().iterate(({ name, from, to }) => {
    if (name === target.name && state.sliceDoc(from, to) === text) found = true;
  });
  return found;
}

function planAt(view: EditorView): Plan | null {
  const { state } = view;
  const doc = docOf(view);
  const { empty, head } = state.selection.main;
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !empty) return null;
  const tree = pythonSyntax(state);
  const comprehension = comprehensionAt(tree, head);
  if (!comprehension) return null;
  const statement = comprehension.parent;
  if (!statement || statement.name !== "AssignStatement" || hasSyntaxError(statement)) return null;

  const parts = childrenOf(statement);
  if (parts.length !== 3) return null;
  const [target, assign, value] = parts;
  if (assign?.name !== "AssignOp" || !value || value.name !== comprehension.name) return null;
  if (value.from !== comprehension.from || value.to !== comprehension.to) return null;
  if (!target || (target.name !== "VariableName" && target.name !== "MemberExpression")) return null;
  // `items = [x for x in items]` reads the old list, which `items = []` would drop first.
  if (usesTarget(state, comprehension, target)) return null;

  const variables = comprehensionTargets(state, comprehension);
  if (changesInLoop(state, target, comprehension, variables)) return null;
  if (loopVariablesClash(state, statement, comprehension, variables, tree.length)) return null;

  // Comments inside the statement would have no place to go.
  let hasComment = false;
  statement.cursor().iterate((node) => {
    if (node.name === "Comment") hasComment = true;
  });
  if (hasComment) return null;

  // The statement must start its line and share the rest of its line with nothing but a comment.
  const firstLine = state.doc.lineAt(statement.from);
  const indent = state.sliceDoc(firstLine.from, statement.from);
  if (indent.trim() || continuesLine(state, statement)) return null;
  const lastLine = state.doc.lineAt(statement.to);
  const trailing = /^\s*(#.*)?$/.exec(state.sliceDoc(statement.to, lastLine.to));
  if (!trailing) return null;

  const parsed = parseComprehension(state, comprehension);
  if (!parsed) return null;

  const targetText = state.sliceDoc(target.from, target.to);
  // `set = set()` would read the local name before it is bound; `{}` is an empty dict, not an empty set.
  if (parsed.item.kind === "set" && target.name === "VariableName" && targetText === "set") return null;
  const unit = state.facet(indentUnit);
  const br = state.lineBreak;
  const note = trailing[1] ? `  ${trailing[1]}` : "";
  const init = parsed.item.kind === "list" ? "[]" : parsed.item.kind === "set" ? "set()" : "{}";
  const lines = [`${targetText} = ${init}${note}`];
  let level = indent;
  for (const clause of parsed.clauses) {
    if (clause.kind === "for") lines.push(`${level}for ${clause.target} in ${clause.iterable}:`);
    else lines.push(`${level}if ${clause.condition}:`);
    level += unit;
  }
  const { item } = parsed;
  if (item.kind === "dict") lines.push(`${level}${targetText}[${item.key}] = ${item.value}`);
  else if (item.kind === "set") lines.push(`${level}${targetText}.add(${item.element})`);
  else lines.push(`${level}${targetText}.append(${item.element})`);
  return {
    from: statement.from,
    to: lastLine.to,
    insert: lines.join(br),
    kind: parsed.item.kind,
  };
}

function labelOf(kind: Kind): string {
  if (kind === "list") return tx`Convert list comprehension to for loop`;
  if (kind === "set") return tx`Convert set comprehension to for loop`;
  return tx`Convert dictionary comprehension to for loop`;
}

export function pythonComprehensionIntentions(view: EditorView): ContributedIntention[] {
  const listed = planAt(view);
  if (!listed) return [];
  return [
    {
      id: "python.comprehensionToFor",
      label: labelOf(listed.kind),
      icon: "bulb",
      run: () => {
        // The document or caret may have moved since the list was shown.
        const now = planAt(view);
        if (!now || now.from !== listed.from) return;
        view.dispatch({
          changes: { from: now.from, to: now.to, insert: now.insert },
          selection: { anchor: now.from },
          userEvent: "input",
        });
      },
    },
  ];
}
