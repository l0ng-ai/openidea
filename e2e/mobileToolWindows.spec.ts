import { expect, test } from "./fixtures";

test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 667 } });

test("phone tool window actions have room for a fingertip", async ({ page }) => {
  await page.goto("/");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const checkAction = async (name: string) => {
    const action = page.getByRole("main").getByRole("button", { name, exact: true });
    await expect(action).toBeInViewport({ ratio: 1 });
    // A translated edge can round inward by a fraction of a pixel during the page slide.
    await expect(page.locator("main > [data-entering]")).toHaveCount(0);
    const box = (await action.boundingBox())!;
    expect(Math.min(box.width, box.height), name).toBeGreaterThanOrEqual(36);
  };

  await button("Git").tap();
  await checkAction("Refresh");
  await checkAction("Collapse All");
  await checkAction("Commit Message History");
  await checkAction("Commit Options");
  await page.getByRole("navigation", { name: "Tool Windows" }).getByRole("button", { name: "Project" }).tap();
  await checkAction("Project");
  await checkAction("Options");
  await button("More").tap();
  await button("Problems").tap();
  await checkAction("Next Occurrence");
  await button("More").tap();
  await button("Services").tap();
  await checkAction("Add Service");
  await button("Database").tap();
  await checkAction("New");
  await checkAction("Go to DDL");
});

test("More keeps tool locations stable after opening a tool", async ({ page }) => {
  await page.goto("/");
  const more = page.getByRole("button", { name: "More", exact: true });
  const problems = page.getByRole("button", { name: "Problems", exact: true });
  await more.tap();
  await expect(problems).toBeVisible();
  const before = await problems.boundingBox();
  await problems.tap();
  await expect(page.getByRole("button", { name: "Next Occurrence" })).toBeVisible();
  await more.tap();
  await expect(problems).toBeVisible();
  expect(await problems.boundingBox()).toEqual(before);
});

test("the last Git action stays reachable on a narrow phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/");
  await page.getByRole("button", { name: "Git", exact: true }).tap();
  const tools = page.getByRole("toolbar", { name: "Changes", exact: true });
  const last = tools.getByRole("button", { name: "Collapse All" });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  expect((await tools.boundingBox())!.height).toBeLessThanOrEqual(48);
});

test("balloon actions clear the phone tab bar", async ({ page }) => {
  await page.goto("/");
  const bar = page.getByRole("navigation", { name: "Tool Windows" });
  await expect(bar).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/workbench/contributions.ts";
    const { notifications } = await import(/* @vite-ignore */ path);
    notifications().notify({ level: "error", title: "Test notification", actions: [{ label: "Retry", run() {} }] });
  });
  const balloon = page.getByRole("alert").filter({ hasText: "Test notification" });
  await expect(balloon).toBeVisible();
  const box = (await balloon.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual((await bar.boundingBox())!.y);
  await balloon.getByRole("button", { name: "Dismiss" }).tap();
  await expect(balloon).toBeHidden();
});

test("phone Git log leaves room for the search text and keeps filters reachable", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Git", exact: true }).tap();
  await page.getByText("Log", { exact: true }).first().tap();
  await page.getByRole("tab", { name: "Commits", exact: true }).tap();
  const bar = page.getByRole("toolbar", { name: "Log filters" });
  const field = bar.getByLabel("Filter by message");
  await field.fill("update");
  for (const width of [402, 320]) {
    await page.setViewportSize({ width, height: 667 });
    await expect.poll(async () => (await field.boundingBox())?.width).toBeGreaterThan(90);
    await expect(bar.getByRole("button", { name: "Match Case" })).toBeInViewport({ ratio: 1 });
  }
  await bar.getByRole("button", { name: "More Filters" }).tap();
  await page.getByRole("menuitem", { name: "Branch", exact: true }).tap();
  const popup = page.getByRole("dialog", { name: "Filter by Branch" });
  await expect(popup).toBeVisible();
  const project = page.getByRole("navigation", { name: "Tool Windows" }).getByRole("button", { name: "Project" });
  await project.tap();
  await expect(popup).toHaveCount(0);
  await expect(bar).toBeVisible();
  await project.tap();
  await expect(bar).toBeHidden();
});
