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
