/** Enter and Backspace in YAML block sequences: the `- ` of an item comes and goes with the item. */
import { type ChangeSpec, type EditorState, EditorSelection, Text } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import type { Command } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

interface Edit {
  changes: ChangeSpec;
  caret: number;
}

const CLOSED_QUOTES = /^(?:"(?:[^"\\]|\\[^])*"|'(?:[^']|'')*')$/;

/** Innermost node that ends at the last code before the caret, with only blanks after the caret. */
function nodeBefore(state: EditorState, caret: number): SyntaxNode | null {
  const line = state.doc.lineAt(caret);
  if (state.sliceDoc(caret, line.to).trim()) return null;
  const tree = ensureSyntaxTree(state, line.to, 50);
  if (!tree) return null;
  let end = caret;
  for (;;) {
    const code = state.sliceDoc(line.from, end).trimEnd();
    if (!code) return null;
    const codeEnd = line.from + code.length;
    const node = tree.resolveInner(codeEnd, -1);
    if (node.name !== "Comment") return node.to === codeEnd ? node : null;
    end = node.from;
  }
}

const column = (state: EditorState, pos: number) => pos - state.doc.lineAt(pos).from;

/** Whether `value` is a finished scalar, alias or flow collection. */
export function isComplete(state: EditorState, value: SyntaxNode | null): boolean {
  switch (value?.name) {
    case "Anchored":
    case "Tagged":
      return isComplete(state, value.lastChild);
    case "Literal":
    case "Alias":
      return true;
    case "QuotedLiteral":
      return CLOSED_QUOTES.test(state.sliceDoc(value.from, value.to));
    case "FlowSequence":
      return value.lastChild?.name === "]";
    case "FlowMapping":
      return value.lastChild?.name === "}";
    default:
      return false;
  }
}

/** `- web|`: a new item below. An item that holds a mapping or a block scalar goes on instead. */
function nextItem(state: EditorState, caret: number): Edit | null {
  const last = nodeBefore(state, caret);
  let item = last;
  while (item && !(item.name === "Item" && item.parent?.name === "BlockSequence")) item = item.parent;
  const dash = item?.prevSibling;
  const line = state.doc.lineAt(caret);
  if (!item || dash?.name !== "-" || dash.from < line.from) return null;
  if (item.to !== last!.to || !isComplete(state, item.firstChild)) return null;
  const marker = " ".repeat(dash.from - line.from) + state.sliceDoc(dash.from, item.from);
  return {
    changes: { from: caret, to: line.to, insert: Text.of(["", marker]) },
    caret: caret + 1 + marker.length,
  };
}

/** The `-` of the empty item the caret is in, after the space that follows the marker. */
export function emptyItem(state: EditorState, caret: number): SyntaxNode | null {
  const dash = nodeBefore(state, caret);
  if (dash?.name !== "-" || dash.parent?.name !== "BlockSequence") return null;
  // Right after the space: not after a comment, nor right after the `-`.
  if (dash.to === caret || state.sliceDoc(dash.to, caret).trim()) return null;
  // The content may be on the lines below.
  let item = dash.nextSibling;
  while (item?.name === "Comment") item = item.nextSibling;
  return item?.name === "Item" && item.from < item.to ? null : dash;
}

/** Column of the key or outer item that holds the sequence of `dash`; a sequence at the root holds its own. */
function ownerColumn(state: EditorState, dash: SyntaxNode): number {
  // `Document` also ends YAML injected into a block scalar of another file.
  for (let node = dash.parent; node && node.name !== "Document"; node = node.parent) {
    if (node.name === "Pair") return column(state, node.from);
    if (node.name !== "Item") continue;
    let outer = node.prevSibling;
    while (outer?.name === "Comment") outer = outer.prevSibling;
    if (outer) return column(state, outer.from);
  }
  return column(state, dash.from);
}

/** `- |` on Enter: the marker goes, and the caret moves back to the level of what holds the sequence. */
function endSequence(state: EditorState, caret: number): Edit | null {
  const dash = emptyItem(state, caret);
  if (!dash) return null;
  const line = state.doc.lineAt(caret);
  if (state.sliceDoc(line.from, dash.from).trim())
    return { changes: { from: dash.from, to: line.to }, caret: dash.from };
  const insert = " ".repeat(ownerColumn(state, dash));
  return { changes: { from: line.from, to: line.to, insert }, caret: line.from + insert.length };
}

/** `- |` on Backspace: the marker goes with its space, the indentation stays. */
function deleteMarker(state: EditorState, caret: number): Edit | null {
  const dash = emptyItem(state, caret);
  return dash && { changes: { from: dash.from, to: caret }, caret: dash.from };
}

function command(plan: (state: EditorState, caret: number) => Edit | null, userEvent: string): Command {
  return (view) => {
    const { state } = view;
    const { ranges } = state.selection;
    if (state.readOnly || ranges.some((r) => !r.empty)) return false;
    const edits = ranges.map((r) => plan(state, r.head));
    if (edits.some((e) => !e)) return false;
    const tr = state.changeByRange((r) => {
      const { changes, caret } = edits[ranges.indexOf(r)]!;
      return { changes, range: EditorSelection.cursor(caret) };
    });
    view.dispatch(state.update(tr, { scrollIntoView: true, userEvent }));
    return true;
  };
}

export const enterInYamlSequence = command(
  (state, caret) => endSequence(state, caret) ?? nextItem(state, caret),
  "input",
);
export const backspaceYamlMarker = command(deleteMarker, "delete.backward");
