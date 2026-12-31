import { history, undo } from "@codemirror/commands";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { linkSpacesInspection, loadLinksWithSpaces } from "./linkSpaces";
import { renderMarkdown } from "./render";

const PATH = "/dev/acme-api/README.md";

describe("links with spaces", () => {
  /** `text` with each warning in «», and `text` after all fixes. */
  const check = async (text: string) => {
    const doc = Text.of(text.split("\n"));
    const problems = (await loadLinksWithSpaces())(doc);
    let marked = text;
    for (const { from, to } of problems.toSorted((a, b) => b.from - a.from))
      marked = `${marked.slice(0, from)}«${marked.slice(from, to)}»${marked.slice(to)}`;
    const fixed = EditorState.create({ doc })
      .update({ changes: problems.map((p) => p.changes) })
      .newDoc.toString();
    return [marked, fixed];
  };

  it.each([
    ["a link", "See [it](some file.md).", "See [it](«some file.md»).", "See [it](some%20file.md)."],
    ["an image", "![](my logo.png)", "![](«my logo.png»)", "![](my%20logo.png)"],
    ["a folder", "[a](some dir/)", "[a](«some dir/»)", "[a](some%20dir/)"],
    [
      "one with an anchor",
      "[a](some dir/some file.md#part)",
      "[a](«some dir/some file.md#part»)",
      "[a](some%20dir/some%20file.md#part)",
    ],
    ["one with a title", '[a](b c.md "T (1)")', '[a](«b c.md» "T (1)")', '[a](b%20c.md "T (1)")'],
    ["one with a title in single quotes", "[a](b c.md 'T u')", "[a](«b c.md» 'T u')", "[a](b%20c.md 'T u')"],
    [
      "one with a parenthesis in the title",
      '[a](b c.md "T :) u") [a](b c.md "T \\" u")',
      '[a](«b c.md» "T :) u") [a](«b c.md» "T \\" u")',
      '[a](b%20c.md "T :) u") [a](b%20c.md "T \\" u")',
    ],
    ["one with a title and a size", '![a](b c.png "T" =10x)', '![a](«b c.png» "T" =10x)', '![a](b%20c.png "T" =10x)'],
    ["a file without an extension", "[a](./b c (1)/d e)", "[a](«./b c (1)/d e»)", "[a](./b%20c%20(1)/d%20e)"],
    ["an apostrophe", "[a](Ann's b.md)", "[a](«Ann's b.md»)", "[a](Ann's%20b.md)"],
    ["one with an image size", "![a](b c.png =10x20)", "![a](«b c.png» =10x20)", "![a](b%20c.png =10x20)"],
    ["parentheses in a name", "[a](b (1).md) (c d.md)", "[a](«b (1).md») (c d.md)", "[a](b%20(1).md) (c d.md)"],
    ["spaces around it", "[a](  b  c.md )", "[a](  «b  c.md» )", "[a](  b%20%20c.md )"],
    ["escapes beside spaces", "[a](b%20c d.md)", "[a](«b%20c d.md»)", "[a](b%20c%20d.md)"],
    ["a percent sign", "[a](50% of b.md)", "[a](«50% of b.md»)", "[a](50%25%20of%20b.md)"],
    ["one before two hex digits", "[a](9%decrease b.md)", "[a](«9%decrease b.md»)", "[a](9%25decrease%20b.md)"],
    ["a file with an at sign", "![](my logo@2x.png)", "![](«my logo@2x.png»)", "![](my%20logo@2x.png)"],
    ["other scripts", "[a](Мои заметки.md)", "[a](«Мои заметки.md»)", "[a](Мои%20заметки.md)"],
    ["a drive letter", "[a](C:/a b.md)", "[a](«C:/a b.md»)", "[a](C:/a%20b.md)"],
    ["several on a line", "[a](b c.md) [d](e f.md)", "[a](«b c.md») [d](«e f.md»)", "[a](b%20c.md) [d](e%20f.md)"],
    ["an image in a link", "[![a](b c.png)](d e.md)", "[![a](«b c.png»)](«d e.md»)", "[![a](b%20c.png)](d%20e.md)"],
    ["an image in a working link", "[![a](b c.png)](d.md)", "[![a](«b c.png»)](d.md)", "[![a](b%20c.png)](d.md)"],
    [
      "a heading, a list and a quote",
      "# [a](b c.md)\n> - [a](b c.md)",
      "# [a](«b c.md»)\n> - [a](«b c.md»)",
      "# [a](b%20c.md)\n> - [a](b%20c.md)",
    ],
    ["a table", "| a |\n| - |\n| [a](b c.md) |", "| a |\n| - |\n| [a](«b c.md») |", "| a |\n| - |\n| [a](b%20c.md) |"],
    [
      "one after front matter",
      "---\nt: A\n---\n[a](b c.md)",
      "---\nt: A\n---\n[a](«b c.md»)",
      "---\nt: A\n---\n[a](b%20c.md)",
    ],
  ])("finds %s", async (_, text, marked, fixed) => expect(await check(text)).toEqual([marked, fixed]));

  it.each([
    ["a link without them", '[a](b.md) [a](b.md "T u") [a]( b.md ) [a](b.md (T u))'],
    ["escaped ones", "[a](b%20c.md)"],
    ["angle brackets", "[a](<b c.md>)"],
    ["a web address", "[a](https://example.com/b c.html) [a](mailto:a b@example.com)"],
    ["an anchor in the same file", "[a](#some part 1.2)"],
    ["a link by label", "[a][b] (c d.md)\n\n[b]: e.md"],
    ["text in parentheses", "[3](see below) [a] (b c.md) [3](see p. 5) [1](e.g. this one) [3](see 1.2)"],
    ["math", "$E[X](a / b)$ $E[X](\\mu + \\sigma)$ $E[X](/ b)$"],
    ["a footnote", "[^1](see b.md)\n\n[^1]: Text"],
    ["a label with a definition", "[Some  a](see b.md) ![c](d e.md)\n\n[some a]: b.md\n[c]: d.png"],
    ["a remark with a link or a mail address", "[1](see [b](c.md) or d.md) [1](ask a@example.com)"],
    ["a title that is not closed properly", '[a](b.md "T "u" v") [a](b.md "T)'],
    ["an image with a title and a size", '![a](b.png "T" =10x20) ![a](b.png =10x20 "T")'],
    ["parentheses that may be a title or a part of the name", "[a](./b c (1)) [a](b c.md (T))"],
    ["a name that an anchor or a query would cut", "[a](C# notes.md) [a](what? now.md)"],
    ["a sentence with a web address", "[1](see https://example.com/a.html)"],
    ["a template tag", '[a]({{< ref "b c.md" >}}) [a]({% link b c.md %}) [a]({{ site.url }}/b c.md)'],
    ["code", "`[a](b c.md)`\n\n```md\n[a](b c.md)\n```\n\n    [a](b c.md)"],
    ["code in the parentheses", "[a](`b c.md`)"],
    ["escaped brackets", "\\[a](b c.md) [a\\](b c.md)"],
    ["HTML", "<!-- [a](b c.md) -->"],
    ["front matter", "---\nt: '[a](b c.md)'\n---\n"],
    ["an address without its end", "[a](b c.md\n\n[a](b (c d.md)"],
  ])("leaves %s alone", async (_, text) => expect(await check(text)).toEqual([text, text]));

  it("makes a link that the preview shows", async () => {
    const text = "[a](50% of (b).md)";
    expect(renderMarkdown(text)).not.toContain("<a ");
    const [, fixed] = await check(text);
    expect(renderMarkdown(fixed!)).toContain('href="50%25%20of%20(b).md"');
  });
});

describe("in the editor", () => {
  let views: EditorView[] = [];
  const mount = (doc: string, readOnly = false) => {
    const context = { path: PATH, language: "markdown", doc: 1, readOnly, virtual: false, large: false };
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [EditorState.readOnly.of(readOnly), history(), linkSpacesInspection(context as EditorDocContext)],
      }),
    });
    views.push(view);
    return view;
  };

  afterEach(() => {
    views.forEach((v) => v.destroy());
    views = [];
    useProject.setState({ settings: null });
  });

  it("replaces the spaces in one undo step, and clears the warning", async () => {
    const text = "Text\n\nSee [it](my own file.md) now";
    const view = mount(text);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
    expect(diagnosticsFor(PATH)).toMatchObject([
      { severity: "warning", source: "Markdown", range: { start: { line: 2, col: 9 }, end: { line: 2, col: 23 } } },
    ]);
    expect(contributedIntentions(view)).toEqual([]);
    view.dispatch({ selection: { anchor: text.indexOf("file") } });
    const [fix, ...rest] = contributedIntentions(view);
    expect(rest).toEqual([]);
    expect(fix!.label).toBe("Replace spaces with %20");
    void fix!.run();
    const fixed = "Text\n\nSee [it](my%20own%20file.md) now";
    expect(view.state.doc.toString()).toBe(fixed);
    expect(view.state.selection.main.head).toBe(fixed.indexOf("file"));
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
    undo(view);
    expect(view.state.doc.toString()).toBe(text);
  });

  it.each(["[a](b (1) c.md)", "[a]( b c.md )", '![a](b c.png "T")', "[a](dir (1)/b c.md)", "[a](b (1).md)"])(
    "warns in %j",
    async (text) => {
      mount(text);
      await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
    },
  );

  it("offers no fix in a read-only file, nor for the inspection turned off", async () => {
    const readOnly = mount("[a](b c.md)", true);
    const view = mount("[a](b c.md)");
    await vi.waitFor(() => expect(contributedQuickFixes(view, 5, 5)).toHaveLength(1));
    expect(contributedQuickFixes(readOnly, 5, 5)).toEqual([]);
    const off = { "builtin:markdown-link-spaces": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 5, 5)).toEqual([]);
  });
});
