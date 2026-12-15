import { afterEach, describe, expect, it, vi } from "vitest";
import { Marked } from "marked";
import { mathExtension } from "@/editor/lsp/markdownMath";
import { footnoteExtension } from "./footnotes";
import { createMarkdownRenderer, headingLine, parseMarkdownBlocks, renderMarkdown } from "./render";

afterEach(() => vi.restoreAllMocks());

describe("whole-document block extension candidates", () => {
  it("does not rescan paragraph suffixes for absent block math or footnotes", () => {
    const source = Array.from(
      { length: 300 },
      (_, i) => "## Endpoint " + i + "\n\nRequest and response parameters for endpoint " + i + ".",
    ).join("\n\n");
    const starts = new Set([/\n {0,3}(?:\$\$|\\\[)/.source, /^ {0,3}\[\^[^\]\s]+\]:/m.source]);
    const originalExec = RegExp.prototype.exec;
    let scanned = 0;
    vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, input: string) {
      if (starts.has(this.source)) scanned += input.length;
      return originalExec.call(this, input);
    });

    new Marked({ gfm: true }).use(mathExtension(), footnoteExtension("user-content-")).lexer(source);
    expect(scanned).toBeGreaterThan(source.length);
    scanned = 0;
    expect(parseMarkdownBlocks(source)).toHaveLength(600);
    expect(headingLine(source, "endpoint-299")).toBe(299 * 4);
    expect(scanned).toBe(0);
  });

  it("keeps inline and fenced math when there are no block delimiters", () => {
    const source = [
      "Inline $x$ and \\(y\\), prices $5 and $10, and escaped \\$literal\\$.",
      "~~~math\nz + 1\n~~~",
      "~~~text\n$x$ and [ordinary brackets]\n~~~",
    ].join("\n\n");
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(source);
    expect([...root.querySelectorAll("[data-math]")].map((el) => el.textContent)).toEqual(["x", "y", "z + 1"]);
    expect(root.querySelector("p")?.textContent).toContain("prices $5 and $10, and escaped $literal$.");
    expect(root.querySelector("pre")?.textContent).toBe("$x$ and [ordinary brackets]\n");
  });

  it("does not carry negative candidates between documents or into nested blocks", () => {
    const render = createMarkdownRenderer();
    const root = document.createElement("div");
    const cases = [
      {
        source: "Plain paragraph.\n\nAnother paragraph.",
        math: [],
        notes: 0,
      },
      {
        source: "> Paragraph\n> $$x$$\n\n- Paragraph\n  \\[y\\]",
        math: ["x", "y"],
        notes: 0,
      },
      {
        source: "Reference [^n].\n\n[^n]: A note.",
        math: [],
        notes: 1,
      },
      {
        source: [
          "> Before\n> $$x$$",
          "<details>\n<summary>More</summary>\n\nInside [^n].\n\n</details>",
          "[^n]: A note with $z$.",
        ].join("\n\n"),
        math: ["x", "z"],
        notes: 1,
      },
      {
        source: "~~~text\n$$\n\\[\n[^not-a-note]: literal\n~~~\n\nPlain again.",
        math: [],
        notes: 0,
      },
    ];
    for (const entry of [...cases, ...[...cases].reverse()]) {
      root.innerHTML = render(entry.source);
      expect([...root.querySelectorAll("[data-math]")].map((el) => el.textContent)).toEqual(entry.math);
      expect(root.querySelectorAll('[role="doc-footnote"]')).toHaveLength(entry.notes);
    }
  });

  it("keeps worker fence markers and soft-break parser variants independent", () => {
    for (const source of ["Plain\nline", "Inline $x$\nline", "Math\n$$y$$", "Reference [^n].\n\n[^n]: Note."]) {
      const soft = parseMarkdownBlocks(source, "worker-marker", false);
      const hard = parseMarkdownBlocks(source, "worker-marker", true);
      expect(soft.map((block) => [block.line, block.endLine])).toEqual(
        hard.map((block) => [block.line, block.endLine]),
      );
      expect(parseMarkdownBlocks(source, "worker-marker", false)).toEqual(soft);
    }
    expect(parseMarkdownBlocks("~~~ts\nlet x = 1;\n~~~", "worker-marker")[0]?.html).toContain(
      'data-markdown-fence="worker-marker"',
    );
  });
});
