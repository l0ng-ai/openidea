import { expect, openFromTree, stubDesktop, test } from "./fixtures";

for (const theme of ["light", "dark"]) {
  test(`main menu mnemonics from the editor (${theme})`, async ({ workbench: page }, testInfo) => {
    const editor = await openFromTree(page, "README.md");
    await stubDesktop(page);
    await page.evaluate(async (theme) => {
      window.__ipc.handlers.menu_model = () =>
        ["File", "Edit", "View", "Navigate", "Code", "Refactor", "Build", "Run", "Git", "Tools", "Window", "Help"].map(
          (label) => ({
            kind: "submenu",
            id: label.toLowerCase(),
            label,
            children: [
              { kind: "action", id: "edit.selectAll", label: "Select All", hint: null, arg: null, checked: null },
            ],
          }),
        );
      const platformPath = "/src/platform/platformInfo.ts";
      const projectPath = "/src/platform/project.ts";
      const keymapPath = "/src/platform/keymap.ts";
      const { usePlatform } = await import(/* @vite-ignore */ platformPath);
      const { useProject } = await import(/* @vite-ignore */ projectPath);
      const { useKeymap } = await import(/* @vite-ignore */ keymapPath);
      useKeymap.setState({ preset: "intellij-windows", overrides: {} });
      useProject.setState((s: { settings: { appearance: object } | null }) => ({
        settings: {
          ...s.settings,
          appearance: { ...s.settings?.appearance, theme, mainMenuStyle: "toolbar", mainMenuAlt: false },
        },
      }));
      usePlatform.setState({ os: "linux", framelessTitleBar: true });
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const titles = page.getByRole("menubar");
    await expect(titles.getByRole("menuitem", { name: "File", exact: true })).toBeVisible();
    await editor.locator(".cm-content").click();
    await page.keyboard.press("Alt");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(editor.locator(".cm-content")).toBeFocused();
    await page.keyboard.down("Alt");
    await testInfo.attach("01-alt-held", { body: await page.screenshot(), contentType: "image/png" });
    const fileLetter = titles.getByRole("menuitem", { name: "File", exact: true }).locator("u");
    await expect(fileLetter).toHaveText("F");
    await expect(fileLetter).toHaveCSS("text-decoration-line", "underline");
    await page.keyboard.press("f");
    await expect(page.getByRole("menu", { name: "File", exact: true })).toBeVisible();
    await page.keyboard.press("e");
    await expect(page.getByRole("menu", { name: "Edit", exact: true })).toBeVisible();
    await testInfo.attach("02-edit-open", { body: await page.screenshot(), contentType: "image/png" });
    await page.keyboard.up("Alt");
    await expect(fileLetter).toHaveCSS("text-decoration-line", "none");
    await expect(page.getByRole("menuitem", { name: "Select All", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(editor.locator(".cm-content")).toBeFocused();

    await page.evaluate(async () => {
      const path = "/src/platform/keymap.ts";
      const { useKeymap } = await import(/* @vite-ignore */ path);
      useKeymap.setState({ overrides: { "edit.selectAll": ["Alt+F"] } });
    });
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Alt+f");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect.poll(() => editor.locator(".cm-selectionBackground").count()).toBeGreaterThan(0);

    await page.evaluate(async () => {
      const projectPath = "/src/platform/project.ts";
      const keymapPath = "/src/platform/keymap.ts";
      const { useProject } = await import(/* @vite-ignore */ projectPath);
      const { useKeymap } = await import(/* @vite-ignore */ keymapPath);
      useKeymap.setState({ overrides: {} });
      useProject.setState((s: { settings: { appearance: object } }) => ({
        settings: { ...s.settings, appearance: { ...s.settings.appearance, mainMenuStyle: "merged" } },
      }));
    });
    await page.setViewportSize({ width: 650, height: 600 });
    const overflow = titles.getByRole("menuitem", { name: "Main Menu", exact: true });
    await expect(overflow).toBeVisible();
    await expect(titles.getByRole("menuitem", { name: "File", exact: true })).toBeVisible();
    await expect(titles.getByRole("menuitem", { name: "Help", exact: true })).toHaveCount(0);
    await overflow.click();
    const hidden = page.getByRole("menu", { name: "Main Menu", exact: true });
    await expect(hidden.getByRole("menuitem", { name: "Help" })).toBeVisible();
    await expect(hidden.getByRole("menuitem", { name: "File" })).toHaveCount(0);
    await testInfo.attach("03-overflow", { body: await page.screenshot(), contentType: "image/png" });
    await page.keyboard.press("Escape");
    await editor.locator(".cm-content").click();
    await page.keyboard.press("Alt+h");
    await expect(page.getByRole("menu", { name: "Help", exact: true })).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("menu", { name: "File", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(titles.getByRole("menuitem", { name: "File", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(editor.locator(".cm-content")).toBeFocused();

    await page.evaluate(async () => {
      const path = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ path);
      useProject.setState((s: { settings: { appearance: object } }) => ({
        settings: { ...s.settings, appearance: { ...s.settings.appearance, mainMenuStyle: "hamburger" } },
      }));
    });
    await page.setViewportSize({ width: 1400, height: 900 });
    await expect(page.getByRole("button", { name: "Main Menu", exact: true })).toBeVisible();
    await editor.locator(".cm-content").click();
    await page.keyboard.press("Alt+f");
    await expect(page.getByRole("menu", { name: "File", exact: true })).toBeVisible();
    await page.keyboard.press("Alt+e");
    const editMenu = page.getByRole("menu", { name: "Edit", exact: true });
    await expect(editMenu).toBeVisible();
    await expect(editMenu.getByRole("menuitem", { name: "Select All", exact: true })).toBeFocused();
    const editTitle = titles.getByRole("menuitem", { name: "Edit", exact: true });
    await expect
      .poll(async () => {
        const title = await editTitle.boundingBox();
        const menu = await editMenu.boundingBox();
        return Math.abs(menu!.x - title!.x);
      })
      .toBeLessThan(2);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(editor.locator(".cm-content")).toBeFocused();
    await testInfo.attach("04-focus-returned", { body: await page.screenshot(), contentType: "image/png" });
  });
}
