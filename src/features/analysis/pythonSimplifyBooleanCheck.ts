/**
 * PyCharm's "Redundant boolean variable check": comparisons with `True`, `False`, `[]` (and `0`
 * unless the option ignores it) in `if`, `elif` and `while` conditions, which can be written as
 * the value itself or its negation. Syntax only: `is` and `is not` are left alone.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  inspectionControlProviders,
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { inspectionsAt } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  inspectionOption,
  inspectionProfile,
  PYTHON_SIMPLIFY_BOOLEAN_CHECK_INSPECTION,
  PYTHON_SIMPLIFY_BOOLEAN_CHECK_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { nodesNamed } from "./pythonNodes";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxInspection,
  pythonSyntaxExtensions,
} from "./pythonSyntaxRunner";

const IGNORE_ZERO = "ignoreComparisonToZero";
const PYTHON_SOURCE = "Python";

export interface SimplifyBooleanCheckFinding {
  from: number;
  to: number;
  /** With a space where the operand would touch a word: `if(x)==False` becomes `if not (x)`. */
  replacement: string;
}

type LiteralKind = "truthy" | "falsey";

function literalKind(text: string, ignoreComparisonToZero: boolean): LiteralKind | null {
  if (text === "True") return "truthy";
  if (text === "False" || text === "[]") return "falsey";
  if (!ignoreComparisonToZero && text === "0") return "falsey";
  return null;
}

function hasError(node: SyntaxNode): boolean {
  let error = node.type.isError;
  if (!error)
    node.cursor().iterate((n) => {
      if (n.type.isError) {
        error = true;
        return false;
      }
      return true;
    });
  return error;
}

function visitExpression(
  state: EditorState,
  node: SyntaxNode,
  ignoreComparisonToZero: boolean,
  out: SimplifyBooleanCheckFinding[],
): void {
  if (node.type.isError) return;
  if (node.name === "ParenthesizedExpression") {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "Comment") continue;
      const text = state.sliceDoc(child.from, child.to);
      if (text === "(" || text === ")") continue;
      visitExpression(state, child, ignoreComparisonToZero, out);
    }
    return;
  }
  if (node.name === "UnaryExpression") {
    let negated = false;
    for (let child = node.firstChild; child; child = child.nextSibling)
      if (state.sliceDoc(child.from, child.to) === "not") negated = true;
    if (!negated) return;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "Comment") continue;
      if (state.sliceDoc(child.from, child.to) === "not") continue;
      visitExpression(state, child, ignoreComparisonToZero, out);
    }
    return;
  }
  if (node.name !== "BinaryExpression") return;
  // Comments inside a parenthesized expression are siblings of the operands.
  const children: SyntaxNode[] = [];
  let comment = false;
  for (let child = node.firstChild; child; child = child.nextSibling)
    if (child.name === "Comment") comment = true;
    else children.push(child);
  if (children.length < 3 || children.some((child) => child.type.isError)) return;
  const left = children[0]!;
  const right = children[children.length - 1]!;
  const middle = children.slice(1, -1);
  if (
    middle.some((child) => {
      const text = state.sliceDoc(child.from, child.to);
      return text === "and" || text === "or";
    })
  ) {
    visitExpression(state, left, ignoreComparisonToZero, out);
    visitExpression(state, right, ignoreComparisonToZero, out);
    return;
  }
  // Dropping an operand would drop a comment next to it.
  if (comment || middle.length !== 1 || middle[0]!.name !== "CompareOp") return;
  const op = state.sliceDoc(middle[0]!.from, middle[0]!.to);
  if (op !== "==" && op !== "!=") return;
  // A chained comparison (`a < b == True`) has another comparison as a direct operand.
  if (left.name === "BinaryExpression" || right.name === "BinaryExpression") return;
  const leftText = state.sliceDoc(left.from, left.to);
  const rightText = state.sliceDoc(right.from, right.to);
  const leftLiteral = literalKind(leftText, ignoreComparisonToZero);
  const rightLiteral = literalKind(rightText, ignoreComparisonToZero);
  // A comparison between two literals is constant, and without a literal there is nothing to drop.
  if ((leftLiteral === null && rightLiteral === null) || (leftLiteral !== null && rightLiteral !== null)) return;
  const positive = (op === "==") !== (leftLiteral === "falsey" || rightLiteral === "falsey");
  const result = `${positive ? "" : "not "}${leftLiteral !== null ? rightText : leftText}`;
  const touches = (before: string, after: string) => /[\p{L}\p{N}_]$/u.test(before) && /^[\p{L}\p{N}_]/u.test(after);
  const before = touches(state.sliceDoc(Math.max(0, node.from - 2), node.from), result) ? " " : "";
  const after = touches(result, state.sliceDoc(node.to, node.to + 2)) ? " " : "";
  out.push({ from: node.from, to: node.to, replacement: before + result + after });
}

function scanStatement(
  state: EditorState,
  statement: SyntaxNode,
  ignoreComparisonToZero: boolean,
  out: SimplifyBooleanCheckFinding[],
): void {
  const conditions: SyntaxNode[] = [];
  for (let child = statement.firstChild; child; child = child.nextSibling) {
    if (child.name === "Body" || child.name === "Comment") continue;
    // An error in the header makes the condition's parse unreliable; a body error does not.
    if (hasError(child)) return;
    const text = state.sliceDoc(child.from, child.to);
    if (text === "if" || text === "elif" || text === "else" || text === "while") continue;
    conditions.push(child);
  }
  for (const condition of conditions) visitExpression(state, condition, ignoreComparisonToZero, out);
}

/** Comparisons in the `if`, `elif` and `while` conditions of `state` that can be simplified. */
export function simplifyBooleanCheckFindings(
  state: EditorState,
  ignoreComparisonToZero = true,
  tree?: Tree,
): SimplifyBooleanCheckFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const out: SimplifyBooleanCheckFinding[] = [];
  for (const name of ["IfStatement", "WhileStatement"]) {
    for (const node of nodesNamed(tree, name)) scanStatement(state, node, ignoreComparisonToZero, out);
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_SIMPLIFY_BOOLEAN_CHECK_INSPECTION]?.enabled ??
  enabledByDefault(PYTHON_SIMPLIFY_BOOLEAN_CHECK_INSPECTION);

/** Reports redundant boolean checks in Python documents and replaces them from `Alt+Enter`. */
export function pythonSimplifyBooleanCheckExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonSimplifyBooleanCheckInspection]);
}

export const pythonSimplifyBooleanCheckInspection = pythonSyntaxInspection<SimplifyBooleanCheckFinding>({
  producer: PYTHON_SIMPLIFY_BOOLEAN_CHECK_PRODUCER,
  debugName: "pythonSimplifyBooleanCheck",
  isOn,
  find: (state, tree, profile) =>
    simplifyBooleanCheckFindings(
      state,
      inspectionOption(profile, PYTHON_SIMPLIFY_BOOLEAN_CHECK_INSPECTION, IGNORE_ZERO),
      tree,
    ),
  report: (doc: Text, findings: readonly SimplifyBooleanCheckFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: SimplifyBooleanCheckFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "info",
        message: tx`Expression can be simplified`,
        source: PYTHON_SOURCE,
        code: PYTHON_SIMPLIFY_BOOLEAN_CHECK_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_SIMPLIFY_BOOLEAN_CHECK_INSPECTION);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<SimplifyBooleanCheckFinding>(view, PYTHON_SIMPLIFY_BOOLEAN_CHECK_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const { doc } = current;
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        if (from > finding.to || to < finding.from) continue;
        const pos = Math.max(finding.from, Math.min(finding.to, from));
        if (!reports(doc, pos)) continue;
        out.push({
          id: `python.simplifyBooleanCheck:${finding.from}:${finding.to}`,
          label: tx`Replace boolean expression with '${finding.replacement.trim()}'`,
          quickFix: true,
          run: () => {
            // The document or profile may have changed while the popup was open.
            if (view.state.readOnly || view.state.doc !== doc) return;
            const now = inspectionProfile();
            if (!isOn(now)) return;
            const still = simplifyBooleanCheckFindings(
              view.state,
              inspectionOption(now, PYTHON_SIMPLIFY_BOOLEAN_CHECK_INSPECTION, IGNORE_ZERO),
            ).find((f) => f.from === finding.from && f.to === finding.to && f.replacement === finding.replacement);
            if (!still || !reports(view.state.doc, still.from)) return;
            view.dispatch({
              changes: { from: still.from, to: still.to, insert: still.replacement },
              userEvent: "input",
            });
          },
        });
      }
      return out;
    };

    const suppress = inspectionControlProviders.of((view, id) =>
      suppressControls(view, id, latestSyntaxFacts(view, PYTHON_SIMPLIFY_BOOLEAN_CHECK_PRODUCER)),
    );
    return [
      suppress,
      quickFixProviders.of((view, from, to) => fixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  },
});
