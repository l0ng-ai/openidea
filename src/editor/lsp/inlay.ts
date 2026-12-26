/**
 * Inlay hints (settings.editor.inlayHints) for the visible range, refreshed
 * after edits / scrolling (debounced) and rendered as subtle inline widgets.
 * Label parts that name a declaration navigate there on ⌘-click; right-click
 * offers to disable hints of that kind.
 */
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { openCodeLocation, shownAgain, type EditorDocContext } from "@/editor/api";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { call, commands, isTauri, type InlayHint } from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { isNavigationGesture, navigationModifierHeld, onNavigationModifier } from "@/platform/navigationModifier";
import { showContextMenu, type MenuItem } from "@/ui";
import { useProject } from "@/platform/project";
import { editorPrefs } from "@/platform/editorSettings";
import { debounce, docOf, isUnavailable, lspRequest } from "./lsp";
import { offsetsToRange, posToOffset } from "./positions";
import { featureBackoff, onLspRefresh, onServerSettled, anyServerBusy } from "./availability";
import { gotoTargets } from "./navigation";
import { tx, txPart } from "@/platform/i18n";

const KIND_LABEL: Record<InlayHint["kind"], string> = {
  type: "Type hints",
  parameter: "Parameter name hints",
  other: "Other hints",
  closingLabel: "Closing labels",
};

/** The `editor.inlay.*` switch for each kind. */
const KIND_SETTING = {
  type: "types",
  parameter: "parameters",
  other: "other",
  closingLabel: "closingLabels",
} as const satisfies Record<InlayHint["kind"], string>;

async function setEditorSetting(key: string, value: unknown) {
  if (!isTauri()) return;
  useProject.setState({ settings: await call(commands.settingsSet("global", `editor.${key}`, JSON.stringify(value))) });
}

const inlayBackoff = featureBackoff();

/** A type hint after an identifier can resolve that identifier's inferred type. */
function typeHintOffset(view: EditorView, at: number): number | null {
  if (at <= 0 || at > view.state.doc.length) return null;
  const word = view.state.wordAt(at - 1);
  return word?.to === at ? word.from : null;
}

/** Right-click on a hint: turn its kind off (IDEA's "Disable '…' hints"), or open the settings. */
export function inlayMenuItems(kind: InlayHint["kind"]): MenuItem[] {
  return [
    {
      label: tx`Disable ${txPart(KIND_LABEL[kind])}`,
      run: () => void setEditorSetting(`inlay.${KIND_SETTING[kind]}`, false),
    },
    { kind: "separator" },
    { label: "Inlay Hints Settings…", run: () => void executeAction("file.settings", "editor.inlayHints") },
  ];
}

/** The longest label shown in full; longer ones end in "…" with the full text on hover, as in IDEA. */
export const MAX_LABEL_LENGTH = 50;

/** `values` cut to `max` characters in all, the last one kept ending in "…"; parts past it dropped. */
export function truncateParts(values: readonly string[], max = MAX_LABEL_LENGTH): string[] {
  if (values.reduce((n, v) => n + v.length, 0) <= max) return [...values];
  const out: string[] = [];
  let left = max - 1;
  for (const value of values) {
    if (value.length >= left) {
      out.push(`${value.slice(0, left)}…`);
      break;
    }
    out.push(value);
    left -= value.length;
  }
  return out;
}

class InlayWidget extends WidgetType {
  constructor(readonly hint: InlayHint) {
    super();
  }
  eq(other: InlayWidget) {
    const a = this.hint,
      b = other.hint;
    return (
      a.label === b.label &&
      a.kind === b.kind &&
      a.tooltip === b.tooltip &&
      a.paddingLeft === b.paddingLeft &&
      a.paddingRight === b.paddingRight &&
      (a.parts?.length ?? 0) === (b.parts?.length ?? 0) &&
      (a.parts ?? []).every(
        (p, i) =>
          p.location?.path === b.parts[i]?.location?.path &&
          p.value === b.parts[i]?.value &&
          p.tooltip === b.parts[i]?.tooltip,
      )
    );
  }
  toDOM(view: EditorView) {
    const el = document.createElement("span");
    el.className = `cm-lsp-inlay cm-lsp-inlay-${this.hint.kind}`;
    if (this.hint.paddingLeft) el.classList.add("cm-lsp-inlay-pl");
    if (this.hint.paddingRight) el.classList.add("cm-lsp-inlay-pr");
    const parts = this.hint.parts ?? [];
    const cut = this.hint.label.length > MAX_LABEL_LENGTH;
    if (parts.some((p) => p.location || p.tooltip)) {
      const shown = truncateParts(parts.map((p) => p.value));
      for (const [i, value] of shown.entries()) {
        const part = parts[i]!;
        const span = document.createElement("span");
        span.textContent = value;
        // A part's own tooltip hides the hint's: put the full label above it when the label is cut.
        if (part.tooltip) span.title = cut ? `${this.hint.label}\n\n${part.tooltip}` : part.tooltip;
        if (part.location) {
          span.className = "cm-lsp-inlay-part";
          const loc = part.location;
          // ⌘-click (Ctrl elsewhere) navigates to the declaration the part names, as in IDEA.
          span.addEventListener("mousedown", (e) => {
            if (e.button !== 0 || !isNavigationGesture(e)) return;
            e.preventDefault();
            e.stopPropagation();
            void openCodeLocation(loc.path, { line: loc.range.start.line, col: loc.range.start.col });
          });
        }
        el.appendChild(span);
      }
    } else el.textContent = truncateParts([this.hint.label])[0] ?? "";
    // A plain type hint (basedpyright's `: Series`) names no location: ⌘-click opens the preceding identifier's type.
    if (
      this.hint.kind === "type" &&
      !parts.some((p) => p.location) &&
      typeHintOffset(view, posToOffset(view.state.doc, this.hint.position)) !== null
    ) {
      el.classList.add("cm-lsp-inlay-part");
      el.addEventListener("mousedown", (e) => {
        if (e.button !== 0 || !isNavigationGesture(e)) return;
        const offset = typeHintOffset(view, view.posAtDOM(el));
        if (offset === null) return;
        e.preventDefault();
        e.stopPropagation();
        void gotoTargets(view, "typeDefinition", offset);
      });
    }
    // A cut label shows in full on hover, above the server's own tooltip.
    const title = [cut ? this.hint.label : "", this.hint.tooltip ?? ""].filter(Boolean).join("\n\n");
    if (title) el.title = title;
    el.setAttribute("aria-hidden", "true");
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      view.focus();
      showContextMenu(e, inlayMenuItems(this.hint.kind));
    });
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

const setInlays = StateEffect.define<DecorationSet>();

const inlayField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) if (e.is(setInlays)) return e.value;
    return tr.docChanged ? deco.map(tr.changes) : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export function inlayDecorations(view: EditorView, hints: readonly InlayHint[]): DecorationSet {
  const doc = view.state.doc;
  return Decoration.set(
    hints.map((h) =>
      Decoration.widget({ widget: new InlayWidget(h), side: h.kind === "parameter" ? 1 : -1 }).range(
        posToOffset(doc, h.position),
      ),
    ),
    true,
  );
}

const enabled = (language: string) =>
  useProject.getState().settings?.editor?.inlayHints !== false &&
  !editorPrefs().inlay.disabledLanguages.includes(language);

/** Inlay Hints settings: per kind (types / parameters / other / closing labels). */
const shownKind = (kind: InlayHint["kind"]): boolean => editorPrefs().inlay[KIND_SETTING[kind]];

/** Every editor's hints, for `refreshInlayHints`. */
const live = new Set<{ refreshFor(matches: (doc: EditorDocContext) => boolean): void }>();

/** Asks again for the hints of the open documents `matches` names; a hidden one asks once shown. */
export function refreshInlayHints(matches: (doc: EditorDocContext) => boolean) {
  for (const each of live) each.refreshFor(matches);
}

const inlayPlugin = ViewPlugin.fromClass(
  class {
    private generation = 0;
    private schedule = debounce(() => void this.run(), 400);
    private unsubscribe: () => void;
    private offReady: () => void;
    private offSettled: () => void;
    private offModifier: () => void;
    private skipped = false;
    constructor(private view: EditorView) {
      live.add(this);
      this.refresh();
      view.contentDOM.classList.toggle("cm-lsp-navigation-modifier", navigationModifierHeld());
      this.offModifier = onNavigationModifier((held) =>
        view.contentDOM.classList.toggle("cm-lsp-navigation-modifier", held),
      );
      this.unsubscribe = useProject.subscribe((s, prev) => {
        if (
          s.settings?.editor?.inlayHints !== prev.settings?.editor?.inlayHints ||
          s.settings?.editor?.inlay !== prev.settings?.editor?.inlay
        )
          this.refresh();
      });
      this.offReady = onLspRefresh("inlayHints", () => this.refresh());
      // Answers given while the server was busy may have been partial; ask again once it settles.
      this.offSettled = onServerSettled(() => this.refresh());
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || (this.skipped && shownAgain(u))) this.refresh();
    }
    refreshFor(matches: (doc: EditorDocContext) => boolean) {
      const doc = docOf(this.view);
      if (!doc || !matches(doc)) return;
      // Nothing answered for it before; a plugin does now.
      inlayBackoff.clear(doc.doc);
      this.refresh();
    }
    private refresh() {
      this.generation++;
      this.schedule();
    }
    async run() {
      const view = this.view;
      this.skipped = !view.dom.isConnected;
      if (this.skipped) return;
      const doc = docOf(view);
      if (!doc) return;
      if (!enabled(doc.language)) {
        if (view.state.field(inlayField).size) view.dispatch({ effects: setInlays.of(Decoration.none) });
        return;
      }
      // The server is unavailable. While a server is starting or busy (a restart), keep the
      // hints shown — they map through edits, and the settled refresh re-queries — instead of
      // wiping them on every pass; a server that stays down takes its hints with it.
      if (inlayBackoff.active(doc.doc)) {
        if (!anyServerBusy() && view.state.field(inlayField).size)
          view.dispatch({ effects: setInlays.of(Decoration.none) });
        return;
      }
      const state = view.state;
      const generation = this.generation;
      const wanted = () => generation === this.generation && view.state.doc === state.doc;
      const { from, to } = view.viewport;
      const first = state.doc.lineAt(from).from;
      const last = state.doc.lineAt(to).to;
      try {
        const hints = await lspRequest(
          () => commands.lspInlayHints(doc.doc, offsetsToRange(state.doc, first, last)),
          wanted,
        );
        if (!wanted()) return;
        const fresh = hints.filter((h) => shownKind(h.kind));
        // A busy server (indexing, loading a build) can answer with nothing: keep the
        // hints shown until it settles, instead of blinking them away and reflowing
        // text. A partial non-empty answer is applied as-is: a subset of hints given
        // mid-spell is trusted until the settled refresh that follows replaces it.
        if (!fresh.length && view.state.field(inlayField).size && anyServerBusy()) return;
        view.dispatch({
          effects: setInlays.of(inlayDecorations(view, fresh)),
        });
      } catch (e) {
        if (wanted() && isUnavailable(e)) inlayBackoff.mark(doc.doc);
      }
    }
    destroy() {
      live.delete(this);
      this.generation++;
      this.schedule.cancel();
      this.unsubscribe();
      this.offReady();
      this.offSettled();
      this.offModifier();
      this.view.contentDOM.classList.remove("cm-lsp-navigation-modifier");
    }
  },
);

export function inlayExtension(): Extension {
  return [inlayField, inlayPlugin];
}
