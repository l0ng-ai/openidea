/**
 * PhpStorm's PhpTraditionalSyntaxArrayLiteralInspection: reports traditional `array(…)` array
 * literals as "Traditional syntax array literal detected" and offers "Convert to short array
 * syntax", which rewrites the literal and the literals nested in it as `[…]`.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION,
  PHP_TRADITIONAL_ARRAY_LITERAL_PRODUCER,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { isMethodName, shortArrayChanges, traditionalArray } from "./shortArray";

/** Shared with `phpShortArrayIntentions`, which offers the same action from `array` to `(`. */
const INTENTION_ID = "php.shortArray";
const INSPECT_DELAY = 300;

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION]?.enabled ??
  enabledByDefault(PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION);

export interface TraditionalArrayLiteral {
  /** The whole `array(…)` literal. */
  from: number;
  to: number;
  /** Position of the opening `(`, where `shortArrayChanges` applies. */
  pos: number;
}

function collect(state: EditorState, tree: Tree, out: TraditionalArrayLiteral[]): void {
  tree.iterate({
    enter(ref) {
      if (ref.name !== "ArrayExpression") return;
      const keyword = ref.node.getChild("array");
      if (!keyword) return;
      const literal = traditionalArray(state, ref.node);
      if (literal) {
        out.push({ from: ref.from, to: ref.to, pos: literal.open.from });
        // Report the outermost literal only: the fix converts the nested ones with it.
        return false;
      }
      // `Foo::array(…)` is a method call, so its arguments may still hold literals to report;
      // an incomplete traditional literal is skipped with everything inside it.
      if (!isMethodName(state, keyword.from)) return false;
    },
  });
}

/** Every outermost traditional `array(…)` literal in `state`, in document order. */
export function traditionalArrayLiterals(
  state: EditorState,
  tree: Tree = syntaxTree(state),
): TraditionalArrayLiteral[] {
  const out: TraditionalArrayLiteral[] = [];
  collect(state, tree, out);
  return out;
}

function fixOf(view: EditorView, found: TraditionalArrayLiteral, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Convert to short array syntax"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const changes = shortArrayChanges(view.state, found.pos);
      if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
    },
  };
}

/** The fix for each traditional array literal overlapping the diagnostic range `from..to`. */
export function phpTraditionalArrayLiteralFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  const all = traditionalArrayLiterals(state);
  const exact = all.filter((found) => found.from === from && found.to === to);
  const inside = all.filter((found) => found.from >= from && found.to <= to);
  const matches = exact.length
    ? exact
    : inside.length
      ? inside
      : all.filter((found) => found.from <= to && found.to >= from);
  return matches.map((found) => fixOf(view, found, doc));
}

/**
 * The action at the caret, for positions inside the literal that the existing caret intention does
 * not cover (`phpShortArrayIntentions` offers the same row from `array` to `(`). Alt+Enter lists
 * local rows from the language's `intentions` only, and those rows are not deduplicated, so
 * returning nothing where `shortArrayChanges` already applies keeps a single row. Hover,
 * Alt+Shift+Enter and the Problems view get the inspection's fix through `quickFixes`.
 */
export function phpTraditionalArrayLiteralIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  if (!isOn()) return [];
  const pos = state.selection.main.head;
  if (shortArrayChanges(state, pos)) return [];
  const found = traditionalArrayLiterals(state).find((literal) => literal.from <= pos && pos <= literal.to);
  return found ? [fixOf(view, found, state.doc)] : [];
}

function diagnosticOf(text: Text, found: TraditionalArrayLiteral): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "info",
    message: tx("Traditional syntax array literal detected"),
    source: "PHP",
    code: PHP_TRADITIONAL_ARRAY_LITERAL_INSPECTION,
  };
}

class TraditionalArrayLiteralPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, PHP_TRADITIONAL_ARRAY_LITERAL_PRODUCER);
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
    setFileDiagnostics(this.path, PHP_TRADITIONAL_ARRAY_LITERAL_PRODUCER, items);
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
    this.publish(traditionalArrayLiterals(state, tree).map((found) => diagnosticOf(state.doc, found)));
  }
}

/** Reports traditional array literals (`array(…)`) in PHP files as a weak warning. */
export function traditionalArrayLiteralExtension(): Extension {
  return ViewPlugin.fromClass(TraditionalArrayLiteralPlugin);
}
