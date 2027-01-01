import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("the external link picker lets a click reach the other project above the dialog", async ({
  workbench: page,
}, testInfo) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    window.__ipc.handlers.web_url_api_confirm = () => null;
    const ipc = "/src/platform/ipc.ts";
    const { emitLocalIdeEvent } = await import(/* @vite-ignore */ ipc);
    emitLocalIdeEvent({
      type: "urlApiConfirm",
      id: 7,
      url: "https://example.org/team/change/42",
      choices: [
        ["/dev/acme-api", "example.review · open-link"],
        ["/dev/other", "example.review · open-link"],
      ],
    });
  });

  const dialog = page.getByRole("dialog", { name: "Open Link" });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await dialog.getByRole("button", { name: "Project and link handler" }).click();
  await page.getByRole("option", { name: /other/ }).click();
  expect(await ipcCalls(page, "web_url_api_confirm")).toEqual([]);
  await expect(dialog.getByText("/dev/other", { exact: true })).toHaveCount(1);
  await dialog.screenshot({ path: testInfo.outputPath("selected-project.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "Open", exact: true }).click();
  await expect.poll(() => ipcCalls(page, "web_url_api_confirm")).toEqual([{ id: 7, choice: 1 }]);
});

for (const [theme, locale, title, cancel] of [
  ["light", "zh", "打开链接", "取消"],
  ["dark", "en", "Open Link", "Cancel"],
] as const) {
  test(`external links default to Cancel on every request in a narrow ${theme} window`, async ({
    workbench: page,
  }, testInfo) => {
    await page.setViewportSize({ width: 520, height: 600 });
    await stubDesktop(page);
    await page.evaluate(
      async ({ theme, locale }) => {
        const localePath = "/src/platform/i18n.ts";
        await (await import(/* @vite-ignore */ localePath)).setLocale(locale);
        const themePath = "/src/workbench/theme.ts";
        await (await import(/* @vite-ignore */ themePath)).setTheme(theme);
        window.__ipc.handlers.web_url_api_confirm = () => null;
      },
      { theme, locale },
    );
    const request = (id: number) =>
      page.evaluate(async (id) => {
        const ipc = "/src/platform/ipc.ts";
        const { emitLocalIdeEvent } = await import(/* @vite-ignore */ ipc);
        emitLocalIdeEvent({
          type: "urlApiConfirm",
          id,
          url: "https://codeup.aliyun.com/example/team/demo/change/42",
          choices: [["/dev/acme-api", "example.review · open-link"]],
        });
      }, id);
    await request(8);
    const dialog = page.getByRole("dialog", { name: title });
    await expect(dialog.getByRole("button", { name: cancel })).toBeFocused();
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await expect(dialog.getByText(locale === "zh" ? "项目" : "Project", { exact: true })).toBeVisible();
    await expect(dialog.getByText(locale === "zh" ? "插件" : "Plugin", { exact: true })).toBeVisible();
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await dialog.screenshot({ path: testInfo.outputPath(`confirm-${theme}.png`), animations: "disabled" });
    await dialog.getByRole("button", { name: locale === "zh" ? "打开" : "Open", exact: true }).click();
    await expect.poll(() => ipcCalls(page, "web_url_api_confirm")).toEqual([{ id: 8, choice: 0 }]);
    await request(9);
    await expect(dialog.getByRole("button", { name: cancel })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect
      .poll(() => ipcCalls(page, "web_url_api_confirm"))
      .toEqual([
        { id: 8, choice: 0 },
        { id: 9, choice: null },
      ]);
  });
}

test("long external links and project names wrap without hiding the selected target", async ({
  workbench: page,
}, testInfo) => {
  await page.setViewportSize({ width: 420, height: 520 });
  const root = "/work/projects/" + "long-project-name-".repeat(4) + "demo";
  const url = "https://example.org/team/change/42?view=" + "a".repeat(180);
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, url }) => {
      const projectPath = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectPath);
      const settings = useProject.getState().settings;
      useProject.setState({
        settings: {
          ...settings,
          appearance: { ...settings?.appearance, theme: "dark-hc", syncWithOs: false, compactMode: true },
        },
      });
      const ipc = "/src/platform/ipc.ts";
      const { emitLocalIdeEvent } = await import(/* @vite-ignore */ ipc);
      emitLocalIdeEvent({
        type: "urlApiConfirm",
        id: 9,
        url,
        choices: [
          [root, "example.review · open-link"],
          ["/work/other", "example.review · open-link"],
        ],
      });
    },
    { root, url },
  );
  const dialog = page.getByRole("dialog", { name: "Open Link" });
  const target = dialog.getByText(root, { exact: true });
  await expect(target).toBeVisible();
  await expect(dialog.getByText(url, { exact: true })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-compact", "");
  await expect(page.locator("html")).toHaveAttribute("data-contrast", "high");
  for (const element of [dialog.locator("[data-dialog-body]"), dialog.getByText(url), target.locator("..")]) {
    expect(await element.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await dialog.screenshot({ path: testInfo.outputPath("long-link.png"), animations: "disabled" });
});

test("the built-in server settings expose a global external link switch", async ({ workbench: page }, info) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const settings = "/src/features/settings/model/staging.ts";
    const pages = "/src/features/settings/dialog/LazySettingsDialog.tsx";
    window.__ipc.handlers.settings_get_global = () => ({});
    await (await import(/* @vite-ignore */ pages)).loadBuiltinPages({ pageId: "build.debugger" });
    (await import(/* @vite-ignore */ settings)).openSettings("build.debugger");
  });
  const toggle = page.getByRole("checkbox", { name: "Allow external applications to open links" });
  await expect(toggle).toBeChecked();
  await toggle.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("external-links-settings.png"), animations: "disabled" });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
});
