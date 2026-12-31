/** Move Statement in YAML: a mapping key or sequence item moves with everything nested in it. */
import { EditorSelection, type EditorState, type Line } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { StatementMove } from "./editing";

interface Entry {
  /** The key or the `-`, or the first of the comments above that go with it. */
  from: number;
  to: number;
}

/** A comment that programs read at the top of the file; it is not about the entry below it. */
const DIRECTIVE = /^#(!|cloud-config|\s*(yaml-language-server:|\$schema:|yamllint\s))/;

/** Whether `node` is a key with its value, or the `-` or the value of a sequence item. */
export const isYamlEntry = (node: SyntaxNode) =>
  (node.name === "Pair" && node.parent?.name === "BlockMapping") ||
  (/^(-|Item)$/.test(node.name) && node.parent?.name === "BlockSequence");

/** The first node of the entry before or after the one `node` starts; `null` at the end or at a syntax error. */
function sibling(node: SyntaxNode, up: boolean): SyntaxNode | null {
  const step = (n: SyntaxNode) => (up ? n.prevSibling : n.nextSibling);
  let n = step(node);
  while (n && (n.name === "Comment" || n.name === "Item")) n = step(n);
  return n && isYamlEntry(n) ? n : null;
}

/** Behind a syntax error (a template tag, a conflict marker) or the `?` of an explicit key, which the parser leaves outside its pair. */
function detached(node: SyntaxNode): boolean {
  let n = node.prevSibling;
  while (n?.name === "Comment") n = n.prevSibling;
  return !!n && (n.type.isError || n.name === "?");
}

/** The last token of `node`: an empty item also covers the comments and blank lines below it. */
function lastToken(node: SyntaxNode): SyntaxNode {
  let child = node.lastChild;
  while (child && (child.name === "Comment" || child.from === child.to)) child = child.prevSibling;
  return child ? lastToken(child) : node;
}

/** The last line of the text of the entry `node` starts. */
export function contentEnd(state: EditorState, node: SyntaxNode): Line {
  const { doc } = state;
  let value: SyntaxNode | null = node;
  if (node.name === "-") for (value = node.nextSibling; value?.name === "Comment";) value = value.nextSibling;
  const last = value?.name === "Item" && value.to > value.from ? lastToken(value) : lastToken(node);
  let line = doc.lineAt(last.to);
  // Whitespace past a block scalar's indentation is data, even on a line of its own.
  const header = last.name === "BlockLiteralContent" ? last.parent?.getChild("BlockLiteralHeader") : null;
  if (!header) while (line.from > node.from && !line.text.trim()) line = doc.line(line.number - 1);
  // With `+` the blank lines below a block scalar are part of its value.
  else if (state.sliceDoc(header.from, header.to).includes("+"))
    while (line.number + 1 < doc.lines && !doc.line(line.number + 1).text.trim()) line = doc.line(line.number + 1);
  return line;
}

function entryAt(state: EditorState, node: SyntaxNode): Entry {
  const { doc } = state;
  const key = node.from;
  const first = doc.lineAt(key);
  const column = key - first.from;
  let end = contentEnd(state, node);
  // Comments indented deeper than the entry are still inside it.
  for (let n = end.number + 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    const indent = line.text.search(/\S/);
    if (indent < 0) continue;
    if (indent <= column || line.text[indent] !== "#") break;
    end = line;
  }
  let from = key;
  let prefix = first.text.slice(0, column);
  const previous = sibling(node, true);
  const above = previous ? contentEnd(state, previous).number : 0;
  for (let n = first.number - 1; n > above && !prefix.trim(); n--) {
    const line = doc.line(n);
    prefix = line.text.slice(0, column);
    // The comment can share its line with the dash of the item the entry is in.
    if (!/^[\s-]*$/.test(prefix) || line.text[column] !== "#" || DIRECTIVE.test(line.text)) break;
    from = line.from + column;
  }
  return { from, to: end.to };
}

/** Whether `tree` reaches past the first text below the entry ending at `to`, so the entry is parsed whole. */
function parsedPast(state: EditorState, tree: Tree, to: number): boolean {
  for (let n = state.doc.lineAt(to).number + 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    if (/^\s*[^\s#]/.test(line.text)) return tree.length > line.to;
  }
  return tree.length >= state.doc.length;
}

/**
 * Swaps the entry `cur` belongs to with its neighbour in the same mapping or sequence. The first
 * and the last one stay: past its parent's line or its next key an entry breaks the document.
 */
export function planYamlMove(state: EditorState, cur: SyntaxNode, up: boolean): StatementMove {
  const { doc } = state;
  const head = state.selection.main.head;
  // Either entry may end far below the screen: parse on until both are whole.
  for (let upto = head + 20_000; ; upto = head + (upto - head) * 4) {
    const tree = ensureSyntaxTree(state, Math.min(doc.length, upto), 200);
    if (!tree) return "noop";
    let node: SyntaxNode | null = tree.resolveInner(cur.from, 1);
    while (node && !isYamlEntry(node)) node = node.parent;
    if (node?.name === "Item") while (node && node.name !== "-") node = node.prevSibling;
    if (!node) return "noop";
    const next = sibling(node, up);
    const moved = entryAt(state, node);
    const other = next && entryAt(state, next);
    if (upto < doc.length && !parsedPast(state, tree, Math.max(moved.to, other?.to ?? 0))) continue;
    if (!next || !other || detached(node) || detached(next)) return "noop";
    const [first, second] = up ? [other, moved] : [moved, other];
    const textFirst = state.sliceDoc(first.from, first.to);
    const textSecond = state.sliceDoc(second.from, second.to);
    const between = state.sliceDoc(first.to, second.from);
    const start = up ? first.from : first.from + textSecond.length + between.length;
    return {
      spec: {
        changes: { from: first.from, to: second.to, insert: textSecond + between + textFirst },
        selection: EditorSelection.cursor(start + head - moved.from),
        scrollIntoView: true,
        userEvent: "move.line",
      },
    };
  }
}
