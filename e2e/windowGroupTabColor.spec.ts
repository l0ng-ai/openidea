import { expect, test } from "./fixtures";

test("project colours leave selected, idle and hovered tab backgrounds unchanged", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const windowGroups = "/src/platform/windowGroups.ts";
    const { useWindowGroup } = await import(/* @vite-ignore */ windowGroups);
    useWindowGroup.setState({
      tabs: [
        { label: "main", name: "Frontend", root: "/front", current: true },
        { label: "second", name: "Backend", root: "/back", current: false },
      ],
    });
  });
  const selected = page.locator('[data-project-tab="main"]');
  const idle = page.locator('[data-project-tab="second"]');
  const background = (tab: typeof selected) => tab.evaluate((el) => getComputedStyle(el).backgroundColor);
  await selected.hover();
  const activeBg = await background(selected);
  const idleBg = await background(idle);
  await idle.hover();
  const hoverBg = await background(idle);
  expect(activeBg).not.toBe(idleBg);
  expect(hoverBg).not.toBe(idleBg);

  await page.evaluate(async () => {
    const tabColors = "/src/workbench/tabColors.ts";
    const { setTabColorOverride } = await import(/* @vite-ignore */ tabColors);
    setTabColorOverride("/front", "#000000");
    setTabColorOverride("/back", "5");
  });
  await expect(selected).toHaveCSS("background-color", activeBg);
  await expect(idle).toHaveCSS("background-color", hoverBg);
  await selected.hover();
  await expect(selected).toHaveCSS("background-color", activeBg);
  await expect(idle).toHaveCSS("background-color", idleBg);
});
