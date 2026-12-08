/** Language-server and plugin lenses in the shared editor code-vision renderer. */
import { MapMode, StateEffect, StateField, type Extension } from "@codemirror/state";
import { ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  codeLenses,
  isLibrarySource,
  shownAgain,
  whenSynced,
  type CodeLens,
  type EditorDocContext,
} from "@/editor/api";
import { call, commands } from "@/platform/ipc";
import { onNavigationProvidersChanged } from "@/editor/navigationProviders";
import { CoalescedRefresh } from "@/editor/coalescedRefresh";
import { posToOffset } from "./positions";
import { onLspRefresh, onServerSettled, anyServerBusy } from "./availability";
import { editorPrefs } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
/**
 * A server's reference count ("3 references", csharp-ls's "3 Reference(s)"): Code Vision's
 * Usages shows the same count above the declaration, under its own setting.
 */
const REFERENCE_COUNT = /^\s*\d+\s+references?(\(s\))?\s*$/i;

const set = StateEffect.define<CodeLens[]>();
const field = StateField.define<CodeLens[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(set)) return e.value;
    // Map through edits so block widgets don't vanish/reappear and thrash scroll (#2710).
    if (!tr.docChanged || !value.length) return value;
    const out: CodeLens[] = [];
    for (const l of value) {
      const pos = tr.changes.mapPos(l.pos, -1, MapMode.TrackDel);
      if (pos !== null) out.push({ ...l, pos });
    }
    return out;
  },
  provide: (f) => codeLenses.from(f),
});
export function serverCodeLenses(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0) return [];
  return [
    field,
    ViewPlugin.define(
      (view) =>
        new (class {
          refresh = new CoalescedRefresh((ticket) => void this.run(ticket), 400);
          skipped = false;
          enabled = editorPrefs().inlay.codeVision;
          off: () => void;
          constructor() {
            const offs = [
              onNavigationProvidersChanged(() => this.schedule()),
              onLspRefresh("codeLens", () => this.schedule()),
              onServerSettled(() => this.schedule()),
              // Turning Code Vision off hides these rows too, and turning it back on asks again.
              useProject.subscribe((s, prev) => {
                if (s.settings !== prev.settings && editorPrefs(s.settings).inlay.codeVision !== this.enabled)
                  this.schedule();
              }),
            ];
            this.off = () => offs.forEach((f) => f());
            this.schedule();
          }
          schedule() {
            this.refresh.schedule();
          }
          update(u: ViewUpdate) {
            if (u.docChanged || (this.skipped && shownAgain(u))) this.schedule();
          }
          async run(ticket: number) {
            const text = view.state.doc;
            this.enabled = editorPrefs().inlay.codeVision;
            // Resolving a server's lenses counts references / implementations over the whole project.
            if (!this.enabled || isLibrarySource(ctx)) {
              this.refresh.show(ticket);
              if (view.state.field(field).length) view.dispatch({ effects: set.of([]) });
              return;
            }
            try {
              await whenSynced(view);
              const result = await call(commands.lspCodeLens(ctx.doc));
              if (!this.refresh.current(ticket) || text !== view.state.doc) return;
              this.skipped = !view.dom.isConnected;
              if (this.skipped) return;
              this.refresh.show(ticket);
              const fresh = result.flatMap((l) =>
                l.command && !REFERENCE_COUNT.test(l.command.title)
                  ? [
                      {
                        pos: posToOffset(text, l.range.start),
                        title: l.command.title,
                        // A command without a name is only a label (java-analyzer's implementation count).
                        ...(l.command.command && {
                          run: () => {
                            void call(commands.lspExecuteCommand(ctx.doc, l.command!)).catch(console.warn);
                          },
                        }),
                      },
                    ]
                  : [],
              );
              // A busy server (indexing, loading) can answer with nothing: keep the
              // lenses shown until it settles, instead of blinking the rows away.
              // A partial non-empty answer is applied as-is.
              if (!fresh.length && view.state.field(field).length && anyServerBusy()) return;
              view.dispatch({ effects: set.of(fresh) });
            } catch {
              // A failed request while a server is starting or busy: keep the lenses until it
              // settles. Otherwise the server is gone and so are its lenses.
              if (this.refresh.current(ticket) && view.dom.isConnected && !anyServerBusy()) {
                this.refresh.show(ticket);
                view.dispatch({ effects: set.of([]) });
              }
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
