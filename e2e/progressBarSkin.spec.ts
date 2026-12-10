import { readFile } from "node:fs/promises";
import { expect, test } from "./fixtures";

test("a plugin skin replaces only the status-bar progress indicator", async ({ workbench: page }) => {
  const id = "fixture.progress";
  const path = "/progress-bar-probe/index.html";
  const fixture = await readFile("crates/ide-plugin/tests/fixtures/progress-bar/web/index.html", "utf8");
  const bridge = (await readFile("src/features/plugins/views/frame-bridge.js", "utf8")).trim().replace(/;$/, "");
  await page.route(`**${path}?openidea=progress`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: fixture.replace("<body>", `<body><script>(${bridge})(null);</script>`),
    }),
  );
  await page.evaluate(
    async ({ id, path }) => {
      const backendPath = "/src/features/plugins/backend.ts";
      const storePath = "/src/features/plugins/store.ts";
      const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backendPath);
      const { usePlugins } = await import(/* @vite-ignore */ storePath);
      const base = createMemoryPluginsBackend();
      const template = (await base.list()).plugins[0]!;
      setPluginsBackend({ ...base, webPageUrl: async () => path });
      usePlugins.setState({
        plugins: [{ ...template, id, status: "active", hasCode: false, enabled: true }],
        ui: [
          {
            pluginId: id,
            point: "progressBar",
            key: "probe",
            decl: {
              id: "probe",
              web: "web/index.html",
              width: 120,
              height: 20,
            },
          },
        ],
      });
    },
    { id, path },
  );
  const status = page.getByRole("button", { name: "Background tasks: Indexing" });
  const frame = page.locator(`iframe[data-plugin-webview="${id}"]`);
  const fill = frame.contentFrame().locator("#fill");
  await expect(frame).toHaveCount(0);
  await page.evaluate(async () => {
    const tasksPath = "/src/workbench/tasks.ts";
    const { upsertTask } = await import(/* @vite-ignore */ tasksPath);
    upsertTask({ id: "progress-probe", title: "Indexing", message: null, fraction: null, done: false });
  });
  const bar = status.getByRole("progressbar", { name: "Indexing" });
  await expect(bar.locator("iframe")).toBeAttached();
  await expect(bar).not.toHaveAttribute("aria-valuenow");
  await expect(fill).toHaveAttribute("style", "width: 100%;");

  await page.evaluate(async () => {
    const tasksPath = "/src/workbench/tasks.ts";
    const { upsertTask } = await import(/* @vite-ignore */ tasksPath);
    upsertTask({ id: "progress-probe", title: "Indexing", message: null, fraction: 0.42, done: false });
  });
  await expect(bar).toHaveAttribute("aria-valuenow", "42");
  await expect(fill).toHaveAttribute("style", "width: 42%;");
  await status.click();
  const popup = page.getByRole("dialog", { name: "Background tasks", exact: true });
  await expect(popup.getByRole("progressbar", { name: "Indexing" })).toHaveAttribute("aria-valuenow", "42");
  await expect(popup.locator("iframe")).toHaveCount(0);
  await page.evaluate(async () => {
    const storePath = "/src/features/plugins/store.ts";
    const tasksPath = "/src/workbench/tasks.ts";
    const { usePlugins } = await import(/* @vite-ignore */ storePath);
    const { removeTask } = await import(/* @vite-ignore */ tasksPath);
    usePlugins.setState({ ui: [] });
    window.addEventListener("progress-probe-ended", () => removeTask("progress-probe"), { once: true });
  });
  await expect(frame).toHaveCount(0);
  await expect(bar).toHaveAttribute("aria-valuenow", "42");
  await page.evaluate(() => window.dispatchEvent(new Event("progress-probe-ended")));
  await expect(status).toHaveCount(0);
  await expect(popup).toBeHidden();
});
