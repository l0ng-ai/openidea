/**
 * Rainbow YAML keys: mapping keys coloured by syntax-tree depth
 * (`--syn-rainbow-<n>`, cycling through the first 2–5 colours).
 *
 * A key is the literal the YAML highlighter already paints: a `Literal` or
 * `QuotedLiteral` whose parent is `Key`. Depth counts `BlockMapping` and
 * `FlowMapping` ancestors and then subtracts one, so a root key is depth 0.
 * Sequences, items, anchors and documents do not add a level. The range is
 * that literal's own span, so the colon and an explicit `?` stay outside it.
 *
 * `yamlKeyRanges` only reads the tree it is given, and only nodes that overlap
 * `[from, to)`. It does not parse. A recovered `Key`/`Literal` is kept: error
 * nodes sit beside those keys, and a newline can also belong to a real quoted
 * key, so the text of a key is not used to reject it.
 *
 * The view plugin decorates the visible ranges of that result. The Lezer
 * highlighter is already `Prec.high`, so the mark sits at `Prec.highest` and
 * becomes the inner span.
 */
import { syntaxTree } from "@codemirror/language";
import { Facet, Prec, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { Tree } from "@lezer/common";

/** Number of `--syn-rainbow-<n>` colours a colour scheme defines. */
export const YAML_KEY_COLORS = 5;
/** Colours a YAML key's mapping depth cycles through by default. */
export const DEFAULT_YAML_KEY_COLORS = 5;

/** One highlighted key literal. `colorIndex` is 1-based. */
export type YamlKeyRange = {
  from: number;
  to: number;
  /** Mapping depth. A root key is 0. */
  depth: number;
  colorIndex: number;
};

/** A palette length within 2–`YAML_KEY_COLORS`. Non-finite values use the default. */
function clampColors(colors: number): number {
  return Number.isFinite(colors) ? Math.min(YAML_KEY_COLORS, Math.max(2, Math.round(colors))) : DEFAULT_YAML_KEY_COLORS;
}

/** 1-based palette index for a non-negative mapping depth. The palette repeats. */
export function yamlKeyColorIndex(depth: number, colors = DEFAULT_YAML_KEY_COLORS): number {
  return (depth % clampColors(colors)) + 1;
}

/**
 * Highlighted key literals in `[from, to)`, in source order.
 * A key that overlaps either boundary is returned whole. A key with no
 * mapping ancestor is omitted.
 */
export function yamlKeyRanges(
  tree: Tree,
  from = 0,
  to = tree.length,
  colors = DEFAULT_YAML_KEY_COLORS,
): YamlKeyRange[] {
  const out: YamlKeyRange[] = [];
  tree.iterate({
    from,
    to,
    enter(node) {
      if (node.name !== "Key") return;
      const child = node.node.firstChild;
      if (!child || (child.name !== "Literal" && child.name !== "QuotedLiteral")) return;
      if (child.from >= child.to || child.from >= to || child.to <= from) return;
      let mappings = 0;
      for (let parent = node.node.parent; parent; parent = parent.parent) {
        if (parent.name === "BlockMapping" || parent.name === "FlowMapping") mappings++;
      }
      if (mappings === 0) return;
      const depth = mappings - 1;
      out.push({ from: child.from, to: child.to, depth, colorIndex: yamlKeyColorIndex(depth, colors) });
    },
  });
  return out;
}

const colorsFacet = Facet.define<number, number>({
  combine: (values) => clampColors(values[0] ?? DEFAULT_YAML_KEY_COLORS),
});

/** Class of a key at a 1-based palette index. */
function yamlKeyClass(colorIndex: number): string {
  return `cm-rainbow-yaml-key-${colorIndex}`;
}

const markCache = new Map<number, Decoration>();
function markFor(colorIndex: number): Decoration {
  let mark = markCache.get(colorIndex);
  if (!mark) markCache.set(colorIndex, (mark = Decoration.mark({ class: yamlKeyClass(colorIndex) })));
  return mark;
}

/** Key marks for the ranges that are actually drawn. A key is emitted once, at its full span. */
function decorations(view: EditorView): DecorationSet {
  const colors = view.state.facet(colorsFacet);
  const tree = syntaxTree(view.state);
  const seen = new Set<number>();
  const ranges = [];
  for (const { from, to } of view.visibleRanges) {
    for (const key of yamlKeyRanges(tree, from, to, colors)) {
      if (!seen.has(key.from)) {
        seen.add(key.from);
        ranges.push(markFor(key.colorIndex).range(key.from, key.to));
      }
    }
  }
  return ranges.length ? Decoration.set(ranges, true) : Decoration.none;
}

const plugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    /** Clamped palette length. Sticky lines read this instead of the visible decoration set. */
    colors: number;
    constructor(view: EditorView) {
      this.colors = view.state.facet(colorsFacet);
      this.decorations = decorations(view);
    }
    update(update: ViewUpdate) {
      const colors = update.state.facet(colorsFacet);
      if (
        colors !== this.colors ||
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.state) !== syntaxTree(update.startState)
      ) {
        this.colors = colors;
        this.decorations = decorations(update.view);
      }
    }
  },
  { decorations: (value) => value.decorations },
);

/** The key marks of `view`, or null while rainbow YAML keys are not installed. */
export function rainbowYamlKeyDecorations(view: EditorView): DecorationSet | null {
  return view.plugin(plugin)?.decorations ?? null;
}

/** Palette length while the extension is installed, otherwise null. */
export function rainbowYamlKeyColors(view: EditorView): number | null {
  return view.plugin(plugin)?.colors ?? null;
}

/**
 * Key classes overlapping `[from, to)` on the editor's current tree.
 * Empty when the extension is not installed, without walking the tree.
 */
export function rainbowYamlKeyMarks(
  view: EditorView,
  from: number,
  to: number,
): { from: number; to: number; cls: string }[] {
  const colors = rainbowYamlKeyColors(view);
  if (colors == null) return [];
  return yamlKeyRanges(syntaxTree(view.state), from, to, colors).map((key) => ({
    from: key.from,
    to: key.to,
    cls: yamlKeyClass(key.colorIndex),
  }));
}

/** Rainbow YAML keys for one editor. The setup layer omits this extension while the setting is off. */
export function rainbowYamlKeys(colors = DEFAULT_YAML_KEY_COLORS): Extension {
  return [Prec.highest(plugin), colorsFacet.of(colors)];
}
