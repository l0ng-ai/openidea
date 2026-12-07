/**
 * WebStorm's "Custom tag name" colour: component tags in Vue templates (`<Icon>`, `<el-input>`)
 * and the blocks of a single-file component (`<template>`, `<script>`, `<style>`) stand apart
 * from HTML elements (`--syn-custom-tag`, the tag colour when a theme has none).
 */
import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";

const customTag = Decoration.mark({ class: "cm-customTagName" });

/** A component, not an HTML element: PascalCase (`Icon`), or a custom-element name with a hyphen. */
export function isCustomTagName(name: string): boolean {
  return /^[A-Z]/.test(name) || name.includes("-");
}

function decorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const tree = syntaxTree(view.state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "TagName") return;
        // A top-level element is a block of the component, not an HTML element.
        const block = node.node.parent?.parent?.parent?.name === "Document";
        if (block || isCustomTagName(view.state.sliceDoc(node.from, node.to)))
          builder.add(node.from, node.to, customTag);
      },
    });
  }
  return builder.finish();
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
  EditorView.baseTheme({
    ".cm-customTagName, .cm-customTagName *": { color: "var(--syn-custom-tag, var(--syn-tag))" },
  }),
];
