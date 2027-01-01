import { afterEach, describe, expect, it, vi } from "vitest";
import { createMarkdownMarkupRenderer, markdownMarkupHtml, parseMarkdownBlocks, type MarkdownBlock } from "./render";

afterEach(() => vi.restoreAllMocks());

const blocks = (html: readonly string[]): MarkdownBlock[] =>
  html.map((value, line) => ({ line, endLine: line + 1, html: value }));
const paragraphs = (count: number, prefix = "Paragraph ") =>
  Array.from({ length: count }, (_, i) => "<p>" + prefix + i + "</p>");
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("cooperative Markdown sanitizing", () => {
  it("yields between bounded batches and publishes the complete result", async () => {
    const source = blocks(paragraphs(400));
    const expected = createMarkdownMarkupRenderer()(source);
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    let finished = false;
    const rendering = createMarkdownMarkupRenderer()
      .renderAsync(source, new AbortController().signal)
      .then((result) => {
        finished = true;
        return result;
      });

    await nextTask();
    expect(finished).toBe(false);
    expect(await rendering).toEqual(expected);
    expect(parse.mock.calls).toHaveLength(4);
  });

  it("also bounds batches by text size without cutting a large block", async () => {
    const source = blocks([
      ...Array.from({ length: 16 }, (_, i) => "<p>" + i + " " + "content ".repeat(400) + "</p>"),
      "<pre>" + "long code ".repeat(7000) + "</pre>",
    ]);
    const expected = createMarkdownMarkupRenderer()(source);
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    const actual = await createMarkdownMarkupRenderer().renderAsync(source, new AbortController().signal);
    expect(actual).toEqual(expected);
    expect(parse.mock.calls.length).toBeGreaterThan(2);
    expect(markdownMarkupHtml(actual)).toContain("<pre>" + "long code ".repeat(7000) + "</pre>");
  });

  it.each([
    ["unclosed formatting", "Bold <b>starts here", "ends here</b>."],
    ["adoption formatting", "<b><i>starts</b>", "ends</i>."],
    ["raw text", "<textarea>", "ends</textarea>"],
    ["selection", "<select><option>starts", "ends</option></select>"],
    ["comment", "<!-- starts", "ends -->"],
    ["table", "<table><tbody><tr><td>starts", "ends</td></tr></tbody></table>"],
    ["form parser state", "<form>", "</form>"],
    ["frameset parser state", "<frameset>", "</frameset>"],
    ["plain text", "<plaintext>", "the rest is text"],
    ["wrapper close", "stray </div><p>start</p><div>", "later"],
  ])("keeps whole-document semantics across a batch boundary: %s", async (_name, opening, closing) => {
    const source = blocks([...paragraphs(127), opening, closing, ...paragraphs(150, "After ")]);
    const expected = createMarkdownMarkupRenderer()(source);
    const renderer = createMarkdownMarkupRenderer();
    const actual = await renderer.renderAsync(source, new AbortController().signal);
    expect(markdownMarkupHtml(actual)).toBe(markdownMarkupHtml(expected));
    expect(markdownMarkupHtml(await renderer.renderAsync(source, new AbortController().signal))).toBe(
      markdownMarkupHtml(expected),
    );
  });

  it("preserves actual Markdown containers, links, math and footnotes between batches", async () => {
    const source = parseMarkdownBlocks(
      [
        ...paragraphs(135).map((p) => p.slice(3, -4)),
        "<details>\n<summary>Details</summary>\n\nA [reference][r], $x$ and [^n].\n\n</details>",
        "[r]: https://example.com/reference",
        "[^n]: A footnote.\n\n    More details.",
        ...paragraphs(135, "Following ").map((p) => p.slice(3, -4)),
      ].join("\n\n"),
    );
    const renderer = createMarkdownMarkupRenderer();
    expect(markdownMarkupHtml(await renderer.renderAsync(source, new AbortController().signal))).toBe(
      markdownMarkupHtml(createMarkdownMarkupRenderer()(source)),
    );
  });

  it("rejects an already cancelled job without sanitizing anything", async () => {
    const controller = new AbortController();
    controller.abort();
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    await expect(
      createMarkdownMarkupRenderer().renderAsync(blocks(paragraphs(400)), controller.signal),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(parse).not.toHaveBeenCalled();
  });

  it("stops after cancellation between batches and retains the last committed cache", async () => {
    const renderer = createMarkdownMarkupRenderer();
    const previous = blocks(["<p>Previously displayed</p>"]);
    const expected = renderer(previous);
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    const controller = new AbortController();
    const rendering = renderer.renderAsync(blocks(paragraphs(400)), controller.signal);
    const rejected = expect(rendering).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejected;
    expect(parse.mock.calls).toHaveLength(1);

    parse.mockClear();
    expect(renderer(previous)).toEqual(expected);
    expect(parse).not.toHaveBeenCalled();
  });

  it("does not let an older async result replace a newer document cache", async () => {
    const renderer = createMarkdownMarkupRenderer();
    const old = blocks(paragraphs(400));
    const current = blocks(["<p>Current document</p>"]);
    const rendering = renderer.renderAsync(old, new AbortController().signal);
    const expected = renderer(current);
    await rendering;
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    expect(renderer(current)).toEqual(expected);
    expect(parse).not.toHaveBeenCalled();
  });

  it("can cancel before starting the whole-document parser fallback", async () => {
    const source = blocks(["<form>", ...paragraphs(400), "</form>"]);
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    const controller = new AbortController();
    const rendering = createMarkdownMarkupRenderer().renderAsync(source, controller.signal);
    const rejected = expect(rendering).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejected;
    expect(parse).not.toHaveBeenCalled();
  });

  it("reuses unchanged blocks after an async render and drops earlier documents from the cache", async () => {
    const renderer = createMarkdownMarkupRenderer();
    const first = blocks(paragraphs(300));
    await renderer.renderAsync(first, new AbortController().signal);
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    expect(renderer(first)).toHaveLength(first.length);
    expect(parse).not.toHaveBeenCalled();

    const changed = first.map((block, i) => (i === 250 ? { ...block, html: "<p>Changed</p>" } : block));
    await renderer.renderAsync(changed, new AbortController().signal);
    expect(parse.mock.calls).toHaveLength(1);
    expect(String(parse.mock.calls[0]![0])).not.toContain("Paragraph 249");

    renderer(blocks(["<p>Other document</p>"]));
    parse.mockClear();
    await renderer.renderAsync(first, new AbortController().signal);
    expect(parse.mock.calls.length).toBeGreaterThan(1);
  });
});
