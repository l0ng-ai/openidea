/**
 * PyCharm's "Overly broad 'except' clause" inspection (`PyBroadExceptionInspection`): a bare
 * `except:` or an `except Exception` / `except BaseException` clause that neither re-raises
 * directly nor uses its `as` target. The check reads only the Python syntax tree.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { inspectionControlProviders, offsetsToRange, type EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  PYTHON_BROAD_EXCEPTION_INSPECTION,
  PYTHON_BROAD_EXCEPTION_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { collectBindings } from "./pythonShadowingBuiltins";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import { latestSyntaxFacts, pythonSyntaxInspection, pythonSyntaxExtensions } from "./pythonSyntaxRunner";

const SOURCE = "Python";
const BROAD_NAMES = new Set(["Exception", "BaseException"]);
const TARGET_CONTAINERS = new Set(["TupleExpression", "ArrayExpression", "ParenthesizedExpression", "PatternList"]);
const COMPREHENSIONS = new Set([
  "ComprehensionExpression",
  "ArrayComprehensionExpression",
  "SetComprehensionExpression",
  "DictionaryComprehensionExpression",
]);

export interface BroadExceptionFinding {
  from: number;
  to: number;
}

interface ExceptClause {
  keyword: SyntaxNode;
  exception: SyntaxNode | null;
  target: SyntaxNode | null;
  body: SyntaxNode;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Comment") out.push(child);
  }
  return out;
}

function previousNonComment(node: SyntaxNode): SyntaxNode | null {
  for (let sibling = node.prevSibling; sibling; sibling = sibling.prevSibling) {
    if (sibling.name !== "Comment") return sibling;
  }
  return null;
}

function nextNonComment(node: SyntaxNode): SyntaxNode | null {
  for (let sibling = node.nextSibling; sibling; sibling = sibling.nextSibling) {
    if (sibling.name !== "Comment") return sibling;
  }
  return null;
}

function firstNonComment(node: SyntaxNode): SyntaxNode | null {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Comment") return child;
  }
  return null;
}

const sameNode = (a: SyntaxNode, b: SyntaxNode) => a.from === b.from && a.to === b.to && a.name === b.name;

/** The `except` clauses of a `try` statement; `except*` clauses are left out. */
function exceptClauses(statement: SyntaxNode): ExceptClause[] {
  const children = childrenOf(statement);
  const out: ExceptClause[] = [];
  for (let i = 0; i < children.length; i++) {
    if (children[i]!.name !== "except") continue;
    let j = i + 1;
    if (children[j]?.name === "*") continue;
    let exception: SyntaxNode | null = null;
    if (j < children.length && children[j]!.name !== "Body") {
      if (children[j]!.name === "as") continue;
      exception = children[j]!;
      j++;
    }
    let target: SyntaxNode | null = null;
    if (j < children.length && children[j]!.name === "as") {
      const alias = children[j + 1];
      if (!alias || alias.name !== "VariableName") continue;
      target = alias;
      j += 2;
    }
    const body = children[j];
    if (!body || body.name !== "Body") continue;
    out.push({ keyword: children[i]!, exception, target, body });
  }
  return out;
}

/** Whether a direct statement of a clause body is a `raise` statement. */
function reRaises(body: SyntaxNode): boolean {
  for (let child = body.firstChild; child; child = child.nextSibling) {
    if (child.name === "RaiseStatement") return true;
    if (child.name === "StatementGroup") {
      for (let part = child.firstChild; part; part = part.nextSibling) {
        if (part.name === "RaiseStatement") return true;
      }
    }
  }
  return false;
}

/** Whether `child`, a direct child of `parent`, lies between the first `startName` and `endName` tokens. */
function betweenTokens(parent: SyntaxNode, child: SyntaxNode, startName: string, endName: string): boolean {
  let start: SyntaxNode | null = null;
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.name === startName && !start) start = node;
    else if (node.name === endName && start) return child.from >= start.to && child.to <= node.from;
  }
  return false;
}

/** Whether `child`, a direct child of a comprehension, is a `for` target rather than an expression. */
function inComprehensionTarget(parent: SyntaxNode, child: SyntaxNode): boolean {
  let inTarget = false;
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (sameNode(node, child)) return inTarget;
    if (node.name === "for") inTarget = true;
    else if (node.name === "in" || node.name === "if") inTarget = false;
  }
  return false;
}

function isAssignmentTarget(statement: SyntaxNode, child: SyntaxNode): boolean {
  let assign: SyntaxNode | null = null;
  let typeDef: SyntaxNode | null = null;
  for (let node = statement.firstChild; node; node = node.nextSibling) {
    if (node.name === "AssignOp") assign = node;
    else if (node.name === "TypeDef" && !typeDef) typeDef = node;
  }
  if (assign) return child.from < assign.from;
  return !!typeDef && child.from < typeDef.from;
}

function isParameterName(child: SyntaxNode): boolean {
  if (previousNonComment(child)?.name === "AssignOp") return false;
  return child.name === "VariableName" || TARGET_CONTAINERS.has(child.name);
}

function isDefinitionName(child: SyntaxNode): boolean {
  if (child.name !== "VariableName") return false;
  const previous = previousNonComment(child);
  return previous?.name === "def" || previous?.name === "class";
}

/**
 * Whether a variable name is used as a reference rather than as a binding target or a purely
 * syntactic name (assignment LHS, parameter, def/class name, for/with/except target, import
 * alias, keyword argument name, match capture). Unknown contexts count as uses.
 */
function isReference(node: SyntaxNode): boolean {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    const name = parent.name;
    if (TARGET_CONTAINERS.has(name)) continue;
    if (COMPREHENSIONS.has(name)) return !inComprehensionTarget(parent, child);
    switch (name) {
      case "AssignStatement":
        return !isAssignmentTarget(parent, child);
      case "NamedExpression": {
        const first = firstNonComment(parent);
        return !first || !sameNode(first, child);
      }
      case "ForStatement":
        return !betweenTokens(parent, child, "for", "in");
      case "WithStatement":
      case "TryStatement":
        return previousNonComment(child)?.name !== "as";
      case "ParamList":
        return !isParameterName(child);
      case "ArgList":
        return !(child.name === "VariableName" && nextNonComment(child)?.name === "AssignOp");
      case "FunctionDefinition":
      case "ClassDefinition":
        return !isDefinitionName(child);
      case "ImportStatement":
      case "CapturePattern":
        return false;
      default:
        return true;
    }
  }
  return true;
}

/** Whether the target name is referenced anywhere in a clause body subtree. */
function targetUsed(node: SyntaxNode, name: string, doc: Text): boolean {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "VariableName") {
      if (doc.sliceString(child.from, child.to) === name && isReference(child)) return true;
    } else if (targetUsed(child, name, doc)) {
      return true;
    }
  }
  return false;
}

/** Names bound by an import statement, in the way Python binds them. */
function importNames(statement: SyntaxNode, doc: Text): string[] {
  const children = childrenOf(statement);
  let importAt = -1;
  let fromImport = false;
  for (let i = 0; i < children.length; i++) {
    const text = doc.sliceString(children[i]!.from, children[i]!.to);
    if (text === "from") fromImport = true;
    else if (text === "import") {
      importAt = i;
      break;
    }
  }
  if (importAt < 0) return [];
  const segments: SyntaxNode[][] = [[]];
  for (let i = importAt + 1; i < children.length; i++) {
    const child = children[i]!;
    if (doc.sliceString(child.from, child.to) === ",") {
      segments.push([]);
      continue;
    }
    segments[segments.length - 1]!.push(child);
  }
  const out: string[] = [];
  for (const segment of segments) {
    if (!segment.length) continue;
    const asAt = segment.findIndex((child) => doc.sliceString(child.from, child.to) === "as");
    if (asAt >= 0) {
      const alias = segment.slice(asAt + 1).find((child) => child.name === "VariableName");
      if (alias) out.push(doc.sliceString(alias.from, alias.to));
      continue;
    }
    if (fromImport || segment.some((child) => child.name === "VariableName")) {
      const first = segment.find((child) => child.name === "VariableName");
      if (first) out.push(doc.sliceString(first.from, first.to));
    }
  }
  return out;
}

/** Names the file binds or imports anywhere, so a user-defined Exception is not reported. */
function boundNames(tree: Tree, doc: Text): Set<string> {
  const names = new Set<string>();
  for (const binding of collectBindings(tree, doc)) names.add(binding.name);
  tree.iterate({
    enter: (ref) => {
      if (ref.name === "ImportStatement") {
        for (const name of importNames(ref.node, doc)) names.add(name);
      } else if (ref.name === "VariableName") {
        const parent = ref.node.parent?.name;
        if (parent === "CapturePattern" || parent === "TypeParam" || parent === "TypeDefinition")
          names.add(doc.sliceString(ref.from, ref.to));
      }
    },
  });
  return names;
}

/** Overly broad `except` clauses in `state`, in source order. */
export function broadExceptionFindings(state: EditorState, tree?: Tree): BroadExceptionFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const bound = boundNames(tree, doc);
  const findings: BroadExceptionFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "TryStatement") return;
      for (const clause of exceptClauses(ref.node)) {
        if (reRaises(clause.body)) continue;
        if (!clause.exception) {
          findings.push({ from: clause.keyword.from, to: clause.keyword.to });
          continue;
        }
        if (clause.exception.name !== "VariableName") continue;
        const name = doc.sliceString(clause.exception.from, clause.exception.to);
        if (!BROAD_NAMES.has(name) || bound.has(name)) continue;
        if (clause.target) {
          const target = doc.sliceString(clause.target.from, clause.target.to);
          if (targetUsed(clause.body, target, doc)) continue;
        }
        findings.push({ from: clause.exception.from, to: clause.exception.to });
      }
    },
  });
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_BROAD_EXCEPTION_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_BROAD_EXCEPTION_INSPECTION);

/** Reports overly broad `except` clauses on Python documents as local diagnostics. */
export function pythonBroadExceptionExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonBroadExceptionInspection]);
}

export const pythonBroadExceptionInspection = pythonSyntaxInspection<BroadExceptionFinding>({
  producer: PYTHON_BROAD_EXCEPTION_PRODUCER,
  debugName: "pythonBroadException",
  isOn,
  find: (state, tree) => broadExceptionFindings(state, tree),
  report: (doc: Text, findings: readonly BroadExceptionFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: BroadExceptionFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "info",
        message: tx`Too broad exception clause`,
        source: SOURCE,
        code: PYTHON_BROAD_EXCEPTION_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  keepFactsOnSchedule: true,
  controls: () => [
    inspectionControlProviders.of((view, id) =>
      suppressControls(view, id, latestSyntaxFacts(view, PYTHON_BROAD_EXCEPTION_PRODUCER)),
    ),
  ],
});
