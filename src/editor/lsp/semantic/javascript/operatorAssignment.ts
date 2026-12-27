/**
 * WebStorm's operator assignment inspection and intention.
 *
 * `x = x + 1` and `obj.count = obj.count * 2` are reported as "Assignment can be replaced with
 * operator assignment", with the quick fix `Replace '=' with '+='` (and so on for the other
 * arithmetic, shift and bitwise operators). The target must be a variable or a plain property
 * access without calls, computed keys, optional chains or type assertions, and the binary
 * expression must start with that same target. Assignments that reassign the target or one of its
 * bases, comments inside the expression and incomplete code are left alone.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { NodeProp, type SyntaxNode, type Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JS_OPERATOR_ASSIGNMENT_INSPECTION,
  JS_OPERATOR_ASSIGNMENT_PRODUCER,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { COMMENTS, content, type Source } from "./flipIf";

const INTENTION_ID = "javascript.replaceWithOperatorAssignment";
const INSPECT_DELAY = 300;
const OPERATORS = new Set(["+", "-", "*", "/", "%", "**", "<<", ">>", ">>>", "&", "|", "^"]);
const PROPERTIES = new Set(["PropertyName", "PrivatePropertyName"]);

/** Off unless the profile turns it on; the intention at the caret is offered either way. */
const isOn = () =>
  inspectionProfile()[JS_OPERATOR_ASSIGNMENT_INSPECTION]?.enabled ??
  enabledByDefault(JS_OPERATOR_ASSIGNMENT_INSPECTION);

export interface OperatorAssignment {
  /** The whole assignment expression. */
  from: number;
  to: number;
  /** The binary operator, e.g. `+`. */
  operator: string;
  /** The edit that turns `target = target <op> rhs` into `target <op>= rhs`. */
  change: { from: number; to: number; insert: string };
  /** Where the caret goes after `change`. */
  caret: number;
}

/** Whitespace-insensitive text, for comparing a member chain with its copy on the right. */
const compact = (text: string) => text.replace(/\s+/g, "");

function hasCommentOrError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name, type }) => {
    if (COMMENTS.includes(name) || type.isError) found = true;
  });
  return found;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

/** A variable or a chain of plain property accesses: `x`, `obj.x`, `a.b.c`, `this.x`, `super.x`, `this.#x`. */
function isSimpleTarget(node: SyntaxNode): boolean {
  if (node.name === "VariableName") return true;
  if (node.name !== "MemberExpression") return false;
  const parts = childrenOf(node);
  if (parts.length !== 3) return false;
  const [object, dot, property] = parts;
  return (
    dot!.name === "." &&
    PROPERTIES.has(property!.name) &&
    (object!.name === "this" || object!.name === "super" || isSimpleTarget(object!))
  );
}

function unwrapParens(node: SyntaxNode): SyntaxNode {
  while (node.name === "ParenthesizedExpression") node = content(node);
  return node;
}

/** The target and its bases: `x`, `obj`, `obj.x`, `a`, `a.b`, `a.b.c`. */
function targetPaths(target: SyntaxNode, source: Source): Set<string> {
  const paths = new Set<string>();
  let root = target;
  for (let node: SyntaxNode | null = target; node?.name === "MemberExpression"; node = node.firstChild) {
    paths.add(compact(source(node.from, node.to)));
    root = node.firstChild!;
  }
  if (root.name === "VariableName") paths.add(compact(source(root.from, root.to)));
  return paths;
}

/** The paths an assignment target writes to, including the variables of a destructuring pattern. */
function assignedPaths(target: SyntaxNode, source: Source): string[] {
  if (target.name === "VariableName" || target.name === "MemberExpression")
    return [compact(source(target.from, target.to))];
  const paths = new Set<string>();
  target.cursor().iterate(({ name, from, to }) => {
    if (["VariableName", "VariableDefinition", "PropertyDefinition", "MemberExpression"].includes(name))
      paths.add(compact(source(from, to)));
  });
  return [...paths];
}

/** Whether the RHS assigns to, updates or deletes the target or one of its bases. */
function reassigns(rhs: SyntaxNode, target: SyntaxNode, source: Source): boolean {
  const paths = targetPaths(target, source);
  const hits = (node: SyntaxNode) => assignedPaths(node, source).some((path) => paths.has(path));
  let found = false;
  rhs.cursor().iterate(({ name, from, to, node }) => {
    if (found) return;
    if (name === "AssignmentExpression") found = hits(node.firstChild!);
    else if (name === "UnaryExpression") found = /^(\+\+|--|delete\b)/.test(source(from, to)) && hits(node.lastChild!);
    else if (name === "PostfixExpression") found = /(\+\+|--)$/.test(source(from, to)) && hits(node.firstChild!);
  });
  return found;
}

/**
 * The operator assignment at `node`, when it is one. Positions in `node` are local to `offset`:
 * 0 in the main tree, the overlay's start in a Svelte expression.
 */
export function operatorAssignmentOf(node: SyntaxNode, source: Source, offset = 0): OperatorAssignment | null {
  if (node.name !== "AssignmentExpression" || hasCommentOrError(node)) return null;
  const equals = node.getChild("Equals");
  const target = node.firstChild;
  const rhs = node.lastChild;
  if (!equals || !target || !rhs) return null;
  if (target.from >= equals.from || target.to > equals.from || equals.to > rhs.from) return null;
  if (!isSimpleTarget(target)) return null;
  if (rhs.name !== "BinaryExpression") return null;

  const operator = rhs.getChild("ArithOp") ?? rhs.getChild("BitOp");
  const left = rhs.firstChild;
  const right = rhs.lastChild;
  if (!operator || !left || !right) return null;
  if (left.from >= operator.from || left.to > operator.from || operator.to > right.from) return null;
  const symbol = source(operator.from, operator.to);
  if (!OPERATORS.has(symbol)) return null;

  const leftTarget = unwrapParens(left);
  if (!isSimpleTarget(leftTarget)) return null;
  if (compact(source(leftTarget.from, leftTarget.to)) !== compact(source(target.from, target.to))) return null;
  if (reassigns(rhs, target, source)) return null;

  // Keep the whitespace between the binary operator and the right operand, so a line break or
  // aligned continuation stays as written; the right operand itself is kept verbatim.
  const spacing = source(operator.to, right.from);
  return {
    from: offset + node.from,
    to: offset + node.to,
    operator: symbol,
    change: { from: offset + equals.from, to: offset + right.from, insert: `${symbol}=${spacing}` },
    caret: offset + equals.from + symbol.length + 1,
  };
}

/** Visits `tree` and the expressions a mixed parser (Svelte) mounted on top of it. */
function collect(
  tree: Tree,
  offset: number,
  doc: Text,
  treeLength: number,
  docLength: number,
  out: OperatorAssignment[],
): void {
  const source: Source = (from, to) => doc.sliceString(offset + from, offset + to);
  tree.iterate({
    enter(ref) {
      // Overlaid trees (Svelte's `{…}`) are not visited by `iterate`, so recurse into their mounts.
      if (ref.tree) {
        const mounted = ref.node.prop(NodeProp.mounted);
        const start = mounted?.overlay?.[0];
        if (mounted && start) collect(mounted.tree, offset + ref.from + start.from, doc, treeLength, docLength, out);
      }
      if (ref.name !== "AssignmentExpression") return;
      // The rest of a long file may not be parsed yet.
      if (offset + ref.to >= treeLength && treeLength < docLength) return;
      const found = operatorAssignmentOf(ref.node, source, offset);
      if (found) out.push(found);
    },
  });
}

/** Every `target = target <op> rhs` assignment in `state`, in document order. */
export function operatorAssignments(state: EditorState, tree: Tree = syntaxTree(state)): OperatorAssignment[] {
  const out: OperatorAssignment[] = [];
  collect(tree, 0, state.doc, tree.length, state.doc.length, out);
  return out.sort((a, b) => a.from - b.from);
}

/** The innermost operator assignment whose `=` or expression contains `pos`. */
export function operatorAssignmentAt(state: EditorState, pos: number): OperatorAssignment | null {
  const tree = syntaxTree(state);
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const seen = new Set<string>();
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== "AssignmentExpression" || pos < node.from || pos > node.to) continue;
      const key = `${node.from}:${node.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!parsedTo(state, node.to)) continue;
      const found = operatorAssignmentOf(node, source);
      if (found) return found;
    }
  }
  return null;
}

function labelFor(operator: string): string {
  return tx`Replace '=' with '${operator}='`;
}

function apply(view: EditorView, found: OperatorAssignment) {
  view.dispatch({
    changes: found.change,
    selection: { anchor: found.caret },
    userEvent: "input",
    scrollIntoView: true,
  });
}

function rewriteAt(state: EditorState, pos: number): Rewrite | null {
  const found = operatorAssignmentAt(state, pos);
  return found ? { ...found.change, caret: found.caret } : null;
}

/** The action at the caret: replace `=` with the matching compound assignment. */
export function operatorAssignmentIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const found = operatorAssignmentAt(state, state.selection.main.head);
  if (!found) return [];
  return rewriteIntention(view, INTENTION_ID, labelFor(found.operator), rewriteAt);
}

function fixOf(view: EditorView, found: OperatorAssignment, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: labelFor(found.operator),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      apply(view, found);
    },
  };
}

/** The fix for each operator assignment of the diagnostic range `from..to`. */
export function operatorAssignmentFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  return operatorAssignments(state)
    .filter((found) => found.from <= to && found.to >= from)
    .map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: OperatorAssignment): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "warning",
    message: tx("Assignment can be replaced with operator assignment"),
    source: "JavaScript and TypeScript",
    code: JS_OPERATOR_ASSIGNMENT_INSPECTION,
  };
}

class OperatorAssignmentPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JS_OPERATOR_ASSIGNMENT_PRODUCER);
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.docChanged) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offProfile();
    this.release?.();
  }

  private publish(items: Diagnostic[]) {
    if (!this.path) return;
    setFileDiagnostics(this.path, JS_OPERATOR_ASSIGNMENT_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc || isLibrarySource(doc)) return;
    if (!isOn()) {
      this.publish([]);
      return;
    }
    const state = this.view.state;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    this.publish(operatorAssignments(state, tree).map((found) => diagnosticOf(state.doc, found)));
  }
}

/** Reports `x = x + 1` as "Assignment can be replaced with operator assignment" in JavaScript-family files. */
export function operatorAssignmentExtension(): Extension {
  return ViewPlugin.fromClass(OperatorAssignmentPlugin);
}
