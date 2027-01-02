/**
 * `editor.prompt-at`: a free-text input bar above the line containing
 * `range.start` in the invoking window's editor. Enter submits the text,
 * Escape, focus loss or dismissal resolves with `null`, and focus returns
 * to the editor either way.
 */
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, showTooltip, type Tooltip } from "@codemirror/view";
import type { Range } from "@/bindings";
import { tx } from "@/platform/i18n";

interface EditorPromptState {
  /** Offset of the line the bar anchors above. */
  pos: number;
  placeholder: string;
}

interface PendingPrompt {
  resolve: (value: string | null) => void;
  signal?: AbortSignal;
  onAbort: () => void;
  settled: boolean;
}

const pending = new WeakMap<EditorView, PendingPrompt>();

const startPrompt = StateEffect.define<EditorPromptState>();
const endPrompt = StateEffect.define<null>();

const promptField = StateField.define<EditorPromptState | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(startPrompt)) return e.value;
      if (e.is(endPrompt)) return null;
    }
    if (value && tr.docChanged) return { ...value, pos: tr.changes.mapPos(value.pos, -1) };
    return value;
  },
  provide: (f) =>
    showTooltip.from(f, (state): Tooltip | null =>
      state
        ? {
            pos: state.pos,
            above: true,
            strictSide: false,
            create: (view) => createPromptDom(view, state),
          }
        : null,
    ),
});

function createPromptDom(view: EditorView, state: EditorPromptState) {
  const dom = document.createElement("div");
  dom.className = "cm-plugin-prompt-at";
  const field = document.createElement("textarea");
  field.className = "cm-plugin-prompt-at-input";
  field.rows = 1;
  field.spellcheck = false;
  field.autocomplete = "off";
  if (state.placeholder) field.placeholder = state.placeholder;
  field.setAttribute("aria-label", state.placeholder || tx("Plugin prompt"));
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      finish(view, field.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finish(view, null);
    }
  });
  field.addEventListener("blur", () => finish(view, null));
  dom.appendChild(field);
  queueMicrotask(() => {
    if (field.isConnected) field.focus();
  });
  return {
    dom,
    destroy: () => finish(view, null),
  };
}

function finish(view: EditorView, value: string | null) {
  const entry = pending.get(view);
  if (!entry || entry.settled) return;
  entry.settled = true;
  pending.delete(view);
  if (entry.signal) entry.signal.removeEventListener("abort", entry.onAbort);
  if (view.dom.isConnected) {
    try {
      view.dispatch({ effects: endPrompt.of(null) });
    } catch {
      // The view is going away; the answer still settles below.
    }
    view.focus();
  }
  entry.resolve(value);
}

export function showEditorPrompt(
  view: EditorView,
  range: Range,
  placeholder: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const doc = view.state.doc;
  if (signal?.aborted || range.start.line >= doc.lines) return Promise.resolve(null);
  if (pending.has(view)) finish(view, null);
  const line = doc.line(range.start.line + 1);
  const pos = line.from + Math.min(Math.max(0, range.start.col), line.length);
  return new Promise((resolve) => {
    const onAbort = () => finish(view, null);
    pending.set(view, { resolve, signal, onAbort, settled: false });
    signal?.addEventListener("abort", onAbort, { once: true });
    const effects: StateEffect<unknown>[] = [startPrompt.of({ pos, placeholder })];
    if (!view.state.field(promptField, false)) effects.push(StateEffect.appendConfig.of(editorPromptExtension()));
    view.dispatch({ effects, scrollIntoView: true });
  });
}

const promptTheme = EditorView.theme({
  ".cm-tooltip:has(> .cm-plugin-prompt-at)": { background: "none", border: "none", boxShadow: "none", padding: "0" },
  ".cm-plugin-prompt-at": { display: "block" },
  ".cm-plugin-prompt-at-input": {
    boxSizing: "border-box",
    width: "min(480px, 100%)",
    padding: "var(--space-1) var(--space-2)",
    backgroundColor: "var(--bg-popup)",
    color: "var(--fg)",
    border: "1px solid var(--border-popup)",
    borderRadius: "var(--radius-popup)",
    boxShadow: "var(--shadow-popup)",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--fs-ui)",
    lineHeight: "1.4",
    outline: "none",
    resize: "none",
  },
});

export function editorPromptExtension(): Extension {
  return [promptField, promptTheme];
}
