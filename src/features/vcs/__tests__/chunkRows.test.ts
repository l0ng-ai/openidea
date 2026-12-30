import { LanguageSupport, StreamLanguage, syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { afterEach, expect, it } from "vitest";
import { unifiedChunkRows } from "../chunkRows";

/** Words are keywords only below an `open` line, as PHP's are below `<?php`. */
const lang = StreamLanguage.define<{ open: boolean }>({
  startState: () => ({ open: false }),
  copyState: (state) => ({ ...state }),
  token(stream, state) {
    if (stream.match(/^open$/)) state.open = true;
    stream.skipToEnd();
    return state.open ? "keyword" : null;
  },
});

let view: EditorView | undefined;
afterEach(() => view?.destroy());

function removedRow(original: string, doc: string) {
  view = new EditorView({
    parent: document.body,
    doc,
    extensions: [
      new LanguageSupport(lang),
      syntaxHighlighting(HighlightStyle.define([{ tag: tags.keyword, class: "kw" }])),
      unifiedChunkRows(false, false),
      unifiedMergeView({ original, gutter: false, syntaxHighlightDeletions: false, mergeControls: false }),
    ],
  });
  return [...view.dom.querySelectorAll(".cm-diffChunkRow")].map((row) => row.querySelector(".kw")?.textContent ?? null);
}

it("colours removed rows by what is above them in the old text", () => {
  expect(removedRow("open\nsame\nold\nend", "open\nsame\nnew\nend")).toEqual(["old"]);
  view?.destroy();
  expect(removedRow("same\nold\nend", "same\nnew\nend")).toEqual([null]);
});

it("colours a long removed block", () => {
  const block = Array.from({ length: 400 }, (_, i) => `removed line ${i}`);
  const rows = removedRow(["open", ...block, "end"].join("\n"), "open\nend");
  expect(rows).toEqual(block);
});
