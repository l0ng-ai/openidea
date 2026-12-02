/**
 * Theme-token foreground marks from plugins that implement
 * `syntax-decorations`. The editor builds one syntax snapshot per refresh and
 * the host asks every matching plugin. Rainbow tokens use the theme's
 * `--syn-rainbow-*` variables. A validated `fg:RRGGBB/RRGGBB` token carries a
 * dark and a light foreground, and the host stylesheet switches between them,
 * so a theme change does not ask the plugin again.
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
import { registerEditorContribution, useEditorRegistry, type EditorDocContext } from "@/editor/api";
import { enclosingHeaders } from "@/editor/core/cm/stickyScroll";
import { MAX_PREVIEW_LINE_LENGTH, previewHighlights } from "@/editor/core/cm/renderLineContent";
import { docOf, debounce } from "@/editor/lsp/lsp";
import { offsetsToRange, rangeToOffsets } from "@/editor/lsp/positions";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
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

const FOREGROUND_TOKEN = /^fg:([0-9A-Fa-f]{6})\/([0-9A-Fa-f]{6})$/;

/** Colour variables only. `null` rejects every other token, including CSS. */
export function foregroundStyle(token: string): string | null {
  const match = FOREGROUND_TOKEN.exec(token);
  if (!match) return null;
  return `--plugin-fg-dark:#${match[1]!.toUpperCase()};--plugin-fg-light:#${match[2]!.toUpperCase()}`;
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
    const cls = SYNTAX_TOKEN_CLASS[mark.token];
    const foreground = foregroundStyle(mark.token);
    if ((!cls && !foreground) || mark.plugin.length === 0 || mark.plugin.length > 200) continue;
    let from: number;
    let to: number;
    try {
      ({ from, to } = rangeToOffsets(doc, mark.range));
    } catch {
      continue;
    }
    if (from >= to || to > doc.length) continue;
    const key = `${mark.plugin}\0${from}\0${to}\0${mark.token}`;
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

function setSyntaxDecorationLanguages(next: ReadonlySet<string> | null): void {
  languages = next;
}

/** Drops in-flight answers. The language list is empty until the reload finishes. */
export function syntaxDecorationPluginsChanged(): void {
  languages = null;
  pluginEpoch += 1;
  poke();
}

function languageActive(language: string): boolean {
  return languages != null && (languages.has("*") || languages.has(language));
}

async function hostLanguages(): Promise<void> {
  if (!isTauri()) {
    languages = new Set();
    return;
  }
  try {
    languages = new Set(await commands.pluginSyntaxDecorationLanguages());
  } catch {
    languages = new Set();
  }
}

async function hostDecorations(doc: number, query: SyntaxDecorationQuery): Promise<SyntaxDecorationBatch> {
  return await call(commands.pluginSyntaxDecorations(doc, query.ranges, query.nodes, query.epoch));
}

export function syntaxDecorationExtensions(
  options: {
    active?: (language: string) => boolean;
    query?: (doc: number, query: SyntaxDecorationQuery) => Promise<SyntaxDecorationBatch>;
  } = {},
): Extension {
  const active = options.active ?? languageActive;
  const query = options.query ?? hostDecorations;
  return [
    marksField,
    Prec.highest(EditorView.decorations.from(marksField)),
    previewHighlights.of((state) => state.field(marksField, false) ?? Decoration.none),
    EditorView.theme(syntaxTokenTheme()),
    ViewPlugin.fromClass(
      class {
        private generation = 0;
        private destroyed = false;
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
          if (forced || update.docChanged || update.viewportChanged || update.geometryChanged || treeChanged)
            this.refresh();
        }
        destroy() {
          this.destroyed = true;
          this.generation += 1;
          this.schedule.cancel?.();
        }
        private refresh() {
          if (this.destroyed) return;
          this.generation++;
          this.schedule();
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
          if (!doc || doc.virtual || doc.large || !active(doc.language)) {
            clear();
            return;
          }
          const state = view.state;
          const spans = syntaxDecorationSpans(state, view.visibleRanges);
          if (!spans.length) {
            clear();
            return;
          }
          const nodes = syntaxSnapshot(state, spans);
          const ranges = spans.map((span) => offsetsToRange(state.doc, span.from, span.to));
          const owner = pluginEpoch;
          const current = () => this.canApply(generation) && owner === pluginEpoch && view.state.doc === state.doc;
          let batch: SyntaxDecorationBatch;
          try {
            batch = await query(doc.doc, { ranges, nodes, epoch: generation });
          } catch {
            if (this.canApply(generation) && view.state.doc !== state.doc) clear();
            return;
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

function poke() {
  for (const editor of useEditorRegistry.getState().editors) {
    try {
      editor.view.dispatch({ effects: syntaxDecorationsRefresh.of(null) });
    } catch {
      // The editor can close while a plugin list reload is in flight.
    }
  }
}

/** Loads the provider list and drops marks when plugins or their settings change. */
export function startPluginSyntaxDecorations(): () => void {
  let disposed = false;
  const reload = () => {
    void hostLanguages().then(() => {
      if (!disposed) poke();
    });
  };
  const offPlugins = usePlugins.subscribe(() => {
    syntaxDecorationPluginsChanged();
    reload();
  });
  const offSettings = isTauri()
    ? onIdeEvent("settingsChanged", (event) => {
        if (event.key.startsWith("appearance.") || event.key.includes("theme") || event.key.includes("colorScheme"))
          return;
        poke();
      })
    : () => {};
  const off = registerEditorContribution({
    id: "plugins.syntaxDecorations",
    extensions: (_ctx: EditorDocContext) => syntaxDecorationExtensions(),
  });
  reload();
  return () => {
    disposed = true;
    offPlugins();
    offSettings();
    off();
    setSyntaxDecorationLanguages(null);
    poke();
  };
}
