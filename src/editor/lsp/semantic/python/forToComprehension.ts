/**
 * PyCharm's "Convert to list/set/dict comprehension": a fresh collection filled by a `for` loop
 * (`result = []` with `result.append(expr)`, `set()` with `add`, or `{}` with item assignment)
 * becomes one comprehension assignment.
 */
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { continuesLine } from "./conditional";
import { hasSyntaxError } from "./invertIf";
import { loopVariablesClash, readsName } from "./loopVariables";
import { partialResultSeen } from "./partialResult";
import { pythonSyntax } from "./syntax";

type Kind = "list" | "set" | "dict";
type Clause = { kind: "for"; target: string; iterable: string } | { kind: "if"; condition: string };
type Item = { kind: "list" | "set"; value: string } | { kind: "dict"; key: string; value: string };

interface Init {
  name: string;
  kind: Kind;
}

interface Header {
  clause: Clause;
  /** The iterable or the condition. */
  operand: SyntaxNode;
  body: SyntaxNode;
  targets: string[];
}

interface ParsedLoop {
  clauses: Clause[];
  item: Item;
  targets: string[];
}

interface Plan {
  from: number;
  to: number;
  insert: string;
  kind: Kind;
}

const IDS: Record<Kind, string> = {
  list: "python.forLoopToListComprehension",
  set: "python.forLoopToSetComprehension",
  dict: "python.forLoopToDictComprehension",
};
const LABELS: Record<Kind, string> = {
  list: "Convert to list comprehension",
  set: "Convert to set comprehension",
  dict: "Convert to dict comprehension",
};
const BRACKETS: Record<Kind, { open: string; close: string }> = {
  list: { open: "[", close: "]" },
  set: { open: "{", close: "}" },
  dict: { open: "{", close: "}" },
};
const TARGET_CONTAINERS = new Set(["TupleExpression", "ArrayExpression", "ParenthesizedExpression"]);
const TARGET_TOKENS = new Set([",", "(", ")", "[", "]"]);
// The comprehension grammar cannot take these bare as a `for ... in` iterable or an `if` clause.
const LOOSE = new Set(["ConditionalExpression", "LambdaExpression", "NamedExpression"]);
const NOT_EXPRESSION = new Set([",", "*", "**", "(", ")", "[", "]", "{", "}", ":", "Comment"]);
const COMMENT = new Set(["Comment"]);
const BLOCKED_IN_LOOP = new Set(["Comment", "NamedExpression", "YieldExpression"]);

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

function containsNode(node: SyntaxNode, names: Set<string>): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (names.has(n.name)) found = true;
    return !found;
  });
  return found;
}

const blockedInLoop = (node: SyntaxNode) => containsNode(node, BLOCKED_IN_LOOP);

function usesName(state: EditorState, node: SyntaxNode, name: string): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "VariableName" && state.sliceDoc(n.from, n.to) === name) found = true;
    return !found;
  });
  return found;
}

/** Whether `node` calls `super()`, `locals()`, `vars()` or `dir()`, which work differently in a comprehension before Python 3.12. */
function readsFrame(state: EditorState, node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "CallExpression" && /^(?:super|locals|vars|dir)\s*\(\s*\)$/.test(state.sliceDoc(n.from, n.to)))
      found = true;
    return !found;
  });
  return found;
}

const singleLine = (state: EditorState, node: SyntaxNode) => !/[\r\n]/.test(state.sliceDoc(node.from, node.to));

function collectTarget(state: EditorState, node: SyntaxNode, out: string[]): boolean {
  if (node.name === "VariableName") {
    out.push(state.sliceDoc(node.from, node.to));
    return true;
  }
  if (TARGET_TOKENS.has(node.name)) return true;
  if (!TARGET_CONTAINERS.has(node.name)) return false;
  return childrenOf(node).every((child) => collectTarget(state, child, out));
}

function initOf(state: EditorState, statement: SyntaxNode): Init | null {
  if (statement.name !== "AssignStatement") return null;
  const parts = childrenOf(statement);
  if (parts.length !== 3) return null;
  const [target, assign, value] = parts;
  if (!target || target.name !== "VariableName" || assign?.name !== "AssignOp" || !value) return null;
  const name = state.sliceDoc(target.from, target.to);
  const valueParts = childrenOf(value);
  let kind: Kind | null = null;
  if (value.name === "ArrayExpression") {
    if (valueParts.length === 2 && valueParts[0]?.name === "[" && valueParts[1]?.name === "]") kind = "list";
  } else if (value.name === "DictionaryExpression") {
    if (valueParts.length === 2 && valueParts[0]?.name === "{" && valueParts[1]?.name === "}") kind = "dict";
  } else if (value.name === "CallExpression") {
    const callee = value.firstChild;
    const args = value.getChild("ArgList");
    if (callee && callee.name === "VariableName" && args && state.sliceDoc(callee.from, callee.to) === "set") {
      const argParts = childrenOf(args);
      if (argParts.length === 2 && argParts[0]?.name === "(" && argParts[1]?.name === ")") kind = "set";
    }
  }
  if (!kind || hasSyntaxError(statement)) return null;
  return { name, kind };
}

function parseForHeader(state: EditorState, node: SyntaxNode, name: string): Header | null {
  const parts = childrenOf(node);
  if (parts[0]?.name !== "for") return null;
  const inIndex = parts.findIndex((part) => part.name === "in");
  if (inIndex < 2) return null;
  const bodyIndex = parts.findIndex((part, i) => i > inIndex && part.name === "Body");
  if (bodyIndex < 0 || bodyIndex !== parts.length - 1) return null;
  const body = parts[bodyIndex]!;
  if (state.doc.lineAt(node.from).number !== state.doc.lineAt(body.from).number) return null;
  if (parts[1]?.name === ",") return null;

  const targets: string[] = [];
  for (const part of parts.slice(1, inIndex)) if (!collectTarget(state, part, targets)) return null;
  if (!targets.length || targets.includes(name)) return null;
  const target = state.sliceDoc(parts[1]!.from, parts[inIndex - 1]!.to).trim();
  if (!target || /[\r\n\\]/.test(target)) return null;

  const iterables = parts.slice(inIndex + 1, bodyIndex);
  if (iterables.length !== 1) return null;
  const iterableNode = iterables[0]!;
  if (LOOSE.has(iterableNode.name) || usesName(state, iterableNode, name)) return null;
  if (!singleLine(state, iterableNode)) return null;
  const iterable = state.sliceDoc(iterableNode.from, iterableNode.to).trim();
  if (!iterable) return null;
  return { clause: { kind: "for", target, iterable }, operand: iterableNode, body, targets };
}

function parseIfHeader(state: EditorState, node: SyntaxNode, name: string): Header | null {
  const parts = childrenOf(node).filter((part) => !COMMENT.has(part.name));
  if (parts.length !== 3 || parts[0]?.name !== "if" || parts[2]?.name !== "Body") return null;
  const conditionNode = parts[1]!;
  const body = parts[2]!;
  if (state.doc.lineAt(node.from).number !== state.doc.lineAt(body.from).number) return null;
  if (LOOSE.has(conditionNode.name) || usesName(state, conditionNode, name)) return null;
  if (!singleLine(state, conditionNode)) return null;
  const condition = state.sliceDoc(conditionNode.from, conditionNode.to).trim();
  if (!condition) return null;
  return { clause: { kind: "if", condition }, operand: conditionNode, body, targets: [] };
}

function onlyStatement(state: EditorState, body: SyntaxNode): SyntaxNode | null {
  const parts = childrenOf(body);
  if (parts[0]?.name !== ":") return null;
  const statements = parts.slice(1).filter((part) => !COMMENT.has(part.name));
  if (statements.length !== 1) return null;
  const statement = statements[0]!;
  if (statement.name === "StatementGroup" || statement.type.isError) return null;
  const colonLine = state.doc.lineAt(body.from);
  // The colon must end its line: inline bodies and trailing comments would have nowhere to go.
  if (!/^[ \t]*$/.test(state.sliceDoc(body.from + 1, colonLine.to))) return null;
  if (state.doc.lineAt(statement.from).number <= colonLine.number) return null;
  return statement;
}

function singleArgument(state: EditorState, args: SyntaxNode): SyntaxNode | null {
  const parts = childrenOf(args);
  if (parts.length !== 3) return null;
  if (parts[0]?.name !== "(" || parts[2]?.name !== ")") return null;
  const argument = parts[1]!;
  if (NOT_EXPRESSION.has(argument.name) || argument.type.isError) return null;
  if (!singleLine(state, argument)) return null;
  return argument;
}

function parseDictItem(state: EditorState, node: SyntaxNode, name: string): Item | null {
  if (node.name !== "AssignStatement") return null;
  const parts = childrenOf(node);
  if (parts.length !== 3) return null;
  const [target, assign, valueNode] = parts;
  if (!target || target.name !== "MemberExpression" || assign?.name !== "AssignOp" || !valueNode) return null;
  const member = childrenOf(target);
  if (member.length !== 4) return null;
  const [receiver, open, keyNode, close] = member;
  if (!receiver || !open || !keyNode || !close) return null;
  if (receiver.name !== "VariableName" || open.name !== "[" || close.name !== "]") return null;
  if (state.sliceDoc(receiver.from, receiver.to) !== name) return null;
  if (usesName(state, keyNode, name) || !singleLine(state, keyNode)) return null;
  if (usesName(state, valueNode, name) || !singleLine(state, valueNode)) return null;
  const key = state.sliceDoc(keyNode.from, keyNode.to).trim();
  const value = state.sliceDoc(valueNode.from, valueNode.to).trim();
  if (!key || !value) return null;
  return { kind: "dict", key, value };
}

function parseItem(state: EditorState, node: SyntaxNode, name: string, kind: Kind): Item | null {
  if (kind === "dict") return parseDictItem(state, node, name);
  if (node.name !== "ExpressionStatement") return null;
  const parts = childrenOf(node);
  if (parts.length !== 1) return null;
  const call = parts[0]!;
  if (call.name !== "CallExpression") return null;
  const callee = call.firstChild;
  const args = call.getChild("ArgList");
  if (!callee || callee.name !== "MemberExpression" || !args) return null;
  const member = childrenOf(callee);
  if (member.length !== 3) return null;
  const [receiver, dot, property] = member;
  if (!receiver || !dot || !property) return null;
  if (receiver.name !== "VariableName" || dot.name !== "." || property.name !== "PropertyName") return null;
  if (state.sliceDoc(receiver.from, receiver.to) !== name) return null;
  if (state.sliceDoc(property.from, property.to) !== (kind === "list" ? "append" : "add")) return null;
  const argument = singleArgument(state, args);
  if (!argument || usesName(state, argument, name)) return null;
  const value = state.sliceDoc(argument.from, argument.to).trim();
  if (!value) return null;
  return { kind, value };
}

/** `bound` holds the targets of the loops around `node`; it is null for the outermost loop. */
function parseChain(
  state: EditorState,
  node: SyntaxNode,
  name: string,
  kind: Kind,
  bound: string[] | null = null,
): ParsedLoop | null {
  if (node.name !== "ForStatement" && node.name !== "IfStatement") {
    const item = parseItem(state, node, name, kind);
    return item ? { clauses: [], item, targets: [] } : null;
  }
  const header = (node.name === "ForStatement" ? parseForHeader : parseIfHeader)(state, node, name);
  if (!header) return null;
  const inner = onlyStatement(state, header.body);
  if (!inner) return null;
  const rest = parseChain(state, inner, name, kind, [...(bound ?? []), ...header.targets]);
  if (!rest) return null;
  const targets = [...header.targets, ...rest.targets];
  // A comprehension cannot read an outer variable that one of its later clauses binds.
  if (bound && targets.some((target) => !bound.includes(target) && readsName(state, header.operand, target)))
    return null;
  return { clauses: [header.clause, ...rest.clauses], item: rest.item, targets };
}

function inClassScope(node: SyntaxNode): boolean {
  for (let up = node.parent; up; up = up.parent) {
    if (up.name === "FunctionDefinition" || up.name === "LambdaExpression") return false;
    if (up.name === "ClassDefinition") return true;
  }
  return false;
}

function lastLineNumber(state: EditorState, node: SyntaxNode): number {
  if (node.to <= node.from) return state.doc.lineAt(node.from).number;
  const line = state.doc.lineAt(node.to);
  return line.from === node.to && line.number > 1 ? line.number - 1 : line.number;
}

const WORD = /[\p{L}\p{M}\p{N}_]/u;

function isWordChar(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  const start = code >= 0xdc00 && code <= 0xdfff && index > 0 ? index - 1 : index;
  return WORD.test(String.fromCodePoint(text.codePointAt(start)!));
}

/** Whether `name` occurs as a whole word at or after `from`. */
export function wordUsed(state: EditorState, name: string, from = 0): boolean {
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

function usedAfter(state: EditorState, from: number, targets: string[]): boolean {
  return targets.some((target) => wordUsed(state, target, from));
}

function planFor(state: EditorState, tree: Tree, loop: SyntaxNode): Plan | null {
  // The rest of a long file may not be parsed yet.
  if (loop.to >= tree.length && tree.length < state.doc.length) return null;
  const initStmt = loop.prevSibling;
  if (!initStmt) return null;
  const init = initOf(state, initStmt);
  if (!init) return null;

  const initLine = state.doc.lineAt(initStmt.from);
  const loopLine = state.doc.lineAt(loop.from);
  const indent = state.sliceDoc(initLine.from, initStmt.from);
  if (indent.trim() || continuesLine(state, initStmt) || continuesLine(state, loop)) return null;
  if (loopLine.number !== initLine.number + 1) return null;
  if (state.sliceDoc(loopLine.from, loop.from) !== indent) return null;
  if (state.doc.lineAt(Math.max(initStmt.from, initStmt.to - 1)).number !== initLine.number) return null;
  if (!/^[ \t]*$/.test(state.sliceDoc(initStmt.to, initLine.to))) return null;
  if (inClassScope(loop)) return null;
  if (hasSyntaxError(loop) || blockedInLoop(loop)) return null;
  // The first iterable is evaluated outside the comprehension.
  if (readsFrame(state, loop.getChild("Body")!)) return null;

  const parsed = parseChain(state, loop, init.name, init.kind);
  if (!parsed) return null;
  const to = state.doc.line(lastLineNumber(state, loop)).to;
  if (usedAfter(state, to, parsed.targets)) return null;
  // Code above can read the variables too: in a loop around this one, or in a function called later.
  if (loopVariablesClash(state, loop, loop, new Set(parsed.targets), tree.length)) return null;
  if (partialResultSeen(state, initStmt, loop, init.name)) return null;

  const clauses = parsed.clauses
    .map((clause) => (clause.kind === "for" ? `for ${clause.target} in ${clause.iterable}` : `if ${clause.condition}`))
    .join(" ");
  const parsedItem = parsed.item;
  const item = parsedItem.kind === "dict" ? `${parsedItem.key}: ${parsedItem.value}` : parsedItem.value;
  const brackets = BRACKETS[init.kind];
  return {
    from: initStmt.from,
    to,
    insert: `${init.name} = ${brackets.open}${item} ${clauses}${brackets.close}`,
    kind: init.kind,
  };
}

function loopsAt(state: EditorState, tree: Tree, pos: number): SyntaxNode[] {
  const found = new Map<string, SyntaxNode>();
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== "ForStatement") continue;
      // A statement's range can end past its last line break; the caret on the next line is outside.
      if (node.from <= pos && pos <= state.doc.line(lastLineNumber(state, node)).to) {
        found.set(`${node.from}:${node.to}`, node);
      }
    }
  }
  return [...found.values()].sort((a, b) => a.to - a.from - (b.to - b.from));
}

function planAt(view: EditorView): Plan | null {
  const { state } = view;
  const doc = docOf(view);
  const { empty, head } = state.selection.main;
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !empty) return null;
  const tree = pythonSyntax(state);
  for (const loop of loopsAt(state, tree, head)) {
    const plan = planFor(state, tree, loop);
    if (plan) return plan;
  }
  return null;
}

export function pythonForToComprehensionIntentions(view: EditorView): ContributedIntention[] {
  const listed = planAt(view);
  if (!listed) return [];
  return [
    {
      id: IDS[listed.kind],
      label: tx(LABELS[listed.kind]),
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
