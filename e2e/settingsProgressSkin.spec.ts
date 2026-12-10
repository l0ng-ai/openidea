import { readFile } from "node:fs/promises";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const PAGE = "/settings-loading-probe/index.html";
const FRAME = 'iframe[data-plugin-webview="fixture.settings-progress"]';

test("native Settings startup and page loading use separate progress frames", async ({ page }) => {
  const { promise: waitForBoot, resolve: startBoot } = Promise.withResolvers<void>();
  // Install the desktop stub before running the entry point as a Settings window.
  await page.route(
    "**/",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace('<script type="module" src="/src/main.tsx"></script>', "");
      await route.fulfill({ response, body });
    },
    { times: 1 },
  );
  await page.route("**/src/settingsWindowBoot.ts*", async (route) => {
    await waitForBoot;
    await route.continue();
  });
  const fixture = await readFile("crates/ide-plugin/tests/fixtures/progress-bar/web/index.html", "utf8");
  const bridge = (await readFile("src/features/plugins/views/frame-bridge.js", "utf8")).trim().replace(/;$/, "");
  await page.route(`**${PAGE}?openidea=progress`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: fixture.replace("<body>", `<body><script>(${bridge})(null);</script>`),
    }),
  );

  await page.goto("/");
  await stubDesktop(page, "settings-main");
  await page.evaluate(async (path) => {
    document.documentElement.dataset.window = "settings";
    const backendPath = "/src/features/plugins/backend.ts";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backendPath);
    const base = createMemoryPluginsBackend();
    const template = (await base.list()).plugins[0]!;
    const id = "fixture.settings-progress";
    setPluginsBackend({
      ...base,
      list: async () => ({
        plugins: [{ ...template, id, hasCode: false }],
        activeTheme: null,
        ui: [
          {
            pluginId: id,
            point: "progressBar",
            key: "probe",
            decl: { id: "probe", web: "web/index.html", width: 120, height: 20, surfaces: ["settings-loading"] },
          },
        ],
      }),
      webPageUrl: async () => path,
    });
    window.__ipc.handlers.window_take_settings_init = () =>
      new Promise((resolve) => {
        window.addEventListener(
          "test-settings-initialized",
          () =>
            resolve({
              project: null,
              remote: null,
              globalSettings: {},
              launch: null,
              updates: null,
            }),
          { once: true },
        );
      });
    const main = "/src/main.tsx";
    void import(/* @vite-ignore */ main);
  }, PAGE);

  const splash = page.locator("#splash");
  const earlyFrame = splash.locator(FRAME);
  try {
    await expect(splash.locator(".splash-progress")).toHaveAttribute("data-skin-ready", "");
    await expect(splash.locator(".splash-bar > i")).toBeAttached();
    await expect(earlyFrame.contentFrame().locator("#fill")).toHaveAttribute("style", "width: 100%;");
  } finally {
    startBoot();
  }

  await expect.poll(() => ipcCalls(page, "window_take_settings_init")).toHaveLength(1);
  await expect(splash).toHaveCount(0);
  const loading = page.getByRole("progressbar", { name: "Loading…" });
  await expect(loading.locator(FRAME)).toBeVisible();
  await expect(loading.locator(FRAME).contentFrame().locator("#fill")).toHaveAttribute("style", "width: 100%;");
  await expect(page.getByText("Loading…", { exact: true })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("test-settings-initialized")));
  await expect(page.getByRole("treeitem", { name: "Appearance & Behavior" })).toBeVisible();
  await expect(page.locator(FRAME)).toHaveCount(0);
});
