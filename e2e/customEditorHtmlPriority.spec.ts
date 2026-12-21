import { expect, stubDesktop, test } from "./fixtures";

const EVIDENCE = process.env.HTML_CUSTOM_EDITOR_EVIDENCE;

test("split customEditors for *.html take default priority over web.html and switch back via Open With", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  await stubDesktop(page);

  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const pluginsBackendPath = "/src/features/plugins/backend.ts";
    const pluginsStorePath = "/src/features/plugins/store.ts";
    const projectionPath = "/src/features/plugins/projection.ts";
    const bridgeRawPath = "/src/features/plugins/views/frame-bridge.js?raw";

    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ pluginsBackendPath);
    const { usePlugins } = await import(/* @vite-ignore */ pluginsStorePath);
    const { syncUiContributions } = await import(/* @vite-ignore */ projectionPath);
    const { default: bridgeSource } = await import(/* @vite-ignore */ bridgeRawPath);
    const bridgeFn = bridgeSource.trim().replace(/;\s*$/, "");

    const htmlPath = "/dev/acme-api/index.html";
    const htmlCode = [
      "<!doctype html>",
      "<html>",
      "  <body>",
      "    <h1>Hello OpenIDEA</h1>",
      "    <p>Live HTML preview test.</p>",
      "  </body>",
      "</html>",
      "",
    ].join("\n");
    docBackend().files.set(htmlPath, htmlCode);
    window.__ipc.handlers.fs_read_text = (args) => docBackend().files.get(String(args.path)) ?? "";
    window.__ipc.handlers.fs_probe = () => ({ size: htmlCode.length, binary: false, tooLarge: false });
    window.__ipc.handlers.window_is_fullscreen = () => false;

    const builtinUrl = URL.createObjectURL(
      new Blob(["<!doctype html><html><body><h2>Built-in HTML Preview Frame</h2></body></html>"], {
        type: "text/html",
      }),
    );
    window.__ipc.handlers.web_url = () => builtinUrl;

    const inspectorHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<script>(${bridgeFn})(null);</script>
<style>
  html, body {
    margin: 0;
    height: 100%;
    background: var(--openidea-bg-editor, var(--openidea-bg));
    color: var(--openidea-fg);
    font: 13px/1.6 var(--openidea-font-ui, system-ui, sans-serif);
  }
  main { padding: 18px 22px; }
  h1 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
</style>
</head>
<body>
  <main>
    <h1>Plugin HTML Inspector</h1>
    <p>Default-priority split custom editor active.</p>
  </main>
</body>
</html>`;
    const pluginUrl = URL.createObjectURL(new Blob([inspectorHtml], { type: "text/html" }));

    const base = createMemoryPluginsBackend();
    const template = (await base.list()).plugins[0]!;
    const plugin = {
      ...template,
      id: "acme.html-inspector",
      name: "HTML Inspector",
      status: "active" as const,
      enabled: true,
    };
    setPluginsBackend({ ...base, webPageUrl: async () => pluginUrl });
    const ui = [
      {
        pluginId: plugin.id,
        point: "customEditors",
        key: "inspector",
        decl: {
          id: "inspector",
          title: "HTML Inspector",
          patterns: ["*.html"],
          priority: "default",
          layout: "split",
          web: "web/index.html",
        },
      },
    ];
    usePlugins.setState({ plugins: [plugin], ui });
    syncUiContributions(ui, [plugin]);
    await editorService().openFile(htmlPath);
  });

  // 1. Default open uses the plugin's split custom editor directly without web.html shadowing or double-wrapping.
  const pluginFrame = page.locator('iframe[data-plugin-webview="acme.html-inspector"]');
  await expect(pluginFrame).toBeVisible();
  await expect(page.frameLocator('iframe[data-plugin-webview="acme.html-inspector"]').locator("h1")).toHaveText(
    "Plugin HTML Inspector",
  );
  await expect(page.getByRole("toolbar", { name: "HTML Inspector layout" })).toBeVisible();
  await expect(page.locator('iframe[title="HTML preview"]')).toHaveCount(0);
  await expect(page.getByRole("toolbar", { name: "Open in browser" })).toHaveCount(0);

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/plugin-split-light.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: `${EVIDENCE}/plugin-split-dark.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // 2. Right-click the editor tab -> Open With -> Built-in Preview switches cleanly to web.html.
  const htmlTab = page.getByRole("tab", { name: "index.html" });
  await htmlTab.click({ button: "right" });
  const openWith = page.getByRole("menuitem", { name: "Open With" });
  await expect(openWith).toBeVisible();
  await openWith.hover();
  const builtinChoice = page.getByRole("menuitemcheckbox", { name: "Built-in Preview" });
  await expect(builtinChoice).toBeVisible();
  await expect(builtinChoice).toHaveAttribute("aria-checked", "false");
  await builtinChoice.click();

  await expect(pluginFrame).toHaveCount(0);
  await expect(page.getByRole("toolbar", { name: "HTML Inspector layout" })).toHaveCount(0);
  const builtinFrame = page.locator('iframe[title="HTML preview"]');
  await expect(builtinFrame).toBeVisible();
  await expect(page.frameLocator('iframe[title="HTML preview"]').locator("h2")).toHaveText(
    "Built-in HTML Preview Frame",
  );

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/builtin-switch-light.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: `${EVIDENCE}/builtin-switch-dark.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // 3. Right-click the editor tab -> Open With -> HTML Inspector switches cleanly back to the plugin split editor.
  await htmlTab.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open With" }).hover();
  const pluginChoice = page.getByRole("menuitemcheckbox", { name: "HTML Inspector" });
  await expect(pluginChoice).toBeVisible();
  await expect(pluginChoice).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("menuitemcheckbox", { name: "Built-in Preview" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await pluginChoice.click();

  await expect(builtinFrame).toHaveCount(0);
  await expect(pluginFrame).toBeVisible();
  await expect(page.getByRole("toolbar", { name: "HTML Inspector layout" })).toBeVisible();
});
