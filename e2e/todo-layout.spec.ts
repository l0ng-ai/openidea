import { expect, test } from "./fixtures";

test("keeps the file count visible beside a long directory in the TODO pane", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 760 });
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const todoModule = "/src/features/todo/store.ts";
    const layoutModule = "/src/workbench/toolwindows/store.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const { setLiveTodos } = await import(/* @vite-ignore */ todoModule);
    const { showToolWindow } = await import(/* @vite-ignore */ layoutModule);
    const directory = "src/features/checkout/shared/services/with-a-long-directory-name/for-order-processing";
    const path = `${useProject.getState().project.root}/${directory}/orders.ts`;
    // The browser's startup scan clears the scan cache.
    setLiveTodos(path, [{ path, line: 8, col: 3, keyword: "TODO", text: "TODO: validate orders" }]);
    showToolWindow("todo", true);
  });

  const pane = page.locator('[data-toolwindow="todo"]');
  const toolbar = pane.getByRole("toolbar", { name: "TODO actions" });
  await expect(toolbar).toHaveAttribute("aria-orientation", "vertical");
  await expect(toolbar).toHaveCSS("width", "32px");
  const buttons = await toolbar.getByRole("button").evaluateAll((elements) =>
    elements.map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { centerX: x + width / 2, centerY: y + height / 2 };
    }),
  );
  const rail = (await toolbar.boundingBox())!;
  for (const [index, button] of buttons.entries()) {
    expect(Math.abs(button.centerX - (rail.x + rail.width / 2))).toBeLessThanOrEqual(1);
    if (index > 0) expect(button.centerY - buttons[index - 1]!.centerY).toBe(22);
  }
  const tree = pane.getByRole("tree", { name: "TODO items" });
  const fileName = tree.getByText("orders.ts", { exact: true });
  await expect(fileName).toBeVisible();
  await expect.poll(() => fileName.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  const count = tree.getByText("1 item", { exact: true });
  await expect(count).toBeVisible();
  await expect
    .poll(() =>
      count.evaluate(
        (element) =>
          element.getBoundingClientRect().right <= element.closest('[role="tree"]')!.getBoundingClientRect().right,
      ),
    )
    .toBe(true);
});
