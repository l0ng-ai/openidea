import { expect, test } from "@playwright/test";

const open = async (page: import("@playwright/test").Page, kind: string, theme: string) => {
  await page.goto(`/e2e/httpResponseHighlight.html?kind=${kind}&theme=${theme}`);
  return page.getByLabel("Response body");
};

for (const theme of ["light", "dark"] as const) {
  for (const kind of ["json", "xml", "html"] as const) {
    test(`colours a ${kind} response, theme-aware (${theme})`, async ({ page }) => {
      const body = await open(page, kind, theme);
      await expect(body.locator("span[class*='tok-']").first()).toBeVisible();
      const plain = await body.evaluate((el) => getComputedStyle(el).color);
      const colors = await body
        .locator("span[class*='tok-']")
        .evaluateAll((els) => els.map((el) => getComputedStyle(el).color));
      expect(colors.some((c) => c !== plain)).toBe(true);
    });
  }
}

test("Show Raw is plain and Find marks matches over the colours", async ({ page }) => {
  const body = await open(page, "json", "light");
  await expect(body.locator("span[class*='tok-']").first()).toBeVisible();
  await page.getByRole("button", { name: /^Find/ }).click();
  await page.getByRole("textbox", { name: "Find in response" }).fill("quota");
  await expect(body.locator("mark")).toHaveCount(2);
  await page.getByRole("button", { name: "Show Raw" }).click();
  await expect(body.locator("span[class*='tok-']")).toHaveCount(0);
});
