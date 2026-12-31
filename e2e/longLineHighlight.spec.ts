import { expect, test, type Page } from "@playwright/test";
import type { LongLineHighlight } from "./longLineHighlight.fixture";

const run = <T>(page: Page, fn: (api: LongLineHighlight) => T) =>
  page.evaluate(`(${fn.toString()})(window.__highlight)`) as Promise<T>;
const expectColoured = (page: Page) => expect.poll(() => run(page, (api) => api.coloured())).toBe(true);

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 600 });
  await page.goto("/e2e/longLineHighlight.html");
  await page.waitForFunction(() => "__highlight" in window);
});

for (const fill of ["latin", "chinese", "tabs"] as const) {
  test(`the visible part of a long line has its colours wherever it is scrolled (${fill})`, async ({ page }) => {
    await page.evaluate(`window.__highlight.open("${fill}")`);
    await expectColoured(page);
    for (const fraction of [0.02, 0.05, 0.3, 0.6, 0.8, 0.5, 0]) {
      // oxlint-disable-next-line no-await-in-loop -- each position is checked before the next scroll
      await page.evaluate(`window.__highlight.scrollTo(${fraction})`);
      // oxlint-disable-next-line no-await-in-loop -- see above
      await expectColoured(page);
    }
    // CodeMirror draws thousands of characters around that part; they stay plain.
    for (const length of await run(page, (api) => api.colouredLength())) expect(length).toBeLessThan(1500);
  });
}

test("the colours follow a fold, a wider editor and an edit before them", async ({ page }) => {
  await run(page, (api) => api.open("latin"));
  await expectColoured(page);
  await run(page, (api) => api.resize(1500));
  await expectColoured(page);
  await run(page, (api) => api.scrollTo(0.7));
  await expectColoured(page);
  await run(page, (api) => api.type());
  await expectColoured(page);
  await run(page, (api) => api.scrollTo(0));
  await run(page, (api) => api.fold());
  await expectColoured(page);
});

test("wrapped lines are coloured in full", async ({ page }) => {
  await run(page, (api) => api.open("latin", true));
  await expect.poll(async () => (await run(page, (api) => api.colouredLength()))[0]).toBeGreaterThan(4000);
});
