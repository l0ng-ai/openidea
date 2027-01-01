/**
 * A highlighted preview edit (`editor.preview-edit`): the new text replaces
 * `range` as one undoable transaction. Enter, the Accept button or an edit
 * inside the range accepts it; Escape or Reject restores the original text.
 */
import { EditorSelection, Prec, RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType } from "@codemirror/view";
import { tx } from "@/platform/i18n";
import styles from "./editorPreview.module.css";

export interface EditorPreview {
  from: number;
  to: number;
  original: string;
}

const setPreview = StateEffect.define<EditorPreview>();
const clearPreview = StateEffect.define<boolean>();

export const previewField = StateField.define<EditorPreview | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setPreview)) return effect.value;
      if (effect.is(clearPreview)) return null;
    }
    if (!value || !tr.docChanged) return value;
    if (tr.isUserEvent("undo") || tr.isUserEvent("redo")) {
      const from = tr.changes.mapPos(value.from, 1);
      return { ...value, from, to: Math.max(from, tr.changes.mapPos(value.to, -1)) };
    }
    let accepted = false;
    tr.changes.iterChanges((from, to) => {
      if (from === to) {
        if (from > value.from && from < value.to) accepted = true;
      } else if (from < value.to && to > value.from) {
        accepted = true;
      }
    });
    if (accepted) return null;
    const from = tr.changes.mapPos(value.from, 1);
    return { ...value, from, to: Math.max(from, tr.changes.mapPos(value.to, -1)) };
  },
});

interface Pending {
  resolve: (accepted: boolean) => void;
  cleanup: () => void;
}

const pending = new WeakMap<EditorView, Pending>();

function settle(view: EditorView, accepted: boolean) {
  const entry = pending.get(view);
  if (!entry) return;
  pending.delete(view);
  entry.cleanup();
  entry.resolve(accepted);
}

const watcher = ViewPlugin.define((view) => {
  let last = view.state.field(previewField, false) ?? null;
  return {
    update(u) {
      const current = u.state.field(previewField, false) ?? null;
      if (last && !current) {
        let accepted = true;
        for (const tr of u.transactions) {
          for (const effect of tr.effects) if (effect.is(clearPreview)) accepted = effect.value;
        }
        settle(view, accepted);
      }
      last = current;
    },
    destroy() {
      settle(view, false);
    },
  };
});

class ToolbarWidget extends WidgetType {
  override eq(other: WidgetType): boolean {
    return other instanceof ToolbarWidget;
  }

  override toDOM(view: EditorView): HTMLElement {
    const dom = document.createElement("div");
    dom.className = styles.toolbar ?? "";
    dom.setAttribute("role", "group");
    dom.setAttribute("aria-label", tx("Preview edit"));
    for (const [action, label, accepted] of [
      ["accept", tx("Accept"), true],
      ["reject", tx("Reject"), false],
    ] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = accepted ? `${styles.button ?? ""} ${styles.accept ?? ""}` : (styles.button ?? "");
      button.dataset.previewAction = action;
      button.setAttribute("aria-label", label);
      button.textContent = label;
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (accepted) acceptEditorPreview(view);
        else rejectEditorPreview(view);
        view.focus();
      });
      dom.appendChild(button);
    }
    return dom;
  }

  override get estimatedHeight(): number {
    return 24;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

export function acceptEditorPreview(view: EditorView): boolean {
  if (!view.state.field(previewField, false)) return false;
  view.dispatch({ effects: clearPreview.of(true) });
  return true;
}

export function rejectEditorPreview(view: EditorView): boolean {
  const preview = view.state.field(previewField, false);
  if (!preview) return false;
  view.dispatch({
    changes: { from: preview.from, to: preview.to, insert: preview.original },
    effects: clearPreview.of(false),
  });
  return true;
}

export function showEditorPreview(
  view: EditorView,
  from: number,
  to: number,
  text: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (view.state.field(previewField, false) === undefined) return Promise.resolve(false);
  if (signal?.aborted) return Promise.resolve(false);
  if (from < 0 || to < from || to > view.state.doc.length) return Promise.resolve(false);
  if (view.state.field(previewField, false)) view.dispatch({ effects: clearPreview.of(false) });
  const original = view.state.sliceDoc(from, to);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      if (view.state.field(previewField, false)) rejectEditorPreview(view);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.set(view, {
      resolve,
      cleanup: () => signal?.removeEventListener("abort", onAbort),
    });
    view.dispatch({
      changes: { from, to, insert: text },
      selection: EditorSelection.cursor(from + text.length),
      effects: setPreview.of({ from, to: from + text.length, original }),
    });
  });
}

export function showEditorPreviewRange(
  view: EditorView,
  range: { start: { line: number; col: number }; end: { line: number; col: number } },
  text: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const { doc } = view.state;
  if (range.start.line >= doc.lines || range.end.line >= doc.lines) return Promise.resolve(false);
  const startLine = doc.line(range.start.line + 1);
  const endLine = doc.line(range.end.line + 1);
  if (range.start.col > startLine.length || range.end.col > endLine.length) return Promise.resolve(false);
  return showEditorPreview(view, startLine.from + range.start.col, endLine.from + range.end.col, text, signal);
}

export const editorPreviewExtension: Extension = [
  previewField,
  watcher,
  EditorView.decorations.compute([previewField], (state) => {
    const preview = state.field(previewField, false);
    if (!preview) return Decoration.none;
    const builder = new RangeSetBuilder<Decoration>();
    const lineFrom = state.doc.lineAt(preview.from).from;
    builder.add(lineFrom, lineFrom, Decoration.widget({ widget: new ToolbarWidget(), block: true, side: -1 }));
    if (preview.from < preview.to) builder.add(preview.from, preview.to, Decoration.mark({ class: styles.highlight }));
    return builder.finish();
  }),
  Prec.highest(
    keymap.of([
      { key: "Enter", run: acceptEditorPreview },
      { key: "Escape", run: rejectEditorPreview },
    ]),
  ),
];
