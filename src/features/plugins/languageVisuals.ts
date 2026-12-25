/** Embedded highlighting and command gutter actions share the editor-provider refresh. */
import {
  Prec,
  RangeSet,
  StateEffect,
  StateField,
  type Extension,
  type EditorState,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { highlightingFor } from "@codemirror/language";
import { highlightTree } from "@lezer/highlight";
import {
  iconAreaSource,
  mapLineStart,
  navigationEpoch,
  onNavigationProvidersChanged,
  rangeToOffsets,
  shownAgain,
  whenSynced,
  type EditorDocContext,
} from "@/editor/api";
import { pluginVisuals } from "@/editor/lsp/pluginVisuals";
import { CoalescedRefresh } from "@/editor/coalescedRefresh";
import { findLanguageDescription, languageInfo, loadSupport } from "@/editor/core/cm/languages";
import { call, commands, type GutterAction, type Injection } from "@/platform/ipc";
import { gutterIconMarkup } from "@/ui/icons";
import { resolveMarkerIcon, onMarkerIconsChanged } from "./markerIcons";
import { markerIcon } from "./lineMarkerGutter";
import { runEditorAction } from "./runEditorAction";
import { withGutterButton } from "./gutterAnchor";
import { hoverActionLayer, type HoverActionLayer, type PlacedHoverAction } from "./hoverActions";
import styles from "@/editor/navigation/LineMarkers.module.css";

/** Text of the embedded language without a colour of its own, instead of the host string's colour. */
const plain = Decoration.mark({ class: "cm-injected-text" });

export async function injectedHighlights(state: EditorState, injections: readonly Injection[]): Promise<DecorationSet> {
  const ranges = await Promise.all(
    injections.map(async (i) => {
      const { from, to } = rangeToOffsets(state.doc, i.range);
      if (from >= to) return [];
      const desc = findLanguageDescription(languageInfo(i.language)?.uiMode ?? i.language, "");
      const support = desc ? await loadSupport(desc) : null;
      if (!support) return [];
      const marks = [] as ReturnType<Decoration["range"]>[];
      let end = from;
      const plainTo = (pos: number) => {
        if (end < pos) marks.push(plain.range(end, pos));
      };
      highlightTree(
        support.language.parser.parse(state.sliceDoc(from, to)),
        { style: (tags) => highlightingFor(state, tags) },
        (a, b, cls) => {
          plainTo(from + a);
          marks.push(Decoration.mark({ class: cls }).range(from + a, from + b));
          end = from + b;
        },
      );
      plainTo(to);
      return marks;
    }),
  );
  return Decoration.set(ranges.flat(), true);
}
const setHighlight = StateEffect.define<DecorationSet>();
const highlights = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setHighlight)) return e.value;
    return tr.docChanged ? Decoration.none : value;
  },
  // Above the host language's own highlighting (`Prec.high`), which colours the whole string.
  provide: (f) => [
    Prec.highest(EditorView.decorations.from(f)),
    EditorView.baseTheme({ ".cm-injected-text": { color: "var(--fg-editor, var(--fg))" } }),
  ],
});
class ActionMarker extends GutterMarker {
  constructor(
    readonly plugin: string,
    readonly action: GutterAction,
    readonly ctx: EditorDocContext,
  ) {
    super();
  }
  override eq(other: GutterMarker) {
    return (
      other instanceof ActionMarker &&
      other.plugin === this.plugin &&
      other.action.icon === this.action.icon &&
      other.action.tooltip === this.action.tooltip &&
      other.action.command === this.action.command &&
      other.action.argument === this.action.argument
    );
  }
  override toDOM(view: EditorView) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = `${styles.marker} cm-plugin-gutter-action`;
    el.title = this.action.tooltip;
    el.setAttribute("aria-label", this.action.tooltip);
    el.innerHTML = gutterIconMarkup(markerIcon(this.action.icon)) ?? "";
    el.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const current = actionsCurrent(view.state);
      const pos = view.posAtDOM(el);
      void withGutterButton(view, el, this.action.line, () =>
        runEditorAction(view, this.ctx, {
          plugin: this.plugin,
          command: this.action.command,
          argument: this.action.argument,
          title: this.action.tooltip,
          pos,
          // Edited since the plugin placed it: the action may no longer mean this line.
          current,
        }),
      ).then(() => {
        if (current && view.dom.isConnected) view.dispatch({ effects: refreshActions.of(null) });
      });
    };
    return el;
  }
}
type PlacedAction = { pos: number; marker: ActionMarker };
const setActions = StateEffect.define<PlacedAction[]>();
const refreshActions = StateEffect.define<null>();
/**
 * The plugins' actions and the text they were placed for. After an edit they stay where the
 * edit moved them (no flicker while typing) but are inert until the providers answer for the
 * new text: an action placed for older text may run the wrong target.
 */
const actions = StateField.define<{ placed: PlacedAction[]; text: Text | null }>({
  create: () => ({ placed: [], text: null }),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setActions)) return { placed: e.value, text: tr.state.doc };
    if (!tr.docChanged) return v;
    return { ...v, placed: v.placed.map((a) => ({ ...a, pos: mapLineStart(tr, a.pos) })) };
  },
  provide: (f) =>
    EditorView.editorAttributes.compute([f, "doc"], (state): Record<string, string> =>
      state.field(f).placed.length > 0 && !actionsCurrent(state) ? { class: "cm-plugin-actions-stale" } : {},
    ),
});
/** Whether the actions were placed for the editor's current text. */
function actionsCurrent(state: EditorState): boolean {
  return state.field(actions, false)?.text === state.doc;
}
const staleTheme = EditorView.baseTheme({
  "&.cm-plugin-actions-stale .cm-plugin-gutter-action": { opacity: "0.5", cursor: "default" },
});
/** In the shared icon area, beside the plugins' line markers. */
const actionSource = iconAreaSource.of({
  order: 65,
  markers: (view) =>
    RangeSet.of(
      view.state.field(actions).placed.map((a) => a.marker.range(a.pos)),
      true,
    ),
});
function placeActions(
  ctx: EditorDocContext,
  text: Text,
  gutterActions: readonly [string, GutterAction][],
): Promise<PlacedAction[]> {
  return Promise.all(
    gutterActions
      .filter(([, a]) => a.line < text.lines)
      .map(async ([plugin, a]) => ({
        pos: text.line(a.line + 1).from,
        marker: new ActionMarker(plugin, { ...a, icon: await resolveMarkerIcon(plugin, a.icon) }, ctx),
      })),
  );
}
/** `a` plus the actions of `b` not already in it (same line, same action). */
function union(a: PlacedAction[], b: PlacedAction[]): PlacedAction[] {
  return [...a, ...b.filter((x) => !a.some((y) => y.pos === x.pos && y.marker.eq(x.marker)))];
}
/** Past the edit-path budget's hard limit (500 ms), so the cut call no longer holds the plugin. */
const LATE_RETRY_MS = 1000;
const LATE_RETRIES = 3;
export function pluginLanguageVisuals(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0) return [];
  return [
    highlights,
    actions,
    actionSource,
    staleTheme,
    ViewPlugin.define(
      (view) =>
        new (class {
          skipped = false;
          /** Full refreshes started or shown: an ask again counts only if none came after it. */
          fulls = 0;
          /** Asks again left for the plugins too late to answer the last full refresh. */
          lateRetries = 0;
          lateTimer: ReturnType<typeof setTimeout> | undefined;
          /** What asks again got for this text and provider epoch: a full refresh answered from the
           * request cache (or still late) shows it again instead of dropping it. */
          answered = { text: null as Text | null, epoch: -1, plugins: new Set<string>(), placed: [] as PlacedAction[] };
          closed = false;
          fresh = false;
          off: () => void;
          hover: HoverActionLayer;
          refresh = new CoalescedRefresh((ticket) => void this.run(ticket), 300);
          constructor() {
            this.hover = hoverActionLayer(view, ctx);
            const a = onNavigationProvidersChanged(() => this.refresh.schedule());
            const b = onMarkerIconsChanged(() => this.refresh.schedule());
            this.off = () => {
              a();
              b();
            };
            this.refresh.schedule();
          }
          update(u: ViewUpdate) {
            const asked = u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshActions)));
            if (asked) this.fresh = true;
            if (u.docChanged || (this.skipped && shownAgain(u)) || asked) this.refresh.schedule();
          }
          async run(ticket: number) {
            const text = view.state.doc;
            const fresh = this.fresh;
            this.fresh = false;
            if (fresh) this.answered = { text: null, epoch: -1, plugins: new Set(), placed: [] };
            this.fulls++;
            try {
              const result = await pluginVisuals(view, ctx, fresh);
              const deco = await injectedHighlights(view.state, result.injections);
              const hover = await Promise.all(
                (result.hoverActions ?? []).map(async ([plugin, a]) => ({
                  plugin,
                  action: { ...a, icon: await resolveMarkerIcon(plugin, a.icon) },
                })),
              );
              const placed = await placeActions(ctx, text, result.gutterActions);
              if (!this.refresh.current(ticket) || view.state.doc !== text) return;
              this.skipped = !view.dom.isConnected;
              if (this.skipped) return;
              this.refresh.show(ticket);
              this.fulls++;
              const late = result.lateGutterActions ?? [];
              const known = this.answeredFor(text);
              const kept = known ? known.placed.filter((a) => late.includes(a.marker.plugin)) : [];
              view.dispatch({ effects: [setHighlight.of(deco), setActions.of(union(placed, kept))] });
              this.hover.set(hover as PlacedHoverAction[]);
              this.lateRetries = LATE_RETRIES;
              this.askAgainLater(
                text,
                late.filter((p) => !known?.plugins.has(p)),
              );
            } catch (error) {
              console.debug("[plugin language visuals]", error);
            }
          }
          /**
           * A plugin too late to answer gave no answer, not "no actions": it is asked again, after
           * its cut call has ended. An ask again only adds that plugin's actions; what a full
           * refresh shows (removals included) is never undone by it.
           */
          askAgainLater(text: Text, late: readonly string[]) {
            clearTimeout(this.lateTimer);
            if (!late.length || this.lateRetries <= 0) return;
            const fulls = this.fulls;
            this.lateTimer = setTimeout(() => void this.askAgain(text, late, fulls), LATE_RETRY_MS);
          }
          answeredFor(text: Text) {
            const a = this.answered;
            return a.text === text && a.epoch === navigationEpoch() ? a : null;
          }
          async askAgain(text: Text, late: readonly string[], fulls: number) {
            const epoch = navigationEpoch();
            const current = () => !this.closed && view.state.doc === text && this.fulls === fulls;
            if (!current()) return;
            if (!view.dom.isConnected) return void (this.skipped = true);
            this.lateRetries--;
            try {
              await whenSynced(view);
              const answer = await call(commands.pluginGutterActions(ctx.doc));
              const answered = answer.actions.filter(([plugin]) => late.includes(plugin));
              const placed = await placeActions(ctx, text, answered);
              if (!current()) return;
              if (!view.dom.isConnected) return void (this.skipped = true);
              const shown = view.state.field(actions).placed;
              const merged = union(shown, placed);
              if (merged.length > shown.length) view.dispatch({ effects: setActions.of(merged) });
              const known = this.answeredFor(text) ?? { text, epoch, plugins: new Set<string>(), placed: [] };
              for (const p of late) if (!answer.late.includes(p)) known.plugins.add(p);
              this.answered = { ...known, placed: union(known.placed, placed) };
              this.askAgainLater(
                text,
                late.filter((p) => answer.late.includes(p)),
              );
            } catch (error) {
              console.debug("[plugin gutter actions]", error);
            }
          }
          destroy() {
            this.closed = true;
            clearTimeout(this.lateTimer);
            this.refresh.close();
            this.off();
            this.hover.destroy();
          }
        })(),
    ),
  ];
}
