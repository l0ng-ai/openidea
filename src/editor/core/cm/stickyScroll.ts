/**
 * Sticky scroll: the header lines of the scopes enclosing the first visible
 * line stay pinned at the top (IDEA 2023+ / VS Code). Scopes come from the
 * backend folding ranges, or from the syntax tree when there are none.
 * Clicking a sticky line scrolls to it, the caret where it was clicked.
 *
 * The browser scrolls ahead of scripts, so a row placed after each scroll event trails the
 * text. Rows are `position: sticky` in a box as tall as their scope instead, prepared shortly
 * before they stick: the browser holds them, and pushes them out at the end of the scope.
 * With rainbow brackets on, its brackets keep their colours from the editor.
 */
import { EditorSelection, Facet, type EditorState, type Extension, type Text as DocText } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { foldNodeProp, syntaxTree } from "@codemirror/language";
import { backendFolds, type BackendFold } from "./folding";
import { LINE_INSET } from "./lineInset";
import { bracketScanner } from "./rainbowBrackets";
import {
  MAX_PREVIEW_LINE_LENGTH,
  previewHighlightSets,
  renderLineContent,
  samePreviewHighlightSets,
} from "./renderLineContent";
import { editorLineNumber, relativeLineNumberMode } from "./relativeLineNumbers";

const MAX_STICKY_LINES = 20;

/** Maximum number of sticky lines (Settings › Editor › Code Editing). */
export const stickyMaxLines = Facet.define<number, number>({
  combine: (v) => (v.length ? Math.max(1, Math.min(MAX_STICKY_LINES, v[0]!)) : 5),
});

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

const BODY_NODE_RE = /Body|Block|ClassBody|Object|Array/;
const HEADER_OWNER_RE =
  /Declaration|Definition|Method|Function|Arrow|Lambda|Initializer|Clause|Statement|Expression|Impl|Struct|Trait|Enum|Interface|Class|Record|Module|Namespace/;
const CONTAINER_NODE_RE =
  /(?:Program|CompilationUnit|SourceFile|Script|ClassBody|Block|ObjectExpression|ArrayExpression|ArgumentList|SwitchBody)$/;
const CONTINUATION_CLAUSE_RE =
  /\b(?:class|interface|enum|record|struct|trait|impl|implements|extends|permits|throws|where|fn|func|function|fun|def)\b/;
const LEADING_CLAUSE_RE = /^(?:implements|extends|permits|throws|where)\b/;
const MAX_HEADER_SCAN_LINES = 20;

function stripTrailingComment(text: string): string {
  return text
    .replace(/\/\/.*$/, "")
    .replace(/\/\*[\s\S]*?\*\/\s*$/, "")
    .trim();
}

function declarationHeaderPos(node: SyntaxNode): number {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (/Annotation|Decorator|Comment/.test(child.type.name)) continue;
    if (child.type.name === "Modifiers") {
      const inner = declarationHeaderPos(child);
      if (inner !== -1) return inner;
      continue;
    }
    return child.from;
  }
  return node.type.name === "Modifiers" ? -1 : node.from;
}

function astHeaderLine(state: EditorState, pos: number): number | null {
  const tree = syntaxTree(state);
  if (tree.length < pos) return null;
  const doc = state.doc;
  const baseLine = doc.lineAt(pos).number;
  const side = doc.sliceString(pos, pos + 1) === "{" ? 1 : -1;
  for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
    const isBody = Boolean(node.type.prop(foldNodeProp)) || BODY_NODE_RE.test(node.type.name);
    if (!isBody) continue;
    if (doc.lineAt(node.from).number !== baseLine) break;
    const prev = node.prevSibling;
    if (prev && (prev.type.name === "else" || prev.type.name === "finally")) {
      return doc.lineAt(prev.from).number;
    }
    const parent = node.parent;
    if (parent && HEADER_OWNER_RE.test(parent.type.name) && !CONTAINER_NODE_RE.test(parent.type.name)) {
      return doc.lineAt(declarationHeaderPos(parent)).number;
    }
    return baseLine;
  }
  // If `pos` was already moved onto the line before `{` (Allman folds), walk up from the signature end.
  for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
    if (Boolean(node.type.prop(foldNodeProp)) || BODY_NODE_RE.test(node.type.name)) break;
    if (HEADER_OWNER_RE.test(node.type.name) && !CONTAINER_NODE_RE.test(node.type.name)) {
      return doc.lineAt(declarationHeaderPos(node)).number;
    }
  }
  return null;
}

function parenDelta(text: string): number {
  let delta = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") delta++;
    else if (ch === ")") delta--;
  }
  return delta;
}

function isHeaderCommaChain(state: EditorState, startLine: number, limitLine: number): boolean {
  for (let n = startLine; n >= limitLine; n--) {
    const code = stripTrailingComment(state.doc.line(n).text);
    if (!code || /[;{}]$/.test(code) || /\*\/$/.test(code) || /^(\/\/|\/\*|\*|#|--|@)/.test(code)) return false;
    if (CONTINUATION_CLAUSE_RE.test(code)) return true;
    if (!code.endsWith(",")) return false;
  }
  return false;
}

function textHeaderLine(state: EditorState, baseLine: number): number {
  const doc = state.doc;
  const limit = Math.max(1, baseLine - MAX_HEADER_SCAN_LINES);
  let cur = baseLine;
  let code = stripTrailingComment(doc.line(cur).text);
  let balance = parenDelta(code);
  while (cur > limit) {
    const prevCode = stripTrailingComment(doc.line(cur - 1).text);
    if (balance < 0) {
      if (/[;{}]$/.test(prevCode)) break;
      cur--;
      code = prevCode;
      balance += parenDelta(code);
      continue;
    }
    if (!prevCode || /[;{}]$/.test(prevCode) || /\*\/$/.test(prevCode) || /^(\/\/|\/\*|\*|#|--|@)/.test(prevCode)) {
      break;
    }
    if (code === "{" && !/[;{},:]$/.test(prevCode)) {
      cur--;
      code = prevCode;
      balance += parenDelta(code);
      continue;
    }
    if (
      parenDelta(prevCode) > 0 ||
      /\b(?:implements|extends|permits|throws|where)$/.test(prevCode) ||
      /->$/.test(prevCode) ||
      (LEADING_CLAUSE_RE.test(code) && !/[;{},:]$/.test(prevCode)) ||
      (prevCode.endsWith(",") && (LEADING_CLAUSE_RE.test(code) || isHeaderCommaChain(state, cur - 1, limit)))
    ) {
      cur--;
      code = prevCode;
      balance += parenDelta(code);
      continue;
    }
    break;
  }
  return cur;
}

export function stickyHeaderLine(state: EditorState, pos: number, custom = false): number {
  const baseLine = state.doc.lineAt(pos).number;
  if (custom) return baseLine;
  const fromAst = astHeaderLine(state, pos);
  if (fromAst !== null) return fromAst;
  return textHeaderLine(state, baseLine);
}

interface Scope {
  /** 1-based line of the header. */
  header: number;
  /** 1-based last line the scope encloses. */
  last: number;
}

/** Header lines looked up per document and syntax tree, reused across calls on the same state. */
const headersByState = new WeakMap<DocText, WeakMap<object, Map<string, number>>>();

function headersFor(state: EditorState): Map<string, number> {
  const doc = state.doc;
  let byTree = headersByState.get(doc);
  if (!byTree) {
    byTree = new WeakMap<object, Map<string, number>>();
    headersByState.set(doc, byTree);
  }
  const tree = syntaxTree(state);
  let headers = byTree.get(tree);
  if (!headers) {
    headers = new Map<string, number>();
    byTree.set(tree, headers);
  }
  return headers;
}

function headerLine(state: EditorState, headers: Map<string, number>, pos: number, custom = false): number {
  const key = `${custom ? 1 : 0}:${pos}`;
  let header = headers.get(key);
  if (header === undefined) {
    header = stickyHeaderLine(state, pos, custom);
    headers.set(key, header);
  }
  return header;
}

/** Region folds sorted by start, with a segment tree of their greatest end for containment queries. */
interface RegionIndex {
  folds: BackendFold[];
  from: number[];
  size: number;
  maxTo: Float64Array;
}

const regionIndexes = new WeakMap<BackendFold[], RegionIndex | null>();

/** Index of `folds`' region folds, or null when the array is unsorted or holds invalid offsets. */
function regionIndexOf(folds: BackendFold[]): RegionIndex | null {
  let index = regionIndexes.get(folds);
  if (index !== undefined) return index;
  const regions: BackendFold[] = [];
  let prevFrom = -Infinity;
  for (const f of folds) {
    if (!Number.isFinite(f.from) || f.from < prevFrom || f.from < 0 || !Number.isFinite(f.to) || f.to < 0) {
      regionIndexes.set(folds, null);
      return null;
    }
    prevFrom = f.from;
    if (f.kind === "region") regions.push(f);
  }
  regions.sort((a, b) => a.from - b.from || a.to - b.to);
  let size = 1;
  while (size < regions.length) size <<= 1;
  const maxTo = new Float64Array(size * 2).fill(-Infinity);
  for (let i = 0; i < regions.length; i++) maxTo[size + i] = regions[i]!.to;
  for (let i = size - 1; i > 0; i--) maxTo[i] = Math.max(maxTo[i * 2]!, maxTo[i * 2 + 1]!);
  index = { folds: regions, from: regions.map((f) => f.from), size, maxTo };
  regionIndexes.set(folds, index);
  return index;
}

/** Region folds containing `linePos` (start before it, end at or after it). */
function regionsContaining(index: RegionIndex, linePos: number): BackendFold[] {
  const { folds, from, size, maxTo } = index;
  let lo = 0;
  let hi = from.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (from[mid]! < linePos) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return [];
  const out: BackendFold[] = [];
  const stack: number[] = [];
  for (let l = size, r = size + lo; l < r; l >>= 1, r >>= 1) {
    if (l & 1) {
      if (maxTo[l]! >= linePos) stack.push(l);
      l++;
    }
    if (r & 1) {
      r--;
      if (maxTo[r]! >= linePos) stack.push(r);
    }
  }
  while (stack.length) {
    const node = stack.pop()!;
    if (node >= size) {
      const fold = folds[node - size];
      if (fold) out.push(fold);
      continue;
    }
    const left = node * 2;
    const right = left + 1;
    if (maxTo[left]! >= linePos) stack.push(left);
    if (maxTo[right]! >= linePos) stack.push(right);
  }
  return out;
}

/** Scopes that contain `lineNo` and start above it, outermost first. */
function enclosingScopes(state: EditorState, lineNo: number, headers?: Map<string, number>): Scope[] {
  const doc = state.doc;
  if (lineNo < 1 || lineNo > doc.lines) return [];
  const memo = headers ?? headersFor(state);
  const linePos = doc.line(lineNo).from;
  const scopes = new Map<number, number>();
  const add = (header: number, last: number) => {
    if (header < lineNo) scopes.set(header, Math.max(last, scopes.get(header) ?? 0));
  };
  const folds = state.field(backendFolds, false);
  if (folds?.length) {
    const index = regionIndexOf(folds);
    if (index) {
      for (const f of regionsContaining(index, linePos)) {
        const last = doc.lineAt(Math.min(f.to, doc.length)).number;
        add(headerLine(state, memo, f.from, Boolean(f.custom)), last);
      }
    } else {
      for (const f of folds) {
        if (f.from >= linePos) break;
        if (f.kind !== "region") continue;
        if (f.to >= linePos) {
          const last = doc.lineAt(Math.min(f.to, doc.length)).number;
          add(headerLine(state, memo, f.from, Boolean(f.custom)), last);
        }
      }
    }
  } else {
    const tree = syntaxTree(state);
    for (let node: SyntaxNode | null = tree.resolveInner(linePos, 1); node; node = node.parent) {
      if (!node.type.prop(foldNodeProp) && !BODY_NODE_RE.test(node.type.name)) continue;
      const end = doc.lineAt(node.to).number;
      if (end > lineNo) add(headerLine(state, memo, node.from), end - 1);
    }
  }
  return [...scopes]
    .map(([header, last]) => ({ header, last }))
    .sort((a, b) => a.header - b.header)
    .slice(-state.facet(stickyMaxLines));
}

/** 1-based header line numbers of scopes that contain `lineNo` and start above it. */
export function enclosingHeaders(state: EditorState, lineNo: number): number[] {
  return enclosingScopes(state, lineNo).map((scope) => scope.header);
}

/** Character offset in a rendered sticky line closest to `clientX`. */
export function offsetAtX(inner: HTMLElement, clientX: number): number {
  const range = document.createRange();
  let offset = 0;
  const walker = document.createTreeWalker(inner, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    for (let i = 0; i < node.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      if (clientX < r.left + r.width / 2) return offset + i;
    }
    offset += node.length;
  }
  return offset;
}

/** Selected portions of a sticky line, preserving gaps between selection ranges. */
export function selectedSpans(
  ranges: readonly { from: number; to: number }[],
  from: number,
  to: number,
): { start: number; end: number; pastEnd: boolean }[] {
  const spans: { start: number; end: number; pastEnd: boolean }[] = [];
  for (const r of ranges) {
    if (r.from === r.to || r.to < from || r.from > to || (r.to === from && r.from < from)) continue;
    const start = Math.max(r.from, from) - from;
    const end = Math.min(r.to, to) - from;
    const pastEnd = r.to > to;
    if (end !== start || pastEnd) spans.push({ start, end, pastEnd });
  }
  return spans;
}

/** Client x of the start of character `offset` in a rendered sticky line (its end past the last character). */
function xAtOffset(inner: HTMLElement, offset: number): number {
  const range = document.createRange();
  const walker = document.createTreeWalker(inner, NodeFilter.SHOW_TEXT);
  let last: Text | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (offset < node.length) {
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      return range.getBoundingClientRect().left;
    }
    offset -= node.length;
    last = node;
  }
  if (!last) return inner.getBoundingClientRect().left + parseFloat(inner.style.paddingLeft || "0");
  range.selectNodeContents(last);
  return range.getBoundingClientRect().right;
}

export function readEditorTopLayout(view: EditorView) {
  const scroller = view.scrollDOM;
  const viewport = scroller.getBoundingClientRect();
  const gutters = view.dom.querySelector(".cm-gutters")?.getBoundingClientRect();
  const numbers = view.dom.querySelector(".cm-lineNumbers")?.getBoundingClientRect();
  const overview = view.dom.querySelector(".cm-openidea-overview")?.getBoundingClientRect();
  const width = scroller.clientWidth;
  return {
    viewport,
    top: scroller.offsetTop,
    left: scroller.offsetLeft,
    width,
    rightInset: overview?.width ? Math.max(0, width - (overview.left - viewport.left) / view.scaleX) : 0,
    gutterWidth: (gutters?.width ?? 0) / view.scaleX,
    numberWidth: (numbers?.width ?? 0) / view.scaleX,
    // Gutters left of the line numbers (e.g. VCS annotations) shift the number column.
    numberLeft: gutters && numbers ? Math.max(0, (numbers.left - gutters.left) / view.scaleX) : 0,
  };
}

/** How long before a header sticks its row is prepared: longer than scripts trail the scrolling. */
const LEAD_MS = 80;
/** Without a scroll event for this long the view rests, and only rows that stick are kept. */
const REST_MS = 150;

interface StickyRow extends Scope {
  /** Rows above it. */
  depth: number;
  /** Its scope in the scroller's coordinates. */
  top: number;
  height: number;
}

/**
 * The rows to have in place with the document scrolled to `top`: those that stick there, those
 * a scope's end is pushing out, and those that stick within the next `ahead` pixels (negative
 * when scrolling up). `scopesAt(offset)` gives the scopes sticking at a scroll offset.
 */
export function rowsAround<T extends { header: number; bottom: number }>(
  scopesAt: (offset: number) => T[],
  top: number,
  lineHeight: number,
  ahead: number,
): { row: T; depth: number }[] {
  const rows = new Map<number, { row: T; depth: number }>();
  const add = (row: T, depth: number) => {
    if (!rows.has(row.header)) rows.set(row.header, { row, depth });
  };
  scopesAt(top).forEach(add);
  scopesAt(top - lineHeight).forEach((row, depth) => {
    if (row.bottom > top + depth * lineHeight) add(row, depth);
  });
  for (let moved = 0; moved < Math.abs(ahead);) {
    moved = Math.min(moved + lineHeight, Math.abs(ahead));
    scopesAt(top + Math.sign(ahead) * moved).forEach(add);
  }
  return [...rows.values()].sort((a, b) => a.depth - b.depth || a.row.header - b.row.header);
}

interface RenderedRow {
  box: HTMLElement;
  dom: HTMLElement;
  text: string;
  number: string | undefined;
  depth: number;
}

function createRow(): Pick<RenderedRow, "box" | "dom"> {
  const box = document.createElement("div");
  box.className = "cm-openidea-stickyScope";
  const dom = document.createElement("div");
  dom.className = "cm-openidea-sticky";
  box.appendChild(dom);
  return { box, dom };
}

class StickyScroll {
  dom: HTMLElement;
  /** Header lines that stick now. */
  lines: readonly number[] = [];
  private rendered = new Map<number, RenderedRow>();
  /**
   * Syntax tree the rows were rendered from (re-render when it changes), and the document while
   * bracket colours are on (an edit above may change their depth), and the semantic marks
   * painted over the syntax colours.
   */
  private renderedFrom: {
    tree: unknown;
    doc: unknown;
    scanner: unknown;
    highlights: readonly unknown[];
    gutterWidth: number;
    numberWidth: number;
    numberLeft: number;
  } | null = null;
  private scheduled = false;
  private selectionDirty = true;
  private scrollLeft = 0;
  private scrollTop = 0;
  private scrolledAt = 0;
  /** Pixels the view moves in `LEAD_MS` at its present speed. */
  private ahead = 0;
  private rest: ReturnType<typeof setTimeout> | undefined;

  constructor(private view: EditorView) {
    this.dom = document.createElement("div");
    this.dom.className = "cm-openidea-stickyLayer";
    this.dom.setAttribute("aria-hidden", "true");
    this.dom.addEventListener("mousedown", this.onMouseDown);
    view.scrollDOM.appendChild(this.dom);
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.docChanged || u.selectionSet || u.geometryChanged) this.selectionDirty = true;
    const full =
      u.docChanged ||
      u.focusChanged ||
      u.viewportChanged ||
      u.geometryChanged ||
      u.transactions.some((tr) => tr.reconfigured || tr.scrollIntoView || tr.effects.length > 0) ||
      syntaxTree(u.startState) !== syntaxTree(u.state) ||
      u.startState.field(backendFolds, false) !== u.state.field(backendFolds, false) ||
      !samePreviewHighlightSets(previewHighlightSets(u.startState), previewHighlightSets(u.state));
    if (full) return this.schedule();
    if (!u.selectionSet) return;
    // Row numbers show the distance from the caret in relative and hybrid modes.
    if (relativeLineNumberMode(u.state) !== null) return this.schedule();
    // A pending read/write paints the selection marked dirty.
    if (this.scheduled) return;
    this.selectionDirty = false;
    this.paintSelection();
  }

  private onScroll = () => {
    const { scrollTop, clientHeight } = this.view.scrollDOM;
    const now = performance.now();
    // The first event after a rest says nothing about the speed: take one 60 Hz frame.
    const elapsed = now - this.scrolledAt < REST_MS ? Math.max(1, now - this.scrolledAt) : 1000 / 60;
    const ahead = ((scrollTop - this.scrollTop) / elapsed) * LEAD_MS;
    this.ahead = Math.max(-clientHeight, Math.min(clientHeight, ahead));
    this.scrollTop = scrollTop;
    this.scrolledAt = now;
    clearTimeout(this.rest);
    this.rest = setTimeout(() => {
      this.ahead = 0;
      this.schedule();
    }, REST_MS);
    this.schedule();
  };

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    this.view.requestMeasure({
      key: this,
      read: (view) => {
        this.scheduled = false;
        const layout = readEditorTopLayout(view);
        const { scrollTop, scrollLeft } = view.scrollDOM;
        const docTop = view.contentDOM.offsetTop + view.documentPadding.top;
        const top = scrollTop - docTop;
        const width = Math.max(layout.width, layout.gutterWidth + view.contentDOM.offsetWidth);
        if (top <= 0 && this.ahead <= 0) return { lines: [], rows: [], layout, width, scrollLeft: 0, scrollTop };
        const lh = view.defaultLineHeight;
        const scopes = new Map<number, (Scope & { bottom: number })[]>();
        const headers = headersFor(view.state);
        const scopesOf = (lineNo: number) => {
          let found = scopes.get(lineNo);
          if (!found) {
            found = enclosingScopes(view.state, lineNo, headers).map((scope) => ({
              ...scope,
              bottom: view.lineBlockAt(view.state.doc.line(scope.last).from).bottom,
            }));
            scopes.set(lineNo, found);
          }
          return found;
        };
        // n sticky rows cover the first n visible lines; they show the n outermost
        // headers of the first line below them, as long as it has that many.
        const scopesAt = (offset: number) => {
          let sticking: (Scope & { bottom: number })[] = [];
          if (offset <= 0) return sticking;
          for (let n = 1; n <= view.state.facet(stickyMaxLines); n++) {
            const block = view.lineBlockAtHeight(Math.min(offset + n * lh + 1, view.contentHeight - 1));
            const enclosing = scopesOf(view.state.doc.lineAt(block.from).number);
            if (enclosing.length < n) break;
            sticking = enclosing.slice(0, n);
          }
          return sticking;
        };
        const rows = rowsAround(scopesAt, top, lh, this.ahead).map(({ row, depth }): StickyRow => {
          const start = view.lineBlockAt(view.state.doc.line(row.header).from).top;
          return { ...row, depth, top: docTop + start, height: row.bottom - start };
        });
        return { lines: scopesAt(top).map((scope) => scope.header), rows, layout, width, scrollLeft, scrollTop };
      },
      write: ({ lines, rows, layout, width, scrollLeft, scrollTop }) => {
        const state = this.view.state;
        const lh = this.view.defaultLineHeight;
        const { gutterWidth, numberWidth, numberLeft } = layout;
        const scanner = bracketScanner(this.view);
        const from = {
          tree: syntaxTree(state),
          doc: scanner ? state.doc : null,
          scanner,
          highlights: previewHighlightSets(state),
          gutterWidth,
          numberWidth,
          numberLeft,
        };
        const prev = this.renderedFrom;
        const same =
          !!prev &&
          prev.tree === from.tree &&
          prev.doc === from.doc &&
          prev.scanner === scanner &&
          samePreviewHighlightSets(prev.highlights, from.highlights) &&
          prev.gutterWidth === gutterWidth &&
          prev.numberWidth === numberWidth &&
          prev.numberLeft === numberLeft;
        this.lines = lines;
        this.renderedFrom = from;
        if (this.dom.style.tabSize !== String(state.tabSize)) {
          this.dom.style.tabSize = String(state.tabSize);
          this.selectionDirty = true;
        }
        const old = this.rendered;
        this.rendered = new Map();
        // The border and shadow go under the lowest row in place, not under one still scrolling there.
        const edge = rows.findLast((row) => row.top <= scrollTop + row.depth * lh);
        let changed = false;
        for (const { header, depth, top, height } of rows) {
          if (header > state.doc.lines) continue;
          const text = state.doc.line(header).text;
          const number = numberWidth > 0 ? editorLineNumber(state, header) : undefined;
          let row = old.get(header);
          if (!row || !same || row.text !== text || row.number !== number) {
            const line = this.renderLine(header, number, scanner);
            row = { ...(row ?? createRow()), text, number, depth };
            // The syntax tree also changes as parsing goes on: a row that looks the same is not painted again.
            if (!row.dom.firstElementChild?.isEqualNode(line)) row.dom.replaceChildren(line);
            changed = true;
          }
          row.depth = depth;
          this.rendered.set(header, row);
          row.box.style.top = `${top}px`;
          row.box.style.height = `${height}px`;
          row.box.style.width = `${width}px`;
          // An outer row covers the inner one its scope's end pushes up.
          row.box.style.zIndex = String(MAX_STICKY_LINES - depth);
          row.dom.style.top = `${depth * lh}px`;
          row.dom.style.width = `${layout.width}px`;
          row.dom.style.paddingRight = `${layout.rightInset}px`;
          row.dom.toggleAttribute("data-edge", header === edge?.header);
        }
        // WebKitGTK paints a row put back into the document a frame late: leave those in place alone.
        const boxes = [...this.rendered.values()].map((row) => row.box);
        const keep = new Set<Element>(boxes);
        for (const child of [...this.dom.children]) if (!keep.has(child)) child.remove();
        let next = this.dom.firstElementChild;
        for (const box of boxes) {
          if (box === next) next = next.nextElementSibling;
          else this.dom.insertBefore(box, next);
        }
        if (changed || scrollLeft !== this.scrollLeft) {
          for (const inner of this.dom.querySelectorAll<HTMLElement>(".cm-openidea-stickyInner"))
            inner.style.transform = scrollLeft ? `translateX(${-scrollLeft}px)` : "";
          this.selectionDirty = true;
        }
        this.scrollLeft = scrollLeft;
        if (this.selectionDirty) {
          this.selectionDirty = false;
          this.paintSelection();
        }
      },
    });
  }

  private renderLine(header: number, number: string | undefined, scanner: ReturnType<typeof bracketScanner>) {
    const state = this.view.state;
    const { gutterWidth, numberWidth, numberLeft } = this.renderedFrom!;
    const row = document.createElement("div");
    row.className = "cm-openidea-stickyLine";
    row.dataset.line = String(header);
    if (gutterWidth > 0) {
      const gutter = document.createElement("span");
      gutter.className = "cm-openidea-stickyGutter";
      gutter.style.width = `${gutterWidth}px`;
      if (number !== undefined) {
        const num = document.createElement("span");
        num.className = "cm-openidea-stickyNumber";
        num.style.width = `${numberWidth}px`;
        num.style.marginLeft = `${numberLeft}px`;
        num.textContent = number;
        gutter.appendChild(num);
      }
      row.appendChild(gutter);
    }
    const text = document.createElement("span");
    text.className = "cm-openidea-stickyText";
    const inner = document.createElement("span");
    inner.className = "cm-openidea-stickyInner";
    inner.style.display = "inline-block";
    inner.style.paddingLeft = `${LINE_INSET}px`;
    const line = state.doc.line(header);
    renderLineContent(
      state,
      header,
      inner,
      scanner?.marks(state, line.from, line.from + Math.min(MAX_PREVIEW_LINE_LENGTH, line.length)),
      scanner?.colors,
    );
    text.appendChild(inner);
    row.appendChild(text);
    return row;
  }

  private paintSelection() {
    this.view.requestMeasure({
      key: this.paintSelection,
      read: () => {
        const state = this.view.state;
        return Array.from(this.dom.querySelectorAll<HTMLElement>(".cm-openidea-stickyLine"), (row) => {
          const text = row.querySelector<HTMLElement>(".cm-openidea-stickyText")!;
          const inner = text.querySelector<HTMLElement>(".cm-openidea-stickyInner")!;
          const line = state.doc.line(Math.min(Number(row.dataset.line), state.doc.lines));
          const spans = selectedSpans(state.selection.ranges, line.from, line.to);
          if (!spans.length) return { text, marks: [] };
          const box = text.getBoundingClientRect();
          const marks = spans.map((span) => {
            const left = Math.max(0, xAtOffset(inner, span.start) - box.left);
            const right = span.pastEnd ? box.width : Math.max(left, xAtOffset(inner, span.end) - box.left);
            return { left, width: right - left };
          });
          return { text, marks };
        });
      },
      write: (rows) => {
        for (const { text, marks } of rows) {
          for (const mark of text.querySelectorAll(".cm-openidea-stickySelection")) mark.remove();
          for (const { left, width } of marks) {
            const mark = document.createElement("span");
            mark.className = "cm-openidea-stickySelection";
            mark.style.left = `${left}px`;
            mark.style.width = `${width}px`;
            text.prepend(mark);
          }
        }
      },
    });
  }

  private onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const row = (e.target as HTMLElement).closest<HTMLElement>(".cm-openidea-stickyLine");
    if (!row?.dataset.line) return;
    e.preventDefault();
    // The line number of a sticky line is not a link (IDEA).
    const inner = (e.target as HTMLElement)
      .closest(".cm-openidea-stickyText")
      ?.querySelector<HTMLElement>(".cm-openidea-stickyInner");
    if (!inner) return;
    const state = this.view.state;
    const line = state.doc.line(Math.min(Number(row.dataset.line), state.doc.lines));
    const offset = offsetAtX(inner, e.clientX);
    const depth = this.rendered.get(Number(row.dataset.line))?.depth ?? 0;
    // The line takes the place of its sticky row, so the text stays under the pointer.
    this.view.dispatch({
      selection: EditorSelection.cursor(line.from + Math.min(offset, line.length)),
      effects: EditorView.scrollIntoView(line.from, {
        y: "start",
        yMargin: depth * this.view.defaultLineHeight,
      }),
      userEvent: "select.sticky",
    });
    this.view.focus();
  };

  destroy() {
    clearTimeout(this.rest);
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.dom.remove();
  }
}
/**
 * Room the sticky rows take above the caret's line once it sits right below them: they show its
 * enclosing headers. Scrolling the caret into view (search, vim `N`, Go to Line) keeps it out
 * from under them, as in IDEA.
 */
export function stickyTopMargin(view: EditorView): number {
  const caretBlock = view.lineBlockAt(view.state.selection.main.head);
  const line = view.state.doc.lineAt(caretBlock.from).number;
  const rows = Math.min(enclosingHeaders(view.state, line).length, view.state.facet(stickyMaxLines));
  return rows * view.defaultLineHeight;
}

/**
 * The editor's top scroll margin. CodeMirror also treats it as covered when placing tooltips, so
 * the caret's rows are reserved only while the caret sits above where they would stick (revealing
 * it then scrolls up and they appear); otherwise it is what sticks now. A caret deep in a method
 * at the top of the file must not hide the hovers of its first lines.
 */
export function stickyScrollMargin(caretTop: number, visibleTop: number, reserve: number, shown: number): number {
  return caretTop < visibleTop + reserve ? Math.max(reserve, shown) : shown;
}

const stickyScrollPlugin: ViewPlugin<StickyScroll> = ViewPlugin.fromClass(StickyScroll, {
  provide: () =>
    EditorView.scrollMargins.of((view) => {
      const caretTop = view.lineBlockAt(view.state.selection.main.head).top;
      // In document coordinates, like the caret's block.
      const visibleTop = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
      const shown = stickingLines(view).length * view.defaultLineHeight;
      return { top: stickyScrollMargin(caretTop, visibleTop, stickyTopMargin(view), shown) };
    }),
});

/** The header lines that stick to the top of the editor now. */
export function stickingLines(view: EditorView): readonly number[] {
  return view.plugin(stickyScrollPlugin)?.lines ?? [];
}

export const stickyScroll: Extension = stickyScrollPlugin;

export { renderLineContent as renderContextLine };
