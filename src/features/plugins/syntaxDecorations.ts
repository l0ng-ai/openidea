/**
 * Theme-token foreground marks from plugins that implement
 * `syntax-decorations`. The editor builds one syntax snapshot per refresh and
 * the host asks every matching plugin. Rainbow tokens use the theme's
 * `--syn-rainbow-*` variables. A mark's own `foreground` carries a dark and a
 * light colour, and the host stylesheet switches between them, so a theme
 * change does not ask the plugin again.
 */
import { syntaxTree } from "@codemirror/language";
import {
  Prec,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range as CmRange,
} from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { registerEditorContribution, shownAgain, useEditorRegistry, whenSynced } from "@/editor/api";
import { enclosingHeaders } from "@/editor/core/cm/stickyScroll";
import { MAX_PREVIEW_LINE_LENGTH, previewHighlights } from "@/editor/core/cm/renderLineContent";
import { docOf, debounce } from "@/editor/lsp/lsp";
import { offsetsToRange, rangeToOffsets } from "@/editor/lsp/positions";
import { call, commands, isTauri, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { hasInvokeRoute } from "@/platform/tauriCore";
import type { Range, SyntaxDecoration, SyntaxDecorationBatch, SyntaxNodeSnapshot } from "@/bindings";
import { usePlugins } from "./store";
import { MAX_SYNTAX_RANGES, syntaxSnapshot, type SyntaxSpan } from "./syntaxSnapshot";

export type SyntaxDecorationMark = SyntaxDecoration;
export type { SyntaxDecorationBatch, SyntaxNodeSnapshot };

/** Tokens the host accepts, mapped onto the existing rainbow palette. */
export const SYNTAX_TOKEN_CLASS: Record<string, string> = {
  "rainbow-1": "cm-plugin-token-rainbow-1",
  "rainbow-2": "cm-plugin-token-rainbow-2",
  "rainbow-3": "cm-plugin-token-rainbow-3",
  "rainbow-4": "cm-plugin-token-rainbow-4",
  "rainbow-5": "cm-plugin-token-rainbow-5",
};

/** Host-owned class. A plugin cannot choose this name or any other class. */
export const PLUGIN_FOREGROUND_CLASS = "cm-plugin-fg";

const COLOR = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;

/** Colour variables for a mark's own foreground; `null` without one or with anything but checked colours. */
export function foregroundStyle(foreground: SyntaxDecoration["foreground"]): string | null {
  if (!foreground || !COLOR.test(foreground.dark) || !COLOR.test(foreground.light)) return null;
  return `--plugin-fg-dark:${foreground.dark};--plugin-fg-light:${foreground.light}`;
}

export function syntaxTokenTheme(): Record<string, { color: string }> {
  const spec: Record<string, { color: string }> = {};
  for (const [token, cls] of Object.entries(SYNTAX_TOKEN_CLASS)) spec[`.${cls}`] = { color: `var(--syn-${token})` };
  return spec;
}

export interface SyntaxDecorationQuery {
  ranges: Range[];
  nodes: SyntaxNodeSnapshot[];
  epoch: number;
}

const syntaxTheme = EditorView.theme(syntaxTokenTheme());

const setMarks = StateEffect.define<DecorationSet>();
export const syntaxDecorationsRefresh = StateEffect.define<null>();

const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setMarks)) return effect.value;
    return value.map(tr.changes);
  },
});

/** Drop tokens, ranges and plugin ids the host must not have produced. */
export function syntaxDecorationSet(doc: EditorState["doc"], marks: readonly SyntaxDecorationMark[]): DecorationSet {
  const built: CmRange<Decoration>[] = [];
  const seen = new Set<string>();
  for (const mark of marks) {
    const foreground = mark.foreground ? foregroundStyle(mark.foreground) : null;
    const cls = mark.foreground
      ? undefined
      : Object.hasOwn(SYNTAX_TOKEN_CLASS, mark.token)
        ? SYNTAX_TOKEN_CLASS[mark.token]
        : undefined;
    if ((!cls && !foreground) || mark.plugin.length === 0 || mark.plugin.length > 200) continue;
    let from: number;
    let to: number;
    try {
      ({ from, to } = rangeToOffsets(doc, mark.range));
    } catch {
      continue;
    }
    if (from >= to || to > doc.length) continue;
    const key = `${mark.plugin}\0${from}\0${to}\0${foreground ?? mark.token}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (foreground) {
      built.push(
        Decoration.mark({ class: PLUGIN_FOREGROUND_CLASS, attributes: { style: foreground } }).range(from, to),
      );
    } else if (cls) {
      built.push(Decoration.mark({ class: cls }).range(from, to));
    }
  }
  built.sort((a, b) => a.from - b.from || a.to - b.to);
  try {
    return Decoration.set(built, true);
  } catch {
    return Decoration.none;
  }
}

/** Visible ranges plus the sticky header lines, which can sit outside the viewport. */
export function syntaxDecorationSpans(state: EditorState, visible: readonly SyntaxSpan[]): SyntaxSpan[] {
  const spans: SyntaxSpan[] = [];
  const add = (from: number, to: number) => {
    if (from >= to || spans.length >= MAX_SYNTAX_RANGES) return;
    const hit = spans.find((span) => from <= span.to && to >= span.from);
    if (!hit) spans.push({ from, to });
    else {
      hit.from = Math.min(hit.from, from);
      hit.to = Math.max(hit.to, to);
    }
  };
  for (const span of visible) add(Math.max(0, span.from), Math.min(state.doc.length, span.to));
  if (visible.length) {
    const first = state.doc.lineAt(Math.max(0, Math.min(visible[0]!.from, state.doc.length))).number;
    for (const lineNo of enclosingHeaders(state, first)) {
      const line = state.doc.line(lineNo);
      add(line.from, Math.min(line.to, line.from + MAX_PREVIEW_LINE_LENGTH));
    }
  }
  return spans;
}

let languages: ReadonlySet<string> | null = null;
/** Bumped when the plugin set changes, before the language list is reloaded. */
let pluginEpoch = 0;

/** Drops in-flight answers. The language list is empty until the reload finishes. */
export function syntaxDecorationPluginsChanged(): void {
  languages = null;
  pluginEpoch += 1;
  poke(true);
}

function languageActive(language: string): boolean {
  return languages != null && (languages.has("*") || languages.has(language));
}

async function hostLanguages(): Promise<ReadonlySet<string>> {
  if (!isTauri() && !hasInvokeRoute()) return new Set();
  try {
    return new Set(await commands.pluginSyntaxDecorationLanguages());
  } catch {
    return new Set();
  }
}

async function hostDecorations(
  doc: number,
  query: SyntaxDecorationQuery,
  signal: AbortSignal,
): Promise<SyntaxDecorationBatch> {
  const request = nextRequestId();
  const abort = () => void commands.cancelRequest(request).catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await call(commands.pluginSyntaxDecorations(request, doc, query.ranges, query.nodes, query.epoch));
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function syntaxDecorationExtensions(
  options: {
    active?: (language: string) => boolean;
    query?: (doc: number, query: SyntaxDecorationQuery, signal: AbortSignal) => Promise<SyntaxDecorationBatch>;
  } = {},
): Extension {
  const active = options.active ?? languageActive;
  const query = options.query ?? hostDecorations;
  return [
    marksField,
    Prec.highest(EditorView.decorations.from(marksField)),
    previewHighlights.of((state) => state.field(marksField, false) ?? Decoration.none),
    syntaxTheme,
    ViewPlugin.fromClass(
      class {
        private generation = 0;
        private destroyed = false;
        private running: AbortController | null = null;
        private readonly schedule = debounce(() => void this.run(), 50);
        constructor(private readonly view: EditorView) {
          this.refresh();
        }
        update(update: ViewUpdate) {
          if (this.destroyed) return;
          const forced = update.transactions.some((tr) =>
            tr.effects.some((effect) => effect.is(syntaxDecorationsRefresh)),
          );
          const treeChanged = syntaxTree(update.startState) !== syntaxTree(update.state);
          if (forced || shownAgain(update) || update.docChanged || update.viewportChanged || treeChanged)
            this.refresh();
        }
        destroy() {
          this.destroyed = true;
          this.generation += 1;
          this.schedule.cancel?.();
          this.running?.abort();
        }
        private refresh() {
          if (this.destroyed) return;
          this.generation++;
          this.running?.abort();
          this.schedule.cancel();
          const language = docOf(this.view)?.language;
          const hasMarks = this.view.state.field(marksField).size !== 0;
          if ((language && active(language)) || hasMarks) this.schedule();
        }
        /** False once the view is gone or a newer refresh has started. */
        private canApply(generation: number): boolean {
          return !this.destroyed && generation === this.generation;
        }
        private apply(generation: number, marks: DecorationSet): void {
          if (!this.canApply(generation)) return;
          try {
            this.view.dispatch({ effects: setMarks.of(marks) });
          } catch {
            // CodeMirror rejects dispatch on a view destroyed during this turn.
          }
        }
        private clear(generation: number): void {
          if (!this.canApply(generation)) return;
          try {
            if (!this.view.state.field(marksField).size) return;
            this.apply(generation, Decoration.none);
          } catch {
            // Reading state after destroy throws; there is nothing left to clear.
          }
        }
        private async run() {
          if (this.destroyed) return;
          const view = this.view;
          const generation = this.generation;
          const doc = docOf(view);
          const clear = () => this.clear(generation);
          if (!view.dom.isConnected || !doc || doc.virtual || doc.large || !active(doc.language)) {
            clear();
            return;
          }
          const state = view.state;
          const owner = pluginEpoch;
          const current = () =>
            this.canApply(generation) && owner === pluginEpoch && view.dom.isConnected && view.state.doc === state.doc;
          const running = (this.running = new AbortController());
          let batch: SyntaxDecorationBatch;
          try {
            await whenSynced(view);
            if (!current()) return;
            const spans = syntaxDecorationSpans(state, view.visibleRanges);
            const nodes = syntaxSnapshot(state, spans);
            if (!nodes.length) {
              clear();
              return;
            }
            const ranges = spans.map((span) => offsetsToRange(state.doc, span.from, span.to));
            batch = await query(doc.doc, { ranges, nodes, epoch: generation }, running.signal);
          } catch {
            if (current()) clear();
            return;
          } finally {
            if (this.running === running) this.running = null;
          }
          if (!current() || batch.epoch !== generation) return;
          if (batch.stale) {
            this.refresh();
            return;
          }
          this.apply(generation, syntaxDecorationSet(view.state.doc, batch.marks));
        }
      },
    ),
  ];
}

function poke(clear = false) {
  for (const editor of useEditorRegistry.getState().editors) {
    try {
      const refresh = syntaxDecorationsRefresh.of(null);
      editor.view.dispatch({ effects: clear ? [setMarks.of(Decoration.none), refresh] : refresh });
    } catch {
      // The editor can close while a plugin list reload is in flight.
    }
  }
}

/** Loads the provider list and drops marks when plugins or their settings change. */
export function startPluginSyntaxDecorations(): () => void {
  let disposed = false;
  const reload = () => {
    const epoch = pluginEpoch;
    void hostLanguages().then((next) => {
      if (disposed || epoch !== pluginEpoch) return;
      languages = next;
      poke();
    });
  };
  const offPlugins = usePlugins.subscribe((state, prev) => {
    if (state.plugins === prev.plugins) return;
    syntaxDecorationPluginsChanged();
    reload();
  });
  const offSettings =
    isTauri() || hasInvokeRoute()
      ? onIdeEvent("settingsChanged", (event) => {
          if (event.key.startsWith("appearance.") || event.key.includes("theme") || event.key.includes("colorScheme"))
            return;
          poke();
        })
      : () => {};
  const off = registerEditorContribution({
    id: "plugins.syntaxDecorations",
    extensions: (ctx) => (ctx.virtual || ctx.large ? [] : syntaxDecorationExtensions()),
  });
  reload();
  return () => {
    disposed = true;
    offPlugins();
    offSettings();
    off();
    syntaxDecorationPluginsChanged();
  };
}
