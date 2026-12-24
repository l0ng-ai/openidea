import { EditorState, Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { headingLine, renderMarkdown } from "./render";
import { tableOfContentsChange } from "./tableOfContents";

/** `source` with its table of contents made or updated; `|` is the caret (the start without one). */
function generate(source: string): string | null {
  const caret = Math.max(source.indexOf("|"), 0);
  const state = EditorState.create({ doc: source.replace("|", "") });
  const changes = tableOfContentsChange(state.doc, caret);
  return changes && state.update({ changes }).state.doc.toString();
}

const toc = (...items: string[]) => ["<!-- TOC -->", ...items, "<!-- TOC -->"].join("\n");

/** The list made for `headings`. */
const itemsOf = (...headings: string[]) => {
  const out = generate(headings.join("\n\n"))!;
  return out.slice(out.indexOf("\n") + 1, out.lastIndexOf("\n<!-- TOC -->")).split("\n");
};

describe("table of contents", () => {
  it("lists the headings, nested by level", () => {
    expect(generate("# Guide\n|\n## Install\n\n### macOS\n\n## Use\n\nSetext\n======\n")).toBe(
      `# Guide\n${toc(
        "* [Guide](#guide)",
        "  * [Install](#install)",
        "    * [macOS](#macos)",
        "  * [Use](#use)",
        "* [Setext](#setext)",
      )}\n## Install\n\n### macOS\n\n## Use\n\nSetext\n======\n`,
    );
  });

  it("nests by one step where a level is skipped, so the list never turns into code", () => {
    expect(itemsOf("## A", "###### B", "#### C", "# D", "#### E")).toEqual([
      "* [A](#a)",
      "  * [B](#b)",
      "  * [C](#c)",
      "* [D](#d)",
      "  * [E](#e)",
    ]);
  });

  it.each([
    ["# A `code` **bold** _em_", "* [A `code` **bold** _em_](#a-code-bold-em)"],
    ["## [1.2.0](https://example.com/v1.2.0) (2026-01-01)", "* [1.2.0 (2026-01-01)](#120-2026-01-01)"],
    ["## **[Link](a.md) text**", "* [**Link text**](#link-text)"],
    ["## ***both***", "* [***both***](#both)"],
    ['## Title <a id="x"></a>', "* [Title](#title-)"],
    ["## The `<div>` element", "* [The `<div>` element](#the-div-element)"],
    ["## Logo ![alt](logo.png)", "* [Logo](#logo-)"],
    ["## ![icon](i.svg) Features", "* [Features](#-features)"],
    ["## **Foo ![badge](b.svg)** bar", "* [**Foo** bar](#foo--bar)"],
    ["## **![logo](l.svg)** Foo", "* [Foo](#-foo)"],
    ["## C:\\ <br>", "* [C:\\\\](#c-)"],
    ["## C:\\", "* [C:\\\\](#c)"],
    ["## Range $[0, 1)$", "* [Range $\\lbrack 0, 1)$](#range-0-1)"],
    ["## Root $\\sqrt[3]{x}$", "* [Root $\\sqrt[3]{x}$](#root-sqrt3x)"],
    ["## Array [T] \\[x]", "* [Array \\[T\\] \\[x\\]](#array-t-x)"],
    ["## Привет, мир!", "* [Привет, мир!](#привет-мир)"],
    ["## हिन्दी", "* [हिन्दी](#हिन्दी)"],
    ["## Closed ##", "* [Closed](#closed)"],
  ])("links %s", (heading, item) => {
    expect(itemsOf(heading)).toEqual([item]);
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(generate(heading)!);
    const id = decodeURIComponent(root.querySelector("li > a")!.getAttribute("href")!.slice(1));
    expect(root.querySelector("h1, h2")!.id).toBe(`user-content-${id}`);
  });

  it("gives repeated headings the anchors the preview gives them", () => {
    const source = "# A\n\n## Same\n\n## Same\n\n## [Same](b.md)\n\n## Same-1\n";
    const out = generate(source)!;
    const anchors = [...out.matchAll(/\]\(#(.*)\)$/gm)].map((m) => m[1]!);
    expect(anchors).toEqual(["a", "same", "same-1", "same-2", "same-1-1"]);
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(out);
    expect([...root.querySelectorAll("h1, h2")].map((h) => h.id)).toEqual(anchors.map((a) => `user-content-${a}`));
    const lines = out.split("\n");
    expect(anchors.map((a) => lines[headingLine(out, a)!])).toEqual(source.trim().split("\n\n"));
    expect(root.querySelectorAll("li a")).toHaveLength(5);
  });

  it("skips headings without text, and code and front matter", () => {
    expect(itemsOf("# A", "#", "## ![only](image.png)", "```sh\n# comment\n```", "    # indented")).toEqual([
      "* [A](#a)",
    ]);
    expect(itemsOf("# A", "## 🚀")).toEqual(["* [A](#a)"]);
    expect(generate("---\ntitle: x\n# note\n---\n# A\n")).toBe(
      `---\ntitle: x\n# note\n---\n${toc("* [A](#a)")}\n# A\n`,
    );
  });

  it("leaves out headings marked with a comment, and lists what is nested in them", () => {
    const omit = "<!-- omit from toc -->";
    expect(itemsOf("# A", `${omit}\n## Same`, "### Same", `## C ${omit}`, `text\n${omit}\nD\n---`, "## E")).toEqual([
      "* [A](#a)",
      "  * [Same](#same-1)",
      "  * [E](#e)",
    ]);
    expect(itemsOf("# A", "## B <!--  Omit In TOC -->", "<!--omit in toc-->\n## C")).toEqual(["* [A](#a)"]);
    expect(itemsOf("# A", omit, "## B", `${omit}\n\n\n## C`, `</p>\n${omit}\n\n## D`)).toEqual(["* [A](#a)"]);
  });

  it.each([
    ["text after the comment", "<!-- omit from toc -->\n\ntext\n\n## B"],
    ["another comment", "<!-- omit -->\n## B"],
    ["more text in the comment", "<!-- do not omit from toc -->\n## B"],
    ["text beside the comment", "<!-- omit from toc --> x\n## B"],
    ["the comment as code", "## B `<!-- omit from toc -->`"],
    ["the comment in a code block", "```\n<!-- omit from toc -->\n```\n## B"],
  ])("lists a heading with %s", (_, heading) => {
    expect(itemsOf("# A", heading)).toHaveLength(2);
  });

  it("empties the table when every heading is left out, unless it has a title", () => {
    const heading = "<!-- omit from toc -->\n# A";
    const emptied = `${toc()}\n\n${heading}`;
    expect(generate(`${toc("* [A](#a)")}\n\n${heading}`)).toBe(emptied);
    expect(generate(emptied)).toBe(emptied);
    expect(generate(`${emptied}\n\n# B`)).toBe(`${toc("* [B](#b)")}\n\n${heading}\n\n# B`);
    expect(generate(`${toc("## Contents", "", "* [A](#a)")}\n${heading}`)).toBeNull();
    expect(generate(heading)).toBeNull();
  });

  it("does not come between the comment and its heading", () => {
    const omitted = "<!-- omit from toc -->\n# Contents";
    const A = toc("* [A](#a)");
    expect(generate("<!-- omit from toc -->\n|# Contents\n\n# A")).toBe(`${omitted}\n${A}\n\n# A`);
    expect(generate("<!-- omit| from toc -->\n# Contents\n\n# A")).toBe(`${omitted}\n${A}\n\n# A`);
    expect(generate("|<!-- omit from toc -->\n# Contents\n\n# A")).toBe(`${A}\n${omitted}\n\n# A`);
    expect(generate("<!-- omit from toc -->\n# Contents\n|\n# A")).toBe(`${omitted}\n${A}\n# A`);
    expect(generate("<!-- omit from toc -->\n|\n# Contents\n\n# A")).toBe(
      `<!-- omit from toc -->\n\n# Contents\n${A}\n\n# A`,
    );
    expect(generate("<br|>\n<!-- omit from toc -->\n\n# Contents\n\n# A")).toBe(
      `<br>\n<!-- omit from toc -->\n\n# Contents\n${A}\n\n# A`,
    );
  });

  it("has nothing to do without headings", () => {
    expect(generate("text\n")).toBeNull();
    expect(generate("")).toBeNull();
    expect(generate("---\ntitle: x\n---")).toBeNull();
    expect(generate(`${toc("* [A](#a)")}\n`)).toBeNull();
  });

  const A = toc("* [A](#a)");
  it.each([
    ["at the start of a block, before it", "|# A\n\ntext", `${A}\n# A\n\ntext`],
    ["inside a block, after it", "# A|\n\ntext", `# A\n${A}\n\ntext`],
    ["on a blank line, in its place", "# A\n\n|\n\ntext", `# A\n\n${A}\n\ntext`],
    ["in an underlined heading, after the underline", "A|\n=\ntext", `A\n=\n${A}\ntext`],
    ["in a code block, after it", "# A\n```\nx\n|\ny\n```", `# A\n\`\`\`\nx\n\ny\n\`\`\`\n${A}`],
    ["after an HTML block, past a blank line", "<div>\nx|\n</div>\n\n# A", `<div>\nx\n</div>\n\n${A}\n\n# A`],
    ["on the blank line that ends an HTML block, below it", "<div>\n</div>\n|\n# A", `<div>\n</div>\n\n${A}\n# A`],
    ["at the end of the file", "# A\n\ntext\n|", `# A\n\ntext\n${A}`],
  ])("inserts %s", (_, source, expected) => {
    expect(generate(source)).toBe(expected);
  });

  it("updates the existing table wherever the caret is", () => {
    const source = `# A\n\n${toc("* [Old](#old)", "", "  - [Older](#older)")}\n\n## B|\n`;
    const updated = `# A\n\n${toc("* [A](#a)", "  * [B](#b)")}\n\n## B\n`;
    expect(generate(source)).toBe(updated);
    expect(tableOfContentsChange(Text.of(updated.split("\n")), 0)).toEqual([]);
  });

  it("fills an empty pair and a table inside an HTML container", () => {
    expect(generate("# A\n<!-- TOC -->\n<!-- TOC -->\n")).toBe(`# A\n${A}\n`);
    expect(generate("# A\n\n<details>\n<!-- TOC -->\n* x\n<!-- TOC -->\n</details>\n")).toBe(
      `# A\n\n<details>\n${A}\n</details>\n`,
    );
  });

  it("replaces wrapped items and keeps a title", () => {
    expect(generate(`# A\n${toc("* [Long", "  heading](#long-heading)", "* [B", "c](#b-c)")}\n`)).toBe(`# A\n${A}\n`);
    expect(generate(`${toc("## Contents", "", "* [Old](#old)")}\n# A\n`)).toBe(
      `${toc("## Contents", "", "* [A](#a)")}\n# A\n`,
    );
  });

  it("keeps the text after a marker without its pair", () => {
    expect(generate("# A\n<!-- TOC -->\n\ntext\n")).toBe(`# A\n${A}\n\ntext\n`);
    expect(generate(`<!-- TOC -->\ntext\n\n* item\n\n${toc("* old")}\n# A\n`)).toBe(
      `<!-- TOC -->\ntext\n\n* item\n\n${A}\n# A\n`,
    );
    expect(generate(`<!-- TOC -->\n* item\n\ntext\n\n${toc("* old")}\n# A\n`)).toBe(
      `<!-- TOC -->\n* item\n\ntext\n\n${A}\n# A\n`,
    );
  });

  it("does not take markers in code for a table", () => {
    const code = "```html\n<!-- TOC -->\n<!-- TOC -->\n```";
    expect(generate(`# A\n\n${code}\n|`)).toBe(`# A\n\n${code}\n${A}`);
  });
});
