import { readFile } from "node:fs/promises";
import { expect, test } from "./fixtures";

test("a plugin skin replaces only the status-bar progress indicator", async ({ workbench: page }) => {
  const id = "fixture.progress";
  const path = "/progress-bar-probe/index.html";
  const fixture = await readFile("crates/ide-plugin/tests/fixtures/progress-bar/web/index.html", "utf8");
  const bridge = (await readFile("src/features/plugins/views/frame-bridge.js", "utf8")).trim().replace(/;$/, "");
  const images = { early: Promise.withResolvers<void>(), silent: Promise.withResolvers<void>() };
  for (const [mode, image] of Object.entries(images)) {
    await page.route(`**/progress-bar-probe/slow-${mode}.svg`, async (route) => {
      await image.promise;
      await route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    });
  }
  await page.route(`**${path}?openidea=progress*`, (route) => {
    const reload = new URL(route.request().url()).searchParams.get("reload");
    let body = fixture.replace("<body>", `<body><script>(${bridge})(null);</script>`);
    if (reload === "early" || reload === "silent") {
      body = body.replace("</body>", `<img hidden src="slow-${reload}.svg"></body>`);
    }
    if (reload === "early") {
      body = body.replace(
        "return openidea.progress.ready();",
        'return openidea.progress.ready().then(() => { document.body.dataset.readyRequested = "true"; });',
      );
    } else if (reload === "silent") {
      body = body.replace("return openidea.progress.ready();", "");
    }
    return route.fulfill({ contentType: "text/html", body });
  });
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

  const reload = (mode: "early" | "silent") =>
    frame.evaluate((element: HTMLIFrameElement, mode) => {
      const url = new URL(element.src);
      url.searchParams.set("reload", mode);
      element.dataset.testLoaded = "false";
      element.addEventListener("load", () => (element.dataset.testLoaded = "true"), { once: true });
      element.src = url.href;
    }, mode);
  await reload("early");
  try {
    await expect(frame.contentFrame().locator("body")).toHaveAttribute("data-ready-requested", "true");
    await expect(frame).toHaveAttribute("data-test-loaded", "false");
    await expect(bar.locator("iframe")).toHaveCount(0);
  } finally {
    images.early.resolve();
  }
  await expect(frame).toHaveAttribute("data-test-loaded", "true");
  await expect(bar.locator("iframe")).toBeAttached();

  await reload("silent");
  try {
    await expect(frame.contentFrame().locator('img[src="slow-silent.svg"]')).toBeAttached();
    await expect(frame).toHaveAttribute("data-test-loaded", "false");
    await expect(bar.locator("iframe")).toHaveCount(0);
    await expect(bar).toHaveAttribute("aria-valuenow", "42");
  } finally {
    images.silent.resolve();
  }
  await expect(frame).toHaveAttribute("data-test-loaded", "true");
  await expect(bar.locator("iframe")).toHaveCount(0);
  await expect(bar).toHaveAttribute("aria-valuenow", "42");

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
