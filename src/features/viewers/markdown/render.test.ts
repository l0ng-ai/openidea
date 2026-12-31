import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Marked } from "marked";
import { renderMath } from "@/editor/lsp/renderMarkdownMath";
import {
  classifyTableToken,
  createMarkdownRenderer,
  frontMatter,
  headingLine,
  isRenderedFence,
  joinPath,
  parseMarkdownBlocks,
  previewLineAtOffset,
  previewOffsetForLine,
  previewPositionAtOffset,
  renderMarkdown,
  resolveLink,
  slugify,
} from "./render";

it("marks only rendered Markdown fences for copying", () => {
  const source = [
    "```bash args\nprintf '%s' '<>&'\n```",
    "- Example\n\n  ~~~python\n  if True:\n      print(1)\n  ~~~",
    "> ```\n> Plain\n> ```",
    "    indented",
    '<pre DATA-MARKDOWN-FENCE><code class="language-bash">raw HTML</code></pre>',
    '<pre data-markdown-fence="arbitrary"><code>raw marker</code></pre>',
    "```mermaid\ngraph TD\n```",
  ].join("\n\n");
  const render = createMarkdownRenderer();
  const expected = renderMarkdown(source);
  expect(render(source)).toBe(expected);
  expect(render(source + "\n\nNext paragraph")).toBe(renderMarkdown(source + "\n\nNext paragraph"));

  const root = document.createElement("div");
  root.innerHTML = expected;
  expect([...root.querySelectorAll("pre")].map((pre) => [isRenderedFence(pre), pre.textContent?.trim()])).toEqual([
    [true, "printf '%s' '<>&'"],
    [true, "if True:\n    print(1)"],
    [true, "Plain"],
    [false, "indented"],
    [false, "raw HTML"],
    [false, "raw marker"],
    [true, "graph TD"],
  ]);
});

describe("alerts", () => {
  const html = (source: string, breaks = false) => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(source, { breaks });
    return root;
  };
  const alert = (root: HTMLElement) => {
    const aside = root.querySelector("aside");
    return aside && [aside.dataset.mdxCallout, ...[...aside.children].map((child) => child.textContent?.trim())];
  };

  it.each([
    ["NOTE", "note", "Note"],
    ["TIP", "tip", "Tip"],
    ["IMPORTANT", "important", "Important"],
    ["WARNING", "warning", "Warning"],
    ["CAUTION", "danger", "Caution"],
    ["note", "note", "Note"],
  ])("shows a quote that starts with [!%s] as an alert", (marker, kind, title) => {
    expect(alert(html(`> [!${marker}]\n> Read **this** first.\n>\n> - one`))).toEqual([
      kind,
      title,
      "Read this first.",
      "one",
    ]);
  });

  it("drops the marker line with hard breaks, trailing blanks and a separate paragraph", () => {
    expect(alert(html("> [!TIP]\n> Text", true))).toEqual(["tip", "Tip", "Text"]);
    expect(alert(html("> [!TIP]  \n> Text"))).toEqual(["tip", "Tip", "Text"]);
    expect(alert(html("> [!TIP]\n>\n> Text"))).toEqual(["tip", "Tip", "Text"]);
    expect(html("> [!TIP]\n> `code` & more").querySelector("aside")!.innerHTML).toContain(
      "<p><code>code</code> &amp; more</p>",
    );
  });

  it.each(["> [!NOTE] Same line", "> [!OTHER]\n> Text", "> Text\n> [!NOTE]", "> [!NOTE]", "[!NOTE]\nText"])(
    "keeps %j as written",
    (source) => {
      const root = html(source);
      expect(root.querySelector("aside")).toBeNull();
      expect(root.textContent).toContain(source.includes("OTHER") ? "[!OTHER]" : "[!NOTE]");
    },
  );
});

describe("front matter", () => {
  const skill =
    "---\nname: review\ndescription: Reviews a diff: bugs first\ntools:\n  - Read\n  - Grep\nmeta:\n  owner: team\n---\n\n# Review\n\nBody\n";

  it("shows every top-level field above the body, nested values as written", () => {
    expect(frontMatter(skill)).toEqual({
      fields: [
        ["name", "review"],
        ["description", "Reviews a diff: bugs first"],
        ["tools", "  - Read\n  - Grep"],
        ["meta", "  owner: team"],
      ],
      lines: 9,
    });
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(skill);
    const blocks = [...root.querySelectorAll<HTMLElement>(":scope > [data-line]")];
    expect(blocks.map((b) => [b.dataset.line, b.firstElementChild?.tagName])).toEqual([
      ["0", "TABLE"],
      ["10", "H1"],
      ["12", "P"],
    ]);
    const rows = [...root.querySelectorAll("table[data-front-matter] tr")].map((r) => [
      r.querySelector("th")?.textContent,
      r.querySelector("td")?.textContent,
    ]);
    expect(rows[1]).toEqual(["description", "Reviews a diff: bugs first"]);
    expect(root.querySelector("td pre")?.textContent).toBe("- Read\n- Grep");
  });

  it("leaves a document without front matter, or a thematic break, alone", () => {
    expect(frontMatter("# Title\n---\nx: y\n---\n")).toBeNull();
    expect(frontMatter("---\nJust a paragraph between rules.\n---\n")).toBeNull();
    expect(frontMatter("---\n---\n")).toBeNull();
  });
});

describe("markdown preview rendering", () => {
  it("links repeated footnote references to a multiline definition and back to each citation", () => {
    const text = [
      "Ayer et al. [^10], again [^10].",
      "",
      "[^10]: Ayer et al. (1955).",
      "",
      "    [Paper](https://doi.org/10.1214/aoms/1177728423).",
      "",
      "## Appendix",
    ].join("\n");
    const root = document.createElement("div");
    root.innerHTML = createMarkdownRenderer()(text);
    const note = root.querySelector('[role="doc-footnote"]')!;
    const citations = [...root.querySelectorAll('sup > [role="doc-noteref"]')];
    const backlinks = [...note.querySelectorAll('[role="doc-backlink"]')];
    expect(citations.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["[1]", "#user-content-footnote:1"],
      ["[1]", "#user-content-footnote:1"],
    ]);
    expect(note.id).toBe("user-content-footnote:1");
    expect(note.closest("[data-line]")?.getAttribute("data-line")).toBe("6");
    expect(note.querySelector('a[href^="https:"]')?.textContent).toBe("Paper");
    expect(backlinks.map((link) => link.getAttribute("href"))).toEqual(citations.map((link) => "#" + link.id));
    expect(backlinks.map((link) => link.parentElement)).toEqual([
      note.querySelector("p:last-child"),
      note.querySelector("p:last-child"),
    ]);
    expect(note.closest("[data-line]")?.previousElementSibling?.textContent?.trim()).toBe("Appendix");
  });

  it("puts footnotes after the document body in citation order even when the definitions are out of order", () => {
    const text = "First [^a], second [^b].\n\n[^b]: Second note.\n\n[^a]: First note.\n\n## Appendix";
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(text);
    const endnotes = root.lastElementChild?.firstElementChild;
    expect(endnotes?.getAttribute("role")).toBe("doc-endnotes");
    expect(endnotes?.firstElementChild?.tagName).toBe("HR");
    expect(root.children[1]?.textContent?.trim()).toBe("Appendix");
    expect(
      [...endnotes!.querySelectorAll(':scope > [role="doc-footnote"]')].map((note) => [
        note.firstElementChild?.textContent,
        note.querySelector("p")?.textContent,
      ]),
    ).toEqual([
      ["1", "First note. ↩"],
      ["2", "Second note. ↩"],
    ]);
  });

  it.each([
    ["one\ntwo\n  three\n\nAfter", "one\ntwo\nthree ↩", "After"],
    ["one\ntwo\n[^2]: other\nnote", "one\ntwo ↩", ""],
    ["one\n\n    two\nthree", "one\ntwo\nthree ↩", ""],
    ["- item\ntwo", "item\ntwo\n↩", ""],
    ["> quote\ntwo", "quote\ntwo\n↩", ""],
    ["one\n# Title", "one ↩", "Title"],
    ["one\n- item", "one ↩", "item"],
    ["one\n<https://example.com>", "one\nhttps://example.com ↩", ""],
    ["one\ntwo\n    - item", "one\ntwo\nitem\n↩", ""],
    ["one\n\n    ```\n    a\n\n    b\ntwo", "one\na\nb\n↩", "two"],
    ["one\ntwo\n    ===\nthree", "one\ntwo↩", "three"],
    ["one\n===", "one ↩", "==="],
    ["one\n--", "one ↩", "--"],
    ["a | b\n--- | ---", "a | b ↩", "--- | ---"],
    ["one\na | b\n--- | ---", "one ↩", "a\nb"],
    ["one\ntwo\n---", "one ↩", "two"],
    ["one\n2. item", "one ↩", "item"],
    ["one\n<div>two</div>", "one ↩", "two"],
    ["# Title\ntwo", "Title↩", "two"],
    ["```\n    code\n    ```\ntwo", "code\n↩", "two"],
    ["\ntwo", "↩", "two"],
  ])("continues a footnote's paragraph on lines without an indent: %j", (note, inside, after) => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(`See[^1][^2].\n\n[^1]: ${note}`);
    const text = (element: Element | null | undefined) => element?.textContent.replace(/\s*\n\s*/g, "\n").trim() ?? "";
    expect(text(root.querySelector('[role="doc-footnote"] > div'))).toBe(inside);
    const body = [...root.children].slice(1, -1);
    expect(body.map(text).join("\n")).toBe(after);
  });

  it("ends a footnote at block math", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown("See[^1].\n\n[^1]: one\n$$\na\n\nb\n$$");
    expect(root.querySelector('[role="doc-footnote"] p')?.textContent).toBe("one ↩");
    expect(root.querySelectorAll("[data-math]")).toHaveLength(1);
  });

  it("reads the inline content of such lines once, and of what follows them", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown("See[^1].\n\n[^1]: *one*\n*two*[^1]\n\n[^1]: again\nno\n\n*After*[^1]");
    expect([...root.querySelectorAll("em")].map((em) => em.textContent)).toEqual(["After", "one", "two"]);
    expect(root.querySelectorAll('[role="doc-backlink"]')).toHaveLength(3);
  });

  it("keeps code and unresolved footnotes literal and numbers each preview independently", () => {
    const render = createMarkdownRenderer();
    const text = "Known [^a], missing [^b], code `[^a]`.\n\n[^a]: A note.\n\n```md\n[^b]: Code\n```";
    const first = render(text);
    const root = document.createElement("div");
    root.innerHTML = render("Other [^c].\n\n[^c]: Other note.");
    expect(root.querySelector('[role="doc-noteref"]')?.textContent).toBe("[1]");
    expect(render(text)).toBe(first);
    root.innerHTML = first;
    expect(root.querySelector("code")?.textContent).toBe("[^a]");
    expect(root.querySelector("p")?.textContent).toBe("Known [1], missing [^b], code [^a].");
    expect(root.querySelectorAll('[role="doc-footnote"]')).toHaveLength(1);
  });

  it("tags blocks with their source line", () => {
    const html = renderMarkdown("# Title\n\nPara one\nstill one\n\n- a\n- b\n");
    const root = document.createElement("div");
    root.innerHTML = html;
    const lines = [...root.querySelectorAll<HTMLElement>(":scope > [data-line]")].map((e) => [
      e.dataset.line,
      e.firstElementChild?.tagName,
    ]);
    expect(lines).toEqual([
      ["0", "H1"],
      ["2", "P"],
      ["5", "UL"],
    ]);
    expect(root.querySelector("h1")?.id).toBe("user-content-title");
  });

  it("renders single newlines as <br> only when breaks is enabled, preserving hard and paragraph breaks", () => {
    const source = "First line\nSecond line\nThird line\n\nHard one  \nHard two\n\nNext paragraph";

    const standard = document.createElement("div");
    standard.innerHTML = renderMarkdown(source);
    const standardParagraphs = standard.querySelectorAll("p");
    expect(standardParagraphs).toHaveLength(3);
    expect(standardParagraphs[0]?.querySelectorAll("br")).toHaveLength(0);
    expect(standardParagraphs[1]?.querySelectorAll("br")).toHaveLength(1);
    expect(standardParagraphs[2]?.textContent).toBe("Next paragraph");

    const broken = document.createElement("div");
    broken.innerHTML = renderMarkdown(source, { breaks: true });
    const brokenParagraphs = broken.querySelectorAll("p");
    expect(brokenParagraphs).toHaveLength(3);
    expect(brokenParagraphs[0]?.querySelectorAll("br")).toHaveLength(2);
    expect(brokenParagraphs[1]?.querySelectorAll("br")).toHaveLength(1);
    expect(brokenParagraphs[2]?.textContent).toBe("Next paragraph");

    const stateful = createMarkdownRenderer({ breaks: true });
    expect(stateful(source)).toBe(broken.innerHTML);
  });

  it("records nested list item offsets relative to their top-level block", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown("# Title\n\n- parent\n  continued\n  - nested\n  - next\n\n- last\n");
    expect([...root.querySelectorAll<HTMLElement>("li")].map((item) => item.dataset.markdownLineOffset)).toEqual([
      "0",
      "2",
      "3",
      "5",
    ]);
  });

  it.each([
    ["", ""],
    ["Image", "Image"],
    [String.raw`A \] and \\ and [nested]`, String.raw`A ] and \ and [nested]`],
    ["First\nsecond", "First\nsecond"],
    ["A *factor* & <tag>", "A factor & <tag>"],
  ])("compacts large embedded destinations without losing alt text %s", (alt, expectedAlt) => {
    const url = "data:image/png;base64," + "abcd".repeat(64 * 1024);
    const source = `![${alt}](${url})\n\n## Next\n`;
    const lexer = vi.spyOn(Marked.prototype, "lexer");
    try {
      const root = document.createElement("div");
      root.innerHTML = renderMarkdown(source);
      const image = root.querySelector("img")!;
      expect(image.dataset.src).toBe(url);
      expect(image.getAttribute("alt")).toBe(expectedAlt);
      expect(root.querySelector("h2")?.parentElement?.dataset.line).toBe(String(alt.split("\n").length + 1));
      expect(lexer).toHaveBeenCalledTimes(1);
      const compact = `![${alt}](openidea-embedded-image-0)\n\n## Next\n`;
      expect(lexer.mock.calls[0]?.[0] === compact).toBe(true);
    } finally {
      lexer.mockRestore();
    }
  });

  it.each(["", "Image"])("keeps embedded image destinations and code samples intact (%s)", (alt) => {
    const url = "data:image/png;base64," + "abcd".repeat(100);
    const line = `![${alt}](${url})`;
    const render = createMarkdownRenderer();
    const root = document.createElement("div");
    root.innerHTML = render([line, "", "## Next", "", line].join("\n"));
    expect([...root.querySelectorAll("img")].map((img) => img.dataset.src)).toEqual([url, url]);
    expect(root.querySelector("h2")?.parentElement?.dataset.line).toBe("2");
    root.innerHTML = render([line, "", "```md", line, "```"].join("\n"));
    expect(root.querySelector("code")?.textContent?.trimEnd()).toBe(line);
    expect(root.querySelector("img")?.dataset.src).toBe(url);
    expect(root.querySelector("img")?.alt).toBe(alt);
  });

  it("leaves inline images, link destinations, and raw HTML intact", () => {
    const url = "data:image/png;base64," + "abcd".repeat(100);
    const source = `![Image](${url})\n\n[Link](${url})\n\nText ![Inline](${url})\n\n<img src="${url}" alt="HTML">`;
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(source);
    expect([...root.querySelectorAll("img")].map((img) => [img.alt, img.dataset.src])).toEqual([
      ["Image", url],
      ["Inline", url],
      ["HTML", url],
    ]);
    expect(root.querySelector("a")?.textContent).toBe("Link");
    expect(root.querySelector("a")?.getAttribute("href")).toBeNull();
    expect(root.querySelectorAll("p")[2]?.textContent).toBe("Text ");
  });

  it("sanitizes and defers image loading", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(
      '<script>alert(1)</script>\n\n![x](img/a.png) <a href="javascript:alert(1)">j</a>\n',
    );
    expect(root.querySelector("script")).toBeNull();
    const img = root.querySelector("img")!;
    expect(img.getAttribute("src")).toBeNull();
    expect(img.dataset.src).toBe("img/a.png");
    expect(root.querySelector("a")?.getAttribute("href")).toBeNull();
  });

  it("keeps Markdown after a resized image in the same paragraph", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown('<img src="one.png" alt="First" width="240">\n![Next](two.png)\n');
    expect([...root.querySelectorAll("img")].map((img) => img.dataset.src)).toEqual(["one.png", "two.png"]);
    expect(root.querySelector("img")?.getAttribute("width")).toBe("240");
  });

  it.each([
    "<style>body{outline:7px solid red}</style>",
    '<form action="https://example.com/x"><button>go</button></form>',
    '<div style="position:fixed">x</div>',
    '<link rel="stylesheet" href="https://example.com/x.css">',
    '<meta http-equiv="refresh" content="0;url=https://example.com">',
    '<base href="https://example.com/">',
    '<iframe src="https://example.com"></iframe>',
    '<button formaction="https://example.com/x">go</button>',
  ])("keeps raw markup from reaching the page: %s", (raw) => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(`text\n\n${raw}\n`);
    expect(root.querySelector("style, form, link, meta, base, iframe, [style], [formaction]")).toBeNull();
    expect(root.textContent).not.toContain("outline");
  });

  it("lets only a link name another host", () => {
    const at = (name: string) => `https://example.com/${name}`;
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(
      [
        `[A link](${at("link")})`,
        `<img src="a.png" srcset="b.png 1x, ${at("srcset")} 2x">`,
        `<picture><source srcset="${at("source")}"><img src="a.png"></picture>`,
        `<input type="image" src="${at("input")}">`,
        `<video poster="${at("poster")}" src="${at("video")}"></video>`,
        `<table background="${at("table")}"><tr><td background="${at("cell")}">cell</td></tr></table>`,
        '<input type="image" src="//example.com/no-scheme">',
        String.raw`<input type="image" src="/\example.com/mixed">`,
      ].join("\n\n"),
    );
    const named = [...root.querySelectorAll("*")].flatMap((el) =>
      [...el.attributes]
        .filter((attr) => attr.value.includes("example.com"))
        .map((attr) => `${el.localName}[${attr.name}]`),
    );
    expect(named).toEqual(["a[href]"]);
    expect([...root.querySelectorAll("img")].map((img) => img.dataset.src)).toEqual(["a.png", "a.png"]);
    expect(root.querySelector("td")?.textContent).toBe("cell");
  });

  it("keeps the raw HTML READMEs rely on", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(
      '<div align="center"><img src="a.png" width="20"></div>\n\n<details><summary>More</summary>x</details>\n\n- [x] done\n',
    );
    expect(root.querySelector("div[align='center'] img")?.getAttribute("width")).toBe("20");
    expect(root.querySelector("details summary")).not.toBeNull();
    expect(root.querySelector("input[type='checkbox']")).not.toBeNull();
  });

  const blocks = (md: string) => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(md);
    const lines = [...root.querySelectorAll<HTMLElement>(":scope > [data-line]")].map((e) => [
      e.dataset.line,
      e.firstElementChild?.tagName,
    ]);
    return { root, lines };
  };

  it("keeps Markdown between a container's tags inside it (#1524)", () => {
    const { root, lines } = blocks("<details>\n<summary>Summary</summary>\n\nContent\n\n</details>\n\nAfter\n");
    const details = root.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector(":scope > summary")?.textContent).toBe("Summary");
    expect(details.querySelector(":scope > p")?.textContent).toBe("Content");
    expect(root.querySelector(":scope > [data-line] > p")?.textContent).toBe("After");
    expect(lines).toEqual([
      ["0", "DETAILS"],
      ["7", "P"],
    ]);
  });

  it.each([
    ["close right after the text", "<details>\n<summary>S</summary>\n\nContent\n</details>\n", "details > p"],
    ["kept open", "<details open>\n<summary>S</summary>\n\n- a\n- b\n\n</details>\n", "details[open] > ul > li"],
    ["a centred README header", '<div align="center">\n\n# Title\n\n</div>\n', "div[align='center'] > h1"],
    [
      "an aligned mermaid container",
      '<div align="left" style="width: 960px;">\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n</div>\n',
      "div[align='left']:not([style]) > [data-mermaid]",
    ],
    ["a section", "<section>\n\n```js\nx\n```\n\n</section>\n", "section > pre > code"],
    ["upper case", "<DETAILS>\n<SUMMARY>S</SUMMARY>\n\nContent\n\n</DETAILS>\n", "details > p"],
    ["a list item", "- item\n  <details>\n  <summary>S</summary>\n\n  body\n\n  </details>\n", "li details"],
  ])("renders the content of a container: %s", (_, md, selector) => {
    expect(blocks(md).root.querySelector(selector)).not.toBeNull();
  });

  it("nests containers and ends each at its own close", () => {
    const { root, lines } = blocks(
      "<details>\n<summary>A</summary>\n\n<details>\n<summary>B</summary>\n\ninner\n\n</details>\n\nouter\n\n</details>\n\nafter\n",
    );
    const [outer, inner] = [...root.querySelectorAll("details")];
    expect(inner!.parentElement).toBe(outer);
    expect(inner!.querySelector(":scope > p")?.textContent).toBe("inner");
    expect(outer!.querySelector(":scope > p")?.textContent).toBe("outer");
    expect(lines).toEqual([
      ["0", "DETAILS"],
      ["14", "P"],
    ]);
  });

  it("leaves blocks alone when the container is closed in its own block or only mentioned", () => {
    expect(blocks("<details><summary>S</summary>x</details>\n\nNext\n").lines).toEqual([
      ["0", "DETAILS"],
      ["2", "P"],
    ]);
    expect(blocks("<!-- <details> -->\n\nOne\n\nTwo\n").lines.map(([l]) => l)).toEqual(["0", "2", "4"]);
    expect(blocks("```html\n<details>\n```\n\nOne\n\n`<div>` code\n\nTwo\n").lines.map(([l]) => l)).toEqual([
      "0",
      "4",
      "6",
      "8",
    ]);
    expect(blocks('<img src="a.png" alt="<div>">\n\n<br/>\n\nOne\n').lines.map(([l]) => l)).toEqual(["0", "2", "4"]);
  });

  it("keeps everything after a container that's never closed inside it", () => {
    const { root, lines } = blocks("Intro\n\n<details>\n<summary>S</summary>\n\nOne\n\nTwo\n");
    expect([...root.querySelectorAll("details > p")].map((p) => p.textContent)).toEqual(["One", "Two"]);
    expect(lines).toEqual([
      ["0", "P"],
      ["2", "DETAILS"],
    ]);
  });

  it("ignores a stray close", () => {
    expect(blocks("One\n\n</div>\n\nTwo\n").lines.map(([l]) => l)).toEqual(["0", "2", "4"]);
    expect(blocks("</details>\n\n<details>\n<summary>S</summary>\n\nIn\n\n</details>\n\nOut\n").lines).toEqual([
      ["0", undefined],
      ["2", "DETAILS"],
      ["9", "P"],
    ]);
  });

  it("dedupes heading anchors", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown("## Same\n\n## Same\n");
    expect([...root.querySelectorAll("h2")].map((h) => h.id)).toEqual(["user-content-same", "user-content-same-1"]);
    expect(slugify("Hello, World! v2")).toBe("hello-world-v2");
  });

  it("makes heading anchors from the visible text, as GitHub does", () => {
    const text = "## [1.2.0](https://example.com/v1.2.0) `<T>` _x_\n\n## हिन्दी\n";
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(text);
    expect([...root.querySelectorAll("h2")].map((h) => h.id)).toEqual(["user-content-120-t-x", "user-content-हिन्दी"]);
    expect(headingLine(text, "120-t-x")).toBe(0);
  });

  it("reserves literal and generated heading anchors in document order", () => {
    const titles = ["Setup", "Setup-1", "Setup", "Setup-2", "Setup"];
    const text = titles.map((title) => "## " + title).join("\n\n");
    const slugs = ["setup", "setup-1", "setup-2", "setup-2-1", "setup-3"];
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(text);
    expect([...root.querySelectorAll("h2")].map((heading) => heading.id)).toEqual(
      slugs.map((slug) => "user-content-" + slug),
    );
    expect(slugs.map((slug) => headingLine(text, slug))).toEqual([0, 2, 4, 6, 8]);
  });

  it("finds the source line of a heading anchor, as a link from another file opens there", () => {
    const text = [
      "---",
      "title: x",
      "---",
      "# 成交对账",
      "",
      "```md",
      "## 5.2 状态机",
      "```",
      "",
      "## 5.2 状态机",
      "",
      "正文",
      "",
      "## 5.2 状态机",
      "",
      "### 4.1 Dubbo（`otcs-t0-server` client）",
    ].join("\n");
    expect(headingLine(text, "成交对账")).toBe(3);
    expect(headingLine(text, "52-状态机")).toBe(9);
    expect(headingLine(text, "52-状态机-1")).toBe(13);
    expect(headingLine(text, "user-content-52-状态机")).toBe(9);
    expect(headingLine(text, "41-dubbootcs-t0-server-client")).toBe(15);
    const link = resolveLink("/repo/a.md", "b.md#52-%E7%8A%B6%E6%80%81%E6%9C%BA");
    expect(link).toEqual({ kind: "file", path: "/repo/b.md", anchor: "52-状态机" });
    expect(headingLine(text, "missing")).toBeNull();
    expect(headingLine(text, "")).toBeNull();
  });

  it("matches an anchor whose slug itself starts with the prefix", () => {
    // GitHub gives "User Content Guide" the slug `user-content-guide`, which also looks prefixed.
    const text = "intro\n\n## User Content Guide\n\n## Guide";
    expect(headingLine(text, "user-content-guide")).toBe(4);
    expect(headingLine(text, "user-content-user-content-guide")).toBe(2);
    expect(headingLine("intro\n\n## Guide", "user-content-guide")).toBe(2);
  });

  it("resolves links against the file", () => {
    const file = "/repo/docs/guide.md";
    expect(resolveLink(file, "https://x.dev")).toEqual({ kind: "external", url: "https://x.dev" });
    expect(resolveLink(file, "#setup")).toEqual({ kind: "anchor", id: "setup" });
    expect(resolveLink(file, "../src/main.rs#L12")).toEqual({ kind: "file", path: "/repo/src/main.rs", line: 11 });
    expect(resolveLink(file, "other%20file.md#intro")).toEqual({
      kind: "file",
      path: "/repo/docs/other file.md",
      anchor: "intro",
    });
    expect(resolveLink(file, "javascript:alert(1)")).toBeNull();
    // Not percent-encoding (raw HTML, docutils): taken as written.
    expect(resolveLink(file, "50%off.png")).toEqual({ kind: "file", path: "/repo/docs/50%off.png" });
    expect(resolveLink(file, "#100%")).toEqual({ kind: "anchor", id: "100%" });
    expect(joinPath("C:/repo/docs", "../a.md")).toBe("C:/repo/a.md");
    expect(joinPath("C:/repo/docs", "D:/shared/a.md")).toBe("D:/shared/a.md");
    expect(joinPath("/repo", "../../a.md")).toBe("/a.md");
  });

  // On Windows, opening `//server/share` signs in to that server with the user's credentials.
  it("resolves no link to a network share, however the file spells it", () => {
    const file = "C:/repo/docs/guide.md";
    for (const href of [
      "/\\evil/share/x.png",
      "/%5Cevil/share/x.png",
      "//evil/share/x.png",
      "/%2Fevil/share/x.png",
      "file:///%5Cevil/share/x.png",
      "file:////evil/share/x.png",
      "%5C%5Cevil%5Cshare%5Cx.png",
    ]) {
      expect(resolveLink(file, href), href).toBeNull();
    }
    expect(resolveLink("/guide.md", "../%5Cevil/share/x.png"), "file at the root").toBeNull();
    expect(resolveLink(file, "/docs/a.png")).toEqual({ kind: "file", path: "/docs/a.png" });
  });

  it("interpolates the preview offset between blocks", () => {
    const blocks = [
      { line: 0, top: 0 },
      { line: 10, top: 100 },
    ];
    expect(previewOffsetForLine(blocks, 5, 400)).toBe(50);
    expect(previewOffsetForLine(blocks, 10, 400)).toBe(100);
    expect(previewOffsetForLine(blocks, 10.5, 400)).toBe(250);
    expect(previewOffsetForLine([], 3, 400)).toBe(0);
  });

  it("tracks table rows across the delimiter and excludes trailing blank lines from a block", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\nNext");
    const table = root.querySelector("table[data-markdown-table]")!;
    expect(table.querySelectorAll("tr")).toHaveLength(3);
    expect(table.parentElement?.dataset).toMatchObject({ line: "0", endLine: "4" });
    expect(root.lastElementChild?.getAttribute("data-line")).toBe("5");
  });

  it("follows source characters inside a wrapped block and crosses the gap below its rendered box", () => {
    const blocks = [
      { line: 0, endLine: 2, top: 10, bottom: 110 },
      { line: 4, endLine: 5, top: 130, bottom: 160 },
    ];
    const sourceOffsets = [0, 80, 100, 101, 102, 110];
    expect(previewOffsetForLine(blocks, 0.5, 400, sourceOffsets)).toBe(50);
    expect(previewOffsetForLine(blocks, 1, 400, sourceOffsets)).toBe(90);
    expect(previewOffsetForLine(blocks, 2, 400, sourceOffsets)).toBe(110);
    expect(previewOffsetForLine(blocks, 3, 400, sourceOffsets)).toBe(120);
    expect(previewOffsetForLine(blocks, 4, 400, sourceOffsets)).toBe(130);
  });

  it("maps a preview offset back to the source position shown there", () => {
    const blocks = [
      { line: 2, endLine: 4, top: 10, bottom: 110 },
      { line: 6, endLine: 7, top: 130, bottom: 160, offsetForLine: (line: number) => 130 + (line - 6) * 30 },
    ];
    const sourceOffsets = [0, 1, 2, 82, 102, 103, 104, 112];
    for (const line of [2.5, 3, 3.75, 4, 5, 6, 6.5]) {
      const offset = previewOffsetForLine(blocks, line, 400, sourceOffsets);
      expect(previewPositionAtOffset(blocks, offset, 400, sourceOffsets)).toBeCloseTo(line, 2);
    }
    expect(previewPositionAtOffset(blocks, 0, 400, sourceOffsets)).toBe(0);
    expect(previewPositionAtOffset([], 50, 400)).toBe(0);
  });

  it("finds the block at the top of a scrolled preview", () => {
    const blocks = [
      { line: 2, top: 0 },
      { line: 10, top: 100 },
      { line: 20, top: 300 },
    ];
    expect(previewLineAtOffset(blocks, 0)).toBe(2);
    expect(previewLineAtOffset(blocks, 99)).toBe(10);
    expect(previewLineAtOffset(blocks, 299)).toBe(20);
    expect(previewLineAtOffset(blocks, 250)).toBe(10);
    expect(previewLineAtOffset(blocks, 5000)).toBe(20);
    expect(previewLineAtOffset([], 50)).toBe(0);
  });

  it("reads only the offsets needed to locate the last block at the viewport top", () => {
    let reads = 0;
    const blocks = Array.from({ length: 1024 }, (_, line) => ({
      line,
      get top() {
        reads++;
        return Math.floor(line / 2) * 20;
      },
    }));
    expect(previewLineAtOffset(blocks, 999)).toBe(101);
    expect(reads).toBe(10);
  });

  it("renders LaTeX math blocks with source lines and inline math", () => {
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown("# Heading\n\n$$\nx^2 + y^2 = z^2\n$$\n\nInline $a_1 + b_2$.\n");
    expect(root.querySelectorAll("[data-math]")).toHaveLength(2);
    renderMath(root);
    const lines = [...root.querySelectorAll<HTMLElement>(":scope > [data-line]")].map((e) => e.dataset.line);
    expect(lines).toEqual(["0", "2", "6"]);
    expect(root.querySelector(".katex-display")).not.toBeNull();
    expect(root.querySelectorAll(".katex")).toHaveLength(2);
  });
});

describe("markdown preview re-rendering", () => {
  afterEach(() => vi.restoreAllMocks());

  const blocks = [
    "---\ntitle: Notes\n---",
    "# Title",
    "# Title",
    "Some *text* with [a ref][r] and a footnote-ish [b].",
    "[r]: https://example.com/r\n[b]: ./b.md",
    "<details>\n<summary>More</summary>",
    "- inside\n- the container",
    "</details>",
    '<p align="center"><img src="logo.png" alt="logo"></p>',
    "```mermaid\ngraph TD; A-->B\n```",
    "```ts\nconst a = <div>x</div>;\n```",
    "| a | b |\n|---|---|\n| 1 | <b>2</b> |",
    '<span is="x-span">custom</span> and <body class="x"> and </body> text',
    "> quote\n> more",
    "$$\nx^2 + y^2 = z^2\n$$",
    "Inline $a_1 + b_2$ math.",
    "Last paragraph.",
  ];
  const doc = (parts: readonly string[]) => parts.join("\n\n") + "\n";
  /** Renders `text` with `render` and checks it against the whole-document render. */
  const same = (render: (text: string) => string, text: string) => expect(render(text)).toBe(renderMarkdown(text));

  it("renders what the whole document renders, before and after each block is edited", () => {
    const render = createMarkdownRenderer();
    same(render, doc(blocks));
    same(render, doc(blocks));
    for (const i of blocks.keys()) {
      same(render, doc(blocks.map((b, j) => (j === i ? `${b} edited` : b))));
      same(render, doc(blocks.filter((_, j) => j !== i)));
    }
    same(render, "");
    same(render, doc(blocks));
  });

  it("renders a large document as a whole, sanitizing only what an edit changed", { timeout: 20_000 }, () => {
    const asWritten = readFileSync(resolve(import.meta.dirname, "../../../../plugins/README.md"), "utf8");
    // As written, a bare `<title>` swallows the rest of the file, so it is rendered as a whole.
    for (const [readme, reuses] of [
      [asWritten.replace('"<title> failed', '"`<title>` failed'), true],
      [asWritten, false],
    ] as const) {
      const render = createMarkdownRenderer();
      same(render, readme);
      // Byte offsets can land inside a large fence as the README grows. Edit small
      // paragraph blocks so the budget measures cache reuse, not the fixture's block size.
      const paragraphs = parseMarkdownBlocks(readme).filter((b) => b.html.startsWith("<p>") && b.html.length < 500);
      const lines = readme.split("\n");
      expect(paragraphs.length).toBeGreaterThan(3);
      for (const at of [0.1, 0.5, 0.9]) {
        const line = paragraphs[Math.floor(paragraphs.length * at)]!.line;
        const i = lines.slice(0, line).reduce((offset, text) => offset + text.length + 1, 0);
        const edited = `${readme.slice(0, i)}Typed ${readme.slice(i)}`;
        const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
        const html = render(edited);
        const sanitized = parse.mock.calls.map(([dirty]) => String(dirty));
        parse.mockRestore();
        expect(html).toBe(renderMarkdown(edited));
        expect(sanitized).toHaveLength(1);
        expect(sanitized[0]!.includes("data-marker")).toBe(reuses);
        if (reuses) expect(sanitized[0]!.length).toBeLessThan(2000);
      }
    }
  });

  it("sanitizes only the blocks an edit changed", () => {
    const render = createMarkdownRenderer();
    render(doc(blocks));
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    same(render, doc(blocks.map((b) => (b === "Last paragraph." ? "Last paragraph, edited." : b))));
    const sanitized = parse.mock.calls.map(([html]) => String(html));
    expect(sanitized.filter((html) => html.includes("Last paragraph, edited."))).toHaveLength(2);
    expect(sanitized.filter((html) => html.includes("quote"))).toHaveLength(1);
  });

  // In one pass, an unclosed tag carries into the blocks after it.
  it.each([
    ["formatting", "Bold <b>starts here"],
    ["link", '<a href="https://example.com">open link'],
    ["raw text", "<textarea>"],
    ["select", "<select><option>a"],
    ["template", "<template>"],
    ["comment", "<!-- never closed"],
    ["object", "<object>"],
    ["frameset", "<frameset>"],
    ["plaintext", "<plaintext>"],
    ["early close", "</div><p>x</p><div>"],
    ["svg", "<svg><foreignObject>"],
    ["close of the wrapper", "Text with a stray </div> close."],
  ])("renders a block that leaks into the next (%s) as the whole document does", (_, leak) => {
    const render = createMarkdownRenderer();
    const parts = [...blocks.slice(0, 8), leak, ...blocks.slice(8)];
    same(render, doc(parts));
    same(render, doc(parts));
    same(render, doc([...parts, "One more."]));
    same(render, doc(blocks));
  });

  it.each([
    ["formatting", "Bold <b>starts here", "ends here</b>."],
    ["link", '<a href="https://example.com">open link', "closed</a> here."],
    ["raw text", "<textarea>", "</textarea>"],
    ["object", "<object>", "</object>"],
    ["comment", "<!-- opens here", "closes here -->"],
  ])("renders a tag that closes in a later block (%s) as the whole document does", (_, opens, closes) => {
    const render = createMarkdownRenderer();
    const parts = [...blocks.slice(0, 8), opens, "Between.", closes, ...blocks.slice(8)];
    same(render, doc(parts));
    same(render, doc(parts.map((b) => (b === "Between." ? "Between, edited." : b))));
    same(render, doc(parts.filter((b) => b !== opens)));
    same(render, doc(parts.filter((b) => b !== closes)));
    same(render, doc(parts));
  });

  it("renders forms and framesets, which change how the parser reads later blocks, as the whole document does", () => {
    const render = createMarkdownRenderer();
    same(render, doc(["Text", "<frameset>"]));
    same(render, doc(["<frameset>"]));
    same(render, doc(["<p>one<form>two", "<p>three<form>four"]));
    same(render, doc(["<p>three<form>four"]));
    same(render, doc(["Text", "<p>three<form>four"]));
  });

  it("renders the whole document in one pass while a block leaks", () => {
    const render = createMarkdownRenderer();
    const text = doc(["Bold <b>starts here", "Still bold."]);
    render(text);
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    const html = render(text);
    expect(parse.mock.calls.map(([dirty]) => String(dirty))).toEqual([
      expect.stringMatching(/starts here[\s\S]*Still bold/),
    ]);
    const root = document.createElement("div");
    root.innerHTML = html;
    expect(root.querySelector('[data-line="2"] b')?.textContent).toBe("Still bold.");
  });
});

describe("table inline token wrapping annotations", () => {
  it("classifies short atomic tokens as nowrap, long unbroken runs as breakable, and multi-word/hyphenated/CJK as default", () => {
    expect(classifyTableToken("datetime")).toBe("nowrap");
    expect(classifyTableToken("string")).toBe("nowrap");
    expect(classifyTableToken("--dry-run")).toBe("nowrap");
    expect(classifyTableToken("GetItemMetadata")).toBe("nowrap");
    expect(classifyTableToken("中文标识")).toBe("nowrap");

    expect(classifyTableToken("git fetch origin main && git rebase origin/main")).toBeNull();
    expect(classifyTableToken("550e8400-e29b-41d4-a716-446655440000")).toBeNull();
    expect(classifyTableToken("/v1/orders/{id}/cancel")).toBeNull();
    expect(classifyTableToken("这是一个很长的中文链接标题用于测试表格列宽自动换行")).toBeNull();
    expect(classifyTableToken("   ")).toBeNull();

    expect(classifyTableToken("packages/checkout-api/src/handlers/inventory/ReservationController.ts")).toBe(
      "breakable",
    );
    expect(classifyTableToken("https://example.com/docs/guides/markdown/tables/column-width-layout")).toBe("breakable");
    expect(classifyTableToken("very_long_database_column_identifier_without_spaces")).toBe("breakable");
  });

  it("annotates short and long table cell code/links without marking pre blocks or honoring spoofed attributes", () => {
    const source = [
      "| `id` | Type | Reference |",
      "| --- | --- | --- |",
      "| `time` | `datetime` | [See `string` docs](https://example.com) |",
      "| `path` | `packages/checkout-api/src/handlers/inventory/ReservationController.ts` | https://example.com/docs/guides/markdown/tables/column-width-layout |",
      "| `cmd` | `git fetch origin && git rebase` | [PR-123](https://example.com/pr/123) |",
      "",
      '<table><tr><td><pre><code>short</code></pre></td><td><span data-md-nowrap="" data-md-breakable="">spoof</span></td></tr></table>',
      "",
      "Outside table `datetime`.",
    ].join("\n");

    const html = renderMarkdown(source);
    expect(createMarkdownRenderer()(source)).toBe(html);

    const root = document.createElement("div");
    root.innerHTML = html;

    const nowrapTexts = [...root.querySelectorAll("[data-md-nowrap]")].map((el) => el.textContent);
    expect(nowrapTexts).toEqual(["id", "time", "datetime", "string", "path", "cmd", "PR-123"]);

    const breakableTexts = [...root.querySelectorAll("[data-md-breakable]")].map((el) => el.textContent);
    expect(breakableTexts).toEqual([
      "packages/checkout-api/src/handlers/inventory/ReservationController.ts",
      "https://example.com/docs/guides/markdown/tables/column-width-layout",
    ]);

    expect(root.querySelector("pre code")?.hasAttribute("data-md-nowrap")).toBe(false);
    expect(root.querySelector("span")?.hasAttribute("data-md-nowrap")).toBe(false);
    expect(root.querySelector("span")?.hasAttribute("data-md-breakable")).toBe(false);
  });
});
