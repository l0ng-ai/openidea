import type { EditorView } from "@codemirror/view";

export type LineMotion = "start" | "continue";

// A renderer normally returns the caret when its motion settles. Bound the
// lifetime of the final selection for pages which always report a paint.
const LINE_RELEASE_LIMIT_MS = 2_000;

/** Observe a drag without capturing the pointer or changing the editor's selection gestures. */
export function watchCaretDrag(view: EditorView, changed: () => void) {
  const win = view.dom.ownerDocument.defaultView ?? window;
  let gesture: AbortController | undefined;
  let textDrag = false;
  let gutter = false;
  let line: LineMotion | undefined;
  let release: number | undefined;

  const clearLine = () => {
    win.clearTimeout(release);
    release = undefined;
    line = undefined;
  };
  const finishRelease = () => {
    if (undefined === release) {
      return;
    }
    clearLine();
    changed();
  };
  const stop = (event?: Event) => {
    gesture?.abort();
    gesture = undefined;
    const notify = textDrag || !!line;
    textDrag = false;
    gutter = false;
    if (line && event?.type === "mouseup") {
      release = win.setTimeout(finishRelease, LINE_RELEASE_LIMIT_MS);
    } else {
      clearLine();
    }
    if (notify) {
      changed();
    }
  };

  const start = ({ button, clientX, clientY, target }: MouseEvent) => {
    stop();
    if (button !== 0 && button !== 1) {
      return;
    }
    gutter = button === 0 && target instanceof win.Element && !!target.closest(".cm-lineNumbers");
    const mask = button === 0 ? 1 : 4;
    gesture = new win.AbortController();
    const options = { capture: true, signal: gesture.signal };
    // Run before CodeMirror dispatches the first select.pointer transaction.
    const move = (event: MouseEvent) => {
      if (!(event.buttons & mask)) {
        stop();
      } else if (!gutter && !textDrag && (event.clientX !== clientX || event.clientY !== clientY)) {
        textDrag = true;
        changed();
      }
    };
    win.addEventListener("mousemove", move, options);
    win.addEventListener("mouseup", stop, options);
    win.addEventListener("pointercancel", stop, options);
    win.addEventListener("blur", stop, { signal: gesture.signal });
    // A press on a line number can blur the content until the gutter restores focus on mouseup.
    if (!gutter) {
      view.contentDOM.addEventListener("blur", stop, options);
    }
    view.dom.addEventListener("dragstart", stop, options);
  };
  view.dom.addEventListener("mousedown", start, true);

  return {
    get dragging() {
      return textDrag || (gutter && !!line);
    },
    get line() {
      return line;
    },
    select(pointer: boolean) {
      // Wait for a real selection. A slight wobble on a breakpoint click
      // must not animate the previous selection.
      if (gutter && pointer && !view.state.selection.main.empty) {
        line ??= "start";
      } else {
        clearLine();
      }
    },
    markSent() {
      line = "continue";
    },
    finishRelease,
    cancelRelease() {
      if (release !== undefined) {
        clearLine();
      }
    },
    destroy() {
      view.dom.removeEventListener("mousedown", start, true);
      gesture?.abort();
      clearLine();
    },
  };
}
