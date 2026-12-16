import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test("project colours leave selected, idle and hovered tab backgrounds unchanged by default", async ({
  workbench: page,
}) => {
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

async function chooseStyle(page: Page, name: string) {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("textbox", { name: "Search settings" }).fill("Project tab style");
  await dialog.getByRole("treeitem", { name: "Appearance", exact: true }).click();
  await dialog.getByRole("button", { name: "Project tab style" }).click();
  await page.getByRole("option", { name, exact: true }).click();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();
}

test("project tab styles switch between a full project colour, an accent underline and the theme", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const groups = "/src/platform/windowGroups.ts";
    const colors = "/src/workbench/tabColors.ts";
    const { useWindowGroup } = await import(/* @vite-ignore */ groups);
    const { setTabColorOverride } = await import(/* @vite-ignore */ colors);
    setTabColorOverride("/dev/acme-api", "#000000");
    setTabColorOverride("ssh://lab/dev/acme-api", "#000000");
    useWindowGroup.setState({
      tabs: [
        { label: "main", name: "acme-api", root: "ssh://lab/dev/acme-api", current: true },
        { label: "local", name: "acme-api", root: "/dev/acme-api", current: false },
      ],
    });
  });
  const selected = page.locator('[data-project-tab="main"]');
  const idle = page.locator('[data-project-tab="local"]');
  const tab = selected.getByRole("tab");
  const host = tab.locator('[data-remote-kind="ssh"]');
  const initial = await selected.evaluate((el) => getComputedStyle(el).backgroundColor);
  const idleBg = await idle.evaluate((el) => getComputedStyle(el).backgroundColor);
  const height = await tab.evaluate((el) => el.clientHeight);
  const underline = () => tab.evaluate((el) => getComputedStyle(el, "::after").backgroundColor);

  await chooseStyle(page, "Project color");
  await selected.hover();
  await expect(selected).toHaveCSS("background-color", "rgb(0, 0, 0)");
  await expect(tab).toHaveCSS("color", "rgb(255, 255, 255)");
  await expect(host).toHaveCSS("color", "rgb(255, 255, 255)");
  await expect(selected.getByRole("button", { name: /Move .* to New Window/ }).locator("svg")).toHaveCSS(
    "color",
    "rgb(255, 255, 255)",
  );
  await expect(idle).not.toHaveCSS("background-color", idleBg);
  await expect(idle).not.toHaveCSS("background-color", "rgb(0, 0, 0)");

  await page.evaluate(async () => {
    const colors = "/src/workbench/tabColors.ts";
    const { setTabColorOverride } = await import(/* @vite-ignore */ colors);
    document.documentElement.style.setProperty("--project-color-5", "#ffe680");
    setTabColorOverride("ssh://lab/dev/acme-api", "5");
  });
  await expect(selected).toHaveCSS("background-color", "rgb(255, 230, 128)");
  await expect(host).toHaveCSS("color", "rgb(0, 0, 0)");

  await chooseStyle(page, "Accent underline");
  await selected.hover();
  await expect(selected).toHaveCSS("background-color", initial);
  await expect(idle).toHaveCSS("background-color", idleBg);
  await page.evaluate(() => document.documentElement.style.setProperty("--accent", "#176b56"));
  await expect.poll(underline).toBe("rgb(23, 107, 86)");
  expect(await tab.evaluate((el) => getComputedStyle(el, "::after").height)).toBe("3px");
  expect(await tab.evaluate((el) => el.clientHeight)).toBe(height);
  expect(await idle.getByRole("tab").evaluate((el) => getComputedStyle(el, "::after").content)).toBe("none");

  await chooseStyle(page, "Default");
  await expect(selected).toHaveCSS("background-color", initial);
  expect(await tab.evaluate((el) => getComputedStyle(el, "::after").content)).toBe("none");
});
