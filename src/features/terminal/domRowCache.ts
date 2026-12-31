/**
 * Skips DOM work for terminal rows whose markup did not change.
 *
 * xterm's DOM renderer rebuilds every dirty row with `replaceChildren`, even when the
 * new spans are identical. Full-screen TUIs (Grok, Claude Code, htop…) redraw the whole
 * screen for each spinner tick, so WebKitGTK restyles, lays out and paints every row
 * several times a second while only one or two actually changed; the window then falls
 * behind on keystrokes. Rows are still built (cheap); only identical ones are left in place.
 *
 * Rows are also where wide icons get lifted over the next cell ([`ICON_SPAN_CLASS`]): a Nerd
 * Font icon is often drawn wider than one cell, and the DOM renderer paints the next span's
 * background over its right part (powerline prompts showed half icons).
 *
 * Box-drawing and block characters are stretched to the row's height ([`BOX_SPAN_CLASS`]): the DOM
 * renderer draws them as font glyphs, whose ink is often shorter than a row (always with line
 * spacing; block elements even without), so `┃` and `█` showed a gap between one row and the next.
 * xterm 6.1's WebGL renderer draws these itself; its DOM renderer does not.
 *
 * Remove the cache once xterm's DomRenderer does this itself (xterm 6.1.0 does not).
 */
import type { Terminal } from "@xterm/xterm";
import { createFontProbeCanvas } from "@/platform/fonts";

const MARKUP = Symbol("rowMarkup");

/**
 * Glyphs whose ink can extend past one cell even when their font advance equals the cell:
 * Nerd Font / Powerline Private Use Area icons plus Nerd Font's non-PUA patched symbols.
 */
const ICON = /[\u23FB-\u23FE\u2630\u2665\u26A1\u2B58\uE000-\uF8FF]|[\u{F0000}-\u{10FFFD}]/u;
/** Lifts a span holding an overhanging glyph over the next one, so the next cell's background doesn't cover it. */
export const ICON_SPAN_CLASS = "openidea-terminal-icon";

function overhangsCell(span: HTMLElement, maxSpacing: number): boolean {
  const { letterSpacing } = span.style;
  if (letterSpacing && Number.parseFloat(letterSpacing) < maxSpacing) return true;
  return ICON.test(span.textContent ?? "");
}

/** Box Drawing, Block Elements and Symbols for Legacy Computing: drawn to fill the whole cell. */
const BOX = /[\u2500-\u259F\u{1FB00}-\u{1FBFF}]+/gu;
/** A run of [`BOX`] characters inside a span, stretched to the row's height. */
export const BOX_SPAN_CLASS = "openidea-terminal-box";

/** How a glyph's ink is scaled about the row's middle, and moved first, to fill the row exactly. */
interface Fit {
  scale: number;
  shift: number;
}

/** Fits for lines (measured on `│`) and blocks (`█`); fonts draw blocks shorter than lines. */
let fits: { key: string; line?: Fit; block?: Fit } | undefined;

function fitOf(context: CanvasRenderingContext2D, sample: string, height: number): Fit | undefined {
  const m = context.measureText(sample);
  const ink = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
  if (!(ink > 0) || height <= ink + 0.01) return undefined;
  // CSS centres the font's ascent-to-descent box in the row; the ink may sit off that centre.
  const shift =
    (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent - (m.fontBoundingBoxAscent - m.fontBoundingBoxDescent)) / 2;
  return { scale: height / ink, shift };
}

function glyphFits(renderer: DomRenderer): { line?: Fit; block?: Fit } {
  const { fontFamily, fontSize, fontWeight } = renderer._optionsService.rawOptions;
  const height = renderer.dimensions.css.cell.height;
  const key = `${fontWeight}|${fontSize}|${fontFamily}|${height}`;
  if (fits?.key === key) return fits;
  fits = { key };
  if (!(height > 0) || !fontSize) return fits;
  const canvas = createFontProbeCanvas();
  const context = canvas.getContext("2d");
  if (context) {
    context.font = `${fontWeight ?? "normal"} ${fontSize}px ${fontFamily}`;
    fits.line = fitOf(context, "\u2502", height);
    fits.block = fitOf(context, "\u2588", height);
  }
  canvas.remove();
  return fits;
}

const isLine = (ch: string) => (ch.codePointAt(0) ?? 0) < 0x2580;

/** Wraps the box-drawing runs of `span` in spans stretched to the row, so they meet the rows around. */
function stretchBoxGlyphs(span: Element, line: Fit | undefined, block: Fit | undefined) {
  const text = span.firstChild;
  if (span.childNodes.length !== 1 || !(text instanceof Text)) return;
  const value = text.data;
  const parts: (string | Node)[] = [];
  let last = 0;
  let changed = false;
  for (const match of value.matchAll(BOX)) {
    if (match.index > last) parts.push(value.slice(last, match.index));
    last = match.index + match[0].length;
    // Split the run where lines and blocks meet: each has its own fit.
    for (const run of match[0].match(/[\u2500-\u257F]+|[^\u2500-\u257F]+/gu) ?? []) {
      const fit = isLine(run) ? line : block;
      if (!fit) {
        parts.push(run);
        continue;
      }
      const box = document.createElement("span");
      box.className = BOX_SPAN_CLASS;
      box.style.transform = `scaleY(${fit.scale.toFixed(4)}) translateY(${fit.shift.toFixed(2)}px)`;
      box.textContent = run;
      parts.push(box);
      changed = true;
    }
  }
  if (!changed) return;
  if (last < value.length) parts.push(value.slice(last));
  span.replaceChildren(...parts);
}

type RowElement = HTMLElement & { [MARKUP]?: string };

type BufferLine = unknown;

/** The parts of xterm 6's private DomRenderer this relies on. */
interface DomRenderer {
  _rowElements: RowElement[];
  _rowFactory: {
    defaultSpacing?: number;
    createRow(
      line: BufferLine,
      row: number,
      isCursorRow: boolean,
      cursorStyle: unknown,
      cursorInactiveStyle: unknown,
      cursorX: number,
      cursorBlink: unknown,
      isBlinkOn: boolean,
      cellWidth: number,
      widthCache: unknown,
      linkStart: number,
      linkEnd: number,
      blink: { hasBlinkingCells: boolean },
    ): HTMLElement[];
  };
  _bufferService: {
    cols: number;
    buffer: { x: number; y: number; ybase: number; ydisp: number; lines: { get(i: number): BufferLine | undefined } };
  };
  _coreService: { decPrivateModes: { cursorBlink?: boolean; cursorStyle?: unknown } };
  _optionsService: {
    rawOptions: {
      cursorBlink?: boolean;
      cursorStyle?: unknown;
      cursorInactiveStyle?: unknown;
      fontFamily?: string;
      fontSize?: number;
      fontWeight?: string | number;
    };
  };
  dimensions: { css: { cell: { width: number; height: number } } };
  _widthCache: unknown;
  _textBlinkStateManager: { isBlinkOn: boolean };
  _setRowBlinkState(row: number, blinking: boolean): void;
  _updateTextBlinkState(): void;
  renderRows(start: number, end: number): void;
  clear(): void;
  _setCellUnderline(...args: unknown[]): void;
}

const installed = new WeakSet<object>();

function forget(renderer: DomRenderer) {
  for (const row of renderer._rowElements) row[MARKUP] = undefined;
}

/** True when `proto` still looks like the xterm 6.1 renderer this was written against. */
function supported(proto: Partial<DomRenderer>): proto is DomRenderer {
  const { renderRows, clear, _setCellUnderline } = proto;
  if (typeof renderRows !== "function" || typeof clear !== "function" || typeof _setCellUnderline !== "function") {
    return false;
  }
  const source = Function.prototype.toString.call(renderRows);
  return (
    source.includes("_rowFactory.createRow(") &&
    source.includes("replaceChildren(") &&
    source.includes("_setRowBlinkState(")
  );
}

/** Renders `start..end` like xterm's own `renderRows`, leaving unchanged rows alone. */
function renderRows(this: DomRenderer, start: number, end: number) {
  const buffer = this._bufferService.buffer;
  const cursorY = buffer.ybase + buffer.y;
  const cursorX = Math.min(buffer.x, this._bufferService.cols - 1);
  const modes = this._coreService.decPrivateModes;
  const options = this._optionsService.rawOptions;
  const cursorBlink = modes.cursorBlink ?? options.cursorBlink;
  const cursorStyle = modes.cursorStyle ?? options.cursorStyle;
  const maxSpacing = Math.min(0, this._rowFactory.defaultSpacing ?? 0) - 0.5;
  const { line: lineFit, block: blockFit } = glyphFits(this);
  const blink = { hasBlinkingCells: false };
  for (let y = start; y <= end; y++) {
    const row = y + buffer.ydisp;
    const element = this._rowElements[y];
    if (!element) continue;
    const line = buffer.lines.get(row);
    if (!line) {
      // xterm blanks a row whose line the buffer dropped (scrollback trim, resize).
      element.replaceChildren();
      this._setRowBlinkState(y, false);
      continue;
    }
    const spans = this._rowFactory.createRow(
      line,
      row,
      row === cursorY,
      cursorStyle,
      options.cursorInactiveStyle,
      cursorX,
      cursorBlink,
      this._textBlinkStateManager.isBlinkOn,
      this.dimensions.css.cell.width,
      this._widthCache,
      -1,
      -1,
      blink,
    );
    this._setRowBlinkState(y, blink.hasBlinkingCells);
    let markup = "";
    for (const span of spans) {
      if (overhangsCell(span, maxSpacing)) span.classList.add(ICON_SPAN_CLASS);
      if (lineFit || blockFit) stretchBoxGlyphs(span, lineFit, blockFit);
      markup += span.outerHTML;
    }
    if (element[MARKUP] === markup) continue;
    element[MARKUP] = markup;
    element.replaceChildren(...spans);
  }
  this._updateTextBlinkState();
}

/**
 * Installs the row cache on the renderer `term` uses. Idempotent; a no-op for the WebGL
 * or canvas renderers, before `open()`, and on an xterm whose internals have changed.
 */
export function installDomRowCache(term: Terminal) {
  const renderer = (term as unknown as { _core?: { _renderService?: { _renderer?: { value?: object } } } })._core
    ?._renderService?._renderer?.value;
  if (!renderer) return;
  const proto = Object.getPrototypeOf(renderer) as Partial<DomRenderer>;
  if (installed.has(proto) || !supported(proto)) return;
  installed.add(proto);
  const { clear, _setCellUnderline } = proto;
  proto.renderRows = renderRows;
  // Both rebuild rows without going through renderRows.
  proto.clear = function (this: DomRenderer) {
    forget(this);
    clear.call(this);
  };
  proto._setCellUnderline = function (this: DomRenderer, ...args: unknown[]) {
    forget(this);
    _setCellUnderline.apply(this, args);
    const maxSpacing = Math.min(0, this._rowFactory.defaultSpacing ?? 0) - 0.5;
    const { line: lineFit, block: blockFit } = glyphFits(this);
    for (const row of this._rowElements) {
      for (const child of row.children) {
        if (overhangsCell(child as HTMLElement, maxSpacing)) child.classList.add(ICON_SPAN_CLASS);
        if (lineFit || blockFit) stretchBoxGlyphs(child, lineFit, blockFit);
      }
    }
  };
}
