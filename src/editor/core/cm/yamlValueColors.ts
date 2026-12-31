/**
 * YAML plain scalar values (`Literal` nodes outside `Key`) use the scheme's `--syn-yaml-value`
 * token (#15216). The default is the editor text colour; colour schemes and imported IntelliJ
 * schemes can give YAML values their own colour.
 */
import { highlightingFor, syntaxTree } from "@codemirror/language";
import { Prec, type Extension } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { yamlValue } from "./highlight";

function marks(view: EditorView): DecorationSet {
  const cls = highlightingFor(view.state, [yamlValue]);
  if (!cls) return Decoration.none;
  const mark = Decoration.mark({ class: cls });
  const ranges: ReturnType<Decoration["range"]>[] = [];
  const seen = new Set<string>();
  for (const visible of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from: visible.from,
      to: visible.to,
      enter(node) {
        if (node.name === "Key") return false;
        if (node.name !== "Literal") return;
        const key = `${node.from}:${node.to}`;
        if (seen.has(key)) return;
        seen.add(key);
        ranges.push(mark.range(node.from, node.to));
      },
    });
  }
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(ranges, true);
}

export const yamlValueColors: Extension = Prec.high(
  ViewPlugin.fromClass(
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
    { decorations: (plugin) => plugin.decorations },
  ),
);
