/**
 * Python Introduce Field (constructor mode), from the Lezer syntax tree alone.
 *
 * The planner handles what only the syntax can prove: an expression in a method of
 * a class gets a `receiver.name = expression` assignment in `__init__` (created
 * when needed), and occurrences are replaced inside that method. Everything else
 * is refused with a hint; the expression / occurrence chooser and the rename popup
 * are reused from `introduce.ts` through a `PythonFieldPlan`.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode as LezerNode, Tree } from "@lezer/common";
import { docOf } from "@/editor/lsp/lsp";
import { classFields, generatesOwnInit } from "@/editor/lsp/semantic/python/generate";
import { classMembers } from "@/editor/lsp/semantic/python/members";
import { isIdentifier, isKeyword } from "./names";

export type PythonFieldMode = "init" | "other" | "create";

export interface PythonFieldPlan {
  receiver: string;
  mode: PythonFieldMode;
  /** Expression offsets and text in the original document. */
  exprFrom: number;
  exprTo: number;
  exprText: string;
  /** `exprText` as the value of the declaration: in parentheses when it only spans lines inside the ones around it. */
  valueText: string;
  /** Statement containing the expression (for `hoistBlocker` / `runsEarlier`). */
  statementFrom: number;
  /** Insertion of the declaration: `prefix + decl.text + suffix` at `insertAt`. */
  insertAt: number;
  prefix: string;
  suffix: string;
  /** Region where occurrences are searched (the enclosing method body). */
  scopeFrom: number;
  scopeTo: number;
  /** Names taken in the class or on receiver attributes, besides plain identifiers. */
  taken: ReadonlySet<string>;
  /** Whether `[from, to)` is another occurrence that can be replaced as well. */
  occurrenceAt(from: number, to: number): boolean;
}

export type PythonFieldOutcome = { ok: true; plan: PythonFieldPlan } | { ok: false; reason: string };

const EXPRESSIONS = new Set([
  "VariableName",
  "Number",
  "String",
  "ContinuedString",
  "FormatString",
  "Boolean",
  "None",
  "Ellipsis",
  "BinaryExpression",
  "UnaryExpression",
  "AwaitExpression",
  "CallExpression",
  "MemberExpression",
  "ParenthesizedExpression",
  "TupleExpression",
  "ArrayExpression",
  "DictionaryExpression",
  "SetExpression",
  "ConditionalExpression",
  "LambdaExpression",
  "NamedExpression",
  "YieldExpression",
  "ComprehensionExpression",
  "ArrayComprehensionExpression",
  "DictionaryComprehensionExpression",
  "SetComprehensionExpression",
]);

const COMPREHENSIONS = new Set([
  "ComprehensionExpression",
  "ArrayComprehensionExpression",
  "DictionaryComprehensionExpression",
  "SetComprehensionExpression",
]);

/** Statements/expressions whose body or operands are evaluated conditionally or repeatedly. */
const CONTROL = new Set([
  "IfStatement",
  "WhileStatement",
  "ForStatement",
  "TryStatement",
  "WithStatement",
  "MatchStatement",
  "MatchClause",
  "AssertStatement",
  "ConditionalExpression",
]);

const NON_VALUE = new Set([
  "ImportStatement",
  "ScopeStatement",
  "DeleteStatement",
  "TypeDef",
  "Decorator",
  "ParamList",
]);

const BODY_TOKENS = new Set([":", "newline", "indent", "dedent", "Comment"]);

function children(node: LezerNode): LezerNode[] {
  const out: LezerNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function textOf(doc: Text, node: LezerNode): string {
  return doc.sliceString(node.from, node.to);
}

function indentOf(doc: Text, pos: number): string {
  return /^[ \t]*/.exec(doc.lineAt(pos).text)![0];
}

function isExpressionNode(node: LezerNode): boolean {
  return EXPRESSIONS.has(node.name);
}

function bodyStatements(body: LezerNode): LezerNode[] {
  return children(body).filter((child) => !BODY_TOKENS.has(child.name));
}

/** Number of statements in a `a = 1; b = 2` group. */
function statementGroupSize(group: LezerNode): number {
  return children(group).filter((child) => child.name !== ";" && child.name !== "newline" && child.name !== "Comment")
    .length;
}

/** The first statement is on the colon line itself (a one-line suite). */
function bodyStartsInline(doc: Text, body: LezerNode): boolean {
  const first = bodyStatements(body)[0];
  return !!first && doc.lineAt(first.from).number === doc.lineAt(body.from).number;
}

function directChild(node: LezerNode, name: string): LezerNode | null {
  return children(node).find((child) => child.name === name) ?? null;
}

function hasGeneratorFor(argList: LezerNode): boolean {
  return children(argList).some((child) => child.name === "for");
}

/** Direct children grouped at top-level commas (tokens included). */
function commaSegments(node: LezerNode, open: string, close: string): LezerNode[][] {
  const segments: LezerNode[][] = [[]];
  for (const child of children(node)) {
    if (child.name === open || child.name === close || child.name === "Comment") continue;
    if (child.name === ",") {
      segments.push([]);
      continue;
    }
    segments[segments.length - 1]!.push(child);
  }
  return segments.filter((segment) => segment.length > 0);
}

function paramNames(doc: Text, paramList: LezerNode | null): string[] {
  if (!paramList) return [];
  const names: string[] = [];
  for (const segment of commaSegments(paramList, "(", ")")) {
    const name = segment.find((node) => node.name === "VariableName");
    if (name) names.push(textOf(doc, name));
  }
  return names;
}

function receiverOf(doc: Text, paramList: LezerNode | null): string | null {
  if (!paramList) return null;
  const first = commaSegments(paramList, "(", ")")[0];
  if (!first || first[0]?.name !== "VariableName") return null;
  const name = textOf(doc, first[0]);
  return isIdentifier(name) && !isKeyword(name, "python") ? name : null;
}

function decoratorNames(doc: Text, wrapper: LezerNode | null): string[] {
  if (!wrapper) return [];
  return children(wrapper)
    .filter((child) => child.name === "Decorator")
    .map((child) =>
      textOf(doc, child)
        .trim()
        .replace(/^@/, "")
        .replace(/\([\s\S]*$/, "")
        .trim(),
    );
}

interface MethodInfo {
  node: LezerNode;
  wrapper: LezerNode | null;
  name: string;
  paramList: LezerNode | null;
  body: LezerNode | null;
  async: boolean;
  decorators: string[];
}

function methodInfo(doc: Text, node: LezerNode, wrapper: LezerNode | null): MethodInfo {
  const nameNode = children(node).find((child) => child.name === "VariableName");
  return {
    node,
    wrapper,
    name: nameNode ? textOf(doc, nameNode) : "",
    paramList: directChild(node, "ParamList"),
    body: directChild(node, "Body"),
    async: children(node).some((child) => child.name === "async"),
    decorators: decoratorNames(doc, wrapper),
  };
}

function methodsOfClass(doc: Text, classBody: LezerNode): MethodInfo[] {
  const out: MethodInfo[] = [];
  for (const statement of bodyStatements(classBody)) {
    if (statement.name === "FunctionDefinition") {
      out.push(methodInfo(doc, statement, null));
      continue;
    }
    if (statement.name !== "DecoratedStatement") continue;
    const inner = children(statement).find(
      (child) => child.name === "FunctionDefinition" || child.name === "ClassDefinition",
    );
    if (inner?.name === "FunctionDefinition") out.push(methodInfo(doc, inner, statement));
  }
  return out;
}

function isStaticOrClass(decorators: readonly string[]): boolean {
  return decorators.some((name) => /(^|\.)(staticmethod|classmethod)$/.test(name));
}

function isDocstringNode(node: LezerNode): boolean {
  if (node.name === "String" || node.name === "ContinuedString") return true;
  if (node.name !== "ParenthesizedExpression") return false;
  const inner = children(node).filter((child) => child.name !== "(" && child.name !== ")" && child.name !== "Comment");
  return inner.length === 1 && isDocstringNode(inner[0]!);
}

function isDocstringStatement(statement: LezerNode): boolean {
  if (statement.name !== "ExpressionStatement") return false;
  const body = children(statement).filter((child) => child.name !== "Comment");
  return body.length === 1 && isDocstringNode(body[0]!);
}

function leadingDocstring(body: LezerNode): LezerNode | null {
  const first = bodyStatements(body)[0];
  return first && isDocstringStatement(first) ? first : null;
}

function exactExpressionAt(tree: Tree, from: number, to: number): LezerNode | null {
  let found: LezerNode | null = null;
  const visit = (node: LezerNode) => {
    if (found || node.to < from || node.from > to) return;
    if (node.from === from && node.to === to && isExpressionNode(node)) {
      found = node;
      return;
    }
    for (let child = node.firstChild; child && !found; child = child.nextSibling) visit(child);
  };
  visit(tree.topNode);
  return found;
}

function enclosingExpression(tree: Tree, from: number, to: number): LezerNode | null {
  if (from === to) {
    for (const side of [1, -1] as const) {
      let node: LezerNode | null = tree.resolveInner(from, side);
      while (node) {
        if (isExpressionNode(node)) return node;
        node = node.parent;
      }
    }
    return null;
  }
  let best: LezerNode | null = null;
  const visit = (node: LezerNode) => {
    if (node.to < from || node.from > to) return;
    if (isExpressionNode(node) && node.from <= from && node.to >= to) {
      if (!best || node.to - node.from < best.to - best.from) best = node;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  };
  visit(tree.topNode);
  return best;
}

function targetNodes(statement: LezerNode): LezerNode[] {
  const kids = children(statement);
  if (statement.name === "AssignStatement") {
    const ops = kids.filter((child) => child.name === "AssignOp");
    if (!ops.length) return kids;
    const parts: LezerNode[][] = [[]];
    for (const kid of kids) {
      if (kid.name === "AssignOp") parts.push([]);
      else parts[parts.length - 1]!.push(kid);
    }
    return parts.slice(0, -1).flat();
  }
  if (statement.name === "UpdateStatement") {
    const index = kids.findIndex((child) => child.name === "UpdateOp" || child.name === "AssignOp");
    return index < 0 ? kids : kids.slice(0, index);
  }
  if (statement.name === "NamedExpression") {
    const index = kids.findIndex((child) => child.name === "AssignOp");
    return index < 0 ? kids : kids.slice(0, index);
  }
  return [];
}

function forTargetNodes(node: LezerNode): LezerNode[] {
  const kids = children(node);
  const out: LezerNode[] = [];
  for (let i = 0; i < kids.length; i++) {
    if (kids[i]!.name !== "for") continue;
    let j = i + 1;
    while (j < kids.length && kids[j]!.name !== "in") j++;
    if (j < kids.length) {
      out.push(...kids.slice(i + 1, j));
      i = j;
    }
  }
  return out;
}

function asTargetNodes(node: LezerNode): LezerNode[] {
  const kids = children(node);
  const out: LezerNode[] = [];
  for (let i = 0; i < kids.length; i++) {
    if (kids[i]!.name !== "as") continue;
    let j = i + 1;
    while (j < kids.length && kids[j]!.name !== "," && kids[j]!.name !== "Body" && kids[j]!.name !== ":") j++;
    out.push(...kids.slice(i + 1, j));
    i = j - 1;
  }
  return out;
}

function addTargetNames(doc: Text, node: LezerNode, out: Set<string>): void {
  if (node.name === "VariableName") {
    out.add(textOf(doc, node));
    return;
  }
  if (node.name === "TypeDef" || node.name === "MemberExpression" || node.name === "Comment") return;
  for (const child of children(node)) addTargetNames(doc, child, out);
}

function collectReceiverMembers(doc: Text, node: LezerNode, receivers: ReadonlySet<string>, out: Set<string>): void {
  if (node.name === "MemberExpression") {
    const kids = children(node);
    const base = kids[0];
    const property = kids.find((child) => child.name === "PropertyName");
    if (
      base?.name === "VariableName" &&
      property &&
      kids.some((child) => child.name === ".") &&
      receivers.has(textOf(doc, base))
    ) {
      out.add(textOf(doc, property));
    }
  }
  for (const child of children(node)) collectReceiverMembers(doc, child, receivers, out);
}

function assignedReceiverAttributes(doc: Text, body: LezerNode, receivers: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  const visit = (node: LezerNode) => {
    if (node.name === "AssignStatement" || node.name === "UpdateStatement" || node.name === "NamedExpression") {
      for (const target of targetNodes(node)) collectReceiverMembers(doc, target, receivers, out);
    } else if (node.name === "ForStatement" || COMPREHENSIONS.has(node.name)) {
      for (const target of forTargetNodes(node)) collectReceiverMembers(doc, target, receivers, out);
    } else if (node.name === "WithStatement" || node.name === "TryStatement") {
      for (const target of asTargetNodes(node)) collectReceiverMembers(doc, target, receivers, out);
    }
    for (const child of children(node)) visit(child);
  };
  visit(body);
  return out;
}

/** The names an import binds: `b` in `from m import a as b`, `a` in `import a.c`. */
function importedNames(doc: Text, statement: LezerNode): string[] {
  const kids = children(statement);
  return kids
    .slice(kids.findIndex((child) => child.name === "import") + 1)
    .filter(
      (child) => child.name === "VariableName" && child.prevSibling?.name !== "." && child.nextSibling?.name !== "as",
    )
    .map((child) => textOf(doc, child));
}

function methodLocalNames(doc: Text, method: MethodInfo, receiver: string): Set<string> {
  const out = new Set<string>();
  for (const name of paramNames(doc, method.paramList)) if (name !== receiver) out.add(name);
  if (!method.body) return out;
  const visit = (node: LezerNode) => {
    if (node.name === "FunctionDefinition" || node.name === "ClassDefinition") {
      const name = children(node).find((child) => child.name === "VariableName");
      if (name) out.add(textOf(doc, name));
      return;
    }
    if (node.name === "LambdaExpression") return;
    if (node.name === "AssignStatement" || node.name === "UpdateStatement" || node.name === "NamedExpression") {
      for (const target of targetNodes(node)) addTargetNames(doc, target, out);
    } else if (node.name === "ForStatement") {
      for (const target of forTargetNodes(node)) addTargetNames(doc, target, out);
    } else if (node.name === "WithStatement" || node.name === "TryStatement") {
      for (const target of asTargetNodes(node)) addTargetNames(doc, target, out);
    } else if (node.name === "ImportStatement") {
      for (const name of importedNames(doc, node)) out.add(name);
    } else if (node.name === "CapturePattern") {
      const name = children(node).find((child) => child.name === "VariableName");
      if (name) out.add(textOf(doc, name));
    }
    for (const child of children(node)) visit(child);
  };
  for (const statement of bodyStatements(method.body)) visit(statement);
  return out;
}

function expressionUsesName(doc: Text, node: LezerNode, names: ReadonlySet<string>): boolean {
  // The name of a keyword argument (`f(name=1)`) is no variable.
  if (node.name === "VariableName" && node.parent?.name === "ArgList" && node.nextSibling?.name === "AssignOp")
    return false;
  if (node.name === "VariableName" && names.has(textOf(doc, node))) return true;
  for (const child of children(node)) if (expressionUsesName(doc, child, names)) return true;
  return false;
}

function expressionUsesReceiverAttribute(
  doc: Text,
  node: LezerNode,
  assigned: ReadonlySet<string>,
  receivers: ReadonlySet<string>,
): boolean {
  if (!assigned.size) return false;
  const used = new Set<string>();
  collectReceiverMembers(doc, node, receivers, used);
  for (const name of used) if (assigned.has(name)) return true;
  return false;
}

/** Lezer builds a fresh node object per access, so the same tree node is compared by span and kind. */
function sameNode(a: LezerNode, b: LezerNode): boolean {
  return a.from === b.from && a.to === b.to && a.name === b.name;
}

function isWrittenNode(node: LezerNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === "AssignStatement") {
      const kids = children(parent);
      const ops = kids.filter((child) => child.name === "AssignOp");
      if (ops.length) {
        if (node.from >= parent.from && node.to <= ops[ops.length - 1]!.from) return true;
      } else {
        const typeDef = kids.find((child) => child.name === "TypeDef");
        if (typeDef && node.to <= typeDef.from) return true;
      }
    } else if (parent.name === "UpdateStatement") {
      const op = children(parent).find((child) => child.name === "UpdateOp" || child.name === "AssignOp");
      if (op && node.to <= op.from) return true;
    } else if (parent.name === "NamedExpression") {
      const op = children(parent).find((child) => child.name === "AssignOp");
      if (op && node.to <= op.from) return true;
    } else if (parent.name === "ForStatement" || COMPREHENSIONS.has(parent.name)) {
      for (const target of forTargetNodes(parent)) {
        if (node.from >= target.from && node.to <= target.to) return true;
      }
    } else if (parent.name === "WithStatement" || parent.name === "TryStatement") {
      for (const target of asTargetNodes(parent)) {
        if (node.from >= target.from && node.to <= target.to) return true;
      }
    }
  }
  return false;
}

function subtreeHasError(node: LezerNode): boolean {
  if (node.type.isError || node.name === "⚠") return true;
  for (const child of children(node)) if (subtreeHasError(child)) return true;
  return false;
}

/**
 * Operators or nodes inside the selected expression that make hoisting it out of the
 * statement unsafe (await/yield, lambdas, comprehensions, assignment, conditional
 * evaluation, short-circuit operands).
 */
function expressionProblem(node: LezerNode): string | null {
  if (node.name === "LambdaExpression") return "the expression contains a lambda";
  if (COMPREHENSIONS.has(node.name) || (node.name === "ArgList" && hasGeneratorFor(node)))
    return "the expression contains a comprehension";
  if (node.name === "AwaitExpression" || node.name === "YieldExpression" || node.name === "YieldStatement")
    return "await and yield expressions are not supported";
  if (node.name === "NamedExpression") return "the expression is assigned to";
  if (node.name === "ConditionalExpression")
    return "the expression is evaluated conditionally or repeatedly by its statement";
  if (node.name === "BinaryExpression" && children(node).some((child) => child.name === "and" || child.name === "or"))
    return "the expression is evaluated conditionally or repeatedly by its statement";
  for (const child of children(node)) {
    const problem = expressionProblem(child);
    if (problem) return problem;
  }
  return null;
}

function isRightOfShortCircuit(parent: LezerNode, child: LezerNode): boolean {
  for (const next of children(parent)) {
    if (next.name === "and" || next.name === "or") return child.from >= next.to;
  }
  return false;
}

function classHasSlots(doc: Text, classBody: LezerNode): boolean {
  let found = false;
  const visit = (node: LezerNode) => {
    if (found) return;
    if (node.name === "FunctionDefinition" || node.name === "ClassDefinition" || node.name === "LambdaExpression")
      return;
    if (node.name === "AssignStatement" || node.name === "UpdateStatement" || node.name === "NamedExpression") {
      const names = new Set<string>();
      for (const target of targetNodes(node)) addTargetNames(doc, target, names);
      if (names.has("__slots__")) {
        found = true;
        return;
      }
    }
    for (const child of children(node)) visit(child);
  };
  for (const statement of bodyStatements(classBody)) visit(statement);
  return found;
}

function classMetaclassProblem(doc: Text, classNode: LezerNode): string | null {
  const argList = directChild(classNode, "ArgList");
  if (!argList) return null;
  for (const segment of commaSegments(argList, "(", ")")) {
    const raw = doc.sliceString(segment[0]!.from, segment[segment.length - 1]!.to);
    const compact = raw.replace(/\s+/g, "");
    if (
      /^metaclass=/.test(compact) ||
      (segment.some((node) => node.name === "AssignOp") && compact.startsWith("metaclass"))
    )
      return "the class has a metaclass";
  }
  return null;
}

function classBasesProblem(doc: Text, classNode: LezerNode): string | null {
  const metaclass = classMetaclassProblem(doc, classNode);
  if (metaclass) return metaclass;
  const argList = directChild(classNode, "ArgList");
  if (!argList) return null;
  const segments = commaSegments(argList, "(", ")");
  for (const segment of segments) {
    const raw = doc.sliceString(segment[0]!.from, segment[segment.length - 1]!.to);
    const compact = raw.replace(/\s+/g, "");
    if (segment.some((node) => node.name === "AssignOp") || compact.startsWith("*")) {
      return "the class has a base other than object; its __init__ may need to call super().__init__()";
    }
    if (compact !== "object" && compact !== "builtins.object") {
      return "the class has a base other than object; its __init__ may need to call super().__init__()";
    }
  }
  return null;
}

function classTakenNames(doc: Text, classNode: LezerNode, classBody: LezerNode, receiver: string): Set<string> {
  const taken = new Set<string>();
  const receivers = new Set([receiver, "self"]);
  collectReceiverMembers(doc, classNode, receivers, taken);
  for (const statement of bodyStatements(classBody)) {
    if (statement.name === "FunctionDefinition") {
      const name = children(statement).find((child) => child.name === "VariableName");
      if (name) taken.add(textOf(doc, name));
    } else if (statement.name === "DecoratedStatement") {
      const inner = children(statement).find(
        (child) => child.name === "FunctionDefinition" || child.name === "ClassDefinition",
      );
      const name = inner && children(inner).find((child) => child.name === "VariableName");
      if (name) taken.add(textOf(doc, name));
    } else if (statement.name === "AssignStatement" || statement.name === "StatementGroup") {
      const names = new Set<string>();
      const collect = (node: LezerNode) => {
        if (node.name === "AssignStatement") {
          for (const target of targetNodes(node)) addTargetNames(doc, target, names);
        }
        for (const child of children(node)) collect(child);
      };
      collect(statement);
      for (const name of names) taken.add(name);
    }
  }
  const lines = doc.toJSON();
  const header = doc.lineAt(classNode.from).number;
  for (const field of classFields(lines, header)) taken.add(field.name);
  for (const member of classMembers(lines, header)) taken.add(member.name);
  return taken;
}

function inferUnit(doc: Text, classNode: LezerNode, memberIndent: string, methods: readonly MethodInfo[]): string {
  const first = methods[0];
  const statement = first?.body ? bodyStatements(first.body)[0] : undefined;
  if (first && statement) {
    const defIndent = indentOf(doc, first.node.from);
    const bodyIndent = indentOf(doc, statement.from);
    if (bodyIndent.length > defIndent.length && bodyIndent.startsWith(defIndent))
      return bodyIndent.slice(defIndent.length);
  }
  const classIndent = indentOf(doc, classNode.from);
  if (memberIndent.length > classIndent.length && memberIndent.startsWith(classIndent))
    return memberIndent.slice(classIndent.length);
  return "    ";
}

interface Insertion {
  insertAt: number;
  prefix: string;
  suffix: string;
}

function newInitInsertion(
  doc: Text,
  classNode: LezerNode,
  classBody: LezerNode,
  methods: readonly MethodInfo[],
  receiver: string,
): Insertion {
  const statements = bodyStatements(classBody);
  const first = statements[0];
  const memberIndent = first ? indentOf(doc, first.from) : `${indentOf(doc, classNode.from)}    `;
  const unit = inferUnit(doc, classNode, memberIndent, methods);
  const firstMethod = methods[0];
  if (firstMethod) {
    const startNode = firstMethod.wrapper ?? firstMethod.node;
    const insertAt = doc.lineAt(startNode.from).from;
    return {
      insertAt,
      prefix: `${memberIndent}def __init__(${receiver}):\n${memberIndent}${unit}`,
      suffix: "\n\n",
    };
  }
  const last = statements[statements.length - 1];
  const line = doc.lineAt(last ? last.to : classBody.to);
  return {
    insertAt: line.to,
    prefix: `\n\n${memberIndent}def __init__(${receiver}):\n${memberIndent}${unit}`,
    suffix: line.to === doc.length ? "\n" : "",
  };
}

/** What code does with its receiver, directly or through the methods of the class it calls. */
interface ReceiverUse {
  /** Attributes and methods it names. */
  names: Set<string>;
  /** Attributes it assigns. */
  assigned: Set<string>;
  /** Attributes it assigns, passes on or calls methods of, so that their value may change. */
  changed: Set<string>;
  /** Methods of the class it runs. */
  runs: Set<string>;
  /** It hands the receiver to other code or runs an inherited method: any attribute may be read or set. */
  opaque: boolean;
}

interface ClassInfo {
  methods: readonly MethodInfo[];
  /** Methods it calls but does not define may come from a base class. */
  inherits: boolean;
}

function receiverUse(doc: Text, root: LezerNode, receiver: string, { methods, inherits }: ClassInfo): ReceiverUse {
  const use: ReceiverUse = {
    names: new Set(),
    assigned: new Set(),
    changed: new Set(),
    runs: new Set(),
    opaque: false,
  };
  const passed = new Set<string>();
  // `certain` is false in a method that is only passed on: the code that gets it may call it now or later.
  const visit = (node: LezerNode, self: string, certain: boolean) => {
    // These run later, if at all.
    if (node.name === "FunctionDefinition" || node.name === "ClassDefinition" || node.name === "LambdaExpression")
      return;
    if (node.name === "VariableName") {
      if (textOf(doc, node) === self || (textOf(doc, node) === "super" && node.parent?.name === "CallExpression"))
        use.opaque ||= certain;
      return;
    }
    const kids = children(node);
    if (node.name === "MemberExpression" && textOf(doc, kids[0]!) === self && directChild(node, ".")) {
      const property = directChild(node, "PropertyName");
      if (!property) return;
      const name = textOf(doc, property);
      use.names.add(name);
      if (name === "__dict__" || name === "__setattr__") use.opaque ||= certain;
      const isArgument = node.parent?.name === "ArgList";
      if (isArgument || node.parent?.name === "MemberExpression") use.changed.add(name);
      const called = node.parent?.name === "CallExpression" && node.parent.from === node.from;
      const own = methods.filter((method) => method.name === name);
      if (called && !own.length && inherits) use.opaque ||= certain;
      // A decorated method may be a property, which runs without a call.
      const runs = certain && (called || own.some((method) => method.wrapper));
      const seen = runs ? use.runs : passed;
      if (!own.length || (!runs && !called && !isArgument) || seen.has(name)) return;
      seen.add(name);
      for (const method of own) {
        const parameter = receiverOf(doc, method.paramList);
        if (parameter && method.body && !isStaticOrClass(method.decorators)) visit(method.body, parameter, runs);
      }
      return;
    }
    // `self.x: int` sets nothing.
    let targets = node.name === "AssignStatement" && !directChild(node, "AssignOp") ? [] : targetNodes(node);
    if (node.name === "ForStatement") targets = forTargetNodes(node);
    else if (node.name === "WithStatement") targets = asTargetNodes(node);
    const assigned = new Set<string>();
    for (const target of targets) collectReceiverMembers(doc, target, new Set([self]), assigned);
    for (const name of assigned) {
      use.changed.add(name);
      if (certain) use.assigned.add(name);
    }
    for (const child of kids) visit(child, self, certain);
  };
  visit(root, receiver, true);
  return use;
}

/** Names with a value in the class body itself: methods, nested classes, class attributes and imports. */
function classLevelNames(doc: Text, classBody: LezerNode): Set<string> {
  const out = new Set<string>();
  const visit = (node: LezerNode) => {
    if (node.name === "FunctionDefinition" || node.name === "ClassDefinition") {
      const name = directChild(node, "VariableName");
      if (name) out.add(textOf(doc, name));
      return;
    }
    if (node.name === "AssignStatement" && directChild(node, "AssignOp"))
      for (const target of targetNodes(node)) addTargetNames(doc, target, out);
    else if (node.name === "ForStatement") for (const target of forTargetNodes(node)) addTargetNames(doc, target, out);
    else if (node.name === "ImportStatement") for (const name of importedNames(doc, node)) out.add(name);
    for (const child of children(node)) visit(child);
  };
  for (const statement of bodyStatements(classBody)) visit(statement);
  return out;
}

function containsReturn(node: LezerNode): boolean {
  if (node.name === "ReturnStatement") return true;
  if (node.name === "FunctionDefinition" || node.name === "ClassDefinition") return false;
  return children(node).some(containsReturn);
}

/** An attribute the expression reads that only other methods set, so that `__init__` can't read it yet. */
function unsetAttribute(
  doc: Text,
  needed: ReceiverUse,
  setInInit: readonly ReceiverUse[],
  receiver: string,
  classBody: LezerNode,
  methods: readonly MethodInfo[],
): string | undefined {
  const available = classLevelNames(doc, classBody);
  // `__new__` has run by then; it sets attributes on a local variable.
  for (const method of methods) {
    if (method.name !== "__new__" || !method.body) continue;
    const locals = methodLocalNames(doc, method, "");
    for (const name of assignedReceiverAttributes(doc, method.body, locals)) available.add(name);
  }
  for (const use of [needed, ...setInInit]) for (const name of use.assigned) available.add(name);
  const elsewhere = assignedReceiverAttributes(doc, classBody, new Set([receiver]));
  return [...needed.names].find((name) => elsewhere.has(name) && !available.has(name));
}

/**
 * The last statement of `__init__` that the expression has to run after, since it sets or changes an
 * attribute the expression reads. Null when there is none, a string when no place in `__init__` is right.
 */
function lastPrerequisite(
  doc: Text,
  expression: LezerNode,
  receiver: string,
  method: MethodInfo,
  init: MethodInfo,
  info: ClassInfo,
  classBody: LezerNode,
): LezerNode | string | null {
  const needed = receiverUse(doc, expression, receiver, info);
  const statements = bodyStatements(init.body!);
  const uses = statements.map((statement) => receiverUse(doc, statement, receiver, info));
  if (!info.inherits && !uses.some((use) => use.opaque)) {
    const unset = unsetAttribute(doc, needed, uses, receiver, classBody, info.methods);
    if (unset) return `the expression uses '${receiver}.${unset}', which __init__ does not set`;
  }

  const methodNames = new Set(info.methods.map((candidate) => candidate.name));
  const attributes = (use: ReceiverUse) => [...use.names].filter((name) => !methodNames.has(name));
  // A class attribute that `__init__` leaves alone has its value from the start.
  const constants = classLevelNames(doc, classBody);
  for (const use of uses) for (const name of use.changed) constants.delete(name);
  const read = attributes(needed).filter((name) => !constants.has(name));
  if (!read.length && !needed.opaque) return null;
  const last = uses.findLastIndex(
    (use) => use.opaque || attributes(use).some((name) => needed.opaque || read.includes(name)),
  );
  if (last < 0) return null;
  if (uses.slice(0, last + 1).some((use) => use.runs.has(method.name)))
    return `__init__ uses '${method.name}' before it sets the attributes the expression needs`;
  if (statements.slice(0, last + 1).some(containsReturn))
    return "__init__ may return before it sets the attributes the expression needs";
  return statements[last]!;
}

function afterStatement(doc: Text, statement: LezerNode): Insertion {
  const text = textOf(doc, statement);
  const line = doc.lineAt(statement.from + text.trimEnd().length);
  return {
    insertAt: line.to,
    prefix: `\n${indentOf(doc, statement.from)}`,
    suffix: line.to === doc.length ? "\n" : "",
  };
}

function existingInitInsertion(doc: Text, init: MethodInfo): Insertion | string {
  if (!init.body) return "the __init__ method has no body";
  const statements = bodyStatements(init.body);
  const docStatement = leadingDocstring(init.body);
  if (docStatement) {
    const line = doc.lineAt(docStatement.to);
    const indent = indentOf(doc, docStatement.from);
    return {
      insertAt: line.to,
      prefix: `\n${indent}`,
      suffix: line.to === doc.length ? "\n" : "",
    };
  }
  if (statements.length) {
    const first = statements[0]!;
    const line = doc.lineAt(first.from);
    return { insertAt: line.from, prefix: indentOf(doc, line.from), suffix: "\n" };
  }
  const line = doc.lineAt(init.body.from);
  return {
    insertAt: line.to,
    prefix: `\n${indentOf(doc, init.node.from)}    `,
    suffix: line.to === doc.length ? "\n" : "",
  };
}

function inInitInsertion(doc: Text, statement: LezerNode): Insertion {
  const line = doc.lineAt(statement.from);
  return { insertAt: line.from, prefix: indentOf(doc, line.from), suffix: "\n" };
}

const BRACKETED = new Set([
  "ArgList",
  "ParenthesizedExpression",
  "TupleExpression",
  "ArrayExpression",
  "DictionaryExpression",
  "SetExpression",
  "String",
  "FormatString",
]);

/** Whether `expression` breaks a line outside its own brackets and strings. */
function needsParentheses(doc: Text, expression: LezerNode): boolean {
  if (BRACKETED.has(expression.name)) return false;
  let from = expression.from;
  for (const child of children(expression)) {
    if (doc.sliceString(from, child.from).includes("\n") || needsParentheses(doc, child)) return true;
    from = child.to;
  }
  return doc.sliceString(from, expression.to).includes("\n") && from > expression.from;
}

function occurrencePredicate(tree: Tree, scopeBody: LezerNode, minFrom: number): (from: number, to: number) => boolean {
  const docstring = leadingDocstring(scopeBody);
  return (from, to) => {
    if (from < minFrom || from < scopeBody.from || to > scopeBody.to) return false;
    if (docstring && from >= docstring.from && to <= docstring.to) return false;
    const node = exactExpressionAt(tree, from, to);
    if (!node) return false;
    if (COMPREHENSIONS.has(node.name) || node.name === "LambdaExpression") return false;
    let parent = node.parent;
    while (parent && !sameNode(parent, scopeBody)) {
      if (
        parent.name === "LambdaExpression" ||
        COMPREHENSIONS.has(parent.name) ||
        parent.name === "FunctionDefinition" ||
        parent.name === "ClassDefinition" ||
        NON_VALUE.has(parent.name) ||
        /Pattern$/.test(parent.name) ||
        parent.name === "PatternArgList"
      )
        return false;
      if (parent.name === "ArgList" && hasGeneratorFor(parent)) return false;
      parent = parent.parent;
    }
    if (!parent) return false;
    return !isWrittenNode(node);
  };
}

function fail(reason: string): PythonFieldOutcome {
  return { ok: false, reason };
}

/**
 * Plans Introduce Field for the expression at `from`–`to` (an exact expression
 * range, or the caret for the preflight check), or explains why it cannot run.
 */
export function pythonFieldPlan(state: EditorState, rangeFrom: number, rangeTo: number): PythonFieldOutcome {
  const doc = state.doc;
  let from = rangeFrom;
  let to = rangeTo;
  if (from < to) {
    while (from < to && /\s/.test(doc.sliceString(from, from + 1))) from++;
    while (to > from && /\s/.test(doc.sliceString(to - 1, to))) to--;
  }
  const tree = ensureSyntaxTree(state, doc.length, 50) ?? syntaxTree(state);
  const expression = enclosingExpression(tree, from, to);
  if (!expression) {
    return fail(from === to ? "no expression at the caret" : "selected block should represent an expression");
  }
  if (expression.name === "LambdaExpression") return fail("the expression is a lambda");
  if (COMPREHENSIONS.has(expression.name)) return fail("the expression is a comprehension");

  const ancestors: LezerNode[] = [];
  for (let node = expression.parent; node; node = node.parent) ancestors.push(node);
  if (ancestors.some((node) => node.name === "LambdaExpression")) return fail("the expression is inside a lambda");
  if (ancestors.some((node) => COMPREHENSIONS.has(node.name))) return fail("the expression is inside a comprehension");
  if (ancestors.some((node) => node.name === "ArgList" && hasGeneratorFor(node)))
    return fail("the expression is inside a comprehension");
  const problem = expressionProblem(expression);
  if (problem) return fail(problem);

  const fnIndex = ancestors.findIndex((node) => node.name === "FunctionDefinition");
  const fn = fnIndex < 0 ? null : ancestors[fnIndex]!;
  if (!fn) return fail("the expression is not inside a method");
  if (ancestors.slice(0, fnIndex).some((node) => node.name === "ClassDefinition"))
    return fail("nested classes are not supported");
  const fnBody = directChild(fn, "Body");
  if (!fnBody || expression.from < fnBody.from || expression.to > fnBody.to)
    return fail("the expression is not inside a method body");

  let wrapper: LezerNode | null = null;
  let classNode: LezerNode | null = null;
  let classBody: LezerNode | null = null;
  const parent = fn.parent;
  if (parent?.name === "Body" && parent.parent?.name === "ClassDefinition") {
    classBody = parent;
    classNode = parent.parent;
  } else if (parent?.name === "DecoratedStatement") {
    wrapper = parent;
    const grand = parent.parent;
    if (grand?.name === "Body" && grand.parent?.name === "ClassDefinition") {
      classBody = grand;
      classNode = grand.parent;
    }
  }
  if (!classNode || !classBody) {
    if (parent?.name === "Body" && parent.parent?.name === "FunctionDefinition")
      return fail("nested functions are not supported");
    return fail("the expression is not inside a class method");
  }
  const classOwner = classNode.parent?.name === "DecoratedStatement" ? classNode.parent.parent : classNode.parent;
  if (classNode.parent?.name === "Body" || classOwner?.name === "Body") return fail("nested classes are not supported");
  if (classOwner?.name !== "Script") return fail("the class is not a top-level class");
  if (bodyStartsInline(doc, classBody)) return fail("the class body must be on several lines");
  const classScope = classNode.parent?.name === "DecoratedStatement" ? classNode.parent : classNode;
  if (subtreeHasError(classScope)) return fail("the code contains syntax errors");

  const lines = doc.toJSON();
  const headerLine = doc.lineAt(classNode.from).number;
  if (generatesOwnInit(lines, headerLine))
    return fail(
      "the class generates its own __init__ (dataclass, attrs, enum, named tuple, typed dict, pydantic or struct)",
    );

  const metaclass = classMetaclassProblem(doc, classNode);
  if (metaclass) return fail(metaclass);
  if (classHasSlots(doc, classBody)) return fail("the class defines __slots__");

  const method = methodInfo(doc, fn, wrapper);
  if (isStaticOrClass(method.decorators)) return fail("static and class methods are not supported");
  if (method.async) return fail("async methods are not supported");
  const receiver = receiverOf(doc, method.paramList);
  if (!receiver) return fail("the method has no receiver parameter");

  const topStatement = bodyStatements(fnBody).find(
    (statement) => statement.from <= expression.from && expression.to <= statement.to,
  );
  if (!topStatement) return fail("the expression is not inside a method statement");
  if (NON_VALUE.has(expression.name) || ancestors.some((node) => NON_VALUE.has(node.name)))
    return fail("the expression is not a value expression");
  const docStatement = leadingDocstring(fnBody);
  if (docStatement && expression.from >= docStatement.from && expression.to <= docStatement.to)
    return fail("the expression is a docstring");
  if (isWrittenNode(expression)) return fail("the expression is assigned to");

  for (let node: LezerNode | null = expression.parent; node; node = node.parent) {
    if (sameNode(node, fnBody)) break;
    if (node.name === "NamedExpression") return fail("the expression is assigned to");
    if (CONTROL.has(node.name)) return fail("the expression is evaluated conditionally or repeatedly by its statement");
    if (node.name === "BinaryExpression" && isRightOfShortCircuit(node, expression))
      return fail("the expression is evaluated conditionally or repeatedly by its statement");
    if (node.name === "AwaitExpression" || node.name === "YieldExpression" || node.name === "YieldStatement")
      return fail("await and yield expressions are not supported");
  }
  if (expression.name === "AwaitExpression" || expression.name === "YieldExpression")
    return fail("await and yield expressions are not supported");

  const methods = methodsOfClass(doc, classBody);
  const inits = methods.filter((candidate) => candidate.name === "__init__");
  if (inits.length > 1) return fail("the class defines __init__ more than once");
  const init = inits[0] ?? null;
  const mode: PythonFieldMode = init ? (init.node.from === method.node.from ? "init" : "other") : "create";

  if (init) {
    if (isStaticOrClass(init.decorators)) return fail("static and class methods are not supported");
    if (init.async) return fail("async __init__ is not supported");
    const initReceiver = receiverOf(doc, init.paramList);
    if (!initReceiver) return fail("the existing __init__ has no receiver parameter");
    if (initReceiver !== receiver)
      return fail(`the __init__ method uses '${initReceiver}' as its receiver, not '${receiver}'`);
    if (!init.body || bodyStartsInline(doc, init.body)) return fail("one-line __init__ methods are not supported");
  }

  const receivers = new Set([receiver, "self"]);
  if (mode !== "init") {
    const locals = methodLocalNames(doc, method, receiver);
    if (expressionUsesName(doc, expression, locals))
      return fail("the expression depends on a local variable or parameter of the method");
    const assigned = assignedReceiverAttributes(doc, fnBody, receivers);
    if (expressionUsesReceiverAttribute(doc, expression, assigned, receivers))
      return fail("the expression uses a receiver attribute assigned in the method");
  }

  let insertion: Insertion;
  if (mode === "init") {
    if (topStatement.name === "StatementGroup" && statementGroupSize(topStatement) > 1)
      return fail("multiple statements on one line are not supported");
    insertion = inInitInsertion(doc, topStatement);
  } else if (mode === "other") {
    const info = { methods, inherits: !!classBasesProblem(doc, classNode) };
    const shadowed = [...methodLocalNames(doc, init!, receiver)].find((name) =>
      expressionUsesName(doc, expression, new Set([name])),
    );
    if (shadowed) return fail(`'${shadowed}' is a local variable or parameter of __init__`);
    const after = lastPrerequisite(doc, expression, receiver, method, init!, info, classBody);
    if (typeof after === "string") return fail(after);
    const placement = after ? afterStatement(doc, after) : existingInitInsertion(doc, init!);
    if (typeof placement === "string") return fail(placement);
    insertion = placement;
  } else {
    const bases = classBasesProblem(doc, classNode);
    if (bases) return fail(bases);
    const needed = receiverUse(doc, expression, receiver, { methods, inherits: false });
    const unset = unsetAttribute(doc, needed, [], receiver, classBody, methods);
    if (unset) return fail(`the expression uses '${receiver}.${unset}', which __init__ would not set`);
    insertion = newInitInsertion(doc, classNode, classBody, methods, receiver);
  }

  const exprFrom = expression.from;
  const exprTo = expression.to;
  const exprText = textOf(doc, expression);
  const taken = classTakenNames(doc, classNode, classBody, receiver);
  const occurrenceAt = occurrencePredicate(tree, fnBody, mode === "init" ? insertion.insertAt : fnBody.from);
  return {
    ok: true,
    plan: {
      receiver,
      mode,
      exprFrom,
      exprTo,
      exprText,
      valueText: needsParentheses(doc, expression) ? `(${exprText})` : exprText,
      statementFrom: topStatement.from,
      insertAt: insertion.insertAt,
      prefix: insertion.prefix,
      suffix: insertion.suffix,
      scopeFrom: fnBody.from,
      scopeTo: fnBody.to,
      taken,
      occurrenceAt,
    },
  };
}

function pythonContext(ctx: NonNullable<ReturnType<typeof docOf>>): boolean {
  return ctx.language === "python" || ctx.uiMode === "Python";
}

/** Synchronous preflight for Refactor This: Python, writable, and a field can be introduced at the selection/caret. */
export function canIntroducePythonField(view: EditorView): boolean {
  const ctx = docOf(view);
  if (!ctx || ctx.readOnly || view.state.readOnly || !pythonContext(ctx)) return false;
  const selection = view.state.selection.main;
  return pythonFieldPlan(view.state, selection.from, selection.to).ok;
}
