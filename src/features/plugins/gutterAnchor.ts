import type { EditorView } from "@codemirror/view";

/**
 * The gutter button whose plugin action is running. A `pick-at` the action opens on that line
 * drops down from the button, as IDEA's gutter menus do, instead of from the gutter's edge.
 */
let running: { view: EditorView; line: number; button: HTMLElement } | null = null;

/** Runs the action of `button`, placed on 0-based `line`. */
export async function withGutterButton<T>(
  view: EditorView,
  button: HTMLElement,
  line: number,
  run: () => Promise<T>,
): Promise<T> {
  const entry = { view, line, button };
  running = entry;
  try {
    return await run();
  } finally {
    if (running === entry) running = null;
  }
}

/** Where the running action's button is, if it sits on `line` of `view` and is still shown. */
export function gutterButtonRect(view: EditorView, line: number): DOMRect | null {
  if (!running || running.view !== view || running.line !== line || !running.button.isConnected) return null;
  return running.button.getBoundingClientRect();
}
