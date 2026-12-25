import { expect, stubDesktop, test } from "./fixtures";

for (const theme of ["light", "dark"] as const) {
  test(`plugin tab titles preserve file identity (${theme})`, async ({ workbench: page }, info) => {
    await page.setViewportSize({ width: 950, height: 620 });
    await stubDesktop(page);
    const first = "/dev/acme-api/app/module.yaml";
    const second = "/dev/acme-api/lib/libs.catalog";
    await page.evaluate(
      async ({ theme, first, second }) => {
        const themePath = "/src/workbench/theme.ts";
        const backendPath = "/src/editor/core/backend.ts";
        const contribPath = "/src/workbench/contributions.ts";
        await (await import(themePath)).setTheme(theme);
        const { docBackend } = await import(backendPath);
        const { editorService } = await import(contribPath);
        window.__ipc.handlers.fs_probe = () => ({ size: 32, binary: false, tooLarge: false });
        docBackend().files.set(first, "module: app");
        docBackend().files.set(second, "version = 1");
        await editorService().openFile(first);
        await editorService().openFile(second);
      },
      { theme, first, second },
    );
    const tabs = page.getByRole("tablist", { name: "Editor tabs" });
    await expect(tabs.getByRole("tab", { name: "module.yaml", exact: true })).toBeVisible();
    await expect(tabs.getByRole("tab", { name: "libs.catalog", exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("01-original.png"), animations: "disabled" });
    await page.evaluate(
      async ({ first, second }) => {
        const path = "/src/workbench/contributions.ts";
        (await import(path)).setFileDecorations(
          "plugin-tab-titles",
          new Map([
            [first, { pluginTabTitle: "module: app", pluginTabTooltip: "App module" }],
            [second, { pluginTabTitle: "module: app", pluginTabTooltip: "Library catalog" }],
          ]),
        );
      },
      { first, second },
    );
    await expect(tabs.getByRole("tab", { name: "app/ module: app", exact: true })).toBeVisible();
    await expect(tabs.getByRole("tab", { name: "lib/ module: app", exact: true })).toBeVisible();
    await expect(tabs.getByRole("tab", { name: "app/ module: app", exact: true })).toHaveAttribute(
      "data-tooltip",
      "App module",
    );
    await page.screenshot({ path: info.outputPath("02-custom-title.png"), animations: "disabled" });
    await tabs.getByRole("tab", { name: "app/ module: app", exact: true }).click();
    await expect(page.getByRole("textbox", { name: `Editor for ${first}` })).toBeVisible();
    await expect(page.locator(".cm-content").filter({ hasText: "module: app" })).toBeVisible();
    await page.evaluate(async () => {
      const path = "/src/workbench/contributions.ts";
      (await import(path)).setFileDecorations("plugin-tab-titles", new Map());
    });
    await expect(tabs.getByRole("tab", { name: "module.yaml", exact: true })).toHaveAttribute("aria-selected", "true");
    await page.screenshot({ path: info.outputPath("03-restored.png"), animations: "disabled" });
  });
}
