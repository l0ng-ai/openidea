import { expect, test } from "./fixtures";

test.use({ hasTouch: true, isMobile: true, viewport: { width: 1180, height: 820 } });

test("a touch screen gets finger-sized rows and a long press opens the context menu", async ({ workbench: page }) => {
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "tablet");
  await expect(page.locator("html")).toHaveAttribute("data-touch", "");

  const row = page.getByRole("treeitem", { name: /acme-api/ });
  expect((await row.boundingBox())?.height).toBe(36);

  const box = (await row.boundingBox())!;
  const point = { x: Math.round(box.x + 40), y: Math.round(box.y + box.height / 2) };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await page.waitForTimeout(700);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

  // One menu, still open after the finger lifts.
  await expect(page.getByRole("menu")).toHaveCount(1);
  await expect(page.getByRole("menuitem", { name: "Copy Path/Reference…" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("touch-long-press.png"), animations: "disabled" });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("shows one page at a time above a bottom bar of tool windows", async ({ page }) => {
    await page.goto("/");
    const bar = page.getByRole("navigation", { name: "Tool Windows" });
    await expect(bar.getByRole("button")).toHaveText(["Agents", "Editor", "Git", "Database", "More"]);
    await expect(page.getByRole("tree", { name: "Project" })).toHaveCount(0);

    await bar.getByRole("button", { name: "Git" }).tap();
    await expect(page.getByRole("region", { name: "Commit", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Log" }).tap();
    await expect(page.getByRole("region", { name: "Git", exact: true })).toBeVisible();

    await bar.getByRole("button", { name: "More" }).tap();
    await page.getByRole("button", { name: "Project", exact: true }).tap();
    const project = page.getByRole("region", { name: "Project", exact: true });
    await expect(project.getByRole("tree", { name: "Project" })).toBeVisible();
    await expect(project.getByRole("button", { name: "Hide" })).toHaveCount(0);
    await expect(bar.getByRole("button", { name: "More" })).toHaveAttribute("aria-current", "page");
    await page.screenshot({ path: test.info().outputPath("phone-project.png"), animations: "disabled" });

    await page.getByRole("button", { name: "Back" }).tap();
    const editTabs = page.getByRole("button", { name: "Edit Tab Bar", exact: true });
    await expect(editTabs).toBeVisible();
    await editTabs.tap();
    const more = page.getByRole("main");
    const database = more.getByRole("button", { name: "Database", exact: true });
    await expect(database).toHaveAttribute("aria-pressed", "true");
    await database.tap();
    const projectTab = more.getByRole("button", { name: "Project", exact: true });
    await projectTab.tap();
    await expect(projectTab).toHaveAttribute("aria-pressed", "true");
    await more.getByRole("button", { name: "Done", exact: true }).tap();
    await expect(bar.getByRole("button", { name: "Project", exact: true })).toBeVisible();
    await expect(bar.getByRole("button", { name: "Database", exact: true })).toHaveCount(0);
  });

  test("Android Back returns from a tool window to More", async ({ page }) => {
    await page.goto("/");
    const bar = page.getByRole("navigation", { name: "Tool Windows" });
    await bar.getByRole("button", { name: "More" }).tap();
    await page.getByRole("button", { name: "Project", exact: true }).tap();
    await expect(page.getByRole("region", { name: "Project", exact: true })).toBeVisible();
    const back = () =>
      page.evaluate(() => window.dispatchEvent(new Event("openidea:android-back", { cancelable: true })));
    expect(await back()).toBe(false);
    await expect(page.getByRole("button", { name: "Edit Tab Bar", exact: true })).toBeVisible();
    expect(await back()).toBe(true);
  });
});
