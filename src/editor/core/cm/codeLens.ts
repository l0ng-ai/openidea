/**
 * Renders `codeLenses` (editor/api) as one small hint row above the target
 * line, indented like the line (IDEA "3 usages   Run test" inlays), and those
 * whose kind is set to "right" (`codeLensPositions`) after the end of that line.
 * Right-click offers to hide the hint's kind or all of Code Vision.
 */
import { EditorState, Facet, RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { codeLenses, type CodeLens } from "@/editor/api";
import { foldChipWidth } from "./folding";
import { showContextMenu, tooltipAttrs } from "@/ui";
import { codeVisionMenuItems } from "../codeVision";
import { LINE_INSET } from "./lineInset";

/**
 * Where code lenses of each kind (`CodeLens.kind`) go: a row above the declaration (IDEA's default, also for
 * kinds not listed) or after the end of its line.
 */
export const codeLensPositions = Facet.define<
  Readonly<Record<string, "top" | "right">>,
  Readonly<Record<string, "top" | "right">>
>({ combine: (v) => Object.assign({}, ...v) });

/** Groups lenses by line start, ordered by line then `order`. Exported for tests. */
export function groupLenses(
  state: EditorState,
  lenses: readonly CodeLens[],
): Array<{ lineFrom: number; lenses: CodeLens[] }> {
  const byLine = new Map<number, CodeLens[]>();
  const len = state.doc.length;
  for (const l of lenses) {
    if (!(l.pos >= 0 && l.pos <= len)) continue;
    const from = declarationStart(state, state.doc.lineAt(l.pos).number);
    const list = byLine.get(from);
    if (list) list.push(l);
    else byLine.set(from, [l]);
  }
  return [...byLine.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([lineFrom, list]) => ({
      lineFrom,
      lenses: list.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.title.localeCompare(b.title)),
    }));
}

/** Attribute / annotation / decorator lines that belong to the declaration below. */
const PREFIX_LINE = /^\s*(#!?\[|@[\w.])/;

/**
 * Line start where a declaration's lens goes: above its attributes and
 * annotations (`#[test]`, `@Test`), like IDEA — but below the declaration's
 * documentation comments, which stay right above the code they describe.
 */
export function declarationStart(state: EditorState, lineNumber: number): number {
  let n = lineNumber;
  for (let i = 0; i < 50 && n > 1; i++) {
    const prev = state.doc.line(n - 1);
    if (!PREFIX_LINE.test(prev.text)) break;
    n--;
  }
  return state.doc.line(n).from;
}

/** Visual indentation (columns) of a line's leading whitespace. */
export function indentColumns(text: string, tabSize: number): number {
  let col = 0;
  for (const ch of text) {
    if (ch === " ") col++;
    else if (ch === "\t") col += tabSize - (col % tabSize);
    else break;
  }
  return col;
}

const ICONS: Record<string, string> = {
  run: "M4 3l9 5-9 5z",
  user: "M8 2a3 3 0 110 6 3 3 0 010-6zM2.5 14c0-3 2.5-5 5.5-5s5.5 2 5.5 5z",
  debug: "M8 2a3 3 0 013 3v1h1v2h-1v1h1v2h-1a3 3 0 01-6 0H4V9h1V8H4V6h1V5a3 3 0 013-3z",
};

class LensWidget extends WidgetType {
  constructor(
    readonly lenses: CodeLens[],
    readonly indent: number,
    /** After the end of the line instead of a row above it. */
    readonly inline = false,
  ) {
    super();
  }

  private get key(): string {
    return (
      (this.inline ? "inline\u0000" : "") +
      this.indent +
      "\u0000" +
      this.lenses
        .map((l) => `${l.icon ?? ""}|${l.title}|${l.tooltip ?? ""}|${l.run ? 1 : 0}|${l.placeholder ? 1 : 0}`)
        .join("\u0001")
    );
  }

  override eq(other: LensWidget): boolean {
    return this.key === other.key && this.lenses.every((l, i) => l.run === other.lenses[i]?.run);
  }

  /** The box parks a fixed offset past its zero-width anchor; a folded chip drawn after the
      anchor paints under the box, so the box also steps past the chip's width (folding.ts). */
  private stepPastFoldChip(el: HTMLElement) {
    const inner = this.inline ? (el.firstElementChild as HTMLElement | null) : el;
    if (!inner) return;
    const chip = foldChipWidth(el);
    if (chip === this.appliedChip) return;
    this.appliedChip = chip;
    if (chip) inner.style.left = `calc(var(--openidea-hint-offset) + ${chip}px)`;
    else inner.style.removeProperty("left");
  }

  private appliedChip = -1;
  private observer: MutationObserver | undefined;

  override toDOM(view: EditorView): HTMLElement {
    // The inline one shares no class with the row, so none of the row's block styles reach into the line.
    const dom: HTMLElement = document.createElement(this.inline ? "span" : "div");
    dom.className = this.inline ? "cm-openidea-lensInline" : "cm-openidea-lens";
    // The line-end hint draws from a zero-width anchor in an absolutely positioned inner box: an
    // in-flow box would wrap to the next line when the line is soft-wrapped and there is no room.
    const host = this.inline ? document.createElement("span") : dom;
    if (this.inline) {
      host.className = "cm-openidea-lensInlineInner";
      dom.appendChild(host);
    }
    this.fill(host, view);
    if (this.inline) {
      // The chip can appear (or go away) after this widget mounted, hence the observer; the
      // element is only measurable once CodeMirror has inserted it, so defer like the blame does.
      setTimeout(() => {
        if (!dom.isConnected) return;
        this.stepPastFoldChip(dom);
        const line = dom.closest(".cm-line");
        if (!line) return;
        this.observer = new MutationObserver(() => this.stepPastFoldChip(dom));
        this.observer.observe(line, { childList: true, subtree: true, characterData: true });
      }, 0);
    }
    dom.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const item = (e.target as Element | null)?.closest?.<HTMLElement>(".cm-openidea-lensItem");
      showContextMenu(e, codeVisionMenuItems(item?.dataset.kind));
    });
    return dom;
  }

  override updateDOM(dom: HTMLElement, view: EditorView): boolean {
    // A row and a line-end hint have different structures: a position change rebuilds the DOM.
    if (dom.className !== (this.inline ? "cm-openidea-lensInline" : "cm-openidea-lens")) return false;
    const host = this.inline ? (dom.firstElementChild as HTMLElement | null) : dom;
    if (!host) return false;
    this.fill(host, view);
    if (this.inline) this.stepPastFoldChip(dom);
    return true;
  }

  private fill(dom: HTMLElement, view: EditorView) {
    dom.textContent = "";
    // The indent guides plugin gives the row the guides of the annotated line (indentGuides.ts).
    if (!this.inline)
      dom.style.paddingLeft = `calc(${LINE_INSET}px + ${this.indent} * var(--openidea-space, ${view.defaultCharacterWidth}px))`;
    dom.setAttribute("role", "group");
    dom.setAttribute("aria-label", "Code lens");
    // A row only held for lenses still on their way has nothing to read.
    if (this.lenses.every((l) => l.placeholder)) dom.setAttribute("aria-hidden", "true");
    else dom.removeAttribute("aria-hidden");
    for (const lens of this.lenses) {
      const el = document.createElement(lens.run ? "button" : "span");
      el.className = lens.run ? "cm-openidea-lensItem cm-openidea-lensAction" : "cm-openidea-lensItem";
      // Laid out with its text, so the held row is as tall as the one that replaces it.
      if (lens.placeholder) el.classList.add("cm-openidea-lensPlaceholder");
      // Lens tooltips are already translated (or come from a plugin): show them verbatim
      // through the global TooltipHost (`data-tooltip`) instead of a native `title`.
      for (const [name, value] of Object.entries(tooltipAttrs(lens.tooltip, undefined, true)))
        el.setAttribute(name, value);
      if (lens.kind) el.dataset.kind = lens.kind;
      if (lens.icon && ICONS[lens.icon]) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 16 16");
        svg.setAttribute("aria-hidden", "true");
        svg.classList.add("cm-openidea-lensIcon", `cm-openidea-lensIcon-${lens.icon}`);
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", ICONS[lens.icon]!);
        path.setAttribute("fill", "currentColor");
        svg.appendChild(path);
        el.appendChild(svg);
      }
      el.appendChild(document.createTextNode(lens.title));
      if (lens.run) {
        const button = el as HTMLButtonElement;
        button.type = "button";
        button.tabIndex = -1;
        button.addEventListener("mousedown", (e) => e.preventDefault());
        button.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          lens.run?.(view, e);
        });
      }
      dom.appendChild(el);
    }
  }

  override get estimatedHeight(): number {
    return this.inline ? -1 : 16;
  }

  override destroy(): void {
    this.observer?.disconnect();
    this.observer = undefined;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function buildDecorations(state: EditorState): DecorationSet {
  const lenses = state.facet(codeLenses);
  if (!lenses.length) return Decoration.none;
  const positions = state.facet(codeLensPositions);
  const right = (l: CodeLens) => !!l.kind && positions[l.kind] === "right";
  const builder = new RangeSetBuilder<Decoration>();
  for (const group of groupLenses(state, lenses)) {
    const line = state.doc.lineAt(group.lineFrom);
    const indent = indentColumns(line.text, state.tabSize);
    let above = group.lenses.filter((l) => !right(l));
    // Placeholders only hold a row: a line with a lens of its own draws that, and a lens at the
    // line end takes no row to hold.
    if (above.some((l) => !l.placeholder)) above = above.filter((l) => !l.placeholder);
    const after = group.lenses.filter((l) => right(l) && !l.placeholder);
    if (above.length)
      builder.add(
        line.from,
        line.from,
        Decoration.widget({ widget: new LensWidget(above, indent), block: true, side: -1 }),
      );
    if (after.length)
      builder.add(line.to, line.to, Decoration.widget({ widget: new LensWidget(after, indent, true), side: 1 }));
  }
  return builder.finish();
}

const lensTheme = EditorView.theme({
  // IDEA paints code vision with the colour scheme's Inline hints attribute.
  // At least 16px, and taller when the hint font needs it: the row grows with its items, so a
  // large editor font or a fallback font that inks below the baseline (CJK) is never cut off.
  ".cm-openidea-lens": {
    display: "flex",
    alignItems: "center",
    gap: "12px",
    minHeight: "16px",
    color: "var(--fg-inlay, var(--fg-muted))",
    WebkitUserSelect: "none",
    userSelect: "none",
    whiteSpace: "nowrap",
    overflow: "hidden",
  },
  // "right": a zero-width anchor at the end of the line, with the hint drawn from an absolutely
  // positioned inner box, the way IDEA paints line-end inlays. Nothing here takes part in the
  // line's flow: the hint can neither wrap to the next line (a soft-wrapped line has no room for
  // it) nor stretch the line's height, and it overflows past the editor edge instead.
  // The anchor's own offset is a custom property: the blame and plugin messages step past the
  // hint by measuring this inner box plus that offset (inlineBlame.ts, decorations.ts).
  ".cm-openidea-lensInline": {
    "--openidea-hint-offset": "12px",
    display: "inline-block",
    width: "0",
    position: "relative",
    height: "var(--openidea-editor-line-height, var(--lh-code))",
    verticalAlign: "top",
    color: "var(--fg-inlay, var(--fg-muted))",
    WebkitUserSelect: "none",
    userSelect: "none",
  },
  ".cm-openidea-lensIcon": {
    width: "1em",
    height: "1em",
    flexShrink: "0",
    display: "block",
  },
  ".cm-openidea-lensInlineInner": {
    position: "absolute",
    left: "var(--openidea-hint-offset)",
    top: "0",
    display: "flex",
    alignItems: "center",
    gap: "12px",
    whiteSpace: "nowrap",
    // Pinned to the line, the hint may run past the editor's edge (IDEA clips it there); cap it so a
    // long one cannot stretch across the whole window first.
    maxWidth: "min(60ch, 50vw)",
    // Clip only past the side so tall fallback glyphs still show whole.
    overflowX: "clip",
    overflowY: "visible",
    pointerEvents: "auto",
  },
  ".cm-openidea-lensItem": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: "0",
    border: "none",
    background: "none",
    font: "inherit",
    color: "inherit",
    // The items take the UI font (IDEA's label font) at the editor's size minus 1 (HintUtil.getSize),
    // so hints scale with the editor font; the row keeps the editor's, so its `ch`-based indent guides line up with the code.
    fontFamily: "var(--font-ui)",
    fontSize: "calc(1em - 1px)",
  },
  // The row's items size to the fonts their text is drawn with (fallback fonts included), not to the
  // editor's line height, which `font: inherit` brings along.
  ".cm-openidea-lens > .cm-openidea-lensItem": { lineHeight: "normal" },
  ".cm-openidea-lensPlaceholder": { visibility: "hidden" },
  ".cm-openidea-lensAction": { cursor: "pointer" },
  ".cm-openidea-lensAction:hover": { color: "var(--accent)", textDecoration: "underline" },
  ".cm-openidea-lensIcon-run": { color: "var(--success)" },
});

/** Base extension (always installed): no cost until a provider contributes lenses. */
export const codeLensExtension: Extension = [
  EditorView.decorations.compute([codeLenses, codeLensPositions], buildDecorations),
  lensTheme,
];
