/**
 * IDEA's "Fix list item numbering" on the Markdown list at the caret. A list may count up or repeat one
 * number; the lines below an item move with its text when the number gets wider or narrower.
 */
import { ensureSyntaxTree } from "@codemirror/language";
import { countColumn, type ChangeSpec, type EditorState, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

/** The light bulb asks after each pause in typing, on the UI thread. */
export const PARSE_MS = 50;

export const TAB = 4;

interface Item {
  from: number;
  to: number;
  /** As written, e.g. `07`. */
  digits: string;
}

function itemsOf(list: SyntaxNode, state: EditorState): Item[] {
  return list.getChildren("ListItem").map((item) => {
    // An indented item starts before its marker.
    const mark = item.getChild("ListMark")!;
    return { from: mark.from, to: item.to, digits: state.sliceDoc(mark.from, mark.to - 1) };
  });
}

/** The number the list has to start with: 1, 0, or the next one after the ordered list before it. */
function startNumber(list: SyntaxNode, first: number, state: EditorState): number {
  if (first === 0) return 0;
  let previous = list.prevSibling;
  while (previous && previous.name !== "OrderedList") previous = previous.prevSibling;
  if (!previous) return 1;
  const items = itemsOf(previous, state);
  // The number its last item has, or is shown with when the list repeats one number.
  const last = [Number(items.at(-1)!.digits), Number(items[0]!.digits) + items.length - 1];
  return last.includes(first - 1) ? first : 1;
}

/** The column that indentation counts from, on a line whose block quote marks end at `start`. */
export const baseColumn = (text: string, start: number) =>
  countColumn(text, TAB, start) + (start > 0 && /[ \t]/.test(text.charAt(start)) ? 1 : 0);

/** The column where the text of an item starts, whose number is at `at` in `line`. */
function textColumn(line: string, at: number): number {
  const [marker, space] = /^\d+[.)](\s*)/.exec(line.slice(at))!;
  const markerEnd = countColumn(line, TAB, at + marker.length - space!.length);
  const column = countColumn(line, TAB, at + marker.length);
  // Without text, or with indented code, the item's text starts one column after the marker.
  return at + marker.length === line.length || column > markerEnd + 4 ? markerEnd + 1 : column;
}

/** The column where the code block around `pos` starts, or null outside code. */
function codeColumn(doc: Text, tree: Tree, pos: number): number | null {
  for (let node: SyntaxNode | null = tree.resolve(pos, 1); node; node = node.parent)
    if (node.name === "FencedCode" || node.name === "CodeBlock") {
      const line = doc.lineAt(node.from);
      return countColumn(line.text, TAB, node.from - line.from);
    }
  return null;
}

/**
 * Moves the lines below the first one of `item` as far as its text moves when its number becomes `number`.
 * Null when the narrower item would take in the line after it. `quotes`: the block quotes around the list.
 */
function shiftLines(state: EditorState, tree: Tree, item: Item, number: string, quotes: number): ChangeSpec[] | null {
  const { doc } = state;
  const first = doc.lineAt(item.from);
  const at = item.from - first.from;
  const base = baseColumn(first.text, quotes ? first.text.lastIndexOf(">", at) + 1 : 0);
  const column = textColumn(first.text, at) - base;
  const renumbered = first.text.slice(0, at) + number + first.text.slice(at + item.digits.length);
  const shift = textColumn(renumbered, at) - base - column;
  if (!shift) return [];

  const changes: ChangeSpec[] = [];
  for (let n = first.number + 1; n <= doc.lines; n++) {
    const { from, text } = doc.line(n);
    const quote = new RegExp(`^(?:[ \\t]*>){${quotes}}`).exec(text);
    const start = quote?.[0].length ?? 0;
    const indent = /^[ \t]*/.exec(text.slice(start))![0];
    let end = start + indent.length;
    if (end === text.length) continue;
    const lineBase = baseColumn(text, start);
    const width = quote ? countColumn(text, TAB, end) - lineBase : 0;
    if (from > item.to) {
      if (width >= column + shift) return null;
      break;
    }
    // A line that continues a paragraph without the indentation.
    if (width < column) continue;
    if (!indent.includes("\t")) {
      changes.push(
        shift > 0
          ? { from: from + start, insert: " ".repeat(shift) }
          : { from: from + start, to: from + start - shift },
      );
      continue;
    }
    // Tabs past the start of a code block belong to the code.
    const code = codeColumn(doc, tree, from + end);
    if (code !== null) while (end > start && countColumn(text, TAB, end - 1) >= code) end--;
    const moved = countColumn(text, TAB, end) + shift;
    const insert = start
      ? " ".repeat(moved - countColumn(text, TAB, start))
      : "\t".repeat(Math.floor(moved / TAB)) + " ".repeat(moved % TAB);
    changes.push({ from: from + start, to: from + end, insert });
  }

  // A tab after the marker of a nested item would not move with it.
  tree.iterate({
    from: item.from + item.digits.length + 1,
    to: item.to,
    enter: ({ name, to }) => {
      if (name !== "ListMark" || to <= item.from + item.digits.length + 1) return;
      const line = doc.lineAt(to);
      const space = /^[ \t]*/.exec(line.text.slice(to - line.from))![0];
      if (!space.includes("\t") || to + space.length === line.to) return;
      const width =
        countColumn(line.text, TAB, to - line.from + space.length) - countColumn(line.text, TAB, to - line.from);
      changes.push({ from: to, to: to + space.length, insert: " ".repeat(width) });
    },
  });
  return changes;
}

/** The edits that number `list` correctly; none when it is, or when that would change what belongs to an item. */
function numberingChanges(list: SyntaxNode, tree: Tree, state: EditorState): ChangeSpec[] {
  // `- 2. text`: the inner "list" is most likely text.
  if (list.parent?.name === "ListItem" && state.doc.lineAt(list.parent.from).to >= list.from) return [];
  const items = itemsOf(list, state);
  const numbers = items.map((item) => Number(item.digits));
  if (items.length > 1 && numbers.every((n) => n === numbers[0])) return [];
  const start = startNumber(list, numbers[0]!, state);
  // `01.` `02.`
  const digits = /^0\d/.test(items[0]!.digits) ? items[0]!.digits.length : 1;
  let quotes = 0;
  for (let node = list.parent; node; node = node.parent) if (node.name === "Blockquote") quotes++;

  const changes: ChangeSpec[] = [];
  for (const [i, item] of items.entries()) {
    if (numbers[i] === start + i) continue;
    const insert = String(start + i).padStart(digits, "0");
    const shifted = shiftLines(state, tree, item, insert, quotes);
    if (!shifted) return [];
    changes.push({ from: item.from, to: item.from + item.digits.length, insert }, ...shifted);
  }
  return changes;
}

/** The edits for the innermost wrongly numbered list around the caret. */
function changesAtCaret(state: EditorState): ChangeSpec[] {
  const { head } = state.selection.main;
  const tree = ensureSyntaxTree(state, state.doc.length, PARSE_MS);
  if (!tree) return [];
  const line = state.doc.lineAt(head);
  const indentEnd = line.from + /^\s*/.exec(line.text)![0].length;
  // In the indentation, the item that starts after it.
  let node: SyntaxNode | null = head > indentEnd ? tree.resolve(head, -1) : tree.resolve(indentEnd, 1);
  for (; node; node = node.parent) {
    if (node.name !== "OrderedList") continue;
    const changes = numberingChanges(node, tree, state);
    if (changes.length) return changes;
  }
  return [];
}

export function markdownListNumberingIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty || !changesAtCaret(state).length)
    return [];
  return [
    {
      id: "markdown.fixListNumbering",
      label: tx("Fix list item numbering"),
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = changesAtCaret(view.state);
        if (changes.length) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
