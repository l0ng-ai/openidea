/**
 * PyCharm's "Assignment can be replaced with augmented assignment": `x = x + 1`, which can be
 * written `x += 1`. Syntax only: the other operand must be a literal, because the check cannot
 * know whether `x += y` mutates a list in place where `x = x + y` creates a new one.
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
  PYTHON_AUGMENT_ASSIGNMENT_INSPECTION,
  PYTHON_AUGMENT_ASSIGNMENT_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;
const PYTHON_SOURCE = "Python";

/** Binary operators that Python also has as augmented assignments. */
const OPERATORS = new Set(["+", "-", "*", "/", "//", "%", "**", "&", "|", "^", "<<", ">>"]);
/** Operators for which either operand may be the target. */
const COMMUTATIVE = new Set(["+", "*", "|", "&"]);
/** Single-token literals the other operand may be. */
const LITERALS = new Set(["Number", "String", "Boolean", "None"]);

export interface AugmentAssignmentFinding {
  /** The assignment statement the problem is reported on. */
  from: number;
  to: number;
  /** The text that replaces `[from, to)`: the augmented assignment. */
  replacement: string;
  /** End of the target variable name. */
  targetEnd: number;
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

function hasComment(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "Comment") {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

/** No line break or backslash continuation between two parts of the statement. */
function sameLine(doc: Text, from: number, to: number): boolean {
  const gap = doc.sliceString(from, to);
  return !gap.includes("\n") && !gap.includes("\r") && !gap.includes("\\");
}

/** A plain literal that can be the other operand: a number, string, `True`/`False`, `None` or plain f-string. */
function isLiteral(node: SyntaxNode): boolean {
  if (LITERALS.has(node.name)) return true;
  // A string with replacement fields is FormatString with children; `f"abc"` has none.
  return node.name === "FormatString" && !node.firstChild;
}

function findingForAssignment(node: SyntaxNode, doc: Text): AugmentAssignmentFinding | null {
  if (hasError(node) || hasComment(node)) return null;
  const parts = childrenOf(node);
  if (parts.length !== 3) return null;
  const [targetNode, assignOp, value] = parts;
  if (targetNode!.name !== "VariableName" || assignOp!.name !== "AssignOp" || value!.name !== "BinaryExpression")
    return null;
  if (doc.sliceString(assignOp!.from, assignOp!.to) !== "=") return null;
  if (!sameLine(doc, targetNode!.to, assignOp!.from) || !sameLine(doc, assignOp!.to, value!.from)) return null;
  if (hasError(value!) || hasComment(value!)) return null;
  const binaryParts = childrenOf(value!);
  if (binaryParts.length !== 3) return null;
  const [left, operatorNode, right] = binaryParts;
  if (operatorNode!.name !== "ArithOp" && operatorNode!.name !== "BitOp") return null;
  const operator = doc.sliceString(operatorNode!.from, operatorNode!.to);
  if (!OPERATORS.has(operator)) return null;
  if (!sameLine(doc, left!.to, operatorNode!.from) || !sameLine(doc, operatorNode!.to, right!.from)) return null;
  const target = doc.sliceString(targetNode!.from, targetNode!.to);
  const leftText = doc.sliceString(left!.from, left!.to);
  let other: SyntaxNode;
  if (left!.name === "VariableName" && leftText === target) {
    if (!isLiteral(right!)) return null;
    other = right!;
  } else {
    if (!COMMUTATIVE.has(operator)) return null;
    if (right!.name !== "VariableName" || doc.sliceString(right!.from, right!.to) !== target) return null;
    // `"a" + x` joins in this order only, so swapping needs a number.
    if (left!.name !== "Number" && left!.name !== "Boolean") return null;
    other = left!;
  }
  return {
    from: node.from,
    to: node.to,
    replacement: `${target} ${operator}= ${doc.sliceString(other.from, other.to)}`,
    targetEnd: targetNode!.to,
  };
}

/** Assignments in `state` whose right side can be written as an augmented assignment, in source order. */
export function augmentAssignmentFindings(state: EditorState): AugmentAssignmentFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const out: AugmentAssignmentFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "AssignStatement") return;
      const finding = findingForAssignment(ref.node, doc);
      if (finding) out.push(finding);
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_AUGMENT_ASSIGNMENT_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_AUGMENT_ASSIGNMENT_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: AugmentAssignmentFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Reports assignments that can be written as augmented assignments and rewrites them from `Alt+Enter`. */
export function pythonAugmentAssignmentExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_AUGMENT_ASSIGNMENT_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_AUGMENT_ASSIGNMENT_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = augmentAssignmentFindings(view.state);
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
        const visible: AugmentAssignmentFinding[] = [];
        for (const finding of findings) {
          const diagnostic: Diagnostic = {
            range: offsetsToRange(doc, finding.from, finding.to),
            severity: "info",
            message: tx`Assignment can be replaced with an augmented assignment`,
            source: PYTHON_SOURCE,
            code: PYTHON_AUGMENT_ASSIGNMENT_INSPECTION,
          };
          if (isSuppressed(diagnostic, facts.suppressions)) continue;
          diagnostics.push(diagnostic);
          visible.push(finding);
        }
        latestFindings.set(view, { doc, findings: visible });
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_AUGMENT_ASSIGNMENT_PRODUCER, [
          ...applyProfile(now, PYTHON_AUGMENT_ASSIGNMENT_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonAugmentAssignment]", e);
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
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_AUGMENT_ASSIGNMENT_INSPECTION);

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
        id: `python.augmentAssignment:${finding.from}:${finding.to}`,
        label: tx`Replace assignment with augmented assignment`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const now = inspectionProfile();
          if (!isOn(now)) return;
          const still = augmentAssignmentFindings(view.state).find(
            (f) => f.from === finding.from && f.to === finding.to && f.replacement === finding.replacement,
          );
          if (!still || !reports(view.state.doc, still.from)) return;
          view.dispatch({
            changes: { from: still.from, to: still.to, insert: still.replacement },
            selection: { anchor: still.from + still.replacement.length },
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
