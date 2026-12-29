/**
 * PyCharm's "Redundant backslash" inspection: a backslash line continuation inside brackets
 * (parentheses, square brackets or braces), where Python already joins the lines, is reported
 * with a quick fix removing the backslash.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Tree } from "@lezer/common";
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
  PYTHON_UNNECESSARY_BACKSLASH_INSPECTION,
  PYTHON_UNNECESSARY_BACKSLASH_PRODUCER,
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

/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const SOURCE = "Python";

export interface UnnecessaryBackslashFinding {
  /** The backslash itself, underlined by the diagnostic. */
  from: number;
  to: number;
  /** First offset after the backslash, line break and indentation that the quick fix removes. */
  end: number;
  /** Text inserted in place of `[from, end)`; a space only when tokens would otherwise merge. */
  insert: string;
}

interface Span {
  from: number;
  to: number;
}

/** Ranges of string literals, f-strings and comments, whose backslashes never continue a line. */
function excludedSpans(tree: Tree): Span[] {
  const spans: Span[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name === "String" || ref.name === "FormatString" || ref.name === "Comment") {
        spans.push({ from: ref.from, to: ref.to });
        return false;
      }
      return true;
    },
  });
  return spans.sort((a, b) => a.from - b.from);
}

function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[A-Za-z0-9_]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

/** Whether removing a line break would join two characters into another token. */
function needsSpace(before: string | undefined, after: string | undefined): boolean {
  if (!before || !after) return false;
  if (isWordChar(before) && isWordChar(after)) return true;
  const digit = (ch: string) => ch >= "0" && ch <= "9";
  return (before === "." && digit(after)) || (digit(before) && after === ".");
}

/** Whether any line ends with a backslash continuation (a `\` right before the line break). */
function hasTrailingBackslash(doc: Text): boolean {
  for (const line of doc.iterLines()) {
    // A line can keep the `\r` of a `\r\n` line break at its end.
    const end = line.endsWith("\r") ? line.length - 1 : line.length;
    if (line[end - 1] === "\\") return true;
  }
  return false;
}

/**
 * Backslash line continuations inside brackets of `state`, in source order. Python joins the
 * lines inside any `()`, `[]` or `{}` already, so the backslash is redundant there.
 */
export function unnecessaryBackslashFindings(state: EditorState, tree?: Tree): UnnecessaryBackslashFinding[] {
  if (state.doc.length > MAX_LENGTH || !hasTrailingBackslash(state.doc)) return [];
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  // Past the parsed part, strings and comments are not known yet.
  const text = state.doc.sliceString(0, tree.length);
  const excluded = excludedSpans(tree);
  const findings: UnnecessaryBackslashFinding[] = [];
  let excludedIndex = 0;
  let depth = 0;
  for (let i = 0; i < text.length;) {
    while (excludedIndex < excluded.length && excluded[excludedIndex]!.to <= i) excludedIndex++;
    const span = excluded[excludedIndex];
    if (span && i >= span.from) {
      i = span.to;
      continue;
    }
    const ch = text[i]!;
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (ch === "\\" && depth > 0 && text[i + 1] === "\n") {
      let end = i + 2;
      while (text[end] === " " || text[end] === "\t") end++;
      findings.push({ from: i, to: i + 1, end, insert: needsSpace(text[i - 1], text[end]) ? " " : "" });
      i = end;
      continue;
    }
    i++;
  }
  return findings;
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides) =>
  profile[PYTHON_UNNECESSARY_BACKSLASH_INSPECTION]?.enabled ??
  enabledByDefault(PYTHON_UNNECESSARY_BACKSLASH_INSPECTION);

/** Reports redundant backslashes of Python documents and offers to remove them. */
export function pythonUnnecessaryBackslashExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonUnnecessaryBackslashInspection]);
}

export const pythonUnnecessaryBackslashInspection = pythonSyntaxInspection<UnnecessaryBackslashFinding>({
  producer: PYTHON_UNNECESSARY_BACKSLASH_PRODUCER,
  debugName: "pythonUnnecessaryBackslash",
  isOn,
  maxLength: MAX_LENGTH,
  find: (state, tree) => unnecessaryBackslashFindings(state, tree),
  report: (doc: Text, findings: readonly UnnecessaryBackslashFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: UnnecessaryBackslashFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Unnecessary backslash in the expression`,
        source: SOURCE,
        code: PYTHON_UNNECESSARY_BACKSLASH_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_UNNECESSARY_BACKSLASH_INSPECTION);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<UnnecessaryBackslashFinding>(view, PYTHON_UNNECESSARY_BACKSLASH_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        if (from > finding.to || to < finding.from) continue;
        const pos = Math.max(finding.from, Math.min(finding.to, from));
        if (!reports(current.doc, pos)) continue;
        out.push({
          id: `python.removeUnnecessaryBackslash:${finding.from}`,
          label: tx`Remove unnecessary backslash in expression`,
          quickFix: true,
          run: () => {
            if (view.state.readOnly || view.state.doc !== current.doc) return;
            const now = inspectionProfile();
            if (!isOn(now)) return;
            const still = unnecessaryBackslashFindings(view.state).find(
              (f) =>
                f.from === finding.from && f.to === finding.to && f.end === finding.end && f.insert === finding.insert,
            );
            if (!still || !reports(view.state.doc, still.from)) return;
            view.dispatch({
              changes: { from: still.from, to: still.end, insert: still.insert },
              userEvent: "input",
            });
          },
        });
      }
      return out;
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_UNNECESSARY_BACKSLASH_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => fixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  },
});
