import { expect, openFromTree, stubDesktop, test } from "./fixtures";

test("Switcher keeps the open file list and path visible in a narrow workbench", async ({ workbench: page }) => {
  await openFromTree(page, "README.md");
  await openFromTree(page, "App.tsx");
  await page.keyboard.down("Control");
  await page.keyboard.press("Tab");

  const switcher = page.getByRole("dialog", { name: "Switcher", exact: true });
  const files = switcher.getByRole("listbox", { name: "Open files" });
  const tools = switcher.getByRole("listbox", { name: "Tool windows" });
  const selected = files.getByRole("option", { selected: true });
  await expect(selected).toHaveText("README.md");
  expect((await switcher.boundingBox())!.width).toBeLessThan(600);

  await page.setViewportSize({ width: 400, height: 500 });
  await expect.poll(async () => (await files.boundingBox())!.width).toBeGreaterThan(225);
  const footer = switcher.locator("footer");
  await expect(footer).toHaveText(/README\.md$/);
  await expect(footer).toBeInViewport({ ratio: 1 });
  await expect(footer).toHaveCSS("font-size", "12px");
  expect(await tools.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await files.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const structure = tools.getByText("Structure", { exact: true });
  expect(await structure.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

  await page.keyboard.press("Tab");
  const activeTool = tools.getByRole("option", { selected: true });
  await expect(activeTool).toBeInViewport({ ratio: 1 });
  const firstTool = await activeTool.getAttribute("aria-posinset");
  await page.keyboard.press("PageDown");
  await page.keyboard.press("PageDown");
  await expect(activeTool).not.toHaveAttribute("aria-posinset", firstTool!);
  await expect(activeTool).toBeInViewport({ ratio: 0.98 });
  expect(await tools.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("Shift+Tab");
  await expect(selected).toHaveText("README.md");
  await page.keyboard.up("Control");

  await expect(switcher).toBeHidden();
  await expect(page.getByRole("tab", { name: "README.md", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("Switcher takes up less space when both lists have only a few entries", async ({ workbench: page }) => {
  await openFromTree(page, "README.md");
  await openFromTree(page, "App.tsx");
  await page.evaluate(async () => {
    const path = "/src/workbench/contributions.ts";
    const { useContributions } = (await import(
      /* @vite-ignore */ path
    )) as typeof import("../src/workbench/contributions");
    useContributions.setState(({ toolWindows }) => ({
      toolWindows: new Map([...toolWindows].filter(([id]) => id === "project" || id === "terminal")),
    }));
  });
  await page.keyboard.down("Control");
  await page.keyboard.press("Tab");
  const switcher = page.getByRole("dialog", { name: "Switcher", exact: true });
  const tools = switcher.getByRole("listbox", { name: "Tool windows" });
  await expect(tools.getByRole("option")).toHaveCount(2);
  await expect.poll(async () => (await switcher.boundingBox())!.height).toBeLessThan(380);
  await expect(switcher.locator("footer")).toHaveText(/README\.md$/);
  await page.keyboard.press("Escape");
  await page.keyboard.up("Control");
});

test("Switcher opens with Ctrl+Tab from a focused plugin custom editor iframe", async ({ workbench: page }) => {
  await stubDesktop(page);
  await openFromTree(page, "README.md");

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

    const path = "/dev/acme-api/demo.excalidraw";
    const content = '{"type":"excalidraw","elements":[]}';
    docBackend().files.set(path, content);
    window.__ipc.handlers.fs_read_text = (args) => docBackend().files.get(String(args.path)) ?? "";
    window.__ipc.handlers.fs_probe = () => ({ size: content.length, binary: false, tooLarge: false });

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<script>(${bridgeFn})(null);</script>
</head>
<body>
<div id="canvas" tabindex="0" style="width:100vw;height:100vh">Drawing</div>
<script>
  // Mirror plugins like Excalidraw that call preventDefault() on Tab without excluding Ctrl+Tab.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Tab") e.preventDefault();
  });
</script>
</body>
</html>`;
    const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));

    const base = createMemoryPluginsBackend();
    const template = (await base.list()).plugins[0]!;
    const plugin = {
      ...template,
      id: "acme.excalidraw",
      name: "Excalidraw",
      status: "active" as const,
      enabled: true,
      hasCode: false,
      capabilities: [],
    };
    const ui = [
      {
        pluginId: "acme.excalidraw",
        point: "customEditors",
        key: "canvas",
        decl: {
          id: "canvas",
          title: "Drawing",
          patterns: ["*.excalidraw"],
          priority: "default",
          layout: "preview",
          web: "web/index.html",
        },
      },
    ];

    setPluginsBackend({
      ...base,
      webPageUrl: async (pluginId: string) => (pluginId === "acme.excalidraw" ? url : base.webPageUrl(pluginId, "v")),
    });
    usePlugins.setState({ plugins: [plugin], ui });
    syncUiContributions(ui, [plugin]);
    await editorService().openFile(path);
  });

  const frame = page.locator('iframe[data-plugin-webview="acme.excalidraw"]');
  await expect(frame).toBeVisible();
  const box = await frame.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-plugin-webview")))
    .toBe("acme.excalidraw");

  await page.keyboard.down("Control");
  await page.keyboard.press("Tab");

  const switcher = page.getByRole("dialog", { name: "Switcher", exact: true });
  await expect(switcher).toBeVisible();
  const files = switcher.getByRole("listbox", { name: "Open files" });
  await expect(files.getByRole("option", { selected: true })).toHaveText("README.md");

  await page.keyboard.up("Control");
  await expect(switcher).toBeHidden();
  await expect(page.getByRole("tab", { name: "README.md", exact: true })).toHaveAttribute("aria-selected", "true");
});
