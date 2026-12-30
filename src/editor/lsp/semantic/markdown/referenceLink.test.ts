import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { markdownSupport } from "@/editor/core/cm/markdown";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const views: EditorView[] = [];

await ensureLanguageSemantics("markdown");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `marked` with the caret at `¦`. */
function mount(marked: string, readOnly = false) {
  const caret = marked.indexOf("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/a.md", language: "markdown", uiMode: "Markdown", readOnly };
  const state = EditorState.create({
    doc: marked.replace("¦", ""),
    selection: { anchor: caret },
    extensions: [lspDoc.of(ctx), markdownSupport(() => null)],
  });
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const intention = (view: EditorView, label: string) =>
  languageSemantics("markdown")
    ?.intentions?.(view)
    .find((i) => i.label === label);

/** The text after the action with the caret at `¦`, or null when it is not offered. */
function run(marked: string, label: string): string | null {
  const view = mount(marked);
  const found = intention(view, label);
  if (!found) return null;
  void found.run();
  const text = view.state.doc.toString();
  const { head } = view.state.selection.main;
  return `${text.slice(0, head)}¦${text.slice(head)}`;
}

const toReference = (marked: string) => run(marked, "Convert to reference link");
const toInline = (marked: string) => run(marked, "Convert to inline link")?.replace("¦", "") ?? null;

describe("Markdown Convert to reference link", () => {
  it("moves the address and the title to a definition at the end of the file", () => {
    expect(toReference('See [the d¦ocs](https://a.io/x "T") now.\n\nEnd.\n')).toBe(
      'See [the docs][¦the-docs] now.\n\nEnd.\n\n[the-docs]: https://a.io/x "T"\n',
    );
    expect(toReference("[a](¦u)")).toBe("[a][¦a]\n\n[a]: u");
  });

  it("converts every link with the same address and title", () => {
    expect(toReference('[a](u "t") ![i](u "t") [b](u) [c](v)\n\n- > [*d*](<u¦> \'t\')\n')).toBe(
      "[a][d] ![i](u \"t\") [b](u) [c](v)\n\n- > [*d*][¦d]\n\n[d]: <u> 't'\n",
    );
    expect(toReference("[a¦](<x y>) [b](x%20y)")).toBe("[a][¦a] [b][a]\n\n[a]: <x y>");
  });

  it("uses the definition that has the address and the title", () => {
    expect(toReference('[a¦](u "t")\n\n[x]: u\n[y]: u "t"\n')).toBe('[a][¦y]\n\n[x]: u\n[y]: u "t"\n');
    // The second definition of a label is not in use.
    expect(toReference("[a¦](u)\n\n[x]: v\n[x]: u")).toBe("[a][¦a]\n\n[x]: v\n[x]: u\n\n[a]: u");
    expect(toReference("[a¦](u)\n\n[^x]: u")).toBe("[a][¦a]\n\n[^x]: u\n\n[a]: u");
  });

  it("reads the address and not a URL in the text", () => {
    expect(toReference("[me@a.io¦](mailto:me@a.io)")).toBe("[me@a.io][¦me-a-io]\n\n[me-a-io]: mailto:me@a.io");
    expect(toReference("[https://a.io¦](u) [https://a.io](v)")).toBe(
      "[https://a.io][¦https-a-io] [https://a.io](v)\n\n[https-a-io]: u",
    );
    expect(toReference("[https://a.io¦]()")).toBeNull();
  });

  it.each([
    ["[Hello, **World** `x`](u)", "hello-world-x"],
    ["[Документация](u)", "документация"],
    ["[a very long text of a link here](u)", "a-very-long-text-of-a-li"],
    ["[!!!](https://me@www.a.io:80/p)", "www-a-io"],
    ["[!!!](u)", "ref"],
    ["[\\[1\\]](//a.io)", "a-io"],
  ])("names the label after the text or the host: %s", (link, label) => {
    expect(toReference(`¦${link}`)).toContain(`[¦${label}]`);
  });

  it("takes no label that brackets in the file have", () => {
    expect(toReference("[a¦](u)\n\n[A]: v")).toBe("[a][¦a-1]\n\n[A]: v\n[a-1]: u");
    expect(toReference("[a¦](u) [a] [z][a-1]")).toBe("[a][¦a-2] [a] [z][a-1]\n\n[a-2]: u");
    expect(toReference("[a¦](u) [y][a](v)")).toBe("[a][¦a-1] [y][a](v)\n\n[a-1]: u");
    expect(toReference("- [x] [x¦](u)")).toBe("- [x] [x][¦x-1]\n\n[x-1]: u");
  });

  it.each(["```\ncode\n", "~~~\n\n[b](c)", "<!-- note\n", "<script>\nx"])(
    "puts the definition before an unclosed block: %j",
    (block) => expect(toReference(`[a¦](u)\n\n${block}`)).toBe(`[a][¦a]\n\n[a]: u\n\n${block}`),
  );

  it("separates the definition from the text above an unclosed block", () => {
    expect(toReference("[a¦](u)\n```\ncode")).toBe("[a][¦a]\n\n[a]: u\n\n```\ncode");
  });

  it.each(["```\ncode\n```\n", "<!-- note -->", "> ```\n> code", "- item\n"])(
    "puts the definition after a closed block: %j",
    (block) =>
      expect(toReference(`[a¦](u)\n\n${block}`)).toBe(
        `[a][¦a]\n\n${block.trimEnd()}\n\n[a]: u${block.endsWith("\n") ? "\n" : ""}`,
      ),
  );

  it("works with brackets in code and in a table", () => {
    expect(toReference("[`a[]`¦](u)")).toBe("[`a[]`][¦a]\n\n[a]: u");
    expect(toReference("| a |\n|---|\n| [x¦](u) |\n")).toBe("| a |\n|---|\n| [x][¦x] |\n\n[x]: u\n");
  });

  it.each([
    "te¦xt [a](u)",
    "![a¦](u)",
    "[![a¦](u)](v)",
    "[a¦]()",
    "[¦](u)",
    "[a [b] ¦](u)",
    "[^a¦](u)",
    "[x][y][a¦](u)",
    "<https://a¦.io>",
    "`[a¦](u)`",
    "```md\n[a¦](u)\n```",
    "---\nk: '[a¦](u)'\n---\n",
    '[a¦](u "one\ntwo")',
    "| a |\n|---|\n| [x¦](u\\|v) |",
    "[a¦][b]\n\n[b]: u",
  ])("is not offered on %j", (marked) => expect(toReference(marked)).toBeNull());
});

describe("Markdown Convert to inline link", () => {
  it("converts every form of a reference and deletes the definition", () => {
    expect(toInline('[a¦][Doc  s] [doc s] [doc S][] ![i][doc s] [z]\n\n[doc s]: <u v> "t"\n')).toBe(
      '[a](<u v> "t") [doc s](<u v> "t") [doc S](<u v> "t") ![i](<u v> "t") [z]\n',
    );
    expect(toInline("![i¦][a]\n\n[a]: u")).toBe("![i](u)");
  });

  it.each([
    ["[a¦]\n\n[a]: u\n\nEnd.\n", "[a](u)\n\nEnd.\n"],
    ["[a¦]\n\n[b]: v\n[a]: u\n[c]: w\n", "[a](u)\n\n[b]: v\n[c]: w\n"],
    ["[a¦]\n\n[a]: u\n[c]: w\n", "[a](u)\n\n[c]: w\n"],
    ["[a]:\n  u\n  't'\n\n[a¦]", "[a](u 't')"],
    ["# H\n[a]: u\ntext [a¦]", "# H\ntext [a](u)"],
  ])("leaves one blank line where the definition was: %j", (before, after) => expect(toInline(before)).toBe(after));

  it.each([
    ["- [a¦]\n\n[a]: u\n\n- b", "- [a](u)\n\n[a]: u\n\n- b"],
    ["- [a¦]\n\n[a]: u\n\n      code", "- [a](u)\n\n[a]: u\n\n      code"],
    ["[a¦]\n\n[b]: v\n[a]: u 't'\n(text)", "[a](u 't')\n\n[b]: v\n[a]: u 't'\n(text)"],
    ["[a¦]\n\n> [a]: u\n> text", "[a](u)\n\n> [a]: u\n> text"],
  ])("keeps the definition that separates blocks or is inside one: %j", (before, after) =>
    expect(toInline(before)).toBe(after),
  );

  it.each([
    ["[a¦].[^1]\n\n[^1]: [b][a]\n\n[a]: u", "[a](u).[^1]\n\n[^1]: [b][a]\n\n[a]: u"],
    ["[a¦].[^1]\n\n[^1]: x y\n\n    [A][]\n\n[a]: u", "[a](u).[^1]\n\n[^1]: x y\n\n    [A][]\n\n[a]: u"],
    ["[a]: u\n\n---\n\n[a¦]\n\n---", "[a]: u\n\n---\n\n[a](u)\n\n---"],
  ])("keeps a definition that is still needed: %j", (before, after) => expect(toInline(before)).toBe(after));

  it("tells a definition in a quote from the text of the footnote above it", () => {
    expect(toInline("[a¦]\n\n[^1]: note\n> [a]: u\n\n[a]: v")).toBe("[a](u)\n\n[^1]: note\n> [a]: u\n\n[a]: v");
  });

  it("finds a label that is wrapped in a block quote", () => {
    expect(toInline("[x][long label¦]\n\n> text [long\n> label]\n\n[long label]: u")).toBe(
      "[x](u)\n\n> text [long\n> label](u)",
    );
  });

  it("uses the first definition of a label", () => {
    expect(toInline("[a¦]\n\n[a]: u\n\n[A]: v")).toBe("[a](u)\n\n[a]: u\n\n[A]: v");
  });

  it.each([
    "[a¦]",
    "[a¦][b]\n\n[a]: u",
    "[^a¦]\n\n[^a]: u",
    "[a¦](u)\n\n[a]: u",
    "[a¦]\n\n[a]: f(oo",
    "[a¦]\n\n[^1]: note\n[b]: v\n[a]: u",
    "[a¦]\n\n[a]: u 'one\ntwo'",
    "[x][y][a¦]\n\n[a]: u",
    "[a¦][b *c*](u)\n\n[a]: u",
    "[a](<u\\>v>) [b][a¦]\n\n[a]: u",
    "[^1¦][a]\n\n[^1]: note\n\n[a]: u",
    "| a |\n|---|\n| [a¦] |\n\n[a]: u|v",
    "| a |\n|---|\n| ***[a¦]*** |\n\n[a]: u|v",
    "`[a¦]`\n\n[a]: u",
  ])("is not offered on %j", (marked) => expect(toInline(marked)).toBeNull());
});

describe("Markdown link conversions", () => {
  it("are not offered in a read-only file or with a selection", () => {
    expect(intention(mount("[a¦](u)", true), "Convert to reference link")).toBeUndefined();
    const view = mount("[a¦](u)");
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    expect(intention(view, "Convert to reference link")).toBeUndefined();
  });

  it("convert the text as it is when they run", () => {
    const view = mount("[a¦](u)");
    const found = intention(view, "Convert to reference link")!;
    view.dispatch({ changes: { from: 0, insert: "[b](u) " } });
    void found.run();
    expect(view.state.doc.toString()).toBe("[b][a] [a][a]\n\n[a]: u");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length } });
    void found.run();
    expect(view.state.doc.toString()).toBe("");
  });
});
