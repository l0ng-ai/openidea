/**
 * PyCharm's "Redundant semicolon" inspection: a semicolon after the last statement of a line,
 * where it separates nothing, is reported with a quick fix removing it.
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
  PYTHON_TRAILING_SEMICOLON_INSPECTION,
  PYTHON_TRAILING_SEMICOLON_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { nodesNamed } from "./pythonNodes";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxExtensions,
  pythonSyntaxInspection,
} from "./pythonSyntaxRunner";

const SOURCE = "Python";
/** What may follow a trailing semicolon on its line: spaces and a comment. */
const REST_OF_LINE = /^[ \t\f\r]*(?:#|$)/;
/** A line that starts a notebook cell in a Python script. */
const CELL_MARKER = /^#\s*(?:%%|In\s*\[[\d\s]*\])/;

export interface TrailingSemicolonFinding {
  /** The semicolon, underlined by the diagnostic. */
  from: number;
  to: number;
  /** End of the code before it; the quick fix removes from here up to `to`. */
  start: number;
  /** Start of the first statement that shares the line, which a `# noinspection` comment above covers. */
  group: number;
}

/** Whether `node` has a syntax error; the grammar also marks a valid `yield` without a value as one. */
function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate((ref) => {
    if (ref.type.isError && !(ref.from === ref.to && ref.node.prevSibling?.name === "yield")) found = true;
    return !found;
  });
  return found;
}

/** Whether the script is divided into cells, where a semicolon after an expression hides its output. */
function hasCells(state: EditorState): boolean {
  for (const line of state.doc.iterLines()) if (CELL_MARKER.test(line)) return true;
  return false;
}

/** Semicolons that end a line of `state` without another statement after them, in source order. */
export function trailingSemicolonFindings(state: EditorState, tree?: Tree): TrailingSemicolonFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const findings: TrailingSemicolonFinding[] = [];
  let cells: boolean | undefined;
  for (const group of nodesNamed(tree, "StatementGroup")) {
    let semicolon = group.lastChild;
    while (semicolon?.name === "Comment") semicolon = semicolon.prevSibling;
    const statement = semicolon?.prevSibling;
    if (semicolon?.name !== ";" || !statement || statement.name === ";" || hasError(statement)) continue;
    const line = state.doc.lineAt(semicolon.to);
    if (!REST_OF_LINE.test(line.text.slice(semicolon.to - line.from))) continue;
    if (statement.name === "ExpressionStatement" && group.parent?.type.isTop && (cells ??= hasCells(state))) continue;
    // Spaces and line continuations before the semicolon go with it.
    const code = state.doc.sliceString(statement.from, semicolon.from).replace(/[\s\\]+$/, "");
    findings.push({
      from: semicolon.from,
      to: semicolon.to,
      start: statement.from + code.length,
      group: group.from,
    });
  }
  return findings;
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides) =>
  profile[PYTHON_TRAILING_SEMICOLON_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_TRAILING_SEMICOLON_INSPECTION);

/** Reports trailing semicolons of Python documents and offers to remove them. */
export function pythonTrailingSemicolonExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonTrailingSemicolonInspection]);
}

export const pythonTrailingSemicolonInspection = pythonSyntaxInspection<TrailingSemicolonFinding>({
  producer: PYTHON_TRAILING_SEMICOLON_PRODUCER,
  debugName: "pythonTrailingSemicolon",
  isOn,
  find: (state, tree) => trailingSemicolonFindings(state, tree),
  report: (doc: Text, findings: readonly TrailingSemicolonFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: TrailingSemicolonFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Trailing semicolon in the statement`,
        source: SOURCE,
        code: PYTHON_TRAILING_SEMICOLON_INSPECTION,
      };
      const owner = { ...diagnostic, range: offsetsToRange(doc, finding.group, finding.group) };
      if (isSuppressed(owner, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_TRAILING_SEMICOLON_INSPECTION);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<TrailingSemicolonFinding>(view, PYTHON_TRAILING_SEMICOLON_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      return current.findings
        .filter((finding) => from <= finding.to && to >= finding.from && reports(current.doc, finding.from))
        .map((finding) => ({
          id: `python.removeTrailingSemicolon:${finding.from}`,
          label: tx`Remove trailing semicolon`,
          quickFix: true,
          run: () => {
            if (view.state.readOnly || view.state.doc !== current.doc || !isOn(inspectionProfile())) return;
            view.dispatch({ changes: { from: finding.start, to: finding.to }, userEvent: "input" });
          },
        }));
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_TRAILING_SEMICOLON_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => fixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  },
});
