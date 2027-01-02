/** Typing the start of a block in a template whose blocks all close with the same tag, such as `{{ end }}`. */
import { EditorSelection, Prec, StateEffect, StateField, Text, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { editorPrefs } from "@/platform/editorSettings";
import { nextLiveSnippetField } from "./linkedSnippet";

export interface BlockTag {
  from: number;
  to: number;
}

export interface BlockSyntax<T extends BlockTag> {
  /** The two characters every tag ends with. */
  close: string;
  /** The finished tags of `text`, comments left out. */
  tags(text: string): T[];
  isStart(tag: T): boolean;
  /** Whether `tag` holds nothing but the end of a block. */
  isEnd(tag: T): boolean;
  /** The start of the block that the end at `tags[index]` closes. */
  startOf(tags: T[], index: number): T | undefined;
  /** Whether the block that `tags[index]` starts has no end. */
  lacksEnd(tags: T[], index: number): boolean;
  /** The end tag, written as the block's `start` is. */
  endFor(start: string): string;
}

/** An added end as it was written, and where the start of its block is. */
interface AddedEnd {
  text: string;
  start: number;
  from: number;
  to: number;
}

const addEnd = StateEffect.define<AddedEnd>();

/** The ends added on the caret's line, which typing them replaces; forgotten once the caret leaves it. */
const addedEnds = StateField.define<readonly AddedEnd[]>({
  create: () => [],
  update(ends, tr) {
    if (ends.length && tr.docChanged)
      ends = ends.map(({ text, start, from, to }) => ({
        text,
        start: tr.changes.mapPos(start, 1),
        from: tr.changes.mapPos(from, 1),
        to: tr.changes.mapPos(to, -1),
      }));
    if (ends.length && tr.selection) {
      const line = tr.state.doc.lineAt(tr.selection.main.head);
      ends = ends.filter(({ from }) => from >= line.from && from <= line.to);
    }
    for (const e of tr.effects) if (e.is(addEnd)) ends = [...ends, e.value];
    return ends;
  },
});

/**
 * Typing the last character of a block's start adds its end after the caret when it has none.
 * An end typed right before the one added to its block replaces it.
 */
export function blockEnds<T extends BlockTag>(syntax: BlockSyntax<T>): Extension {
  const [first, last] = syntax.close;
  const closeBlock: Parameters<typeof EditorView.inputHandler.of>[0] = (view, from, to, text, insert) => {
    const { state } = view;
    if (text != last || from != to || state.selection.ranges.length > 1 || state.readOnly) return false;
    if (state.sliceDoc(from - 1, from) != first) return false;
    // The handlers after this one know a bracket to step over from a new one, and Vim's drops keys it has handled.
    const handlers = state.facet(EditorView.inputHandler);
    const typed = handlers
      .slice(handlers.indexOf(closeBlock) + 1)
      .some((handler) => handler(view, from, to, text, insert));
    if (typed && view.state.selection.main.head != from + 1) return true;

    const before = view.state.doc;
    const doc = typed ? before.toString() : before.sliceString(0, from) + text + before.sliceString(from);
    const tags = syntax.tags(doc);
    const index = tags.findIndex((tag) => tag.to == from + 1);
    const tag = tags[index];
    const caret = EditorSelection.cursor(from + 1);
    if (tag && syntax.isEnd(tag)) {
      const start = syntax.startOf(tags, index)?.from;
      const next = tags[index + 1];
      // Not typed yet, the character isn't in the positions of the added ends.
      const offset = typed ? 0 : 1;
      const added = view.state
        .field(addedEnds)
        .find(
          (end) =>
            end.start == start &&
            end.from + offset == tag.to &&
            end.to + offset == next?.to &&
            view.state.sliceDoc(end.from, end.to) == end.text,
        );
      if (added) {
        const changes = typed ? { from: added.from, to: added.to } : { from, to: added.to, insert: text };
        view.dispatch({ changes, selection: caret, scrollIntoView: true, userEvent: "input.type" });
        return true;
      }
    } else if (tag && syntax.isStart(tag) && syntax.lacksEnd(tags, index)) {
      const added = syntax.endFor(doc.slice(tag.from, tag.to));
      view.dispatch({
        changes: typed ? { from: from + 1, insert: added } : { from, insert: text + added },
        selection: caret,
        effects: addEnd.of({ text: added, start: tag.from, from: tag.to, to: tag.to + added.length }),
        scrollIntoView: true,
        userEvent: "input.type",
      });
      // Vim's `.` forgets a bracket that was stepped over; a caret move makes it forget the end too.
      if (typed) view.dispatch({ selection: caret });
      return true;
    }
    if (!typed) view.dispatch(insert());
    return true;
  };
  return [addedEnds, Prec.highest(EditorView.inputHandler.of(closeBlock))];
}

/**
 * Enter between a block's start and its end puts the caret on a line of its own, indented as the block's
 * and by what `inner` adds.
 */
export function blockEnter<T extends BlockTag>(
  syntax: BlockSyntax<T>,
  inner: (view: EditorView) => string = () => "",
): Extension {
  const run = (view: EditorView): boolean => {
    const { state } = view;
    const { main, ranges } = state.selection;
    if (state.readOnly || ranges.length > 1 || !main.empty || !editorPrefs().smartKeys.smartIndent) return false;
    const { head } = main;
    if (state.sliceDoc(head - 2, head) != syntax.close) return false;
    const tags = syntax.tags(state.doc.toString());
    const index = tags.findIndex((tag) => tag.to == head);
    const start = tags[index];
    const end = tags[index + 1];
    if (!start || !syntax.isStart(start) || end?.from != head || !syntax.isEnd(end)) return false;
    // In a live template Enter goes to the next field.
    if (nextLiveSnippetField(view)) return true;
    // A tag can take several lines: the block is indented as the first one.
    const indent = /^[ \t]*/.exec(state.doc.lineAt(start.from).text)![0];
    const body = indent + inner(view);
    view.dispatch({
      changes: { from: head, insert: Text.of(["", body, indent]) },
      selection: EditorSelection.cursor(head + 1 + body.length),
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  };
  return Prec.high(keymap.of([{ key: "Enter", run }]));
}
