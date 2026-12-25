/**
 * Go's `nil`, `true` and `false` are literals, as JetBrains colours them. The stock grammar loses
 * `nil` at a line end: its automatic-semicolon tracker omits the nil term, so `x := nil\n y := true`
 * parses `nil` as a `VariableName`. These marks carry the highlight style's literal tag for those
 * words parsed as variables, scanning only the visible syntax tree.
 */
import { highlightingFor, syntaxTree } from "@codemirror/language";
import { Prec, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { previewLineMarks, type ClassMark } from "./renderLineContent";

const LITERAL_TAG = t.null;
const LITERALS = new Set(["nil", "true", "false"]);

/** `nil`, `true` and `false` parsed as variable names in `from..to`. */
export function goLiteralRanges(state: EditorState, from: number, to: number): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      if (node.name !== "VariableName") return;
      if (!LITERALS.has(state.sliceDoc(node.from, node.to))) return;
      if (node.to > from && node.from < to) out.push({ from: node.from, to: node.to });
    },
  });
  return out;
}

const decorations = new Map<string, Decoration>();
function markFor(cls: string): Decoration {
  let mark = decorations.get(cls);
  if (!mark) decorations.set(cls, (mark = Decoration.mark({ class: cls })));
  return mark;
}

function marks(view: EditorView): DecorationSet {
  const cls = highlightingFor(view.state, [LITERAL_TAG]);
  if (!cls) return Decoration.none;
  const seen = new Set<string>();
  const ranges = [];
  for (const range of view.visibleRanges)
    for (const r of goLiteralRanges(view.state, range.from, range.to)) {
      const key = `${r.from}:${r.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ranges.push(markFor(cls).range(r.from, r.to));
    }
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(ranges, true);
}

function previewMarks(state: EditorState, from: number, to: number): ClassMark[] {
  const cls = highlightingFor(state, [LITERAL_TAG]);
  if (!cls) return [];
  return goLiteralRanges(state, from, to).map((r) => ({ ...r, cls }));
}

/** Go `nil`, `true` and `false` in the highlight style's literal slot. */
export function goLiterals(): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = marks(view);
      }
      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.viewportChanged ||
          update.transactions.some((tr) => tr.reconfigured) ||
          syntaxTree(update.state) !== syntaxTree(update.startState)
        )
          this.decorations = marks(update.view);
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [Prec.highest(plugin), previewLineMarks.of(previewMarks)];
}
