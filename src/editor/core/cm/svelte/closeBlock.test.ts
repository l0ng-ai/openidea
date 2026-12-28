import { afterEach, describe, expect, it } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorSelection, EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { completedSyntaxState } from "@/test/syntax";
import { applySnippet, nextLiveSnippetField } from "../linkedSnippet";
import { baseExtensions, type SetupOptions } from "../setup";
import { svelte } from "./index";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An editor on `marked`, its caret at `|`, with the extensions of an editor tab. */
function editor(marked: string, { readOnly = false, extra = [] as Extension } = {}): EditorView {
  const doc = marked.replace("|", "");
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(marked.indexOf("|")),
      extensions: [
        baseExtensions({
          ctx: { doc: 1, path: "", language: "svelte", uiMode: null, readOnly },
          settings: undefined,
          info: { id: "svelte" } as SetupOptions["info"],
          indent: { tabSize: 2, insertSpaces: true },
          language: svelte(),
          docLength: doc.length,
          contributions: [],
        }),
        extra,
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

/** The document with `|` at the caret. */
function shown(v: EditorView): string {
  const { head } = v.state.selection.main;
  return `${v.state.sliceDoc(0, head)}|${v.state.sliceDoc(head)}`;
}

/** Types `text` key by key, `\n` as Enter, through the keymap and the input handlers. */
function type(v: EditorView, text: string): string {
  for (const key of text) {
    if (key === "\n") {
      runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
      continue;
    }
    const { from, to } = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(key), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, from, to, key, insert))) v.dispatch(insert());
  }
  return shown(v);
}

const typed = (marked: string, text: string) => type(editor(marked), text);

describe("the closing tag of a Svelte block", () => {
  it.each([
    ["{#if a}", "{/if}"],
    ["{#each items as { id, name }, i (id)}", "{/each}"],
    ["{#await load({ id: 1 }) then value}", "{/await}"],
    ["{#key value}", "{/key}"],
    ["{#snippet row(item)}", "{/snippet}"],
  ])("is added when %s is finished", (start, end) => {
    expect(typed("<p>|</p>", start)).toBe(`<p>${start}|${end}</p>`);
  });

  it("is added to a tag of several lines", () => {
    expect(typed("{#if a &&\n  b|", "}")).toBe("{#if a &&\n  b}|{/if}");
  });

  it("isn't added to a block that has one", () => {
    expect(typed("{#if a|\n  x\n{/if}", "}")).toBe("{#if a}|\n  x\n{/if}");
    expect(typed("{#if a|\n  {#if b}x{/if}\n{:else}\n  y\n{/if}", "}")).toBe(
      "{#if a}|\n  {#if b}x{/if}\n{:else}\n  y\n{/if}",
    );
  });

  it("isn't added to a block that has one after an unclosed block", () => {
    expect(typed("{#if x}\n<p/>\n{#if a|\n  y\n{/if}", "}")).toBe("{#if x}\n<p/>\n{#if a}|\n  y\n{/if}");
  });

  it("isn't added to one closed on its line", () => {
    expect(typed("{#if x}\n<p>{#if a|y{/if}</p>", "}")).toBe("{#if x}\n<p>{#if a}|y{/if}</p>");
  });

  it("isn't added between a block and its branch", () => {
    expect(typed("{#if a|\n  x\n{:else}\n  y", "}")).toBe("{#if a}|\n  x\n{:else}\n  y");
    expect(typed("{#key k}\n  {#if b|\n    x\n  {:else}\n    y\n{/key}", "}")).toBe(
      "{#key k}\n  {#if b}|\n    x\n  {:else}\n    y\n{/key}",
    );
    const twoElses = "{#if a}\n  {#if b|\n    x\n  {:else if c}\n    y\n  {:else}\n    y\n{:else}\n  z\n{/if}";
    expect(typed(twoElses, "}")).toBe(twoElses.replace("|", "}|"));
  });

  it("is added to a block inside one of the same kind", () => {
    expect(typed("{#if a}\n  |\n{/if}", "{#if b}")).toBe("{#if a}\n  {#if b}|{/if}\n{/if}");
    expect(typed("{#each a as b}\n  |\n{:else}\n  x\n{/each}", "{#if b}")).toBe(
      "{#each a as b}\n  {#if b}|{/if}\n{:else}\n  x\n{/each}",
    );
  });

  it.each([
    ["{#if a}|\n{/if}", "{#if b}", "{/if}"],
    ["{#if a}\n|\n{/if}", "{#if b}", "{/if}"],
    ["{#each a as b}<tr>|</tr>\n{/each}", "{#each b as c}", "{/each}"],
  ])("is added in %j, at the indentation of the outer block", (marked, start, end) => {
    expect(typed(marked, start)).toBe(marked.replace("|", `${start}|${end}`));
  });

  it("isn't added after a brace inside the tag", () => {
    expect(typed("|", "{#if has({ a }")).toBe("{#if has({ a }|)}");
  });

  it("isn't added after other tags", () => {
    expect(typed("|", "{value}")).toBe("{value}|");
    expect(typed("|", "{@render row()}")).toBe("{@render row()}|");
    expect(typed("|", "{#unknown a}")).toBe("{#unknown a}|");
    expect(typed("{#if a}\n|\n{/if}", "{:else if b}")).toBe("{#if a}\n{:else if b}|\n{/if}");
  });

  it("isn't added in scripts, comments and attributes", () => {
    expect(typed("<script>\n  // {#if a|\n</script>", "}")).toBe("<script>\n  // {#if a}|\n</script>");
    expect(typed("<!-- {#if a| -->", "}")).toBe("<!-- {#if a}| -->");
    expect(typed('<p class="{#if a|"></p>', "}")).toBe('<p class="{#if a}|"></p>');
  });

  it("ignores the blocks in comments and scripts", () => {
    expect(typed("|\n<!-- {/if} -->", "{#if a}")).toBe("{#if a}|{/if}\n<!-- {/if} -->");
  });

  it("isn't added at several carets or in a read-only editor", () => {
    const several = editor("{#if a|\n{#if b");
    several.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(6), EditorSelection.cursor(13)]) });
    type(several, "}");
    expect(several.state.doc.toString()).not.toContain("{/if}");
    several.destroy();
    const readOnly = editor("{#if a|", { readOnly: true });
    const handlers = readOnly.state.facet(EditorView.inputHandler);
    handlers.some((h) => h(readOnly, 6, 6, "}", () => readOnly.state.update({})));
    expect(shown(readOnly)).toBe("{#if a|");
  });

  it("is replaced by the one typed before it", () => {
    expect(typed("|", "{#if a}x{/if}")).toBe("{#if a}x{/if}|");
    expect(typed("{#if a}\n  x\n  |{/if}", "{/if}")).toBe("{#if a}\n  x\n{/if}|");
    expect(typed("|", "{#if a}\nx\n{/if}")).toBe("{#if a}\n  x\n{/if}|");
    expect(typed("{#if a}x|\n{/if}", "{/if}")).toBe("{#if a}x{/if}|");
  });

  it("isn't mixed up with a regular expression", () => {
    expect(typed("{#if a}x{/if|{ /if/.test(v)}", "}")).toBe("{#if a}x{/if}|{ /if/.test(v)}");
    expect(typed("|\n{ /if/.test(v)}", "{#if a}")).toBe("{#if a}|{/if}\n{ /if/.test(v)}");
  });

  it("is added without a separate caret move, which would cancel the inline completion", () => {
    const moves: boolean[] = [];
    const v = editor("{#if a|", { extra: EditorView.updateListener.of((u) => void moves.push(u.docChanged)) });
    type(v, "}");
    expect(moves).not.toContain(false);
  });

  it("is taken out with the brace by one undo", () => {
    const v = editor("{#if a|");
    type(v, "}");
    undo(v);
    expect(shown(v)).toBe("{#if a|");
  });

  it.each(["", "<p></p>"])("isn't repeated by Vim's `.` when typed before '%s'", (after) => {
    const v = editor(`|${after}\n\nend`, {
        extra: [vim(), EditorView.editorAttributes.of({ "data-openidea-vim": "true" })],
      }),
      cm = getCM(v)!;
    Vim.handleKey(cm, "i", "user");
    type(v, "{#if a}x");
    for (const key of ["<Esc>", "G", "."]) Vim.handleKey(cm, key, "user");
    expect(v.state.doc.toString()).toBe(`{#if a}x{/if}${after}\n\nxend`);
  });
});

describe("the closing tag typed as `{/`", () => {
  it.each(["if a", "each items as item", "await load()", "key value", "snippet row(item)"])(
    "is completed for {#%s}",
    (start) => {
      const name = start.split(" ")[0];
      expect(typed(`{#${start}}<p/>|`, "{/")).toBe(`{#${start}}<p/>{/${name}}|`);
      expect(typed(`{#${start}}<p/>|<p/>`, "{/")).toBe(`{#${start}}<p/>{/${name}}|<p/>`);
    },
  );

  it("is completed with and without the added brace", () => {
    expect(typed("{#if a}x{|}", "/")).toBe("{#if a}x{/if}|");
    expect(typed("{#if a}x{|", "/")).toBe("{#if a}x{/if}|");
  });

  it("gets the block's indentation", () => {
    expect(typed("<div>\n  {#if a}\n    x\n    |\n</div>", "{/")).toBe("<div>\n  {#if a}\n    x\n  {/if}|\n</div>");
  });

  it("closes the innermost open block", () => {
    expect(typed("{#if a}\n{#each b as c}{c}{/each}\n|", "{/")).toBe("{#if a}\n{#each b as c}{c}{/each}\n{/if}|");
    expect(typed("{#if a}\n  {#each b as c}\n  |\n{/if}", "{/")).toBe("{#if a}\n  {#each b as c}\n  {/each}|\n{/if}");
    expect(typed("{#if a}\n  {#if b}\n    x\n  |\n{/if}", "{/")).toBe("{#if a}\n  {#if b}\n    x\n  {/if}|\n{/if}");
    expect(typed("{#if a}{#if b}x|{/if}", "{/")).toBe("{#if a}{#if b}x{/if}|{/if}");
  });

  it("is completed after a branch", () => {
    expect(typed("{#if a}x{:else if b}y{:else}z|", "{/")).toBe("{#if a}x{:else if b}y{:else}z{/if}|");
    expect(typed("{#if a}\n  x\n{:else}\n  y\n|", "{/")).toBe("{#if a}\n  x\n{:else}\n  y\n{/if}|");
  });

  it("isn't completed when the block has one", () => {
    expect(typed("{#if a}|{/if}", "{/")).toMatch(/^\{#if a\}\{\/\|\}?\{\/if\}$/);
    expect(typed("{#if a}\n  x\n  |\n{/if}", "{/")).toBe("{#if a}\n  x\n  {/|}\n{/if}");
    expect(typed("{#if a}\n  |\n{:else}\n  y\n{/if}", "{/")).toBe("{#if a}\n  {/|}\n{:else}\n  y\n{/if}");
    // The block above has none, but the tag below is indented as this one.
    expect(typed("{#if x}\n<p/>\n  {#if a}\n    y\n    |\n  {/if}", "{/")).toBe(
      "{#if x}\n<p/>\n  {#if a}\n    y\n    {/|}\n  {/if}",
    );
  });

  it("isn't completed in an empty block that has one", () => {
    expect(typed("{#if x}\n<p/>\n{#if a}\n  |\n{/if}", "{/")).toBe("{#if x}\n<p/>\n{#if a}\n  {/|}\n{/if}");
  });

  it("isn't typed over, like the end of an HTML tag", () => {
    expect(typed("{#if a}x|", "{/if}")).toBe("{#if a}x{/if}if}|");
    expect(typed("<p>x|", "</p>")).toBe("<p>x</p>p>|");
  });

  it("isn't completed without an open block", () => {
    expect(typed("<p>|</p>", "{/")).toMatch(/^<p>\{\/\|\}?<\/p>$/);
    expect(typed("{#if a}x{/if}\n|", "{/")).toBe("{#if a}x{/if}\n{/|}");
    expect(typed("|\n{#if a}", "{/")).toBe("{/|}\n{#if a}");
  });

  it("isn't completed before a name", () => {
    expect(typed("{#if a}x{|if}", "/")).toBe("{#if a}x{/|if}");
  });

  it("isn't completed outside markup", () => {
    for (const [before, after] of [
      ["{#if a}<script>const a = {", "}</script>"],
      ["{#if a}<!-- {", "} -->"],
      ["{#if a}<p title={", "}></p>"],
      ['{#if a}<p title="{', '}"></p>'],
      ['{#if a}{"{', '}"}'],
      ["{#if a}<p on:click={() => {", "}}/>"],
      ["{#if a}<p on:click={() => {\n  b();\n  if (c) {", "}\n}}/>"],
      ["{#if a}{items.map(() => {", "})}"],
      ["{#if a}{@const f = () => {", "}}"],
    ]) {
      expect(typed(`${before}|${after}`, "/")).toBe(`${before}/|${after}`);
    }
  });

  it("isn't completed by another slash", () => {
    expect(typed("{#if a}x{b |}", "/")).toBe("{#if a}x{b /|}");
    expect(typed("{#if a}<br |>", "/")).toBe("{#if a}<br /|>");
  });

  it("isn't completed at several carets or in a read-only editor", () => {
    const several = editor("{#if a}{|}\n{}");
    several.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(8), EditorSelection.cursor(11)]) });
    type(several, "/");
    expect(several.state.doc.toString()).toBe("{#if a}{/}\n{/}");
    several.destroy();
    const readOnly = editor("{#if a}{|}", { readOnly: true });
    const handlers = readOnly.state.facet(EditorView.inputHandler);
    handlers.some((h) => h(readOnly, 8, 8, "/", () => readOnly.state.update({})));
    expect(shown(readOnly)).toBe("{#if a}{|}");
  });

  it.each(["{#if a}x|", "{#if a}x|<p></p>", "{#if a}\n  x\n  |"])("isn't repeated by Vim's `.` after %j", (start) => {
    const v = editor(`${start}\n\nend`, {
        extra: [vim(), EditorView.editorAttributes.of({ "data-openidea-vim": "true" })],
      }),
      cm = getCM(v)!;
    Vim.handleKey(cm, start.endsWith("|") ? "a" : "i", "user");
    type(v, "{/z");
    for (const key of ["<Esc>", "G", "."]) Vim.handleKey(cm, key, "user");
    const doc = v.state.doc.toString();
    expect(doc).toContain("{/if}z");
    expect(doc.split("\n").at(-1)).toBe(start.endsWith("|") ? "eznd" : "zend");
  });

  it("is taken out by one undo", () => {
    const v = editor("{#if a}x{|}");
    type(v, "/");
    undo(v);
    expect(v.state.doc.toString()).toBe("{#if a}x{}");
  });
});

describe("Enter in a Svelte block", () => {
  it("opens an indented line between the tags", () => {
    expect(typed("<div>\n  |\n</div>", "{#if a}\nx")).toBe("<div>\n  {#if a}\n    x|\n  {/if}\n</div>");
    expect(typed("  {#if a &&\n    b}|{/if}", "\n")).toBe("  {#if a &&\n    b}\n    |\n  {/if}");
  });

  it("goes to the next field of a live template", () => {
    const v = editor("|", { extra: Prec.high(keymap.of([{ key: "Enter", run: nextLiveSnippetField }])) });
    applySnippet(v, [{ from: 0, to: 0, snippet: "{#if ${1:a}}${2}{/if} ${1:a} ${3:z}" }]);
    nextLiveSnippetField(v);
    type(v, "\n");
    const { from, to } = v.state.selection.main;
    expect(v.state.sliceDoc(from, to)).toBe("z");
  });

  it("opens a line in a field of a completion", () => {
    const v = editor("|");
    applySnippet(v, [{ from: 0, to: 0, snippet: "<div>${1}</div>${2}" }], { label: "div" });
    expect(type(v, "{#if a}\nx")).toBe("<div>{#if a}\n  x|\n{/if}</div>");
  });

  it("leaves other places alone", () => {
    expect(typed("{#if a}x|{/if}", "\n")).toBe("{#if a}x\n|{/if}");
    expect(typed("{a}|{b}", "\n")).toBe("{a}\n|{b}");
  });
});
