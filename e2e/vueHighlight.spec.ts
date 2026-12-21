import { expect, test } from "@playwright/test";

for (const [theme, custom, tag] of [
  ["dark", "rgb(47, 186, 163)", "rgb(213, 183, 120)"],
  ["light", "rgb(178, 29, 191)", "rgb(0, 51, 179)"],
] as const) {
  test(`Vue component tags have the custom tag colour (${theme})`, async ({ page }) => {
    await page.goto(`/e2e/vueHighlight.html?theme=${theme}`);
    const line = page.locator(".cm-line").nth(1);
    await expect(line.getByText("Icon", { exact: true })).toHaveCSS("color", custom);
    await expect(line.getByText("el-input", { exact: true }).first()).toHaveCSS("color", custom);
    await expect(line.getByText("div", { exact: true }).first()).toHaveCSS("color", tag);
    // The component's own blocks too (#8602).
    await expect(page.locator(".cm-line").first().getByText("template", { exact: true })).toHaveCSS("color", custom);
  });
}
