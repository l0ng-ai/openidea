import { readFile } from "node:fs/promises";
import { expect, stubDesktop, test } from "./fixtures";

test("moves a tab into a split when the drop crosses a plugin editor", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const docPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const backendPath = "/src/features/plugins/backend.ts";
    const storePath = "/src/features/plugins/store.ts";
    const projectionPath = "/src/features/plugins/projection.ts";
    const { docBackend } = await import(docPath);
    const { editorService } = await import(contributionsPath);
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(backendPath);
    const { usePlugins } = await import(storePath);
    const { syncUiContributions } = await import(projectionPath);
    const notes = "/dev/acme-api/Notes.txt";
    const pdf = "/dev/acme-api/Example.pdf";
    window.__ipc.handlers.fs_probe = () => ({ size: 32, binary: false, tooLarge: false });
    docBackend().files.set(notes, "Notes for the PDF");
    docBackend().files.set(pdf, "Example document");
    const base = createMemoryPluginsBackend();
    const template = (await base.list()).plugins[0]!;
    const plugin = { ...template, id: "demo.pdf", name: "PDF Viewer", status: "active" as const, enabled: true };
    const url = URL.createObjectURL(new Blob(["<h1>PDF viewer</h1>"], { type: "text/html" }));
    setPluginsBackend({ ...base, webPageUrl: async () => url });
    const ui = [
      {
        pluginId: plugin.id,
        point: "customEditors",
        key: "viewer",
        decl: {
          id: "viewer",
          title: "PDF",
          patterns: ["*.pdf"],
          priority: "default",
          layout: "tab",
          web: "web/index.html",
        },
      },
    ];
    usePlugins.setState({ plugins: [plugin], ui });
    syncUiContributions(ui, [plugin]);
    await editorService().openFile(notes);
    await editorService().openFile(pdf);
  });

  const iframe = page.locator('iframe[data-plugin-webview="demo.pdf"]');
  await expect(iframe).toBeVisible();
  await expect(page.frameLocator('iframe[data-plugin-webview="demo.pdf"]').locator("h1")).toHaveText("PDF viewer");
  const pdf = page.getByRole("tab", { name: "Example.pdf" });
  const notes = page.getByRole("tab", { name: "Notes.txt" });
  const tab = (await pdf.boundingBox())!;
  const frame = (await iframe.boundingBox())!;
  const x = tab.x + tab.width / 2;
  const y = tab.y + tab.height / 2;
  const right = frame.x + frame.width - 25;
  const middle = frame.y + frame.height / 2;

  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 12, y, { steps: 4 });
  await page.mouse.move(right, middle, { steps: 20 });
  await page.mouse.up();

  await expect(page.locator("[data-pane-id]")).toHaveCount(2);
  await expect(pdf.locator("xpath=ancestor::section[@data-pane-id]")).not.toContainText("Notes.txt");
  await expect(notes.locator("xpath=ancestor::section[@data-pane-id]")).toContainText("Notes for the PDF");
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveCSS("pointer-events", "auto");
});

test("runs Maximize Editor / Normalize Splits from a shortcut pressed inside a split plugin webTab iframe", async ({
  workbench: page,
}) => {
  const bridge = (await readFile("src/features/plugins/views/frame-bridge.js", "utf8")).trim().replace(/;$/, "");
  await page.route("**/plugin-chat.html*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><meta charset="utf-8"><script>(${bridge})(null);</script></head><body><div id="chat-body" style="padding:24px;">Chat message</div></body></html>`,
    }),
  );

  await page.evaluate(async () => {
    const backendPath = "/src/features/plugins/backend.ts";
    const storePath = "/src/features/plugins/store.ts";
    const runtimeUiPath = "/src/features/plugins/runtimeUi.tsx";
    const keymapPath = "/src/platform/keymap.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backendPath);
    const { usePlugins } = await import(/* @vite-ignore */ storePath);
    const { handleRuntimeEvent } = await import(/* @vite-ignore */ runtimeUiPath);
    const { useKeymap } = await import(/* @vite-ignore */ keymapPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);

    const base = createMemoryPluginsBackend();
    const template = (await base.list()).plugins[0]!;
    const plugin = {
      ...template,
      id: "acme.chat",
      name: "Chat",
      status: "active" as const,
      enabled: true,
      hasCode: false,
      capabilities: [],
    };
    setPluginsBackend({
      ...base,
      webPageUrl: async (pluginId: string) =>
        pluginId === "acme.chat" ? "/plugin-chat.html" : base.webPageUrl(pluginId, "v"),
    });
    usePlugins.setState({
      plugins: [plugin],
      ui: [
        {
          pluginId: plugin.id,
          point: "webTabs",
          key: "channel",
          decl: {
            id: "channel",
            title: "Channel",
            icon: "review-comment",
            web: "web/chat.html",
            keepAlive: true,
            restorable: true,
          },
        },
      ],
    });
    useKeymap.setState({ overrides: { ...useKeymap.getState().overrides, "editor.maximizeInSplit": ["Ctrl+D"] } });

    await editorService().openFile("/dev/acme-api/App.tsx");
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: plugin.id,
      tab: {
        tabId: "channel",
        key: "general",
        title: "#general",
        placement: "splitRight",
        focus: true,
      },
    });
  });

  const panes = page.locator("[data-pane-id]");
  await expect(panes).toHaveCount(2);
  const iframe = page.locator('iframe[data-plugin-webview="acme.chat"]');
  await expect(iframe).toBeVisible();

  const widths = async () => {
    const [a, b] = await Promise.all([panes.nth(0).boundingBox(), panes.nth(1).boundingBox()]);
    return { left: Math.round(a!.width), right: Math.round(b!.width) };
  };

  // Click directly inside the sandboxed plugin chat iframe, then press Control+D.
  await page.frameLocator('iframe[data-plugin-webview="acme.chat"]').locator("#chat-body").click();
  const initial = await widths();
  expect(Math.abs(initial.left - initial.right)).toBeLessThan(20);

  await page.keyboard.press("Control+d");
  await expect.poll(async () => (await widths()).left).toBeLessThanOrEqual(125);
  expect((await widths()).right).toBeGreaterThan(initial.right + 100);

  // Pressing Control+D again while focus remains in the iframe normalizes the split.
  await page.keyboard.press("Control+d");
  await expect.poll(async () => Math.abs((await widths()).left - (await widths()).right)).toBeLessThan(20);
});
