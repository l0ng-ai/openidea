/**
 * PyCharm's "Using equality operators to compare with None": `x == None` and `x != None`,
 * which should be written with `is` and `is not`. Syntax only: only the right operand is
 * checked, so `None == x` is left alone (the Flip comparison action turns it into `x == None`).
 * PyCharm asks the type of the left operand for its own `__eq__`; here the places where one is
 * usual are left alone.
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
  inspectionProfile,
  PYTHON_COMPARISON_WITH_NONE_INSPECTION,
  PYTHON_COMPARISON_WITH_NONE_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxInspection,
  pythonSyntaxExtensions,
} from "./pythonSyntaxRunner";

const PYTHON_SOURCE = "Python";

export interface ComparisonWithNoneFinding {
  from: number;
  to: number;
  operator: "==" | "!=";
  leftEnd: number;
  rightFrom: number;
}

/** The rewrite would lose a comment or touch code the parser could not read. */
function hasErrorOrComment(node: SyntaxNode): boolean {
  let bad = false;
  node.cursor().iterate((n) => {
    if (n.type.isError || n.name === "Comment") {
      bad = true;
      return false;
    }
    return true;
  });
  return bad;
}

/**
 * Whether `==` may build an expression here instead of comparing: SQLAlchemy columns
 * (`User.email == None`, `users.c.email == None`) and pandas or NumPy masks (`df[df.a == None]`,
 * `(a == None) & b`) overload it, and `is` would change the result.
 */
function mayBeOverloaded(node: SyntaxNode, left: SyntaxNode, source: string): boolean {
  if (left.name === "MemberExpression" && /^_?[A-Z]\w*[a-z]\w*\s*\.|\.\s*(?:c|columns)\s*[.[]/.test(source))
    return true;
  let at = node;
  for (let parent = node.parent; parent; at = parent, parent = parent.parent) {
    if (parent.name === "ParenthesizedExpression") continue;
    if (parent.name === "BinaryExpression" && parent.getChild("BitOp")) return true;
    if (parent.name === "UnaryExpression" && parent.getChild("BitOp")) return true;
    if (parent.name === "MemberExpression") return at.from > parent.firstChild!.to;
    return parent.name === "ArgList";
  }
  return false;
}

function replacementFor(operator: ComparisonWithNoneFinding["operator"]): string {
  return operator === "==" ? " is " : " is not ";
}

/** `expr == None` and `expr != None` in `state`, in source order. */
export function comparisonWithNoneFindings(state: EditorState, tree?: Tree): ComparisonWithNoneFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const out: ComparisonWithNoneFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "BinaryExpression") return;
      const node = ref.node;
      const left = node.firstChild;
      const op = left?.nextSibling;
      const right = op?.nextSibling;
      if (!left || !op || !right || right.nextSibling) return;
      if (op.name !== "CompareOp") return;
      const operator = state.sliceDoc(op.from, op.to);
      if (operator !== "==" && operator !== "!=") return;
      if (right.name !== "None") return;
      if (hasErrorOrComment(node) || mayBeOverloaded(node, left, state.sliceDoc(left.from, left.to))) return;
      // A line break or backslash between the operands would make the rewrite risky.
      const gap = state.sliceDoc(left.to, right.from);
      if (gap.includes("\n") || gap.includes("\r") || gap.includes("\\")) return;
      out.push({ from: node.from, to: node.to, operator, leftEnd: left.to, rightFrom: right.from });
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_COMPARISON_WITH_NONE_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_COMPARISON_WITH_NONE_INSPECTION);

/** Reports `== None` and `!= None` in Python documents and replaces the operator from `Alt+Enter`. */
export function pythonComparisonWithNoneExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonComparisonWithNoneInspection]);
}

export const pythonComparisonWithNoneInspection = pythonSyntaxInspection<ComparisonWithNoneFinding>({
  producer: PYTHON_COMPARISON_WITH_NONE_PRODUCER,
  debugName: "pythonComparisonWithNone",
  isOn,
  find: (state, tree) => comparisonWithNoneFindings(state, tree),
  report: (doc: Text, findings: readonly ComparisonWithNoneFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: ComparisonWithNoneFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "info",
        message: tx`Comparison with None performed with equality operators`,
        source: PYTHON_SOURCE,
        code: PYTHON_COMPARISON_WITH_NONE_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_COMPARISON_WITH_NONE_INSPECTION);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<ComparisonWithNoneFinding>(view, PYTHON_COMPARISON_WITH_NONE_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const { doc } = current;
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        if (from > finding.to || to < finding.from) continue;
        const pos = Math.max(finding.from, Math.min(finding.to, from));
        if (!reports(doc, pos)) continue;
        out.push({
          id: `python.comparisonWithNone:${finding.from}:${finding.to}`,
          label: tx`Replace equality`,
          quickFix: true,
          run: () => {
            // The document or profile may have changed while the popup was open.
            if (view.state.readOnly || view.state.doc !== doc) return;
            const now = inspectionProfile();
            if (!isOn(now)) return;
            const still = comparisonWithNoneFindings(view.state).find(
              (f) => f.from === finding.from && f.to === finding.to && f.operator === finding.operator,
            );
            if (!still || !reports(view.state.doc, still.from)) return;
            view.dispatch({
              changes: { from: still.leftEnd, to: still.rightFrom, insert: replacementFor(still.operator) },
              selection: { anchor: still.leftEnd + 1 },
              userEvent: "input",
            });
          },
        });
      }
      return out;
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_COMPARISON_WITH_NONE_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => fixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  },
});
