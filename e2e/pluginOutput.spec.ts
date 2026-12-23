import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const lines = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `output line ${from + i}\n`).join("");

async function emit(page: Page, type: "revealOutput" | "outputChanged", text: string) {
  await page.evaluate(
    async ({ type, text }) => {
      const runtimePath = "/src/features/plugins/runtimeUi.tsx";
      const { handleRuntimeEvent } = await import(/* @vite-ignore */ runtimePath);
      handleRuntimeEvent({ type, pluginId: "test.output", channel: "build", text });
    },
    { type, text },
  );
}

async function openOutput(page: Page) {
  await emit(page, "revealOutput", lines(0, 300));
  const content = page.getByRole("textbox", { name: "Output: build" });
  await expect(content).toBeVisible();
  const scroller = content.locator("xpath=..");
  const scrollTop = () => scroller.evaluate((element) => element.scrollTop);
  const fromBottom = () =>
    scroller.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
  const scrollTo = (top: number) =>
    scroller.evaluate(async (element, top) => {
      element.scrollTop = top;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    }, top);
  await scrollTo(1_000_000);
  await expect.poll(fromBottom).toBeLessThan(2);
  return { content, scrollTop, fromBottom, scrollTo };
}

test("keeps the selection while the plugin writes", async ({ workbench: page }) => {
  const { content } = await openOutput(page);
  const selected = () => page.evaluate(() => window.getSelection()?.toString());
  await content.getByText("output line 297", { exact: true }).dblclick({ position: { x: 10, y: 5 } });
  await expect.poll(selected).toBe("output");
  await emit(page, "outputChanged", lines(0, 301));
  await expect(content.getByText("output line 300", { exact: true })).toBeVisible();
  await expect.poll(selected).toBe("output");
});

test("follows new output when scrolled to the end", async ({ workbench: page }) => {
  const { content, fromBottom } = await openOutput(page);
  await emit(page, "outputChanged", lines(0, 340));
  await expect(content.getByText("output line 339", { exact: true })).toBeInViewport();
  await expect.poll(fromBottom).toBeLessThan(32);
});

test("stays in place when scrolled up", async ({ workbench: page }) => {
  const { scrollTop, scrollTo } = await openOutput(page);
  await scrollTo(200);
  const before = await scrollTop();
  await emit(page, "outputChanged", lines(0, 340));
  // Let CodeMirror measure the new height before reading the position back.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await scrollTop()).toBe(before);
});
