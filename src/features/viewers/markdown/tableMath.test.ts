import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./render";
import { hasPreviewMathMarkup, markTableMath } from "./tableMath";

describe("preview math candidates", () => {
  it.each([
    '<span data-math="inline">x</span>',
    '<div data-math="display">x</div>',
    "<span DATA-MATH = 'inline'>x</span>",
    "<span data-math>x</span>",
  ])("keeps existing math placeholders: %s", (html) => {
    expect(hasPreviewMathMarkup(html)).toBe(true);
  });

  it.each([
    "<p>$x$ and \\(y\\)</p>",
    '<span data-math-svg="inline">x</span>',
    "<table><tr><td>C:\\work\\docs and \\d+</td></tr></table>",
    "<table data-markdown-table><tr><td>$x$ and \\(y\\)</td></tr></table>",
    '<table data-markdown-table="false"><tr><td>$x$</td></tr></table>',
    '<TABLE DATA-MARKDOWN-TABLE = ""><TR><TD>$x$</TD></TR></TABLE>',
    "<table data-front-matter><tr><td>$x$ and \\[y\\]</td></tr></table>",
    '<table data-front-matter="true"><tr><td>$x$</td></tr></table>',
  ])("skips text that needs no raw table processing: %s", (html) => {
    expect(hasPreviewMathMarkup(html)).toBe(false);
  });

  it.each(["$x$", "$$x$$", "\\(x\\)", "\\[x\\]"])("keeps supported raw table delimiters: %s", (math) => {
    const html = "<table><tr><td>" + math + "</td></tr></table>";
    expect(hasPreviewMathMarkup(html)).toBe(true);
    const root = document.createElement("div");
    root.innerHTML = html;
    markTableMath(root);
    expect(root.querySelector("[data-math]")?.textContent).toBe("x");
  });

  it.each([
    '<TABLE class="formula"><TR><TD>$x$</TD></TR></TABLE>',
    '<table title=" data-markdown-table "><tr><td>$x$</td></tr></table>',
    "<table title=' data-front-matter '><tr><td>$x$</td></tr></table>",
    '<table title="a > b" class="formula"><tr><td>$x$</td></tr></table>',
    "<table data-markdown-tables><tr><td>$x$</td></tr></table>",
    "<table data-markdown-table><tr><td><table><tr><td>$x$</td></tr></table></td></tr></table>",
    "<table data-front-matter><tr><td><table><tr><td>\\(x\\)</td></tr></table></td></tr></table>",
  ])("does not hide raw tables behind other attributes or ancestors: %s", (html) => {
    expect(hasPreviewMathMarkup(html)).toBe(true);
    const root = document.createElement("div");
    root.innerHTML = html;
    markTableMath(root);
    expect(root.querySelector("[data-math]")?.textContent).toBe("x");
  });

  it("does not load math for generated API tables containing backslashes", () => {
    const html = renderMarkdown("| Field | Description |\n| --- | --- |\n| path | C:\\work\\docs |\n| regex | \\d+ |");
    expect(html).toContain("data-markdown-table");
    expect(html).not.toContain("data-math=");
    expect(hasPreviewMathMarkup(html)).toBe(false);
  });

  it("keeps math already tokenized in generated tables", () => {
    const html = renderMarkdown("| Formula |\n| --- |\n| $x$ |");
    expect(html).toContain("data-markdown-table");
    expect(html).toContain('data-math="inline"');
    expect(hasPreviewMathMarkup(html)).toBe(true);
  });

  it("recognizes delimiters decoded during sanitization", () => {
    const html = renderMarkdown("<table><tr><td>&#36;x&#36; and &#92;(y&#92;)</td></tr></table>");
    expect(hasPreviewMathMarkup(html)).toBe(true);
    const root = document.createElement("div");
    root.innerHTML = html;
    markTableMath(root);
    expect([...root.querySelectorAll("[data-math]")].map((node) => node.textContent)).toEqual(["x", "y"]);
  });

  it("allows conservative raw table candidates without changing actual math matching", () => {
    const html = "<table><tr><td><code>$x$</code> costs $5 and $10</td></tr></table>";
    expect(hasPreviewMathMarkup(html)).toBe(true);
    const root = document.createElement("div");
    root.innerHTML = html;
    markTableMath(root);
    expect(root.querySelector("[data-math]")).toBeNull();
  });
});
