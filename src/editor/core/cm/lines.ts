/**
 * Edit › Sort Lines / Reverse Lines / Delete Duplicate Lines / Convert Indents: the selected lines, or the whole file
 * without a selection.
 */
import {
  EditorSelection,
  type ChangeSpec,
  type EditorState,
  type Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { formatIndentFacet } from "./setup";

/** Line blocks the command applies to: one per non-empty selection range, or the document. */
function blocks(state: EditorState): Array<{ from: number; to: number }> {
  const ranges = state.selection.ranges.filter((r) => !r.empty);
  if (!ranges.length) {
    // The empty line after a final newline stays last.
    const doc = state.doc;
    const last = doc.line(doc.lines);
    return [{ from: 0, to: !last.length && doc.lines > 1 ? doc.line(doc.lines - 1).to : doc.length }];
  }
  const out: Array<{ from: number; to: number }> = [];
  for (const r of ranges) {
    const first = state.doc.lineAt(r.from);
    // A selection ending at a line start does not include that line.
    const last = state.doc.lineAt(r.to > r.from && state.doc.lineAt(r.to).from === r.to ? r.to - 1 : r.to);
    const prev = out[out.length - 1];
    if (prev && first.from <= prev.to) prev.to = Math.max(prev.to, last.to);
    else out.push({ from: first.from, to: last.to });
  }
  return out;
}

function rewrite(
  state: EditorState,
  transform: (lines: string[]) => string[],
  userEvent: string,
): TransactionSpec | null {
  const changes: ChangeSpec[] = [];
  for (const b of blocks(state)) {
    const text = state.sliceDoc(b.from, b.to);
    const lines = text.split(state.lineBreak);
    if (lines.length < 2) continue;
    const next = transform(lines).join(state.lineBreak);
    if (next !== text) changes.push({ from: b.from, to: b.to, insert: next });
  }
  if (!changes.length) return null;
  const set = state.changes(changes);
  const hadSelection = state.selection.ranges.some((r) => !r.empty);
  return {
    changes: set,
    selection: hadSelection
      ? EditorSelection.create(
          state.selection.ranges.map((r) => {
            const from = set.mapPos(r.from, -1);
            const to = set.mapPos(r.to, 1);
            return r.anchor > r.head ? EditorSelection.range(to, from) : EditorSelection.range(from, to);
          }),
          state.selection.mainIndex,
        )
      : undefined,
    scrollIntoView: true,
    userEvent,
  };
}

/** Plain UTF-16 code-unit order, as IDEA sorts (`String.compareTo`): every uppercase letter before every lowercase one. */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function sortLinesSpec(state: EditorState): TransactionSpec | null {
  return rewrite(state, (lines) => [...lines].sort(byCodeUnit), "input.sort");
}

export function reverseLinesSpec(state: EditorState): TransactionSpec | null {
  return rewrite(state, (lines) => [...lines].reverse(), "input.reverse");
}

/** Keeps the first of each repeated line (exact text) and deletes the later ones with their line break. */
export function uniqueLinesSpec(state: EditorState): TransactionSpec | null {
  const changes: ChangeSpec[] = [];
  for (const b of blocks(state)) {
    const seen = new Set<string>();
    for (let n = state.doc.lineAt(b.from).number, last = state.doc.lineAt(b.to).number; n <= last; n++) {
      const line = state.doc.line(n);
      if (seen.has(line.text)) changes.push({ from: state.doc.line(n - 1).to, to: line.to });
      else seen.add(line.text);
    }
  }
  return changes.length ? { changes, scrollIntoView: true, userEvent: "input.dedupe" } : null;
}

/**
 * Edit › Convert Indents › To Spaces / To Tabs: rewrites the leading whitespace of each line, measured in columns
 * with the Code Style tab size (the editor's when there is none). A space indent detected in the file sets the
 * editor's tab size to the indent width, but IDEA's detection keeps the tab size. To Tabs keeps the columns left
 * over after the last full tab stop as spaces, as IDEA does.
 */
function convertIndents(state: EditorState, toTabs: boolean): TransactionSpec | null {
  const tab = state.facet(formatIndentFacet)[0]?.tabSize ?? state.tabSize;
  const changes: ChangeSpec[] = [];
  for (const b of blocks(state)) {
    for (let n = state.doc.lineAt(b.from).number, last = state.doc.lineAt(b.to).number; n <= last; n++) {
      const line = state.doc.line(n);
      const old = /^[ \t]*/.exec(line.text)![0];
      let col = 0;
      for (const ch of old) col = ch === "\t" ? (Math.floor(col / tab) + 1) * tab : col + 1;
      const next = toTabs ? "\t".repeat(Math.floor(col / tab)) + " ".repeat(col % tab) : " ".repeat(col);
      if (next !== old) changes.push({ from: line.from, to: line.from + old.length, insert: next });
    }
  }
  return changes.length ? { changes, scrollIntoView: true, userEvent: "input.indent.convert" } : null;
}

export const convertIndentsToSpacesSpec = (state: EditorState) => convertIndents(state, false);
export const convertIndentsToTabsSpec = (state: EditorState) => convertIndents(state, true);

type Dispatch = { state: EditorState; dispatch: (tr: Transaction | TransactionSpec) => void };

export function sortLines(view: Dispatch): boolean {
  if (view.state.readOnly) return false;
  const spec = sortLinesSpec(view.state);
  if (spec) view.dispatch(spec);
  return !!spec;
}

export function reverseLines(view: Dispatch): boolean {
  if (view.state.readOnly) return false;
  const spec = reverseLinesSpec(view.state);
  if (spec) view.dispatch(spec);
  return !!spec;
}

export function uniqueLines(view: Dispatch): boolean {
  if (view.state.readOnly) return false;
  const spec = uniqueLinesSpec(view.state);
  if (spec) view.dispatch(spec);
  return !!spec;
}

export function convertIndentsToSpaces(view: Dispatch): boolean {
  if (view.state.readOnly) return false;
  const spec = convertIndentsToSpacesSpec(view.state);
  if (spec) view.dispatch(spec);
  return !!spec;
}

export function convertIndentsToTabs(view: Dispatch): boolean {
  if (view.state.readOnly) return false;
  const spec = convertIndentsToTabsSpec(view.state);
  if (spec) view.dispatch(spec);
  return !!spec;
}
