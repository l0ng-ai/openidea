import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, ensureSyntaxTree, foldEffect } from "@codemirror/language";
import { boundedSyntaxHighlighting } from "../src/editor/core/cm/boundedHighlighting";
import { findLanguageDescription, loadSupport } from "../src/editor/core/cm/languages";

const FILL = {
  latin: "abcdefghi ",
  chinese: "长行里的中文字符串啊",
  tabs: "a\tb\tc\td\te\t",
};
const LENGTH = 40_000;

const host = document.createElement("section");
host.style.width = "600px";
document.body.append(host);
const support = await loadSupport(findLanguageDescription("JavaScript", "a.js")!);
let view: EditorView | undefined;

/** Whether everything drawn in the visible part of the first line has a colour. */
function coloured(): boolean {
  const rect = view!.scrollDOM.getBoundingClientRect();
  const y = view!.contentDOM.querySelector(".cm-line")!.getBoundingClientRect().top + 8;
  for (let x = rect.left + 12; x < rect.right - 2; x += 10) {
    const element = document.elementFromPoint(x, y);
    if (!element?.closest(".cm-line span")) return false;
  }
  return true;
}

const api = {
  /** Lines that each hold one very long string. */
  open(fill: keyof typeof FILL, wrap = false) {
    view?.destroy();
    const line = `"${FILL[fill].repeat(LENGTH / 10)}";`;
    const state = EditorState.create({
      doc: `${line}\n${line}\n${line}`,
      extensions: [support!, codeFolding(), boundedSyntaxHighlighting(), wrap ? EditorView.lineWrapping : []],
    });
    ensureSyntaxTree(state, state.doc.length, 10_000);
    view = new EditorView({ state, parent: host });
  },
  scrollTo(fraction: number) {
    const { scrollDOM } = view!;
    scrollDOM.scrollLeft = fraction * (scrollDOM.scrollWidth - scrollDOM.clientWidth);
    return scrollDOM.scrollLeft;
  },
  /** Folds most of the first line away. */
  fold: () => view!.dispatch({ effects: foldEffect.of({ from: 50, to: LENGTH / 2 }) }),
  resize: (width: number) => (host.style.width = `${width}px`),
  type: () => view!.dispatch({ changes: { from: 1, insert: "x".repeat(3000) } }),
  colouredLength: () =>
    [...view!.contentDOM.querySelectorAll(".cm-line")].map((line) =>
      [...line.querySelectorAll("span")].reduce((sum, span) => sum + (span.textContent ?? "").length, 0),
    ),
  coloured,
};
export type LongLineHighlight = typeof api;
(window as unknown as { __highlight: LongLineHighlight }).__highlight = api;
