/**
 * Sticky scroll: the header lines of the scopes enclosing the first visible
 * line stay pinned at the top (IDEA 2023+ / VS Code). Scopes come from the
 * backend folding ranges, or from the syntax tree when there are none.
 * Clicking a sticky line scrolls to it, the caret where it was clicked.
 * With rainbow brackets on, its brackets keep their colours from the editor.
 */
import { EditorSelection, Facet, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { foldNodeProp, syntaxTree } from "@codemirror/language";
import { backendFolds } from "./folding";
import { LINE_INSET } from "./lineInset";
import { bracketScanner } from "./rainbowBrackets";
import { MAX_PREVIEW_LINE_LENGTH, previewHighlightSets, renderLineContent } from "./renderLineContent";
import { editorLineNumber } from "./relativeLineNumbers";

const sameSets = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((set, i) => set === b[i]);

/** Maximum number of sticky lines (Settings › Editor › Code Editing). */
export const stickyMaxLines = Facet.define<number, number>({
  combine: (v) => (v.length ? Math.max(1, Math.min(20, v[0]!)) : 5),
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

/** 1-based header line numbers of scopes that contain `lineNo` and start above it. */
export function enclosingHeaders(state: EditorState, lineNo: number): number[] {
  const doc = state.doc;
  if (lineNo < 1 || lineNo > doc.lines) return [];
  const linePos = doc.line(lineNo).from;
  const headers = new Set<number>();
  const folds = state.field(backendFolds, false);
  if (folds?.length) {
    for (const f of folds) {
      if (f.from >= linePos) break;
      if (f.kind !== "region") continue;
      if (f.to >= linePos) headers.add(stickyHeaderLine(state, f.from, Boolean(f.custom)));
    }
  } else {
    const tree = syntaxTree(state);
    for (let node: SyntaxNode | null = tree.resolveInner(linePos, 1); node; node = node.parent) {
      if (!node.type.prop(foldNodeProp) && !BODY_NODE_RE.test(node.type.name)) continue;
      const start = stickyHeaderLine(state, node.from);
      const end = doc.lineAt(node.to).number;
      if (start < lineNo && end > lineNo) headers.add(start);
    }
  }
  return [...headers]
    .filter((n) => n < lineNo)
    .sort((a, b) => a - b)
    .slice(-state.facet(stickyMaxLines));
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

export function readEditorTopLayout(view: EditorView, viewport = view.scrollDOM.getBoundingClientRect()) {
  const scroller = view.scrollDOM;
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

class StickyScroll {
  dom: HTMLElement;
  private lines: number[] = [];
  /** Header rows showing now. */
  get rows(): number {
    return this.lines.length;
  }
  /**
   * Text and syntax tree the rows were rendered from (re-render when either changes), and
   * the document while bracket colours are on (an edit above may change their depth), and the
   * semantic marks painted over the syntax colours.
   */
  private renderedFrom: {
    texts: string[];
    numbers: string[];
    tree: unknown;
    doc: unknown;
    scanner: unknown;
    highlights: readonly unknown[];
  } | null = null;
  private gutterWidth = 0;
  private numberWidth = 0;
  private numberLeft = 0;
  private scheduled = false;
  private selectionDirty = true;
  private scrollLeft = 0;
  private readonly headers = new Map<number, number[]>();

  constructor(private view: EditorView) {
    this.dom = document.createElement("div");
    this.dom.className = "cm-openidea-sticky";
    this.dom.style.display = "none";
    this.dom.setAttribute("aria-hidden", "true");
    this.dom.addEventListener("mousedown", this.onMouseDown);
    view.dom.appendChild(this.dom);
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.startState !== u.state) this.headers.clear();
    if (u.docChanged || u.selectionSet || u.geometryChanged) this.selectionDirty = true;
    if (
      u.docChanged ||
      u.selectionSet ||
      u.focusChanged ||
      u.viewportChanged ||
      u.geometryChanged ||
      u.transactions.some((tr) => tr.reconfigured) ||
      syntaxTree(u.startState) !== syntaxTree(u.state) ||
      u.startState.field(backendFolds, false) !== u.state.field(backendFolds, false) ||
      !sameSets(previewHighlightSets(u.startState), previewHighlightSets(u.state))
    )
      this.schedule();
  }

  private onScroll = () => this.schedule();

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    this.view.requestMeasure({
      key: this,
      read: (view) => {
        this.scheduled = false;
        const viewport = view.scrollDOM.getBoundingClientRect();
        const visibleTop = viewport.top - view.documentTop;
        if (visibleTop <= 0) return null;
        const lh = view.defaultLineHeight;
        // n sticky rows cover the first n visible lines; they show the n outermost
        // headers of the first line below them, as long as it has that many.
        const lineBelow = (n: number) => {
          const block = view.lineBlockAtHeight(Math.min(visibleTop + n * lh + 1, view.contentHeight - 1));
          return view.state.doc.lineAt(block.from).number;
        };
        let headers: number[] = [];
        for (let n = 1; n <= view.state.facet(stickyMaxLines); n++) {
          // Consecutive frames often query the same lines. Keep only a few rows of scope lookups.
          const line = lineBelow(n);
          let enclosing = this.headers.get(line);
          if (!enclosing) {
            if (this.headers.size >= 2 * view.state.facet(stickyMaxLines)) this.headers.clear();
            enclosing = enclosingHeaders(view.state, line);
            this.headers.set(line, enclosing);
          }
          if (enclosing.length < n) break;
          headers = enclosing.slice(0, n);
        }
        if (!headers.length) return null;
        return { lines: headers, layout: readEditorTopLayout(view, viewport), scrollLeft: view.scrollDOM.scrollLeft };
      },
      write: (result) => {
        if (!result) {
          if (!this.lines.length) return;
          this.dom.style.display = "none";
          this.lines = [];
          this.renderedFrom = null;
          return;
        }
        const { lines, layout, scrollLeft } = result;
        const state = this.view.state;
        const { top, left, width, rightInset, gutterWidth, numberWidth, numberLeft } = layout;
        const texts = lines.map((n) => (n <= state.doc.lines ? state.doc.line(n).text : ""));
        const numbers = numberWidth > 0 ? lines.map((n) => editorLineNumber(state, n)) : [];
        const tree = syntaxTree(state);
        const scanner = bracketScanner(this.view);
        const highlights = previewHighlightSets(state);
        const prev = this.renderedFrom;
        const same =
          lines.length === this.lines.length &&
          lines.every((n, i) => n === this.lines[i]) &&
          !!prev &&
          prev.tree === tree &&
          prev.doc === (scanner ? state.doc : null) &&
          prev.scanner === scanner &&
          sameSets(prev.highlights, highlights) &&
          texts.every((t, i) => t === prev.texts[i]) &&
          numbers.every((number, i) => number === prev.numbers[i]);
        this.dom.style.display = "";
        this.dom.style.top = `${top}px`;
        this.dom.style.left = `${left}px`;
        this.dom.style.width = `${width}px`;
        this.dom.style.paddingRight = `${rightInset}px`;
        if (this.dom.style.tabSize !== String(state.tabSize)) {
          this.dom.style.tabSize = String(state.tabSize);
          this.selectionDirty = true;
        }
        const rebuild =
          !same ||
          gutterWidth !== this.gutterWidth ||
          numberWidth !== this.numberWidth ||
          numberLeft !== this.numberLeft;
        if (rebuild) {
          this.lines = lines;
          this.renderedFrom = { texts, numbers, tree, doc: scanner ? state.doc : null, scanner, highlights };
          this.gutterWidth = gutterWidth;
          this.numberWidth = numberWidth;
          this.numberLeft = numberLeft;
          const frag = document.createDocumentFragment();
          for (const [i, n] of lines.entries()) {
            const row = document.createElement("div");
            row.className = "cm-openidea-stickyLine";
            row.dataset.line = String(n);
            if (gutterWidth > 0) {
              const gutter = document.createElement("span");
              gutter.className = "cm-openidea-stickyGutter";
              gutter.style.width = `${gutterWidth}px`;
              if (numbers[i] !== undefined) {
                const num = document.createElement("span");
                num.className = "cm-openidea-stickyNumber";
                num.style.width = `${numberWidth}px`;
                num.style.marginLeft = `${numberLeft}px`;
                num.textContent = numbers[i];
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
            const line = state.doc.line(n);
            renderLineContent(
              state,
              n,
              inner,
              scanner?.marks(state, line.from, line.from + Math.min(MAX_PREVIEW_LINE_LENGTH, line.length)),
              scanner?.colors,
            );
            text.appendChild(inner);
            row.appendChild(text);
            frag.appendChild(row);
          }
          this.dom.replaceChildren(frag);
        }
        if (rebuild || scrollLeft !== this.scrollLeft) {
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
    const rowIndex = [...this.dom.children].indexOf(row);
    // The line takes the place of its sticky row, so the text stays under the pointer.
    this.view.dispatch({
      selection: EditorSelection.cursor(line.from + Math.min(offset, line.length)),
      effects: EditorView.scrollIntoView(line.from, {
        y: "start",
        yMargin: Math.max(0, rowIndex) * this.view.defaultLineHeight,
      }),
      userEvent: "select.sticky",
    });
    this.view.focus();
  };

  destroy() {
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
      const shown = (view.plugin(stickyScrollPlugin)?.rows ?? 0) * view.defaultLineHeight;
      return { top: stickyScrollMargin(caretTop, visibleTop, stickyTopMargin(view), shown) };
    }),
});

export const stickyScroll: Extension = stickyScrollPlugin;

export { renderLineContent as renderContextLine };
