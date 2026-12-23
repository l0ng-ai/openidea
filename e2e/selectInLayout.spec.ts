import { expect, stubDesktop, test } from "./fixtures";

const EVIDENCE = process.env.SELECT_IN_EVIDENCE;

test("Select In names the chooser and reveals the file in the requested project view", async ({ workbench: page }) => {
  const tree = page.getByRole("tree", { name: "Project", exact: true });
  await tree.getByRole("treeitem", { name: "settings.gradle.kts", exact: true }).dblclick();
  await expect(page.locator(".cm-content")).toBeVisible();

  const openChooser = () =>
    page.evaluate(async () => {
      const actions = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actions)).executeAction("navigate.selectIn");
    });
  await openChooser();
  const menu = page.getByRole("menu", { name: "Select In", exact: true });
  await expect(menu.getByText("Select In", { exact: true })).toBeVisible();
  const project = menu.getByRole("menuitem", { name: "Project View", exact: true });
  await expect(project).toBeFocused();
  await expect(project.locator('[data-menu-number="1"]')).toBeVisible();

  await page.keyboard.press("ArrowRight");
  const projectFiles = page.getByRole("menuitem", { name: "Project Files", exact: true });
  await expect(project).toHaveAttribute("aria-expanded", "true");
  await expect(projectFiles).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Open Files", exact: true })).toBeEnabled();
  await expect(page.getByRole("menuitem", { name: "All Changed Files", exact: true })).toBeDisabled();
  await page.keyboard.press("ArrowLeft");
  await expect(projectFiles).toBeHidden();
  await expect(project).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await expect(projectFiles).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Project Files", exact: true })).toBeVisible();
  const file = tree.getByRole("treeitem", { name: "settings.gradle.kts", exact: true });
  await expect(file).toHaveAttribute("aria-selected", "true");

  await page.locator(".cm-content").focus();
  await openChooser();
  await expect(project).toBeFocused();
  await project.locator("[data-menu-submenu-arrow]").click();
  await expect(projectFiles).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(project).toBeFocused();
  await page.keyboard.press("1");
  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Project Files", exact: true })).toBeVisible();
  await expect(file).toHaveAttribute("aria-selected", "true");
});

for (const theme of ["light", "dark"] as const) {
  test(`Select In (Alt+F1) from a clicked Project view folder targets that folder (${theme})`, async ({
    workbench: page,
  }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await stubDesktop(page);
    await page.evaluate(async (mode) => {
      const themePath = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themePath);
      await setTheme(mode);
      window.__ipc.handlers["plugin:opener|reveal_item_in_dir"] = () => null;
    }, theme);

    const tree = page.getByRole("tree", { name: "Project", exact: true });
    await tree.getByRole("treeitem", { name: "settings.gradle.kts", exact: true }).dblclick();
    await expect(page.locator(".cm-content")).toBeVisible();

    const buildDir = tree.getByRole("treeitem", { name: "build", exact: true });
    await buildDir.click();
    await expect(buildDir).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Alt+F1");
    const menu = page.getByRole("menu", { name: "Select In", exact: true });
    await expect(menu).toBeVisible();
    // Menu should anchor near the selected Project view row rather than the editor caret.
    const rowBox = await buildDir.boundingBox();
    const menuBox = await menu.boundingBox();
    expect(menuBox!.x).toBeLessThan(rowBox!.x + rowBox!.width);
    expect(menuBox!.y).toBeGreaterThanOrEqual(rowBox!.y);
    expect(menuBox!.y).toBeLessThanOrEqual(rowBox!.y + rowBox!.height + 24);
    if (EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/after-select-in-${theme}.png`, animations: "disabled" });

    await menu.getByRole("menuitem", { name: /^(Files|Finder|Explorer)$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__ipc.calls
            .filter(({ cmd }) => cmd === "plugin:opener|reveal_item_in_dir")
            .map(({ args }) => args.paths),
        ),
      )
      .toEqual([["/dev/acme-api/build"]]);

    // Returning focus to the editor switches Alt+F1 back to the active editor file.
    await page.locator(".cm-content").focus();
    await page.keyboard.press("Alt+F1");
    const editorMenu = page.getByRole("menu", { name: "Select In", exact: true });
    await expect(editorMenu).toBeVisible();
    await editorMenu.getByRole("menuitem", { name: /^(Files|Finder|Explorer)$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__ipc.calls
            .filter(({ cmd }) => cmd === "plugin:opener|reveal_item_in_dir")
            .map(({ args }) => args.paths),
        ),
      )
      .toEqual([["/dev/acme-api/build"], ["/dev/acme-api/settings.gradle.kts"]]);
  });
}
