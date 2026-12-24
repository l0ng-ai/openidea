/**
 * Always-on link styling for URLs in the terminal (Settings › Tools › Terminal ›
 * Highlight hyperlinks), as in IntelliJ's terminal: link colour + underline without hovering.
 *
 * - One xterm decoration per visible URL: `foregroundColor` recolours the cells, the
 *   decoration element (`LINK_DECORATION_CLASS`) draws the underline.
 * - Scans only the viewport, coalesced to one pass per animation frame; markers keep
 *   decorations on their line while it scrolls, and ones a screen beyond the viewport are dropped.
 * - Off in the alternate buffer (`vim`, `less`): xterm decorations only live in the normal one.
 */
import type { IBuffer, IBufferLine, IDecoration, IDisposable, ILink, IMarker, Terminal } from "@xterm/xterm";
import { workflowSettings } from "@/platform/workflowSettings";
import { findGroupedLink } from "./groupedLinks";
import { findTerminalLinks, findUrlLinks, type TerminalLink } from "./links";

export const LINK_DECORATION_CLASS = "openidea-terminal-link";

/**
 * Maps a UTF-16 string offset within `line.translateToString()` to a 0-based
 * buffer column, accounting for width-2 CJK glyphs, width-0 trailing spacer
 * cells, and astral surrogate pairs.
 */
function stringOffsetToCol(line: IBufferLine | undefined, targetOffset: number): number {
  if (!line || targetOffset <= 0) return 0;
  let strPos = 0;
  let col = 0;
  const len = line.length;
  while (col < len && strPos < targetOffset) {
    const cell = line.getCell(col);
    if (!cell) break;
    const width = cell.getWidth();
    if (width === 0) {
      col++;
      continue;
    }
    const chars = cell.getChars();
    strPos += chars ? chars.length : 1;
    col += width;
  }
  return col;
}

/** 0-based cell columns `[start, end)` of `link` (string offsets) in `line`; wide CJK glyphs take two cells. */
export function linkCells(
  line: IBufferLine,
  link: Pick<TerminalLink, "start" | "end">,
): { start: number; end: number } {
  return { start: stringOffsetToCol(line, link.start), end: stringOffsetToCol(line, link.end) };
}

const enabled = () => workflowSettings().terminal.highlightHyperlinks;
const highlighted = (term: Terminal) => enabled() && term.buffer.active.type === "normal";

/** Rows a soft-wrapped line is followed over in each direction (a long minified line stays cheap). */
const MAX_WRAPPED_ROWS = 64;

/** Cells `[start, end)` a link covers on one buffer row (0-based). */
interface LinkSegment {
  row: number;
  start: number;
  end: number;
}

/** A link found in a soft-wrapped line, with the cells it covers on each of its rows. */
interface WrappedLink {
  link: TerminalLink;
  segments: LinkSegment[];
}

interface WrappedLine {
  first: number;
  rows: { row: number; line: IBufferLine; offset: number; length: number }[];
  text: string;
}

/** The soft-wrapped line holding buffer row `y`: its rows joined, as the program printed them. */
function wrappedLine(buf: IBuffer, y: number): WrappedLine | null {
  if (!buf.getLine(y)) return null;
  let first = y;
  while (first > 0 && y - first < MAX_WRAPPED_ROWS && buf.getLine(first)?.isWrapped) first--;
  const rows: WrappedLine["rows"] = [];
  let text = "";
  for (let row = first; row - y <= MAX_WRAPPED_ROWS; row++) {
    const line = buf.getLine(row);
    if (!line || (row > first && !line.isWrapped)) break;
    // A row that continues on the next keeps its trailing cells: they are part of the text.
    const part = line.translateToString(!buf.getLine(row + 1)?.isWrapped);
    rows.push({ row, line, offset: text.length, length: part.length });
    text += part;
  }
  return { first, rows, text };
}

function linksOf(wrapped: WrappedLine, links: readonly TerminalLink[]): WrappedLink[] {
  return links
    .map((link) => ({
      link,
      segments: wrapped.rows.flatMap(({ row, line, offset, length }): LinkSegment[] => {
        const from = Math.max(link.start, offset);
        const to = Math.min(link.end, offset + length);
        if (from >= to) return [];
        const cells = linkCells(line, { start: from - offset, end: to - offset });
        return cells.end > cells.start ? [{ row, ...cells }] : [];
      }),
    }))
    .filter((l) => l.segments.length > 0);
}

/** The location at the start of `wrapped`, a row of results grouped under their file. */
function groupedLink(buf: IBuffer, wrapped: WrappedLine): TerminalLink | null {
  let row = wrapped.first;
  // Cut by MAX_WRAPPED_ROWS: its start is further up.
  if (buf.getLine(row)?.isWrapped) return null;
  return findGroupedLink(wrapped.text, () => {
    if (row === 0) return null;
    do row--;
    while (row > 0 && buf.getLine(row)?.isWrapped);
    // The scrollback has dropped the start of its first line.
    if (buf.getLine(row)?.isWrapped) return null;
    return wrappedLine(buf, row)?.text ?? null;
  });
}

/** Whether the cell at `col` of buffer row `y` (0-based) is in such a location. */
export function isGroupedLinkCell(buf: IBuffer, y: number, col: number): boolean {
  const wrapped = wrappedLine(buf, y);
  const link = wrapped && groupedLink(buf, wrapped);
  if (!link) return false;
  return linksOf(wrapped, [link])[0]?.segments.some((s) => s.row === y && col >= s.start && col < s.end) ?? false;
}

/**
 * Links of the soft-wrapped line holding buffer row `y` (0-based) that cover a cell of that row:
 * a URL the terminal wrapped onto the next row is one link, not its first row's part.
 */
function wrappedLinksAt(buf: IBuffer, y: number): WrappedLink[] {
  const wrapped = wrappedLine(buf, y);
  if (!wrapped) return [];
  const links = findTerminalLinks(wrapped.text);
  const grouped = groupedLink(buf, wrapped);
  if (grouped && !links.some((l) => l.start < grouped.end)) links.unshift(grouped);
  return linksOf(wrapped, links).filter((l) => l.segments.some((s) => s.row === y));
}

/** The xterm link for `found`, for a link provider: its range runs over every row it covers. */
function xtermLink(term: Terminal, found: WrappedLink, activate: (event: MouseEvent) => void): ILink {
  const first = found.segments[0]!;
  const last = found.segments[found.segments.length - 1]!;
  const { link } = found;
  return {
    text: link.text,
    range: { start: { x: first.start + 1, y: first.row + 1 }, end: { x: last.end, y: last.row + 1 } },
    // A highlighted URL is already underlined; a second hover underline would sit just above it.
    decorations: { underline: link.kind !== "url" || !highlighted(term), pointerCursor: true },
    activate,
  };
}

/** The xterm links on buffer row `y` (1-based, as a link provider asks), or undefined when it has none. */
export function xtermLinksAt(
  term: Terminal,
  y: number,
  activate: (link: TerminalLink, event: MouseEvent) => void,
): ILink[] | undefined {
  const found = wrappedLinksAt(term.buffer.active, y - 1);
  if (!found.length) return undefined;
  return found.map((l) => xtermLink(term, l, (event) => activate(l.link, event)));
}

export interface LinkHighlightController extends IDisposable {
  /** Drops every decoration and redraws, e.g. after a theme or setting change. */
  refresh(): void;
  /** Runs the pending viewport pass now. */
  update(): void;
}

interface Entry {
  marker: IMarker;
  decoration: IDecoration;
  start: number;
  end: number;
}

export function installLinkHighlights(term: Terminal, color: () => string): LinkHighlightController {
  const entries = new Set<Entry>();
  let rafId = 0;
  let disposed = false;

  const drop = (e: Entry) => {
    entries.delete(e);
    e.decoration.dispose();
    e.marker.dispose();
  };
  const clear = () => entries.forEach(drop);

  const update = () => {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    if (disposed) return;
    if (!highlighted(term)) return clear();
    const buf = term.buffer.active;
    const top = buf.viewportY;
    const bottom = top + term.rows;
    const byLine = new Map<number, Entry[]>();
    for (const e of entries) {
      const y = e.marker.line;
      if (e.marker.isDisposed || y < top - term.rows || y >= bottom + term.rows) drop(e);
      else byLine.set(y, [...(byLine.get(y) ?? []), e]);
    }
    let fg: string | undefined;
    // URLs per soft-wrapped line, found once for all of its visible rows.
    const urls = new Map<number, WrappedLink[]>();
    for (let y = top; y < bottom; y++) {
      const wrapped = wrappedLine(buf, y);
      let found = wrapped ? urls.get(wrapped.first) : undefined;
      if (wrapped && !found) {
        found = linksOf(wrapped, findUrlLinks(wrapped.text));
        urls.set(wrapped.first, found);
      }
      const want = (found ?? []).flatMap((l) => l.segments.filter((s) => s.row === y));
      const have = byLine.get(y) ?? [];
      if (have.length === want.length && have.every((e, i) => e.start === want[i]!.start && e.end === want[i]!.end))
        continue;
      have.forEach(drop);
      for (const { start, end } of want) {
        const marker = term.registerMarker(y - (buf.baseY + buf.cursorY));
        if (!marker) continue;
        fg ??= color();
        const decoration = term.registerDecoration({ marker, x: start, width: end - start, foregroundColor: fg });
        if (!decoration) {
          marker.dispose();
          continue;
        }
        decoration.onRender((el) => el.classList.add(LINK_DECORATION_CLASS));
        entries.add({ marker, decoration, start, end });
      }
    }
  };

  const schedule = () => {
    if (!rafId && !disposed) rafId = requestAnimationFrame(update);
  };
  const subs = [term.onRender(schedule), term.onScroll(schedule), term.buffer.onBufferChange(schedule)];

  return {
    refresh() {
      clear();
      schedule();
    },
    update,
    dispose() {
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      subs.forEach((s) => s.dispose());
      clear();
    },
  };
}
