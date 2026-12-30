/**
 * YAML plain scalar values (`Literal` nodes outside `Key`) take the number, boolean/keyword or
 * string token colour from the current scheme, so `key: value`, `port: 8080` and `enabled: true`
 * look different as in IDEA (#15216). Quoted values already carry the string tag.
 */
import { highlightingFor, syntaxTree } from "@codemirror/language";
import { Prec, type Extension } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

const BOOLEAN = /^(?:true|false|yes|no|on|off|null|~)$/i;
const NUMBER =
  /^[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?|0x[0-9a-f_]+|0o[0-7_]+|0b[01_]+|\.inf|\.nan)$/i;

/** Whether a YAML plain scalar `text` is a boolean/null, a number or a string. */
export function yamlScalarKind(text: string): "literal" | "number" | "string" {
  if (BOOLEAN.test(text)) return "literal";
  if (NUMBER.test(text)) return "number";
  return "string";
}

function marks(view: EditorView): DecorationSet {
  const classes = {
    literal: highlightingFor(view.state, [t.bool]),
    number: highlightingFor(view.state, [t.number]),
    string: highlightingFor(view.state, [t.string]),
  };
  const marks = new Map<string, Decoration>();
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
        const cls = classes[yamlScalarKind(view.state.sliceDoc(node.from, node.to))];
        if (!cls) return;
        seen.add(key);
        let mark = marks.get(cls);
        if (!mark) marks.set(cls, (mark = Decoration.mark({ class: cls })));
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
