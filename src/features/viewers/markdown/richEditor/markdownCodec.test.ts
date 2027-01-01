import { describe, expect, it } from "vitest";
import { getSchema, type JSONContent } from "@tiptap/react";
import {
  markdownToTipTapDoc,
  minimalTextDiff,
  parseWithLayout,
  tipTapDocToMarkdown,
  type MarkdownBlockLineRange,
} from "./markdownCodec";
import { createMarkdownTipTapExtensions, isAllowedMarkdownLinkUri } from "./schema";

describe("TipTap Markdown schema (strictly CommonMark + GFM)", () => {
  it("excludes non-Markdown formatting marks and blocks (no underline, highlight, textColor, sub/sup)", () => {
    const schema = getSchema(createMarkdownTipTapExtensions());
    expect(schema.marks.underline).toBeUndefined();
    expect(schema.marks.highlight).toBeUndefined();
    expect(schema.marks.textStyle).toBeUndefined();
    expect(schema.marks.subscript).toBeUndefined();
    expect(schema.marks.superscript).toBeUndefined();

    // Only strictly Markdown marks exist; `literal` keeps footnote labels and alert markers unescaped.
    expect(Object.keys(schema.marks).sort()).toEqual(["bold", "code", "italic", "link", "literal", "strike"]);

    // Table cells are restricted to a single paragraph (no nested block elements) with GFM column alignment.
    expect(schema.nodes.tableHeader!.spec.content).toBe("paragraph");
    expect(schema.nodes.tableCell!.spec.content).toBe("paragraph");
    expect(schema.nodes.tableHeader!.spec.attrs).toHaveProperty("align");
    expect(schema.nodes.tableCell!.spec.attrs).toHaveProperty("align");
    expect(schema.nodes.tableHeader!.spec.attrs?.colspan?.default).toBe(1);
    expect(schema.nodes.tableHeader!.spec.attrs?.rowspan?.default).toBe(1);
  });

  it("restricts TipTap link URIs to match resolveLink() policy", () => {
    expect(isAllowedMarkdownLinkUri("https://example.com/docs")).toBe(true);
    expect(isAllowedMarkdownLinkUri("http://localhost:3000")).toBe(true);
    expect(isAllowedMarkdownLinkUri("mailto:team@example.com")).toBe(true);
    expect(isAllowedMarkdownLinkUri("file:///repo/README.md")).toBe(true);
    expect(isAllowedMarkdownLinkUri("./guide.md#intro")).toBe(true);
    expect(isAllowedMarkdownLinkUri("#heading")).toBe(true);

    expect(isAllowedMarkdownLinkUri("javascript:alert(1)")).toBe(false);
    expect(isAllowedMarkdownLinkUri("  JaVa\tScRiPt:alert(1)")).toBe(false);
    expect(isAllowedMarkdownLinkUri("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isAllowedMarkdownLinkUri("vbscript:msgbox(1)")).toBe(false);
    expect(isAllowedMarkdownLinkUri("ftp://example.com/file")).toBe(false);
    expect(isAllowedMarkdownLinkUri("//evil.example/path")).toBe(false);
    expect(isAllowedMarkdownLinkUri("")).toBe(false);
  });
});

describe("Markdown <-> TipTap JSON codec", () => {
  it("round-trips headings, inline marks, links, images, and inline math", () => {
    const md = [
      "# Heading 1",
      "",
      "## Heading 2",
      "",
      "Edit **bold**, *italic*, ~~strike~~, `inline code`, [OpenIDEA](https://example.com), ![alt](img.png), and $E = mc^2$.",
    ].join("\n");

    const doc = markdownToTipTapDoc(md);
    expect(tipTapDocToMarkdown(doc, false)).toBe(md);
  });

  it.each([
    "**`saturation-1kb` is not about writes.** Two clients hit the same master.",
    "**bold *both* bold** and *italic **both** italic*",
    "***both* bold** plain",
    "~~gone **bold** gone~~ kept",
    "**see [the guide](guide.md) first** then go",
    "[a **bold** link](guide.md) and [another](other.md)",
    "[one](a.md)[two](b.md)",
    "[**bold link**](guide.md) and ~~***all***~~",
  ])("keeps marks that share text round-tripping: %s", (md) => {
    const doc = markdownToTipTapDoc(md);
    expect(tipTapDocToMarkdown(doc, false)).toBe(md);
    expect(markdownToTipTapDoc(tipTapDocToMarkdown(doc, false))).toEqual(doc);
  });

  it("puts spaces at the edge of bold, italic, or struck text outside the delimiters", () => {
    const bold = { type: "bold" };
    const italic = { type: "italic" };
    const strike = { type: "strike" };
    const markdown = (...content: JSONContent[]) =>
      tipTapDocToMarkdown({ type: "doc", content: [{ type: "paragraph", content }] }, false);

    const typed = markdown({ type: "text", text: "Note ", marks: [bold] }, { type: "text", text: "read this" });
    expect(typed).toBe("**Note** read this");
    expect(markdownToTipTapDoc(typed).content?.[0]?.content?.[0]).toEqual({
      type: "text",
      text: "Note",
      marks: [bold],
    });
    expect(
      markdown(
        { type: "text", text: "a" },
        { type: "text", text: " b ", marks: [italic] },
        { type: "text", text: "c" },
        { type: "text", text: " d", marks: [strike] },
      ),
    ).toBe("a *b* c ~~d~~");
    expect(
      markdown(
        { type: "text", text: "a ", marks: [bold] },
        { type: "text", text: "b ", marks: [bold, italic] },
        { type: "text", text: "c" },
      ),
    ).toBe("**a *b*** c");
    expect(
      markdown({ type: "text", text: "a" }, { type: "text", text: " ", marks: [bold] }, { type: "text", text: "b" }),
    ).toBe("a b");
  });

  it("keeps bold, italic, or struck text that has punctuation next to a letter", () => {
    const marked = (type: string, text: string): JSONContent => ({ type: "text", text, marks: [{ type }] });
    const plain = (text: string): JSONContent => ({ type: "text", text });
    const saved = (...content: JSONContent[]) =>
      tipTapDocToMarkdown({ type: "doc", content: [{ type: "paragraph", content }] }, false);
    const readBack = (md: string) => markdownToTipTapDoc(md).content?.[0]?.content;

    const typed = saved(marked("bold", "注意："), plain("先保存"));
    expect(typed).toBe("**注意**：先保存");
    expect(readBack(typed)).toEqual([marked("bold", "注意"), plain("：先保存")]);
    expect(saved(plain("see"), marked("italic", "(later)"), plain(" on"))).toBe("see(*later)* on");
    expect(saved(plain("a"), marked("strike", "“b”"), plain("c"))).toBe("a“~~b~~”c");
    expect(saved(marked("bold", "Really?!"), marked("italic", "yes"))).toBe("**Really**?!*yes*");

    // Bold text that already reads back stays as it is.
    expect(saved(marked("bold", "Note:"), plain(" text"))).toBe("**Note:** text");
    expect(saved(marked("bold", "Note:"))).toBe("**Note:**");
  });

  it("keeps resized images editable beside ordinary images and inside links", () => {
    const tag = '<img src="./diagram.png" alt="Flow" title="Overview" width="240">';
    const md = `${tag}\n![Original](./diagram.png)\n\nSee [${tag}](guide.md).\n`;
    const doc = markdownToTipTapDoc(md);
    const image = {
      type: "markdownImage",
      attrs: { src: "./diagram.png", alt: "Flow", title: "Overview", width: 240 },
    };
    expect(doc.content?.[0]?.content?.[0]).toMatchObject(image);
    expect(doc.content?.[1]?.content?.[1]).toMatchObject({ ...image, marks: [{ type: "link" }] });
    expect(tipTapDocToMarkdown(doc)).toBe(md);
  });

  it("escapes resized image attributes without changing their values or interpreting other HTML", () => {
    const attrs = { src: "a&b.png", alt: 'a "quote" <b> & ]', title: 'a" title', width: 96 };
    const md = tipTapDocToMarkdown({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "markdownImage", attrs }] }],
    });
    expect(md).toContain('src="a&amp;b.png"');
    expect(md).not.toContain("<b>");
    expect(markdownToTipTapDoc(md).content?.[0]?.content?.[0]?.attrs).toEqual(attrs);

    const raw = '<img src="logo.svg" alt="Logo" width="40%" class="banner">\n';
    const doc = markdownToTipTapDoc(raw);
    expect(doc.content?.[0]?.type).toBe("markdownRawBlock");
    expect(tipTapDocToMarkdown(doc)).toBe(raw);
  });

  it("round-trips bullet, ordered (with custom start), task, and nested lists", () => {
    const md = [
      "- First",
      "  - Nested bullet",
      "- Second",
      "",
      "3. Third",
      "4. Fourth",
      "",
      "- [ ] Todo open",
      "- [x] Todo done",
    ].join("\n");

    const doc = markdownToTipTapDoc(md);
    expect(tipTapDocToMarkdown(doc, false)).toBe(md);
  });

  it("keeps task items with blank lines, code blocks, and nested lists intact", () => {
    const loose = markdownToTipTapDoc("- [ ] Write docs\n\n- [x] Ship it\n");
    expect(tipTapDocToMarkdown(loose)).toBe("- [ ] Write docs\n\n- [x] Ship it\n");

    const source = [
      "- [ ] Install",
      "",
      "  ```sh",
      "  pnpm install",
      "  ```",
      "- [x] Test",
      "  - unit",
      "  - [ ] e2e",
      "",
    ].join("\n");
    expect(tipTapDocToMarkdown(markdownToTipTapDoc(source))).toBe(source);
  });

  it("round-trips blockquotes, horizontal rules, fenced code blocks, and display math", () => {
    const md = [
      "> Quoted text",
      "",
      "---",
      "",
      "```ts",
      "export const ok = true;",
      "```",
      "",
      "$$",
      "\\sum_{i=1}^{n} i",
      "$$",
    ].join("\n");

    const doc = markdownToTipTapDoc(md);
    expect(tipTapDocToMarkdown(doc, false)).toBe(md);
  });

  it("auto-widens backtick fences when inline code or code blocks contain backticks", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "a `b` c", marks: [{ type: "code" }] }],
        },
        {
          type: "codeBlock",
          attrs: { language: "md" },
          content: [{ type: "text", text: "```js\n1\n```" }],
        },
      ],
    };
    const out = tipTapDocToMarkdown(doc, false);
    expect(out).toContain("``a `b` c``");
    expect(out).toContain("````md\n```js\n1\n```\n````");
  });

  it("round-trips GFM tables with column alignments and escaped pipes inside cells", () => {
    const md = [
      "| Name | Expression | Notes |",
      "| :--- | :---: | ---: |",
      "| **OpenIDEA** | `a \\| b` | $5 |",
      "| TipTap | WYSIWYG | Clean |",
    ].join("\n");

    const doc = markdownToTipTapDoc(md);
    expect(tipTapDocToMarkdown(doc, false)).toBe(md);
  });

  it("preserves YAML front matter, reference link definitions, and raw HTML blocks verbatim", () => {
    const md = [
      "---",
      "title: Guide",
      "tags: [markdown]",
      "---",
      "",
      "# Title",
      "",
      "<details><summary>More</summary>Hidden</details>",
      "",
      "[ref]: https://example.com",
    ].join("\n");

    const doc = markdownToTipTapDoc(md);
    expect(doc.content?.[0]?.type).toBe("markdownRawBlock");
    expect(doc.content?.[0]?.attrs?.kind).toBe("frontmatter");
    expect(tipTapDocToMarkdown(doc, false)).toBe(md);
  });

  it("escapes line-leading block syntax in paragraphs so prose never reparses as another block", () => {
    const proseLines = [
      "# not a heading",
      "> not a quote",
      "- not a bullet",
      "+ also not a bullet",
      "1. not ordered",
      "2) also not ordered",
      "---",
      "~~~",
      "<div>not raw html</div>",
      '<img src="example.png" alt="text" width="42">',
      "    four leading spaces",
      "$$",
    ];
    const doc = {
      type: "doc",
      content: proseLines.map((text) => ({
        type: "paragraph",
        content: [{ type: "text", text }],
      })),
    };
    const serialized = tipTapDocToMarkdown(doc, false);
    const reparsed = markdownToTipTapDoc(serialized);
    expect(reparsed.content?.map((n) => n.type)).toEqual(proseLines.map(() => "paragraph"));
    expect(reparsed.content?.map((n) => n.content?.map((c) => c.text ?? "").join("") ?? "")).toEqual(proseLines);

    // Continuation line after a hard break cannot turn the preceding line into a setext heading or table.
    const multiLine = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Title" }, { type: "hardBreak" }, { type: "text", text: "===" }],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "| a | b |" },
            { type: "hardBreak" },
            { type: "text", text: "| --- | --- |" },
          ],
        },
      ],
    };
    const multiReparsed = markdownToTipTapDoc(tipTapDocToMarkdown(multiLine, false));
    expect(multiReparsed.content?.map((n) => n.type)).toEqual(["paragraph", "paragraph"]);
  });

  it.each([
    "- a\n\n- b",
    "3. a\n\n4. b",
    "- [ ] a\n\n- [x] b",
    "> - a\n>\n> - b",
    "- a\n  - b\n\n  - c\n- d",
    "- a\n\n  second paragraph\n- b",
    "- plain\n\n- [ ] task\n- [x] done",
    "- a\n- b\n\n- c\n- d",
  ])("keeps the spacing of list items: %j", (md) => {
    const lines: MarkdownBlockLineRange[] = [];
    const written: MarkdownBlockLineRange[] = [];
    const doc = markdownToTipTapDoc(md, undefined, lines);
    expect(tipTapDocToMarkdown(doc, false, undefined, written)).toBe(md);
    expect(written).toEqual(lines);
  });

  it.each([
    ["| a |\n| --- |\n| `b|c` |", "| a |\n| --- |\n| \\`b | c` |"],
    ["| a |\n| --- |\n x | y \\| z | w\n| 1 |  |", "| a |\n| --- |\n| x | y \\| z | w |\n| 1 |"],
    ["| a | b |\n| --- | --- |\n| 1 |\n|  | 2 | 3 |", "| a | b |\n| --- | --- |\n| 1 |  |\n|  | 2 | 3 |"],
  ])("keeps the cells a table row has beyond the last column: %j", (md, expected) => {
    expect(tipTapDocToMarkdown(markdownToTipTapDoc(md), false)).toBe(expected);
    expect(tipTapDocToMarkdown(markdownToTipTapDoc(expected), false)).toBe(expected);
  });

  it.each([
    "> [!NOTE]\n> Mind the gap",
    "> [!tip]\n>\n> Mind the gap",
    "Text[^1][^2] and[^long_note]**[^2]**\n\n[^1]: Note\n\n[^long_note]: A longer note",
    "Great![^1] \\[sic][^1] [^*]\n\n[^1]: Note\n\n[^*]: https://example.com",
    "\\[^1] and \\[^e]: not a note\n\n[^1]: Note",
    "\\[^e]: e.md",
    "> \\[!NOTE]\n> Not an alert",
    "[^1](guide.md) and [text](guide.md)",
    "[ref]: a.md\n\n[Ref]: b.md\n\n> [ref]: c.md",
  ])("keeps alerts, footnotes and repeated link definitions: %j", (md) => {
    expect(tipTapDocToMarkdown(markdownToTipTapDoc(md), false)).toBe(md);
  });

  it.each([
    '<a id="setup_guide"></a>',
    '<a id="setup_guide"></a>\n**Setup** guide',
    "Press\n<kbd>Ctrl</kbd>+<kbd>C</kbd> to copy",
    '# <img src="docs/my_logo.png" alt="Logo"> My \\_project\\_',
    'See <a\n     href="a_b.md">\n<b>this</b></a> (or [<sub>that</sub>](c.md))',
    "**<kbd>Esc</kbd>** <!-- a_b\n    c --> closes",
    "- <b>a</b>\n\n  > <i title='b_c'>d</i>",
    '| Key |\n| --- |\n| <span title="a_b">x</span><br/>y |',
    "One.<br>\n**Two**<br/><br>three\n<br>four<br />",
    "## One<br>two",
    "\\<T> is `Array\\<T>`, not Array\\<T>",
    "\\&lt; stands for \\&amp;lt;",
    "a<!--> b <![CDATA[c > d_e]]> <?f_g?> <!H i_j>",
  ])("keeps HTML in a paragraph as it was written: %j", (md) => {
    const schema = getSchema(createMarkdownTipTapExtensions());
    const doc = schema.nodeFromJSON(markdownToTipTapDoc(md)).toJSON() as JSONContent;
    expect(tipTapDocToMarkdown(doc, false)).toBe(md);
  });

  it("keeps a heading of several lines in one piece", () => {
    expect(tipTapDocToMarkdown(markdownToTipTapDoc("One\n  two\\\nthree\n==="), false)).toBe("# One two<br>three");
  });

  it.each([
    ["The <pre> tag\n\n# Next", "The ", "\\<pre> tag\n\n# Next"],
    ["The <b> tag", "The ", "<b> tag"],
    ["The <b>\n**tag**", "The ", "\\<b>\n**tag**"],
    ["The <br> **tag**", "The ", "<br> **tag**"],
    ["The <br>\n**tag**", "The ", "  \n\n**tag**"],
    ["The <br>\n<b>\n**tag**", "The ", "  \n\n\\<b>\n**tag**"],
    ["One\ntwo <!-- c --> **d**", "two ", "One\n\\<!-- c --> **d**"],
    ["One\ntwo <b>\n**d**", "two ", "One\n<b>\n**d**"],
    ["The <!-- *c* a_b --> x", "The ", "\\<!-- \\*c\\* a\\_b --> x"],
  ])("does not start an HTML block when the text before a tag goes: %j", (md, deleted, expected) => {
    const doc = markdownToTipTapDoc(md);
    const [text] = doc.content![0]!.content!;
    text!.text = text!.text!.replace(deleted, "");
    if (!text!.text) doc.content![0]!.content!.shift();
    const written = tipTapDocToMarkdown(doc, false);
    expect(written).toBe(expected);
    expect(markdownToTipTapDoc(written).content!.map((block) => block.type)).not.toContain("markdownRawBlock");
  });

  const text = (value: string, ...marks: { type: string; attrs?: object }[]) => ({ type: "text", text: value, marks });
  const write = (...content: JSONContent[]) =>
    tipTapDocToMarkdown({ type: "doc", content: [{ type: "paragraph", content }] }, false);
  const literal = { type: "literal" };
  const bold = { type: "bold" };

  it("does not start an HTML block after a blank line or in a list", () => {
    const content = [text("a"), { type: "hardBreak" }, { type: "hardBreak" }, text("<b>", literal), text("\nx")];
    expect(write(...content)).toBe("a  \n  \n\\<b>\nx");
    const paragraph = markdownToTipTapDoc("One\n<b>\n**two**<br>\nthree\n<br>\nfour").content![0]!;
    const list = { type: "bulletList", content: [{ type: "listItem", content: [paragraph] }] };
    const written = tipTapDocToMarkdown({ type: "doc", content: [list] }, false);
    expect(written).toContain("- One\n  \\<b>\n  **two**<br>\n  three\n");
    expect(JSON.stringify(markdownToTipTapDoc(written))).not.toContain("markdownRawBlock");
  });

  it("keeps characters outside the BMP next to a tag", () => {
    const md = "\u{10330}\u{10331} <b>x</b> y";
    expect(tipTapDocToMarkdown(markdownToTipTapDoc(md), false)).toBe(md);
  });

  it("moves a tag out of bold text next to a letter", () => {
    const key = [text("<kbd>", literal, bold), text("Esc", bold), text("</kbd>", literal, bold)];
    expect(write(...key, text("s"))).toBe("**<kbd>Esc**</kbd>s");
    expect(write(text("The"), ...key)).toBe("The<kbd>**Esc</kbd>**");
  });

  it("escapes what was typed between escaped characters or footnotes", () => {
    const escaped = { type: "literal", attrs: { escaped: true } };
    expect(write(text("<*a*&", escaped))).toBe("\\<\\*a\\*\\&");
    expect(write(text("[^1](x)[^2]", literal))).toBe("[^1]&#40;x)[^2]");
  });

  it("keeps a tag whose end was typed again", () => {
    const literal = (text: string) => ({ type: "text", text, marks: [{ type: "literal" }] });
    const content = [literal("<kbd"), { type: "text", text: ">a " }, literal("<"), { type: "text", text: "/kbd>" }];
    expect(tipTapDocToMarkdown({ type: "doc", content: [{ type: "paragraph", content }] }, false)).toBe(
      "<kbd>a </kbd>",
    );
  });

  it("keeps bold text that starts with an escaped tag next to a letter", () => {
    const doc = markdownToTipTapDoc("Array **\\<T>** is");
    doc.content![0]!.content![0]!.text = "Array";
    expect(tipTapDocToMarkdown(doc, false)).toBe("Array\\<**T>** is");
  });

  it("escapes what was typed into the HTML of a paragraph", () => {
    const written = (text: string) =>
      tipTapDocToMarkdown(
        {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "literal" }] }] }],
        },
        false,
      );
    expect(written('<a id="top">my_name</a>')).toBe('<a id="top">my\\_name</a>');
    expect(written("<b class=>x_y</b>")).toBe("<b class=>x\\_y</b>");
  });

  it("still escapes a tag typed at the start of a line, and breaks a line with spaces", () => {
    const content = [{ type: "text", text: "<b>a</b>" }, { type: "hardBreak" }, { type: "text", text: "<b>c</b>" }];
    const typed = { type: "doc", content: [{ type: "paragraph", content }] };
    expect(tipTapDocToMarkdown(typed, false)).toBe("\\<b>a</b>  \n\\<b>c</b>");
  });

  it("does not read a footnote as a link to the first word of its note", () => {
    const [text] = markdownToTipTapDoc("Text[^1]\n\n[^1]: Note").content!;
    expect(text!.content).toEqual([
      { type: "text", text: "Text" },
      { type: "text", text: "[^1]", marks: [{ type: "literal" }] },
    ]);
  });

  it.each([
    ["## [2.12.0]", "## \\[2.12.0]"],
    ["[TODO] sort arr[0]", "\\[TODO] sort arr\\[0]"],
    ["> [!NOTE] on the same line", "> \\[!NOTE] on the same line"],
    ["[see [1] here](guide.md)", "[see \\[1&#93; here](guide.md)"],
    ["[see [1] R&D &amp; x](guide.md)", "[see \\[1&#93; R&D &amp; x](guide.md)"],
    ["[<kbd>a[0]</kbd>](u.md)", "[<kbd>a\\[0&#93;</kbd>](u.md)"],
    ["[1] and ![Fig [2]](i.png)", "&#91;1] and ![Fig \\[2\\]](i.png)"],
    ["[regex] `\\[a\\]`", "&#91;regex] `\\[a\\]`"],
  ])("does not turn text in brackets into math: %s", (md, expected) => {
    const doc = markdownToTipTapDoc(md);
    expect(tipTapDocToMarkdown(doc, false)).toBe(expected);
    expect(tipTapDocToMarkdown(markdownToTipTapDoc(expected), false)).toBe(expected);
    expect(markdownToTipTapDoc(expected)).toEqual(doc);
  });

  it("still escapes brackets that would make a link or a definition", () => {
    const text = "[^1](a.md) [b](b.md) [c][d]\n[e]: e.md";
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
    const reparsed = markdownToTipTapDoc(`${tipTapDocToMarkdown(doc)}\n[d]: d.md\n`);
    expect(reparsed.content![0]).toEqual(doc.content[0]);
  });

  it("does not add a line to indented code at the end of a file", () => {
    expect(tipTapDocToMarkdown(markdownToTipTapDoc("    code\n"))).toBe("```\ncode\n```\n");
    expect(tipTapDocToMarkdown(markdownToTipTapDoc("```\ncode\n\n```\n"))).toBe("```\ncode\n\n```\n");
  });

  it("computes minimal UTF-16 diffs between previous and updated Markdown", () => {
    expect(minimalTextDiff("same", "same")).toBeNull();
    const diff = minimalTextDiff("Hello **world**!\n", "Hello **OpenIDEA**!\n");
    expect(diff).toEqual({ from: 8, to: 13, insert: "OpenIDEA" });
  });
});

it("preserves a prompt's blank lines and adjacent blocks during rich text edits", () => {
  const prompt = "\n/weekly_digest\n\n\n## Notes\n- Read `SUMMARY.md`\n\n";
  const { doc, layout } = parseWithLayout(prompt);
  doc.content![1]!.content![0]!.text = "Review";
  const matches = doc.content!.map((_, index) => ({ index, same: index !== 1 }));
  expect(tipTapDocToMarkdown(doc, true, { layout: layout!, matches, draft: true })).toBe(
    prompt.replace("Notes", "Review"),
  );
});

it.each(["/my_skill", "/my_skill on [^abc] files"])("keeps a command in a prompt literal: %s", (text) => {
  const { layout } = parseWithLayout("");
  const typed = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
  for (const doc of [typed, markdownToTipTapDoc(text)])
    expect(tipTapDocToMarkdown(doc, false, { layout, matches: [undefined], draft: true })).toBe(text);
});

it("records 0-based source line ranges for top-level blocks and list items during parse and serialize", () => {
  const md = [
    "---",
    "title: Guide",
    "---",
    "",
    "# Heading",
    "",
    "- First",
    "  - Nested",
    "- [x] Task",
    "",
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
    "",
    "Final paragraph",
  ].join("\n");

  const parsedLines: MarkdownBlockLineRange[] = [];
  const doc = markdownToTipTapDoc(md, undefined, parsedLines);
  expect(parsedLines).toEqual([
    { line: 0, endLine: 3 },
    { line: 4, endLine: 5 },
    { line: 6, endLine: 8, itemLines: [6, 7] },
    { line: 8, endLine: 9, itemLines: [8] },
    { line: 10, endLine: 13 },
    { line: 14, endLine: 15 },
  ]);

  const serializedLines: MarkdownBlockLineRange[] = [];
  const serialized = tipTapDocToMarkdown(doc, false, undefined, serializedLines);
  const reparsedLines: MarkdownBlockLineRange[] = [];
  markdownToTipTapDoc(serialized, undefined, reparsedLines);
  expect(serializedLines).toEqual(reparsedLines);
});
