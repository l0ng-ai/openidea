/** Which diff window is in front. Apart from its view, so closing one does not load the diff editor. */
import type { ReactNode } from "react";
import { openDialog } from "./dialogs";

/** The open diff dialog's close function (one diff window at a time, as in IDEA). */
let shown: (() => void) | null = null;

/** Shows `render`'s window, replacing the open diff window instead of stacking another on top. */
export function showFront(render: (onClose: () => void) => ReactNode): () => void {
  shown?.();
  shown = null;
  const close = openDialog((c) =>
    render(() => {
      if (shown === close) shown = null;
      c();
    }),
  );
  shown = close;
  return () => {
    if (shown === close) shown = null;
    close();
  };
}

/** Closes the open diff dialog, if any: the diff moved to a window or an editor tab. */
export function closeOpenDiffDialog() {
  shown?.();
}
