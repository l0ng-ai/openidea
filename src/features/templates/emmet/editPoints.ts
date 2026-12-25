/**
 * Next / Previous Emmet Edit Point, as in IDEA: the places in markup still to be
 * filled in — an empty attribute value (`class="|"`), two adjacent tags
 * (`<li>|</li>`) and a blank line in the content.
 */
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, type Line } from "@codemirror/state";
import type { Command } from "@codemirror/view";

/** Languages whose syntax tree has HTML, XML or JSX tags. */
export const EDIT_POINT_LANGUAGES = [
  "html",
  "xml",
  "vue",
  "svelte",
  "astro",
  "razor",
  "jsp",
  "gsp",
  "twig",
  "freemarker",
  "django-html",
  "jinja-html",
  "gohtml",
  "javascript",
  "javascriptreact",
  "typescriptreact",
];

const PARSE_BUDGET_MS = 200;

const TEXT = /^(?:JSX)?Text$/;
const TAG_END = /^(?:JSX)?EndTag$/;
const TAG_START = /^(?:JSX)?Start(?:Close)?Tag$/;

/** Offsets in `line` that look like edit points, in document order. */
function candidates(line: Line): number[] {
  if (!line.text.trim()) return [line.to];
  return [...line.text.matchAll(/""|''|>(?=<)/g)].map((m) => line.from + m.index + 1);
}

/** Whether the candidate at `pos` is one in the syntax tree; null when the document isn't parsed that far in time. */
function isEditPoint(state: EditorState, pos: number, deadline: number): boolean | null {
  // The blank line after the last line break has no text of its own.
  if (pos >= state.doc.length) return false;
  const tree = ensureSyntaxTree(state, pos + 1, Math.max(0, deadline - Date.now()));
  if (!tree) return null;
  // From the top: `tree.resolveInner` starts at the node it found last, and from one in template
  // code it doesn't enter the HTML mounted over the document.
  const before = tree.topNode.resolveInner(pos, -1);
  const after = tree.topNode.resolveInner(pos, 1);
  if (after.name.endsWith("AttributeValue")) return after.from === pos - 1 && after.to === pos + 1;
  if (TAG_START.test(after.name)) {
    // `/>` leaves nothing to fill in; @lezer/html names it like `>`.
    return TAG_END.test(before.name) && before.to === pos && state.sliceDoc(pos - 2, pos) !== "/>";
  }
  return TEXT.test(after.name) && !state.doc.lineAt(pos).text.trim();
}

/** The nearest edit point after (`dir` 1) or before (-1) `pos`, or null without one. */
export function editPointFrom(
  state: EditorState,
  pos: number,
  dir: 1 | -1,
  deadline = Date.now() + PARSE_BUDGET_MS,
): number | null {
  for (let n = state.doc.lineAt(pos).number; n >= 1 && n <= state.doc.lines; n += dir) {
    const points = candidates(state.doc.line(n));
    for (const point of dir > 0 ? points : points.reverse()) {
      if (dir > 0 ? point <= pos : point >= pos) continue;
      const found = isEditPoint(state, point, deadline);
      if (found === null) return null;
      if (found) return point;
    }
  }
  return null;
}

/** Moves every caret to its next or previous edit point; a caret without one stays. */
export const moveToEditPoint =
  (dir: 1 | -1): Command =>
  (view) => {
    const { state } = view;
    const deadline = Date.now() + PARSE_BUDGET_MS;
    const ranges = [...state.selection.ranges];
    let point: number | null | undefined;
    let moved = false;
    // In scan order, so a caret short of the point the last one found shares it.
    for (let i = dir > 0 ? 0 : ranges.length - 1; i >= 0 && i < ranges.length; i += dir) {
      const { head } = ranges[i]!;
      if (point === undefined || (point !== null && (point - head) * dir <= 0))
        point = editPointFrom(state, head, dir, deadline);
      if (point === null) break;
      ranges[i] = EditorSelection.cursor(point);
      moved = true;
    }
    if (!moved) return false;
    view.dispatch({
      selection: EditorSelection.create(ranges, state.selection.mainIndex),
      scrollIntoView: true,
      userEvent: "select.navigate",
    });
    return true;
  };
