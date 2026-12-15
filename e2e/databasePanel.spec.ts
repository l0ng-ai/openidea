import { expect, test } from "./fixtures";

test("value panel keeps separate horizontal and vertical splits", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const reactPath = "/node_modules/.vite/deps/react.js";
    const domPath = "/node_modules/.vite/deps/react-dom_client.js";
    const viewPath = "/src/features/database/DataView.tsx";
    const react = await import(reactPath);
    const dom = await import(domPath);
    const { createElement } = react.default ?? react;
    const { createRoot } = dom.default ?? dom;
    const { DataView } = await import(viewPath);
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:100px;z-index:100;background:var(--bg-main)";
    document.body.append(host);
    createRoot(host).render(
      createElement(DataView, {
        columns: [{ name: "notes", type: "text" }],
        rowCount: 1,
        value: () => "first\nsecond",
        panel: "value",
        onPanelChange: () => {},
      }),
    );
  });
  const divider = page.getByRole("separator", { name: "Resize value panel" });
  const panel = page.getByRole("complementary", { name: "Value panel" });
  const size = (axis: "width" | "height") =>
    panel.evaluate((el, axis) => Math.round(el.getBoundingClientRect()[axis]), axis);
  await expect(divider).toHaveAttribute("aria-orientation", "vertical");
  await expect.poll(() => size("width")).toBeCloseTo(300, -1);
  await page.setViewportSize({ width: 740, height: 620 });
  await expect.poll(() => size("width")).toBeCloseTo(205, -1);
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect.poll(() => size("width")).toBeCloseTo(300, -1);
  const initial = Number(await divider.getAttribute("aria-valuenow"));
  await divider.press("ArrowLeft");
  await expect.poll(() => size("width")).toBeGreaterThan(300);
  expect(Number(await divider.getAttribute("aria-valuenow"))).toBeLessThan(initial);
  const width = await size("width");
  await panel.getByRole("button", { name: "Move to Bottom" }).click();
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  const height = await size("height");
  const box = (await divider.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y - 60, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => size("height")).toBeGreaterThan(height + 40);
  await panel.getByRole("button", { name: "Move to Right" }).click();
  await expect.poll(() => size("width")).toBeCloseTo(width, -1);
  await divider.dblclick();
  await expect.poll(() => size("width")).toBeCloseTo(300, -1);
});
