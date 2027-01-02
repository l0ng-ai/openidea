import type { Editor } from "@tiptap/react";
import type { LiveMarkdown } from "../live";
import { previewLineAtOffset, previewOffsetForLine } from "../render";
import type { MarkdownBlockLineRange } from "./markdownCodec";

export interface RichPreviewBlock {
  line: number;
  endLine: number;
  readonly top: number;
  readonly bottom: number;
  offsetForLine?: (target: number) => number | undefined;
  lineAtOffset?: (offset: number) => number | undefined;
}

/**
 * Top-level ProseMirror blocks paired with their 0-based Markdown source lines,
 * measured in the same scroll-origin coordinate space as Preview Only.
 */
export function richBlocksOf(
  root: HTMLElement,
  editor: Editor,
  ranges: readonly MarkdownBlockLineRange[],
): RichPreviewBlock[] {
  if (!ranges.length || editor.isDestroyed) return [];
  const blocks: RichPreviewBlock[] = [];
  const topOf = (element: HTMLElement) =>
    element.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;

  editor.state.doc.forEach((_node, offset, index) => {
    const range = ranges[index];
    if (!range) return;
    const dom = editor.view.nodeDOM(offset);
    if (!(dom instanceof HTMLElement)) return;
    const { line, endLine, itemLines } = range;
    const table =
      dom instanceof HTMLTableElement
        ? dom
        : dom.firstElementChild instanceof HTMLTableElement
          ? dom.firstElementChild
          : null;
    let offsetForLine: ((target: number) => number | undefined) | undefined;
    let lineAtOffset: ((scrollOffset: number) => number | undefined) | undefined;

    if (table && table.rows.length + 1 === endLine - line) {
      const rows = table.rows;
      offsetForLine = (target) => {
        const rowIndex = target < line + 2 ? 0 : Math.min(rows.length - 1, Math.floor(target) - line - 1);
        const row = rows[rowIndex];
        if (!row) return;
        const fraction = target < line + 2 ? (target - line) / 2 : target - Math.floor(target);
        return topOf(row) + fraction * row.getBoundingClientRect().height;
      };
      lineAtOffset = (scrollOffset) => {
        let lo = 0;
        let hi = rows.length;
        while (lo < hi) {
          const mid = lo + Math.floor((hi - lo) / 2);
          if (topOf(rows[mid]!) <= scrollOffset + 1) lo = mid + 1;
          else hi = mid;
        }
        const rowIndex = Math.max(0, lo - 1);
        return rowIndex === 0 ? line : line + rowIndex + 1;
      };
    } else if (itemLines?.length && (dom.tagName === "UL" || dom.tagName === "OL")) {
      const items = [...dom.querySelectorAll<HTMLElement>("li")];
      if (items.length === itemLines.length) {
        const positions = items.map((item, i) => ({
          line: itemLines[i]!,
          get top() {
            return topOf(item);
          },
        }));
        offsetForLine = (target) =>
          previewOffsetForLine(positions, target, topOf(dom) + dom.getBoundingClientRect().height);
        lineAtOffset = (scrollOffset) => previewLineAtOffset(positions, scrollOffset);
      }
    }

    blocks.push({
      line,
      endLine,
      offsetForLine,
      lineAtOffset,
      get top() {
        return topOf(dom);
      },
      get bottom() {
        return topOf(dom) + dom.getBoundingClientRect().height;
      },
    });
  });

  return blocks;
}

function hasLayout(root: HTMLElement, blocks: readonly RichPreviewBlock[]): boolean {
  if (root.getBoundingClientRect().height > 0) return true;
  const first = blocks[0];
  if (!first) return false;
  return blocks.some((b) => b.bottom > b.top || b.top !== first.top);
}

export function anchorOfRichScroll(
  root: HTMLElement,
  editor: Editor,
  ranges: readonly MarkdownBlockLineRange[],
): { top: number; anchor: LiveMarkdown["previewAnchor"] } {
  const top = root.scrollTop;
  if (top <= 0) return { top, anchor: undefined };
  const blocks = richBlocksOf(root, editor, ranges);
  if (!blocks.length || !hasLayout(root, blocks)) return { top, anchor: undefined };
  let line = previewLineAtOffset(blocks, top);
  let offset = top - previewOffsetForLine(blocks, line, root.scrollHeight);
  const next = blocks.find((block) => block.line > line);
  if (next && Math.abs(next.top - top) < Math.abs(offset)) {
    line = next.line;
    offset = top - next.top;
  }
  return { top, anchor: { line, offset } };
}

export function offsetForRichAnchor(
  root: HTMLElement,
  editor: Editor,
  ranges: readonly MarkdownBlockLineRange[],
  anchor: NonNullable<LiveMarkdown["previewAnchor"]>,
): number | null {
  const blocks = richBlocksOf(root, editor, ranges);
  if (!blocks.length || !hasLayout(root, blocks)) return null;
  return Math.max(0, previewOffsetForLine(blocks, anchor.line, root.scrollHeight) + anchor.offset);
}
