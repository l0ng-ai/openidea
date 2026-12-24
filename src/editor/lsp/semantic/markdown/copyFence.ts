/** IDEA's "Copy code fence content to the clipboard" on the fenced code block at the caret. */
import { ensureSyntaxTree } from "@codemirror/language";
import { countColumn, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { copyText } from "../copyText";
import { PARSE_MS, TAB, baseColumn } from "./listNumbering";

function fenceAt(tree: Tree, pos: number, side: -1 | 1): SyntaxNode | null {
  let node: SyntaxNode | null = tree.resolve(pos, side);
  while (node && node.name !== "FencedCode") node = node.parent;
  return node;
}

/**
 * The code of the fenced block at the caret, without the block quote marks and the indentation it has because
 * of the list or the fence around it. Null outside a block, or in an empty one.
 */
function fenceContent(state: EditorState): string | null {
  const { doc } = state;
  const { head } = state.selection.main;
  const caretLine = doc.lineAt(head);
  // The parser reads a block to its end once it is in it.
  const tree = ensureSyntaxTree(state, caretLine.to, PARSE_MS);
  if (!tree) return null;
  const indentEnd = caretLine.from + /^\s*/.exec(caretLine.text)![0].length;
  const fence = fenceAt(tree, head, -1) ?? fenceAt(tree, Math.max(head, indentEnd), 1);
  if (!fence) return null;

  let quotes = 0;
  for (let node = fence.parent; node; node = node.parent) if (node.name === "Blockquote") quotes++;
  const opening = doc.lineAt(fence.from);
  const at = fence.from - opening.from;
  const column =
    countColumn(opening.text, TAB, at) - baseColumn(opening.text, quotes ? opening.text.lastIndexOf(">", at) + 1 : 0);

  const closed = fence.getChildren("CodeMark").length > 1;
  const last = doc.lineAt(fence.to).number - (closed ? 1 : 0);
  const quoteMarks = new RegExp(`^(?:[ \\t]*>){${quotes}}`);
  const lines: string[] = [];
  for (let n = opening.number + 1; n <= last; n++) {
    const { text } = doc.line(n);
    const start = quoteMarks.exec(text)?.[0].length ?? 0;
    const base = baseColumn(text, start);
    let from = start;
    while (/[ \t]/.test(text.charAt(from)) && countColumn(text, TAB, from) - base < column) from++;
    // The columns of a tab that reach into the code.
    const rest = from > start ? Math.max(0, countColumn(text, TAB, from) - base - column) : 0;
    lines.push(" ".repeat(rest) + text.slice(from));
  }
  // An unclosed block takes in the empty line after it.
  if (!closed && !lines.at(-1)) lines.pop();
  return lines.join("\n") || null;
}

export function markdownCopyFenceIntentions({ state }: EditorView): ContributedIntention[] {
  const content = fenceContent(state);
  if (!content) return [];
  return [
    {
      id: "markdown.copyCodeFence",
      label: tx("Copy code fence content to the clipboard"),
      icon: "bulb",
      run: () => copyText(content),
    },
  ];
}
