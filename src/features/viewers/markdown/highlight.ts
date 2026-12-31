/**
 * Search and selection-occurrence highlights in the Markdown preview.
 *
 * Uses the CSS Custom Highlight API (`::highlight(markdown-find)`,
 * `::highlight(markdown-find-current)`, `::highlight(markdown-selection-match)`)
 * so DOM nodes (syntax-highlighted code blocks, Mermaid diagrams, links, and
 * active user selections) are never mutated or split.
 */
import { useCallback } from "react";
import { usePaneHighlights } from "@/ui/paneHighlights";
import { MAX_COUNT } from "@/editor/core/cm/find";
import type { LiveMarkdownFind } from "./live";
import { stabilizePreviewTarget } from "./previewReveal";

export const SELECTION_MATCH_HIGHLIGHT = "markdown-selection-match";
export const FIND_HIGHLIGHT = "markdown-find";
export const FIND_CURRENT_HIGHLIGHT = "markdown-find-current";
export const PREVIEW_FIND_HIGHLIGHT = "markdown-preview-find";
export const PREVIEW_FIND_CURRENT_HIGHLIGHT = "markdown-preview-find-current";

const MAX_SELECTION_MATCHES = 500;
const MIN_SELECTION_LENGTH = 2;
const MAX_SELECTION_LENGTH = 200;

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;
const WORD_CHAR = /[\p{L}\p{N}_$]/u;

const SKIP_TAGS = new Set(["STYLE", "SCRIPT", "NOSCRIPT"]);
const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "BR",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

interface TextPiece {
  node: Text;
  start: number;
  end: number;
}

interface TextRun {
  text: string;
  pieces: TextPiece[];
}

/** Collects contiguous inline text runs under `root`, separated at block boundaries. */
export function collectRuns(root: Node): TextRun[] {
  const runs: TextRun[] = [];
  let pieces: TextPiece[] = [];
  let text = "";
  const flush = () => {
    if (text) runs.push({ text, pieces });
    pieces = [];
    text = "";
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? "";
      if (!value) return;
      const start = text.length;
      text += value;
      pieces.push({ node: node as Text, start, end: text.length });
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (SKIP_TAGS.has(tag)) return;
    if (el.hasAttribute("data-md-skip-highlight")) return;
    if (tag === "MJX-ASSISTIVE-MML" || el.classList.contains("katex-mathml")) return;
    if (tag === "PRE" && el.parentElement?.getAttribute("data-mermaid-state") === "ok") return;
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) flush();
    // Mermaid drawings live in shadow roots (`./diagramHost`); their labels are text too.
    for (let child = (el.shadowRoot ?? el).firstChild; child; child = child.nextSibling) walk(child);
    if (isBlock) flush();
  };
  walk(root);
  flush();
  return runs;
}

function createHighlightRange(startNode: Text, startOffset: number, endNode: Text, endOffset: number): AbstractRange {
  if (typeof StaticRange === "function") {
    return new StaticRange({
      startContainer: startNode,
      startOffset,
      endContainer: endNode,
      endOffset,
    });
  }
  const range = (startNode.ownerDocument ?? document).createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  return range;
}

function toLiveRange(range: AbstractRange): Range {
  if (range instanceof Range) return range;
  const live = (range.startContainer.ownerDocument ?? document).createRange();
  live.setStart(range.startContainer, range.startOffset);
  live.setEnd(range.endContainer, range.endOffset);
  return live;
}

function rangeInRun(run: TextRun, from: number, to: number): AbstractRange | null {
  let startPiece: TextPiece | undefined;
  let endPiece: TextPiece | undefined;
  for (const p of run.pieces) {
    if (!startPiece && from < p.end) startPiece = p;
    if (to <= p.end) {
      endPiece = p;
      break;
    }
  }
  if (!startPiece || !endPiece) return null;
  return createHighlightRange(startPiece.node, from - startPiece.start, endPiece.node, to - endPiece.start);
}

function isWholeWordMatch(text: string, start: number, end: number): boolean {
  const before = [...text.slice(Math.max(0, start - 2), start)].at(-1) ?? "";
  const after = String.fromCodePoint(text.codePointAt(end) ?? 0);
  const first = String.fromCodePoint(text.codePointAt(start) ?? 0);
  const last = [...text.slice(Math.max(start, end - 2), end)].at(-1) ?? "";
  const leftWord = WORD_CHAR.test(first) && WORD_CHAR.test(before);
  const rightWord = WORD_CHAR.test(last) && WORD_CHAR.test(after);
  return !leftWord && !rightWord;
}

export interface PreviewMatchOptions {
  search: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
}

/** DOM ranges matching `options` under `root`, in document order. */
export function findMatchesInNode(root: Node, options: PreviewMatchOptions, limit = MAX_COUNT): AbstractRange[] {
  return matchesInRuns(collectRuns(root), options, limit);
}

/** DOM ranges matching `options` under `root`, reusing the cached preview text index. */
export function findIndexedMatches(
  root: HTMLElement,
  options: PreviewMatchOptions,
  limit = MAX_COUNT,
): AbstractRange[] {
  return matchesInRuns(previewIndex(root).runs, options, limit);
}

function matchesInRuns(runs: readonly TextRun[], options: PreviewMatchOptions, limit: number): AbstractRange[] {
  if (!options.search || limit <= 0) return [];
  const source = options.regexp ? options.search : options.search.replace(REGEX_SPECIALS, "\\$&");
  let re: RegExp;
  try {
    re = new RegExp(source, options.caseSensitive ? "gu" : "giu");
  } catch {
    return [];
  }
  const out: AbstractRange[] = [];
  for (const run of runs) {
    re.lastIndex = 0;
    let found: RegExpExecArray | null;
    while ((found = re.exec(run.text))) {
      const start = found.index;
      const end = start + found[0].length;
      if (end === start) {
        re.lastIndex = start + ((run.text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
        continue;
      }
      if (options.wholeWord && !isWholeWordMatch(run.text, start, end)) continue;
      const range = rangeInRun(run, start, end);
      if (range) out.push(range);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

interface PreviewBlock {
  startLine: number;
  runs: TextRun[];
}

interface PreviewIndex {
  blocks: PreviewBlock[];
  runs: TextRun[];
  query?: string;
  matches?: AbstractRange[][];
}

const previewIndexes = new WeakMap<HTMLElement, PreviewIndex>();

export function invalidatePreviewIndex(root: HTMLElement) {
  previewIndexes.delete(root);
}

function previewIndex(root: HTMLElement): PreviewIndex {
  let index = previewIndexes.get(root);
  if (!index) {
    const content = root.querySelector(":scope > [data-preview-blocks]") ?? root;
    const els = [...content.querySelectorAll<HTMLElement>(":scope > [data-line]")];
    const blocks = els.map((el) => ({ startLine: Number(el.dataset.line), runs: collectRuns(el) }));
    index = { blocks, runs: blocks.length ? blocks.flatMap((b) => b.runs) : collectRuns(root) };
    previewIndexes.set(root, index);
  }
  return index;
}

function lowerBound(lines: readonly number[], line: number): number {
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid]! < line) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Reuses the rendered text index across queries and match navigation. */
export function findPreviewMatches(
  root: HTMLElement,
  find: LiveMarkdownFind,
): { ranges: AbstractRange[]; current: AbstractRange | null } {
  const index = previewIndex(root);
  const key = JSON.stringify([find.search, find.caseSensitive, find.wholeWord, find.regexp]);
  if (index.query !== key) {
    let remaining = MAX_COUNT;
    index.matches = (index.blocks.length ? index.blocks : [{ runs: index.runs }]).map((block) => {
      const ranges = matchesInRuns(block.runs, find, remaining);
      remaining -= ranges.length;
      return ranges;
    });
    index.query = key;
  }
  const matches = index.matches!;
  const ranges = matches.flat();
  if (find.currentMatchIndex < 0 || !ranges.length) return { ranges, current: null };

  const line = find.matchLines[find.currentMatchIndex];
  if (line !== undefined && index.blocks.length) {
    let lo = 0;
    let hi = index.blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (index.blocks[mid]!.startLine <= line) lo = mid + 1;
      else hi = mid;
    }
    const blockIndex = lo - 1;
    if (blockIndex < 0) return { ranges, current: null };
    const block = index.blocks[blockIndex]!;
    const ordinal = find.currentMatchIndex - lowerBound(find.matchLines, block.startLine);
    return { ranges, current: matches[blockIndex]?.[ordinal] ?? null };
  }
  return { ranges, current: ranges[find.currentMatchIndex] ?? null };
}

function isSameRange(a: AbstractRange, b: AbstractRange): boolean {
  if (
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  ) {
    return true;
  }
  // Single-text-node ranges in distinct Text nodes cannot contain each other.
  if (
    a.startContainer === a.endContainer &&
    b.startContainer === b.endContainer &&
    a.startContainer.nodeType === Node.TEXT_NODE &&
    b.startContainer.nodeType === Node.TEXT_NODE &&
    a.startContainer !== b.startContainer
  ) {
    return false;
  }
  try {
    const ra = toLiveRange(a);
    const rb = toLiveRange(b);
    return (
      (ra.compareBoundaryPoints(Range.START_TO_START, rb) <= 0 &&
        ra.compareBoundaryPoints(Range.END_TO_END, rb) >= 0) ||
      (rb.compareBoundaryPoints(Range.START_TO_START, ra) <= 0 && rb.compareBoundaryPoints(Range.END_TO_END, ra) >= 0)
    );
  } catch {
    return false;
  }
}

/** Single-line non-empty selection inside `root` (2..200 chars), matching CodeMirror's `highlightSelectionMatches`. */
export function previewSelectionOf(root: HTMLElement): { text: string; range: Range } | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return null;
  let range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  let text = sel.toString();
  // Double-clicking a word on Windows selects the space after it too; the word is what was meant.
  const trailing = /^\S+(\s+)$/.exec(text)?.[1];
  if (trailing) {
    text = text.slice(0, -trailing.length);
    const end = range.endContainer;
    if (end.nodeType === Node.TEXT_NODE && range.endOffset >= trailing.length) {
      const trimmed = range.cloneRange();
      trimmed.setEnd(end, range.endOffset - trailing.length);
      if (trimmed.toString() === text) {
        // Move the selection in place instead of clearing it: this runs on every
        // `selectionchange`, and a drag across a word boundary briefly ends in a space, so
        // `removeAllRanges()` kept dropping the drag's anchor and the selection the user had
        // just made disappeared (#8771).
        const backward = sel.anchorNode === end && sel.anchorOffset === range.endOffset;
        if (backward) sel.setBaseAndExtent(end, trimmed.endOffset, trimmed.startContainer, trimmed.startOffset);
        else sel.setBaseAndExtent(trimmed.startContainer, trimmed.startOffset, end, trimmed.endOffset);
        range = trimmed;
      }
    }
  }
  if (text.length < MIN_SELECTION_LENGTH || text.length > MAX_SELECTION_LENGTH || text.includes("\n") || !text.trim())
    return null;
  return { text, range: range.cloneRange() };
}

/** Case-sensitive occurrences of `text` in `root`, excluding `excludeRange` (capped at `maxMatches`). */
export function selectionMatchesInNode(
  root: HTMLElement,
  text: string,
  excludeRange: AbstractRange | null = null,
  maxMatches = MAX_SELECTION_MATCHES,
): AbstractRange[] {
  if (text.length < MIN_SELECTION_LENGTH || text.length > MAX_SELECTION_LENGTH || text.includes("\n") || !text.trim())
    return [];
  const all = matchesInRuns(
    previewIndex(root).runs,
    { search: text, caseSensitive: true, wholeWord: false, regexp: false },
    maxMatches + 2,
  );
  const filtered = excludeRange ? all.filter((r) => !isSameRange(r, excludeRange)) : all;
  return filtered.length > maxMatches ? [] : filtered;
}

/** True when `range` is not hidden inside a collapsed `<details>` element. */
export function isRangeShown(range: AbstractRange, root: HTMLElement): boolean {
  for (let el = range.startContainer.parentElement; el && el !== root; el = el.parentElement) {
    if (el instanceof HTMLDetailsElement && !el.open) {
      const summary = el.querySelector(":scope > summary");
      if (!summary?.contains(range.startContainer)) return false;
    }
  }
  return true;
}

/** Opens any collapsed `<details>` ancestors containing `range`. */
export function openDetailsContaining(
  range: AbstractRange,
  root: HTMLElement,
  toggled?: Map<number, boolean>,
): boolean {
  let opened = false;
  let allDetails: HTMLDetailsElement[] | undefined;
  for (let el = range.startContainer.parentElement; el && el !== root; el = el.parentElement) {
    if (el instanceof HTMLDetailsElement && !el.open) {
      el.open = true;
      opened = true;
      if (toggled) {
        allDetails ??= [...root.querySelectorAll("details")];
        const idx = allDetails.indexOf(el);
        if (idx >= 0) toggled.set(idx, true);
      }
    }
  }
  return opened;
}

/** Scrolls `range` into view inside `root` when layout rects are available. */
export function revealPreviewRange(range: AbstractRange, root: HTMLElement): boolean {
  const live = toLiveRange(range);
  const destination = () => {
    const r = live.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    if (r.height <= 0 || box.height <= 0) return null;
    return r.top < box.top + 24 || r.bottom > box.bottom - 24
      ? root.scrollTop + r.top - box.top - box.height / 3
      : root.scrollTop;
  };
  // WebKit gives ranges in skipped blocks zero height. Render the block before
  // measuring, then keep the match (which may be deep inside it) in view.
  const tree = range.startContainer.getRootNode();
  const target = tree instanceof ShadowRoot ? tree.host : range.startContainer.parentElement;
  if (target) stabilizePreviewTarget(root, target, undefined, () => destination() ?? root.scrollTop);
  const top = destination();
  if (top === null) return false;
  if (top !== root.scrollTop) root.scrollTop = top;
  return true;
}

const PRIORITIES: Record<string, number> = {
  [SELECTION_MATCH_HIGHLIGHT]: 0,
  [FIND_HIGHLIGHT]: 1,
  [FIND_CURRENT_HIGHLIGHT]: 2,
  [PREVIEW_FIND_HIGHLIGHT]: 3,
  [PREVIEW_FIND_CURRENT_HIGHLIGHT]: 4,
};

export function usePreviewHighlights(enabled = true) {
  const set = usePaneHighlights(enabled);
  return useCallback(
    (name: string, root: HTMLElement, ranges: readonly AbstractRange[]) => {
      set(
        name,
        root,
        ranges.filter((r) => isRangeShown(r, root)),
        PRIORITIES[name],
      );
    },
    [set],
  );
}
