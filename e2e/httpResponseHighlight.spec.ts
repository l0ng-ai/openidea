import { expect, test } from "@playwright/test";

const open = async (page: import("@playwright/test").Page, kind: string, theme: string) => {
  await page.goto(`/e2e/httpResponseHighlight.html?kind=${kind}&theme=${theme}`);
  return page.getByLabel("Response body", { exact: true });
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

for (const theme of ["light", "dark"] as const) {
  test(`Preview renders an HTML response without scripts or the network (${theme})`, async ({ page }) => {
    // Requests the policy blocks don't get here.
    const requests: string[] = [];
    await page.route(/example\.test\/pixel|\/login/, (route) => {
      requests.push(route.request().url());
      return route.abort();
    });
    await open(page, "page", theme);
    await page.getByRole("button", { name: "Preview" }).click();
    const preview = page.frameLocator('iframe[title="Response preview"]');
    const heading = preview.getByRole("heading", { name: "Undefined variable $user" });
    await expect(heading).toHaveCSS("color", "rgb(200, 30, 30)");
    expect(await heading.evaluate((el) => el.ownerDocument.compatMode)).toBe("CSS1Compat");
    // A link doesn't replace the response.
    await preview.getByRole("link", { name: "Log in" }).click();
    await preview.getByRole("link", { name: "Retry" }).click();
    await expect(heading).toBeVisible();
    expect(requests).toEqual([]);
    expect(page.context().pages()).toHaveLength(1);
    // The frame fills the response area without a scrollbar around it.
    const overflow = await page
      .locator('iframe[title="Response preview"]')
      .evaluate((el) => el.parentElement!.scrollHeight - el.parentElement!.clientHeight);
    expect(overflow).toBe(0);
    await page.getByRole("button", { name: "Preview" }).click();
    await expect(page.getByLabel("Response body", { exact: true })).toContainText("<h1>Undefined variable $user</h1>");
  });
}
