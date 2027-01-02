/**
 * IntelliJ's LongLiteralsEndingWithLowercaseL inspection: reports a `long` literal such as `100l`,
 * whose suffix is easily read as the digit one, and offers "Replace 'l' with 'L'".
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { IterMode, type Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION,
  JAVA_LONG_LITERAL_LOWERCASE_L_PRODUCER,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INTENTION_ID = "java.uppercaseLongSuffix";
const INSPECT_DELAY = 300;

const isOn = () =>
  inspectionProfile()[JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION]?.enabled ??
  enabledByDefault(JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION);

/** A `long` literal with a lowercase suffix; offsets are in the document. */
export interface LowercaseLongLiteral {
  from: number;
  to: number;
  text: string;
}

/** Every `long` literal of `state` that ends with a lowercase `l` and touches `from..to`, in document order. */
export function lowercaseLongLiterals(
  state: EditorState,
  tree: Tree = syntaxTree(state),
  from = 0,
  to = state.doc.length,
): LowercaseLongLiteral[] {
  const out: LowercaseLongLiteral[] = [];
  tree.iterate({
    from,
    to,
    // Not the code injected into string literals.
    mode: IterMode.IgnoreMounts,
    enter(ref) {
      if (ref.name !== "IntegerLiteral") return;
      const text = state.doc.sliceString(ref.from, ref.to);
      if (text.endsWith("l")) out.push({ from: ref.from, to: ref.to, text });
    },
  });
  return out;
}

/** The fix for each `long` literal with a lowercase suffix that touches `from..to`, unless `problem` is another one. */
export function javaLongLiteralLowercaseLFixes(
  view: EditorView,
  from: number,
  to: number,
  problem?: Diagnostic,
): ContributedIntention[] {
  const { state } = view;
  // A type error covers the same literal, and Apply Quick Fix runs the first fix it gets.
  if (problem && problem.code !== JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION) return [];
  if (state.readOnly || docOf(view)?.readOnly || !isOn()) return [];
  return lowercaseLongLiterals(state, syntaxTree(state), from, to).map((literal) => ({
    id: INTENTION_ID,
    label: tx("Replace 'l' with 'L'"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== state.doc || view.state.readOnly || docOf(view)?.readOnly) return;
      view.dispatch({
        changes: { from: literal.to - 1, to: literal.to, insert: "L" },
        userEvent: "input",
        scrollIntoView: true,
      });
    },
  }));
}

/** The action at the caret: write the suffix of the `long` literal there in upper case. */
export function javaLongLiteralLowercaseLIntentions(view: EditorView): ContributedIntention[] {
  const { empty, head } = view.state.selection.main;
  return empty ? javaLongLiteralLowercaseLFixes(view, head, head) : [];
}

class LongLiteralLowercaseLPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_LONG_LITERAL_LOWERCASE_L_PRODUCER);
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
    this.schedule();
  }

  update(u: ViewUpdate) {
    // The grammar can load, or finish a long file, after the file is opened.
    if (u.docChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offProfile();
    this.release?.();
  }

  private publish(items: Diagnostic[]) {
    if (!this.path) return;
    setFileDiagnostics(this.path, JAVA_LONG_LITERAL_LOWERCASE_L_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc || isLibrarySource(doc)) return;
    if (!isOn()) {
      this.publish([]);
      return;
    }
    const { state } = this.view;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    this.publish(
      lowercaseLongLiterals(state, tree).map(({ from, to, text }) => ({
        range: offsetsToRange(state.doc, from, to),
        severity: "warning",
        message: tx`'long' literal ${text} ends with lowercase 'l'`,
        source: "Java",
        code: JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION,
      })),
    );
  }
}

/** Reports `long` literals that end with a lowercase `l` in Java files. */
export function longLiteralLowercaseLExtension(): Extension {
  return ViewPlugin.fromClass(LongLiteralLowercaseLPlugin);
}
