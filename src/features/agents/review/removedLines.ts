/** The text the agent removed, shown above its place. It is a widget: not part of the document. */
import { EditorView, WidgetType } from "@codemirror/view";
import { previewColors, type CodeToken } from "@/editor/lineTokens";
import { tx } from "@/platform/i18n";
import { reviewContext } from "./context";
import { hunkWords } from "./words";

/** Longer removed text is shown without syntax colours. */
const MAX_COLOURED = 100_000;

export class RemovedLines extends WidgetType {
  constructor(
    readonly oldText: string,
    readonly newText: string,
    readonly current: boolean,
  ) {
    super();
  }

  override eq(other: RemovedLines) {
    return other.oldText === this.oldText && other.newText === this.newText && other.current === this.current;
  }

  private get rows() {
    return this.oldText.replace(/\n$/, "").split("\n");
  }

  override get estimatedHeight() {
    return this.rows.length * 20;
  }

  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-openidea-reviewRemoved";
    if (this.current) dom.classList.add("cm-openidea-reviewCurrent");
    dom.setAttribute("role", "group");
    dom.setAttribute("aria-label", tx("Lines removed by the agent"));
    this.fill(dom, null);
    if (this.oldText.length <= MAX_COLOURED) {
      void previewColors(this.oldText, view.state.facet(reviewContext)?.path ?? "").then((colorize) => {
        if (!colorize) return;
        this.fill(dom, colorize(0, this.oldText.length));
        view.requestMeasure();
      });
    }
    return dom;
  }

  private fill(dom: HTMLElement, tokens: readonly CodeToken[] | null) {
    const words = this.newText ? hunkWords(this.oldText, this.newText) : null;
    let start = 0;
    let token = 0;
    let word = 0;
    dom.replaceChildren(
      ...this.rows.map((text, line) => {
        const end = start + text.length;
        const row = document.createElement("div");
        row.className = "cm-openidea-reviewRemovedRow";
        if (words?.oldLines.has(line)) row.classList.add("cm-openidea-reviewFine");
        let span: HTMLElement | null = null;
        let spanWord = -1;
        for (let pos = start; pos < end;) {
          while (tokens && token < tokens.length && tokens[token]!.to <= pos) token++;
          while (words && word < words.old.length && words.old[word]!.to <= pos) word++;
          const t = tokens?.[token];
          const w = words?.old[word];
          const inWord = !!w && w.from <= pos;
          const coloured = !!t && t.from <= pos;
          let next = end;
          if (t) next = Math.min(next, coloured ? t.to : t.from);
          if (w) next = Math.min(next, inWord ? w.to : w.from);
          let piece: Node = document.createTextNode(this.oldText.slice(pos, next));
          if (coloured) {
            const el = document.createElement("span");
            el.className = t.cls;
            el.append(piece);
            piece = el;
          }
          if (inWord) {
            // One background per word, however many tokens it spans.
            if (spanWord !== word) {
              span = document.createElement("span");
              span.className = "cm-openidea-reviewWord";
              spanWord = word;
              row.append(span);
            }
            span!.append(piece);
          } else row.append(piece);
          pos = next;
        }
        if (!text) row.append(document.createElement("br"));
        start = end + 1;
        return row;
      }),
    );
  }
}
