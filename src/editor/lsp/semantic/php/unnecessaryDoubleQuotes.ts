/**
 * PhpStorm's PhpUnnecessaryDoubleQuotesInspection and quick fix.
 *
 * A double-quoted string literal without interpolation, escape sequences or single quotes is
 * reported as "Double quotes are unnecessary"; the "Replace unnecessary double quotes" quick fix
 * rewrites it with single quotes and the same value.
 *
 * Alt+Enter lists local rows from the language's `intentions` only, and those rows are not
 * deduplicated. Every literal this inspection reports is one that `replaceQuotesChanges` can swap,
 * so `phpReplaceQuotesIntentions` already offers the same edit as "Replace quotes" at the caret;
 * the inspection therefore contributes only to `quickFixes` (hover, Alt+Shift+Enter, Problems) and
 * adds no second Alt+Enter row.
 *
 * Escape rule: PhpStorm reports literals that "do not contain string interpolation, escape
 * sequences, or single quotes". Any backslash counts as an escape sequence, even before another
 * backslash, a double quote or a dollar sign (and even where PHP leaves the backslash alone), so
 * only a literal with no backslash at all is reported. A literal with a single quote is left
 * alone because single quotes would have to escape it. Interpolation is `$name`, `${name}` and
 * `{$name}` as in `replaceQuotes.ts`; dollar signs that do not start a variable (`$5`, a trailing
 * `$`) are plain text and still reported. Heredoc and nowdoc literals, unterminated strings and
 * strings of embedded non-PHP code are never reported.
 */
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION,
  PHP_UNNECESSARY_DOUBLE_QUOTES_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { doubleQuotedChars, quotedString, replaceQuotesChanges } from "./replaceQuotes";

const INTENTION_ID = "php.replaceUnnecessaryDoubleQuotes";
const INSPECT_DELAY = 300;

export interface UnnecessaryDoubleQuotes {
  /** The whole literal, from its optional binary prefix through the closing quote. */
  from: number;
  to: number;
}

/** Off by default; a profile can turn it on. */
const isOn = () =>
  inspectionProfile()[PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION]?.enabled ??
  enabledByDefault(PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION);

/** Whether a double-quoted body has no interpolation, escape sequence or single quote. */
function isUnnecessaryDoubleQuoted(body: string): boolean {
  // Strict reading of "no escape sequences": any backslash, including \\, \" and \$.
  return !body.includes("\\") && !body.includes("'") && doubleQuotedChars(body) !== null;
}

function collect(state: EditorState, tree: Tree, out: UnnecessaryDoubleQuotes[]): void {
  const php = state.facet(language);
  tree.iterate({
    enter(ref) {
      if (ref.name !== "String") return;
      // Strings of embedded HTML and JavaScript have their own escapes.
      if (!php?.isActiveAt(state, ref.from, 1)) return;
      const literal = quotedString(state.sliceDoc(ref.from, ref.to));
      if (!literal || literal.quote !== '"' || !isUnnecessaryDoubleQuoted(literal.body)) return;
      out.push({ from: ref.from, to: ref.to });
    },
  });
}

/** Every unnecessary double-quoted string literal in `state`, in document order. */
export function unnecessaryDoubleQuotes(state: EditorState, tree: Tree = syntaxTree(state)): UnnecessaryDoubleQuotes[] {
  const out: UnnecessaryDoubleQuotes[] = [];
  collect(state, tree, out);
  return out;
}

/** The unnecessary double-quoted string literal that contains `pos`, if any. */
export function unnecessaryDoubleQuotesAt(state: EditorState, pos: number): UnnecessaryDoubleQuotes | null {
  return unnecessaryDoubleQuotes(state).find((found) => pos >= found.from && pos <= found.to) ?? null;
}

function fixOf(view: EditorView, found: UnnecessaryDoubleQuotes, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Replace unnecessary double quotes"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const still = unnecessaryDoubleQuotesAt(view.state, found.from);
      if (!still || still.from !== found.from || still.to !== found.to) return;
      const changes = replaceQuotesChanges(view.state, still.from);
      if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
    },
  };
}

/** The fix for each unnecessary double-quoted string literal overlapping the diagnostic range `from..to`. */
export function phpUnnecessaryDoubleQuotesFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  const all = unnecessaryDoubleQuotes(state);
  const exact = all.filter((found) => found.from === from && found.to === to);
  const inside = all.filter((found) => found.from >= from && found.to <= to);
  const matches = exact.length
    ? exact
    : inside.length
      ? inside
      : all.filter((found) => found.from <= to && found.to >= from);
  return matches.map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: UnnecessaryDoubleQuotes): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "info",
    message: tx("Double quotes are unnecessary"),
    source: "PHP",
    code: PHP_UNNECESSARY_DOUBLE_QUOTES_INSPECTION,
  };
}

class UnnecessaryDoubleQuotesPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, PHP_UNNECESSARY_DOUBLE_QUOTES_PRODUCER);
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
    setFileDiagnostics(this.path, PHP_UNNECESSARY_DOUBLE_QUOTES_PRODUCER, items);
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
    const diagnostics = unnecessaryDoubleQuotes(state, tree).map((found) => diagnosticOf(state.doc, found));
    const now = inspectionProfile();
    this.publish([...applyProfile(now, PHP_UNNECESSARY_DOUBLE_QUOTES_PRODUCER, diagnostics)]);
  }
}

/** Reports double-quoted string literals that can be written with single quotes in PHP files. */
export function phpUnnecessaryDoubleQuotesExtension(): Extension {
  return ViewPlugin.fromClass(UnnecessaryDoubleQuotesPlugin);
}
