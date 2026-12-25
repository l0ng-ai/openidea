/**
 * PyCharm's "Using equality operators to compare with None": `x == None` and `x != None`,
 * which should be written with `is` and `is not`. Syntax only: only the right operand is
 * checked, so `None == x` is left alone (the Flip comparison action turns it into `x == None`).
 * PyCharm asks the type of the left operand for its own `__eq__`; here the places where one is
 * usual are left alone.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import {
  inspectionControlProviders,
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspRequest } from "@/editor/lsp/lsp";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  PYTHON_COMPARISON_WITH_NONE_INSPECTION,
  PYTHON_COMPARISON_WITH_NONE_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;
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
export function comparisonWithNoneFindings(state: EditorState): ComparisonWithNoneFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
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

interface LatestFindings {
  doc: Text;
  findings: ComparisonWithNoneFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Reports `== None` and `!= None` in Python documents and replaces the operator from `Alt+Enter`. */
export function pythonComparisonWithNoneExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_COMPARISON_WITH_NONE_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_COMPARISON_WITH_NONE_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = comparisonWithNoneFindings(view.state);
      if (!findings.length) {
        clear();
        return;
      }
      try {
        const facts = await lspRequest(() => commands.docPythonFacts(ctx.doc));
        if (destroyed || current !== generation || view.state.doc !== doc) return;
        const now = inspectionProfile();
        if (!isOn(now)) {
          clear();
          return;
        }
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
        latestFindings.set(view, { doc, findings: visible });
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_COMPARISON_WITH_NONE_PRODUCER, [
          ...applyProfile(now, PYTHON_COMPARISON_WITH_NONE_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonComparisonWithNone]", e);
      }
    };

    const schedule = (delay = DEBOUNCE_MS) => {
      clearTimeout(timer);
      generation++;
      latestFindings.delete(view);
      latestFacts.delete(view);
      timer = setTimeout(() => void run(), delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    void run();
    return {
      update: (update) => {
        if (update.docChanged) schedule();
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offProfile();
        latestFindings.delete(view);
        latestFacts.delete(view);
        release();
      },
    };
  });

  const reports = (doc: Text, pos: number) =>
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_COMPARISON_WITH_NONE_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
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
    plugin,
    inspectionControlProviders.of((view, id) => suppressControls(view, id, latestFacts.get(view))),
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
