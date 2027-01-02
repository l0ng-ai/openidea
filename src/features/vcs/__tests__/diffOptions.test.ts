import { describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Chunk, MergeView, unifiedMergeView } from "@codemirror/merge";
import { ChangeSet, Text, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { appendChunk, applyChunk, arrowControls, hoverRevert, hunkButtons } from "../diffControls";
import {
  DEFAULT_DIFF_OPTIONS,
  parseDiffOptions,
  ideaChunks,
  ideaDiffConfig,
  transferChunk,
  type IgnorePolicy,
} from "../diffOptions";
import { clipboardDiffData, compareFilesData, parseTextsArg } from "../compare";
import { diffInput, diffTitle, sideFile, sideKey } from "../diffInput";
import { changedLineGutters, chunkKind, diffWordPieces, diffWords, viewerBase } from "../cm";
import { unifiedChunkRows } from "../chunkRows";
import { codeSoftWraps } from "@/editor/core/cm/prefs";
import { restoresVcsText } from "@/editor/api";
import { usePlatform } from "@/platform/platformInfo";

const doc = (s: string) => Text.of(s.split("\n"));

function chunks(a: string, b: string, ignore: IgnorePolicy) {
  return ideaChunks(doc(a), doc(b), ignore, "words");
}

/** The highlighted words of a pane by type, as the word layer paints them (one piece per line). */
const wordTexts = (v: EditorView, kind: string) =>
  diffWordPieces(v)
    .filter((p) => p.kind === kind)
    .map((p) => v.state.sliceDoc(p.from, p.to));

describe("diff options", () => {
  it("parses stored options with per-field defaults", () => {
    expect(parseDiffOptions(null)).toEqual(DEFAULT_DIFF_OPTIONS);
    expect(
      parseDiffOptions({
        mode: "split",
        ignore: "trim",
        highlight: "lines",
        collapse: false,
        syncScroll: false,
        alignChanges: false,
        softWrap: "wrap",
      }),
    ).toEqual({
      mode: "split",
      ignore: "trim",
      highlight: "lines",
      collapse: false,
      syncScroll: false,
      alignChanges: false,
      softWrap: "wrap",
      showWhitespaces: false,
      showLineNumbers: true,
      showIndentGuides: false,
      breadcrumbs: "hidden",
      imageMode: "sideBySide",
    });
    expect(parseDiffOptions({ ignore: "bogus", highlight: 3, collapse: "x", softWrap: "yes" })).toEqual(
      DEFAULT_DIFF_OPTIONS,
    );
    // Options saved before the soft-wrap mode existed follow the editor's setting.
    expect(parseDiffOptions({ mode: "unified" }).softWrap).toBe("follow-editor");
    expect(parseDiffOptions({ softWrap: null }).softWrap).toBe("follow-editor");
  });

  it.each(["sideBySide", "swipe", "onion", "difference"] as const)(
    "round-trips the image diff mode %s",
    (imageMode) => {
      const options = { ...DEFAULT_DIFF_OPTIONS, imageMode };
      expect(parseDiffOptions(JSON.parse(JSON.stringify(options)))).toEqual(options);
    },
  );

  it("falls back to Side by side for an unknown image diff mode", () => {
    expect(parseDiffOptions({ imageMode: "flicker" }).imageMode).toBe("sideBySide");
    expect(parseDiffOptions({ imageMode: 3 }).imageMode).toBe("sideBySide");
  });

  it("opens a saved Highlight changed pixels in Difference", () => {
    expect(parseDiffOptions({ imageHighlight: true }).imageMode).toBe("difference");
    expect(parseDiffOptions({ imageHighlight: false }).imageMode).toBe("sideBySide");
    expect(parseDiffOptions({ imageHighlight: "yes" }).imageMode).toBe("sideBySide");
  });

  it("prefers a saved mode over the older highlight flag", () => {
    expect(parseDiffOptions({ imageHighlight: true, imageMode: "swipe" }).imageMode).toBe("swipe");
  });

  it.each(["follow-editor", "wrap", "no-wrap"] as const)("round-trips the soft-wrap mode %s", (softWrap) => {
    const options = { ...DEFAULT_DIFF_OPTIONS, softWrap };
    expect(parseDiffOptions(JSON.parse(JSON.stringify(options)))).toEqual(options);
  });

  it.each([true, false, null, "always", "never"])(
    "uses the follow-editor default for an unrecognized soft-wrap value %s",
    (softWrap) => {
      expect(parseDiffOptions({ softWrap }).softWrap).toBe("follow-editor");
    },
  );

  it("uses the follow-editor default when the soft-wrap value is absent", () => {
    expect(parseDiffOptions({}).softWrap).toBe("follow-editor");
  });

  it("highlights character differences inside a changed word, including UTF-16 offsets", () => {
    const a = doc("a😀cat");
    const b = doc("a😀car");
    const [words] = ideaChunks(a, b, "none", "words");
    const [characters] = ideaChunks(a, b, "none", "characters");
    expect(words!.changes.map((change) => [change.fromA, change.toA, change.fromB, change.toB])).toEqual([
      [3, 6, 3, 6],
    ]);
    expect(characters!.changes.map((change) => [change.fromA, change.toA, change.fromB, change.toB])).toEqual([
      [5, 6, 5, 6],
    ]);
    expect(ideaChunks(doc("foo(x);\nbar(x);"), doc("foo(y);\nbar(y);"), "none", "split")).toHaveLength(2);
  });

  it("ignore whitespace policies", () => {
    const a = "fn main() {\n  let x = 1;\n}\n";
    const indented = "fn main() {\n    let x = 1;   \n}\n";
    const inner = "fn main() {\n  let x=1;\n}\n";
    const blank = "fn main() {\n\n  let x = 1;\n}\n";
    expect(chunks(a, indented, "none")).toHaveLength(1);
    expect(chunks(a, indented, "trim")).toHaveLength(0);
    expect(chunks(a, inner, "trim")).toHaveLength(1);
    expect(chunks(a, inner, "whitespace")).toHaveLength(0);
    expect(chunks(a, blank, "whitespace")).toHaveLength(1);
    expect(chunks(a, blank, "whitespaceAndLines")).toHaveLength(0);
  });

  it("keeps real changes (with word-level ranges) when ignoring whitespace", () => {
    const a = "x\nlet total = compute(first);\ny\n";
    const b = "x\n   let total = compute(second);\ny\n";
    const [c, ...rest] = chunks(a, b, "whitespace");
    expect(rest).toHaveLength(0);
    expect(c).toMatchObject({ fromA: 2, fromB: 2 });
    // Inner changes are character-precise, not whole lines.
    expect(c!.changes.every((ch) => ch.toB - ch.fromB < 20)).toBe(true);
  });

  it("keeps distant insertions separate in a long file", () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `line_${i}: ${"content ".repeat(8)}${i}`);
    const changed = [...lines];
    for (let i = 1000; i >= 100; i -= 100) changed.splice(i, 0, `insert_${i} ${"x".repeat(90)}`);
    const a = lines.join("\n");
    const b = changed.join("\n");
    const result = chunks(a, b, "none");
    expect(result).toHaveLength(10);
    expect(result.every((c) => c.fromA === c.toA && c.toB - c.fromB < 120)).toBe(true);
    let restored = doc(b);
    for (const c of [...result].reverse()) {
      const edit = transferChunk(c, "a", doc(a), restored);
      restored = restored.replace(edit.from, edit.to, Text.of(edit.insert.split("\n")));
    }
    expect(restored.toString()).toBe(a);
  });

  it("keeps distant edits separate in a very long file", () => {
    const lines = Array.from({ length: 50000 }, (_, i) => `const v${i} = ${i * 7};`);
    const changed = [...lines];
    for (let i = 49000; i > 0; i -= 2500) changed.splice(i, 1, `inserted ${i}`, `${changed[i]} // edited`);
    const result = chunks(lines.join("\n"), changed.join("\n"), "none");
    expect(result).toHaveLength(20);
    expect(result.every((c) => c.toB - c.fromB < 60)).toBe(true);
  });

  it("matches unchanged lines between many small edits", () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `line ${i}`);
    const a = lines.join("\n");
    const b = lines.map((l, i) => (i % 2 ? `${l} changed` : l)).join("\n");
    expect(chunks(a, b, "none")).toHaveLength(2000);
    expect(chunks(a, b, "whitespace")).toHaveLength(2000);
  });

  it("handles empty documents", () => {
    expect(chunks("", "", "none")).toHaveLength(0);
    const [ins] = chunks("", "one\ntwo\n", "none");
    expect(ins).toMatchObject({ fromA: 0, toA: 0, fromB: 0 });
    const [del] = chunks("one\ntwo\n", "", "whitespace");
    expect(del).toMatchObject({ fromA: 0, fromB: 0, toB: 0 });
  });

  it("detects a missing final newline", () => {
    for (const [a, b] of [
      ["same\n", "same"],
      ["same", "same\n"],
    ]) {
      const [chunk] = chunks(a!, b!, "none");
      expect(chunk).toBeDefined();
      const edit = transferChunk(chunk!, "a", doc(a!), doc(b!));
      expect(
        doc(b!)
          .replace(edit.from, edit.to, Text.of(edit.insert.split("\n")))
          .toString(),
      ).toBe(a);
    }
  });

  it("colours lines by their chunk's type, as IDEA does", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const extensions = [viewerBase({ readOnly: true }), diffWords];
    const mv = new MergeView({
      a: { doc: "keep\nremoved one\nremoved two\nmid\nvalue = old\nend\n", extensions },
      b: { doc: "keep\nmid\nvalue = new\nadded\nend\n", extensions },
      parent,
      highlightChanges: false,
      diffConfig: ideaDiffConfig("none", "words"),
    });
    const lines = (v: EditorView, kind: string) =>
      [...v.dom.querySelectorAll(`.cm-diffLine-${kind}`)].map((e) => e.textContent);
    expect(lines(mv.a, "deleted")).toEqual(["removed one", "removed two"]);
    // A block with lines on both sides is modified as a whole, on both sides.
    expect(lines(mv.a, "modified")).toEqual(["value = old"]);
    expect(lines(mv.b, "modified")).toEqual(["value = new", "added"]);
    expect(lines(mv.b, "inserted")).toEqual([]);
    expect(chunkKind(mv.chunks[1]!)).toBe("modified");
    mv.destroy();
    parent.remove();
  });

  it("highlights the words of a modified block by their own type", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const extensions = [viewerBase({ readOnly: true }), diffWords];
    const mv = new MergeView({
      a: { doc: "x\n  syncScroll: boolean;\ny\n", extensions },
      b: { doc: "x\n  /** Docs. */\n  syncScrolling: boolean;\ny\n", extensions },
      parent,
      highlightChanges: false,
      diffConfig: ideaDiffConfig("none", "words"),
    });
    // The left pane highlights its words once the right one exists.
    await Promise.resolve();
    const words = (v: EditorView, kind: string) => wordTexts(v, kind);
    // The edited identifier is highlighted whole, joined by the comment added before it.
    expect(words(mv.a, "modified")).toEqual(["syncScroll"]);
    expect(words(mv.b, "modified").join("")).toBe("/** Docs. */  syncScrolling");
    expect(mv.a.dom.classList.contains("cm-diffWords")).toBe(true);
    mv.destroy();
    parent.remove();
  });

  it("marks inserted and deleted words inside a modified line", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const extensions = [viewerBase({ readOnly: true }), diffWords];
    const mv = new MergeView({
      a: { doc: "call(first, extra, last)\n", extensions },
      b: { doc: "call(first, last, more)\n", extensions },
      parent,
      highlightChanges: false,
      diffConfig: ideaDiffConfig("none", "words"),
    });
    // The left pane highlights its words once the right one exists.
    await Promise.resolve();
    const words = (v: EditorView, kind: string) => wordTexts(v, kind);
    expect(words(mv.a, "deleted").join("")).toContain("extra");
    expect(words(mv.b, "inserted").join("")).toContain("more");
    expect(words(mv.a, "inserted")).toEqual([]);
    expect(words(mv.b, "deleted")).toEqual([]);
    mv.destroy();
    parent.remove();
  });

  it("diffs changed blocks by words (ByWord)", () => {
    const pairs = (a: string, b: string) =>
      chunks(a, b, "none").flatMap((ch) =>
        ch.changes.map((c) => [
          a.slice(ch.fromA + c.fromA, ch.fromA + c.toA),
          b.slice(ch.fromB + c.fromB, ch.fromB + c.toB),
        ]),
      );
    // An edited identifier is changed whole.
    expect(pairs("  syncScroll: boolean;", "  syncScrolling: boolean;")).toEqual([["syncScroll", "syncScrolling"]]);
    // Punctuation is matched between matched words only: two changed words around ":" are one fragment.
    expect(pairs("  syncScroll: true,", "  syncScrolling: false,")).toEqual([
      ["syncScroll: true", "syncScrolling: false"],
    ]);
    expect(pairs("f(a, b)", "f(a, x, b)")).toEqual([["", " x,"]]);
    // Each character of a script written without spaces is a word.
    expect(pairs("你好世界", "你们世界")).toEqual([["好", "们"]]);
    expect(pairs("a  b", "a b")).toEqual([[" ", ""]]);
    // A 10,000-line block edited on every line still pairs up its words.
    const big = (kw: string) =>
      Array.from({ length: 10_000 }, (_, i) => `export ${kw} value${i} = compute(${i});\n`).join("");
    const changes = pairs(big("const"), big("let"));
    expect(changes).toHaveLength(10_000);
    expect(changes.every(([a, b]) => a === "const" && b === "let")).toBe(true);
  });

  it("keeps a line with only words added modified on both sides", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const extensions = [viewerBase({ readOnly: true }), diffWords];
    const mv = new MergeView({
      a: { doc: "f() {\n  return a;\n}\n", extensions },
      b: { doc: "f() {\n  return a + b;\n}\n", extensions },
      parent,
      highlightChanges: false,
      diffConfig: ideaDiffConfig("none", "words"),
    });
    await Promise.resolve();
    expect([...mv.a.dom.querySelectorAll(".cm-diffLine-modified")].map((e) => e.textContent)).toEqual(["  return a;"]);
    expect([...mv.b.dom.querySelectorAll(".cm-diffLine-modified")].map((e) => e.textContent)).toEqual([
      "  return a + b;",
    ]);
    // IDEA keeps the space before an inserted word in the fragment.
    expect(wordTexts(mv.b, "inserted").join("")).toBe(" + b");
    // and marks where it would be on the other side
    expect(mv.a.dom.querySelectorAll(".cm-diffWordEmpty.cm-diffWord-inserted")).toHaveLength(1);
    mv.destroy();
    parent.remove();
  });

  it("carries the change background into the line number gutter", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const extensions = [viewerBase({ readOnly: true }), changedLineGutters];
    const mv = new MergeView({
      a: { doc: "keep\nlet x = 1;\nend\n", extensions },
      b: { doc: "keep\nlet x = 2;\nadded\nend\nnew\n", extensions },
      parent,
      gutter: false,
      diffConfig: ideaDiffConfig("none", "words"),
    });
    const numbers = (v: typeof mv.a, cls: string) =>
      [...v.dom.querySelectorAll(`.cm-lineNumbers .${cls}`)].map((e) => e.textContent);
    expect(numbers(mv.a, "cm-diffGutter-modified")).toEqual(["2"]);
    expect(numbers(mv.b, "cm-diffGutter-modified")).toEqual(["2", "3"]);
    expect(numbers(mv.b, "cm-diffGutter-inserted")).toEqual(["5"]);
    mv.destroy();
    parent.remove();
  });

  it("puts the left pane's line numbers next to the divider, as IDEA's mirrored editor", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const mv = new MergeView({
      a: {
        doc: "keep\nlet x = 1;\nend\n",
        extensions: [viewerBase({ readOnly: true, lineNumbers: "after" }), changedLineGutters],
      },
      b: { doc: "keep\nlet x = 2;\nend\n", extensions: [viewerBase({ readOnly: true }), changedLineGutters] },
      parent,
      gutter: false,
      diffConfig: ideaDiffConfig("none", "words"),
    });
    const numbers = (v: typeof mv.a, side: "before" | "after") =>
      [...v.dom.querySelectorAll(`.cm-gutters-${side} .cm-lineNumbers .cm-gutterElement:not([style*='hidden'])`)]
        .map((e) => e.textContent)
        .filter(Boolean);
    expect(numbers(mv.a, "after")).toEqual(["1", "2", "3", "4"]);
    expect(numbers(mv.a, "before")).toEqual([]);
    expect(numbers(mv.b, "before")).toEqual(["1", "2", "3", "4"]);
    // The change background still reaches the moved numbers.
    expect(
      [...mv.a.dom.querySelectorAll(".cm-gutters-after .cm-diffGutter-modified")].map((e) => e.textContent),
    ).toEqual(["2"]);
    mv.destroy();
    parent.remove();
  });

  it("shows a final line break added as an inserted empty line, gutter included", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const extensions = [viewerBase({ readOnly: true }), changedLineGutters];
    const mv = new MergeView({
      a: { doc: "alpha\nbeta", extensions },
      b: { doc: "alpha\nbeta\n", extensions },
      parent,
      gutter: false,
      diffConfig: ideaDiffConfig("none", "words"),
    });
    const lines = [...mv.b.contentDOM.querySelectorAll(".cm-line")].map((l) => l.classList.contains("cm-diffLine"));
    const gutters = [...mv.b.dom.querySelectorAll(".cm-lineNumbers .cm-gutterElement:not([style*='hidden'])")]
      .filter((e) => e.textContent)
      .map((e) => e.classList.contains("cm-diffChangedGutter"));
    // IDEA compares lines without their breaks: "beta" is unchanged, the empty last line inserted.
    expect(lines).toEqual([false, false, true]);
    expect(gutters).toEqual(lines);
    expect(mv.b.contentDOM.querySelectorAll(".cm-diffLine-inserted")).toHaveLength(1);
    mv.destroy();
    parent.remove();
  });

  it("shows a last line removed as a deleted line only", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const extensions = [viewerBase({ readOnly: true }), diffWords];
    const mv = new MergeView({
      a: { doc: "keep\ngone", extensions },
      b: { doc: "keep", extensions },
      parent,
      highlightChanges: false,
      diffConfig: ideaDiffConfig("none", "words"),
    });
    await Promise.resolve();
    // "keep" loses its line break, which IDEA does not count as a change.
    expect([...mv.a.dom.querySelectorAll(".cm-diffLine")].map((e) => e.textContent)).toEqual(["gone"]);
    expect(mv.a.dom.querySelectorAll(".cm-diffLine-deleted")).toHaveLength(1);
    mv.destroy();
    parent.remove();
  });

  it("paints the unified view's words itself, in the inserted colour, one piece per line", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      doc: "f() {\n  return a + b\n    + c;\n}\n",
      extensions: [
        viewerBase({ readOnly: true }),
        diffWords,
        unifiedMergeView({
          original: "f() {\n  return a;\n}\n",
          highlightChanges: true,
          diffConfig: ideaDiffConfig("none", "words"),
        }),
      ],
    });
    const pieces = diffWordPieces(view);
    expect(pieces.every((p) => p.kind === "inserted")).toBe(true);
    // The fragment runs onto the next line: cut there, so each row's highlight follows its own line.
    expect(pieces.every((p) => view.state.doc.lineAt(p.from).number === view.state.doc.lineAt(p.to).number)).toBe(true);
    expect(pieces.map((p) => view.state.sliceDoc(p.from, p.to)).join("|")).toContain("|");
    view.destroy();
    parent.remove();
  });

  it("keeps word highlighting for a single-line replacement", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const mv = new MergeView({
      a: { doc: "before\nvalue = old\nafter\n", extensions: [viewerBase({ readOnly: true }), diffWords] },
      b: { doc: "before\nvalue = new\nafter\n", extensions: [viewerBase({ readOnly: true }), diffWords] },
      parent,
      highlightChanges: false,
      diffConfig: ideaDiffConfig("none", "words"),
    });
    // The left pane highlights its words once the right one exists.
    await Promise.resolve();
    expect(wordTexts(mv.a, "modified")).toEqual(["old"]);
    expect(wordTexts(mv.b, "modified")).toEqual(["new"]);
    mv.destroy();
    parent.remove();
  });

  it("paints whole inserted and deleted blocks of the unified viewer as blocks, without word marks", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      doc: "keep\nvalue = new\nmid\n  first();\n  second();\nend\n",
      parent,
      extensions: [
        viewerBase({ readOnly: true }),
        diffWords,
        unifiedChunkRows(false, true),
        unifiedMergeView({
          original: "dropped\nkeep\nvalue = old\nmid\nend\n  gone();\n  away();\n",
          highlightChanges: true,
          gutter: false,
          syntaxHighlightDeletions: false,
          mergeControls: false,
          diffConfig: ideaDiffConfig("none", "words"),
        }),
      ],
    });
    const texts = (selector: string) => [...view.dom.querySelectorAll(selector)].map((e) => e.textContent);
    // A whole block (IDEA's fragment without inner ones) has no words to compare: a full-width line tint only.
    expect(texts(".cm-diffLine-inserted:not(.cm-diffLine-fine)")).toEqual(["  first();", "  second();"]);
    expect(texts(".cm-changedText")).toEqual(["new"]);
    expect(texts(".cm-diffChunkRows-deleted > .cm-diffChunkRow")).toEqual([
      "dropped",
      "value = old",
      "  gone();",
      "  away();",
    ]);
    expect(texts(".cm-diffChunkWord")).toEqual(["old"]);
    // The old lines of the compared chunk take its lighter colour, whole deleted blocks the full one.
    expect(texts(".cm-diffWords .cm-diffChunkRows-fine")).toEqual(["value = old"]);
    view.destroy();
    parent.remove();
  });

  it("draws the unified viewer's other-side rows once, hanging wrapped parts at their indent", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const make = (onLeft: boolean, wraps: Extension) =>
      new EditorView({
        doc: "class A {\n    int b;\n}\n",
        parent,
        extensions: [
          viewerBase({ readOnly: true }),
          wraps,
          unifiedChunkRows(onLeft, true),
          unifiedMergeView({
            original: "class A {\n    int a;\n\tlong c;\n}\n",
            gutter: false,
            syntaxHighlightDeletions: false,
            mergeControls: false,
            diffConfig: ideaDiffConfig("none", "words"),
          }),
        ],
      });
    const rows = (view: EditorView, kind: string) =>
      [...view.dom.querySelectorAll<HTMLElement>(`.cm-diffChunkRows-${kind} > .cm-diffChunkRow`)].map((row) => [
        row.textContent,
        row.style.textIndent,
      ]);
    const view = make(false, codeSoftWraps(true, true));
    // The library's deletion widget is hidden in favour of ours, which carries the change bar.
    expect(view.dom.classList.contains("cm-diffOwnRows")).toBe(true);
    const bars = (selector: string) => view.dom.querySelectorAll(`.cm-changeGutter ${selector}`).length;
    expect([bars(".cm-deletedLineGutter"), bars(".cm-changedLineGutter")]).toEqual([1, 1]);
    expect(view.dom.querySelectorAll(".cm-gutter:not(.cm-changeGutter) .cm-gutterElement:empty")).toHaveLength(0);
    expect(rows(view, "deleted")).toEqual([
      ["    int a;", "calc(-1 * calc(4 * 1ch + 4 * var(--openidea-editor-letter-spacing, 0px)))"],
      ["\tlong c;", "calc(-1 * calc(4 * 1ch + 4 * var(--openidea-editor-letter-spacing, 0px)))"],
    ]);
    expect([...view.dom.querySelectorAll(".cm-diffChunkWord")].map((w) => w.textContent)).toEqual(["a;", "\tlong c"]);
    view.destroy();
    const plain = make(false, codeSoftWraps(true, false));
    expect(rows(plain, "deleted")).toEqual([
      ["    int a;", ""],
      ["\tlong c;", ""],
    ]);
    plain.destroy();
    const left = make(true, codeSoftWraps(true, true));
    expect(left.dom.classList.contains("cm-unified-left")).toBe(true);
    expect(rows(left, "inserted").map(([text]) => text)).toEqual(["    int a;", "\tlong c;"]);
    left.destroy();
    parent.remove();
  });

  it("gives a read-only side a tab stop and leaves an editable side alone", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const mv = new MergeView({
      a: { doc: "old\n", extensions: viewerBase({ readOnly: true }) },
      b: { doc: "new\n", extensions: viewerBase({ readOnly: false }) },
      parent,
    });
    expect(mv.a.contentDOM.getAttribute("contenteditable")).toBe("false");
    expect(mv.a.contentDOM.getAttribute("tabindex")).toBe("0");
    expect(mv.b.contentDOM.getAttribute("contenteditable")).toBe("true");
    expect(mv.b.contentDOM.hasAttribute("tabindex")).toBe(false);
    mv.destroy();
    parent.remove();
  });

  it("transfers a chunk between sides (>> / << / Revert)", () => {
    const a = doc("x\nold\ny\n");
    const b = doc("x\nnew\nnewer\ny\n");
    const [c] = Chunk.build(a, b);
    const toB = transferChunk(c!, "a", a, b);
    expect(b.replace(toB.from, toB.to, Text.of(toB.insert.split("\n"))).toString()).toBe("x\nold\ny\n");
    const toA = transferChunk(c!, "b", b, a);
    expect(a.replace(toA.from, toA.to, Text.of(toA.insert.split("\n"))).toString()).toBe("x\nnew\nnewer\ny\n");
  });

  it.each([
    ["a-to-b", "right", "{Enter}"],
    ["b-to-a", "left", " "],
    ["a-to-b", "right", "click"],
    ["b-to-a", "left", "click"],
  ] as const)("applies a chunk %s to the %s (%j)", async (direction, side, activation) => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    let mv: MergeView | null = null;
    mv = new MergeView({
      a: { doc: "1\nleft\n3\n" },
      b: { doc: "1\nright\n3\n" },
      parent,
      revertControls: "a-to-b",
      renderRevertControl: arrowControls(() => mv, { toA: true, toB: true, appends: true }),
    });
    try {
      const arrow = await vi.waitFor(() => {
        const button = parent.querySelector<HTMLButtonElement>(`.cm-diffArrow-${direction}`);
        expect(button).not.toBeNull();
        return button!;
      });
      expect(arrow.getAttribute("aria-label")).toContain(side);
      const user = userEvent.setup();
      if (activation === "click") {
        mv.b.focus();
        await user.click(arrow);
        expect(document.activeElement).toBe(mv.b.contentDOM);
      } else {
        arrow.focus();
        await user.keyboard(activation);
      }

      const expected = direction === "a-to-b" ? "1\nleft\n3\n" : "1\nright\n3\n";
      expect(mv.a.state.doc.toString()).toBe(expected);
      expect(mv.b.state.doc.toString()).toBe(expected);
      expect(mv.chunks).toHaveLength(0);
    } finally {
      mv.destroy();
      parent.remove();
    }
  });

  it.each([
    ["the lines of the other side", "1\nold\n3\n", "1\nnew\n3\n", "1\nnew\nold\n3\n", "1\nold\nnew\n3\n"],
    ["several lines", "1\na\nb\n3", "1\nc\n3", "1\nc\na\nb\n3", "1\na\nb\nc\n3"],
    ["at the end without a final line break", "1\nold", "1\nnew", "1\nnew\nold", "1\nold\nnew"],
    ["a whole document", "a", "b", "b\na", "a\nb"],
    ["before a final line break", "1\nold", "1\nnew\n", "1\nnew\nold\n", "1\nold\nnew\n"],
    ["to an empty side", "old", "", "old\n", "old\n"],
    ["no lines where a side has none", "1\n2\n3\n", "1\n3\n", "1\n3\n", "1\n2\n3\n"],
  ])("appends %s below a change", (_name, a, b, right, left) => {
    for (const diffConfig of [ideaDiffConfig("none", "words"), { scanLimit: 500 }]) {
      for (const source of ["a", "b"] as const) {
        const restored: boolean[] = [];
        const extensions = EditorView.updateListener.of((u) => restored.push(...u.transactions.map(restoresVcsText)));
        const mv = new MergeView({ a: { doc: a, extensions }, b: { doc: b, extensions }, diffConfig });
        appendChunk(mv, 0, source);
        // Text no version had is cleaned up on save.
        expect(restored).not.toContain(true);
        expect(mv.a.state.doc.toString()).toBe(source === "a" ? a : left);
        expect(mv.b.state.doc.toString()).toBe(source === "a" ? right : b);
        mv.destroy();
      }
    }
  });

  it.each([
    ["macos", { metaKey: true }, { ctrlKey: true }],
    ["windows", { ctrlKey: true }, { metaKey: true }],
  ] as const)("appends with the modifier key of %s held, and shows it", (os, held, other) => {
    const before = usePlatform.getState().os;
    usePlatform.setState({ os });
    const run = vi.fn();
    const buttons = hunkButtons("a", () => ({
      label: "Revert Change",
      icon: "diff-arrow-right",
      run,
      appendIcon: "diff-arrow-right-down",
    }));
    const mv = new MergeView({
      a: { doc: "old", extensions: buttons },
      b: { doc: "new" },
      parent: document.body,
    });
    try {
      const button = mv.a.dom.querySelector<HTMLButtonElement>('button[aria-label="Revert Change"]')!;
      const icon = () => button.querySelector("svg")!.dataset.icon;
      fireEvent.keyDown(window, held);
      expect(icon()).toBe("diff-arrow-right");
      fireEvent.mouseEnter(button, held);
      expect(button.title).toBe(`Revert Change\n${os === "macos" ? "⌘" : "Ctrl"}+Click to append`);
      expect(icon()).toBe("diff-arrow-right-down");
      fireEvent.mouseMove(button);
      expect(icon()).toBe("diff-arrow-right");
      fireEvent.keyDown(window, other);
      expect(icon()).toBe("diff-arrow-right");
      fireEvent.keyDown(window, held);
      expect(icon()).toBe("diff-arrow-right-down");
      fireEvent.keyUp(window);
      expect(icon()).toBe("diff-arrow-right");
      fireEvent.keyDown(window, held);
      fireEvent.blur(window);
      expect(icon()).toBe("diff-arrow-right");
      fireEvent.keyDown(window, held);
      fireEvent.mouseLeave(button);
      expect(icon()).toBe("diff-arrow-right");
      fireEvent.keyDown(window, held);
      expect(icon()).toBe("diff-arrow-right");

      fireEvent.click(button);
      fireEvent.click(button, other);
      fireEvent.click(button, { ...held, detail: 1 });
      fireEvent.click(button, { ...held, detail: 2 });
      expect(run.mock.calls).toEqual([[false], [false], [true]]);
    } finally {
      mv.destroy();
      usePlatform.setState({ os: before });
    }
  });

  it("appends with an arrow between the panes, and replaces where a side has no lines", async () => {
    const before = usePlatform.getState().os;
    usePlatform.setState({ os: "windows" });
    let mv: MergeView | null = null;
    mv = new MergeView({
      a: { doc: "1\nold\n3\n" },
      b: { doc: "1\nnew\n3\n" },
      parent: document.body,
      revertControls: "a-to-b",
      renderRevertControl: arrowControls(() => mv, { toA: false, toB: true, appends: true }),
      diffConfig: ideaDiffConfig("none", "words"),
    });
    try {
      const click = async (detail: number) => {
        const arrow = await vi.waitFor(() => {
          const button = mv!.dom.querySelector(".cm-diffArrow-a-to-b");
          expect(button).not.toBeNull();
          return button!;
        });
        fireEvent.mouseEnter(arrow, { ctrlKey: true });
        const shown = arrow.querySelector("svg")!.dataset.icon;
        fireEvent.click(arrow, { ctrlKey: true, detail });
        return shown;
      };
      expect(await click(1)).toBe("diff-arrow-right-down");
      expect(mv.b.state.doc.toString()).toBe("1\nnew\nold\n3\n");
      await click(2);
      expect(mv.b.state.doc.toString()).toBe("1\nnew\nold\n3\n");
      expect(await click(1)).toBe("diff-arrow-right");
      expect(mv.b.state.doc.toString()).toBe("1\nold\n3\n");
    } finally {
      mv.destroy();
      usePlatform.setState({ os: before });
    }
  });

  it("reverts a hovered chunk when its button is activated by the keyboard", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const diff = new MergeView({
      a: { doc: "1\nleft\n3\n" },
      b: { doc: "1\nright\n3\n", extensions: hoverRevert((_view, index) => applyChunk(diff, index, "a")) },
      parent,
    });
    try {
      vi.spyOn(diff.b, "posAtCoords").mockReturnValue(2);
      diff.b.contentDOM.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      const button = parent.querySelector<HTMLButtonElement>(".cm-diffHoverRevert");
      expect(button).not.toBeNull();
      button!.focus();
      await userEvent.setup().keyboard("{Enter}");
      expect(diff.b.state.doc.toString()).toBe("1\nleft\n3\n");
    } finally {
      diff.destroy();
      parent.remove();
    }
  });
});

describe("compare entry points", () => {
  it("Compare Files makes both sides live files", () => {
    const data = compareFilesData("/p/a.ts", "/p/b.ts");
    expect(sideFile(data.left, data.path)).toBe("/p/a.ts");
    expect(sideFile(data.right, data.path)).toBe("/p/b.ts");
    expect(diffTitle(data)).toBe("a.ts ↔ b.ts");
    const swapped = { ...data, left: data.right, right: data.left };
    expect(diffTitle(swapped)).toBe("b.ts ↔ a.ts");
    expect(diffTitle({ ...swapped, title: "Custom" })).toBe("Custom");
  });

  it("Compare with Clipboard: the file, or the selection", () => {
    const whole = clipboardDiffData("/p/a.ts", "clip", null);
    expect(whole.left).toEqual({ type: "text", text: "clip", label: "From Clipboard", editable: true });
    expect(sideFile(whole.right, whole.path)).toBe("/p/a.ts");
    expect(whole.right).toMatchObject({ label: "a.ts", labelDetail: "/p" });
    const sel = clipboardDiffData("/p/a.ts", "clip", { from: 2, to: 5, document: "a sel b" });
    expect(sideFile(sel.right, sel.path)).toBeNull();
    expect(sel.right).toMatchObject({ label: "Selection from a.ts", labelDetail: "/p" });
    expect(diffTitle(sel)).toBe("Clipboard ↔ a.ts (selection)");
  });

  it("text sides get distinct tabs per content; compareTexts arguments are validated", () => {
    const k1 = sideKey({ type: "text", text: "a", label: "Original" });
    const k2 = sideKey({ type: "text", text: "b", label: "Original" });
    expect(k1).not.toBe(k2);
    expect(
      parseTextsArg({ path: "/p/a", left: { text: "1", label: "L" }, right: { text: "2", label: "R" } }),
    ).toMatchObject({
      path: "/p/a",
    });
    expect(parseTextsArg({ path: "/p/a", left: { text: 1 } })).toBeNull();
    expect(diffInput(compareFilesData("/p/a", "/p/b")).key).toContain("file:/p/a");
  });
});

describe("oversized line comparison", () => {
  it("falls back to transferable chunks on initial comparison and either-side edits", () => {
    const a = doc("alpha\n".repeat(12000) + "beta\n".repeat(12000));
    const b = doc("beta\n".repeat(12000) + "alpha\n".repeat(12000));
    const config = ideaDiffConfig("none", "words");
    const built = Chunk.build(a, b, config);
    const editB = ChangeSet.of({ from: 0, insert: "header\n" }, b.length);
    const nextB = editB.apply(b);
    const updatedB = Chunk.updateB(built, a, nextB, editB, config);
    const editA = ChangeSet.of({ from: 0, insert: "other\n" }, a.length);
    const nextA = editA.apply(a);
    const updatedA = Chunk.updateA(built, nextA, b, editA, config);
    for (const [chunks, source, target] of [
      [built, a, b],
      [updatedB, a, nextB],
      [updatedA, nextA, b],
    ] as const) {
      expect(chunks.length).toBeGreaterThan(0);
      // No words compared: the unified viewer paints whole blocks, as for IDEA's own chunks.
      expect(chunks.every((chunk) => chunk.changes.length === 0)).toBe(true);
      let restored = target;
      for (const chunk of [...chunks].reverse()) {
        const edit = transferChunk(chunk, "a", source, restored);
        restored = restored.replace(edit.from, edit.to, doc(edit.insert));
      }
      expect(restored.toString()).toBe(source.toString());
    }
  }, 20000);
});
