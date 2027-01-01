import type { Text } from "@codemirror/state";
import { previewOffsetForLine } from "./render";

/**
 * One coarse entry per top-level block. Only the chosen table/list is refined;
 * binary searches must never measure rows inside unrelated offscreen blocks.
 */
export function blocksOf(root: HTMLElement, source: Text) {
  const blocks = [];
  const topOf = (element: HTMLElement) =>
    element.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
  for (const el of root.querySelectorAll<HTMLElement>(":scope > [data-preview-blocks] > [data-line]")) {
    const line = Number(el.dataset.line);
    const endLine = Number(el.dataset.endLine);
    const table = el.firstElementChild;
    let offsetForLine: ((target: number) => number | undefined) | undefined;
    let lineAtOffset: ((offset: number) => number | undefined) | undefined;
    if (
      table instanceof HTMLTableElement &&
      table.hasAttribute("data-markdown-table") &&
      table.rows.length + 1 === endLine - line
    ) {
      const rows = table.rows;
      offsetForLine = (target) => {
        const index = target < line + 2 ? 0 : Math.min(rows.length - 1, Math.floor(target) - line - 1);
        const row = rows[index];
        if (!row) return;
        const fraction = target < line + 2 ? (target - line) / 2 : target - Math.floor(target);
        return topOf(row) + fraction * row.getBoundingClientRect().height;
      };
      lineAtOffset = (offset) => {
        let lo = 0,
          hi = rows.length;
        while (lo < hi) {
          const mid = lo + Math.floor((hi - lo) / 2);
          if (topOf(rows[mid]!) <= offset + 1) lo = mid + 1;
          else hi = mid;
        }
        const index = Math.max(0, lo - 1);
        return index === 0 ? line : line + index + 1;
      };
    } else {
      const listItems = listItemPositions(el, line, endLine, topOf);
      offsetForLine = listItems.length
        ? (target: number) => previewOffsetForLine(listItems, target, el.offsetTop + el.offsetHeight)
        : paragraphPosition(root, el, source, line, endLine);
    }
    blocks.push({
      line,
      endLine,
      offsetForLine,
      lineAtOffset,
      get top() {
        return el.offsetTop;
      },
      get bottom() {
        return el.offsetTop + el.offsetHeight;
      },
    });
  }
  return blocks;
}

function listItemPositions(block: HTMLElement, start: number, end: number, topOf: (element: HTMLElement) => number) {
  if (!block.firstElementChild?.matches("ol, ul")) return [];
  const positions = [];
  let previous = start - 1;
  for (const item of block.querySelectorAll<HTMLElement>("li[data-markdown-line-offset]")) {
    const line = start + Number(item.dataset.markdownLineOffset);
    if (!Number.isInteger(line) || line <= previous || line >= end) continue;
    previous = line;
    positions.push({
      line,
      get top() {
        return topOf(item);
      },
    });
  }
  return positions;
}

function paragraphPosition(root: HTMLElement, block: HTMLElement, source: Text, start: number, end: number) {
  const paragraph = block.firstElementChild;
  const text = paragraph?.firstChild;
  if (
    paragraph?.tagName !== "P" ||
    paragraph.childNodes.length !== 1 ||
    !(text instanceof globalThis.Text) ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start ||
    start >= source.lines
  )
    return;
  const from = source.line(start + 1).from;
  const to = end < source.lines ? source.line(end + 1).from : source.length;
  if (source.sliceString(from, to).trimEnd() !== text.data) return;
  return (target: number) => {
    const line = source.line(Math.floor(target) + 1);
    const progress = target - Math.floor(target);
    const offset = Math.min(text.length - 1, Math.floor(line.from - from + progress * (line.length + 1)));
    if (offset < 0) return;
    const range = root.ownerDocument.createRange();
    range.setStart(text, offset);
    range.setEnd(text, offset + 1);
    const bounds = range.getBoundingClientRect();
    if (bounds.height) return bounds.top - root.getBoundingClientRect().top + root.scrollTop;
  };
}
