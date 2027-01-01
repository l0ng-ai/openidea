/**
 * WebStorm's "Custom tag name" colour: component tags in Vue templates (`<Icon>`, `<el-input>`)
 * and the blocks of a single-file component (`<template>`, `<script>`, `<style>`) stand apart
 * from HTML elements (`--syn-custom-tag`, the tag colour when a theme has none). Svelte has no
 * such blocks: only its component tags do.
 */
import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { previewLineMarks, type ClassMark } from "./renderLineContent";

const CLASS = "cm-customTagName";
const customTag = Decoration.mark({ class: CLASS });

/** A component, not an HTML element: PascalCase (`Icon`), a member (`item.icon`), or a name with a hyphen. */
export function isCustomTagName(name: string): boolean {
  return /^[A-Z]|[-.]/.test(name);
}

/** The component tag names within `from..to`, in document order; with `blocks`, top-level elements too. */
function customTagRanges(
  state: EditorState,
  blocks: boolean,
  from: number,
  to: number,
  add: (from: number, to: number) => void,
) {
  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      if (node.name !== "TagName") return;
      // A top-level element is a block of the component, not an HTML element.
      const block = blocks && node.node.parent?.parent?.parent?.name === "Document";
      if (block || isCustomTagName(state.sliceDoc(node.from, node.to))) add(node.from, node.to);
    },
  });
}

function decorations(view: EditorView, blocks: boolean): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges)
    customTagRanges(view.state, blocks, from, to, (f, t) => builder.add(f, t, customTag));
  return builder.finish();
}

/** The same colour on a line preview (sticky lines, fold previews), which shows lines off screen. */
function previewMarks(state: EditorState, blocks: boolean, from: number, to: number): ClassMark[] {
  const out: ClassMark[] = [];
  customTagRanges(state, blocks, from, to, (f, t) => {
    if (t > from && f < to) out.push({ from: Math.max(f, from), to: Math.min(t, to), cls: CLASS });
  });
  return out;
}

function tagNames(blocks: boolean) {
  return [
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = decorations(view, blocks);
        }
        update(update: ViewUpdate) {
          if (update.docChanged || update.viewportChanged || syntaxTree(update.state) !== syntaxTree(update.startState))
            this.decorations = decorations(update.view, blocks);
        }
      },
      { decorations: (p) => p.decorations },
    ),
    previewLineMarks.of((state, from, to) => previewMarks(state, blocks, from, to)),
    EditorView.baseTheme({
      ".cm-customTagName, .cm-customTagName *": { color: "var(--syn-custom-tag, var(--syn-tag))" },
    }),
  ];
}

/** Colours component tag names in a template (the syntax highlighting's tag span inside included). */
export const customTagNames = tagNames(true);
export const componentTagNames = tagNames(false);
