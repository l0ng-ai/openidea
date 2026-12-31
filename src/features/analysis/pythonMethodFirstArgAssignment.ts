/**
 * PyCharm's "Reassigning the first argument of a method": an assignment to the first
 * parameter (`self`, `cls`) of the nearest wrapping method, including targets inside
 * nested functions and nested function or class names. The check reads only the Python
 * syntax tree; `# noinspection` comments come from the parser's facts.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { inspectionControlProviders, offsetsToRange, type EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION,
  PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { nodesNamed } from "./pythonNodes";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import { latestSyntaxFacts, pythonSyntaxInspection, pythonSyntaxExtensions } from "./pythonSyntaxRunner";

/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const SOURCE = "Python";

export interface MethodFirstArgFinding {
  from: number;
  to: number;
  name: string;
}

interface Target {
  name: string;
  from: number;
  to: number;
}

/** Target expressions whose parts are target expressions of their own. */
const CONTAINERS = new Set(["TupleExpression", "ArrayExpression", "ParenthesizedExpression"]);

/** Collects the variable names a target expression binds; attribute and subscript targets are left out. */
function collectTargets(node: SyntaxNode, doc: Text, out: Target[]): void {
  if (node.name === "VariableName") {
    out.push({ name: doc.sliceString(node.from, node.to), from: node.from, to: node.to });
    return;
  }
  if (!CONTAINERS.has(node.name)) return;
  for (let child = node.firstChild; child; child = child.nextSibling) collectTargets(child, doc, out);
}

/** The target names of an assignment, including chained and annotated targets. */
function assignmentTargets(statement: SyntaxNode, doc: Text): Target[] {
  const children: SyntaxNode[] = [];
  for (let child = statement.firstChild; child; child = child.nextSibling) children.push(child);
  let lastAssign = -1;
  for (let i = children.length - 1; i >= 0; i--) {
    if (children[i]!.name === "AssignOp") {
      lastAssign = i;
      break;
    }
  }
  // An annotated assignment without a value (`self: int`) has no AssignOp: every child is a target.
  const end = lastAssign < 0 ? children.length : lastAssign;
  const out: Target[] = [];
  for (let i = 0; i < end; i++) {
    const child = children[i]!;
    if (child.name === "AssignOp") continue;
    collectTargets(child, doc, out);
  }
  return out;
}

/** The target names of an augmented assignment (`self += 1`). */
function updateTargets(statement: SyntaxNode, doc: Text): Target[] {
  const out: Target[] = [];
  for (let child = statement.firstChild; child; child = child.nextSibling) {
    if (child.name === "UpdateOp") break;
    collectTargets(child, doc, out);
  }
  return out;
}

/** The target names of a `for` statement, before its `in` keyword. */
function forTargets(statement: SyntaxNode, doc: Text): Target[] {
  const out: Target[] = [];
  let collecting = false;
  let foundIn = false;
  for (let child = statement.firstChild; child; child = child.nextSibling) {
    if (child.name === "for") {
      collecting = true;
      continue;
    }
    if (!collecting) continue;
    if (child.name === "in") {
      foundIn = true;
      break;
    }
    if (child.name === "Body") break;
    collectTargets(child, doc, out);
  }
  return foundIn ? out : [];
}

function hasError(node: SyntaxNode): boolean {
  if (node.type.isError) return true;
  let error = false;
  node.cursor().iterate((n) => {
    if (n.type.isError) error = true;
    return !error;
  });
  return error;
}

/** The `DecoratedStatement` wrapping `fn`, when it has decorators. */
export function decoratedStatement(fn: SyntaxNode): SyntaxNode | null {
  const parent = fn.parent;
  return parent && parent.name === "DecoratedStatement" ? parent : null;
}

/** Whether `fn` is defined directly in a class body, i.e. is a method of that class. */
function isMethod(fn: SyntaxNode): boolean {
  const decl = decoratedStatement(fn) ?? fn;
  const body = decl.parent;
  return !!body && body.name === "Body" && body.parent?.name === "ClassDefinition";
}

/** Whether `fn` carries a plain `@staticmethod` decorator. */
function isStaticMethod(fn: SyntaxNode, doc: Text): boolean {
  const decorated = decoratedStatement(fn);
  if (!decorated) return false;
  for (let child = decorated.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Decorator") continue;
    let name: SyntaxNode | null = null;
    let plain = true;
    for (let part = child.firstChild; part; part = part.nextSibling) {
      if (part.name === "At" || part.name === "Comment") continue;
      if (name || part.name !== "VariableName") {
        plain = false;
        break;
      }
      name = part;
    }
    if (plain && name && doc.sliceString(name.from, name.to) === "staticmethod") return true;
  }
  return false;
}

/**
 * The method whose body contains `start`, climbing out of nested functions but stopping
 * at a class boundary. Static methods are skipped.
 */
function wrappingMethod(start: SyntaxNode, doc: Text): SyntaxNode | null {
  for (let node = start.parent; node; node = node.parent) {
    if (node.name === "ClassDefinition") return null;
    if (node.name !== "FunctionDefinition" || !isMethod(node)) continue;
    return isStaticMethod(node, doc) ? null : node;
  }
  return null;
}

/**
 * The first named parameter of `fn`, or null when the list is empty or its first
 * parameter is `*args`, `**kwargs`, a bare `*` or a `/`.
 */
function firstParam(fn: SyntaxNode, doc: Text): Target | null {
  let params: SyntaxNode | null = null;
  for (let child = fn.firstChild; child; child = child.nextSibling) {
    if (child.name === "ParamList") {
      params = child;
      break;
    }
  }
  if (!params) return null;
  for (let child = params.firstChild; child; child = child.nextSibling) {
    if (child.name === "(" || child.name === "Comment") continue;
    if (child.name !== "VariableName") return null;
    return { name: doc.sliceString(child.from, child.to), from: child.from, to: child.to };
  }
  return null;
}

/** The name a `def` or `class` definition binds. */
function definitionName(node: SyntaxNode, doc: Text): Target | null {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "VariableName") {
      return { name: doc.sliceString(child.from, child.to), from: child.from, to: child.to };
    }
  }
  return null;
}

/** Targets in `state` that assign the first parameter of their wrapping method. */
export function methodFirstArgFindings(state: EditorState, tree?: Tree): MethodFirstArgFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const findings: MethodFirstArgFinding[] = [];

  const firstParams = new Map<number, Target | null>();
  const firstOf = (method: SyntaxNode) => {
    let first = firstParams.get(method.from);
    if (first === undefined) {
      first = firstParam(method, doc);
      firstParams.set(method.from, first);
    }
    return first;
  };
  const check = (method: SyntaxNode, targets: Target[]) => {
    if (!targets.length) return;
    const first = firstOf(method);
    if (!first) return;
    for (const target of targets) {
      if (target.name === first.name) findings.push({ from: target.from, to: target.to, name: target.name });
    }
  };

  const visit = (node: SyntaxNode) => {
    if (node.name === "AssignStatement" || node.name === "UpdateStatement" || node.name === "ForStatement") {
      const method = wrappingMethod(node, doc);
      if (!method || hasError(node)) return;
      const targets =
        node.name === "AssignStatement"
          ? assignmentTargets(node, doc)
          : node.name === "UpdateStatement"
            ? updateTargets(node, doc)
            : forTargets(node, doc);
      check(method, targets);
    } else if (node.name === "FunctionDefinition" || node.name === "ClassDefinition") {
      const name = definitionName(node, doc);
      if (!name) return;
      const method = wrappingMethod(node, doc);
      if (method) check(method, [name]);
    }
  };
  for (const name of ["AssignStatement", "UpdateStatement", "ForStatement", "FunctionDefinition", "ClassDefinition"]) {
    for (const node of nodesNamed(tree, name)) visit(node);
  }
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

const isOn = (profile: ProfileOverrides) =>
  profile[PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION]?.enabled ??
  enabledByDefault(PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION);

/** Runs the inspection on Python documents and publishes its findings as local diagnostics. */
export function pythonMethodFirstArgAssignmentExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonMethodFirstArgAssignmentInspection]);
}

export const pythonMethodFirstArgAssignmentInspection = pythonSyntaxInspection<MethodFirstArgFinding>({
  producer: PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_PRODUCER,
  debugName: "pythonMethodFirstArgAssignment",
  isOn,
  maxLength: MAX_LENGTH,
  find: (state, tree) => methodFirstArgFindings(state, tree),
  report: (doc: Text, findings: readonly MethodFirstArgFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: MethodFirstArgFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Method's parameter '${finding.name}' reassigned`,
        source: SOURCE,
        code: PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_INSPECTION,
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
      suppressControls(view, id, latestSyntaxFacts(view, PYTHON_METHOD_FIRST_ARG_ASSIGNMENT_PRODUCER)),
    ),
  ],
});
