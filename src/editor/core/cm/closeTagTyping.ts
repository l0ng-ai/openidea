/**
 * Closing tags typed by hand where the editor writes them too. `>` adds `</div>` after the caret and `</`
 * is completed to `</div>`, so whoever keeps typing `</div>` would get the tag, or a part of it, twice.
 */
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, MapMode, Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/** A closing tag added after the caret for the opening tag that ends at `openTo`. */
interface AddedTag {
  openTo: number;
  from: number;
  to: number;
}

/** The end of a tag the editor has completed, and the part of it that it wrote: `div>` of `</div>`. */
interface CompletedTag {
  to: number;
  rest: string;
}

interface WrittenTags {
  added: readonly AddedTag[];
  completed: CompletedTag | null;
}

/** Marks a tag as completed; HTML, XML and JSX tags are recognized without it. */
export const tagCompleted = StateEffect.define<CompletedTag>();

const writtenTags = StateField.define<WrittenTags>({
  create: () => ({ added: [], completed: null }),
  update(value, tr) {
    if (!tr.docChanged) return value;
    let { completed } = value;
    const added: AddedTag[] = [];
    for (const tag of value.added) {
      const from = tr.changes.mapPos(tag.from, 1, MapMode.TrackAfter),
        to = tr.changes.mapPos(tag.to, -1, MapMode.TrackBefore);
      if (from !== null && to !== null) added.push({ openTo: tr.changes.mapPos(tag.openTo, -1), from, to });
    }
    tr.changes.iterChangedRanges((from, to) => {
      // Only what is typed right after the completed tag can repeat it.
      if (completed && (from < completed.to || to > completed.to + completed.rest.length)) completed = null;
    });

    if (tr.isUserEvent("input.complete")) {
      const { main } = tr.newSelection;
      tr.changes.iterChanges((_fromA, _toA, from, to, inserted) => {
        const text = inserted.toString();
        if (main.head === from && /^<\/[^\s<>]*>$/.test(text)) added.push({ openTo: from, from, to });
        else if (main.head === to && /^[^\s<>/]*>$/.test(text) && tr.newDoc.sliceString(from - 2, from) === "</")
          completed = { to, rest: text };
      });
    }
    for (const effect of tr.effects) if (effect.is(tagCompleted)) completed = effect.value;
    return { added, completed };
  },
});

/** Deletes `from`–`to`, the keys that repeat a tag already there, and puts the caret at `caret`. */
function typeOver(view: EditorView, from: number, to: number, caret: number, effects: StateEffect<unknown>[] = []) {
  view.dispatch({
    changes: { from, to },
    selection: EditorSelection.cursor(caret),
    effects,
    scrollIntoView: true,
    userEvent: "input.type",
  });
}

/** Typing the end of the tag that has just been completed drops what repeats it. */
function finishCompleted(view: EditorView, head: number, text: string): boolean {
  const { completed } = view.state.field(writtenTags);
  if (!completed || head < completed.to || view.state.sliceDoc(completed.to, head) + text !== completed.rest)
    return false;
  typeOver(view, completed.to, head, completed.to);
  return true;
}

/** Typing `</` where only space is left before the tag added for that element goes past the added one. */
function enterAdded(view: EditorView, head: number): boolean {
  const { state } = view,
    start = head - 1;
  if (state.sliceDoc(start, head) !== "<") return false;
  let tag: AddedTag | undefined;
  for (const other of state.field(writtenTags).added)
    if (other.from >= head && (!tag || other.from < tag.from)) tag = other;
  if (!tag || !/^[ \t\n]*$/.test(state.sliceDoc(head, tag.from))) return false;

  // The added tag may close another element by now, as when an opening tag was pasted before it.
  const before = state.update({ changes: { from: start, to: head } }).state,
    from = tag.from - 1,
    to = tag.to - 1;
  const tree = ensureSyntaxTree(before, to, 100);
  let node: SyntaxNode | null = tree?.resolveInner(from, 1) ?? null;
  while (node && node.to < to) node = node.parent;
  const element = node?.parent;
  if (!tree || node?.from !== from || node.to !== to || element?.firstChild?.to !== tag.openTo) return false;
  // An element inside it without a closing tag, such as `<div><b>x</div>`, is the one to close.
  for (let inner: SyntaxNode | null = tree.resolveInner(start, -1); inner; inner = inner.parent) {
    if (inner.from <= element.from) break;
    if (/^Open\w*Tag$/.test(inner.firstChild?.name ?? "") && !/^(Close\w*|End)Tag$/.test(inner.lastChild?.name ?? ""))
      return false;
  }

  // Of two lines, the one with the added tag stays: it has the indentation of the opening tag.
  const line = state.doc.lineAt(head),
    tagLine = state.doc.lineAt(tag.from),
    ownLine = tagLine.from > line.from && !state.sliceDoc(line.from, start).trim(),
    changeFrom = ownLine ? line.from : start,
    changeTo = ownLine ? tagLine.from : tag.from,
    caret = tag.to - (changeTo - changeFrom);
  typeOver(view, changeFrom, changeTo, caret, [
    tagCompleted.of({ to: caret, rest: state.sliceDoc(tag.from + 2, tag.to) }),
  ]);
  return true;
}

export const closeTagTyping: Extension = [
  writtenTags,
  // Before the handlers that complete `</` and step over a closing bracket.
  Prec.high(
    EditorView.inputHandler.of((view, from, to, text) => {
      if (view.compositionStarted || view.state.readOnly || from !== to || view.state.selection.ranges.length > 1)
        return false;
      // Vim repeats the keys of an insertion with `.` and counts, and would not know of the ones dropped.
      if (view.dom.closest("[data-openidea-vim]")) return false;
      if (text === "/") return enterAdded(view, from);
      return (text === ">" || text === "}") && finishCompleted(view, from, text);
    }),
  ),
];
