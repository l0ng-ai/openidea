/**
 * `const` declaration names as constants, as WebStorm colours them. The JavaScript grammar
 * tags every `VariableDefinition` as a variable, whether the declaration is `var`, `let` or
 * `const`, and its `const` token is a sibling of the binding pattern rather than its parent.
 * These marks carry the highlight style's constant tag for the bindings of `const`
 * declarations, scanning only the visible syntax tree.
 */
import { highlightingFor, syntaxTree } from "@codemirror/language";
import { Prec, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { tags as t } from "@lezer/highlight";
import { previewLineMarks, type ClassMark } from "./renderLineContent";

const CONSTANT_TAG = t.constant(t.variableName);
const PATTERNS = new Set(["VariableDefinition", "ObjectPattern", "ArrayPattern", "PatternProperty"]);
const FOR_SPECS = new Set(["ForInSpec", "ForOfSpec"]);

/** Binding names inside a declaration pattern, without its default-value expressions. */
function patternBindings(node: SyntaxNode, out: Array<{ from: number; to: number }>) {
  if (!PATTERNS.has(node.name)) return;
  if (node.name === "VariableDefinition") {
    out.push({ from: node.from, to: node.to });
    return;
  }
  for (let child = node.firstChild; child; child = child.nextSibling) patternBindings(child, out);
}

/** Names bound by a `const` declaration, or by a `const` for-loop variable, in `from..to`. */
export function jsConstantRanges(state: EditorState, from: number, to: number): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      if (node.name === "VariableDeclaration") {
        const head = node.node.firstChild;
        if (head?.name !== "const") return;
        for (let child = head.nextSibling; child; child = child.nextSibling) patternBindings(child, out);
      } else if (FOR_SPECS.has(node.name)) {
        // A `const` head directly under the for-spec (`for (const x of xs)`); a classic
        // `for (const i = 0; …)` has a VariableDeclaration child, handled above.
        for (let child = node.node.firstChild; child; child = child.nextSibling) {
          if (child.name !== "const") continue;
          for (
            let binding = child.nextSibling;
            binding && binding.name !== "of" && binding.name !== "in";
            binding = binding.nextSibling
          )
            patternBindings(binding, out);
          break;
        }
      }
    },
  });
  const seen = new Set<string>();
  return out
    .filter((r) => r.to > from && r.from < to && !seen.has(`${r.from}:${r.to}`) && seen.add(`${r.from}:${r.to}`))
    .sort((a, b) => a.from - b.from);
}

const decorations = new Map<string, Decoration>();
function markFor(cls: string): Decoration {
  let mark = decorations.get(cls);
  if (!mark) decorations.set(cls, (mark = Decoration.mark({ class: cls })));
  return mark;
}

function marks(view: EditorView): DecorationSet {
  const cls = highlightingFor(view.state, [CONSTANT_TAG]);
  if (!cls) return Decoration.none;
  const seen = new Set<string>();
  const ranges = [];
  for (const range of view.visibleRanges)
    for (const r of jsConstantRanges(view.state, range.from, range.to)) {
      const key = `${r.from}:${r.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ranges.push(markFor(cls).range(r.from, r.to));
    }
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(ranges, true);
}

function previewMarks(state: EditorState, from: number, to: number): ClassMark[] {
  const cls = highlightingFor(state, [CONSTANT_TAG]);
  if (!cls) return [];
  return jsConstantRanges(state, from, to).map((r) => ({ ...r, cls }));
}

/** JavaScript and TypeScript `const` bindings in the highlight style's constant colour. */
export function jsConstants(): Extension {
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
