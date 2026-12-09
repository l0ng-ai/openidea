/**
 * WebStorm's "Custom tag name" colour: component tags in Vue templates (`<Icon>`, `<el-input>`)
 * and the blocks of a single-file component (`<template>`, `<script>`, `<style>`) stand apart
 * from HTML elements (`--syn-custom-tag`, the tag colour when a theme has none).
 */
import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { previewLineMarks, type ClassMark } from "./renderLineContent";

const CLASS = "cm-customTagName";
const customTag = Decoration.mark({ class: CLASS });

/** A component, not an HTML element: PascalCase (`Icon`), or a custom-element name with a hyphen. */
export function isCustomTagName(name: string): boolean {
  return /^[A-Z]/.test(name) || name.includes("-");
}

/** The component tag names within `from..to`, in document order. */
function customTagRanges(state: EditorState, from: number, to: number, add: (from: number, to: number) => void) {
  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      if (node.name !== "TagName") return;
      // A top-level element is a block of the component, not an HTML element.
      const block = node.node.parent?.parent?.parent?.name === "Document";
      if (block || isCustomTagName(state.sliceDoc(node.from, node.to))) add(node.from, node.to);
    },
  });
}

function decorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges)
    customTagRanges(view.state, from, to, (f, t) => builder.add(f, t, customTag));
  return builder.finish();
}

/** The same colour on a line preview (sticky lines, fold previews), which shows lines off screen. */
function previewMarks(state: EditorState, from: number, to: number): ClassMark[] {
  const out: ClassMark[] = [];
  customTagRanges(state, from, to, (f, t) => {
    if (t > from && f < to) out.push({ from: Math.max(f, from), to: Math.min(t, to), cls: CLASS });
  });
  return out;
}

const plugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || syntaxTree(update.state) !== syntaxTree(update.startState))
        this.decorations = decorations(update.view);
    }
  },
  { decorations: (p) => p.decorations },
);

/** Colours component tag names in a template (the syntax highlighting's tag span inside included). */
export const customTagNames = [
  plugin,
  previewLineMarks.of(previewMarks),
  EditorView.baseTheme({
    ".cm-customTagName, .cm-customTagName *": { color: "var(--syn-custom-tag, var(--syn-tag))" },
  }),
];
