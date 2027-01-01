import { describe, expect, it } from "vitest";
import { createMarkdownMarkupRenderer, markdownMarkupHtml } from "./render";
import { hasPreviewBlocks, patchPreviewBlocks, preparePreviewBlocks } from "./previewBlocks";

describe("progressive preview preparation", () => {
  it("prepares the entire sanitized document before publication and retains patch identity", async () => {
    const render = createMarkdownMarkupRenderer();
    const source = Array.from(
      { length: 520 },
      (_, i) => `## Heading ${i}\n\nParagraph ${i} with **formatting**.\n`,
    ).join("\n");
    const blocks = render(source);
    if (typeof blocks === "string") throw new Error("Expected isolated blocks");
    const content = await preparePreviewBlocks(blocks, new AbortController().signal);
    expect(content.isConnected).toBe(false);
    expect(hasPreviewBlocks(content)).toBe(true);
    expect(content.children).toHaveLength(blocks.length);
    expect(content.querySelectorAll("h2")).toHaveLength(520);
    expect(content.textContent).toContain("Paragraph 519 with formatting.");
    expect(content.querySelectorAll("[data-preview-contained]")).toHaveLength(blocks.length);
    const normalized = content.cloneNode(true) as HTMLElement;
    for (const block of normalized.children) {
      block.removeAttribute("style");
      block.removeAttribute("data-preview-contained");
    }
    expect(normalized.innerHTML).toBe(markdownMarkupHtml(blocks));
    const first = content.firstElementChild;
    const next = render(source + "\nThe last paragraph.\n");
    if (typeof next === "string") throw new Error("Expected isolated blocks");
    patchPreviewBlocks(content, next);
    expect(content.firstElementChild).toBe(first);
    expect(content.lastElementChild?.textContent).toBe("The last paragraph.\n");
  });
  it("can cancel between batches without exposing an incomplete tree", async () => {
    const render = createMarkdownMarkupRenderer();
    const markup = render(Array.from({ length: 600 }, (_, i) => `Paragraph ${i}\n`).join("\n"));
    if (typeof markup === "string") throw new Error("Expected isolated blocks");
    const controller = new AbortController();
    const pending = preparePreviewBlocks(markup, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(document.querySelector("[data-preview-contained]")).toBeNull();
  });
});
