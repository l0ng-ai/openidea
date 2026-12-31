/**
 * Invert Boolean (Python, client-side): finds a boolean variable, parameter, attribute or
 * function/method at the caret or selection, then negates its declarations, assignments, call
 * arguments, return values and every use as one undoable change.
 *
 * The planner works on the Lezer Python syntax tree alone (no language server): `true`/`false`
 * literals flip, `not` is added or removed, comparisons with boolean literals swap their operator,
 * and other uses are wrapped in `not` with parentheses when precedence requires them. Anything
 * the syntax tree cannot prove safe (a non-boolean initializer, a starred call, an unsupported
 * assignment shape, a comment inside a rewritten expression) makes the refactoring unavailable.
 */
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { docOf } from "@/editor/lsp/lsp";
import { showHint } from "@/editor/lsp/hint";
import { breaksLine, negatedCondition, negatePythonCondition } from "@/editor/lsp/semantic/python/invertIf";
import { tx } from "@/platform/i18n";
import { nextRequestId, type SearchQuery } from "@/platform/ipc";
import { samePath, useProject } from "@/platform/project";
import { streamSearch } from "@/platform/textSearch";
import { confirm } from "@/workbench/messages";
import { cannotPerform, refactoring } from "./catalog";
import { languageName } from "./query";
import { quickTree, wholeTree } from "./wholeTree";

export type InvertBooleanKind = "variable" | "parameter" | "attribute" | "function" | "method";

export interface InvertBooleanTarget {
  kind: InvertBooleanKind;
  name: string;
}

export interface InvertBooleanEdit {
  from: number;
  to: number;
  insert: string;
}

export interface InvertBooleanPlan {
  target: InvertBooleanTarget;
  edits: InvertBooleanEdit[];
  /** The name other modules reach the target by; absent when only this file can use it. */
  sharedName?: string;
}

interface Range {
  from: number;
  to: number;
}

interface ParamInfo {
  name: string;
  nameNode: SyntaxNode;
  declarationFrom: number;
  typeDef: SyntaxNode | null;
  annotationBool: boolean;
  annotationType: string | null;
  defaultFrom: number | null;
  defaultTo: number | null;
  defaultNode: SyntaxNode | null;
  positionalIndex: number | null;
  keywordOnly: boolean;
  variadic: boolean;
}

interface Write {
  statement: SyntaxNode;
  targetNode: SyntaxNode;
  rhsFrom: number;
  rhsTo: number;
  rhsNode: SyntaxNode | null;
  annotationBool: boolean;
  annotationType: string | null;
  chained: boolean;
  tupleRhs: boolean;
  supported: boolean;
}

interface MemberWrite {
  statement: SyntaxNode;
  targetNode: SyntaxNode;
  receiver: SyntaxNode;
  propertyNode: SyntaxNode;
  name: string;
  receiverText: string;
  receiverKey: string | null;
  classNode: SyntaxNode | null;
  kind: "assign" | "annotation" | "update" | "unpack" | "walrus";
  rhsFrom: number | null;
  rhsTo: number | null;
  rhsNode: SyntaxNode | null;
  annotationBool: boolean;
  annotationType: string | null;
  chained: boolean;
  tupleRhs: boolean;
  supported: boolean;
}

interface Binding {
  key: string;
  name: string;
  kind: "variable" | "parameter" | "attribute" | "other";
  scopeNode: SyntaxNode;
  declarations: SyntaxNode[];
  writes: Write[];
  annotationBool: boolean;
  annotationType: string | null;
  param: ParamInfo | null;
  functionNode: SyntaxNode | null;
  classNode: SyntaxNode | null;
  unsupported: boolean;
}

interface ScopeInfo {
  key: string;
  node: SyntaxNode;
  kind: "module" | "function" | "class";
  bindings: Map<string, Binding>;
  globals: Set<string>;
  nonlocals: Set<string>;
}

interface FunctionInfo {
  node: SyntaxNode;
  key: string;
  name: string;
  nameNode: SyntaxNode;
  classNode: SyntaxNode | null;
  body: SyntaxNode | null;
  params: ParamInfo[];
  returnAnnotationBool: boolean;
  decorators: string[];
  isAsync: boolean;
}

interface ClassInfo {
  node: SyntaxNode;
  key: string;
  name: string;
  nameNode: SyntaxNode;
  body: SyntaxNode | null;
  methods: FunctionInfo[];
}

interface ParsedAssign {
  statement: SyntaxNode;
  groups: SyntaxNode[][];
  assignOps: SyntaxNode[];
  rhsNodes: SyntaxNode[];
  rhsFrom: number;
  rhsTo: number;
  rhsNode: SyntaxNode | null;
  chained: boolean;
  tupleRhs: boolean;
}

interface ArgSegmentInfo {
  from: number;
  to: number;
  keywordName: string | null;
  keywordNameNode: SyntaxNode | null;
  walrusTargetNode: SyntaxNode | null;
  valueFrom: number;
  valueTo: number;
  valueNode: SyntaxNode | null;
  nodes: SyntaxNode[];
  starred: boolean;
  walrus: boolean;
  generator: boolean;
  clauseInfo: ClauseInfo | null;
}

type Clause =
  | {
      kind: "for";
      targets: SyntaxNode[];
      iterable: SyntaxNode | null;
      targetFrom: number;
      targetTo: number;
    }
  | { kind: "if"; condition: SyntaxNode | null; conditionFrom: number; conditionTo: number };

interface ClauseInfo {
  elements: SyntaxNode[];
  clauses: Clause[];
}

interface Analysis {
  state: EditorState;
  tree: Tree;
  scopes: Map<string, ScopeInfo>;
  functions: FunctionInfo[];
  functionByKey: Map<string, FunctionInfo>;
  classes: ClassInfo[];
  classByKey: Map<string, ClassInfo>;
  assignments: Map<string, ParsedAssign>;
  argLists: Map<string, ArgSegmentInfo[]>;
  comprehensions: Map<string, ClauseInfo | null>;
  lambdaParams: Map<string, string[]>;
  memberWrites: MemberWrite[];
  decoratorMemberTargets: DecoratorMemberTarget[];
  variableNames: SyntaxNode[];
  propertyNames: SyntaxNode[];
  booleans: SyntaxNode[];
  calls: SyntaxNode[];
  members: SyntaxNode[];
  returns: SyntaxNode[];
  scopeDeclaredNames: Set<string>;
}

interface DecoratorMemberTarget {
  name: string;
  root: SyntaxNode;
}

type InvertBooleanRefusal =
  | "unresolved-member"
  | "decorator-member"
  | "none-value"
  | "constructor-field"
  | "function-value";

interface PlanContext {
  refusal: InvertBooleanRefusal | null;
}

type TargetSpec =
  | { kind: "function" | "method"; fn: FunctionInfo }
  | { kind: "parameter"; binding: Binding; fn: FunctionInfo; param: ParamInfo }
  | { kind: "variable"; binding: Binding }
  | { kind: "attribute"; attr: AttributeSpec };

interface AttributeSpec {
  name: string;
  classNode: SyntaxNode | null;
  classBinding: Binding | null;
  receiverText: string | null;
  receiverKey: string | null;
  classScoped: boolean;
}

interface BooleanContext {
  seen: Set<string>;
}

const COMPARE_OPS = new Set(["==", "!=", "<", ">", "<=", ">=", "<>", "is", "is not", "in", "not in"]);
const BOOL_LITERAL_COMPARE = new Set(["==", "!=", "<>", "is", "is not"]);
const FLIPPED_COMPARE: Readonly<Record<string, string>> = {
  "==": "!=",
  "!=": "==",
  "<>": "==",
  is: "is not",
  "is not": "is",
};
const COMPREHENSION_NAMES = new Set([
  "ComprehensionExpression",
  "ArrayComprehensionExpression",
  "DictionaryComprehensionExpression",
  "SetComprehensionExpression",
]);
const BINARY_OPERATOR_NAMES = new Set(["ArithOp", "BitOp", "CompareOp", "and", "or", "is", "not", "in"]);

/** Identifies `node`; the name tells a file's only function or class from the module it fills. */
function key(node: SyntaxNode): string {
  return `${node.name}:${node.from}:${node.to}`;
}

function directChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function directChild(node: SyntaxNode, name: string): SyntaxNode | null {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === name) return child;
  }
  return null;
}

function tokenText(state: EditorState, node: SyntaxNode): string {
  return state.sliceDoc(node.from, node.to).trim();
}

function isToken(state: EditorState, node: SyntaxNode, word: string): boolean {
  return node.name === word || tokenText(state, node) === word;
}

function trimRange(state: EditorState, from: number, to: number): Range | null {
  while (from < to && /\s/.test(state.sliceDoc(from, from + 1))) from++;
  while (to > from && /\s/.test(state.sliceDoc(to - 1, to))) to--;
  return from < to ? { from, to } : null;
}

function containsComment(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      const quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text.startsWith(quote, i)) {
          i += quote.length;
          break;
        }
        if (quote.length === 1 && (text[i] === "\n" || text[i] === "\r")) break;
        i++;
      }
      continue;
    }
    if (ch === "#") return true;
    i++;
  }
  return false;
}

function isIdentifierChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
}

function splitTopLevel(state: EditorState, from: number, to: number): Range[] {
  const text = state.sliceDoc(from, to);
  const out: Range[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  // Lambda parameter lists are not parenthesized, so their commas do not separate arguments
  // until the `lambda` body starts after the colon at the same nesting depth.
  const lambdaDepths: number[] = [];
  const push = (end: number) => {
    let a = start;
    let b = end;
    while (a < b && /\s/.test(text[a]!)) a++;
    while (b > a && /\s/.test(text[b - 1]!)) b--;
    if (a < b) out.push({ from: from + a, to: from + b });
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text.startsWith(quote, i)) {
          i += quote.length;
          break;
        }
        if (quote.length === 1 && (text[i] === "\n" || text[i] === "\r")) break;
        i++;
      }
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (
      ch === "l" &&
      text.startsWith("lambda", i) &&
      !isIdentifierChar(text[i - 1]) &&
      !isIdentifierChar(text[i + 6])
    ) {
      lambdaDepths.push(depth);
      i += 6;
      continue;
    }
    if (ch === ":" && text[i + 1] !== "=") {
      if (lambdaDepths.length && lambdaDepths[lambdaDepths.length - 1] === depth) lambdaDepths.pop();
      i++;
      continue;
    }
    if (ch === "," && depth === 0 && !lambdaDepths.includes(0)) {
      push(i);
      start = i + 1;
    }
    i++;
  }
  push(text.length);
  return out;
}

function innerRange(state: EditorState, node: SyntaxNode, parens: boolean): Range | null {
  let from = node.from;
  let to = node.to;
  if (parens) {
    const text = state.sliceDoc(from, to);
    const open = text.indexOf("(");
    const close = text.lastIndexOf(")");
    if (open < 0 || close <= open) return null;
    from += open + 1;
    to = node.from + close;
  }
  return trimRange(state, from, to);
}

function parseAnnotation(state: EditorState, typeDef: SyntaxNode | null): { bool: boolean; typeName: string | null } {
  if (!typeDef) return { bool: false, typeName: null };
  let text = state.sliceDoc(typeDef.from, typeDef.to).trim();
  if (text.startsWith("->")) text = text.slice(2).trim();
  else if (text.startsWith(":")) text = text.slice(1).trim();
  let stripped = text;
  while (stripped.length >= 2 && stripped.startsWith("(") && stripped.endsWith(")")) {
    stripped = stripped.slice(1, -1).trim();
  }
  if (
    stripped.length >= 2 &&
    ((stripped.startsWith('"') && stripped.endsWith('"')) || (stripped.startsWith("'") && stripped.endsWith("'")))
  ) {
    stripped = stripped.slice(1, -1).trim();
  }
  const compact = stripped.replace(/\s+/g, "");
  const bool = compact === "bool" || compact === "builtins.bool";
  let typeName: string | null = null;
  if (!bool && /^[A-Za-z_][\w]*(\.[A-Za-z_][\w]*)*$/.test(compact)) {
    typeName = compact.split(".").pop() ?? null;
  }
  return { bool, typeName };
}

function ownerScopeOf(node: SyntaxNode): SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === "Script") return parent;
    if (parent.name === "FunctionDefinition" || parent.name === "ClassDefinition") {
      const body = directChild(parent, "Body");
      if (body && node.from >= body.from && node.to <= body.to) return parent;
    }
  }
  return null;
}

function enclosingClass(node: SyntaxNode): SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === "ClassDefinition") {
      const body = directChild(parent, "Body");
      if (body && node.from >= body.from && node.to <= body.to) return parent;
    }
  }
  return null;
}

function hasAncestor(node: SyntaxNode, names: string | ReadonlySet<string>): boolean {
  const set = typeof names === "string" ? new Set([names]) : names;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (set.has(parent.name)) return true;
  }
  return false;
}

/** Whether `node` is evaluated as an argument of a decorator rather than being its target. */
function inDecoratorArgument(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === "Decorator") return false;
    if (parent.name === "ArgList" && parent.parent?.name === "Decorator") return true;
  }
  return false;
}

function collectVariableNames(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  const stack: SyntaxNode[] = [node];
  while (stack.length) {
    const current = stack.pop()!;
    if (current.name === "VariableName") {
      out.push(current);
      continue;
    }
    for (let child = current.lastChild; child; child = child.prevSibling) stack.push(child);
  }
  return out;
}

function rangeInside(inner: SyntaxNode | Range, outer: Range): boolean {
  return inner.from >= outer.from && inner.to <= outer.to;
}

function rangesOverlap(a: Range, b: Range): boolean {
  return a.from < b.to && b.from < a.to;
}

function finalizePlan(
  state: EditorState,
  target: InvertBooleanTarget,
  edits: InvertBooleanEdit[],
  sharedName?: string,
): InvertBooleanPlan | null {
  if (!edits.length) return null;
  const sorted = [...edits].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 0; i < sorted.length; i++) {
    const edit = sorted[i]!;
    if (edit.from < 0 || edit.to > state.doc.length || edit.from > edit.to) return null;
    if (i > 0) {
      const previous = sorted[i - 1]!;
      if (previous.to > edit.from) return null;
      if (previous.from === edit.from && previous.to === edit.from && edit.from === edit.to) {
        // Two insertions at the same point would depend on application order.
        if (previous.insert !== edit.insert) return null;
      }
    }
  }
  return { target, edits: sorted, ...(sharedName ? { sharedName } : {}) };
}

/** The name other modules call `fn` by: its class for a constructor, none for a function local to another. */
function sharedFunctionName(analysis: Analysis, fn: FunctionInfo): string | undefined {
  if (!fn.classNode) return ownerScopeOf(fn.node)?.name === "Script" ? fn.name : undefined;
  return fn.name === "__init__" ? (classInfoForNode(analysis, fn.classNode)?.name ?? fn.name) : fn.name;
}

function refuse(ctx: PlanContext, reason: InvertBooleanRefusal): null {
  if (ctx.refusal === null) ctx.refusal = reason;
  return null;
}

function ensureScope(analysis: Analysis, node: SyntaxNode): ScopeInfo {
  const k = key(node);
  let info = analysis.scopes.get(k);
  if (!info) {
    info = {
      key: k,
      node,
      kind: node.name === "Script" ? "module" : node.name === "ClassDefinition" ? "class" : "function",
      bindings: new Map(),
      globals: new Set(),
      nonlocals: new Set(),
    };
    analysis.scopes.set(k, info);
  }
  return info;
}

function ensureBinding(info: ScopeInfo, name: string, kind: Binding["kind"]): Binding {
  let binding = info.bindings.get(name);
  if (!binding) {
    binding = {
      key: `${info.key}:${name}`,
      name,
      kind,
      scopeNode: info.node,
      declarations: [],
      writes: [],
      annotationBool: false,
      annotationType: null,
      param: null,
      functionNode: null,
      classNode: null,
      unsupported: false,
    };
    info.bindings.set(name, binding);
    return binding;
  }
  if (binding.kind !== kind) {
    if (binding.kind === "parameter" && kind === "variable") {
      // A parameter assigned in the body stays a parameter.
    } else if (binding.kind === "variable" && kind === "parameter") {
      binding.kind = "parameter";
    } else {
      binding.unsupported = true;
    }
  }
  return binding;
}

function bindingKindForScope(scope: SyntaxNode): Binding["kind"] {
  return scope.name === "ClassDefinition" ? "attribute" : "variable";
}

function addOtherBinding(analysis: Analysis, scopeNode: SyntaxNode, node: SyntaxNode, name: string): Binding {
  const info = ensureScope(analysis, scopeNode);
  const binding = ensureBinding(info, name, "other");
  binding.declarations.push(node);
  return binding;
}

function parseParams(analysis: Analysis, paramList: SyntaxNode): ParamInfo[] {
  const state = analysis.state;
  const inner = innerRange(state, paramList, true);
  if (!inner) return [];
  const children = directChildren(paramList);
  const out: ParamInfo[] = [];
  let positional = 0;
  let seenStar = false;
  for (const segment of splitTopLevel(state, inner.from, inner.to)) {
    const raw = state.sliceDoc(segment.from, segment.to);
    const text = raw.trim();
    if (!text || text === "/") continue;
    const nodes = children.filter((child) => child.from >= segment.from && child.to <= segment.to);
    const starPrefix = text.startsWith("**") ? 2 : text.startsWith("*") ? 1 : 0;
    const variableNodes = nodes.filter((child) => child.name === "VariableName").sort((a, b) => a.from - b.from);
    if (!variableNodes.length) {
      if (starPrefix > 0) seenStar = true;
      continue;
    }
    const nameNode = variableNodes[0]!;
    const variadic = starPrefix > 0;
    const typeDef = nodes.find((child) => child.name === "TypeDef") ?? null;
    const annotation = parseAnnotation(state, typeDef);
    const assignOp = nodes.find((child) => child.name === "AssignOp") ?? null;
    let defaultFrom: number | null = null;
    let defaultTo: number | null = null;
    let defaultNode: SyntaxNode | null = null;
    if (assignOp) {
      const after = nodes.filter((child) => child.from >= assignOp.to).sort((a, b) => a.from - b.from);
      if (after.length) {
        defaultFrom = after[0]!.from;
        defaultTo = after[after.length - 1]!.to;
        defaultNode = after.length === 1 ? after[0]! : null;
      }
    }
    const keywordOnly = seenStar || variadic;
    const positionalIndex = keywordOnly ? null : positional++;
    out.push({
      name: state.sliceDoc(nameNode.from, nameNode.to),
      nameNode,
      declarationFrom: segment.from,
      typeDef,
      annotationBool: annotation.bool,
      annotationType: annotation.typeName,
      defaultFrom,
      defaultTo,
      defaultNode,
      positionalIndex,
      keywordOnly,
      variadic,
    });
    if (variadic) seenStar = true;
  }
  return out;
}

function lambdaParamNames(analysis: Analysis, lambda: SyntaxNode): string[] {
  const k = key(lambda);
  const cached = analysis.lambdaParams.get(k);
  if (cached) return cached;
  const paramList = directChild(lambda, "ParamList");
  const names: string[] = [];
  if (paramList) {
    const state = analysis.state;
    const inner = innerRange(state, paramList, false);
    if (inner) {
      for (const segment of splitTopLevel(state, inner.from, inner.to)) {
        const text = state.sliceDoc(segment.from, segment.to).trim().replace(/^\*+/, "").trim();
        const match = /^([\p{L}_][\p{L}\p{N}_]*)/u.exec(text);
        if (match) names.push(match[1]!);
      }
    }
  }
  analysis.lambdaParams.set(k, names);
  return names;
}

function parseClauseInfo(state: EditorState, nodes: SyntaxNode[]): ClauseInfo | null {
  const firstFor = nodes.findIndex((node) => tokenText(state, node) === "for");
  if (firstFor < 0) return null;
  const elements = nodes.slice(0, firstFor).filter((node) => tokenText(state, node) !== "async");
  const clauses: Clause[] = [];
  let i = firstFor;
  while (i < nodes.length) {
    const token = tokenText(state, nodes[i]!);
    if (token === "async") {
      i++;
      continue;
    }
    if (token === "for") {
      const forNode = nodes[i]!;
      i++;
      const targets: SyntaxNode[] = [];
      while (i < nodes.length && tokenText(state, nodes[i]!) !== "in") targets.push(nodes[i++]!);
      if (i < nodes.length) i++;
      let iterable: SyntaxNode | null = null;
      if (i < nodes.length && tokenText(state, nodes[i]!) !== "if" && tokenText(state, nodes[i]!) !== "for") {
        iterable = nodes[i++]!;
      }
      clauses.push({
        kind: "for",
        targets,
        iterable,
        targetFrom: targets[0]?.from ?? forNode.to,
        targetTo: targets[targets.length - 1]?.to ?? forNode.to,
      });
      continue;
    }
    if (token === "if") {
      const ifNode = nodes[i]!;
      i++;
      let condition: SyntaxNode | null = null;
      if (i < nodes.length && tokenText(state, nodes[i]!) !== "for" && tokenText(state, nodes[i]!) !== "if") {
        condition = nodes[i++]!;
      }
      clauses.push({
        kind: "if",
        condition,
        conditionFrom: condition?.from ?? ifNode.to,
        conditionTo: condition?.to ?? ifNode.to,
      });
      continue;
    }
    i++;
  }
  return clauses.some((clause) => clause.kind === "for") ? { elements, clauses } : null;
}

function clauseInfoForContainer(analysis: Analysis, container: SyntaxNode): ClauseInfo | null {
  const k = key(container);
  if (analysis.comprehensions.has(k)) return analysis.comprehensions.get(k) ?? null;
  const info = parseClauseInfo(analysis.state, directChildren(container));
  analysis.comprehensions.set(k, info);
  return info;
}

function clauseTargetNames(state: EditorState, clause: Clause): Set<string> {
  const names = new Set<string>();
  if (clause.kind !== "for") return names;
  for (const target of clause.targets) {
    for (const node of collectVariableNames(target)) names.add(state.sliceDoc(node.from, node.to));
  }
  return names;
}

function parseArgList(analysis: Analysis, argList: SyntaxNode): ArgSegmentInfo[] {
  const k = key(argList);
  const cached = analysis.argLists.get(k);
  if (cached) return cached;
  const state = analysis.state;
  const inner = innerRange(state, argList, true);
  const out: ArgSegmentInfo[] = [];
  if (inner) {
    const allChildren = directChildren(argList);
    for (const segment of splitTopLevel(state, inner.from, inner.to)) {
      const text = state.sliceDoc(segment.from, segment.to).trim();
      if (!text) continue;
      const nodes = allChildren.filter((child) => child.from >= segment.from && child.to <= segment.to);
      const starred = text.startsWith("*");
      let keywordName: string | null = null;
      let keywordNameNode: SyntaxNode | null = null;
      let keywordOp: SyntaxNode | null = null;
      if (!starred) {
        const match = /^([\p{L}_][\p{L}\p{N}_]*)\s*=(?!=)/u.exec(text);
        if (match) {
          const name = match[1]!;
          const firstVariable = nodes.filter((node) => node.name === "VariableName").sort((a, b) => a.from - b.from)[0];
          const op = nodes.find((node) => node.name === "AssignOp" && state.sliceDoc(node.from, node.to) === "=");
          if (firstVariable && op && firstVariable.from < op.from) {
            keywordName = name;
            keywordNameNode = firstVariable;
            keywordOp = op;
          }
        }
      }
      const walrusOp = nodes.find((node) => node.name === "AssignOp" && state.sliceDoc(node.from, node.to) === ":=");
      const namedExpression = nodes.find((node) => node.name === "NamedExpression") ?? null;
      let walrusTargetNode: SyntaxNode | null = null;
      if (walrusOp) {
        walrusTargetNode =
          nodes
            .filter((node) => node.name === "VariableName" && node.to <= walrusOp.from)
            .sort((a, b) => b.from - a.from)[0] ?? null;
      } else if (namedExpression) {
        const children = directChildren(namedExpression);
        const op = children.find((child) => child.name === "AssignOp");
        walrusTargetNode = op
          ? (children.find((child) => child.name === "VariableName" && child.to <= op.from) ?? null)
          : null;
      }
      let valueFrom: number;
      let valueTo: number;
      let valueNodes: SyntaxNode[];
      if (keywordName && keywordOp) {
        valueNodes = nodes.filter((node) => node.from >= keywordOp.to).sort((a, b) => a.from - b.from);
        if (valueNodes.length) {
          valueFrom = valueNodes[0]!.from;
          valueTo = valueNodes[valueNodes.length - 1]!.to;
        } else {
          const tail = trimRange(state, keywordOp.to, segment.to);
          if (!tail) continue;
          valueFrom = tail.from;
          valueTo = tail.to;
        }
      } else if (walrusOp) {
        const after = nodes.filter((node) => node.from >= walrusOp.to).sort((a, b) => a.from - b.from);
        if (after.length) {
          valueFrom = after[0]!.from;
          valueTo = after[after.length - 1]!.to;
          valueNodes = after;
        } else {
          const tail = trimRange(state, walrusOp.to, segment.to);
          if (!tail) continue;
          valueFrom = tail.from;
          valueTo = tail.to;
          valueNodes = [];
        }
      } else {
        valueFrom = segment.from;
        valueTo = segment.to;
        valueNodes = nodes;
        if (starred) {
          const afterStar = nodes.filter((node) => state.sliceDoc(segment.from, node.from).includes("*"));
          if (afterStar.length) valueFrom = afterStar[0]!.from;
          valueNodes = afterStar;
        }
      }
      const hasGenerator = valueNodes.some((node) => tokenText(state, node) === "for");
      const clauseInfo = hasGenerator ? parseClauseInfo(state, valueNodes) : null;
      const plainNodes = valueNodes.filter((node) => {
        const t = tokenText(state, node);
        return t !== "for" && t !== "if" && t !== "in" && t !== "async";
      });
      let valueNode: SyntaxNode | null = null;
      if (!starred && !hasGenerator && plainNodes.length === 1) valueNode = plainNodes[0]!;
      out.push({
        from: segment.from,
        to: segment.to,
        keywordName,
        keywordNameNode,
        walrusTargetNode,
        valueFrom,
        valueTo,
        valueNode,
        nodes,
        starred,
        walrus: !!walrusOp || !!namedExpression,
        generator: hasGenerator,
        clauseInfo,
      });
    }
  }
  analysis.argLists.set(k, out);
  return out;
}

function argListForCall(call: SyntaxNode): SyntaxNode | null {
  return directChild(call, "ArgList");
}

function callCallee(call: SyntaxNode): SyntaxNode | null {
  for (let child = call.firstChild; child; child = child.nextSibling) {
    if (child.name !== "ArgList") return child;
  }
  return null;
}

function memberParts(state: EditorState, node: SyntaxNode): { receiver: SyntaxNode; propertyNode: SyntaxNode } | null {
  if (node.name !== "MemberExpression") return null;
  const children = directChildren(node);
  if (children.length < 2) return null;
  const propertyNode = children[children.length - 1]!;
  if (propertyNode.name !== "PropertyName") return null;
  const receiver = children[0]!;
  if (receiver.from > propertyNode.from) return null;
  // `a.b[c]` ends in a subscript expression, not a property; its last child is not a PropertyName.
  if (children.some((child) => child !== receiver && child !== propertyNode)) {
    const between = state.sliceDoc(receiver.to, propertyNode.from).trim();
    if (between !== ".") return null;
  }
  return { receiver, propertyNode };
}

function memberName(state: EditorState, node: SyntaxNode): string {
  const parts = memberParts(state, node);
  return parts ? state.sliceDoc(parts.propertyNode.from, parts.propertyNode.to) : "";
}

function decoratorNames(analysis: Analysis, fn: SyntaxNode): string[] {
  const parent = fn.parent;
  if (!parent || parent.name !== "DecoratedStatement") return [];
  const state = analysis.state;
  return directChildren(parent)
    .filter((child) => child.name === "Decorator")
    .map((child) =>
      state
        .sliceDoc(child.from, child.to)
        .trim()
        .replace(/^@/, "")
        .replace(/\([\s\S]*$/, "")
        .trim(),
    );
}

function hasDecorator(fn: FunctionInfo, name: string): boolean {
  return fn.decorators.includes(name);
}

function isPropertyFunction(fn: FunctionInfo): boolean {
  return (
    fn.classNode !== null &&
    fn.decorators.some((name) => name === "property" || name === "cached_property" || name.endsWith(".cached_property"))
  );
}

function functionHasSetter(analysis: Analysis, fn: FunctionInfo): boolean {
  if (!fn.classNode) return false;
  const classKey = key(fn.classNode);
  return analysis.functions.some(
    (other) =>
      other.classNode !== null &&
      key(other.classNode) === classKey &&
      (other.decorators.includes(`${fn.name}.setter`) || other.decorators.includes(`${fn.name}.deleter`)),
  );
}

function parseAssign(statement: SyntaxNode): ParsedAssign {
  const groups: SyntaxNode[][] = [[]];
  const assignOps: SyntaxNode[] = [];
  for (const child of directChildren(statement)) {
    if (child.name === "AssignOp") {
      assignOps.push(child);
      groups.push([]);
    } else {
      groups[groups.length - 1]!.push(child);
    }
  }
  const rhsNodes = groups[groups.length - 1] ?? [];
  const rhsFrom = rhsNodes[0]?.from ?? statement.to;
  const rhsTo = rhsNodes[rhsNodes.length - 1]?.to ?? statement.to;
  return {
    statement,
    groups,
    assignOps,
    rhsNodes,
    rhsFrom,
    rhsTo,
    rhsNode: rhsNodes.length === 1 ? rhsNodes[0]! : null,
    chained: assignOps.length > 1,
    tupleRhs: rhsNodes.length > 1,
  };
}

function receiverMatchKey(
  analysis: Analysis,
  receiver: SyntaxNode,
  receiverText: string,
  classNode: SyntaxNode | null,
): string {
  if (receiver.name === "VariableName") {
    if (receiverText === "self" || receiverText === "cls") {
      const cls = classNode ?? enclosingClass(receiver);
      if (cls) return `this:${key(cls)}`;
    }
    const binding = lookupBinding(analysis, receiver, receiverText);
    if (binding) return `binding:${binding.key}`;
    const owner = ownerScopeOf(receiver);
    return `scope:${owner ? key(owner) : "root"}:${receiverText}`;
  }
  if (classNode && (receiverText.startsWith("self.") || receiverText.startsWith("cls."))) {
    return `this:${key(classNode)}:${receiverText}`;
  }
  const owner = ownerScopeOf(receiver);
  return `scope:${owner ? key(owner) : "root"}:${receiverText}`;
}

function addMemberWrite(
  analysis: Analysis,
  fields: Omit<MemberWrite, "receiver" | "propertyNode" | "name" | "receiverText" | "receiverKey" | "classNode">,
): void {
  const state = analysis.state;
  const parts = memberParts(state, fields.targetNode);
  if (!parts) return;
  const receiverText = state.sliceDoc(parts.receiver.from, parts.receiver.to).trim();
  const classNode = enclosingClass(fields.targetNode);
  analysis.memberWrites.push({
    ...fields,
    receiver: parts.receiver,
    propertyNode: parts.propertyNode,
    name: state.sliceDoc(parts.propertyNode.from, parts.propertyNode.to),
    receiverText,
    receiverKey: receiverMatchKey(analysis, parts.receiver, receiverText, classNode),
    classNode,
  });
}

function recordUnsupportedTarget(
  analysis: Analysis,
  target: SyntaxNode,
  ownerScope: SyntaxNode,
  statement: SyntaxNode,
  kind: MemberWrite["kind"],
): void {
  const state = analysis.state;
  if (target.name === "VariableName") {
    const info = ensureScope(analysis, ownerScope);
    const name = state.sliceDoc(target.from, target.to);
    const binding = ensureBinding(info, name, bindingKindForScope(ownerScope));
    binding.unsupported = true;
    binding.declarations.push(target);
    return;
  }
  if (target.name === "MemberExpression") {
    const parts = memberParts(state, target);
    if (!parts) return;
    addMemberWrite(analysis, {
      statement,
      targetNode: target,
      kind,
      rhsFrom: null,
      rhsTo: null,
      rhsNode: null,
      annotationBool: false,
      annotationType: null,
      chained: false,
      tupleRhs: false,
      supported: false,
    });
    return;
  }
  if (
    target.name === "ParenthesizedExpression" ||
    target.name === "TupleExpression" ||
    target.name === "ArrayExpression"
  ) {
    for (const child of directChildren(target)) recordUnsupportedTarget(analysis, child, ownerScope, statement, kind);
  }
}

function classInfoForNode(analysis: Analysis, node: SyntaxNode): ClassInfo | null {
  return analysis.classByKey.get(key(node)) ?? null;
}

function functionInfoForNode(analysis: Analysis, node: SyntaxNode): FunctionInfo | null {
  return analysis.functionByKey.get(key(node)) ?? null;
}

function scopeInfoForNode(analysis: Analysis, node: SyntaxNode): ScopeInfo | null {
  return analysis.scopes.get(key(node)) ?? null;
}

function analyze(state: EditorState, tree: Tree): Analysis {
  const analysis: Analysis = {
    state,
    tree,
    scopes: new Map(),
    functions: [],
    functionByKey: new Map(),
    classes: [],
    classByKey: new Map(),
    assignments: new Map(),
    argLists: new Map(),
    comprehensions: new Map(),
    lambdaParams: new Map(),
    memberWrites: [],
    decoratorMemberTargets: [],
    variableNames: [],
    propertyNames: [],
    booleans: [],
    calls: [],
    members: [],
    returns: [],
    scopeDeclaredNames: new Set(),
  };
  const root = tree.topNode;
  ensureScope(analysis, root);

  const addVariableBinding = (
    scopeNode: SyntaxNode,
    nameNode: SyntaxNode,
    annotationBool: boolean,
    annotationType: string | null,
  ): Binding => {
    const info = ensureScope(analysis, scopeNode);
    const name = state.sliceDoc(nameNode.from, nameNode.to);
    const binding = ensureBinding(info, name, bindingKindForScope(scopeNode));
    binding.declarations.push(nameNode);
    if (annotationBool) binding.annotationBool = true;
    if (annotationType && !binding.annotationType) binding.annotationType = annotationType;
    return binding;
  };

  tree.iterate({
    enter: (ref) => {
      const node = ref.node;
      const name = node.name;
      if (name === "VariableName") {
        analysis.variableNames.push(node);
        return;
      }
      if (name === "PropertyName") {
        analysis.propertyNames.push(node);
        return;
      }
      if (name === "Boolean") {
        analysis.booleans.push(node);
        return;
      }
      if (name === "CallExpression") {
        analysis.calls.push(node);
        return;
      }
      if (name === "MemberExpression") {
        analysis.members.push(node);
        return;
      }
      if (name === "ReturnStatement") {
        analysis.returns.push(node);
        return;
      }
      if (name === "Decorator") {
        // Dotted decorator targets (`@checker.is_valid`) parse as sibling VariableNames, not
        // MemberExpressions; record every member component after the first for member scans.
        const parts = directChildren(node).filter((child) => child.name === "VariableName");
        for (let i = 1; i < parts.length; i++) {
          analysis.decoratorMemberTargets.push({
            name: state.sliceDoc(parts[i]!.from, parts[i]!.to),
            root: parts[0]!,
          });
        }
        return;
      }
      if (name === "ClassDefinition") {
        const nameNode = directChildren(node).find((child) => child.name === "VariableName") ?? null;
        ensureScope(analysis, node);
        if (nameNode) {
          const className = state.sliceDoc(nameNode.from, nameNode.to);
          const classInfo: ClassInfo = {
            node,
            key: key(node),
            name: className,
            nameNode,
            body: directChild(node, "Body"),
            methods: [],
          };
          analysis.classes.push(classInfo);
          analysis.classByKey.set(classInfo.key, classInfo);
          const owner = ownerScopeOf(node) ?? root;
          const binding = addOtherBinding(analysis, owner, nameNode, className);
          binding.classNode = node;
        }
        return;
      }
      if (name === "FunctionDefinition") {
        const nameNode = directChildren(node).find((child) => child.name === "VariableName") ?? null;
        ensureScope(analysis, node);
        if (!nameNode) return;
        const fnName = state.sliceDoc(nameNode.from, nameNode.to);
        const ownerScope = ownerScopeOf(node) ?? root;
        const classInfo = ownerScope.name === "ClassDefinition" ? classInfoForNode(analysis, ownerScope) : null;
        const paramList = directChild(node, "ParamList");
        const params = paramList ? parseParams(analysis, paramList) : [];
        const returnTypeDef = directChildren(node).find((child) => child.name === "TypeDef") ?? null;
        const returnAnnotation = parseAnnotation(state, returnTypeDef);
        const fn: FunctionInfo = {
          node,
          key: key(node),
          name: fnName,
          nameNode,
          classNode: classInfo ? classInfo.node : null,
          body: directChild(node, "Body"),
          params,
          returnAnnotationBool: returnAnnotation.bool,
          decorators: [],
          isAsync: /\basync\b/.test(state.sliceDoc(node.from, nameNode.from)),
        };
        fn.decorators = decoratorNames(analysis, node);
        analysis.functions.push(fn);
        analysis.functionByKey.set(fn.key, fn);
        if (classInfo) classInfo.methods.push(fn);
        const fnScope = ensureScope(analysis, node);
        for (const param of params) {
          const binding = ensureBinding(fnScope, param.name, "parameter");
          if (binding.param && binding.param.nameNode.from !== param.nameNode.from) binding.unsupported = true;
          binding.kind = "parameter";
          binding.param = param;
          binding.declarations.push(param.nameNode);
          if (param.annotationBool) binding.annotationBool = true;
          if (param.annotationType && !binding.annotationType) binding.annotationType = param.annotationType;
          if (param.variadic) binding.unsupported = true;
        }
        const binding = addOtherBinding(analysis, ownerScope, nameNode, fnName);
        binding.functionNode = node;
        return;
      }
      if (name === "AssignStatement") {
        const parsed = parseAssign(node);
        analysis.assignments.set(key(node), parsed);
        const owner = ownerScopeOf(node) ?? root;
        const hasOps = parsed.assignOps.length > 0;
        const targetGroups = hasOps ? parsed.groups.slice(0, -1) : [parsed.groups[0] ?? []];
        for (const group of targetGroups) {
          const typeDef = group.find((child) => child.name === "TypeDef") ?? null;
          const annotation = parseAnnotation(state, typeDef);
          const targets = group.filter((child) => child.name !== "TypeDef");
          if (targets.length === 1) {
            const target = targets[0]!;
            if (target.name === "VariableName") {
              const binding = addVariableBinding(owner, target, annotation.bool, annotation.typeName);
              if (hasOps) {
                const write: Write = {
                  statement: node,
                  targetNode: target,
                  rhsFrom: parsed.rhsFrom,
                  rhsTo: parsed.rhsTo,
                  rhsNode: parsed.rhsNode,
                  annotationBool: annotation.bool,
                  annotationType: annotation.typeName,
                  chained: parsed.chained,
                  tupleRhs: parsed.tupleRhs,
                  supported: !parsed.chained && !parsed.tupleRhs,
                };
                binding.writes.push(write);
                if (!write.supported) binding.unsupported = true;
              }
              continue;
            }
            if (target.name === "MemberExpression" && memberParts(state, target)) {
              addMemberWrite(analysis, {
                statement: node,
                targetNode: target,
                kind: hasOps ? "assign" : "annotation",
                rhsFrom: hasOps ? parsed.rhsFrom : null,
                rhsTo: hasOps ? parsed.rhsTo : null,
                rhsNode: hasOps ? parsed.rhsNode : null,
                annotationBool: annotation.bool,
                annotationType: annotation.typeName,
                chained: parsed.chained,
                tupleRhs: parsed.tupleRhs,
                supported: !hasOps || (!parsed.chained && !parsed.tupleRhs),
              });
              continue;
            }
          }
          for (const target of targets) recordUnsupportedTarget(analysis, target, owner, node, "assign");
        }
        return;
      }
      if (name === "NamedExpression") {
        const children = directChildren(node);
        const op = children.find((child) => child.name === "AssignOp") ?? null;
        const owner = ownerScopeOf(node) ?? root;
        if (op) {
          const targets = children.filter((child) => child.from < op.from);
          for (const target of targets) recordUnsupportedTarget(analysis, target, owner, node, "walrus");
        }
        return;
      }
      if (name === "UpdateStatement") {
        const children = directChildren(node);
        const op = children.find((child) => child.name === "UpdateOp") ?? null;
        if (op) {
          const owner = ownerScopeOf(node) ?? root;
          for (const target of children.filter((child) => child.to <= op.from)) {
            recordUnsupportedTarget(analysis, target, owner, node, "update");
          }
        }
        return;
      }
      if (name === "ForStatement") {
        const children = directChildren(node);
        const inIndex = children.findIndex((child) => tokenText(state, child) === "in");
        if (inIndex >= 0) {
          const owner = ownerScopeOf(node) ?? root;
          for (const target of children.slice(0, inIndex)) {
            if (tokenText(state, target) === "for" || tokenText(state, target) === "async") continue;
            recordUnsupportedTarget(analysis, target, owner, node, "unpack");
          }
        }
        return;
      }
      if (name === "WithStatement" || name === "TryStatement") {
        const children = directChildren(node);
        const owner = ownerScopeOf(node) ?? root;
        for (let i = 0; i < children.length; i++) {
          if (tokenText(state, children[i]!) !== "as") continue;
          const target = children[i + 1];
          if (target && target.name === "VariableName") {
            recordUnsupportedTarget(analysis, target, owner, node, "unpack");
          }
        }
        return;
      }
      if (name === "ImportStatement") {
        const owner = ownerScopeOf(node) ?? root;
        for (const variable of collectVariableNames(node)) {
          const info = ensureScope(analysis, owner);
          const binding = ensureBinding(info, state.sliceDoc(variable.from, variable.to), "other");
          binding.declarations.push(variable);
          binding.unsupported = true;
        }
        return;
      }
      if (name === "ScopeStatement") {
        const children = directChildren(node);
        const keyword = children.length ? tokenText(state, children[0]!) : "";
        const owner = ownerScopeOf(node) ?? root;
        const info = ensureScope(analysis, owner);
        for (const child of children) {
          if (child.name !== "VariableName") continue;
          const declared = state.sliceDoc(child.from, child.to);
          if (keyword === "global") info.globals.add(declared);
          else if (keyword === "nonlocal") info.nonlocals.add(declared);
          analysis.scopeDeclaredNames.add(declared);
        }
        return;
      }
      if (name === "TypeDefinition") {
        const nameNode = directChildren(node).find((child) => child.name === "VariableName") ?? null;
        if (nameNode) {
          const owner = ownerScopeOf(node) ?? root;
          addOtherBinding(analysis, owner, nameNode, state.sliceDoc(nameNode.from, nameNode.to)).unsupported = true;
        }
        return;
      }
      if (name === "MatchClause") {
        const owner = ownerScopeOf(node) ?? root;
        const info = ensureScope(analysis, owner);
        for (const child of directChildren(node)) {
          if (child.name === "Guard" || child.name === "Body") break;
          for (const variable of collectVariableNames(child)) {
            const binding = ensureBinding(info, state.sliceDoc(variable.from, variable.to), "other");
            binding.declarations.push(variable);
            binding.unsupported = true;
          }
        }
      }
    },
  });

  // `global`/`nonlocal` declarations can appear after assignments; keep a per-name flag too.
  for (const scope of analysis.scopes.values()) {
    for (const declared of scope.globals) analysis.scopeDeclaredNames.add(declared);
    for (const declared of scope.nonlocals) analysis.scopeDeclaredNames.add(declared);
  }
  return analysis;
}

function classByName(analysis: Analysis, name: string): ClassInfo | null {
  const matches = analysis.classes.filter((info) => info.name === name);
  return matches.length === 1 ? matches[0]! : null;
}

function classNameFromBaseNode(analysis: Analysis, node: SyntaxNode): string | null {
  const state = analysis.state;
  const inner = unwrapParenNode(node);
  if (inner.name === "VariableName") return state.sliceDoc(inner.from, inner.to);
  if (inner.name === "MemberExpression") {
    const name = memberName(state, inner);
    if (name) return name;
    const first = directChildren(inner)[0];
    return first && first !== inner ? classNameFromBaseNode(analysis, first) : null;
  }
  return null;
}

function classBases(analysis: Analysis, cls: ClassInfo): ClassInfo[] {
  const argList = directChild(cls.node, "ArgList");
  if (!argList) return [];
  const out: ClassInfo[] = [];
  for (const segment of parseArgList(analysis, argList)) {
    if (segment.keywordName !== null || segment.starred || segment.generator || segment.walrus) continue;
    if (!segment.valueNode) continue;
    const name = classNameFromBaseNode(analysis, segment.valueNode);
    if (!name) continue;
    const base = classByName(analysis, name);
    if (base) out.push(base);
  }
  return out;
}

function classExtends(analysis: Analysis, cls: ClassInfo, ancestor: SyntaxNode, seen = new Set<string>()): boolean {
  if (key(cls.node) === key(ancestor)) return true;
  if (seen.has(cls.key)) return false;
  seen.add(cls.key);
  for (const base of classBases(analysis, cls)) {
    if (key(base.node) === key(ancestor) || classExtends(analysis, base, ancestor, seen)) return true;
  }
  return false;
}

/** Whether an instance or class of `resolved` could be the target class or one of its relatives. */
function classRelation(analysis: Analysis, resolved: ClassInfo, targetClassNode: SyntaxNode): boolean {
  if (key(resolved.node) === key(targetClassNode)) return true;
  if (classExtends(analysis, resolved, targetClassNode)) return true;
  const target = classInfoForNode(analysis, targetClassNode);
  return !!target && classExtends(analysis, target, resolved.node);
}

function bindingOf(info: ScopeInfo | null, name: string): Binding | null {
  return info?.bindings.get(name) ?? null;
}

function lookupBinding(analysis: Analysis, node: SyntaxNode, name: string): Binding | null {
  // Lambdas between the occurrence and its scope. Defaults in a lambda's own parameter list are
  // evaluated outside the lambda, so only the body is shadowed by its parameters.
  let child: SyntaxNode = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (parent.name === "LambdaExpression") {
      const paramList = directChild(parent, "ParamList");
      if (!paramList || child.from < paramList.from || child.to > paramList.to) {
        if (lambdaParamNames(analysis, parent).includes(name)) return null;
      }
    }
  }

  // Comprehension/generator targets shadow outer names.
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (COMPREHENSION_NAMES.has(parent.name)) {
      const info = clauseInfoForContainer(analysis, parent);
      if (info && comprehensionShadows(analysis.state, info, node, name)) return null;
    } else if (parent.name === "ArgList") {
      for (const segment of parseArgList(analysis, parent)) {
        if (segment.clauseInfo && node.from >= segment.from && node.to <= segment.to) {
          if (comprehensionShadows(analysis.state, segment.clauseInfo, node, name)) return null;
        }
      }
    }
  }

  let current: SyntaxNode | null = ownerScopeOf(node);
  let sawFunction = false;
  while (current) {
    const info = scopeInfoForNode(analysis, current);
    const declared = !!info && (info.globals.has(name) || info.nonlocals.has(name));
    if (info && !declared) {
      if (current.name === "ClassDefinition") {
        // Methods do not close over their class body; class-body occurrences do.
        if (!sawFunction) {
          const binding = bindingOf(info, name);
          if (binding) return binding;
        }
      } else {
        const binding = bindingOf(info, name);
        if (binding) return binding;
      }
    }
    if (current.name === "FunctionDefinition") sawFunction = true;
    current = ownerScopeOf(current);
  }
  return null;
}

function comprehensionShadows(state: EditorState, info: ClauseInfo, occurrence: SyntaxNode, name: string): boolean {
  const allTargets = new Set<string>();
  for (const clause of info.clauses) {
    if (clause.kind === "for") for (const targetName of clauseTargetNames(state, clause)) allTargets.add(targetName);
  }
  if (info.elements.some((element) => rangeInside(occurrence, element))) return allTargets.has(name);
  const inScope = new Set<string>();
  for (const clause of info.clauses) {
    if (clause.kind === "for") {
      const names = clauseTargetNames(state, clause);
      if (clause.targets.some((target) => rangeInside(occurrence, target))) return names.has(name);
      if (clause.iterable && rangeInside(occurrence, clause.iterable)) return inScope.has(name);
      for (const targetName of names) inScope.add(targetName);
    } else if (clause.condition && rangeInside(occurrence, clause.condition)) {
      return inScope.has(name);
    }
  }
  return false;
}

type ComprehensionRole = "element" | "iterable" | "condition" | "target" | "none";

function comprehensionRole(analysis: Analysis, occurrence: SyntaxNode): ComprehensionRole {
  const roleFor = (info: ClauseInfo, rangeFrom: number, rangeTo: number): ComprehensionRole => {
    if (occurrence.from < rangeFrom || occurrence.to > rangeTo) return "none";
    if (info.elements.some((element) => rangeInside(occurrence, element))) return "element";
    for (const clause of info.clauses) {
      if (clause.kind === "for") {
        if (clause.targets.some((target) => rangeInside(occurrence, target))) return "target";
        if (clause.iterable && rangeInside(occurrence, clause.iterable)) return "iterable";
      } else if (clause.condition && rangeInside(occurrence, clause.condition)) {
        return "condition";
      }
    }
    return "none";
  };
  for (let parent = occurrence.parent; parent; parent = parent.parent) {
    if (COMPREHENSION_NAMES.has(parent.name)) {
      const info = clauseInfoForContainer(analysis, parent);
      if (info) return roleFor(info, parent.from, parent.to);
    } else if (parent.name === "ArgList") {
      for (const segment of parseArgList(analysis, parent)) {
        if (occurrence.from >= segment.from && occurrence.to <= segment.to && segment.clauseInfo) {
          const role = roleFor(segment.clauseInfo, segment.from, segment.to);
          if (role !== "none") return role;
        }
      }
    }
  }
  return "none";
}

/** The expression between the parentheses, which are nodes of their own. */
function parenContent(node: SyntaxNode): SyntaxNode | null {
  if (node.name !== "ParenthesizedExpression") return null;
  const content = directChildren(node).filter((child) => child.name !== "(" && child.name !== ")");
  return content.length === 1 ? content[0]! : null;
}

function unwrapParenNode(node: SyntaxNode): SyntaxNode {
  let current = node;
  for (let inner = parenContent(current); inner; inner = parenContent(current)) current = inner;
  return current;
}

function booleanLiteralText(state: EditorState, node: SyntaxNode): "True" | "False" | null {
  const inner = unwrapParenNode(node);
  if (inner.name !== "Boolean") return null;
  const text = state.sliceDoc(inner.from, inner.to).trim();
  return text === "True" || text === "False" ? text : null;
}

function booleanLiteralFromText(text: string): "True" | "False" | null {
  let value = text.trim();
  while (value.startsWith("(") && value.endsWith(")") && isWholeParen(value)) value = value.slice(1, -1).trim();
  return value === "True" || value === "False" ? value : null;
}

function isWholeParen(text: string): boolean {
  if (!text.startsWith("(") || !text.endsWith(")")) return false;
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      const quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text.startsWith(quote, i)) {
          i += quote.length;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0 && i !== text.length - 1) return false;
    }
    i++;
  }
  return depth === 0;
}

function climbParens(node: SyntaxNode): SyntaxNode {
  let current = node;
  while (current.parent && parenContent(current.parent)) current = current.parent;
  return current;
}

function binaryParts(
  analysis: Analysis,
  node: SyntaxNode,
): { operands: SyntaxNode[]; opNodes: SyntaxNode[]; op: string } {
  const state = analysis.state;
  const children = directChildren(node);
  const opNodes: SyntaxNode[] = [];
  const operands: SyntaxNode[] = [];
  for (const child of children) {
    const text = tokenText(state, child);
    const isOperator = BINARY_OPERATOR_NAMES.has(child.name) || BINARY_OPERATOR_NAMES.has(text);
    if (isOperator) opNodes.push(child);
    else operands.push(child);
  }
  const op = opNodes
    .map((child) => tokenText(state, child))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return { operands, opNodes, op };
}

function unaryParts(
  analysis: Analysis,
  node: SyntaxNode,
): { operator: SyntaxNode | null; operand: SyntaxNode | null; text: string } {
  const state = analysis.state;
  const children = directChildren(node);
  let operator: SyntaxNode | null = null;
  for (const child of children) {
    const text = tokenText(state, child);
    if (text === "not" || BINARY_OPERATOR_NAMES.has(child.name) || BINARY_OPERATOR_NAMES.has(text)) {
      operator = child;
      break;
    }
  }
  const operand = children.filter((child) => child !== operator).pop() ?? null;
  return { operator, operand, text: operator ? tokenText(state, operator) : "" };
}

function comparisonSide(
  analysis: Analysis,
  occurrence: SyntaxNode,
): { binary: SyntaxNode; op: string; opFrom: number; opTo: number; other: SyntaxNode } | null {
  const side = climbParens(occurrence);
  const parent = side.parent;
  if (!parent || parent.name !== "BinaryExpression") return null;
  const parts = binaryParts(analysis, parent);
  if (parts.operands.length !== 2 || !COMPARE_OPS.has(parts.op) || parts.opNodes.length === 0) return null;
  const index = parts.operands.findIndex((operand) => operand.from === side.from && operand.to === side.to);
  if (index < 0) return null;
  const other = parts.operands[1 - index]!;
  const first = parts.opNodes[0]!;
  const last = parts.opNodes[parts.opNodes.length - 1]!;
  return { binary: parent, op: parts.op, opFrom: first.from, opTo: last.to, other };
}

function directNotInfo(analysis: Analysis, occurrence: SyntaxNode): { unary: SyntaxNode; side: SyntaxNode } | null {
  const side = climbParens(occurrence);
  const parent = side.parent;
  if (!parent || parent.name !== "UnaryExpression") return null;
  const parts = unaryParts(analysis, parent);
  if (parts.text !== "not" || !parts.operand) return null;
  if (parts.operand.from !== side.from || parts.operand.to !== side.to) return null;
  return { unary: parent, side };
}

function argRole(
  analysis: Analysis,
  argList: SyntaxNode,
  occurrence: SyntaxNode,
): "keywordName" | "walrusTarget" | "value" | "other" {
  for (const segment of parseArgList(analysis, argList)) {
    if (occurrence.from < segment.from || occurrence.to > segment.to) continue;
    if (segment.keywordNameNode && rangeInside(occurrence, segment.keywordNameNode)) return "keywordName";
    if (segment.walrusTargetNode && rangeInside(occurrence, segment.walrusTargetNode)) return "walrusTarget";
    if (segment.starred || segment.generator) return "other";
    if (occurrence.from >= segment.valueFrom && occurrence.to <= segment.valueTo) return "value";
    return "other";
  }
  return "other";
}

function hasStarPrefix(state: EditorState, occurrence: SyntaxNode): boolean {
  let i = occurrence.from - 1;
  while (i >= 0 && /\s/.test(state.sliceDoc(i, i + 1))) i--;
  return i >= 0 && state.sliceDoc(i, i + 1) === "*";
}

function isInAssignTarget(analysis: Analysis, node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name !== "AssignStatement") continue;
    const parsed = analysis.assignments.get(key(parent));
    if (!parsed) return false;
    const targetGroups = parsed.assignOps.length ? parsed.groups.slice(0, -1) : [parsed.groups[0] ?? []];
    for (const group of targetGroups) {
      for (const child of group) {
        // Only the target expression itself is a write; reads inside a subscript or attribute
        // receiver (`items[flag] = ...`, `self.flag.x = ...`) are ordinary value uses.
        if (node.from === child.from && node.to === child.to) return true;
      }
    }
    return false;
  }
  return false;
}

function isInUpdateTarget(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name !== "UpdateStatement") continue;
    const children = directChildren(parent);
    const op = children.find((child) => child.name === "UpdateOp");
    if (!op) return false;
    return children.some((child) => child.to <= op.from && child.from === node.from && child.to === node.to);
  }
  return false;
}

function isInNamedTarget(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name !== "NamedExpression") continue;
    const op = directChildren(parent).find((child) => child.name === "AssignOp");
    if (!op) return false;
    return node.to <= op.from;
  }
  return false;
}

function isInForTarget(analysis: Analysis, node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name !== "ForStatement") continue;
    const children = directChildren(parent);
    const inIndex = children.findIndex((child) => tokenText(analysis.state, child) === "in");
    if (inIndex < 0) return false;
    return children
      .slice(0, inIndex)
      .some(
        (child) =>
          tokenText(analysis.state, child) !== "for" &&
          tokenText(analysis.state, child) !== "async" &&
          child.from === node.from &&
          child.to === node.to,
      );
  }
  return false;
}

function isInAsTarget(analysis: Analysis, node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name !== "WithStatement" && parent.name !== "TryStatement") continue;
    const children = directChildren(parent);
    for (let i = 0; i < children.length; i++) {
      if (tokenText(analysis.state, children[i]!) !== "as") continue;
      const target = children[i + 1];
      if (target && node.from >= target.from && node.to <= target.to) return true;
    }
  }
  return false;
}

function isInMatchPattern(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name !== "MatchClause") continue;
    for (const child of directChildren(parent)) {
      if (child.name === "Guard" || child.name === "Body") break;
      if (node.from >= child.from && node.to <= child.to) return true;
    }
  }
  return false;
}

function findAssignmentOperator(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "=") continue;
    const previous = text[i - 1] ?? "";
    const next = text[i + 1] ?? "";
    if (next === "=") continue;
    if (previous === "=" || previous === "!" || previous === "<" || previous === ">" || previous === ":") continue;
    return i;
  }
  return -1;
}

function paramListRole(analysis: Analysis, node: SyntaxNode): "name" | "annotation" | "default" | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name !== "ParamList") continue;
    const owner = parent.parent;
    if (owner?.name === "FunctionDefinition") {
      const fn = functionInfoForNode(analysis, owner);
      if (!fn) return null;
      for (const param of fn.params) {
        if (node.from >= param.nameNode.from && node.to <= param.nameNode.to) return "name";
        if (param.typeDef && node.from >= param.typeDef.from && node.to <= param.typeDef.to) return "annotation";
        if (
          param.defaultFrom !== null &&
          param.defaultTo !== null &&
          node.from >= param.defaultFrom &&
          node.to <= param.defaultTo
        ) {
          return "default";
        }
      }
      return null;
    }
    if (owner?.name === "LambdaExpression") {
      const state = analysis.state;
      const inner = innerRange(state, parent, false);
      if (!inner) return null;
      for (const segment of splitTopLevel(state, inner.from, inner.to)) {
        if (node.from < segment.from || node.to > segment.to) continue;
        const op = findAssignmentOperator(state.sliceDoc(segment.from, segment.to));
        const opPos = op >= 0 ? segment.from + op : segment.to;
        const before = state.sliceDoc(segment.from, opPos);
        const nameMatch = /^(\s*\*+\s*|\s*)([\p{L}_][\p{L}\p{N}_]*)/u.exec(before);
        if (nameMatch) {
          const nameStart = segment.from + nameMatch[0].length - nameMatch[2]!.length;
          const nameEnd = nameStart + nameMatch[2]!.length;
          if (node.from >= nameStart && node.to <= nameEnd) return "name";
        }
        if (op >= 0 && node.from >= opPos + 1) return "default";
        return "annotation";
      }
    }
  }
  return null;
}

function variableOccurrenceStatus(analysis: Analysis, node: SyntaxNode): "value" | "excluded" | "unsupported" {
  if (hasAncestor(node, "TypeDef")) return "excluded";
  if (hasAncestor(node, new Set(["ImportStatement", "ScopeStatement", "TypeDefinition", "TypeParamList"]))) {
    return "excluded";
  }
  if (hasAncestor(node, "Decorator") && !inDecoratorArgument(node)) return "unsupported";
  const parent = node.parent;
  if (parent?.name === "FunctionDefinition" || parent?.name === "ClassDefinition") {
    const nameNode = directChildren(parent).find((child) => child.name === "VariableName");
    if (nameNode && nameNode.from === node.from && nameNode.to === node.to) return "excluded";
  }
  if (parent?.name === "ArgList") {
    const role = argRole(analysis, parent, node);
    if (role === "keywordName") return "excluded";
    if (role === "walrusTarget") return "unsupported";
  }
  const paramRole = paramListRole(analysis, node);
  if (paramRole === "name" || paramRole === "annotation") return "excluded";
  if (isInAssignTarget(analysis, node)) return "excluded";
  if (isInUpdateTarget(node)) return "excluded";
  if (isInNamedTarget(node)) return "unsupported";
  if (isInForTarget(analysis, node)) return "excluded";
  if (isInAsTarget(analysis, node)) return "excluded";
  if (isInMatchPattern(node)) return "excluded";
  if (hasAncestor(node, "DeleteStatement")) return "unsupported";
  return "value";
}

function memberOccurrenceStatus(analysis: Analysis, member: SyntaxNode): "value" | "excluded" | "unsupported" {
  if (hasAncestor(member, new Set(["TypeDef", "ImportStatement", "ScopeStatement"]))) return "excluded";
  if (hasAncestor(member, "Decorator") && !inDecoratorArgument(member)) return "unsupported";
  if (isInAssignTarget(analysis, member)) return "excluded";
  if (isInUpdateTarget(member)) return "excluded";
  if (isInNamedTarget(member)) return "excluded";
  if (isInForTarget(analysis, member)) return "excluded";
  if (isInAsTarget(analysis, member)) return "excluded";
  if (hasAncestor(member, "DeleteStatement")) return "unsupported";
  const parent = member.parent;
  if (parent?.name === "CallExpression") {
    const callee = callCallee(parent);
    if (callee && callee.from === member.from && callee.to === member.to) return "excluded";
  }
  return "value";
}

function isComparisonOperator(state: EditorState, parts: { opNodes: SyntaxNode[]; op: string }): boolean {
  if (COMPARE_OPS.has(parts.op)) return true;
  if (parts.opNodes.length < 2) return false;
  return parts.opNodes.every((node) => {
    const text = tokenText(state, node);
    return node.name === "CompareOp" || text === "in" || text === "not" || text === "is";
  });
}

function functionReturns(analysis: Analysis, fn: FunctionInfo): SyntaxNode[] {
  return analysis.returns.filter((ret) => {
    const owner = ownerScopeOf(ret);
    return !!owner && key(owner) === fn.key;
  });
}

function parseReturnValue(
  analysis: Analysis,
  ret: SyntaxNode,
): { nodes: SyntaxNode[]; from: number; to: number; node: SyntaxNode | null; token: SyntaxNode | null } {
  const state = analysis.state;
  const children = directChildren(ret);
  const token = children.find((child) => tokenText(state, child) === "return") ?? null;
  const nodes = children.filter((child) => child !== token);
  return {
    nodes,
    from: nodes[0]?.from ?? ret.to,
    to: nodes[nodes.length - 1]?.to ?? ret.to,
    node: nodes.length === 1 ? nodes[0]! : null,
    token,
  };
}

/** The block of the `word:` clause of a compound statement. */
function blockAfter(statement: SyntaxNode, word: string): SyntaxNode | null {
  const block = statement.getChild(word)?.nextSibling;
  return block?.name === "Body" ? block : null;
}

/** Whether `block` has a `break` for the loop around it; one in the `else` of a nested loop counts. */
function breaksOut(block: SyntaxNode): boolean {
  for (let node = block.firstChild; node; node = node.nextSibling) {
    if (node.name === "BreakStatement") return true;
    if (/^(?:Function|Class)Definition$/.test(node.name)) continue;
    const inner = /^(?:For|While)Statement$/.test(node.name) ? blockAfter(node, "else") : node;
    if (inner && breaksOut(inner)) return true;
  }
  return false;
}

/** Whether control can run past the end of `body`, where a function returns `None`. An unfinished statement can. */
function fallsThrough(state: EditorState, body: SyntaxNode | null): boolean {
  let last = body?.lastChild;
  while (last && (last.name === "Comment" || last.name === ";" || last.name === "StatementGroup"))
    last = last.name === "StatementGroup" ? last.lastChild : last.prevSibling;
  if (!last) return true;
  const bodies = last.getChildren("Body");
  const main = bodies[0];
  const past = (block: SyntaxNode | null) => fallsThrough(state, block);
  switch (last.name) {
    case "ReturnStatement":
    case "RaiseStatement":
      return false;
    case "AssertStatement":
    case "ExpressionStatement":
      return !/^(?:assert\s+False\b|(?:sys\.)?exit\(|(?:typing\.)?assert_never\()/.test(tokenText(state, last));
    case "IfStatement":
      return !blockAfter(last, "else") || bodies.some(past);
    case "WithStatement":
      // These managers end the block at an exception and go on after it.
      return !main || /\b(?:suppress|raises)\b/.test(state.sliceDoc(last.from, main.from)) || past(main);
    case "ForStatement":
    case "WhileStatement": {
      if (!main || breaksOut(main)) return true;
      const test = last.getChild("while")?.nextSibling;
      return !(test && tokenText(state, test) === "True") && past(blockAfter(last, "else"));
    }
    case "TryStatement": {
      if (!main) return true;
      const [otherwise, final] = [blockAfter(last, "else"), blockAfter(last, "finally")];
      if (final && !past(final)) return false;
      const handlers = bodies.filter((b) => ![main, otherwise, final].some((x) => x?.from === b.from));
      return (past(main) && (!otherwise || past(otherwise))) || handlers.some(past);
    }
    case "MatchStatement": {
      const clauses = last.getChild("MatchBody")?.getChildren("MatchClause") ?? [];
      const catchAll = clauses.at(-1);
      if (!catchAll || !/^case\s+(?!(?:True|False|None)\b)[^\W\d]\w*\s*:/.test(tokenText(state, catchAll))) return true;
      return clauses.some((clause) => past(clause.getChild("Body")));
    }
    default:
      return true;
  }
}

function resolveBareFunction(analysis: Analysis, callee: SyntaxNode): FunctionInfo | null {
  const state = analysis.state;
  const name = state.sliceDoc(callee.from, callee.to);
  const binding = lookupBinding(analysis, callee, name);
  if (!binding || binding.unsupported || !binding.functionNode) return null;
  return functionInfoForNode(analysis, binding.functionNode);
}

function resolveConstructorClass(analysis: Analysis, call: SyntaxNode): ClassInfo | null {
  const callee = callCallee(call);
  if (!callee) return null;
  if (callee.name === "VariableName") return classByName(analysis, analysis.state.sliceDoc(callee.from, callee.to));
  if (callee.name === "MemberExpression") {
    const name = memberName(analysis.state, callee);
    return name ? classByName(analysis, name) : null;
  }
  return null;
}

/** Whether `node` evaluates to a class object rather than an instance; null when unknown. */
function isClassObjectExpression(analysis: Analysis, node: SyntaxNode, seen = new Set<string>()): boolean | null {
  const state = analysis.state;
  const inner = unwrapParenNode(node);
  if (inner.name === "VariableName") {
    const text = state.sliceDoc(inner.from, inner.to).trim();
    if (text === "self") return false;
    const binding = lookupBinding(analysis, inner, text);
    if (text === "cls") {
      if (!binding) return true;
      if (binding.classNode !== null || binding.annotationType === "type") return true;
      if (binding.kind === "parameter" && binding.writes.length === 0) {
        const fn = functionInfoForNode(analysis, binding.scopeNode);
        return !!fn && hasDecorator(fn, "classmethod") && fn.params[0]?.name === "cls";
      }
    }
    if (classByName(analysis, text) !== null) return !binding || binding.classNode !== null;
    if (!binding) return null;
    if (binding.classNode !== null) return true;
    if (binding.unsupported) return null;
    if (binding.annotationType === "type") return true;
    if (binding.annotationType || binding.param?.annotationType) return false;
    if (seen.has(binding.key)) return null;
    seen.add(binding.key);
    let sawClass = false;
    let sawInstance = false;
    for (const write of binding.writes) {
      if (!write.supported || !write.rhsNode) continue;
      const result = isClassObjectExpression(analysis, write.rhsNode, seen);
      if (result === true) sawClass = true;
      else if (result === false) sawInstance = true;
    }
    seen.delete(binding.key);
    if (sawInstance) return false;
    if (sawClass) return true;
    return null;
  }
  if (inner.name === "CallExpression") {
    const callee = callCallee(inner);
    if (
      callee?.name === "VariableName" &&
      state.sliceDoc(callee.from, callee.to) === "type" &&
      classByName(analysis, "type") === null
    ) {
      const binding = lookupBinding(analysis, callee, "type");
      if (!binding || binding.unsupported) return true;
    }
    return false;
  }
  if (inner.name === "MemberExpression") {
    return memberName(state, inner) === "__class__" ? true : null;
  }
  return null;
}

function receiverClass(analysis: Analysis, receiver: SyntaxNode): ClassInfo | null {
  const state = analysis.state;
  const text = state.sliceDoc(receiver.from, receiver.to).trim();
  if (receiver.name === "VariableName") {
    if (text === "self" || text === "cls") {
      const cls = enclosingClass(receiver);
      return cls ? classInfoForNode(analysis, cls) : null;
    }
    const named = classByName(analysis, text);
    if (named) return named;
    const binding = lookupBinding(analysis, receiver, text);
    if (binding) {
      if (binding.annotationType) {
        const fromAnnotation = classByName(analysis, binding.annotationType);
        if (fromAnnotation) return fromAnnotation;
      }
      if (binding.param?.annotationType) {
        const fromParam = classByName(analysis, binding.param.annotationType);
        if (fromParam) return fromParam;
      }
      if (!binding.unsupported) {
        for (const write of binding.writes) {
          if (write.rhsNode?.name === "CallExpression") {
            const constructed = resolveConstructorClass(analysis, write.rhsNode);
            if (constructed) return constructed;
          }
        }
      }
    }
    return null;
  }
  if (receiver.name === "MemberExpression") {
    const parts = memberParts(state, receiver);
    if (parts && state.sliceDoc(parts.propertyNode.from, parts.propertyNode.to) === "__class__") {
      if (isClassObjectExpression(analysis, parts.receiver) === false) return receiverClass(analysis, parts.receiver);
    }
    return null;
  }
  if (receiver.name === "CallExpression") {
    const callee = callCallee(receiver);
    if (
      callee?.name === "VariableName" &&
      state.sliceDoc(callee.from, callee.to) === "type" &&
      classByName(analysis, "type") === null
    ) {
      const argList = argListForCall(receiver);
      if (argList) {
        const segments = parseArgList(analysis, argList);
        const segment = segments.length === 1 ? segments[0]! : null;
        if (segment && !segment.starred && segment.keywordName === null && segment.valueNode) {
          if (isClassObjectExpression(analysis, segment.valueNode) === false) {
            return receiverClass(analysis, segment.valueNode);
          }
        }
      }
    }
    return resolveConstructorClass(analysis, receiver);
  }
  return null;
}

function isSuperReceiver(state: EditorState, receiver: SyntaxNode): boolean {
  const text = state.sliceDoc(receiver.from, receiver.to).trim();
  if (receiver.name === "VariableName" && text === "super") return true;
  if (receiver.name === "CallExpression") {
    const callee = callCallee(receiver);
    return !!callee && callee.name === "VariableName" && state.sliceDoc(callee.from, callee.to) === "super";
  }
  return false;
}

function resolveMemberFunction(analysis: Analysis, member: SyntaxNode): FunctionInfo | null {
  const state = analysis.state;
  const parts = memberParts(state, member);
  if (!parts) return null;
  if (isSuperReceiver(state, parts.receiver)) return null;
  const propertyName = state.sliceDoc(parts.propertyNode.from, parts.propertyNode.to);
  const cls = receiverClass(analysis, parts.receiver);
  if (!cls) return null;
  return cls.methods.find((fn) => fn.name === propertyName) ?? null;
}

function resolveCallTarget(analysis: Analysis, call: SyntaxNode): FunctionInfo | null {
  const callee = callCallee(call);
  if (!callee) return null;
  if (callee.name === "VariableName") {
    const fn = resolveBareFunction(analysis, callee);
    if (fn) return fn;
    // `Config(...)` calls the class's `__init__`, whose parameters are call-site-compatible.
    const name = analysis.state.sliceDoc(callee.from, callee.to);
    const binding = lookupBinding(analysis, callee, name);
    if (!binding || binding.classNode) {
      const cls = classByName(analysis, name);
      return cls?.methods.find((candidate) => candidate.name === "__init__") ?? null;
    }
    return null;
  }
  if (callee.name === "MemberExpression") return resolveMemberFunction(analysis, callee);
  const unwrapped = unwrapParenNode(callee);
  if (unwrapped !== callee) {
    if (unwrapped.name === "VariableName") return resolveBareFunction(analysis, unwrapped);
    if (unwrapped.name === "MemberExpression") return resolveMemberFunction(analysis, unwrapped);
  }
  return null;
}

/**
 * The operands whose values `and`, `or` and `not` pass on or negate. The grammar reads `not a or b` as
 * `not (a or b)`, so a `not` counts for the first operand only unless the parentheses are written.
 */
function logicalOperands(
  analysis: Analysis,
  node: SyntaxNode,
  negated = false,
): { node: SyntaxNode; negated: boolean }[] {
  const inner = negated ? node : unwrapParenNode(node);
  if (inner.name === "BinaryExpression") {
    const { op, operands } = binaryParts(analysis, inner);
    if (op === "and" || op === "or")
      return operands.flatMap((operand, i) => logicalOperands(analysis, operand, negated && i === 0));
  }
  if (inner.name === "UnaryExpression") {
    const { text, operand } = unaryParts(analysis, inner);
    if (text === "not" && operand) return logicalOperands(analysis, operand, true);
  }
  return [{ node: inner, negated }];
}

function isBooleanExpr(analysis: Analysis, node: SyntaxNode, ctx: BooleanContext = { seen: new Set() }): boolean {
  const state = analysis.state;
  if (node.name === "Boolean") return true;
  if (node.name === "ParenthesizedExpression") {
    const inner = parenContent(node);
    return !!inner && isBooleanExpr(analysis, inner, ctx);
  }
  if (node.name === "UnaryExpression") {
    if (unaryParts(analysis, node).text !== "not") return false;
    return logicalOperands(analysis, node).every(
      (part) => part.negated || isBoolMethodCall(analysis, part.node) || isBooleanExpr(analysis, part.node, ctx),
    );
  }
  if (node.name === "BinaryExpression") {
    const parts = binaryParts(analysis, node);
    if (isComparisonOperator(state, parts)) return true;
    if (parts.op === "and" || parts.op === "or") {
      return parts.operands.length > 0 && parts.operands.every((operand) => isBooleanExpr(analysis, operand, ctx));
    }
    return false;
  }
  if (node.name === "ConditionalExpression") {
    const children = directChildren(node).filter(
      (child) => !isToken(state, child, "if") && !isToken(state, child, "else"),
    );
    return (
      children.length === 3 && isBooleanExpr(analysis, children[0]!, ctx) && isBooleanExpr(analysis, children[2]!, ctx)
    );
  }
  if (node.name === "NamedExpression") {
    const op = directChildren(node).find((child) => child.name === "AssignOp");
    if (!op) return false;
    const values = directChildren(node).filter((child) => child.from >= op.to);
    return values.length === 1 && isBooleanExpr(analysis, values[0]!, ctx);
  }
  if (node.name === "VariableName") {
    const name = state.sliceDoc(node.from, node.to);
    const binding = lookupBinding(analysis, node, name);
    if (!binding) return false;
    const guard = `binding:${binding.key}`;
    if (ctx.seen.has(guard)) return false;
    ctx.seen.add(guard);
    try {
      if (binding.annotationBool) return true;
      if (binding.unsupported) return false;
      const param = binding.param;
      if (param && param.defaultFrom !== null) {
        if (!param.defaultNode || !isBooleanExpr(analysis, param.defaultNode, ctx)) return false;
      }
      for (const write of binding.writes) {
        if (write.annotationBool) continue;
        if (!write.rhsNode || !isBooleanExpr(analysis, write.rhsNode, ctx)) return false;
      }
      return binding.writes.length > 0 || (!!param && param.defaultFrom !== null);
    } finally {
      ctx.seen.delete(guard);
    }
  }
  if (node.name === "MemberExpression") {
    return memberBoolEvidence(analysis, node, ctx);
  }
  if (node.name === "CallExpression") {
    if (isBuiltinBoolCall(analysis, node) || isBoolFunctionCall(analysis, node)) return true;
    const fn = resolveCallTarget(analysis, node);
    if (!fn) return false;
    return functionReturnsBool(analysis, fn, ctx);
  }
  if (node.name === "AwaitExpression") {
    const children = directChildren(node).filter((child) => tokenText(state, child) !== "await");
    if (children.length !== 1) return false;
    const operand = unwrapParenNode(children[0]!);
    if (operand.name === "CallExpression") {
      const fn = resolveCallTarget(analysis, operand);
      return !!fn && functionReturnsBool(analysis, fn, ctx);
    }
    return false;
  }
  return false;
}

/** Builtin functions that always give `True` or `False`. */
const BOOL_FUNCTION = /^(?:isinstance|issubclass|callable|hasattr|any|all)$/;
/** Methods of strings, sets and paths that do. */
const BOOL_METHOD =
  /\.(?:startswith|endswith|is(?:alnum|alpha|ascii|decimal|digit|identifier|lower|numeric|space|title|upper|disjoint|subset|superset)|is_(?:file|dir|symlink|absolute))$|^(?:os\.)?path\.(?:exists|is(?:file|dir|link|abs))$/;

function isBoolFunctionCall(analysis: Analysis, call: SyntaxNode): boolean {
  const callee = callCallee(call);
  if (callee?.name !== "VariableName") return false;
  const name = tokenText(analysis.state, callee);
  return BOOL_FUNCTION.test(name) && !lookupBinding(analysis, callee, name);
}

/** Good only beside a `not`: a SQLAlchemy column or a pandas `.str` has these methods too, but no truth value. */
function isBoolMethodCall(analysis: Analysis, node: SyntaxNode): boolean {
  const callee = node.name === "CallExpression" ? callCallee(node) : null;
  if (callee?.name !== "MemberExpression" || !BOOL_METHOD.test(tokenText(analysis.state, callee))) return false;
  return !resolveCallTarget(analysis, node);
}

function isBuiltinBoolCall(analysis: Analysis, call: SyntaxNode): boolean {
  const callee = callCallee(call);
  return !!callee && callee.name === "VariableName" && analysis.state.sliceDoc(callee.from, callee.to) === "bool";
}

function functionReturnsBool(analysis: Analysis, fn: FunctionInfo, ctx: BooleanContext): boolean {
  if (fn.returnAnnotationBool) return true;
  const guard = `function:${fn.key}`;
  if (ctx.seen.has(guard)) return false;
  ctx.seen.add(guard);
  try {
    const returns = functionReturns(analysis, fn);
    if (!returns.length) return false;
    return returns.every((ret) => {
      const parsed = parseReturnValue(analysis, ret);
      return !!parsed.node && isBooleanExpr(analysis, parsed.node, ctx);
    });
  } finally {
    ctx.seen.delete(guard);
  }
}

function memberBoolEvidence(analysis: Analysis, member: SyntaxNode, ctx: BooleanContext): boolean {
  const state = analysis.state;
  const parts = memberParts(state, member);
  if (!parts) return false;
  const name = state.sliceDoc(parts.propertyNode.from, parts.propertyNode.to);
  const receiverText = state.sliceDoc(parts.receiver.from, parts.receiver.to).trim();
  const classNode = enclosingClass(member);
  const receiverKey = receiverMatchKey(analysis, parts.receiver, receiverText, classNode);
  const guard = `member:${receiverKey}:${name}`;
  if (ctx.seen.has(guard)) return false;
  ctx.seen.add(guard);
  try {
    const cls = receiverClass(analysis, parts.receiver);
    if (cls) {
      const property = cls.methods.find((fn) => fn.name === name && isPropertyFunction(fn));
      if (property && functionReturnsBool(analysis, property, ctx)) return true;
    }
    const attr = attributeFromMember(analysis, member);
    if (attr && attributeEvidence(analysis, attr, ctx)) return true;
    return false;
  } finally {
    ctx.seen.delete(guard);
  }
}

function functionHasBooleanEvidence(analysis: Analysis, fn: FunctionInfo): boolean {
  const returns = functionReturns(analysis, fn);
  if (!returns.length) return false;
  if (fn.returnAnnotationBool) return true;
  const ctx: BooleanContext = { seen: new Set() };
  if (
    returns.every((ret) => {
      const parsed = parseReturnValue(analysis, ret);
      return !!parsed.node && isBooleanExpr(analysis, parsed.node, ctx);
    })
  ) {
    return true;
  }
  if (isPropertyFunction(fn)) {
    const accesses = propertyAccessOccurrences(analysis, fn);
    return !!accesses && accesses.length > 0 && accesses.every((access) => isTruthTest(analysis, access));
  }
  const calls = analysis.calls.filter((call) => resolveCallTarget(analysis, call) === fn);
  if (!calls.length) return false;
  return calls.every((call) => {
    const occurrence = fn.isAsync ? liftAwaited(analysis, call) : call;
    return isTruthTest(analysis, occurrence);
  });
}

function liftAwaited(analysis: Analysis, call: SyntaxNode): SyntaxNode {
  const operand = climbParens(call);
  const parent = operand.parent;
  if (parent?.name === "AwaitExpression") {
    const children = directChildren(parent).filter((child) => tokenText(analysis.state, child) !== "await");
    if (children.length === 1 && children[0]!.from === operand.from && children[0]!.to === operand.to) return parent;
  }
  return call;
}

function isBooleanUse(analysis: Analysis, occurrence: SyntaxNode): boolean {
  const state = analysis.state;
  const current = climbParens(occurrence);
  const parent = current.parent;
  if (!parent) return false;
  if (parent.name === "UnaryExpression") return unaryParts(analysis, parent).text === "not";
  // Expressions directly under an `if`/`elif`/`while` are branch conditions (bodies live in Body).
  if (parent.name === "IfStatement" || parent.name === "WhileStatement") return true;
  if (parent.name === "AssertStatement") {
    const exprs = directChildren(parent).filter((child) => !isToken(state, child, "assert"));
    return !!exprs[0] && exprs[0].from === current.from && exprs[0].to === current.to;
  }
  if (parent.name === "BinaryExpression") {
    const parts = binaryParts(analysis, parent);
    if (parts.op === "and" || parts.op === "or") {
      // Operands of and/or are truthiness uses even when the whole expression is assigned.
      return true;
    }
    if (BOOL_LITERAL_COMPARE.has(parts.op) && parts.operands.length === 2) {
      const other = parts.operands.find((operand) => !(current.from === operand.from && current.to === operand.to));
      return !!other && booleanLiteralText(state, other) !== null;
    }
    return false;
  }
  if (parent.name === "ConditionalExpression") {
    const exprs = directChildren(parent).filter(
      (child) => !isToken(state, child, "if") && !isToken(state, child, "else"),
    );
    // `then if test else otherwise`: the test is the second expression.
    return exprs.length === 3 && exprs[1]!.from === current.from && exprs[1]!.to === current.to;
  }
  if (parent.name === "ReturnStatement") {
    const owner = ownerScopeOf(parent);
    const fn = owner ? functionInfoForNode(analysis, owner) : null;
    return !!fn?.returnAnnotationBool;
  }
  if (COMPREHENSION_NAMES.has(parent.name)) return comprehensionRole(analysis, current) === "condition";
  if (parent.name === "ArgList") {
    if (comprehensionRole(analysis, current) === "condition") return true;
    const call = parent.parent;
    return !!call && call.name === "CallExpression" && isBuiltinBoolCall(analysis, call);
  }
  return false;
}

/** Whether only the truth of the expression matters where it stands, so `[1]` and `True` do the same there. */
function isTruthTest(analysis: Analysis, node: SyntaxNode): boolean {
  const side = climbParens(node);
  const isLogical = (n: SyntaxNode | null) =>
    n?.name === "BinaryExpression" && /^(?:and|or)$/.test(binaryParts(analysis, n).op);
  if (side.parent?.name === "ReturnStatement") return false;
  if (side.parent?.name !== "BinaryExpression") return isBooleanUse(analysis, node);
  if (!isLogical(side.parent)) return false;
  // `and` and `or` pass on the operand itself, except the one a `not` before them applies to.
  let whole = side.parent;
  for (let outer = whole.parent; outer; outer = whole.parent) {
    if (outer.name === "UnaryExpression") {
      if (side.from === whole.from) return true;
    } else if (!isLogical(outer)) break;
    whole = outer;
  }
  return isTruthTest(analysis, whole);
}

/** The comparison with `True` or `False` that inverting `occurrence` flips; in a chain one operator is not enough. */
function flippableComparison(analysis: Analysis, occurrence: SyntaxNode): InvertBooleanEdit | null {
  const state = analysis.state;
  const comparison = comparisonSide(analysis, occurrence);
  if (!comparison || booleanLiteralText(state, comparison.other) === null) return null;
  const outer = comparison.binary.parent;
  if (outer?.name === "BinaryExpression" && COMPARE_OPS.has(binaryParts(analysis, outer).op)) return null;
  const insert = FLIPPED_COMPARE[comparison.op];
  if (!insert || containsComment(state.sliceDoc(comparison.opFrom, comparison.opTo))) return null;
  return { from: comparison.opFrom, to: comparison.opTo, insert };
}

/**
 * Whether the inverted values must be `True` or `False`: the type is declared, or a use that loses its `not`
 * or compares with `True` would tell `[1]` from `True`. Without uses in the file nothing is known.
 */
function needsBool(analysis: Analysis, occurrences: SyntaxNode[], annotated: boolean): boolean {
  if (annotated || !occurrences.length) return true;
  return occurrences.some((occurrence) => {
    const notInfo = directNotInfo(analysis, occurrence);
    return notInfo ? !isTruthTest(analysis, notInfo.unary) : flippableComparison(analysis, occurrence) !== null;
  });
}

function givesBool(analysis: Analysis, node: SyntaxNode): boolean {
  return logicalOperands(analysis, node).every(
    (part) => part.negated || isBoolMethodCall(analysis, part.node) || isBooleanExpr(analysis, part.node),
  );
}

/** Whether `node` still gives `True` or `False` once negated: `not items` becomes `items`, which does not. */
function negationGivesBool(analysis: Analysis, node: SyntaxNode, occurrences: SyntaxNode[]): boolean {
  return logicalOperands(analysis, node).every((part) => {
    const value = unwrapParenNode(part.node);
    // A use of the inverted name gets a `not` of its own.
    const inverted = occurrences.some((o) => o.from === value.from && o.to === value.to);
    return !part.negated || inverted || givesBool(analysis, value);
  });
}

/** The outermost expression inside `range`. */
function expressionIn(analysis: Analysis, range: Range): SyntaxNode {
  let node = analysis.tree.resolveInner(range.from, 1);
  while (node.parent && rangeInside(node.parent, range)) node = node.parent;
  return node;
}

function negateValueExpression(text: string): string | null {
  if (!text.trim() || containsComment(text)) return null;
  const literal = booleanLiteralFromText(text);
  if (literal) return literal === "True" ? "False" : "True";
  // A text that already breaks its line stands inside brackets and needs none of its own.
  const negated = breaksLine(text) ? negatePythonCondition(text) : negatedCondition(text);
  return negated.trim() ? negated : null;
}

function substituteOccurrences(analysis: Analysis, range: Range, occurrences: SyntaxNode[]): string | null {
  const state = analysis.state;
  const inside = occurrences
    .filter((occ) => occ.from >= range.from && occ.to <= range.to)
    .sort((a, b) => a.from - b.from || b.to - a.to);
  for (let i = 1; i < inside.length; i++) {
    if (inside[i]!.from < inside[i - 1]!.to) return null;
  }
  let out = state.sliceDoc(range.from, range.to);
  for (let i = inside.length - 1; i >= 0; i--) {
    const occ = inside[i]!;
    const relFrom = occ.from - range.from;
    const relTo = occ.to - range.from;
    out = `${out.slice(0, relFrom)}(not ${out.slice(relFrom, relTo)})${out.slice(relTo)}`;
  }
  return out;
}

/** Whether the expression in `range` can give a `None` written in it: `None`, `True if x else None`, `x or None`. */
function givesNone(analysis: Analysis, range: Range): boolean {
  let found = false;
  analysis.tree.iterate({
    ...range,
    enter: ({ name, node }) => {
      if (name !== "None" || !rangeInside(node, range)) return;
      let parent = node.parent;
      while (
        parent &&
        rangeInside(parent, range) &&
        (/^(?:Parenthesized|Conditional)Expression$/.test(parent.name) ||
          (parent.name === "BinaryExpression" && !!(parent.getChild("and") ?? parent.getChild("or"))))
      )
        parent = parent.parent;
      if (!parent || !rangeInside(parent, range)) found = true;
    },
  });
  return found;
}

function negateRange(
  analysis: Analysis,
  range: Range,
  occurrences: SyntaxNode[],
  strict: boolean,
  planCtx: PlanContext,
): string | null {
  const raw = analysis.state.sliceDoc(range.from, range.to);
  // `not None` is `True`: code that tells `None` from `False` would no longer see it.
  if (givesNone(analysis, range)) return refuse(planCtx, "none-value");
  if (containsComment(raw)) return null;
  const substituted = substituteOccurrences(analysis, range, occurrences);
  if (substituted === null) return null;
  let negated = negateValueExpression(substituted);
  if (negated === null) return null;
  const expression = expressionIn(analysis, range);
  if (strict && !negationGivesBool(analysis, expression, occurrences)) {
    // Parentheses around a tuple or a `yield` are its own.
    const ownParens = isWholeParen(negated) && !/^\(\s*yield\b|,/.test(negated);
    const toBool = lookupBinding(analysis, expression, "bool") ? "not not " : "bool";
    negated = ownParens ? `${toBool}${negated}` : `${toBool}(${negated})`;
  }
  // `return(not a)`
  return isIdentifierChar(analysis.state.sliceDoc(range.from - 1, range.from)) ? ` ${negated}` : negated;
}

function canPrefixNot(analysis: Analysis, occurrence: SyntaxNode): boolean {
  const state = analysis.state;
  if (hasStarPrefix(state, occurrence)) return false;
  const parent = occurrence.parent;
  if (!parent) return false;
  switch (parent.name) {
    case "ParenthesizedExpression":
      return true;
    case "AssignStatement":
      return !isInAssignTarget(analysis, occurrence);
    case "ReturnStatement":
    case "ExpressionStatement":
    case "AssertStatement":
    case "TupleExpression":
    case "ArrayExpression":
    case "SetExpression":
    case "DictionaryExpression":
      return true;
    case "IfStatement":
    case "WhileStatement":
      return true;
    case "ArgList":
      return argRole(analysis, parent, occurrence) === "value";
    case "LambdaExpression": {
      const paramList = directChild(parent, "ParamList");
      return !paramList || occurrence.from >= paramList.to;
    }
    case "ConditionalExpression":
      return true;
    case "NamedExpression": {
      const op = directChild(parent, "AssignOp");
      return !!op && occurrence.from >= op.to;
    }
    case "BinaryExpression": {
      const parts = binaryParts(analysis, parent);
      return parts.op === "and" || parts.op === "or";
    }
    default:
      return false;
  }
}

function negateOccurrenceEdits(analysis: Analysis, occurrence: SyntaxNode): InvertBooleanEdit[] | null {
  const state = analysis.state;
  const notInfo = directNotInfo(analysis, occurrence);
  if (notInfo) {
    const gap = state.sliceDoc(notInfo.unary.from, notInfo.side.from);
    if (!/^not\s*$/.test(gap)) return null;
    const whole = state.sliceDoc(notInfo.unary.from, notInfo.unary.to);
    const joinsNext = isIdentifierChar(state.sliceDoc(notInfo.unary.to, notInfo.unary.to + 1));
    if (occurrence.name === "VariableName" && !joinsNext && !containsComment(whole)) {
      return [
        {
          from: notInfo.unary.from,
          to: notInfo.unary.to,
          insert: state.sliceDoc(occurrence.from, occurrence.to),
        },
      ];
    }
    return [{ from: notInfo.unary.from, to: notInfo.side.from, insert: "" }];
  }
  const flipped = flippableComparison(analysis, occurrence);
  if (flipped) return [flipped];
  if (canPrefixNot(analysis, occurrence)) {
    return [{ from: occurrence.from, to: occurrence.from, insert: "not " }];
  }
  return [
    { from: occurrence.from, to: occurrence.from, insert: "(not " },
    { from: occurrence.to, to: occurrence.to, insert: ")" },
  ];
}

function variableOccurrences(analysis: Analysis, binding: Binding): SyntaxNode[] | null {
  const state = analysis.state;
  const out: SyntaxNode[] = [];
  for (const node of analysis.variableNames) {
    if (state.sliceDoc(node.from, node.to) !== binding.name) continue;
    const status = variableOccurrenceStatus(analysis, node);
    if (status === "excluded") continue;
    const found = lookupBinding(analysis, node, binding.name);
    if (!found || found.key !== binding.key) continue;
    if (status === "unsupported") return null;
    out.push(node);
  }
  out.sort((a, b) => a.from - b.from);
  return out;
}

function targetSpecsFromAssign(analysis: Analysis, parsed: ParsedAssign): TargetSpec[] {
  const state = analysis.state;
  const targetGroups = parsed.assignOps.length ? parsed.groups.slice(0, -1) : [parsed.groups[0] ?? []];
  const out: TargetSpec[] = [];
  if (targetGroups.length !== 1) return out;
  const group = targetGroups[0]!;
  const targets = group.filter((child) => child.name !== "TypeDef");
  if (targets.length !== 1) return out;
  const target = targets[0]!;
  const owner = ownerScopeOf(parsed.statement);
  if (!owner) return out;
  if (target.name === "VariableName") {
    const info = scopeInfoForNode(analysis, owner);
    const binding = bindingOf(info, state.sliceDoc(target.from, target.to));
    if (!binding) return out;
    if (binding.kind === "parameter" && binding.param) {
      const fn = functionInfoForNode(analysis, owner);
      if (fn) return [{ kind: "parameter", binding, fn, param: binding.param }];
      return out;
    }
    if (binding.kind === "attribute" && owner.name === "ClassDefinition") {
      return [{ kind: "attribute", attr: attributeFromBinding(binding) }];
    }
    if (binding.kind === "variable") return [{ kind: "variable", binding }];
    return out;
  }
  if (target.name === "MemberExpression") {
    const attr = attributeFromMember(analysis, target);
    if (attr) out.push({ kind: "attribute", attr });
  }
  return out;
}

function targetFromExpression(analysis: Analysis, node: SyntaxNode): TargetSpec | null {
  const inner = unwrapParenNode(node);
  if (inner.name === "VariableName") {
    const name = analysis.state.sliceDoc(inner.from, inner.to);
    const binding = lookupBinding(analysis, inner, name);
    if (!binding || binding.unsupported) return null;
    if (binding.kind === "parameter" && binding.param) {
      const owner = ownerScopeOf(inner);
      const fn = owner ? functionInfoForNode(analysis, owner) : null;
      if (fn) return { kind: "parameter", binding, fn, param: binding.param };
    }
    if (binding.kind === "variable") return { kind: "variable", binding };
    if (binding.kind === "attribute" && binding.scopeNode.name === "ClassDefinition") {
      return { kind: "attribute", attr: attributeFromBinding(binding) };
    }
    return null;
  }
  if (inner.name === "MemberExpression") {
    const attr = attributeFromMember(analysis, inner);
    if (attr) return { kind: "attribute", attr };
  }
  return null;
}

function booleanContextTargets(analysis: Analysis, node: SyntaxNode): TargetSpec[] {
  const out: TargetSpec[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (COMPREHENSION_NAMES.has(parent.name)) break;
    if (parent.name === "AssignStatement") {
      const parsed = analysis.assignments.get(key(parent));
      if (parsed && parsed.rhsNodes.length && node.from >= parsed.rhsFrom && node.to <= parsed.rhsTo) {
        out.push(...targetSpecsFromAssign(analysis, parsed));
      }
      break;
    }
    if (parent.name === "ReturnStatement") {
      const owner = ownerScopeOf(parent);
      const fn = owner ? functionInfoForNode(analysis, owner) : null;
      if (fn) out.push({ kind: fn.classNode ? "method" : "function", fn });
      break;
    }
    if (parent.name === "ParamList") {
      const owner = parent.parent;
      if (owner?.name === "FunctionDefinition") {
        const fn = functionInfoForNode(analysis, owner);
        if (fn) {
          for (const param of fn.params) {
            if (
              param.defaultFrom !== null &&
              param.defaultTo !== null &&
              node.from >= param.defaultFrom &&
              node.to <= param.defaultTo
            ) {
              const binding = bindingOf(scopeInfoForNode(analysis, owner), param.name);
              if (binding) out.push({ kind: "parameter", binding, fn, param });
            }
          }
        }
      }
      break;
    }
    if (parent.name === "BinaryExpression") {
      const parts = binaryParts(analysis, parent);
      if (BOOL_LITERAL_COMPARE.has(parts.op) && parts.operands.length === 2) {
        const other = parts.operands.find((operand) => !(node.from >= operand.from && node.to <= operand.to));
        if (other) {
          const spec = targetFromExpression(analysis, other);
          if (spec) out.push(spec);
        }
      }
      break;
    }
    if (parent.name === "ArgList") {
      const segments = parseArgList(analysis, parent);
      const index = segments.findIndex((segment) => node.from >= segment.from && node.to <= segment.to);
      if (index < 0) break;
      const segment = segments[index]!;
      if (segment.clauseInfo || segment.generator) break;
      const call = parent.parent;
      if (call?.name === "CallExpression") {
        const fn = resolveCallTarget(analysis, call);
        if (fn) {
          let param: ParamInfo | null = null;
          if (segment.keywordName !== null) {
            param = fn.params.find((candidate) => candidate.name === segment.keywordName) ?? null;
          } else if (!segment.starred && !segment.generator && !segment.walrus) {
            const implicit = implicitReceiverCount(analysis, call, fn);
            let positional: number | null = 0;
            for (let i = 0; i < index; i++) {
              const earlier = segments[i]!;
              if (earlier.starred) positional = null;
              else if (earlier.keywordName === null && positional !== null) positional++;
            }
            if (positional !== null) {
              const effective = positional + implicit;
              param =
                fn.params.find((candidate) => !candidate.keywordOnly && candidate.positionalIndex === effective) ??
                null;
            }
          }
          if (param && !param.variadic) {
            const binding = bindingOf(scopeInfoForNode(analysis, fn.node), param.name);
            if (binding) out.push({ kind: "parameter", binding, fn, param });
          }
        }
      }
      break;
    }
    if (parent.name === "CallExpression") break;
  }
  return out;
}

function attributeFromBinding(binding: Binding): AttributeSpec {
  const classNode = binding.scopeNode.name === "ClassDefinition" ? binding.scopeNode : null;
  return {
    name: binding.name,
    classNode,
    classBinding: binding,
    receiverText: null,
    receiverKey: null,
    classScoped: classNode !== null,
  };
}

function attributeFromMember(analysis: Analysis, member: SyntaxNode): AttributeSpec | null {
  const state = analysis.state;
  const parts = memberParts(state, member);
  if (!parts) return null;
  const name = state.sliceDoc(parts.propertyNode.from, parts.propertyNode.to);
  const receiverText = state.sliceDoc(parts.receiver.from, parts.receiver.to).trim();
  const classNode = enclosingClass(member);
  const cls = classNode ? classInfoForNode(analysis, classNode) : null;
  const isSelfMember = receiverText === "self" || receiverText === "cls" || (!!cls && receiverText === cls.name);
  if (isSelfMember && classNode) {
    const classBinding = bindingOf(scopeInfoForNode(analysis, classNode), name);
    return {
      name,
      classNode,
      classBinding: classBinding && classBinding.kind === "attribute" ? classBinding : null,
      receiverText,
      receiverKey: null,
      classScoped: true,
    };
  }
  if (classNode && (receiverText.startsWith("self.") || receiverText.startsWith("cls."))) {
    return {
      name,
      classNode,
      classBinding: null,
      receiverText,
      receiverKey: receiverMatchKey(analysis, parts.receiver, receiverText, classNode),
      classScoped: false,
    };
  }
  const resolvedClass = receiverClass(analysis, parts.receiver);
  if (resolvedClass) {
    const classBinding = bindingOf(scopeInfoForNode(analysis, resolvedClass.node), name);
    return {
      name,
      classNode: resolvedClass.node,
      classBinding: classBinding && classBinding.kind === "attribute" ? classBinding : null,
      receiverText,
      receiverKey: receiverMatchKey(analysis, parts.receiver, receiverText, resolvedClass.node),
      classScoped: true,
    };
  }
  return {
    name,
    classNode: null,
    classBinding: null,
    receiverText,
    receiverKey: receiverMatchKey(analysis, parts.receiver, receiverText, classNode),
    classScoped: false,
  };
}

function memberMatchesAttribute(analysis: Analysis, member: SyntaxNode, spec: AttributeSpec): boolean {
  const state = analysis.state;
  const parts = memberParts(state, member);
  if (!parts) return false;
  const name = state.sliceDoc(parts.propertyNode.from, parts.propertyNode.to);
  if (name !== spec.name) return false;
  const receiverText = state.sliceDoc(parts.receiver.from, parts.receiver.to).trim();
  if (spec.classScoped && spec.classNode) {
    const cls = classInfoForNode(analysis, spec.classNode);
    const memberClass = enclosingClass(member);
    const insideSameClass = !!memberClass && key(memberClass) === key(spec.classNode);
    if (receiverText === "self" || receiverText === "cls") return insideSameClass;
    if (cls && receiverText === cls.name) return true;
    const resolved = receiverClass(analysis, parts.receiver);
    if (resolved && key(resolved.node) === key(spec.classNode)) return true;
  }
  if (spec.receiverText !== null && receiverText !== spec.receiverText) return false;
  const classNode = spec.classNode ?? enclosingClass(member);
  const keyHere = receiverMatchKey(analysis, parts.receiver, receiverText, classNode);
  return keyHere === spec.receiverKey;
}

function attributeEvidence(
  analysis: Analysis,
  spec: AttributeSpec,
  ctx: BooleanContext = { seen: new Set() },
): boolean {
  if (spec.classBinding?.annotationBool) return true;
  const rhsNodes: (SyntaxNode | null)[] = [];
  if (spec.classBinding) {
    for (const write of spec.classBinding.writes) {
      if (write.annotationBool) return true;
      rhsNodes.push(write.rhsNode);
    }
  }
  for (const write of analysis.memberWrites) {
    if (write.name !== spec.name) continue;
    if (!memberWriteMatchesSpec(analysis, write, spec)) continue;
    if (write.annotationBool) return true;
    if (write.kind !== "assign") continue;
    rhsNodes.push(write.rhsNode);
  }
  if (!rhsNodes.length) return false;
  return rhsNodes.every((rhs) => !!rhs && isBooleanExpr(analysis, rhs, ctx));
}

function memberWriteMatchesSpec(analysis: Analysis, write: MemberWrite, spec: AttributeSpec): boolean {
  const receiverText = write.receiverText;
  if (spec.classScoped && spec.classNode) {
    const cls = classInfoForNode(analysis, spec.classNode);
    const insideSameClass = !!write.classNode && key(write.classNode) === key(spec.classNode);
    if (receiverText === "self" || receiverText === "cls") return insideSameClass;
    if (cls && receiverText === cls.name) return true;
    const resolved = receiverClass(analysis, write.receiver);
    if (resolved && key(resolved.node) === key(spec.classNode)) return true;
  }
  if (spec.receiverText !== null && receiverText !== spec.receiverText) return false;
  const classNode = spec.classNode ?? write.classNode;
  const keyHere = receiverMatchKey(analysis, write.receiver, receiverText, classNode);
  return keyHere === spec.receiverKey;
}

function decoratorTargetCouldBelong(analysis: Analysis, root: SyntaxNode, classNode: SyntaxNode | null): boolean {
  if (!classNode) return true;
  const resolved = receiverClass(analysis, root);
  if (resolved) return classRelation(analysis, resolved, classNode);
  return true;
}

function hasDottedDecoratorTarget(analysis: Analysis, name: string, classNode: SyntaxNode | null): boolean {
  for (const target of analysis.decoratorMemberTargets) {
    if (target.name !== name) continue;
    if (decoratorTargetCouldBelong(analysis, target.root, classNode)) return true;
  }
  return false;
}

function memberReceiverCouldBelong(analysis: Analysis, member: SyntaxNode, classNode: SyntaxNode | null): boolean {
  const parts = memberParts(analysis.state, member);
  if (!parts) return false;
  const resolved = receiverClass(analysis, parts.receiver);
  if (!resolved) return true;
  if (!classNode) return true;
  return classRelation(analysis, resolved, classNode);
}

function hasUnresolvedMemberUses(analysis: Analysis, name: string, classNode: SyntaxNode): boolean {
  const state = analysis.state;
  for (const member of analysis.members) {
    if (memberName(state, member) !== name) continue;
    if (resolveMemberFunction(analysis, member) !== null) continue;
    if (memberReceiverCouldBelong(analysis, member, classNode)) return true;
  }
  return false;
}

function hasUnresolvedAttributeUses(analysis: Analysis, spec: AttributeSpec): boolean {
  const state = analysis.state;
  for (const member of analysis.members) {
    if (memberName(state, member) !== spec.name) continue;
    if (memberMatchesAttribute(analysis, member, spec)) continue;
    if (memberReceiverCouldBelong(analysis, member, spec.classNode)) return true;
  }
  return false;
}

function hasUnresolvedSubclassConstructorCalls(analysis: Analysis, classNode: SyntaxNode): boolean {
  const state = analysis.state;
  for (const call of analysis.calls) {
    const callee = callCallee(call);
    if (callee?.name !== "VariableName") continue;
    const name = state.sliceDoc(callee.from, callee.to);
    const cls = classByName(analysis, name);
    if (!cls || key(cls.node) === key(classNode)) continue;
    if (cls.methods.some((fn) => fn.name === "__init__")) continue;
    if (!classExtends(analysis, cls, classNode)) continue;
    const binding = lookupBinding(analysis, callee, name);
    if (binding && binding.classNode === null) continue;
    const argList = argListForCall(call);
    if (argList && parseArgList(analysis, argList).length === 0) continue;
    return true;
  }
  return false;
}

function planVariableTarget(analysis: Analysis, binding: Binding, planCtx: PlanContext): InvertBooleanPlan | null {
  const state = analysis.state;
  if (binding.kind !== "variable" || binding.unsupported) return null;
  if (analysis.scopeDeclaredNames.has(binding.name)) return null;
  if (binding.writes.some((write) => !write.supported || write.chained || write.tupleRhs)) return null;
  const occurrences = variableOccurrences(analysis, binding);
  if (!occurrences) return null;
  const ctx: BooleanContext = { seen: new Set() };
  const evidence =
    binding.annotationBool ||
    (binding.writes.length > 0 &&
      binding.writes.every(
        (write) => write.annotationBool || (!!write.rhsNode && isBooleanExpr(analysis, write.rhsNode, ctx)),
      ));
  if (!evidence) return null;
  const ranges: Range[] = binding.writes.map((write) => ({ from: write.rhsFrom, to: write.rhsTo }));
  for (let i = 0; i < ranges.length; i++) {
    if (containsComment(state.sliceDoc(ranges[i]!.from, ranges[i]!.to))) return null;
    for (let j = i + 1; j < ranges.length; j++) if (rangesOverlap(ranges[i]!, ranges[j]!)) return null;
  }
  const strict = needsBool(analysis, occurrences, binding.annotationBool);
  const edits: InvertBooleanEdit[] = [];
  for (const range of ranges) {
    const replacement = negateRange(analysis, range, occurrences, strict, planCtx);
    if (replacement === null) return null;
    edits.push({ from: range.from, to: range.to, insert: replacement });
  }
  for (const occurrence of occurrences) {
    if (ranges.some((range) => rangeInside(occurrence, range))) continue;
    if (hasAncestor(occurrence, "DeleteStatement")) return null;
    const occurrenceEdits = negateOccurrenceEdits(analysis, occurrence);
    if (!occurrenceEdits) return null;
    edits.push(...occurrenceEdits);
  }
  const shared = binding.scopeNode.name === "Script" || binding.scopeNode.name === "ClassDefinition";
  return finalizePlan(state, { kind: "variable", name: binding.name }, edits, shared ? binding.name : undefined);
}

function implicitReceiverCount(analysis: Analysis, call: SyntaxNode, fn: FunctionInfo): number {
  if (!fn.classNode) return 0;
  if (hasDecorator(fn, "staticmethod")) return 0;
  if (hasDecorator(fn, "classmethod")) return 1;
  const callee = callCallee(call);
  if (fn.name === "__init__" && callee?.name === "VariableName") {
    const cls = classByName(analysis, analysis.state.sliceDoc(callee.from, callee.to));
    if (cls && key(cls.node) === key(fn.classNode)) return 1;
  }
  if (!callee || callee.name !== "MemberExpression") return 0;
  const parts = memberParts(analysis.state, callee);
  if (!parts) return 0;
  // Calling through a class object (`cls.method(obj, flag)`, `Class.method(obj, flag)`,
  // `self.__class__.method(...)` or `type(self).method(...)`) is unbound; a local instance
  // that shadows a class name still receives an implicit receiver.
  if (isClassObjectExpression(analysis, parts.receiver) === true) return 0;
  return 1;
}

function planParameterTarget(
  analysis: Analysis,
  spec: Extract<TargetSpec, { kind: "parameter" }>,
  planCtx: PlanContext,
): InvertBooleanPlan | null {
  const state = analysis.state;
  const { binding, fn, param } = spec;
  if (binding.kind !== "parameter" || binding.param !== param) return null;
  if (binding.unsupported || param.variadic) return null;
  if (analysis.scopeDeclaredNames.has(binding.name)) return null;
  if (binding.writes.some((write) => !write.supported || write.chained || write.tupleRhs)) return null;
  const occurrences = variableOccurrences(analysis, binding);
  if (!occurrences) return null;

  const calls = analysis.calls.filter((call) => resolveCallTarget(analysis, call) === fn);
  const mappedArguments: ArgSegmentInfo[] = [];
  const mappedValues: (SyntaxNode | null)[] = [];
  for (const call of calls) {
    const argList = argListForCall(call);
    if (!argList) continue;
    const segments = parseArgList(analysis, argList);
    if (segments.some((segment) => segment.starred || segment.walrus || segment.generator)) return null;
    const implicit = implicitReceiverCount(analysis, call, fn);
    let positional = 0;
    let targetSegment: ArgSegmentInfo | null = null;
    for (const segment of segments) {
      if (segment.keywordName !== null) {
        if (segment.keywordName === param.name) {
          if (targetSegment) return null;
          targetSegment = segment;
        }
      } else {
        const effective = positional + implicit;
        if (!param.keywordOnly && param.positionalIndex !== null && effective === param.positionalIndex) {
          if (targetSegment) return null;
          targetSegment = segment;
        }
        positional++;
      }
    }
    if (targetSegment) {
      mappedArguments.push(targetSegment);
      mappedValues.push(targetSegment.valueNode);
    }
  }

  const ctx: BooleanContext = { seen: new Set() };
  let evidence = binding.annotationBool || param.annotationBool;
  if (!evidence) {
    const defaultProven =
      param.defaultFrom === null || (!!param.defaultNode && isBooleanExpr(analysis, param.defaultNode, ctx));
    const writesProven = binding.writes.every(
      (write) => write.annotationBool || (!!write.rhsNode && isBooleanExpr(analysis, write.rhsNode, ctx)),
    );
    const argumentsProven = mappedValues.every((value) => !!value && isBooleanExpr(analysis, value, ctx));
    const typedSource = param.defaultFrom !== null || binding.writes.length > 0 || mappedArguments.length > 0;
    evidence = typedSource && defaultProven && writesProven && argumentsProven;
  }
  if (!evidence) return null;
  if (hasUnsupportedNonCallReference(analysis, fn)) return refuse(planCtx, "function-value");
  if (fn.classNode) {
    if (hasDottedDecoratorTarget(analysis, fn.name, fn.classNode)) return refuse(planCtx, "decorator-member");
    if (hasUnresolvedMemberUses(analysis, fn.name, fn.classNode)) return refuse(planCtx, "unresolved-member");
    if (fn.name === "__init__" && hasUnresolvedSubclassConstructorCalls(analysis, fn.classNode)) {
      return refuse(planCtx, "unresolved-member");
    }
  }

  const ranges: Range[] = [];
  if (param.defaultFrom !== null && param.defaultTo !== null) {
    ranges.push({ from: param.defaultFrom, to: param.defaultTo });
  }
  for (const write of binding.writes) ranges.push({ from: write.rhsFrom, to: write.rhsTo });
  for (const segment of mappedArguments) ranges.push({ from: segment.valueFrom, to: segment.valueTo });
  for (let i = 0; i < ranges.length; i++) {
    if (containsComment(state.sliceDoc(ranges[i]!.from, ranges[i]!.to))) return null;
    for (let j = i + 1; j < ranges.length; j++) if (rangesOverlap(ranges[i]!, ranges[j]!)) return null;
  }
  const strict = needsBool(analysis, occurrences, binding.annotationBool || param.annotationBool);
  const edits: InvertBooleanEdit[] = [];
  for (const range of ranges) {
    const replacement = negateRange(analysis, range, occurrences, strict, planCtx);
    if (replacement === null) return null;
    edits.push({ from: range.from, to: range.to, insert: replacement });
  }
  for (const occurrence of occurrences) {
    if (ranges.some((range) => rangeInside(occurrence, range))) continue;
    if (hasAncestor(occurrence, "DeleteStatement")) return null;
    const occurrenceEdits = negateOccurrenceEdits(analysis, occurrence);
    if (!occurrenceEdits) return null;
    edits.push(...occurrenceEdits);
  }
  return finalizePlan(state, { kind: "parameter", name: binding.name }, edits, sharedFunctionName(analysis, fn));
}

/** Bases and decorators that give a class no constructor made from its annotated attributes. */
const PLAIN_BASE =
  /^(?:object|ABC|ABCMeta|Protocol|Generic|dict|list|set|str|int|Thread)$|(?:Exception|Error|Warning|Enum|TestCase)$/;
const PLAIN_DECORATOR = /^(?:\w+\.)*(?:final|runtime_checkable|total_ordering|unique)$/;

/** Whether `cls` has a base or metaclass from another module, which may make a constructor as pydantic's `BaseModel` does. */
function hasForeignBase(analysis: Analysis, cls: ClassInfo, seen = new Set<string>()): boolean {
  if (seen.has(cls.key)) return false;
  seen.add(cls.key);
  const argList = directChild(cls.node, "ArgList");
  if (!argList) return false;
  return parseArgList(analysis, argList).some((segment) => {
    if (!segment.valueNode || (segment.keywordName !== null && segment.keywordName !== "metaclass")) return false;
    const name = classNameFromBaseNode(analysis, segment.valueNode);
    const base = name ? classByName(analysis, name) : null;
    return base ? hasForeignBase(analysis, base, seen) : !name || !PLAIN_BASE.test(name);
  });
}

/** Whether a constructor nobody wrote (`@dataclass`, `NamedTuple`, pydantic) may take the attribute as an argument. */
function isConstructorField(analysis: Analysis, spec: AttributeSpec): boolean {
  const cls = spec.classNode && classInfoForNode(analysis, spec.classNode);
  const annotated = spec.classBinding?.declarations.some((node) => {
    const type = node.parent?.getChild("TypeDef");
    return !!type && !/\bClassVar\b/.test(tokenText(analysis.state, type));
  });
  if (!cls || !annotated) return false;
  // A constructor of its own takes the field only if it passes arguments on to the generated one.
  const init = cls.methods.find((fn) => fn.name === "__init__")?.body;
  if (init && !/\.__init__\(\s*(?!\)|self\s*\))\S/.test(tokenText(analysis.state, init))) return false;
  return (
    decoratorNames(analysis, cls.node).some((name) => !PLAIN_DECORATOR.test(name)) || hasForeignBase(analysis, cls)
  );
}

function planAttributeTarget(analysis: Analysis, spec: AttributeSpec, planCtx: PlanContext): InvertBooleanPlan | null {
  const state = analysis.state;
  const classBinding = spec.classBinding;
  if (classBinding) {
    if (classBinding.unsupported) return null;
    if (classBinding.writes.some((write) => !write.supported || write.chained || write.tupleRhs)) return null;
  }
  const matchingWrites = analysis.memberWrites.filter((write) => {
    if (write.name !== spec.name) return false;
    return memberWriteMatchesSpec(analysis, write, spec);
  });
  for (const write of matchingWrites) {
    if (!write.supported || write.kind === "update" || write.kind === "unpack" || write.kind === "walrus") return null;
    if (write.kind === "assign" && (write.chained || write.tupleRhs)) return null;
  }
  if (!attributeEvidence(analysis, spec)) return null;
  if (isConstructorField(analysis, spec)) return refuse(planCtx, "constructor-field");
  if (hasDottedDecoratorTarget(analysis, spec.name, spec.classNode)) return refuse(planCtx, "decorator-member");
  if (hasUnresolvedAttributeUses(analysis, spec)) return refuse(planCtx, "unresolved-member");

  const memberOccurrences: SyntaxNode[] = [];
  for (const member of analysis.members) {
    if (!memberMatchesAttribute(analysis, member, spec)) continue;
    const status = memberOccurrenceStatus(analysis, member);
    if (status === "excluded") continue;
    if (status === "unsupported") return null;
    const sameTarget = (write: MemberWrite) =>
      write.targetNode.from === member.from && write.targetNode.to === member.to;
    if (matchingWrites.some(sameTarget)) continue;
    if (matchingWrites.some((write) => write.kind === "annotation" && sameTarget(write))) continue;
    memberOccurrences.push(member);
  }
  const bareOccurrences: SyntaxNode[] = [];
  if (classBinding) {
    const bare = variableOccurrences(analysis, classBinding);
    if (!bare) return null;
    bareOccurrences.push(...bare);
  }
  const occurrences = [...memberOccurrences, ...bareOccurrences].sort((a, b) => a.from - b.from);
  for (let i = 1; i < occurrences.length; i++) {
    if (occurrences[i]!.from === occurrences[i - 1]!.from && occurrences[i]!.to === occurrences[i - 1]!.to) {
      occurrences.splice(i, 1);
      i--;
    }
  }
  for (const occurrence of occurrences) {
    if (hasAncestor(occurrence, "DeleteStatement")) return null;
  }

  const ranges: Range[] = [];
  if (classBinding) {
    for (const write of classBinding.writes) ranges.push({ from: write.rhsFrom, to: write.rhsTo });
  }
  for (const write of matchingWrites) {
    if (write.kind !== "assign" || write.rhsFrom === null || write.rhsTo === null) continue;
    ranges.push({ from: write.rhsFrom, to: write.rhsTo });
  }
  for (let i = 0; i < ranges.length; i++) {
    if (containsComment(state.sliceDoc(ranges[i]!.from, ranges[i]!.to))) return null;
    for (let j = i + 1; j < ranges.length; j++) if (rangesOverlap(ranges[i]!, ranges[j]!)) return null;
  }
  const strict = needsBool(
    analysis,
    occurrences,
    !!classBinding?.annotationBool || matchingWrites.some((write) => write.annotationBool),
  );
  const edits: InvertBooleanEdit[] = [];
  for (const range of ranges) {
    const replacement = negateRange(analysis, range, occurrences, strict, planCtx);
    if (replacement === null) return null;
    edits.push({ from: range.from, to: range.to, insert: replacement });
  }
  for (const occurrence of occurrences) {
    if (ranges.some((range) => rangeInside(occurrence, range))) continue;
    const occurrenceEdits = negateOccurrenceEdits(analysis, occurrence);
    if (!occurrenceEdits) return null;
    edits.push(...occurrenceEdits);
  }
  return finalizePlan(state, { kind: "attribute", name: spec.name }, edits, spec.name);
}

function propertyAccessOccurrences(analysis: Analysis, fn: FunctionInfo): SyntaxNode[] | null {
  const state = analysis.state;
  const out: SyntaxNode[] = [];
  for (const member of analysis.members) {
    if (memberName(state, member) !== fn.name) continue;
    const resolved = resolveMemberFunction(analysis, member);
    if (resolved !== fn) {
      if (!resolved && fn.classNode && memberReceiverCouldBelong(analysis, member, fn.classNode)) return null;
      continue;
    }
    const status = memberOccurrenceStatus(analysis, member);
    if (status === "excluded") continue;
    if (status === "unsupported") return null;
    const parent = member.parent;
    if (parent?.name === "CallExpression") {
      const callee = callCallee(parent);
      if (callee && callee.from === member.from && callee.to === member.to) continue;
    }
    out.push(member);
  }
  out.sort((a, b) => a.from - b.from);
  return out;
}

/** Whether `ref` to a function only reads its name or docs, or sets an attribute on it (`f.short_description = "…"`). */
function onlyDescribes(analysis: Analysis, ref: SyntaxNode): boolean {
  const member = ref.parent;
  if (member?.name !== "MemberExpression" || member.firstChild?.from !== ref.from || member.firstChild.to !== ref.to)
    return false;
  return (
    /^__(?:name|qualname|doc|module)__$/.test(memberName(analysis.state, member)) ||
    (member.parent?.name === "AssignStatement" && isInAssignTarget(analysis, member))
  );
}

function hasUnsupportedNonCallReference(analysis: Analysis, fn: FunctionInfo): boolean {
  const state = analysis.state;
  if (fn.classNode && hasDottedDecoratorTarget(analysis, fn.name, fn.classNode)) return true;
  for (const node of analysis.variableNames) {
    if (node.from === fn.nameNode.from && node.to === fn.nameNode.to) continue;
    if (state.sliceDoc(node.from, node.to) !== fn.name) continue;
    const status = variableOccurrenceStatus(analysis, node);
    if (status === "excluded") continue;
    // A decorator target is evaluated as a decorator, not called directly; treat it as a reference.
    if (status === "unsupported" && !hasAncestor(node, "Decorator")) continue;
    const parent = node.parent;
    if (parent?.name === "CallExpression") {
      const callee = callCallee(parent);
      if (callee && callee.from === node.from && callee.to === node.to) {
        if (resolveBareFunction(analysis, node) === fn) continue;
      }
    }
    if (onlyDescribes(analysis, node)) continue;
    const binding = lookupBinding(analysis, node, fn.name);
    if (binding?.functionNode && key(binding.functionNode) === fn.key) return true;
  }
  if (fn.classNode) {
    for (const member of analysis.members) {
      if (memberName(state, member) !== fn.name) continue;
      if (resolveMemberFunction(analysis, member) !== fn) continue;
      const parent = member.parent;
      if (parent?.name === "CallExpression") {
        const callee = callCallee(parent);
        if (callee && callee.from === member.from && callee.to === member.to) continue;
      }
      if (onlyDescribes(analysis, member)) continue;
      return true;
    }
  }
  return false;
}

function planFunctionTarget(analysis: Analysis, fn: FunctionInfo, planCtx: PlanContext): InvertBooleanPlan | null {
  const state = analysis.state;
  if (!functionHasBooleanEvidence(analysis, fn)) return null;
  const property = isPropertyFunction(fn);
  if (property && functionHasSetter(analysis, fn)) return null;
  if (fn.classNode) {
    if (hasDottedDecoratorTarget(analysis, fn.name, fn.classNode)) return refuse(planCtx, "decorator-member");
    if (hasUnresolvedMemberUses(analysis, fn.name, fn.classNode)) return refuse(planCtx, "unresolved-member");
  }
  if (!property && hasUnsupportedNonCallReference(analysis, fn)) return refuse(planCtx, "function-value");
  // The `None` returned at the end is false before and after, so it would change sides.
  if (fn.body && fallsThrough(state, fn.body)) return refuse(planCtx, "none-value");

  let occurrences: SyntaxNode[];
  if (property) {
    const accesses = propertyAccessOccurrences(analysis, fn);
    if (!accesses) return null;
    occurrences = accesses;
  } else {
    const calls = analysis.calls.filter((call) => resolveCallTarget(analysis, call) === fn);
    occurrences = [];
    for (const call of calls) {
      if (fn.isAsync) {
        const lifted = liftAwaited(analysis, call);
        if (lifted.name !== "AwaitExpression") return null;
        occurrences.push(lifted);
      } else {
        occurrences.push(call);
      }
    }
    occurrences.sort((a, b) => a.from - b.from);
  }

  const returns = functionReturns(analysis, fn);
  const strict = needsBool(analysis, occurrences, fn.returnAnnotationBool);
  const consumed: Range[] = [];
  const edits: InvertBooleanEdit[] = [];
  for (const ret of returns) {
    const parsed = parseReturnValue(analysis, ret);
    if (parsed.nodes.length !== 1) return null;
    if (parsed.token) {
      const inner = trimRange(state, parsed.token.to, ret.to);
      if (inner) {
        const segments = splitTopLevel(state, inner.from, inner.to);
        if (segments.some((segment) => state.sliceDoc(segment.from, segment.to).trim().startsWith("*"))) {
          return null;
        }
      }
    }
    const raw = state.sliceDoc(parsed.from, parsed.to);
    if (containsComment(raw)) return null;
    const replacement = negateRange(analysis, { from: parsed.from, to: parsed.to }, occurrences, strict, planCtx);
    if (replacement === null) return null;
    consumed.push({ from: parsed.from, to: parsed.to });
    edits.push({ from: parsed.from, to: parsed.to, insert: replacement });
  }
  for (let i = 0; i < consumed.length; i++) {
    for (let j = i + 1; j < consumed.length; j++) if (rangesOverlap(consumed[i]!, consumed[j]!)) return null;
  }
  for (const occurrence of occurrences) {
    if (consumed.some((range) => rangeInside(occurrence, range))) continue;
    if (hasAncestor(occurrence, "DeleteStatement")) return null;
    const occurrenceEdits = negateOccurrenceEdits(analysis, occurrence);
    if (!occurrenceEdits) return null;
    edits.push(...occurrenceEdits);
  }
  return finalizePlan(
    state,
    { kind: fn.classNode ? "method" : "function", name: fn.name },
    edits,
    sharedFunctionName(analysis, fn),
  );
}

function planTarget(analysis: Analysis, spec: TargetSpec, planCtx: PlanContext): InvertBooleanPlan | null {
  switch (spec.kind) {
    case "variable":
      return planVariableTarget(analysis, spec.binding, planCtx);
    case "parameter":
      return planParameterTarget(analysis, spec, planCtx);
    case "attribute":
      return planAttributeTarget(analysis, spec.attr, planCtx);
    case "function":
    case "method":
      return planFunctionTarget(analysis, spec.fn, planCtx);
  }
}

function resolveVariableCandidate(analysis: Analysis, node: SyntaxNode): TargetSpec[] {
  const state = analysis.state;
  const name = state.sliceDoc(node.from, node.to);
  const binding = lookupBinding(analysis, node, name);
  const out: TargetSpec[] = [];
  if (binding && !binding.unsupported) {
    if (binding.kind === "parameter" && binding.param) {
      const owner = ownerScopeOf(node);
      const fn = owner ? functionInfoForNode(analysis, owner) : null;
      if (fn) out.push({ kind: "parameter", binding, fn, param: binding.param });
    } else if (binding.kind === "variable") {
      out.push({ kind: "variable", binding });
    } else if (binding.kind === "attribute" && binding.scopeNode.name === "ClassDefinition") {
      out.push({ kind: "attribute", attr: attributeFromBinding(binding) });
    } else if (binding.kind === "other" && binding.functionNode) {
      const fn = functionInfoForNode(analysis, binding.functionNode);
      if (fn) out.push({ kind: fn.classNode ? "method" : "function", fn });
    }
  }
  return out;
}

function resolveMemberCandidate(analysis: Analysis, node: SyntaxNode): TargetSpec[] {
  const state = analysis.state;
  const parts = memberParts(state, node);
  if (!parts) return [];
  const out: TargetSpec[] = [];
  const fn = resolveMemberFunction(analysis, node);
  if (fn) out.push({ kind: "method", fn });
  const attr = attributeFromMember(analysis, node);
  if (attr) out.push({ kind: "attribute", attr });
  return out;
}

function resolveBooleanCandidate(analysis: Analysis, node: SyntaxNode): TargetSpec[] {
  return booleanContextTargets(analysis, node);
}

function attributeCandidateId(attr: AttributeSpec): string {
  const classKey = attr.classNode ? key(attr.classNode) : "";
  return `attribute:${attr.name}:${classKey}:${attr.receiverKey ?? ""}:${attr.receiverText ?? ""}`;
}

function targetCandidatesAt(analysis: Analysis, from: number, to: number): TargetSpec[] {
  const out: TargetSpec[] = [];
  const seenCandidateIds = new Set<string>();
  const pushUnique = (spec: TargetSpec) => {
    let id: string;
    switch (spec.kind) {
      case "function":
      case "method":
        id = `${spec.kind}:${spec.fn.key}`;
        break;
      case "parameter":
        id = `parameter:${spec.binding.key}`;
        break;
      case "variable":
        id = `variable:${spec.binding.key}`;
        break;
      case "attribute":
        id = attributeCandidateId(spec.attr);
        break;
    }
    if (!seenCandidateIds.has(id)) {
      seenCandidateIds.add(id);
      out.push(spec);
    }
  };
  const tokens: { node: SyntaxNode; kind: "variable" | "property" | "boolean" }[] = [];
  const collect = (list: SyntaxNode[], kind: "variable" | "property" | "boolean") => {
    for (const node of list) {
      if (node.to < from || node.from > to) continue;
      if (from === to && !(node.from <= from && from <= node.to)) continue;
      tokens.push({ node, kind });
    }
  };
  collect(analysis.variableNames, "variable");
  collect(analysis.propertyNames, "property");
  collect(analysis.booleans, "boolean");
  tokens.sort((a, b) => a.node.from - b.node.from || a.node.to - b.node.to);
  let sawValueToken = false;
  for (const token of tokens) {
    if (token.kind === "boolean") {
      for (const spec of resolveBooleanCandidate(analysis, token.node)) pushUnique(spec);
      continue;
    }
    if (token.kind === "property") {
      for (const member of analysis.members) {
        const parts = memberParts(analysis.state, member);
        if (parts && parts.propertyNode.from <= token.node.from && token.node.to <= parts.propertyNode.to) {
          for (const spec of resolveMemberCandidate(analysis, member)) pushUnique(spec);
        }
      }
      continue;
    }
    if (token.kind === "variable") {
      if (variableOccurrenceStatus(analysis, token.node) === "value") {
        sawValueToken = true;
        for (const spec of resolveVariableCandidate(analysis, token.node)) pushUnique(spec);
      }
      for (const member of analysis.members) {
        const parts = memberParts(analysis.state, member);
        if (parts && parts.receiver.from === token.node.from && parts.receiver.to === token.node.to) {
          for (const spec of resolveMemberCandidate(analysis, member)) pushUnique(spec);
        }
      }
      for (const spec of resolveBooleanCandidate(analysis, token.node)) pushUnique(spec);
    }
  }
  if (!out.length) {
    if (from === to) {
      if (!sawValueToken) {
        for (const spec of broadCandidatesAt(analysis, from)) pushUnique(spec);
      }
    } else {
      for (const spec of selectionCandidates(analysis, from, to)) pushUnique(spec);
    }
  }
  return out;
}

function paramDeclarationRange(param: ParamInfo): Range {
  return { from: param.declarationFrom, to: param.defaultTo ?? param.typeDef?.to ?? param.nameNode.to };
}

function positionInParamDeclaration(param: ParamInfo, pos: number): boolean {
  const declaration = paramDeclarationRange(param);
  return pos >= declaration.from && pos <= declaration.to;
}

/**
 * Targets whose declaration, call or write overlaps a selected range. The token scan above
 * handles ordinary names and expressions; this adds declarations and assignments whose target
 * name is not a value token (or whose right-hand side is not a boolean expression).
 */
function selectionCandidates(analysis: Analysis, from: number, to: number): TargetSpec[] {
  const out: TargetSpec[] = [];
  const overlaps = (range: Range) => range.from < to && range.to > from;
  for (const fn of analysis.functions) {
    for (const param of fn.params) {
      if (overlaps(paramDeclarationRange(param))) {
        const binding = bindingOf(scopeInfoForNode(analysis, fn.node), param.name);
        if (binding) out.push({ kind: "parameter", binding, fn, param });
      }
    }
  }
  for (const fn of analysis.functions) {
    const headerEnd = fn.body?.from ?? fn.node.to;
    const selectionOnParam = fn.params.some((param) => overlaps(paramDeclarationRange(param)));
    const selectionOnName = overlaps({ from: fn.nameNode.from, to: fn.nameNode.to });
    if (!(selectionOnParam && !selectionOnName) && overlaps({ from: fn.node.from, to: headerEnd })) {
      out.push({ kind: fn.classNode ? "method" : "function", fn });
    }
  }
  for (const assign of analysis.assignments.values()) {
    if (overlaps({ from: assign.statement.from, to: assign.statement.to })) {
      out.push(...targetSpecsFromAssign(analysis, assign));
    }
  }
  for (const call of analysis.calls) {
    if (!overlaps({ from: call.from, to: call.to })) continue;
    const fn = resolveCallTarget(analysis, call);
    if (fn) out.push({ kind: fn.classNode ? "method" : "function", fn });
  }
  for (const member of analysis.members) {
    if (!overlaps({ from: member.from, to: member.to })) continue;
    const fn = resolveMemberFunction(analysis, member);
    if (fn) out.push({ kind: "method", fn });
    const attr = attributeFromMember(analysis, member);
    if (attr) out.push({ kind: "attribute", attr });
  }
  return out;
}

function broadCandidatesAt(analysis: Analysis, pos: number): TargetSpec[] {
  const out: TargetSpec[] = [];
  const inside = (node: SyntaxNode) => node.from <= pos && pos <= node.to;
  // Parameter declarations in headers come before the enclosing function itself.
  for (const fn of analysis.functions) {
    for (const param of fn.params) {
      const inParam =
        inside(param.nameNode) ||
        (!!param.typeDef && inside(param.typeDef)) ||
        (param.defaultFrom !== null && param.defaultTo !== null && pos >= param.defaultFrom && pos <= param.defaultTo);
      if (inParam) {
        const binding = bindingOf(scopeInfoForNode(analysis, fn.node), param.name);
        if (binding) out.push({ kind: "parameter", binding, fn, param });
      }
    }
  }
  for (const fn of analysis.functions) {
    const inParamDeclaration = fn.params.some((param) => positionInParamDeclaration(param, pos));
    if (!inParamDeclaration && inside(fn.node) && fn.body && pos < fn.body.from) {
      out.push({ kind: fn.classNode ? "method" : "function", fn });
    }
  }
  for (const call of analysis.calls) {
    if (!inside(call)) continue;
    const callee = callCallee(call);
    if (!callee || !inside(callee)) continue;
    const fn = resolveCallTarget(analysis, call);
    if (fn) out.push({ kind: fn.classNode ? "method" : "function", fn });
  }
  for (const assign of analysis.assignments.values()) {
    if (!inside(assign.statement)) continue;
    for (const spec of targetSpecsFromAssign(analysis, assign)) out.push(spec);
  }
  for (const member of analysis.members) {
    if (!inside(member)) continue;
    const fn = resolveMemberFunction(analysis, member);
    if (fn) out.push({ kind: "method", fn });
    const attr = attributeFromMember(analysis, member);
    if (attr) out.push({ kind: "attribute", attr });
  }
  return out;
}

function invertBooleanOutcome(
  state: EditorState,
  tree: Tree,
  from?: number,
  to?: number,
): { plan: InvertBooleanPlan | null; refusal: InvertBooleanRefusal | null } {
  const selection = state.selection.main;
  const start = from ?? selection.from;
  const end = to ?? selection.to;
  const analysis = analyze(state, tree);
  const candidates = targetCandidatesAt(analysis, Math.min(start, end), Math.max(start, end));
  let refusal: InvertBooleanRefusal | null = null;
  for (const spec of candidates) {
    const planCtx: PlanContext = { refusal: null };
    const plan = planTarget(analysis, spec, planCtx);
    if (plan) return { plan, refusal: null };
    if (refusal === null && planCtx.refusal !== null) refusal = planCtx.refusal;
  }
  return { plan: null, refusal };
}

/** Resolves the boolean target and edits for the caret/selection in `state`. Pure. */
export function invertBooleanPlan(state: EditorState, from?: number, to?: number): InvertBooleanPlan | null {
  return invertBooleanOutcome(state, quickTree(state), from, to).plan;
}

function refusalText(refusal: InvertBooleanRefusal): string {
  switch (refusal) {
    case "decorator-member":
      return tx("A decorator target may refer to this boolean");
    case "unresolved-member":
      return tx("A use through an unresolved receiver may refer to this boolean");
    case "none-value":
      return tx("The value can also be None");
    case "constructor-field":
      return tx("A generated constructor may take this attribute as an argument");
    case "function-value":
      return tx("The function is also used without a call");
  }
}

function pythonContext(ctx: NonNullable<ReturnType<typeof docOf>>): boolean {
  return ctx.language === "python" || ctx.uiMode === "Python";
}

/** Whether Invert Boolean can run at the current caret/selection. */
export function canInvertBoolean(view: EditorView): boolean {
  const ctx = docOf(view);
  if (!ctx || ctx.readOnly || view.state.readOnly || !pythonContext(ctx)) return false;
  return invertBooleanPlan(view.state) !== null;
}

/** How many other Python files of the project mention `name`; null when they could not be searched. */
async function otherFilesNaming(name: string, path: string): Promise<number | null> {
  const files = new Set<string>();
  const query: SearchQuery = {
    pattern: name,
    isRegex: false,
    caseSensitive: true,
    wholeWord: true,
    include: ["*.py", "*.pyi", "*.ipynb"],
    exclude: [],
    scope: { kind: "project" },
    maxMatches: 10_000,
    skipLargeFiles: true,
  };
  const summary = await streamSearch(nextRequestId(), query, (file) => {
    const other = String(file.path);
    if (!samePath(other, path)) files.add(other);
  }).catch(() => null);
  return summary || files.size ? files.size : null;
}

/** Asks before inverting a name other files may use, since only this file is rewritten. */
async function confirmOtherFiles(name: string, path: string): Promise<boolean> {
  if (!useProject.getState().project) return true;
  const count = await otherFilesNaming(name, path);
  if (count === 0) return true;
  return confirm({
    title: tx("Invert Boolean"),
    message:
      count === null
        ? tx`Other files could not be searched for '${name}'. Only the current file is updated.`
        : tx`'${name}' also occurs in ${count} other files. Only the current file is updated, so check those uses yourself.`,
    ok: tx("Refactor"),
    icon: "warning",
  });
}

/** Refactor → Invert Boolean…: transforms the boolean target at the caret or selection. */
export async function invertBoolean(view: EditorView): Promise<void> {
  const ctx = docOf(view);
  if (!ctx) return;
  if (ctx.readOnly || view.state.readOnly) {
    showHint(view, cannotPerform("The file is read-only"));
    return;
  }
  if (!pythonContext(ctx)) {
    const lang = await languageName(ctx.language);
    showHint(view, cannotPerform(tx`Invert Boolean is not supported for ${lang}`));
    return;
  }
  const { doc } = view.state;
  const { from, to } = view.state.selection.main;
  const tree = await wholeTree(view);
  if (!tree || doc !== view.state.doc) {
    showHint(view, cannotPerform("The file changed meanwhile"));
    return;
  }
  const outcome = invertBooleanOutcome(view.state, tree, from, to);
  const plan = outcome.plan;
  if (!plan) {
    const selection = from !== to;
    const reason = outcome.refusal ? refusalText(outcome.refusal) : tx(refactoring("invertBoolean").reason(selection));
    showHint(view, cannotPerform(reason));
    return;
  }
  if (plan.sharedName && !(await confirmOtherFiles(plan.sharedName, ctx.path))) return;
  if (doc !== view.state.doc) {
    showHint(view, cannotPerform("The file changed meanwhile"));
    return;
  }
  view.dispatch({
    changes: plan.edits,
    userEvent: "refactor.invertBoolean",
    scrollIntoView: true,
  });
}
