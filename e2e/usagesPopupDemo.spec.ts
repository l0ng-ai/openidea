import { expect, test } from "./fixtures";

let errors: string[];

test.beforeEach(async ({ page }) => {
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/e2e/usagesPopup.html");
  await expect(page.locator("#splash")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Usages", exact: true })).toBeVisible();
});

test.afterEach(() => {
  expect(errors, "uncaught page errors").toEqual([]);
});

test("demo scenarios fit short names, cap long names and retain code at each preset width", async ({ page }) => {
  const controls = page.getByRole("region", { name: "引用窗口测试控制台" });
  const popup = page.getByRole("dialog", { name: "Usages", exact: true });
  const first = popup.getByTestId("usage-row").first();
  const fileWidth = () => first.locator(":scope > span:first-child").evaluate((el) => el.getBoundingClientRect().width);

  await controls.getByRole("button", { name: "短文件名", exact: true }).click();
  await controls.getByRole("button", { name: "默认宽 680", exact: true }).click();
  const short = await fileWidth();
  expect(short).toBeLessThan(100);
  await controls.getByRole("button", { name: "宽窗口 1000", exact: true }).click();
  await expect.poll(fileWidth).toBeCloseTo(short, 0);

  await controls.getByRole("button", { name: "超长文件名", exact: true }).click();
  for (const name of ["窄窗口 420", "默认宽 680", "宽窗口 1000"]) {
    await controls.getByRole("button", { name, exact: true }).click();
    await expect.poll(fileWidth).toBeLessThanOrEqual(500);
    expect(
      await first.locator(":scope > span:last-child").evaluate((el) => el.getBoundingClientRect().width),
    ).toBeGreaterThanOrEqual(100);
  }

  await controls.getByRole("button", { name: "同名不同目录", exact: true }).click();
  const rows = popup.getByTestId("usage-row");
  await expect(rows.getByText("Routes.java", { exact: true })).toHaveCount(2);
  await expect(rows.getByText("billing", { exact: true })).toBeVisible();
  await expect(rows.getByText("checkout", { exact: true })).toBeVisible();
  await controls.getByRole("button", { name: "中文与长代码", exact: true }).click();
  await expect(rows.getByText("订单审批详情查询.java", { exact: true })).toBeVisible();
  await expect(rows.getByText("9999", { exact: true })).toBeVisible();
  await expect(rows.locator("mark")).toHaveCount(2);
});

test("demo columns stay stable with the longest filename offscreen, scrolling and speed search", async ({ page }) => {
  await page.getByRole("button", { name: "200 条滚动", exact: true }).click();
  const popup = page.getByRole("dialog", { name: "Usages", exact: true });
  const content = popup.getByTestId("usages-popup");
  await expect(content).toHaveAttribute("data-total", "200");
  const rows = popup.getByTestId("usage-row");
  const width = () =>
    rows
      .first()
      .locator(":scope > span:first-child")
      .evaluate((el) => el.getBoundingClientRect().width);
  const before = await width();
  expect(await rows.count()).toBeLessThan(200);
  const longName = "LmsCarrierWaterCarrierRatingApprovalTransportPlanConfigurationServiceImpl.java";
  await expect(rows.getByText(longName, { exact: true })).toHaveCount(0);
  await popup.getByRole("listbox", { name: "Usages", exact: true }).evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(rows.getByText(longName, { exact: true })).toBeVisible();
  await expect.poll(width).toBeCloseTo(before, 0);

  await content.focus();
  await page.keyboard.type("Handler");
  await expect(popup.getByText("199 of 200 found", { exact: true })).toBeVisible();
  await expect.poll(width).toBeCloseTo(before, 0);
  await page.keyboard.press("Escape");
  await expect(content).toBeVisible();
  await expect(popup.getByText("200 found", { exact: true })).toBeVisible();
  await expect.poll(width).toBeCloseTo(before, 0);
});

test("demo access filters and empty speed search preserve the filename cap", async ({ page }) => {
  await page.getByRole("button", { name: "读写与搜索", exact: true }).click();
  const popup = page.getByRole("dialog", { name: "Usages", exact: true });
  const rows = popup.getByTestId("usage-row");
  const width = () =>
    rows
      .first()
      .locator(":scope > span:first-child")
      .evaluate((el) => el.getBoundingClientRect().width);
  await expect(rows).toHaveCount(3);
  await popup.evaluate(async (el) => {
    await document.fonts.ready;
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
  });
  const before = await width();
  await popup.getByRole("button", { name: "Show write accesses", exact: true }).click();
  await expect(rows).toHaveCount(2);
  await expect.poll(width).toBeCloseTo(before, 0);
  await popup.getByTestId("usages-popup").focus();
  await page.keyboard.type("zzzz");
  await expect(popup.getByText("Nothing matches 'zzzz'", { exact: true })).toBeVisible();
  await expect(rows).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(rows).toHaveCount(2);
  await expect.poll(width).toBeCloseTo(before, 0);
  await popup.getByRole("button", { name: "Show write accesses", exact: true }).click();
  await expect(rows).toHaveCount(3);
});

test("demo loading and live font changes remeasure the filename column", async ({ page }) => {
  const popup = page.getByRole("dialog", { name: "Usages", exact: true });
  const content = popup.getByTestId("usages-popup");
  const width = () =>
    popup
      .getByTestId("usage-row")
      .first()
      .locator(":scope > span:first-child")
      .evaluate((el) => el.getBoundingClientRect().width);
  await page.getByRole("button", { name: "短文件名", exact: true }).click();
  const before = await width();
  // Change the existing popup's inherited font to exercise its ResizeObserver without a remount.
  await page.evaluate(() => document.documentElement.style.setProperty("--fs-ui", "18px"));
  await expect.poll(width).toBeGreaterThan(before + 15);
  await page.getByLabel("界面字号", { exact: true }).selectOption("13");
  await expect.poll(width).toBeCloseTo(before, 0);

  await page.getByRole("button", { name: "逐步加载", exact: true }).click();
  await expect(content).toHaveAttribute("data-loading", "true");
  await expect(content).toHaveAttribute("data-total", "3");
  await popup.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const streamingBox = (await popup.boundingBox())!;
  const streamingFileWidth = await width();
  await expect(content).toHaveAttribute("data-loading", "false");
  await expect(content).toHaveAttribute("data-total", "4");
  await expect.poll(width).toBeCloseTo(streamingFileWidth, 0);
  const finalBox = (await popup.boundingBox())!;
  expect(finalBox.width).toBeCloseTo(streamingBox.width, 0);
  expect(finalBox.x).toBeCloseTo(streamingBox.x, 0);
  expect(finalBox.height).toBeGreaterThanOrEqual(streamingBox.height);
  expect(await width()).toBeLessThanOrEqual(500);
  expect(
    await popup
      .getByTestId("usage-row")
      .first()
      .locator(":scope > span:last-child")
      .evaluate((el) => el.getBoundingClientRect().width),
  ).toBeGreaterThanOrEqual(100);
  await page.screenshot({ path: test.info().outputPath("usages-demo-scenarios.png"), animations: "disabled" });
});
