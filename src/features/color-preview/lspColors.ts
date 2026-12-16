/**
 * Colors the language servers report (`textDocument/documentColor`: Tailwind classes, CSS values…).
 * A color the built-in literal preview already shows at the same range gets no second swatch, and
 * picking a color writes it the way the server presents it (`textDocument/colorPresentation`).
 * A color on a literal the built-in preview recognises (a CSS value) is a gutter icon, like the
 * built-in ones; any other (a Tailwind class) is a swatch in the text before it, as WebStorm shows
 * Tailwind CSS colors. A resource's color (Android's `@color/x`) is always a gutter icon.
 */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";
import {
  offsetsToRange,
  rangeToOffsets,
  shownAgain,
  textEditsToChanges,
  whenSynced,
  type EditorDocContext,
} from "@/editor/api";
import { onServerSettled } from "@/editor/lsp/availability";
import { comparePos } from "@/editor/lsp/positions";
import { gutterIconsOn, localAppearanceField } from "@/editor/core/cm/localAppearance";
import { editorPrefs } from "@/platform/editorSettings";
import { call, commands, type DocumentColor } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { PARSE_BUDGET_MS, colorGutter, colorMarkers, limitSwatches, lineSwatches, parseUpTo } from "./gutter";
import { pluginSwatches } from "./pluginColors";
import { ProviderSwatch, mapColors } from "./providerSwatch";
import styles from "./ColorPreview.module.css";

const setColors = StateEffect.define<DocumentColor[]>();
const colors = StateField.define<DocumentColor[]>({
  create: () => [],
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setColors)) return e.value;
    return tr.docChanged ? mapColors(v, tr) : v;
  },
});

/** Settings › Editor › General › Gutter Icons › Color preview. */
function colorsShown(state: EditorState, settings?: unknown): boolean {
  return gutterIconsOn(state, "colors", editorPrefs(settings));
}

/**
 * The server colors without a built-in swatch for the same text, one per range when several
 * servers (CSS and Tailwind) report it.
 */
export function serverOnlyColors(state: EditorState, language: string, list: DocumentColor[]): DocumentColor[] {
  // A style block below a long template may not be parsed yet: without it the built-in swatch
  // there would appear only later, next to this color's (#9019).
  const last = Math.max(-1, ...list.map((c) => c.range.end.line));
  if (last >= 0) parseUpTo(state, state.doc.line(Math.min(last + 1, state.doc.lines)).to, PARSE_BUDGET_MS);
  const scanned = new Set<number>();
  const taken = new Set<string>();
  return list.filter((color) => {
    const { from, to } = rangeToOffsets(state.doc, color.range);
    const { start, end } = offsetsToRange(state.doc, from, to);
    if (from === to || comparePos(start, color.range.start) || comparePos(end, color.range.end)) return false;
    const line = state.doc.lineAt(from);
    if (!scanned.has(line.number)) {
      scanned.add(line.number);
      // The first swatch the built-in preview shows on the line (a literal or a resolved variable).
      const first = lineSwatches(state, line.from, language)[0];
      if (first) taken.add(`${line.from + first.from}:${line.from + first.to}`);
    }
    const key = `${from}:${to}`;
    if (taken.has(key)) return false;
    taken.add(key);
    return true;
  });
}

/**
 * Whether `color` belongs in the gutter: a resource's color, or one on text the built-in preview
 * shows as a color (a literal or a variable).
 */
function inGutter(state: EditorState, language: string, color: DocumentColor): boolean {
  if (color.resource) return true;
  const { from, to } = rangeToOffsets(state.doc, color.range);
  const line = state.doc.lineAt(from);
  return lineSwatches(state, line.from, language, Infinity).some(
    (s) => line.from + s.from < to && line.from + s.to > from,
  );
}

/** A server color's swatch in the text, before the class or value it colors. */
class InlineSwatch extends WidgetType {
  constructor(
    readonly color: DocumentColor,
    readonly make: (view: EditorView, color: DocumentColor) => ProviderSwatch<DocumentColor>,
  ) {
    super();
  }
  override eq(other: WidgetType) {
    return other instanceof InlineSwatch && JSON.stringify(this.color) === JSON.stringify(other.color);
  }
  override toDOM(view: EditorView) {
    const el = this.make(view, this.color).toDOM();
    el.classList.add(styles.inline!);
    return el;
  }
  override ignoreEvent() {
    return true;
  }
}

export function lspColorPreview(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0) return [];
  const swatch = (view: EditorView, c: DocumentColor) =>
    new ProviderSwatch(`lsp:${c.server}`, c, view, async (chosen) => {
      const list = await call(commands.lspColorPresentations(ctx.doc, chosen));
      return list.map((p) => ({ label: p.label, changes: textEditsToChanges(view.state.doc, p.edits) }));
    });
  return [
    colors,
    colorGutter,
    colorMarkers.of((view) =>
      gutterIconsOn(view.state, "colors")
        ? RangeSet.of(
            limitSwatches(
              view.state,
              ctx.language,
              view.state.field(colors).filter((c) => inGutter(view.state, ctx.language, c)),
              (c) => c.range,
              pluginSwatches(view.state, ctx.language).map(([, c]) => c.range),
            ).map((c) => swatch(view, c).range(view.state.doc.line(c.range.start.line + 1).from)),
            true,
          )
        : RangeSet.empty,
    ),
    // Recomputed when the server answers or an edit moves the colors; hidden colors are cleared.
    EditorView.decorations.compute([colors], (state) =>
      Decoration.set(
        state
          .field(colors)
          .flatMap((c) =>
            inGutter(state, ctx.language, c)
              ? []
              : [
                  Decoration.widget({ widget: new InlineSwatch(c, swatch), side: -1 }).range(
                    rangeToOffsets(state.doc, c.range).from,
                  ),
                ],
          ),
        true,
      ),
    ),
    ViewPlugin.define(
      (view) =>
        new (class {
          timer: ReturnType<typeof setTimeout> | undefined;
          generation = 0;
          skipped = false;
          shown = colorsShown(view.state);
          off: () => void;
          constructor() {
            const offs = [
              onServerSettled(() => this.schedule()),
              useProject.subscribe((s, prev) => {
                if (s.settings !== prev.settings && colorsShown(view.state, s.settings) !== this.shown) this.schedule();
              }),
            ];
            this.off = () => offs.forEach((f) => f());
            this.schedule();
          }
          schedule() {
            this.generation++;
            clearTimeout(this.timer);
            this.timer = setTimeout(() => void this.run(), 300);
          }
          update(u: ViewUpdate) {
            if (
              u.docChanged ||
              (this.skipped && shownAgain(u)) ||
              u.startState.field(localAppearanceField, false) !== u.state.field(localAppearanceField, false)
            )
              this.schedule();
          }
          clear() {
            if (view.dom.isConnected && view.state.field(colors).length) view.dispatch({ effects: setColors.of([]) });
          }
          async run() {
            const gen = this.generation;
            const text = view.state.doc;
            this.shown = colorsShown(view.state);
            if (!this.shown) return this.clear();
            try {
              await whenSynced(view);
              const list = await call(commands.lspDocumentColors(ctx.doc));
              if (gen !== this.generation || view.state.doc !== text) return;
              this.skipped = !view.dom.isConnected;
              if (!this.skipped)
                view.dispatch({ effects: setColors.of(serverOnlyColors(view.state, ctx.language, list)) });
            } catch {
              // No server colors this document, or it went away.
              if (gen === this.generation) this.clear();
            }
          }
          destroy() {
            this.generation++;
            clearTimeout(this.timer);
            this.off();
          }
        })(),
    ),
  ];
}
