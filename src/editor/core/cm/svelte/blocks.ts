/**
 * Svelte's blocks, `{#if a}…{:else}…{/if}`. Each `{…}` has a tree of its own, so the tags of a block
 * are paired here, by name, for folding and indentation.
 */
import { syntaxTree, type IndentContext } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";

type Tag = { from: number; to: number };

interface Block {
  name: string;
  /** `{#if a}`, then each `{:else}`, `{:then}`… */
  tags: Tag[];
  close: Tag | null;
}

interface Blocks {
  doc: Text;
  blocks: Block[];
  /** From each opening or branch tag to the next tag of its block, by position. */
  folds: { tag: Tag; to: number }[];
}

const TAG = /\{\s*([#:/])([a-z]+)/g;

const cache = new WeakMap<Tree, Blocks>();

function blocksOf(state: EditorState): Blocks {
  const tree = syntaxTree(state);
  const cached = cache.get(tree);
  if (cached?.doc === state.doc) return cached;
  const text = state.doc.sliceString(0, tree.length),
    blocks: Block[] = [],
    open: Block[] = [];
  TAG.lastIndex = 0;
  for (let m; (m = TAG.exec(text));) {
    const sigil = m[1]!,
      name = m[2]!,
      keyword = tree.resolveInner(m.index + m[0].length - name.length - 1, 1),
      expression = keyword.parent;
    if (keyword.name !== "BlockKeyword" || expression?.name !== "SvelteExpression" || expression.from !== m.index)
      continue;
    const tag = { from: expression.from, to: expression.to };
    if (sigil === "#") {
      const block = { name, tags: [tag], close: null };
      blocks.push(block);
      open.push(block);
    } else if (sigil === ":") {
      open.at(-1)?.tags.push(tag);
    } else {
      // An unclosed block inside this one ends with it.
      const i = open.findLastIndex((b) => b.name === name);
      if (i >= 0) {
        open[i]!.close = tag;
        open.length = i;
      }
    }
  }
  const folds: Blocks["folds"] = [];
  for (const { tags, close } of blocks) {
    tags.forEach((tag, i) => {
      const next = tags[i + 1] ?? close;
      if (next) folds.push({ tag, to: next.from });
    });
  }
  folds.sort((a, b) => a.tag.from - b.tag.from);
  const result = { doc: state.doc, blocks, folds };
  cache.set(tree, result);
  return result;
}

/** The first block or branch whose tag is on the line and that ends on a later one. */
export function blockFoldAt(
  state: EditorState,
  lineStart: number,
  lineEnd: number,
): { from: number; to: number } | null {
  const { folds } = blocksOf(state);
  let low = 0,
    high = folds.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (folds[mid]!.tag.from < lineStart) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < folds.length && folds[i]!.tag.from <= lineEnd; i++) {
    const { tag, to } = folds[i]!;
    if (tag.to <= lineEnd && to > lineEnd) return { from: tag.to, to };
  }
  return null;
}

/** Parts of the markup whose lines HTML indents. */
const INSIDE = new Set(["OpenTag", "SelfClosingTag", "CloseTag", "Comment", "SvelteExpression"]);

/** The end of an element's content. */
function contentEnd(element: SyntaxNode): number {
  const close = element.lastChild;
  return close?.name === "CloseTag" ? close.from : element.to;
}

/** The element whose content holds `pos` (null at the top), or undefined inside a tag, comment or `{…}`. */
function elementAt(state: EditorState, pos: number): SyntaxNode | null | undefined {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (node.from < pos && pos < node.to && INSIDE.has(node.name)) return undefined;
    if (node.name === "Element") {
      const open = node.firstChild;
      if (open?.name === "OpenTag" && pos >= open.to && pos <= contentEnd(node)) return node;
    }
  }
  return null;
}

/**
 * The body of a block goes one unit in from its opening tag, which its branches and closing tag
 * line up with. An element in the body indents its own content, as in HTML.
 */
export function blockIndent(cx: IndentContext, pos: number): number | undefined {
  const { blocks } = blocksOf(cx.state);
  if (!blocks.length) return undefined;
  const line = cx.lineAt(pos, 1),
    at = pos + /^\s*/.exec(line.text.slice(pos - line.from))![0].length;
  // Past the parsed part, the blocks that close there look unclosed.
  if (syntaxTree(cx.state).length < at) return undefined;
  const element = elementAt(cx.state, at);
  if (element === undefined) return undefined;
  let inner: Block | null = null;
  for (const block of blocks) {
    const open = block.tags[0]!;
    if (open.to > at) break;
    if (block.close ? at <= block.close.from : unclosedHolds(cx.state, open, element, at)) inner = block;
  }
  if (!inner || (element && element.from > inner.tags[0]!.from)) return undefined;
  const base = cx.lineIndent(inner.tags[0]!.from);
  return inner.close?.from === at || inner.tags.some((tag) => tag.from === at) ? base : base + cx.unit;
}

/** Whether an unclosed block opened by `open` reaches `at`, in `element`: up to the end of its element. */
function unclosedHolds(state: EditorState, open: Tag, element: SyntaxNode | null, at: number): boolean {
  const own = elementAt(state, open.from);
  return own?.from === element?.from && (!element || at < contentEnd(element));
}
