/** Plugin colors use the shared picker and provider-supplied replacement strings. */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { onNavigationProvidersChanged, shownAgain, type EditorDocContext } from "@/editor/api";
import { pluginVisuals } from "@/editor/lsp/pluginVisuals";
import { CoalescedRefresh } from "@/editor/coalescedRefresh";
import { call, commands, type ColorInfo } from "@/platform/ipc";
import { ProviderSwatch, mapColors, replaceRange } from "./providerSwatch";
import { colorGutter, colorMarkers, limitSwatches } from "./gutter";
const setColors = StateEffect.define<[string, ColorInfo][]>();
const colors = StateField.define<[string, ColorInfo][]>({
  create: () => [],
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setColors)) return e.value;
    if (!tr.docChanged) return v;
    return mapColors(
      v.map(([provider, color]) => ({ range: color.range, provider, color })),
      tr,
    ).map(({ range, provider, color }) => [provider, { ...color, range }]);
  },
});
export function pluginSwatches(state: EditorState, language: string): [string, ColorInfo][] {
  return limitSwatches(state, language, state.field(colors, false) ?? [], ([, color]) => color.range);
}
export function pluginColorPreview(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0) return [];
  return [
    colors,
    colorGutter,
    colorMarkers.of((view) =>
      RangeSet.of(
        pluginSwatches(view.state, ctx.language).map(([p, c]) =>
          new ProviderSwatch(`plugin:${p}`, c, view, async (chosen) =>
            replaceRange(view, c.range, await call(commands.pluginColorPresentations(ctx.doc, p, chosen))),
          ).range(view.state.doc.line(c.range.start.line + 1).from),
        ),
        true,
      ),
    ),
    ViewPlugin.define(
      (view) =>
        new (class {
          skipped = false;
          off: () => void;
          refresh = new CoalescedRefresh((ticket) => void this.run(ticket), 300);
          constructor() {
            this.off = onNavigationProvidersChanged(() => this.refresh.schedule());
            this.refresh.schedule();
          }
          update(u: ViewUpdate) {
            if (u.docChanged || (this.skipped && shownAgain(u))) this.refresh.schedule();
          }
          async run(ticket: number) {
            const text = view.state.doc;
            try {
              const r = await pluginVisuals(view, ctx);
              if (!this.refresh.current(ticket) || view.state.doc !== text) return;
              this.skipped = !view.dom.isConnected;
              if (this.skipped) return;
              this.refresh.show(ticket);
              view.dispatch({ effects: setColors.of(r.colors) });
            } catch {
              if (!this.refresh.current(ticket) || !view.dom.isConnected) return;
              this.refresh.show(ticket);
              view.dispatch({ effects: setColors.of([]) });
            }
          }
          destroy() {
            this.refresh.close();
            this.off();
          }
        })(),
    ),
  ];
}
