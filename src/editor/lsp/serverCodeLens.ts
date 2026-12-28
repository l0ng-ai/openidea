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
 * A server's reference count ("3 references", csharp-ls's "3 Reference(s)", java-analyzer's
 * "3 处引用" in Chinese): Code Vision's Usages shows the same count above the declaration, under
 * its own setting. The title is all that identifies it: the command may be empty (#9329).
 */
const REFERENCE_COUNT = /^\s*\d+\s+(references?(\(s\))?|处引用)\s*$/i;

/**
 * A server's implementation count (java-analyzer's "3 implementation(s)" / "3 个实现"): Code
 * Vision owns this count for Java. Other languages may fall back to server counts.
 */
const IMPLEMENTATION_COUNT = /^\s*\d+\s+(implementations?(\(s\))?|个实现)\s*$/i;

/** The Code Vision switches that decide which server lenses show. */
const lensPrefs = (settings?: Parameters<typeof editorPrefs>[0]) => {
  const inlay = editorPrefs(settings).inlay;
  return `${inlay.codeVision}:${inlay.codeVision && inlay.codeVisionInheritors}`;
};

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
          running = false;
          again = false;
          enabled = editorPrefs().inlay.codeVision;
          prefs = lensPrefs();
          off: () => void;
          constructor() {
            const offs = [
              onNavigationProvidersChanged(() => this.schedule()),
              onLspRefresh("codeLens", () => this.schedule()),
              onServerSettled(() => this.schedule()),
              // Turning Code Vision off hides these rows too, and turning it back on asks again;
              // turning Inheritors on or off swaps the server's implementation counts.
              useProject.subscribe((s, prev) => {
                if (s.settings !== prev.settings && lensPrefs(s.settings) !== this.prefs) this.schedule();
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
          /** One request at a time: a server slower than the triggers would collect them. */
          async run(ticket: number) {
            if (this.running) {
              this.again = true;
              return;
            }
            this.running = true;
            try {
              await this.load(ticket);
            } finally {
              this.running = false;
              if (this.again) this.schedule();
              this.again = false;
            }
          }
          async load(ticket: number) {
            const text = view.state.doc;
            this.enabled = editorPrefs().inlay.codeVision;
            this.prefs = lensPrefs();
            // In Java, disabling Inheritors must not start a second project-wide count on the server.
            const allowServerCounts = ctx.language !== "java" && !editorPrefs().inlay.codeVisionInheritors;
            // Resolving a server's lenses counts references / implementations over the whole project.
            if (!this.enabled || isLibrarySource(ctx)) {
              this.refresh.show(ticket);
              if (view.state.field(field).length) view.dispatch({ effects: set.of([]) });
              return;
            }
            // An editor behind another tab asks when it is shown again.
            this.skipped = !view.dom.isConnected;
            if (this.skipped) return;
            try {
              await whenSynced(view);
              const result = await call(commands.lspCodeLens(ctx.doc, allowServerCounts));
              if (!this.refresh.current(ticket) || text !== view.state.doc) return;
              this.skipped = !view.dom.isConnected;
              if (this.skipped) return;
              this.refresh.show(ticket);
              const fresh = result.flatMap((l) => {
                if (!l.command || REFERENCE_COUNT.test(l.command.title)) return [];
                if (!allowServerCounts && IMPLEMENTATION_COUNT.test(l.command.title)) return [];
                // A command the server could not name ("count only", java-analyzer without a
                // "show locations" command) shows its text instead of a dead button (#8778).
                const run = l.command.command
                  ? () => void call(commands.lspExecuteCommand(ctx.doc, l.command!)).catch(console.warn)
                  : undefined;
                return [{ pos: posToOffset(text, l.range.start), title: l.command.title, run }];
              });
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
