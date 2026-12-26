/**
 * A move made for the user (after Keep or Undo, into a file being opened) waits for answers from
 * the backend. Whoever acted meanwhile has gone their own way: the move is dropped.
 */
import type { EditorView } from "@codemirror/view";
import { useEditorRegistry } from "@/editor/api";
import { queuePath } from "./store";

const INPUT = ["keydown", "pointerdown", "mousedown", "wheel"] as const;
/** A modifier alone does nothing yet, and is often still held from the shortcut just used. */
const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

export interface Watch {
  /**
   * Whether, since the watch began, the user pressed nothing and brought up no other file, and
   * `view` kept its document and caret.
   */
  untouched: () => boolean;
  /** Takes the view as it is now: the watcher has just changed it itself. */
  accept: () => void;
  /** Begins anew, after a question the user answered. */
  restart: () => void;
  stop: () => void;
}

/** `path` is the file the move is for: its editor coming to the front is not the user leaving. */
export function watchUser(path: string, view?: EditorView): Watch {
  const target = queuePath(path);
  let acted = false;
  let state = view?.state;
  const onInput = (e: Event) => {
    if (!(e instanceof KeyboardEvent && MODIFIERS.has(e.key))) acted = true;
  };
  for (const type of INPUT) window.addEventListener(type, onInput, true);
  // Some shortcuts never reach a listener: the other file they open still counts.
  const unsubscribe = useEditorRegistry.subscribe(({ active }, previous) => {
    if (active && active !== previous.active && queuePath(active.ctx.path) !== target) acted = true;
  });
  return {
    untouched: () => !acted && (!view || (view.state.doc === state!.doc && view.state.selection.eq(state!.selection))),
    accept: () => {
      state = view?.state;
    },
    restart: () => {
      acted = false;
      state = view?.state;
    },
    stop: () => {
      for (const type of INPUT) window.removeEventListener(type, onInput, true);
      unsubscribe();
    },
  };
}
