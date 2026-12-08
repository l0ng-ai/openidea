/** Space (px) between the gutter and column 0 of the text: the left padding of `.cm-line` (IDEA's text sits 2.5px in). */
export const LINE_INSET = 2.5;

/**
 * The left padding of a view's `.cm-line`, for decorations that replace it (soft-wrap hanging
 * indent): views that inset by `LINE_INSET` set `LINE_INSET_VAR`; others keep CodeMirror's 6px.
 */
export const LINE_INSET_VAR = "--openidea-line-inset";
export const lineInsetPadding = `var(${LINE_INSET_VAR}, 6px)`;
