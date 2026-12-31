import { Facet } from "@codemirror/state";

/** Space (px) between the gutter and column 0 of the text: the left padding of `.cm-line` (IDEA's text sits 2.5px in). */
export const LINE_INSET = 2.5;

/**
 * The left padding of a view's `.cm-line`, for decorations that replace it (soft-wrap hanging
 * indent): views that inset by `LINE_INSET` set `LINE_INSET_VAR`; others keep CodeMirror's 6px.
 */
export const LINE_INSET_VAR = "--openidea-line-inset";
export const lineInsetPadding = `var(${LINE_INSET_VAR}, 6px)`;

/** Width of `columns` editor columns in CSS, including the whole-pixel letter spacing when enabled. */
export function columnWidth(columns: string | number): string {
  return `calc(${columns} * 1ch + ${columns} * var(--openidea-editor-letter-spacing, 0px))`;
}

/**
 * The hanging indent of a soft-wrapped line of code: wrapped parts start at its leading
 * whitespace's column. Null for a line without one, or of whitespace only.
 */
export function hangingIndentStyle(text: string, tabSize: number): string | null {
  let cols = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 32) cols++;
    else if (ch === 9) cols += tabSize - (cols % tabSize);
    else break;
  }
  return cols > 0 && cols < text.length + tabSize
    ? `padding-left: calc(${lineInsetPadding} + ${columnWidth(cols)}); text-indent: calc(-1 * ${columnWidth(cols)})`
    : null;
}

/** True when soft-wrapped lines hang at their indent (`codeSoftWraps` with `indent`). */
export const hangsWrappedLines = Facet.define<boolean, boolean>({ combine: (values) => values.some(Boolean) });
