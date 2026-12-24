import { describe, expect, it } from "vitest";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { mathExtension } from "./markdownMath";
import { markdownToSafeHtml } from "./markdownParser";
import { renderMath } from "./renderMarkdownMath";

const marked = new Marked({ gfm: true, breaks: false }).use(mathExtension());
/** As LSP hovers parse: see `markdownParser.ts`. */
const hoverMarked = new Marked({ gfm: true, breaks: false }).use(mathExtension({ strictBrackets: true }));

function parseSafe(md: string, parser = marked): HTMLElement {
  const html = parser.parse(md, { async: false }) as string;
  const root = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ["data-math"],
    FORBID_TAGS: ["style", "form"],
    FORBID_ATTR: ["style"],
    RETURN_DOM: true,
  }) as HTMLElement;
  renderMath(root);
  return root;
}

describe("markdown LaTeX math", () => {
  it("renders inline $...$ and avoids currency false positives", () => {
    const root = parseSafe(
      "Energy $E = mc^2$ and CJK 设$x=1$时.\n\nPrices: $5 and $10, or $5-$10, or $ 5 $, or \\$x\\$.",
    );
    expect(root.querySelectorAll(".katex")).toHaveLength(2);
    expect(root.querySelectorAll(".katex-display")).toHaveLength(0);
    const paras = [...root.querySelectorAll("p")];
    expect(paras[1]!.textContent).toBe("Prices: $5 and $10, or $5-$10, or $ 5 $, or $x$.");
  });

  it("renders GitHub-style protected inline math without the backticks", () => {
    const root = parseSafe("Prices $5 and $10, with **$`v_0`$** ($`\\theta`$) and $`\\text{price \\$10}`$.");
    const formulas = [...root.querySelectorAll(".katex annotation")].map((el) => el.textContent);
    expect(formulas).toEqual(["v_0", "\\theta", "\\text{price \\$10}"]);
    expect(root.querySelector("strong .katex annotation")?.textContent).toBe("v_0");
    expect(root.querySelector("p")?.textContent?.startsWith("Prices $5 and $10, with ")).toBe(true);
  });

  it("leaves separate code spans inside dollar signs as code", () => {
    const root = parseSafe("($`x` `y`$)");
    expect(root.querySelector("p")?.innerHTML).toBe("($<code>x</code> <code>y</code>$)");
  });

  it("matches a longer backtick delimiter around math inside emphasis", () => {
    const root = parseSafe("**($``x` + y``$)**");
    expect(root.querySelector("strong .katex annotation")?.textContent).toBe("x` + y");
    expect(root.querySelector("code")).toBeNull();
  });

  it("keeps an unfinished protected delimiter from swallowing a later formula", () => {
    const root = parseSafe("Unfinished $`x` and $y$.");
    expect(root.querySelector("p > code")?.textContent).toBe("x");
    expect(root.querySelector(".katex annotation")?.textContent).toBe("y");
  });

  it("prevents * and _ inside math from triggering emphasis while allowing emphasis around math", () => {
    const root = parseSafe("Formula $(a)_1 + (b)_2$ and $a * b$ and $c * d$, plus **$x^2$**.");
    expect(root.querySelector("em")).toBeNull();
    expect(root.querySelectorAll(".katex")).toHaveLength(4);
    expect(root.querySelector("strong .katex")).not.toBeNull();
  });

  it("renders multi-line, single-line, inline, and adjacent $$...$$ blocks", () => {
    const root = parseSafe(
      "Para\n$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$\n\n$$E = mc^2$$\n\n$$a$$ and $$b$$",
    );
    expect(root.querySelectorAll(".katex-display")).toHaveLength(4);
    expect(root.querySelector("p")?.textContent).toBe("Para");
    const lastP = [...root.querySelectorAll("p")].at(-1)!;
    expect(lastP.querySelectorAll(".katex-display")).toHaveLength(2);
    expect(lastP.textContent).toContain("and");
  });

  it("renders \\(...\\) and \\[...\\] without breaking escaped links", () => {
    const root = parseSafe("Inline \\(x + y\\).\n\n\\[\nx^2 + y^2 = z^2\n\\]\n\n\\[text\\](https://example.com)");
    expect(root.querySelectorAll(".katex")).toHaveLength(2);
    expect(root.querySelectorAll(".katex-display")).toHaveLength(1);
    const lastP = [...root.querySelectorAll("p")].at(-1)!;
    expect(lastP.textContent).toBe("[text](https://example.com)");
  });

  it("renders ```math code blocks while keeping ```latex and inline code literal", () => {
    const root = parseSafe("```math\n\\int_0^1 x^2 dx\n```\n\n```latex\n$x$\n```\n\nInline `$y$`.");
    expect(root.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(root.querySelector("pre > code.language-latex")?.textContent).toBe("$x$\n");
    expect(root.querySelector("p > code")?.textContent).toBe("$y$");
  });

  it("renders invalid LaTeX as an error node instead of throwing", () => {
    const root = parseSafe("Bad $\\unknowncommand{x}$ and $$\\frac{1$$");
    expect(root.querySelectorAll(".katex")).toHaveLength(1);
    expect(root.querySelector(".katex-error")).not.toBeNull();
    expect(root.textContent).toContain("\\unknowncommand");
  });

  it("blocks unsafe LaTeX trust commands and raw HTML style/script injection", () => {
    const root = parseSafe(
      [
        "$\\href{javascript:alert(1)}{click}$",
        '<div style="position:fixed">x</div>',
        '<span data-math="inline"><img src=x onerror=alert(1)>a</span>',
      ].join("\n\n"),
    );
    expect(root.querySelector("a")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("div[style]")).toBeNull();
    expect(root.querySelectorAll(".katex")).toHaveLength(2);
  });

  it("keeps LaTeX math and Sphinx roles in Python docstrings", () => {
    const root = document.createElement("div");
    root.innerHTML = markdownToSafeHtml(
      "Energy $E = mc^2$ and :math:`a^2 + b^2`, see :class:`pathlib.Path`.",
      true,
      "Python",
    );
    expect(root.querySelectorAll(".katex")).toHaveLength(2);
    const link = root.querySelector("a.cm-lsp-doc-role");
    expect(link?.textContent).toBe("pathlib.Path");
    expect(link?.getAttribute("href")).toContain("pathlib.html");
    const escaped = document.createElement("div");
    escaped.innerHTML = markdownToSafeHtml("Call \\(x\\) with $y$.", true, "Python");
    expect(escaped.querySelectorAll(".katex")).toHaveLength(1);
    expect(escaped.textContent).toContain("(x)");
  });

  describe("escaped brackets from LSP hovers", () => {
    const parseHover = (md: string) => parseSafe(md, hoverMarked);

    it("keeps unpadded bracket math elsewhere (agents, Markdown files)", () => {
      expect(parseSafe("\\[x^2\\]").querySelector(".katex-display")).not.toBeNull();
      expect(parseHover("\\[x^2\\]").querySelector(".katex")).toBeNull();
    });

    it("keeps the basedpyright str signature literal (#7454)", () => {
      const md = "str(bytes\\_or\\_buffer\\[, encoding\\[, errors\\]\\]) -&gt; str";
      const root = parseHover(md);
      expect(root.querySelector(".katex")).toBeNull();
      expect(root.textContent?.trim()).toBe("str(bytes_or_buffer[, encoding[, errors]]) -> str");
    });

    it.each([
      ["unpadded", "list\\[int\\] and dict\\[str, int\\]", "list[int] and dict[str, int]"],
      ["nested", "f(a\\[, b\\[, c\\]\\])", "f(a[, b[, c]])"],
      ["single unpadded line", "\\[x\\]", "[x]"],
      ["escaped parens", "f\\(a, b\\)", "f(a, b)"],
    ])("stays text: %s", (_n, md, expected) => {
      const root = parseHover(md);
      expect(root.querySelector(".katex")).toBeNull();
      expect(root.textContent?.trim()).toBe(expected);
    });

    it("keeps Roslyn's escaped doc-comment parens literal (#12015)", () => {
      // The Roslyn LSP escapes markdown specials in doc prose (`(` -> `\(`) and keeps
      // structural spaces as `&nbsp;` entities, so `Represents a Boolean (true or false)
      // value.` arrives in hover Markdown as the line below (dotnet/roslyn
      // ProtocolConversions.GetStyledText). Its `\(...\)` must stay text, not KaTeX.
      const root = parseHover("Represents&nbsp;a&nbsp;Boolean&nbsp;\\(true&nbsp;or&nbsp;false\\)&nbsp;value.");
      expect(root.querySelector(".katex")).toBeNull();
      expect(root.textContent?.trim()).toBe(
        "Represents\u00A0a\u00A0Boolean\u00A0(true\u00A0or\u00A0false)\u00A0value.",
      );
    });

    it("still renders padded inline, multi-line, and neighbouring real math", () => {
      const root = parseHover("a \\[ x^2 \\] b $y$ and \\( z \\)\n\n\\[\nq\n\\]\n\nlist\\[int\\]");
      expect(root.querySelectorAll(".katex")).toHaveLength(4);
      expect(root.querySelectorAll(".katex-display")).toHaveLength(2);
      expect([...root.querySelectorAll("p")].at(-1)!.textContent).toBe("list[int]");
    });

    it("leaves code spans and fences alone", () => {
      const root = parseHover("`f(a\\[, b\\])`\n\n```\n\\[ x \\]\n```");
      expect(root.querySelector(".katex")).toBeNull();
      expect(root.querySelector("p > code")?.textContent).toBe("f(a\\[, b\\])");
      expect(root.querySelector("pre")?.textContent).toBe("\\[ x \\]\n");
    });
  });
});
