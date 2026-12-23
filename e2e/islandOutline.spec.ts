/** A theme's `--border-island` outlines the editor and tool window islands without moving them. */
import { expect, test } from "./fixtures";

test("a theme outlines the editor and tool window islands without changing their size", async ({ workbench: page }) => {
  const islands = page.locator('[class*="_island_"]');
  const outline = () =>
    islands.evaluateAll((els) =>
      els
        .filter((el) => el.getClientRects().length > 0)
        .map((el) => {
          const line = getComputedStyle(el, "::after");
          const box = el.getBoundingClientRect();
          return {
            box: [box.x, box.y, box.width, box.height],
            size: [parseFloat(line.width), parseFloat(line.height)],
            border: `${line.borderTopWidth} ${line.borderTopColor}`,
            radius: line.borderTopLeftRadius === getComputedStyle(el).borderTopLeftRadius,
            clicks: line.pointerEvents,
          };
        }),
    );
  const before = await outline();
  expect(before.length).toBeGreaterThan(1);
  for (const island of before) expect(island.border).toBe("1px rgba(0, 0, 0, 0)");

  await page.evaluate(() => document.documentElement.style.setProperty("--border-island", "#585b70"));
  const after = await outline();
  expect(after.map((island) => island.box)).toEqual(before.map((island) => island.box));
  for (const island of after) {
    expect(island).toMatchObject({ border: "1px rgb(88, 91, 112)", radius: true, clicks: "none" });
    expect(island.size).toEqual([island.box[2], island.box[3]]);
  }
});
