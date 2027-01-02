import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// A 500 KB JSON file on one line, about 4 million pixels wide.
const OBJECT = `{${Array.from({ length: 10 }, (_, i) => `"k${i + 1}":"k${i + 1}"`).join(",")}}`;
const TEXT = `[${Array.from({ length: 4923 }, () => OBJECT).join(", ")}]`;
const PATH = "/dev/acme-api/one-line.json";

/** Scrolls to a fraction of the line; the offset of the text drawn in the middle of the view, if any. */
async function textAt(page: Page, fraction: number): Promise<number | null> {
  return page.evaluate(async (fraction) => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const { view } = editorController().activeSlot;
    const { scrollDOM, contentDOM } = view;
    scrollDOM.scrollLeft = fraction * (scrollDOM.scrollWidth - scrollDOM.clientWidth);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = scrollDOM.getBoundingClientRect();
    const middle = (box.left + box.right) / 2;
    const texts = document.createTreeWalker(contentDOM.querySelector(".cm-line"), NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    while (texts.nextNode()) {
      range.selectNodeContents(texts.currentNode);
      const { left, right } = range.getBoundingClientRect();
      if (left <= middle && right >= middle) return view.posAtDOM(texts.currentNode, 0);
    }
    return null;
  }, fraction);
}

test("a very long line has its text wherever it is scrolled", async ({ workbench: page }) => {
  await page.evaluate(
    async ({ path, text }) => {
      const backendModule = "/src/editor/core/backend.ts";
      const contributionsModule = "/src/workbench/contributions.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendModule);
      const { editorService } = await import(/* @vite-ignore */ contributionsModule);
      docBackend().files.set(path, text);
      await editorService().openFile(path);
    },
    { path: PATH, text: TEXT },
  );
  await expect(page.locator(".cm-content:visible").first()).toHaveAttribute("aria-label", /one-line\.json/);

  for (const fraction of [0.1, 0.3, 0.5, 0.6, 0.75, 0.9]) {
    const expected = fraction * TEXT.length;
    // oxlint-disable-next-line no-await-in-loop -- each position is checked before the next scroll
    await expect
      .poll(async () => Math.abs(((await textAt(page, fraction)) ?? Infinity) - expected) < TEXT.length / 50)
      .toBe(true);
  }
});
