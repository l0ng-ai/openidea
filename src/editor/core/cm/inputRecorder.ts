/**
 * Typed text and pressed keys as the user entered them, for macro recording. The editor's own
 * handling (paired brackets, smart Enter, caret keys) consumes most of them, so a contribution,
 * which comes after it, never sees those; `baseExtensions` puts this ahead of everything else.
 */
import { currentCompletions } from "@codemirror/autocomplete";
import { Facet, Prec, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, keymap } from "@codemirror/view";
import { imeSyllableSpaces } from "./imeCommit";

export interface InputRecorder {
  /** Text about to be entered, or just composed by an input method; what it returns runs if the text changes the editor. */
  text(view: EditorView, text: string): (() => void) | null;
  key(view: EditorView, event: KeyboardEvent): void;
}

export const inputRecorder = Facet.define<InputRecorder>();

/** CodeMirror can run an `any` binding again for a keystroke no command handled. */
let lastKey: KeyboardEvent | null = null;

function pressed(view: EditorView, event: KeyboardEvent): false {
  if (event !== lastKey) for (const r of view.state.facet(inputRecorder)) r.key(view, event);
  lastKey = event;
  return false;
}

/** The text being entered: whichever handler takes it dispatches its edit before returning. */
let typed: { view: EditorView; record: (() => void)[] } | null = null;

/**
 * Text an input method composes is recorded once, when committed: until then the document holds
 * the letters typed so far (`ni` for `你`), each step replacing the one before.
 */
const composedInput = ViewPlugin.fromClass(
  class {
    composing = false;
    /** After `compositionend`, until CodeMirror has read the commit (a microtask). */
    committing = false;
  },
  {
    eventHandlers: {
      compositionstart() {
        this.composing = true;
      },
      compositionend({ data }, view) {
        // Vim's own `compositionend` has no data. WebKitGTK also ends compositions that never started,
        // for punctuation entered directly: that is ordinary input.
        if (typeof data !== "string" || !this.composing) return;
        this.composing = false;
        if (view.state.readOnly) return;
        this.committing = true;
        queueMicrotask(() => (this.committing = false));
        const text = view.plugin(imeSyllableSpaces)?.typed ?? data;
        if (text) for (const r of view.state.facet(inputRecorder)) r.text(view, text)?.();
      },
    },
  },
);

export const recordedInput: Extension = [
  // After `imeSyllableSpaces`, which says what was typed.
  Prec.lowest(composedInput),
  Prec.highest([
    EditorView.inputHandler.of((view, _from, _to, text) => {
      if (view.compositionStarted || view.plugin(composedInput)?.committing) return false;
      const record = view.state.facet(inputRecorder).flatMap((r) => r.text(view, text) ?? []);
      if (!record.length) return false;
      typed = { view, record };
      queueMicrotask(() => (typed = null));
      return false;
    }),
    // An open completion lookup may take the key (Enter, Tab, arrows).
    keymap.of([{ any: (view, event) => !currentCompletions(view.state).length && pressed(view, event) }]),
  ]),
  // Text that a handler drops (Vim, the echo of a key it already ran) changes nothing.
  EditorView.updateListener.of((u) => {
    if (typed?.view !== u.view || !u.transactions.some((tr) => tr.docChanged || tr.selection)) return;
    const { record } = typed;
    typed = null;
    record.forEach((run) => run());
  }),
  // The lookup's own keys have the highest precedence: one that gets here was declined.
  Prec.high(keymap.of([{ any: pressed }])),
];
