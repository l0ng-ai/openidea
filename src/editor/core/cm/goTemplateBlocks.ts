/** The `{{ end }}` of block actions in Go templates: `.gohtml`, `.tmpl` and Helm files. */
import { EditorSelection, Prec, StateEffect, StateField, Text, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { editorPrefs } from "@/platform/editorSettings";

interface Action {
  from: number;
  to: number;
  /** The first word: `if`, `end`, `template`, or `else if` and `else with`; empty for a value. */
  word: string;
}

const BLOCKS = new Set(["if", "range", "with", "define", "block"]);
const WITH_ELSE = new Set(["if", "range", "with"]);

/** The finished actions of `text`, comments left out. */
function templateActions(text: string): Action[] {
  const actions: Action[] = [];
  // `{{-` trims only with a space after it.
  const head = /\{\{(?:-(?=\s))?\s*(\/\*|else\s+(?:if|with)(?![\p{L}\p{N}_])|[\p{L}_][\p{L}\p{N}_]*)?/gu;
  // Quoted strings end with their line, raw ones don't.
  const part = /"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|`[^`]*`|\}\}|\{\{/g;
  for (let start; (start = head.exec(text));) {
    if (start[1] == "/*") {
      const end = text.indexOf("*/", head.lastIndex);
      if (end < 0) break;
      head.lastIndex = end + 2;
      continue;
    }
    part.lastIndex = head.lastIndex;
    let m = part.exec(text);
    while (m && m[0] != "}}" && m[0] != "{{") m = part.exec(text);
    if (!m) break;
    // An action can't hold a `{{`: this one is unfinished, and the next starts there.
    if (m[0] == "{{") head.lastIndex = m.index;
    else {
      const word = (start[1] ?? "").replace(/\s+/, " ");
      actions.push({ from: start.index, to: part.lastIndex, word });
      head.lastIndex = part.lastIndex;
    }
  }
  return actions;
}

/** How many of `actions` Go would reject: blocks with no `end`, and an `end` or `else` with no block. */
function countErrors(actions: Action[]): number {
  let errors = 0;
  /** The open blocks; one that had its `else` takes no other. */
  let open: string[] = [];
  for (const { word } of actions) {
    if (word == "define") {
      // Never inside another block.
      errors += open.length;
      open = [];
    }
    if (BLOCKS.has(word)) open.push(word);
    else if (word == "end") {
      if (!open.pop()) errors++;
    } else if (word == "else") {
      if (WITH_ELSE.has(open.at(-1) ?? "")) open[open.length - 1] = word;
      else errors++;
    } else if (word == "else if" || word == "else with") {
      if (word != `else ${open.at(-1)}`) errors++;
    }
  }
  return errors + open.length;
}

/** The start of the block that the `end` at `actions[index]` closes. */
function startOf(actions: Action[], index: number): Action | undefined {
  const open: Action[] = [];
  for (const action of actions.slice(0, index)) {
    if (action.word == "define") open.length = 0;
    if (BLOCKS.has(action.word)) open.push(action);
    else if (action.word == "end") open.pop();
  }
  return open.at(-1);
}

/** An added `end` as it was written, and where the start of its block is. */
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
 * Typing the last `}` of a block action adds its `{{ end }}` after the caret when it has none.
 * An `{{ end }}` typed right before the one added to its block replaces it.
 */
const closeBlock: Parameters<typeof EditorView.inputHandler.of>[0] = (view, from, to, text, insert) => {
  const { state } = view;
  if (text != "}" || from != to || state.selection.ranges.length > 1 || state.readOnly) return false;
  if (state.sliceDoc(from - 1, from) != "}") return false;
  // The handlers after this one know a `}` to step over from a new one, and Vim's drops keys it has handled.
  const handlers = state.facet(EditorView.inputHandler);
  const typed = handlers
    .slice(handlers.indexOf(closeBlock) + 1)
    .some((handler) => handler(view, from, to, text, insert));
  if (typed && view.state.selection.main.head != from + 1) return true;

  const before = view.state.doc;
  const doc = typed ? before.toString() : before.sliceString(0, from) + text + before.sliceString(from);
  const actions = templateActions(doc);
  const index = actions.findIndex((action) => action.to == from + 1);
  const action = actions[index];
  const caret = EditorSelection.cursor(from + 1);
  if (action?.word == "end") {
    const start = startOf(actions, index)?.from;
    const next = actions[index + 1];
    // Not typed yet, the brace isn't in the positions of the added ends.
    const offset = typed ? 0 : 1;
    const added = view.state
      .field(addedEnds)
      .find(
        (end) =>
          end.start == start &&
          end.from + offset == action.to &&
          end.to + offset == next?.to &&
          view.state.sliceDoc(end.from, end.to) == end.text,
      );
    if (added) {
      const changes = typed ? { from: added.from, to: added.to } : { from, to: added.to, insert: text };
      view.dispatch({ changes, selection: caret, scrollIntoView: true, userEvent: "input.type" });
      return true;
    }
  } else if (action && BLOCKS.has(action.word)) {
    // `end` has no name: the block lacks one when the file is closer to valid with it.
    const end: Action = { from: action.to, to: action.to, word: "end" };
    const closed = [...actions.slice(0, index + 1), end, ...actions.slice(index + 1)];
    if (countErrors(closed) < countErrors(actions)) {
      // Written as the block's start is: `{{if` or `{{ if`, and `{{-` that trims the text before it.
      const [start] = /^\{\{(?:-\s)?\s?/.exec(doc.slice(action.from))!;
      const added = `${start.trimEnd()}${/\s$/.test(start) ? " end }}" : "end}}"}`;
      view.dispatch({
        changes: typed ? { from: from + 1, insert: added } : { from, insert: text + added },
        selection: caret,
        effects: addEnd.of({ text: added, start: action.from, from: action.to, to: action.to + added.length }),
        scrollIntoView: true,
        userEvent: "input.type",
      });
      // Vim's `.` forgets a brace that was stepped over; a caret move makes it forget the end too.
      if (typed) view.dispatch({ selection: caret });
      return true;
    }
  }
  if (!typed) view.dispatch(insert());
  return true;
};

/** Enter between a block's start and its `{{ end }}` puts the caret on a line of its own, indented as the block's. */
function enterInBlock(view: EditorView): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (state.readOnly || ranges.length > 1 || !main.empty || !editorPrefs().smartKeys.smartIndent) return false;
  const line = state.doc.lineAt(main.head);
  if (state.sliceDoc(main.head - 2, main.head) != "}}") return false;
  if (!/^\{\{(?:-\s)?\s*end\s*(?:\s-)?\}\}/.test(state.sliceDoc(main.head, line.to))) return false;
  const action = templateActions(state.doc.sliceString(0, main.head)).at(-1);
  if (action?.to != main.head || !BLOCKS.has(action.word)) return false;
  const indent = /^[ \t]*/.exec(line.text)![0];
  view.dispatch({
    changes: { from: main.head, insert: Text.of(["", indent, indent]) },
    selection: EditorSelection.cursor(main.head + 1 + indent.length),
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

/** Before the handler that steps over a closing bracket. */
export const goTemplateBlocks: Extension = [addedEnds, Prec.highest(EditorView.inputHandler.of(closeBlock))];

/** For the modes with no syntax tree to open the lines between a block's start and end. */
export const goTemplateBlockEnter: Extension = Prec.high(keymap.of([{ key: "Enter", run: enterInBlock }]));
