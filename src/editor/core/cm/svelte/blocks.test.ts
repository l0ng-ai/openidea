import { describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  IndentContext,
  ensureSyntaxTree,
  foldable,
  foldedRanges,
  getIndentation,
  syntaxTree,
} from "@codemirror/language";
import { foldingExtension } from "../folding";
import { svelte } from "./index";

function make(doc: string, extensions: Extension = []): EditorState {
  const state = EditorState.create({ doc, extensions: [svelte(), extensions] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // The finished parse reaches syntaxTree(state) with the next transaction.
  return state.update({}).state;
}

/** `line: folded text` for each line that folds. */
function folds(doc: string): string[] {
  const state = make(doc),
    out: string[] = [];
  for (let n = 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n),
      fold = foldable(state, line.from, line.to);
    if (fold) out.push(`${n}: ${state.sliceDoc(fold.from, fold.to).replace(/\n/g, "⏎")}`);
  }
  return out;
}

/** The indentation Enter gives after `|` in `doc`. */
function enterIndent(doc: string): number | null {
  const pos = doc.indexOf("|"),
    state = make(doc.replace("|", ""));
  return getIndentation(new IndentContext(state, { simulateBreak: pos, simulateDoubleBreak: false }), pos);
}

/** The indentation of each line of `doc`, as reindenting gives it. */
function reindent(doc: string): number[] {
  const state = make(doc),
    out: number[] = [];
  for (let n = 1; n <= state.doc.lines; n++) out.push(getIndentation(state, state.doc.line(n).from) ?? -1);
  return out;
}

describe("Svelte blocks", () => {
  it("folds a block from its opening tag to its closing one", () => {
    expect(folds("{#if a}\n  <p>x</p>\n{/if}")).toEqual(["1: ⏎  <p>x</p>⏎"]);
    expect(folds("<ul>\n  {#each items as item (item.id)}\n    <li>{item}</li>\n  {/each}\n</ul>")).toEqual([
      "1: ⏎  {#each items as item (item.id)}⏎    <li>{item}</li>⏎  {/each}⏎",
      "2: ⏎    <li>{item}</li>⏎  ",
    ]);
  });

  it("folds each branch up to the next one", () => {
    expect(folds("{#if a}\n  x\n{:else if b}\n  y\n{:else}\n  z\n{/if}")).toEqual(["1: ⏎  x⏎", "3: ⏎  y⏎", "5: ⏎  z⏎"]);
    expect(folds("{#await p}\n  …\n{:then v}\n  {v}\n{:catch e}\n  {e}\n{/await}")).toEqual([
      "1: ⏎  …⏎",
      "3: ⏎  {v}⏎",
      "5: ⏎  {e}⏎",
    ]);
  });

  it("pairs nested blocks and blocks across elements", () => {
    const doc = [
      "{#key k}",
      "  <div>",
      "    {#snippet row(x)}",
      "      {#if x}",
      "        {x}",
      "      {/if}",
      "    {/snippet}",
      "  </div>",
      "{/key}",
    ].join("\n");
    expect(folds(doc).map((f) => f.slice(0, f.indexOf(":")))).toEqual(["1", "2", "3", "4"]);
    const state = make(doc);
    const key = foldable(state, 0, state.doc.line(1).to)!;
    expect(state.sliceDoc(key.to, key.to + 6)).toBe("{/key}");
    const snippet = state.doc.line(3);
    expect(state.sliceDoc(foldable(state, snippet.from, snippet.to)!.to).trimStart()).toMatch(/^\{\/snippet\}/);
  });

  it("leaves one-line, unclosed and mismatched blocks alone", () => {
    expect(folds("{#if a}x{/if}")).toEqual([]);
    expect(folds("{#if a}\n  x\n")).toEqual([]);
    expect(folds("{#if a}\n  x\n{/each}")).toEqual([]);
    // A closing tag closes the unclosed blocks inside its own.
    expect(folds("{#if a}\n  {#each xs as x}\n    {x}\n{/if}")).toEqual(["1: ⏎  {#each xs as x}⏎    {x}⏎"]);
  });

  it("ignores block-like text that is not a block", () => {
    expect(folds('<script>\n  const s = "{#if a}\\n";\n</script>\n<!-- {#if a}\n -->\n{/if}')).toEqual([
      '1: ⏎  const s = "{#if a}\\n";⏎',
    ]);
  });

  it("indents the body of a block on Enter", () => {
    expect(enterIndent("{#if a}|")).toBe(2);
    expect(enterIndent("<div>\n  {#each xs as x}|\n</div>")).toBe(4);
    expect(enterIndent("{#if a}\n  x|\n{/if}")).toBe(2);
    expect(enterIndent("{#if a}|{/if}")).toBe(0);
    expect(enterIndent("<div>\n  {#if a}\n    x\n  {/if}|\n</div>")).toBe(2);
    // An element in the body indents its own content.
    expect(enterIndent("{#if a}\n  <p>|\n  </p>\n{/if}")).toBe(4);
    expect(enterIndent("{#if a}\n  <p>|</p>\n{/if}")).toBe(2);
  });

  it("lines branches and the closing tag up with the opening one", () => {
    const doc = [
      "<div>",
      "{#if a}",
      "<p>",
      "x",
      "</p>",
      "{:else}",
      "{#each xs as x}",
      "{x}",
      "{/each}",
      "{/if}",
      "</div>",
    ].join("\n");
    // Each line follows the one above it as it would once reindented.
    let state = make(doc);
    for (let n = 1; n <= state.doc.lines; n++) {
      const line = state.doc.line(n),
        indent = getIndentation(state, line.from) ?? 0,
        current = /^\s*/.exec(line.text)![0].length;
      state = make(
        state
          .update({ changes: { from: line.from, to: line.from + current, insert: " ".repeat(indent) } })
          .state.doc.toString(),
      );
    }
    expect(state.doc.toString()).toBe(
      [
        "<div>",
        "  {#if a}",
        "    <p>",
        "      x",
        "    </p>",
        "  {:else}",
        "    {#each xs as x}",
        "      {x}",
        "    {/each}",
        "  {/if}",
        "</div>",
      ].join("\n"),
    );
  });

  it("keeps HTML's indentation inside scripts and around unclosed blocks", () => {
    expect(reindent("<script>\n{#if a}\nx\n</script>")).toEqual(reindent("<script>\n\nx\n</script>"));
    expect(reindent("<div>\n  {#if a}\n</div>\nx")).toEqual([0, 2, 0, 0]);
  });

  it("leaves lines past the parsed part alone", () => {
    const block = ["{#if a}", "  <div>", "    {#each xs as x}", "      {x}", "    {/each}", "  </div>", "{/if}\n"];
    const state = EditorState.create({ doc: block.join("\n").repeat(2000), extensions: svelte() });
    expect(syntaxTree(state).length).toBeLessThan(state.doc.length);
    expect(getIndentation(state, state.doc.length)).toBeNull();
  });

  it("reindents a branch or closing tag as it is typed", () => {
    const state = make("{#if a}\n  x\n  "),
      reindents = (line: string) =>
        state.languageDataAt<RegExp>("indentOnInput", state.doc.length).some((r) => r.test(line));
    expect(reindents("  {:else}")).toBe(true);
    expect(reindents("  {/if}")).toBe(true);
    expect(reindents("  {x}")).toBe(false);
    // `{/*` starts a comment, not a closing tag.
    expect(reindents("  {/* x */}")).toBe(false);
  });

  it("shows fold arrows in the editor's gutter", () => {
    const doc = "<div>\n  {#if a}\n    <p>x</p>\n  {:else}\n    y\n  {/if}\n</div>";
    const view = new EditorView({ state: make(doc, foldingExtension(true, "always")), parent: document.body });
    try {
      const opens = [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-openidea-foldOpen")];
      expect(opens).toHaveLength(3);
      opens[1]!.click();
      const fold = foldedRanges(view.state).iter();
      expect(view.state.sliceDoc(fold.from - 7, fold.to + 7)).toBe("{#if a}\n    <p>x</p>\n  {:else}");
    } finally {
      view.destroy();
    }
  });
});
