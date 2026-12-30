/**
 * Inline Variable (Python, client-side): finds a local or module-level variable at the caret or
 * selection, then replaces every reference after its single top-level `name = expression`
 * definition with the initializer, parenthesising by Python precedence and removing the
 * definition line (moving a trailing end-of-line comment above where it was).
 *
 * The planner works on the Lezer Python syntax tree alone (no language server). It refuses with
 * IDEA-style reasons when the variable has no uses, is reassigned or defined in a branch, is
 * captured by a nested function/lambda/comprehension or class body, when the initializer reads
 * something that is assigned before a use, or when the initializer or a use cannot be rewritten
 * safely (multi-line or shared-line definitions, comments, unsupported assignment shapes, unsafe
 * f-strings, decorators or other unsupported contexts). Targets owned
 * by another refactoring (functions, classes, parameters, imports, class attributes, ...) return
 * `false` so the language server or companion-server prompt still handles them.
 */
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { docOf } from "@/editor/lsp/lsp";
import { showHint } from "@/editor/lsp/hint";
import { tx } from "@/platform/i18n";
import { nextRequestId, type SearchQuery } from "@/platform/ipc";
import { samePath, useProject } from "@/platform/project";
import { streamSearch } from "@/platform/textSearch";
import { cannotPerform, refactoring } from "./catalog";
import { languageName } from "./query";

export interface PythonInlineEdit {
  from: number;
  to: number;
  insert: string;
}

export interface PythonInlinePlan {
  name: string;
  /** Where the definition lives; module-level variables are checked for uses in other files. */
  scope: "module" | "function";
  definition: { from: number; to: number };
  edits: PythonInlineEdit[];
  /** Caret position after applying `edits` (start of the first inlined use). */
  caret: number;
  /** Number of references replaced. */
  uses: number;
}

type PythonInlineRefusal =
  | "never-used"
  | "reassigned"
  | "branch-definition"
  | "multiple-definitions"
  | "unsupported-assignment"
  | "multiline"
  | "comment"
  | "shared-line"
  | "nested-capture"
  | "class-body"
  | "use-before-definition"
  | "self-reference"
  | "f-string"
  | "unsupported-context"
  | "initializer-updated";

interface PythonInlineOutcome {
  plan: PythonInlinePlan | null;
  refusal: PythonInlineRefusal | null;
  /** True when this fallback owns the symbol at the caret (a variable, or a variable it refuses). */
  owned: boolean;
}

type ScopeKind = "module" | "function" | "class" | "lambda" | "comprehension";

interface ScopeInfo {
  key: string;
  node: SyntaxNode;
  kind: ScopeKind;
}

type BindingKind =
  | "simple-assignment"
  | "annotated-only"
  | "tuple-assignment"
  | "chained-assignment"
  | "augmented"
  | "walrus"
  | "delete"
  | "parameter"
  | "function"
  | "class"
  | "type-alias"
  | "import"
  | "for-target"
  | "with-target"
  | "match-target"
  | "global"
  | "nonlocal";

interface BindingEvent {
  kind: BindingKind;
  name: string;
  node: SyntaxNode;
  statement: SyntaxNode;
  scopeKey: string;
}

interface CompClause {
  kind: "for" | "if";
  start: number;
  end: number;
  targets: string[];
  targetNodes: SyntaxNode[];
}

interface CompInfo {
  node: SyntaxNode;
  elementFrom: number;
  elementTo: number;
  closeFrom: number;
  clauses: CompClause[];
  allTargets: Set<string>;
  dict: boolean;
  /** The iterable of the first `for`, which is evaluated outside the comprehension. */
  outerFrom: number;
  outerTo: number;
}

type AssignKind = "simple" | "annotated-only" | "tuple-assignment" | "chained-assignment" | "unsupported";

interface ParsedAssign {
  statement: SyntaxNode;
  assignOps: SyntaxNode[];
  /** Target variable nodes of the first (or only) target list. */
  targets: SyntaxNode[];
  /** Variable targets per `=`-separated target segment (first segment for simple/tuple). */
  segmentTargets: SyntaxNode[][];
  /** The direct child target node when the assignment is a single simple name. */
  simpleTarget: SyntaxNode | null;
  typeDef: SyntaxNode | null;
  rhsNodes: SyntaxNode[];
  rhsFrom: number | null;
  rhsTo: number | null;
  kind: AssignKind;
}

interface DefinitionInfo {
  statement: SyntaxNode;
  targetNode: SyntaxNode;
  rhsFrom: number;
  rhsTo: number;
  rhsText: string;
  rhsPrecedence: number;
  rhsIsNumber: boolean;
  trailingComment: string;
}

interface InlineAnalysis {
  state: EditorState;
  tree: Tree;
  scopes: Map<string, ScopeInfo>;
  scopeEvents: Map<string, Map<string, BindingEvent[]>>;
  bindingsByNode: Map<string, BindingEvent>;
  bindingTargetKeys: Set<string>;
  typeParamNodeKeys: Set<string>;
  typeParamsByContainer: Map<string, Set<string>>;
  variableNames: SyntaxNode[];
  comps: Map<string, CompInfo>;
  assignments: Map<string, ParsedAssign>;
}

const COMPREHENSION_NAMES = new Set([
  "ComprehensionExpression",
  "ArrayComprehensionExpression",
  "DictionaryComprehensionExpression",
  "SetComprehensionExpression",
]);
const BINARY_OPERATOR_NAMES = new Set(["ArithOp", "BitOp", "CompareOp", "and", "or", "is", "not", "in"]);
const NON_VARIABLE_KINDS: ReadonlySet<BindingKind> = new Set([
  "parameter",
  "function",
  "class",
  "type-alias",
  "import",
  "global",
  "nonlocal",
]);

const PREC_LOW = 0;
const PREC_NAMED = 1;
const PREC_LAMBDA = 2;
const PREC_COND = 3;
const PREC_OR = 4;
const PREC_AND = 5;
const PREC_NOT = 6;
const PREC_COMPARE = 7;
const PREC_BOR = 8;
const PREC_BXOR = 9;
const PREC_BAND = 10;
const PREC_SHIFT = 11;
const PREC_ADD = 12;
const PREC_MUL = 13;
const PREC_UNARY = 14;
const PREC_POWER = 15;
const PREC_AWAIT = 16;
const PREC_PRIMARY = 17;
const PREC_ATOM = 18;

const PARSE_BUDGET_MS = 50;

const UNOWNED: PythonInlineOutcome = { plan: null, refusal: null, owned: false };

// ---------------------------------------------------------------------------
// Basic syntax-tree helpers

function key(node: SyntaxNode): string {
  return `${node.name}:${node.from}:${node.to}`;
}

function directChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function tokenText(state: EditorState, node: SyntaxNode): string {
  return state.sliceDoc(node.from, node.to).trim();
}

function isToken(state: EditorState, node: SyntaxNode, word: string): boolean {
  return node.name === word || tokenText(state, node) === word;
}

function hasAncestor(node: SyntaxNode, name: string): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === name) return true;
  }
  return false;
}

function containsNode(node: SyntaxNode, name: RegExp): boolean {
  return name.test(node.name) || directChildren(node).some((child) => containsNode(child, name));
}

function containsSyntaxError(node: SyntaxNode): boolean {
  if (node.type.isError || node.name.startsWith("⚠")) return true;
  for (const child of directChildren(node)) {
    if (containsSyntaxError(child)) return true;
  }
  return false;
}

function hasSyntaxError(node: SyntaxNode): boolean {
  for (let cur: SyntaxNode | null = node; cur; cur = cur.parent) {
    if (cur.type.isError || cur.name.startsWith("⚠")) return true;
  }
  return false;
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

function pythonContext(ctx: NonNullable<ReturnType<typeof docOf>>): boolean {
  return ctx.language === "python" || ctx.uiMode === "Python";
}

// ---------------------------------------------------------------------------
// Scopes and comprehensions

/** The argument list of `sum(v for v in a)` holds the clauses itself, without a node for the generator. */
function isComprehension(node: SyntaxNode): boolean {
  return COMPREHENSION_NAMES.has(node.name) || (node.name === "ArgList" && !!node.getChild("for"));
}

function inComprehension(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) if (isComprehension(parent)) return true;
  return false;
}

function isScopeNode(node: SyntaxNode): boolean {
  return (
    node.name === "Script" ||
    node.name === "FunctionDefinition" ||
    node.name === "ClassDefinition" ||
    node.name === "LambdaExpression" ||
    isComprehension(node)
  );
}

function scopeKindFor(node: SyntaxNode): ScopeKind {
  switch (node.name) {
    case "FunctionDefinition":
      return "function";
    case "ClassDefinition":
      return "class";
    case "LambdaExpression":
      return "lambda";
    case "Script":
      return "module";
    default:
      return "comprehension";
  }
}

/**
 * Scopes enclosing `node`, innermost first. Function/class/lambda scopes only contain their
 * body: defaults, annotations and decorators are evaluated in the enclosing scope. So is the
 * iterable of a comprehension's first `for`.
 */
function scopeChainOf(analysis: InlineAnalysis, node: SyntaxNode): ScopeInfo[] {
  const out: ScopeInfo[] = [];
  let child: SyntaxNode = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (!isScopeNode(parent)) continue;
    let active = true;
    if (parent.name === "FunctionDefinition" || parent.name === "ClassDefinition") {
      active = child.name === "Body";
    } else if (parent.name === "LambdaExpression") {
      active = child.name !== "ParamList";
    } else {
      const info = analysis.comps.get(key(parent));
      active = !info || node.from < info.outerFrom || node.to > info.outerTo;
    }
    if (!active) continue;
    const info = analysis.scopes.get(key(parent));
    if (info) out.push(info);
  }
  if (!out.length || out[out.length - 1]!.kind !== "module") {
    const root = analysis.scopes.get(key(analysis.tree.topNode));
    if (root && !out.some((scope) => scope.key === root.key)) out.push(root);
  }
  return out;
}

function isOpenDelimiter(state: EditorState, node: SyntaxNode): boolean {
  const text = tokenText(state, node);
  return text === "[" || text === "(" || text === "{";
}

function isCloseDelimiter(state: EditorState, node: SyntaxNode): boolean {
  const text = tokenText(state, node);
  return text === "]" || text === ")" || text === "}";
}

/** Variable targets inside an assignment/for/with target position (never attribute receivers). */
function collectTargetVars(node: SyntaxNode, out: SyntaxNode[]): void {
  if (node.name === "VariableName") {
    out.push(node);
    return;
  }
  if (node.name === "ParenthesizedExpression" || node.name === "TupleExpression" || node.name === "ArrayExpression") {
    for (const child of directChildren(node)) collectTargetVars(child, out);
  }
}

function parseComprehension(state: EditorState, node: SyntaxNode): CompInfo {
  const children = directChildren(node);
  let startIdx = 0;
  let endIdx = children.length - 1;
  if (children[startIdx] && isOpenDelimiter(state, children[startIdx]!)) startIdx++;
  let closeFrom = node.to;
  if (endIdx >= 0 && children[endIdx] && isCloseDelimiter(state, children[endIdx]!)) {
    closeFrom = children[endIdx]!.from;
    endIdx--;
  }
  const openEnd = startIdx > 0 ? children[0]!.to : node.from;
  const clauses: CompClause[] = [];
  let outerFrom = closeFrom;
  let pending: CompClause | null = null;
  for (let i = startIdx; i <= endIdx; i++) {
    const child = children[i]!;
    if (isToken(state, child, "for")) {
      if (pending) {
        pending.end = child.from;
        clauses.push(pending);
        pending = null;
      }
      let inIdx = -1;
      for (let j = i + 1; j <= endIdx; j++) {
        const probe = children[j]!;
        if (isToken(state, probe, "in")) {
          inIdx = j;
          break;
        }
        if (isToken(state, probe, "for") || isToken(state, probe, "if")) break;
      }
      const targetEnd = inIdx >= 0 ? inIdx : endIdx + 1;
      const targetNodes: SyntaxNode[] = [];
      for (let j = i + 1; j < targetEnd && j <= endIdx; j++) collectTargetVars(children[j]!, targetNodes);
      pending = {
        kind: "for",
        start: child.from,
        end: closeFrom,
        targets: targetNodes.map((target) => state.sliceDoc(target.from, target.to)),
        targetNodes,
      };
      if (inIdx >= 0) {
        i = inIdx;
        if (!clauses.length) outerFrom = children[inIdx]!.to;
      }
    } else if (isToken(state, child, "if")) {
      if (pending) {
        pending.end = child.from;
        clauses.push(pending);
        pending = null;
      }
      pending = { kind: "if", start: child.from, end: closeFrom, targets: [], targetNodes: [] };
    }
  }
  if (pending) clauses.push(pending);
  const firstClauseStart = clauses.length ? clauses[0]!.start : closeFrom;
  const allTargets = new Set<string>();
  for (const clause of clauses) for (const target of clause.targets) allTargets.add(target);
  return {
    node,
    elementFrom: openEnd,
    elementTo: firstClauseStart,
    closeFrom,
    clauses,
    allTargets,
    dict: node.name === "DictionaryComprehensionExpression",
    outerFrom,
    outerTo: clauses[0]?.end ?? closeFrom,
  };
}

/** For-clause targets visible at `pos`; the element sees all, a clause only earlier ones. */
function comprehensionVisibleAt(info: CompInfo, pos: number): Set<string> {
  if (pos < info.elementTo) return info.allTargets;
  const visible = new Set<string>();
  for (const clause of info.clauses) {
    if (pos < clause.start) break;
    if (pos < clause.end) return visible;
    if (clause.kind === "for") for (const target of clause.targets) visible.add(target);
  }
  return info.allTargets;
}

// ---------------------------------------------------------------------------
// Assignments, imports, parameters and patterns

function parseAssignStatement(state: EditorState, statement: SyntaxNode): ParsedAssign {
  const children = directChildren(statement);
  const assignOps = children.filter((child) => child.name === "AssignOp" && tokenText(state, child) === "=");
  const typeDef = children.find((child) => child.name === "TypeDef") ?? null;
  if (!assignOps.length) {
    const targets: SyntaxNode[] = [];
    for (const child of children) {
      if (child.name === "TypeDef" || child.name === "Comment") continue;
      collectTargetVars(child, targets);
    }
    return {
      statement,
      assignOps,
      targets,
      segmentTargets: [targets],
      simpleTarget: null,
      typeDef,
      rhsNodes: [],
      rhsFrom: null,
      rhsTo: null,
      kind: typeDef && targets.length ? "annotated-only" : "unsupported",
    };
  }
  const targetSegments: SyntaxNode[][] = [];
  let current: SyntaxNode[] = [];
  let opIndex = 0;
  const rhsNodes: SyntaxNode[] = [];
  for (const child of children) {
    const op = opIndex < assignOps.length ? assignOps[opIndex] : null;
    if (op && child.from === op.from && child.to === op.to) {
      targetSegments.push(current);
      current = [];
      opIndex++;
      continue;
    }
    if (opIndex >= assignOps.length) {
      if (child.name !== "Comment") rhsNodes.push(child);
    } else if (child.name !== "TypeDef" && child.name !== "Comment") {
      current.push(child);
    }
  }
  if (targetSegments.length === 0) targetSegments.push(current);
  const segmentTargets: SyntaxNode[][] = [];
  const targets: SyntaxNode[] = [];
  for (const segment of targetSegments) {
    const vars: SyntaxNode[] = [];
    for (const child of segment) collectTargetVars(child, vars);
    segmentTargets.push(vars);
    targets.push(...vars);
  }
  const firstSegment = targetSegments[0] ?? [];
  const firstTargets = segmentTargets[0] ?? [];
  let kind: AssignKind = "unsupported";
  let simpleTarget: SyntaxNode | null = null;
  if (assignOps.length > 1) {
    kind = "chained-assignment";
  } else if (
    firstSegment.length === 1 &&
    firstSegment[0]!.name === "VariableName" &&
    firstTargets.length === 1 &&
    firstTargets[0] === firstSegment[0]
  ) {
    kind = "simple";
    simpleTarget = firstSegment[0]!;
  } else if (firstTargets.length) {
    kind = "tuple-assignment";
  }
  const rhsFrom = rhsNodes.length ? rhsNodes[0]!.from : null;
  const rhsTo = rhsNodes.length ? rhsNodes[rhsNodes.length - 1]!.to : null;
  return {
    statement,
    assignOps,
    targets,
    segmentTargets,
    simpleTarget,
    typeDef,
    rhsNodes,
    rhsFrom,
    rhsTo,
    kind,
  };
}

function paramNameNodes(state: EditorState, paramList: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  let expectName = true;
  let inAnnotationOrDefault = false;
  for (const child of directChildren(paramList)) {
    const text = tokenText(state, child);
    if (child.name === "VariableName" && expectName && !inAnnotationOrDefault) {
      out.push(child);
      expectName = false;
      continue;
    }
    if (child.name === "TypeDef" || (child.name === "AssignOp" && text === "=")) {
      inAnnotationOrDefault = true;
      continue;
    }
    if (child.name === "," || text === ",") {
      expectName = true;
      inAnnotationOrDefault = false;
      continue;
    }
    // "*" / "**" keep expecting the parameter name; "(" ")" "/" are separators.
  }
  return out;
}

function parseImportBindings(state: EditorState, statement: SyntaxNode): SyntaxNode[] {
  const children = directChildren(statement);
  const importIdx = children.findIndex((child) => isToken(state, child, "import"));
  if (importIdx < 0) return [];
  const fromImport = children.slice(0, importIdx).some((child) => isToken(state, child, "from"));
  const segments: SyntaxNode[][] = [[]];
  for (let i = importIdx + 1; i < children.length; i++) {
    const child = children[i]!;
    if (isToken(state, child, ",")) {
      segments.push([]);
      continue;
    }
    segments[segments.length - 1]!.push(child);
  }
  const bound: SyntaxNode[] = [];
  for (const segment of segments) {
    if (!segment.length) continue;
    const asIdx = segment.findIndex((child) => isToken(state, child, "as"));
    if (asIdx >= 0) {
      const alias = segment.slice(asIdx + 1).find((child) => child.name === "VariableName");
      if (alias) bound.push(alias);
      continue;
    }
    if (fromImport || segment.some((child) => child.name === "VariableName")) {
      const first = segment.find((child) => child.name === "VariableName");
      if (first) bound.push(first);
    }
  }
  return bound;
}

function collectPatternBindingNodes(state: EditorState, node: SyntaxNode, out: SyntaxNode[]): void {
  switch (node.name) {
    case "CapturePattern": {
      for (const child of directChildren(node)) {
        if (child.name === "VariableName" && state.sliceDoc(child.from, child.to) !== "_") out.push(child);
      }
      return;
    }
    case "AsPattern": {
      for (const child of directChildren(node)) {
        if (child.name === "VariableName") out.push(child);
        else if (child.name !== "as") collectPatternBindingNodes(state, child, out);
      }
      return;
    }
    case "ClassPattern": {
      for (const child of directChildren(node)) {
        if (child.name === "VariableName" || child.name === "PropertyName" || child.name === "AssignOp") continue;
        collectPatternBindingNodes(state, child, out);
      }
      return;
    }
    case "KeywordPattern": {
      let skippedName = false;
      for (const child of directChildren(node)) {
        if (child.name === "VariableName" && !skippedName) {
          skippedName = true;
          continue;
        }
        collectPatternBindingNodes(state, child, out);
      }
      return;
    }
    case "LiteralPattern":
    case "MemberExpression":
    case "PropertyName":
    case "Number":
    case "String":
    case "Boolean":
    case "None":
    case "Ellipsis":
      return;
    default: {
      for (const child of directChildren(node)) {
        if (child.name === "VariableName") continue;
        collectPatternBindingNodes(state, child, out);
      }
    }
  }
}

function inMatchPattern(node: SyntaxNode): boolean {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (parent.name === "MatchClause") return child.name !== "Guard" && child.name !== "Body";
  }
  return false;
}

function isKeywordArgName(state: EditorState, node: SyntaxNode): boolean {
  if (node.name !== "VariableName" || node.parent?.name !== "ArgList") return false;
  const next = node.nextSibling;
  return !!next && next.name === "AssignOp" && tokenText(state, next) === "=";
}

function allVariableDescendants(node: SyntaxNode, out: SyntaxNode[]): void {
  if (node.name === "VariableName") {
    out.push(node);
    return;
  }
  for (const child of directChildren(node)) allVariableDescendants(child, out);
}

// ---------------------------------------------------------------------------
// Analysis

function analyze(state: EditorState, tree: Tree): InlineAnalysis {
  const analysis: InlineAnalysis = {
    state,
    tree,
    scopes: new Map(),
    scopeEvents: new Map(),
    bindingsByNode: new Map(),
    bindingTargetKeys: new Set(),
    typeParamNodeKeys: new Set(),
    typeParamsByContainer: new Map(),
    variableNames: [],
    comps: new Map(),
    assignments: new Map(),
  };

  tree.iterate({
    enter: (ref) => {
      const node = ref.node;
      if (isScopeNode(node)) {
        const info: ScopeInfo = { key: key(node), node, kind: scopeKindFor(node) };
        analysis.scopes.set(info.key, info);
      }
      if (node.name === "VariableName") analysis.variableNames.push(node);
      if (isComprehension(node)) analysis.comps.set(key(node), parseComprehension(state, node));
      if (node.name === "AssignStatement") analysis.assignments.set(key(node), parseAssignStatement(state, node));
    },
  });
  const rootScope = analysis.scopes.get(key(tree.topNode));

  const addEvent = (scope: ScopeInfo | undefined, kind: BindingKind, node: SyntaxNode, statement: SyntaxNode): void => {
    if (!scope) return;
    let byName = analysis.scopeEvents.get(scope.key);
    if (!byName) {
      byName = new Map();
      analysis.scopeEvents.set(scope.key, byName);
    }
    const name = state.sliceDoc(node.from, node.to);
    const event: BindingEvent = { kind, name, node, statement, scopeKey: scope.key };
    let list = byName.get(name);
    if (!list) {
      list = [];
      byName.set(name, list);
    }
    list.push(event);
    analysis.bindingTargetKeys.add(key(node));
    analysis.bindingsByNode.set(key(node), event);
  };
  const ownerScopeAt = (node: SyntaxNode): ScopeInfo | undefined => scopeChainOf(analysis, node)[0] ?? rootScope;
  const walrusScopeAt = (node: SyntaxNode): ScopeInfo | undefined =>
    scopeChainOf(analysis, node).find((scope) => scope.kind !== "comprehension") ?? rootScope;

  tree.iterate({
    enter: (ref) => {
      const node = ref.node;
      const comprehension = analysis.comps.get(key(node));
      if (comprehension) {
        const scope = analysis.scopes.get(key(node));
        for (const target of comprehension.clauses.flatMap((clause) => clause.targetNodes)) {
          addEvent(scope, "for-target", target, node);
        }
      }
      switch (node.name) {
        case "ParamList": {
          let owner: SyntaxNode | null = node.parent;
          while (owner && owner.name !== "FunctionDefinition" && owner.name !== "LambdaExpression") {
            owner = owner.parent;
          }
          if (!owner) return;
          const scope = analysis.scopes.get(key(owner));
          const statement = owner;
          for (const param of paramNameNodes(state, node)) addEvent(scope, "parameter", param, statement);
          return;
        }
        case "AssignStatement": {
          const parsed = analysis.assignments.get(key(node));
          if (!parsed) return;
          const scope = ownerScopeAt(node);
          for (const target of parsed.targets) {
            if (parsed.kind === "simple") addEvent(scope, "simple-assignment", target, node);
            else if (parsed.kind === "annotated-only") addEvent(scope, "annotated-only", target, node);
            else if (parsed.kind === "tuple-assignment") addEvent(scope, "tuple-assignment", target, node);
            else if (parsed.kind === "chained-assignment") addEvent(scope, "chained-assignment", target, node);
          }
          return;
        }
        case "UpdateStatement": {
          const children = directChildren(node);
          const op = children.find((child) => child.name === "UpdateOp");
          const scope = ownerScopeAt(node);
          if (!op) return;
          const targets: SyntaxNode[] = [];
          for (const child of children) {
            if (child.from >= op.from) break;
            collectTargetVars(child, targets);
          }
          for (const target of targets) addEvent(scope, "augmented", target, node);
          return;
        }
        case "DeleteStatement": {
          const children = directChildren(node);
          const del = children.findIndex((child) => isToken(state, child, "del"));
          const scope = ownerScopeAt(node);
          if (del < 0) return;
          const targets: SyntaxNode[] = [];
          for (let i = del + 1; i < children.length; i++) collectTargetVars(children[i]!, targets);
          for (const target of targets) addEvent(scope, "delete", target, node);
          return;
        }
        case "ForStatement": {
          const children = directChildren(node);
          const forIdx = children.findIndex((child) => isToken(state, child, "for"));
          if (forIdx < 0) return;
          let inIdx = -1;
          for (let i = forIdx + 1; i < children.length; i++) {
            if (isToken(state, children[i]!, "in")) {
              inIdx = i;
              break;
            }
          }
          if (inIdx < 0) return;
          const scope = ownerScopeAt(node);
          const targets: SyntaxNode[] = [];
          for (let i = forIdx + 1; i < inIdx; i++) collectTargetVars(children[i]!, targets);
          for (const target of targets) addEvent(scope, "for-target", target, node);
          return;
        }
        case "WithStatement": {
          const children = directChildren(node);
          const scope = ownerScopeAt(node);
          for (let i = 0; i < children.length; i++) {
            if (!isToken(state, children[i]!, "as")) continue;
            const targetNode = children[i + 1];
            if (!targetNode) continue;
            const targets: SyntaxNode[] = [];
            collectTargetVars(targetNode, targets);
            for (const target of targets) addEvent(scope, "with-target", target, node);
          }
          return;
        }
        case "TryStatement": {
          const children = directChildren(node);
          const scope = ownerScopeAt(node);
          for (let i = 0; i < children.length; i++) {
            if (!isToken(state, children[i]!, "as")) continue;
            const targetNode = children[i + 1];
            if (!targetNode) continue;
            const targets: SyntaxNode[] = [];
            collectTargetVars(targetNode, targets);
            for (const target of targets) addEvent(scope, "with-target", target, node);
          }
          return;
        }
        case "ImportStatement": {
          const scope = ownerScopeAt(node);
          for (const alias of parseImportBindings(state, node)) addEvent(scope, "import", alias, node);
          return;
        }
        case "ScopeStatement": {
          const children = directChildren(node);
          const kind: BindingKind | null = children.some((child) => isToken(state, child, "global"))
            ? "global"
            : children.some((child) => isToken(state, child, "nonlocal"))
              ? "nonlocal"
              : null;
          if (!kind) return;
          const scope = ownerScopeAt(node);
          for (const child of children) {
            if (child.name !== "VariableName") continue;
            if (kind === "global" && scope?.kind === "module") {
              analysis.bindingTargetKeys.add(key(child));
              continue;
            }
            addEvent(scope, kind, child, node);
          }
          return;
        }
        case "FunctionDefinition": {
          const nameNode = directChildren(node).find((child) => child.name === "VariableName") ?? null;
          if (nameNode) addEvent(ownerScopeAt(nameNode), "function", nameNode, node);
          return;
        }
        case "ClassDefinition": {
          const nameNode = directChildren(node).find((child) => child.name === "VariableName") ?? null;
          if (nameNode) addEvent(ownerScopeAt(nameNode), "class", nameNode, node);
          return;
        }
        case "TypeDefinition": {
          const nameNode = directChildren(node).find((child) => child.name === "VariableName") ?? null;
          if (nameNode) addEvent(ownerScopeAt(nameNode), "type-alias", nameNode, node);
          return;
        }
        case "TypeParamList": {
          const container = node.parent;
          if (
            !container ||
            (container.name !== "FunctionDefinition" &&
              container.name !== "ClassDefinition" &&
              container.name !== "TypeDefinition")
          ) {
            return;
          }
          let names = analysis.typeParamsByContainer.get(key(container));
          if (!names) {
            names = new Set();
            analysis.typeParamsByContainer.set(key(container), names);
          }
          for (const child of directChildren(node)) {
            if (child.name !== "TypeParam") continue;
            const vars: SyntaxNode[] = [];
            allVariableDescendants(child, vars);
            for (const variable of vars) {
              names.add(state.sliceDoc(variable.from, variable.to));
              analysis.typeParamNodeKeys.add(key(variable));
            }
          }
          return;
        }
        case "NamedExpression": {
          const target = directChildren(node).find((child) => child.name === "VariableName");
          if (target) addEvent(walrusScopeAt(node), "walrus", target, node);
          return;
        }
        case "ArgList": {
          const scope = walrusScopeAt(node);
          for (const child of directChildren(node)) {
            if (child.name !== "VariableName") continue;
            const next = child.nextSibling;
            if (next && next.name === "AssignOp" && tokenText(state, next) === ":=") {
              addEvent(scope, "walrus", child, node);
            }
          }
          return;
        }
        case "MatchClause": {
          const children = directChildren(node);
          const scope = ownerScopeAt(node);
          for (const child of children) {
            if (child.name === "case" || child.name === "Guard" || child.name === "Body") continue;
            const bindings: SyntaxNode[] = [];
            collectPatternBindingNodes(state, child, bindings);
            for (const binding of bindings) addEvent(scope, "match-target", binding, node);
          }
        }
      }
    },
  });
  return analysis;
}

// ---------------------------------------------------------------------------
// Name resolution

interface ResolvedName {
  scope: ScopeInfo | null;
  events: BindingEvent[];
  /** Scopes crossed between the occurrence and the binding scope. */
  crossed: ScopeInfo[];
}

function resolveName(analysis: InlineAnalysis, node: SyntaxNode, name: string): ResolvedName {
  const chain = scopeChainOf(analysis, node);
  const crossed: ScopeInfo[] = [];
  for (let i = 0; i < chain.length; i++) {
    const scope = chain[i]!;
    // A class body is only visible to code directly inside it, not to methods or comprehensions.
    if (scope.kind === "class" && i > 0) {
      crossed.push(scope);
      continue;
    }
    const events = analysis.scopeEvents.get(scope.key)?.get(name) ?? [];
    if (scope.kind === "comprehension") {
      const info = analysis.comps.get(scope.key);
      const visible = info ? comprehensionVisibleAt(info, node.from) : new Set<string>();
      if (events.length && visible.has(name)) return { scope, events, crossed };
      crossed.push(scope);
      continue;
    }
    if (!events.length) {
      crossed.push(scope);
      continue;
    }
    if (events.some((event) => event.kind === "global") && scope.kind !== "module") {
      crossed.push(scope);
      continue;
    }
    if (events.some((event) => event.kind === "nonlocal")) {
      crossed.push(scope);
      continue;
    }
    return { scope, events, crossed };
  }
  return { scope: null, events: [], crossed };
}

function isShadowedByTypeParam(analysis: InlineAnalysis, node: SyntaxNode, name: string): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (analysis.typeParamsByContainer.get(key(parent))?.has(name)) return true;
  }
  return false;
}

function isTopLevelStatement(statement: SyntaxNode, scopeNode: SyntaxNode): boolean {
  let container: SyntaxNode | null = statement.parent;
  if (container?.name === "StatementGroup") container = container.parent;
  if (!container) return false;
  if (scopeNode.name === "Script") return key(container) === key(scopeNode);
  if (scopeNode.name === "FunctionDefinition") {
    const owner = container.parent;
    return container.name === "Body" && !!owner && key(owner) === key(scopeNode);
  }
  return false;
}

/** A nested function/lambda/comprehension writes or declares the outer variable. */
function hasNestedDeclarationCapture(analysis: InlineAnalysis, target: ScopeInfo, name: string): boolean {
  for (const [scopeKey, eventsByName] of analysis.scopeEvents) {
    if (scopeKey === target.key) continue;
    const scope = analysis.scopes.get(scopeKey);
    if (!scope || scope.kind === "class" || scope.kind === "comprehension") continue;
    const events = eventsByName.get(name);
    if (!events?.length) continue;
    const hasGlobal = events.some((event) => event.kind === "global");
    const hasNonlocal = events.some((event) => event.kind === "nonlocal");
    if (!hasGlobal && !hasNonlocal) continue;
    const chain = scopeChainOf(analysis, events[0]!.node);
    if (!chain.some((entry) => entry.key === target.key)) continue;
    if (hasGlobal && target.kind === "module") return true;
    if (hasNonlocal && target.kind === "function") return true;
  }
  return false;
}

function findBindingEventAtNode(analysis: InlineAnalysis, node: SyntaxNode): BindingEvent | null {
  return analysis.bindingsByNode.get(key(node)) ?? null;
}

// ---------------------------------------------------------------------------
// Precedence

function binaryOperatorInfo(state: EditorState, node: SyntaxNode): { text: string; from: number; to: number } | null {
  const parts: string[] = [];
  let from = -1;
  let to = -1;
  for (const child of directChildren(node)) {
    if (!BINARY_OPERATOR_NAMES.has(child.name)) continue;
    parts.push(tokenText(state, child));
    if (from < 0) from = child.from;
    to = child.to;
  }
  if (!parts.length) return null;
  return { text: parts.join(" "), from, to };
}

function binaryPrecedence(text: string): number {
  switch (text) {
    case "or":
      return PREC_OR;
    case "and":
      return PREC_AND;
    case "|":
      return PREC_BOR;
    case "^":
      return PREC_BXOR;
    case "&":
      return PREC_BAND;
    case "<<":
    case ">>":
      return PREC_SHIFT;
    case "+":
    case "-":
      return PREC_ADD;
    case "*":
    case "/":
    case "//":
    case "%":
    case "@":
      return PREC_MUL;
    case "**":
      return PREC_POWER;
    default:
      return PREC_COMPARE;
  }
}

function nodePrecedence(state: EditorState, node: SyntaxNode): number {
  switch (node.name) {
    case "LambdaExpression":
      return PREC_LAMBDA;
    case "ConditionalExpression":
      return PREC_COND;
    case "NamedExpression":
      return PREC_NAMED;
    case "YieldExpression":
      return PREC_LOW;
    case "ParenthesizedExpression":
    case "TupleExpression":
    case "ArrayExpression":
    case "DictionaryExpression":
    case "SetExpression":
    case "ComprehensionExpression":
    case "ArrayComprehensionExpression":
    case "DictionaryComprehensionExpression":
    case "SetComprehensionExpression":
    case "FormatString":
    case "ContinuedString":
    case "Number":
    case "String":
    case "Boolean":
    case "None":
    case "Ellipsis":
    case "VariableName":
      return PREC_ATOM;
    case "CallExpression":
    case "MemberExpression":
      return PREC_PRIMARY;
    case "AwaitExpression":
      return PREC_AWAIT;
    case "UnaryExpression": {
      const text = state.sliceDoc(node.from, node.to).trimStart();
      return /^not\b/.test(text) ? PREC_NOT : PREC_UNARY;
    }
    case "BinaryExpression": {
      const info = binaryOperatorInfo(state, node);
      return info ? binaryPrecedence(info.text) : PREC_PRIMARY;
    }
    default:
      return PREC_LOW;
  }
}

function previousToken(state: EditorState, node: SyntaxNode, word: string): boolean {
  const prev = node.prevSibling;
  return !!prev && isToken(state, prev, word);
}

function nextIsColon(state: EditorState, node: SyntaxNode): boolean {
  const next = node.nextSibling;
  return !!next && isToken(state, next, ":");
}

function isMemberReceiver(parent: SyntaxNode, node: SyntaxNode): boolean {
  const receiver = parent.firstChild;
  return !!receiver && receiver.from === node.from && receiver.to === node.to;
}

function binaryUseMin(state: EditorState, parent: SyntaxNode, node: SyntaxNode): number {
  const info = binaryOperatorInfo(state, parent);
  if (!info) return PREC_PRIMARY;
  const isLeft = node.to <= info.from;
  const isRight = node.from >= info.to;
  if (!isLeft && !isRight) return PREC_PRIMARY;
  const prec = binaryPrecedence(info.text);
  if (info.text === "**") return isLeft ? PREC_AWAIT : PREC_UNARY;
  if (prec === PREC_COMPARE) return PREC_COMPARE + 1;
  if (info.text === "and" || info.text === "or") return prec;
  return isLeft ? prec : prec + 1;
}

function comprehensionUseMin(state: EditorState, info: CompInfo, node: SyntaxNode): number {
  if (node.from >= info.elementFrom && node.from < info.elementTo) {
    if (info.dict) return PREC_OR;
    if (previousToken(state, node, "*")) return PREC_BOR;
    return PREC_LAMBDA;
  }
  return PREC_OR;
}

/** Minimum precedence the inlined initializer needs at the position of `node`. */
function siteMinPrecedence(analysis: InlineAnalysis, node: SyntaxNode): number {
  const state = analysis.state;
  const parent = node.parent;
  if (!parent) return PREC_PRIMARY;
  switch (parent.name) {
    case "ParenthesizedExpression":
      return PREC_LOW;
    case "TupleExpression":
    case "ArrayExpression":
    case "SetExpression":
      return previousToken(state, node, "*") ? PREC_BOR : PREC_LAMBDA;
    case "DictionaryExpression":
      if (previousToken(state, node, "**")) return PREC_BOR;
      return nextIsColon(state, node) ? PREC_OR : PREC_LAMBDA;
    case "ComprehensionExpression":
    case "ArrayComprehensionExpression":
    case "DictionaryComprehensionExpression":
    case "SetComprehensionExpression": {
      const info = analysis.comps.get(key(parent));
      return info ? comprehensionUseMin(state, info, node) : PREC_OR;
    }
    case "ArgList": {
      const info = analysis.comps.get(key(parent));
      if (info) return comprehensionUseMin(state, info, node);
      if (previousToken(state, node, "**")) return PREC_BOR;
      if (previousToken(state, node, "*")) return PREC_OR;
      if (previousToken(state, node, ":=")) return PREC_OR;
      return PREC_LAMBDA;
    }
    case "BinaryExpression":
      return binaryUseMin(state, parent, node);
    case "UnaryExpression": {
      const op = state.sliceDoc(parent.from, node.from).trim();
      return op === "not" ? PREC_NOT : PREC_POWER;
    }
    case "AwaitExpression":
      return PREC_PRIMARY;
    case "CallExpression":
      return PREC_PRIMARY;
    case "MemberExpression":
      return isMemberReceiver(parent, node) ? PREC_PRIMARY : PREC_OR;
    case "ConditionalExpression":
      return PREC_OR;
    case "LambdaExpression":
      return PREC_LAMBDA;
    case "NamedExpression":
      return PREC_OR;
    case "FormatReplacement":
      return PREC_OR;
    case "ParamList":
      return PREC_LAMBDA;
    case "TypeDef":
      return PREC_OR;
    case "ReturnStatement":
      return previousToken(state, node, "*") ? PREC_BOR : PREC_LAMBDA;
    case "YieldStatement":
    case "YieldExpression":
      return previousToken(state, node, "*") ? PREC_BOR : PREC_OR;
    case "ExpressionStatement":
      return previousToken(state, node, "*") ? PREC_BOR : PREC_LAMBDA;
    case "AssertStatement":
    case "IfStatement":
    case "WhileStatement":
    case "ForStatement":
    case "WithStatement":
    case "RaiseStatement":
    case "MatchStatement":
    case "Guard":
    case "TryStatement":
    case "DeleteStatement":
      return PREC_OR;
    case "AssignStatement":
      return previousToken(state, node, "*") ? PREC_BOR : PREC_LAMBDA;
    case "UpdateStatement":
      return PREC_LAMBDA;
    default:
      return PREC_PRIMARY;
  }
}

// ---------------------------------------------------------------------------
// f-strings

function formatContext(node: SyntaxNode): { replacement: SyntaxNode | null; unsafe: boolean } {
  let replacement: SyntaxNode | null = null;
  let unsafe = false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === "FormatSpec" || parent.name === "FormatSelfDoc") unsafe = true;
    if (parent.name === "FormatReplacement" && !replacement) replacement = parent;
  }
  if (replacement) {
    for (const child of directChildren(replacement)) {
      if (child.name === "FormatSpec" || child.name === "FormatSelfDoc") unsafe = true;
    }
  }
  return { replacement, unsafe };
}

function fStringRhsSafe(text: string): boolean {
  for (const ch of text) {
    if (
      ch === "{" ||
      ch === "}" ||
      ch === "'" ||
      ch === '"' ||
      ch === "\\" ||
      ch === "#" ||
      ch === "\n" ||
      ch === "\r"
    ) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Definition validation

function validateDefinition(
  analysis: InlineAnalysis,
  def: BindingEvent,
): { info: DefinitionInfo } | { refusal: PythonInlineRefusal } {
  const state = analysis.state;
  const statement = def.statement;
  if (statement.name !== "AssignStatement") return { refusal: "unsupported-assignment" };
  const parsed = analysis.assignments.get(key(statement));
  if (!parsed || parsed.kind !== "simple" || !parsed.simpleTarget) return { refusal: "unsupported-assignment" };
  if (parsed.simpleTarget.from !== def.node.from || parsed.simpleTarget.to !== def.node.to) {
    return { refusal: "unsupported-assignment" };
  }
  if (hasSyntaxError(statement) || containsSyntaxError(statement)) return { refusal: "unsupported-assignment" };
  if (parsed.rhsNodes.length === 0 || parsed.rhsFrom === null || parsed.rhsTo === null) {
    return { refusal: "unsupported-assignment" };
  }
  if (parsed.rhsNodes.some((child) => child.name === "*" || child.name === "**")) {
    if (!parsed.rhsNodes.some((child) => isToken(state, child, ","))) return { refusal: "unsupported-assignment" };
  }
  const line = state.doc.lineAt(statement.from);
  const endLine = state.doc.lineAt(statement.to);
  if (endLine.number !== line.number || /[\r\n]/.test(state.sliceDoc(statement.from, statement.to))) {
    return { refusal: "multiline" };
  }
  const prefix = state.sliceDoc(line.from, statement.from);
  if (prefix.trim() !== "") return { refusal: "shared-line" };
  const suffix = state.sliceDoc(statement.to, line.to);
  const trimmedSuffix = suffix.trim();
  let trailingComment = "";
  if (trimmedSuffix !== "") {
    if (!trimmedSuffix.startsWith("#")) return { refusal: "shared-line" };
    trailingComment = trimmedSuffix;
  }
  const rawRhs = state.sliceDoc(parsed.rhsFrom, parsed.rhsTo);
  if (containsComment(rawRhs) || containsComment(state.sliceDoc(statement.from, statement.to))) {
    return { refusal: "comment" };
  }
  const bareTuple = parsed.rhsNodes.length > 1;
  const rhsNode = bareTuple ? null : parsed.rhsNodes[0]!;
  const rhsText = bareTuple ? `(${rawRhs})` : rawRhs;
  const rhsPrecedence = rhsNode ? nodePrecedence(state, rhsNode) : PREC_ATOM;
  return {
    info: {
      statement,
      targetNode: def.node,
      rhsFrom: parsed.rhsFrom,
      rhsTo: parsed.rhsTo,
      rhsText,
      rhsPrecedence,
      rhsIsNumber: !!rhsNode && rhsNode.name === "Number",
      trailingComment,
    },
  };
}

// ---------------------------------------------------------------------------
// Changes of what the initializer reads

const contains = (node: SyntaxNode, inner: SyntaxNode) => node.from <= inner.from && inner.to <= node.to;

/** The statement that assigns, deletes or binds the `a.b` or `a[i]` at `node`, or null when it is only read. */
function memberStore(state: EditorState, node: SyntaxNode): SyntaxNode | null {
  let target = node;
  while (target.parent && /^(Parenthesized|Tuple|Array)Expression$/.test(target.parent.name)) target = target.parent;
  const statement = target.parent;
  const tokenAfter = (word: string) => {
    for (let next = target.nextSibling; next; next = next.nextSibling) if (isToken(state, next, word)) return true;
    return false;
  };
  switch (statement?.name) {
    case "AssignStatement":
      // `with a as (b.c, d):` is not in the grammar: its target is read as an annotated one.
      return tokenAfter("=") || (target !== node && !statement.getChild("AssignOp")) ? statement : null;
    case "UpdateStatement":
      return target.nextSibling?.name === "UpdateOp" ? statement : null;
    case "DeleteStatement":
      return statement;
    case "ForStatement":
      return tokenAfter("in") ? statement : null;
    case "WithStatement":
      return previousToken(state, target, "as") ? statement : null;
    default:
      return null;
  }
}

/** What holds the object itself, not a copy of its contents. */
const KEEPS_OBJECT = /^(Parenthesized|Tuple|Array|Set)Expression$/;

/** `a.b[i]` as its root `a` and its keys `.b`, `[i]`; without blanks, all quotes alike. */
function memberPath(state: EditorState, node: SyntaxNode): { root: string; keys: string[] } {
  const compact = (from: number, to: number) => state.sliceDoc(from, to).replace(/\s+/g, "").replace(/'/g, '"');
  const keys: string[] = [];
  let receiver = node;
  while (receiver.name === "MemberExpression" && receiver.firstChild) {
    keys.unshift(compact(receiver.firstChild.to, receiver.to));
    receiver = receiver.firstChild;
  }
  return { root: compact(receiver.from, receiver.to), keys };
}

/** Whether `statement`, which writes to `stored`, changes what the initializer gets from the name or member `read`. */
function changesRead(state: EditorState, stored: SyntaxNode, statement: SyntaxNode, read: SyntaxNode): boolean {
  const parent = read.parent!;
  // `a.b` inside `a.b.c` is a part of that read.
  if (parent.name === "MemberExpression" && isMemberReceiver(parent, read)) return false;
  const write = memberPath(state, stored);
  const { root, keys } = memberPath(state, read);
  const isMethod = parent.name === "CallExpression" && isMemberReceiver(parent, read) && !!keys.at(-1)?.startsWith(".");
  if (isMethod) keys.pop();
  if (write.root !== root) return false;
  const last = write.keys.length - 1;
  for (const [i, key] of keys.entries()) {
    const written = write.keys[i];
    if (written === undefined) break;
    if (key === written) continue;
    if (!key.startsWith("[") || !written.startsWith("[")) return false;
    // Two subscripts are different elements for sure only when both are literals, and `del` moves the ones after it.
    const shifts = i === last && statement.name === "DeleteStatement" && /^\[\d/.test(key + written.slice(1));
    if (!shifts && [key, written].every((k) => /^\[(?:\d+|"[^"\\]*")\]$/.test(k))) return false;
  }
  if (write.keys.length <= keys.length) return true;
  // The write goes into the object that was read: another name for it sees the change anyway, a copy or a result does not.
  if (isMethod) return write.keys[keys.length]!.startsWith("[") || /\.copy$/.test(state.sliceDoc(read.from, read.to));
  let holder = read;
  while (holder.parent && !previousToken(state, holder, "*") && KEEPS_OBJECT.test(holder.parent.name)) {
    holder = holder.parent;
  }
  if (holder.parent?.name === "BinaryExpression" && holder.parent.getChild("is")) return false;
  return holder.parent?.name !== "AssignStatement" || previousToken(state, holder, "*");
}

/** Whether the change `statement` makes to `target` can happen between the definition and `use`. */
function changesBefore(target: SyntaxNode, statement: SyntaxNode, use: SyntaxNode): boolean {
  let otherBranch = false;
  for (let node: SyntaxNode | null = target; node; node = node.parent) {
    // The next pass of a loop runs the use after a change that stands below it.
    if (node.name === "WhileStatement" && contains(node, use)) return true;
    // Only one branch of an `if` or a `match` runs.
    if (node.name === "MatchClause") otherBranch ||= contains(node.parent!, use) && !contains(node, use);
    if (node.name !== "Body" || !node.parent || !contains(node.parent, use)) continue;
    const inBody = contains(node, use);
    if (node.parent.name === "ForStatement" && (inBody || use.from < node.parent.getChild("in")!.from)) return true;
    if (node.parent.name === "IfStatement") otherBranch ||= !inBody;
  }
  if (otherBranch) return false;
  if (!contains(statement, use)) return statement.from < use.from;
  switch (statement.name) {
    // The value comes first, then the targets from left to right.
    case "AssignStatement":
      return target.from < use.from && use.to <= (statement.getChildren("AssignOp").at(-1)?.from ?? statement.to);
    case "ForStatement":
      return statement.getChildren("Body").some((body) => contains(body, use));
    // `f(a := value)`
    case "ArgList":
      return target.from < use.from && !contains(target.nextSibling!.nextSibling!, use);
    // Default values, base classes and decorators come before the name.
    case "FunctionDefinition":
    case "ClassDefinition":
    case "NamedExpression":
    case "UpdateStatement":
      return false;
    default:
      return target.from < use.from;
  }
}

/** Whether `node` in the initializer reads a variable from outside it, not a name of its own lambda or comprehension. */
function readsOuterName(analysis: InlineAnalysis, node: SyntaxNode): boolean {
  if (isKeywordArgName(analysis.state, node) || analysis.bindingTargetKeys.has(key(node))) return false;
  const name = analysis.state.sliceDoc(node.from, node.to);
  const owner = resolveName(analysis, node, name).scope?.kind;
  return owner !== "lambda" && owner !== "comprehension";
}

/** Whether a name, attribute or element the initializer reads gets a new value before one of `uses`. */
function initializerUpdated(
  analysis: InlineAnalysis,
  scope: ScopeInfo,
  { statement: definition, rhsFrom, rhsTo }: DefinitionInfo,
  uses: SyntaxNode[],
): boolean {
  const { state } = analysis;
  const reads: SyntaxNode[] = [];
  const stores: { target: SyntaxNode; statement: SyntaxNode }[] = [];
  // A class body runs where it stands.
  const inScope = (node: SyntaxNode) =>
    scopeChainOf(analysis, node).find((entry) => entry.kind !== "class")?.key === scope.key;
  analysis.tree.iterate({
    from: definition.from,
    enter: (ref) => {
      const { node } = ref;
      // The body of a lambda reads its variables when it is called.
      if (node.parent?.name === "LambdaExpression" && ref.name !== "ParamList") return false;
      const isMember = ref.name === "MemberExpression";
      if ((isMember || ref.name === "VariableName") && node.from >= rhsFrom && node.to <= rhsTo) reads.push(node);
      const statement = isMember && node.from > rhsTo ? memberStore(state, node) : null;
      if (statement && inScope(node)) stores.push({ target: node, statement });
    },
  });
  const updated = (target: SyntaxNode, statement: SyntaxNode) =>
    target.from > rhsTo && uses.some((use) => changesBefore(target, statement, use));
  if (
    stores.some(
      ({ target, statement }) =>
        reads.some((read) => changesRead(state, target, statement, read)) && updated(target, statement),
    )
  ) {
    return true;
  }
  const names = analysis.scopeEvents.get(scope.key);
  return reads.some((node) => {
    if (node.name !== "VariableName" || !readsOuterName(analysis, node)) return false;
    return (names?.get(state.sliceDoc(node.from, node.to)) ?? []).some(({ kind, node: target, statement }) => {
      if (kind === "global" || kind === "nonlocal") return false;
      // `with a as (b, c):` is not in the grammar and is read as an annotation, often with an error.
      const isPlain = target.parent?.name === "AssignStatement" && !containsSyntaxError(statement);
      if (kind === "annotated-only" && isPlain) return false;
      return updated(target, statement);
    });
  });
}

function refusalOutcome(refusal: PythonInlineRefusal): PythonInlineOutcome {
  return { plan: null, refusal, owned: true };
}

// ---------------------------------------------------------------------------
// Target planning

function analyzeScopeTarget(
  analysis: InlineAnalysis,
  scope: ScopeInfo,
  name: string,
  caretNode: SyntaxNode,
): PythonInlineOutcome {
  if (scope.kind === "class") return UNOWNED;
  const state = analysis.state;
  const events = analysis.scopeEvents.get(scope.key)?.get(name) ?? [];
  if (!events.length) return UNOWNED;
  if (events.some((event) => NON_VARIABLE_KINDS.has(event.kind))) return UNOWNED;

  const simple = events.filter((event) => event.kind === "simple-assignment");
  if (!simple.length) return refusalOutcome("unsupported-assignment");
  if (simple.length > 1) {
    if (simple.some((event) => !isTopLevelStatement(event.statement, scope.node))) {
      return refusalOutcome("branch-definition");
    }
    const sorted = [...simple].sort((a, b) => a.node.from - b.node.from);
    const caretEvent = simple.find((event) => event.node.from === caretNode.from && event.node.to === caretNode.to);
    if (caretEvent && caretEvent !== sorted[0]) return refusalOutcome("multiple-definitions");
    return refusalOutcome("reassigned");
  }
  const def = simple[0]!;
  if (!isTopLevelStatement(def.statement, scope.node)) return refusalOutcome("branch-definition");

  let before = false;
  let after = false;
  for (const event of events) {
    if (event === def) continue;
    if (event.node.from < def.node.from) before = true;
    else if (event.node.from > def.node.from || event !== def) after = true;
  }
  if (after) return refusalOutcome("reassigned");
  if (before) return refusalOutcome("multiple-definitions");

  let nestedCapture = hasNestedDeclarationCapture(analysis, scope, name);
  const validated = validateDefinition(analysis, def);
  if ("refusal" in validated) return refusalOutcome(validated.refusal);
  const info = validated.info;

  let selfReference = false;
  let useBefore = false;
  let classBody = false;
  let fstring = false;
  let unsupported = false;
  const uses: SyntaxNode[] = [];
  const outerNames = new Set(
    analysis.variableNames
      .filter((node) => node.from >= info.rhsFrom && node.to <= info.rhsTo && readsOuterName(analysis, node))
      .map((node) => state.sliceDoc(node.from, node.to)),
  );
  const assigns = analysis.variableNames.some(
    (node) =>
      node.from >= info.rhsFrom && node.to <= info.rhsTo && findBindingEventAtNode(analysis, node)?.kind === "walrus",
  );
  /** `await`, `yield` and `:=` don't work in a generator, or work differently there. */
  const staysOutside = assigns || containsNode(def.statement, /^(Await|Yield)Expression$/);
  /** A generator argument is fine as long as its own names don't take over those of the initializer. */
  const captures = (entry: ScopeInfo) => {
    if (entry.kind !== "comprehension") return entry.kind === "function" || entry.kind === "lambda";
    if (entry.node.name !== "ArgList" || staysOutside) return true;
    return [...analysis.comps.get(entry.key)!.allTargets].some((target) => outerNames.has(target));
  };

  for (const node of analysis.variableNames) {
    if (state.sliceDoc(node.from, node.to) !== name) continue;
    if (node.from === def.node.from && node.to === def.node.to) continue;
    if (analysis.bindingTargetKeys.has(key(node))) continue;
    if (isKeywordArgName(state, node)) continue;
    if (analysis.typeParamNodeKeys.has(key(node)) || isShadowedByTypeParam(analysis, node, name)) continue;
    if (hasAncestor(node, "ImportStatement") || hasAncestor(node, "ScopeStatement")) continue;
    const resolved = resolveName(analysis, node, name);
    if (!resolved.scope || resolved.scope.key !== scope.key) continue;
    if (node.from >= def.statement.from && node.to <= def.statement.to) {
      selfReference = true;
      continue;
    }
    if (node.from < def.statement.from) {
      useBefore = true;
      continue;
    }
    // Python has no `:=` in the iterable of a comprehension either.
    if (resolved.crossed.some(captures) || (assigns && inComprehension(node))) {
      nestedCapture = true;
      continue;
    }
    if (resolved.crossed.some((entry) => entry.kind === "class")) {
      classBody = true;
      continue;
    }
    if (
      hasSyntaxError(node) ||
      hasAncestor(node, "Decorator") ||
      hasAncestor(node, "TypeDefinition") ||
      inMatchPattern(node)
    ) {
      unsupported = true;
      continue;
    }
    const fmt = formatContext(node);
    if (fmt.unsafe || (fmt.replacement && !fStringRhsSafe(info.rhsText))) {
      fstring = true;
      continue;
    }
    uses.push(node);
  }

  if (selfReference) return refusalOutcome("self-reference");
  if (useBefore) return refusalOutcome("use-before-definition");
  if (nestedCapture) return refusalOutcome("nested-capture");
  if (classBody) return refusalOutcome("class-body");
  if (fstring) return refusalOutcome("f-string");
  if (unsupported) return refusalOutcome("unsupported-context");
  if (!uses.length) return refusalOutcome("never-used");
  if (initializerUpdated(analysis, scope, info, uses)) return refusalOutcome("initializer-updated");

  uses.sort((a, b) => a.from - b.from);
  const line = state.doc.lineAt(def.statement.from);
  const nextLine = line.number < state.doc.lines ? state.doc.line(line.number + 1) : null;
  const removeTo = nextLine ? nextLine.from : line.to;
  const separator = nextLine ? state.sliceDoc(line.to, nextLine.from) : "";
  const indent = state.sliceDoc(line.from, def.statement.from);
  const comment = info.trailingComment;
  const lineInsert = comment ? `${indent}${comment}${separator}` : "";

  const edits: PythonInlineEdit[] = [{ from: line.from, to: removeTo, insert: lineInsert }];
  for (const node of uses) {
    const fmt = formatContext(node);
    let min = siteMinPrecedence(analysis, node);
    if (fmt.replacement && node.parent?.name !== "ParenthesizedExpression") min = Math.max(min, PREC_OR);
    let needsParens = info.rhsPrecedence < min;
    if (
      !needsParens &&
      info.rhsIsNumber &&
      node.parent?.name === "MemberExpression" &&
      isMemberReceiver(node.parent, node) &&
      state.sliceDoc(node.to, node.parent.to).trimStart().startsWith(".")
    ) {
      needsParens = true;
    }
    edits.push({
      from: node.from,
      to: node.to,
      insert: needsParens ? `(${info.rhsText})` : info.rhsText,
    });
  }
  edits.sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 1; i < edits.length; i++) {
    if (edits[i - 1]!.to > edits[i]!.from) return refusalOutcome("unsupported-context");
  }
  const changes = state.changes(edits);
  const caret = changes.mapPos(uses[0]!.from, -1);
  return {
    plan: {
      name,
      scope: scope.kind === "module" ? "module" : "function",
      definition: { from: def.node.from, to: def.node.to },
      edits,
      caret,
      uses: uses.length,
    },
    refusal: null,
    owned: true,
  };
}

function variableAtPosition(analysis: InlineAnalysis, pos: number): SyntaxNode | null {
  for (const node of analysis.variableNames) {
    if (node.from <= pos && pos <= node.to) return node;
  }
  return null;
}

function variableForSelection(analysis: InlineAnalysis, from: number, to: number): SyntaxNode | null {
  if (from === to) return variableAtPosition(analysis, from);
  const hits = analysis.variableNames.filter((node) => node.from < to && node.to > from);
  if (hits.length !== 1) return null;
  const hit = hits[0]!;
  return hit.from <= from && to <= hit.to ? hit : null;
}

/** What the parser has after a short time: in a long file, uses below the end of the tree are missing. */
const quickTree = (state: EditorState) =>
  ensureSyntaxTree(state, state.doc.length, PARSE_BUDGET_MS) ?? syntaxTree(state);

/** The tree of the whole file, parsed in slices that let the window respond; null when the text changes meanwhile. */
async function wholeTree(view: EditorView): Promise<Tree | null> {
  const { doc } = view.state;
  while (view.state.doc === doc) {
    // A very large file has no parser.
    if (!view.state.facet(language)) return syntaxTree(view.state);
    const tree = ensureSyntaxTree(view.state, doc.length, PARSE_BUDGET_MS);
    if (tree) return tree;
    // oxlint-disable-next-line no-await-in-loop -- each slice continues the one before
    await new Promise((resolve) => setTimeout(resolve));
  }
  return null;
}

function pythonInlineOutcome(state: EditorState, tree: Tree, fromArg?: number, toArg?: number): PythonInlineOutcome {
  const analysis = analyze(state, tree);
  const selection = state.selection.main;
  let from = fromArg ?? selection.from;
  let to = toArg ?? selection.to;
  const hadSelection = from < to;
  if (from < to) {
    const text = state.sliceDoc(from, to);
    const lead = text.length - text.trimStart().length;
    const trail = text.length - text.trimEnd().length;
    from += lead;
    to -= trail;
  }
  if (hadSelection && from >= to) return UNOWNED;
  const node = from === to ? variableAtPosition(analysis, from) : variableForSelection(analysis, from, to);
  if (!node) return UNOWNED;
  if (isKeywordArgName(state, node)) return UNOWNED;
  if (analysis.typeParamNodeKeys.has(key(node))) return UNOWNED;
  const name = state.sliceDoc(node.from, node.to);
  if (isShadowedByTypeParam(analysis, node, name)) return UNOWNED;

  const directEvent = findBindingEventAtNode(analysis, node);
  if (directEvent) {
    const scope = analysis.scopes.get(directEvent.scopeKey);
    if (!scope) return UNOWNED;
    return analyzeScopeTarget(analysis, scope, name, node);
  }
  if (hasAncestor(node, "ImportStatement") || hasAncestor(node, "ScopeStatement")) return UNOWNED;

  const resolved = resolveName(analysis, node, name);
  if (!resolved.scope) return UNOWNED;
  return analyzeScopeTarget(analysis, resolved.scope, name, node);
}

/** Pure: resolves the variable at the caret/selection in `state` and plans the inline edits. */
export function pythonInlinePlan(state: EditorState, from?: number, to?: number): PythonInlinePlan | null {
  return pythonInlineOutcome(state, quickTree(state), from, to).plan;
}

function refusalText(refusal: PythonInlineRefusal): string {
  switch (refusal) {
    case "never-used":
      return tx("Variable is never used");
    case "reassigned":
      return tx("Variable is reassigned");
    case "branch-definition":
      return tx("Variable is defined in a branch");
    case "multiple-definitions":
      return tx("Variable has more than one definition");
    case "unsupported-assignment":
      return tx("Only a simple single-line assignment can be inlined");
    case "multiline":
      return tx("The definition spans several lines");
    case "comment":
      return tx("The initializer contains a comment");
    case "shared-line":
      return tx("The definition shares its line with another statement");
    case "nested-capture":
      return tx("Variable is used in a nested function, lambda, or comprehension");
    case "class-body":
      return tx("Variable is used in a class body");
    case "use-before-definition":
      return tx("Variable is used before its definition");
    case "self-reference":
      return tx("Variable is used in its own initializer");
    case "f-string":
      return tx("The variable is used in an f-string that cannot be inlined safely");
    case "unsupported-context":
      return tx("Variable is used in an unsupported context");
    case "initializer-updated":
      return tx("Variables used in the initializer are updated");
  }
}

/** Whether Inline Variable can run at the current caret/selection without a language server. */
export function canInlinePythonVariable(view: EditorView): boolean {
  const ctx = docOf(view);
  if (!ctx || ctx.readOnly || view.state.readOnly || !pythonContext(ctx)) return false;
  return pythonInlineOutcome(view.state, quickTree(view.state)).plan !== null;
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

/**
 * Inline Variable on the variable at the caret or selection. Returns false when the caret is not
 * on a Python variable this fallback owns (leaving the caller to try the server).
 */
export async function inlinePythonVariable(view: EditorView): Promise<boolean> {
  const ctx = docOf(view);
  if (!ctx) return false;
  if (ctx.readOnly || view.state.readOnly) {
    showHint(view, cannotPerform("The file is read-only"));
    return true;
  }
  if (!pythonContext(ctx)) {
    const lang = await languageName(ctx.language);
    showHint(view, cannotPerform(tx`Inline Variable is not supported for ${lang}`));
    return true;
  }
  const { from, to } = view.state.selection.main;
  const tree = await wholeTree(view);
  if (!tree) {
    showHint(view, cannotPerform("The file changed meanwhile"));
    return true;
  }
  const outcome = pythonInlineOutcome(view.state, tree, from, to);
  if (outcome.plan) {
    const { plan } = outcome;
    const { doc } = view.state;
    if (plan.scope === "module" && useProject.getState().project) {
      const count = await otherFilesNaming(plan.name, ctx.path);
      if (count !== 0) {
        showHint(
          view,
          cannotPerform(
            count === null
              ? tx`Other files could not be searched for '${plan.name}'`
              : tx("Variable is used in other files"),
          ),
        );
        return true;
      }
    }
    if (doc !== view.state.doc) {
      showHint(view, cannotPerform("The file changed meanwhile"));
      return true;
    }
    view.dispatch({
      changes: plan.edits,
      selection: { anchor: plan.caret },
      userEvent: "refactor.inline",
      scrollIntoView: true,
    });
    return true;
  }
  if (outcome.owned) {
    const selection = !view.state.selection.main.empty;
    const reason = outcome.refusal ? refusalText(outcome.refusal) : tx(refactoring("inline").reason(selection));
    showHint(view, cannotPerform(reason));
    return true;
  }
  return false;
}

/**
 * Refactor → Inline… fallback after the language server returned no Inline action. Returns true
 * when the fallback handled or refused a variable target; false lets the caller keep the
 * install prompt for targets owned by the server (functions, methods, parameters, ...).
 */
export async function pythonInlineFallback(view: EditorView): Promise<boolean> {
  const ctx = docOf(view);
  if (!ctx) return false;
  if (ctx.readOnly || view.state.readOnly) {
    showHint(view, cannotPerform("The file is read-only"));
    return true;
  }
  if (!pythonContext(ctx)) return false;
  return inlinePythonVariable(view);
}
