/**
 * IntelliJ's UnnecessaryLabelOnBreakStatement inspection: reports a `break label;` whose label names
 * the innermost loop or `switch` the break already leaves, such as `outer: for (...) { break outer; }`,
 * and offers "Remove label" to write `break;`.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION,
  JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { CLASS_BODIES } from "./reassigned";

const INTENTION_ID = "java.removeUnnecessaryLabelOnBreak";
const INSPECT_DELAY = 300;
/** Statements a `break` leaves without a label. */
const BREAKABLE = new Set(["ForStatement", "EnhancedForStatement", "WhileStatement", "DoStatement", "SwitchStatement"]);
/** Nodes whose bodies have break targets of their own. */
const BARRIERS = new Set(["LambdaExpression", ...CLASS_BODIES]);

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION]?.enabled ??
  enabledByDefault(JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION);

/** A `break` whose label duplicates the loop or `switch` it already leaves; offsets are in the document. */
export interface UnnecessaryLabelOnBreakStatement {
  /** The label identifier after `break`. */
  label: string;
  /** Start of the label identifier (the diagnostic range). */
  from: number;
  /** End of the label identifier. */
  to: number;
  /** Start of the whole `break` statement. */
  breakFrom: number;
  /** End of the whole `break` statement. */
  breakTo: number;
  /** Start of the deletion that removes the label and its separating whitespace. */
  removeFrom: number;
  /** End of that deletion. */
  removeTo: number;
}

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** The loop or `switch` a break leaves, unless a lambda or class body lies between them. */
function breakableAncestor(node: SyntaxNode): SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (BARRIERS.has(parent.name)) return null;
    if (BREAKABLE.has(parent.name)) return parent;
  }
  return null;
}

/** The label and the whitespace to delete; comments between `break` and the label stay. */
function removal(doc: Text, keywordTo: number, labelFrom: number, labelTo: number): { from: number; to: number } {
  const gap = doc.sliceString(keywordTo, labelFrom);
  if (!gap.includes("//") && !gap.includes("/*")) return { from: keywordTo, to: labelTo };
  // Keep the comment and the layout around it. When the label starts its line, only the label goes;
  // otherwise drop the one space that separated it so `break /* c */;` stays tidy.
  const startsLine = /[\r\n][ \t]*$/.test(gap);
  const previous = startsLine || labelFrom === 0 ? "" : doc.sliceString(labelFrom - 1, labelFrom);
  const from = previous === " " || previous === "\t" ? labelFrom - 1 : labelFrom;
  return { from, to: labelTo };
}

function findingOf(node: SyntaxNode, doc: Text): UnnecessaryLabelOnBreakStatement | null {
  if (node.name !== "BreakStatement" || hasError(node)) return null;
  const keyword = node.getChild("break");
  const labelNode = node.getChild("Label");
  if (!keyword || !labelNode) return null;
  if (doc.sliceString(keyword.from, keyword.to) !== "break") return null;
  if (keyword.to > labelNode.from || labelNode.to > node.to) return null;
  // A malformed `break label` without its semicolon is not reported.
  if (doc.sliceString(node.to - 1, node.to) !== ";") return null;
  const target = breakableAncestor(node);
  const labeled = target?.parent;
  if (!labeled || labeled.name !== "LabeledStatement") return null;
  const declared = labeled.getChild("Label");
  if (!declared) return null;
  const label = doc.sliceString(labelNode.from, labelNode.to);
  if (!label || doc.sliceString(declared.from, declared.to) !== label) return null;
  const { from, to } = removal(doc, keyword.to, labelNode.from, labelNode.to);
  return {
    label,
    from: labelNode.from,
    to: labelNode.to,
    breakFrom: node.from,
    breakTo: node.to,
    removeFrom: from,
    removeTo: to,
  };
}

/** Every unnecessary label on a `break` statement in `state`, in document order. */
export function unnecessaryLabelOnBreakStatements(
  state: EditorState,
  tree: Tree = syntaxTree(state),
): UnnecessaryLabelOnBreakStatement[] {
  const out: UnnecessaryLabelOnBreakStatement[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "BreakStatement") return;
      // The rest of a long file may not be parsed yet.
      if (ref.to >= tree.length && tree.length < state.doc.length) return;
      const found = findingOf(ref.node, state.doc);
      if (found) out.push(found);
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

/** The unnecessary break label whose statement contains `pos`. */
export function unnecessaryLabelOnBreakStatementAt(
  state: EditorState,
  pos: number,
): UnnecessaryLabelOnBreakStatement | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolve(pos, side); node; node = node.parent) {
      if (node.name !== "BreakStatement" || pos < node.from || pos > node.to) continue;
      if (node.to >= tree.length && tree.length < state.doc.length) continue;
      const found = findingOf(node, state.doc);
      if (found) return found;
    }
  }
  return null;
}

function apply(view: EditorView, found: UnnecessaryLabelOnBreakStatement) {
  view.dispatch({
    changes: { from: found.removeFrom, to: found.removeTo, insert: "" },
    selection: { anchor: found.removeFrom },
    userEvent: "input",
    scrollIntoView: true,
  });
}

/** The action at the caret: remove the unnecessary label of the `break` statement. */
export function javaUnnecessaryLabelOnBreakStatementIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = unnecessaryLabelOnBreakStatementAt(state, state.selection.main.head);
  if (!found) return [];
  const doc = state.doc;
  return [
    {
      id: INTENTION_ID,
      label: tx("Remove label"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup waited for the language server.
        if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
        const current = unnecessaryLabelOnBreakStatementAt(view.state, view.state.selection.main.head);
        if (!current || current.from !== found.from || current.to !== found.to) return;
        apply(view, current);
      },
    },
  ];
}

function fixOf(view: EditorView, found: UnnecessaryLabelOnBreakStatement, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Remove label"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const current = unnecessaryLabelOnBreakStatements(view.state).find(
        (candidate) => candidate.from === found.from && candidate.to === found.to && candidate.label === found.label,
      );
      if (!current) return;
      apply(view, current);
    },
  };
}

/** The fix for each unnecessary label on a `break` statement of the diagnostic range `from..to`. */
export function javaUnnecessaryLabelOnBreakStatementFixes(
  view: EditorView,
  from: number,
  to: number,
): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  return unnecessaryLabelOnBreakStatements(state)
    .filter((found) => found.from <= to && found.to >= from)
    .map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: UnnecessaryLabelOnBreakStatement): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "warning",
    message: tx`Unnecessary label ${found.label} on break statement`,
    source: "Java",
    code: JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION,
  };
}

class UnnecessaryLabelOnBreakStatementPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_PRODUCER);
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
    setFileDiagnostics(this.path, JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_PRODUCER, items);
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
    const items = unnecessaryLabelOnBreakStatements(state, tree).map((found) => diagnosticOf(state.doc, found));
    const now = inspectionProfile();
    this.publish([...applyProfile(now, JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_PRODUCER, items)]);
  }
}

/** Reports unnecessary labels on `break` statements in Java files. */
export function unnecessaryLabelOnBreakStatementExtension(): Extension {
  return ViewPlugin.fromClass(UnnecessaryLabelOnBreakStatementPlugin);
}
