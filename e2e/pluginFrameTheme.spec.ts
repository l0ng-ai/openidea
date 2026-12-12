import { readFile } from "node:fs/promises";
import { expect, test } from "./fixtures";

test("a plugin view and web tab follow native density and control colours without losing input", async ({
  workbench: page,
}) => {
  const bridge = (await readFile("src/features/plugins/views/frame-bridge.js", "utf8")).trim().replace(/;$/, "");
  await page.route("**/plugin-theme.html*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<script>(${bridge})(null);</script>
      <input style="height:var(--openidea-h-field);box-sizing:border-box">
      <style>button { background: var(--openidea-bg-button-primary) }
             button:hover { background: var(--openidea-bg-button-primary-hover) }</style>
      <button>Save</button>
      <div style="height:var(--openidea-list-row-height)">Row</div>`,
    }),
  );
  await page.evaluate(async () => {
    const backendPath = "/src/features/plugins/backend.ts";
    const storePath = "/src/features/plugins/store.ts";
    const runtimePath = "/src/features/plugins/runtimeUi.tsx";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backendPath);
    const { usePlugins } = await import(/* @vite-ignore */ storePath);
    const { handleRuntimeEvent } = await import(/* @vite-ignore */ runtimePath);
    const base = createMemoryPluginsBackend();
    const pluginId = "fixture.theme";
    const web = "web/index.html";
    setPluginsBackend({ ...base, webPageUrl: async () => "/plugin-theme.html" });
    usePlugins.setState({
      plugins: [{ ...(await base.list()).plugins[0], id: pluginId, status: "active", enabled: true, hasCode: false }],
      ui: [
        { pluginId, point: "views", key: "picker", decl: { id: "picker", title: "Picker", location: "right", web } },
        { pluginId, point: "webTabs", key: "form", decl: { id: "form", title: "Form", web } },
      ],
    });
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId,
      tab: { tabId: "form", key: "edit", title: "Form", focus: true, placement: "active" },
    });
  });
  await page.locator('[data-stripe-button="plugin.fixture.theme.picker"]').click();
  const frames = page.locator('iframe[data-plugin-webview="fixture.theme"]');
  await expect(frames).toHaveCount(2);
  const pages = [frames.nth(0).contentFrame(), frames.nth(1).contentFrame()];
  for (const frame of pages) await frame.getByRole("textbox").fill("draft");

  for (const compact of [false, true, false]) {
    await page.evaluate(async (compactMode) => {
      const schema = "/src/features/settings/model/schema.ts";
      const appearance = "/src/features/settings/appearanceRuntime.ts";
      const { DEFAULT_SETTINGS } = await import(/* @vite-ignore */ schema);
      const { applyAppearanceOptions } = await import(/* @vite-ignore */ appearance);
      applyAppearanceOptions({ ...DEFAULT_SETTINGS, appearance: { ...DEFAULT_SETTINGS.appearance, compactMode } });
    }, compact);
    for (const frame of pages) {
      await expect(frame.getByText("Row")).toHaveCSS("height", compact ? "22px" : "24px");
      await expect(frame.getByRole("textbox")).toHaveCSS("height", compact ? "24px" : "28px");
    }
  }
  for (const theme of ["light", "dark"]) {
    const hover = await page.evaluate(async (id) => {
      const path = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ path)).setTheme(id);
      const probe = document.createElement("span");
      probe.style.background = "var(--bg-button-primary-hover)";
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    }, theme);
    for (const frame of pages) {
      const button = frame.getByRole("button");
      await button.hover();
      await expect(button).toHaveCSS("background-color", hover);
    }
  }
  await page.mouse.move(0, 0);
  for (const primary of ["rgb(12, 34, 56)", "rgb(65, 43, 21)"]) {
    await page.evaluate(async (color) => {
      const path = "/src/features/plugins/themeRuntime.ts";
      const { applyPluginTheme } = await import(/* @vite-ignore */ path);
      applyPluginTheme({
        pluginId: "fixture.colors",
        theme: { id: "custom", kind: "dark", tokens: { "--bg-button-primary": color } },
      });
    }, primary);
    for (const frame of pages) {
      await expect(frame.getByRole("button")).toHaveCSS("background-color", primary);
      await expect(frame.getByRole("textbox")).toHaveValue("draft");
    }
  }
});
