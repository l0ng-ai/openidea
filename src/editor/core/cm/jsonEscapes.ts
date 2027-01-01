/**
 * Escape sequences in JSON strings and property keys, which the grammar keeps inside the string token:
 * valid ones take the Valid escape sequence colour, the others the Invalid one (IntelliJ's JSON page).
 * Read from the text, not the tree: the grammar does not accept an invalid escape, so a string holding
 * one is no string node.
 */
import { highlightingFor } from "@codemirror/language";
import { Prec } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

const STRING = /"(?:[^"\\\n]|\\.?)*"?/g;
const VALID = /^\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/;

function escapes(view: EditorView): DecorationSet {
  const valid = highlightingFor(view.state, [t.escape]);
  const invalid = highlightingFor(view.state, [t.invalid]);
  const validMark = valid ? Decoration.mark({ class: valid }) : null;
  const invalidMark = invalid ? Decoration.mark({ class: invalid }) : null;
  const ranges: Array<ReturnType<Decoration["range"]>> = [];
  const { doc } = view.state;
  let last = -1;
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;
      if (line.number <= last) continue;
      last = line.number;
      if (!line.text.includes("\\")) continue;
      for (const string of line.text.matchAll(STRING)) {
        const text = string[0];
        for (let i = text.indexOf("\\"); i >= 0; i = text.indexOf("\\", i)) {
          const ok = VALID.exec(text.slice(i, i + 6));
          const length = ok ? ok[0].length : Math.min(2, text.length - i);
          const mark = ok ? validMark : invalidMark;
          if (mark) ranges.push(mark.range(line.from + string.index + i, line.from + string.index + i + length));
          i += length;
        }
      }
    }
  }
  return Decoration.set(ranges, true);
}

export const jsonEscapes = Prec.high(
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = escapes(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged) this.decorations = escapes(u.view);
      }
    },
    { decorations: (v) => v.decorations },
  ),
);
