/** Exercise the workbench's project opening flows while controlling waits at the native IPC boundary. */
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import type { PluginsSnapshot, RemoteProgress } from "../src/bindings";
import type { ProgressSurface } from "../src/workbench/contributions/tasks";
import { doubleShift, expect, ipcCalls, stubDesktop, stubDesktopAtStartup, test } from "./fixtures";

const BILLING = "/dev/billing";
const PROBE_ID = "fixture.progress";
const PROBE_PATH = "/progress-bar-probe/index.html";
const FRAME = `iframe[data-plugin-webview="${PROBE_ID}"]`;
const DESKTOP_PROBE_PATH = `${PROBE_ID}/1/web/index.html`;
const DESKTOP_PROBE_URL = `http://openidea-plugin.localhost/${DESKTOP_PROBE_PATH}?openidea=progress`;
const DESKTOP_SNAPSHOT: PluginsSnapshot = {
  activeTheme: null,
  plugins: [
    {
      id: PROBE_ID,
      name: "Progress probe",
      version: "1.0.0",
      description: "",
      authors: [],
      homepage: null,
      changeNotes: null,
      icon: null,
      javaAgent: null,
      source: "installed",
      path: `/plugins/${PROBE_ID}`,
      enabled: true,
      status: "active",
      error: null,
      hasCode: true,
      capabilities: [],
      netHosts: [],
      netSettings: [],
      contributions: [{ point: "progressBar", label: "probe" }],
      activation: [],
      warnings: [],
      stats: {
        activations: 0,
        activationMs: 0,
        calls: 0,
        errors: 0,
        maxCallMs: 0,
        p95CallMs: 0,
        slowCalls: 0,
        crashes: 0,
        reclaims: 0,
      },
      publisher: null,
      previousVersion: null,
      depends: [],
      dependents: [],
      extensionPoints: [],
    },
  ],
  ui: [
    {
      pluginId: PROBE_ID,
      point: "progressBar",
      key: "probe",
      decl: { id: "probe", web: "web/index.html", width: 120, height: 20, surfaces: ["project-opening"] },
    },
  ],
};

type Launch = "trusted" | "restricted" | "blank" | "probe unavailable" | "page unavailable";

declare global {
  interface Window {
    __finishOpenProject: (fail?: boolean) => void;
    __sendRemoteOpenProgress: (progress: RemoteProgress) => void;
  }
}

async function installProgressProbe(page: Page, surfaces?: ProgressSurface[], waitForFrame?: Promise<void>) {
  const fixture = await readFile("crates/ide-plugin/tests/fixtures/progress-bar/web/index.html", "utf8");
  const bridge = (await readFile("src/features/plugins/views/frame-bridge.js", "utf8")).trim().replace(/;$/, "");
  await page.route(`**${PROBE_PATH}?openidea=progress`, async (route) => {
    await waitForFrame;
    await route.fulfill({
      contentType: "text/html",
      body: fixture.replace("<body>", `<body><script>(${bridge})(null);</script>`),
    });
  });
  await page.evaluate(
    async ({ id, path, surfaces }) => {
      const backendPath = "/src/features/plugins/backend.ts";
      const storePath = "/src/features/plugins/store.ts";
      const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backendPath);
      const { refreshPlugins } = await import(/* @vite-ignore */ storePath);
      const base = createMemoryPluginsBackend();
      const template = (await base.list()).plugins[0]!;
      // The installed skin remains available when closing or switching projects refreshes plugins.
      setPluginsBackend({
        ...base,
        list: async () => ({
          plugins: [{ ...template, id, status: "active", hasCode: false, enabled: true }],
          activeTheme: null,
          ui: [
            {
              pluginId: id,
              point: "progressBar",
              key: "probe",
              decl: { id: "probe", web: "web/index.html", width: 120, height: 20, surfaces },
            },
          ],
        }),
        webPageUrl: async () => path,
      });
      await refreshPlugins();
    },
    { id: PROBE_ID, path: PROBE_PATH, surfaces },
  );
}

async function stubLocalOpen(page: Page, trusted: boolean) {
  await page.evaluate(
    ({ root, trusted }) => {
      const entry = (name: string, kind: string) => ({
        name,
        path: `${root}/${name}`,
        kind,
        size: 0,
        mtimeMs: null,
        ignored: false,
        excluded: false,
      });
      const h = window.__ipc.handlers;
      h.close_project = () => null;
      h.app_info = () => ({ version: "1.0.0", platform: "macos", configDir: "/Users/dev/.openidea", wayland: false });
      h.recent_projects = () => [{ path: root, name: "billing", openedAtMs: 1, branch: "main" }];
      h.project_trust_status = (args) => ({ root: args.path, trusted, decided: trusted });
      h.project_trust_set = (args) => {
        trusted = Boolean(args.trusted);
        return null;
      };
      const project = (path: string) => ({
        trusted: true,
        root: path,
        name: path.split("/").pop(),
        isGit: false,
        settings: {},
      });
      h.window_open_project = () => ({ kind: "current" });
      h.project_current = () => project("/dev/acme-api");
      h.open_project = ({ path }) =>
        new Promise((resolve, reject) => {
          window.__finishOpenProject = (fail) => {
            if (fail) reject({ kind: "internal", message: "Could not read the project" });
            else resolve(project(String(path)));
          };
        });
      h.fs_read_dir = ({ path }) => (path === root ? [entry("package.json", "file")] : []);
    },
    { root: BILLING, trusted },
  );
}

async function stubDesktopLaunch(page: Page, launch: Launch) {
  await stubDesktopAtStartup(
    page,
    "project-1",
    ({ root, launch, snapshot, path }) => {
      // Use the HTTP origin spelling of the custom plugin scheme so Chromium can serve it.
      Object.defineProperty(navigator, "userAgent", {
        value: navigator.userAgent.replace(/Macintosh[^)]*/, "Windows NT 10.0; Win64; x64"),
      });
      const ipc = window.__ipc;
      const h = ipc.handlers;
      const trusted = launch !== "restricted";
      const unavailable = (message: string) => ({ kind: "unavailable", message, detail: null });
      let pendingLaunch = launch === "blank" ? null : { project: root };
      const project = { trusted, root, name: "billing", isGit: false, settings: {} };
      let current: typeof project | null = null;
      if (launch !== "probe unavailable") {
        h.window_has_trusted_project_launch = () => trusted && pendingLaunch !== null;
      }
      h.window_take_launch = () => {
        const pending = pendingLaunch;
        pendingLaunch = null;
        return pending;
      };
      h.window_complete_launch = () => null;
      h.project_trust_status = ({ path }) => ({ root: path, trusted, decided: true });
      h.project_current = () => current;
      h.settings_get = () => ({});
      h.menu_configure = () => null;
      h.menu_refresh = () => null;
      h.recent_projects = () => [];
      h.open_project = () =>
        new Promise((resolve) => {
          window.__finishOpenProject = () => resolve((current = project));
        });
      h.fs_read_dir = ({ path }) =>
        path === root
          ? [{ name: "package.json", path: `${root}/package.json`, kind: "file", size: 0, mtimeMs: null }]
          : [];

      let channel: unknown;
      h.plugin_subscribe = async ({ onEvent }) => {
        if (launch === "trusted") {
          await new Promise<void>((resolve) => {
            window.addEventListener("test-plugin-subscribe-ack", () => resolve(), { once: true });
          });
        }
        channel = onEvent;
      };
      h.plugin_list = () => (current?.trusted === false ? { plugins: [], ui: [], activeTheme: null } : snapshot);
      h.plugin_web_page = () => {
        if (launch === "page unavailable") throw unavailable("Probe page is unavailable");
        return { path };
      };
      h.plugin_view_event = ({ pluginId, view, event }) => {
        if (!channel) throw unavailable("Plugin subscription is not ready");
        ipc.send(channel, {
          type: "viewMessage",
          pluginId,
          view,
          message: `reply: ${(event as { text: string }).text}`,
        });
        return null;
      };
    },
    { root: BILLING, launch, snapshot: DESKTOP_SNAPSHOT, path: DESKTOP_PROBE_PATH },
  );
}

async function serveDesktopProbe(page: Page, waitForFrame?: Promise<void>) {
  const fixture = await readFile("crates/ide-plugin/tests/fixtures/progress-bar/web/index.html", "utf8");
  const bridge = (await readFile("src/features/plugins/views/frame-bridge.js", "utf8")).trim().replace(/;$/, "");
  const body = fixture
    .replace("<body>", `<body><script>(${bridge})(null);</script>`)
    .replace(
      "openidea.progress.onChange(render);",
      "const actor = new Promise((resolve) => openidea.onMessage((text) => {\n" +
        "  document.body.dataset.reply = text; resolve();\n" +
        "}));\n" +
        'openidea.postMessage("progress probe loaded");\n' +
        "openidea.progress.onChange(render);",
    )
    .replace("return openidea.progress.ready();", "return actor.then(() => openidea.progress.ready());");
  await page.route(DESKTOP_PROBE_URL, async (route) => {
    await waitForFrame;
    await route.fulfill({ contentType: "text/html", body });
  });
}

async function holdWorkbench(page: Page) {
  const { promise, resolve: release } = Promise.withResolvers<void>();
  const { promise: requested, resolve: markRequested } = Promise.withResolvers<void>();
  await page.route("**/src/workbenchBoot.ts*", async (route) => {
    markRequested();
    await promise;
    await route.continue();
  });
  return { release, requested };
}

async function closeToWelcome(page: Page) {
  await doubleShift(page);
  const search = page.getByRole("dialog", { name: "Search Everywhere" });
  await search.getByRole("combobox").fill("Close Project");
  await expect(search.getByRole("option", { name: /^Close Project/ }).first()).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tree", { name: "Project" })).toBeHidden();
  await expect.poll(() => ipcCalls(page, "close_project")).toHaveLength(1);
}

function openingProgress(page: Page) {
  return page.locator("[data-project-opening]").getByRole("status", { name: "Opening billing…" });
}

function probeFill(page: Page) {
  return openingProgress(page).locator(FRAME).contentFrame().locator("#fill");
}

test("a recent project from Welcome uses the opening skin only after trust and until it opens", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await stubLocalOpen(page, false);
  const { promise: frameReady, resolve: serveFrame } = Promise.withResolvers<void>();
  await installProgressProbe(page, ["project-opening"], frameReady);
  await closeToWelcome(page);

  const recent = page.getByRole("region", { name: "Projects" }).getByRole("option", { name: /^billing/ });
  await expect(recent).toBeVisible();
  await expect(page.locator(FRAME)).toHaveCount(0);
  await recent.click();

  const trust = page.getByRole("dialog", { name: "Trust and Open Project?" });
  await expect(trust).toBeVisible();
  expect(await ipcCalls(page, "open_project")).toHaveLength(0);
  await expect(page.locator(FRAME)).toHaveCount(0);
  await trust.getByRole("button", { name: "Trust Project" }).click();
  await expect(trust).toBeHidden();
  expect(await ipcCalls(page, "project_trust_set")).toEqual([{ path: BILLING, trusted: true, folder: false }]);
  await expect.poll(() => ipcCalls(page, "open_project")).toEqual([{ path: BILLING }]);

  const opening = openingProgress(page);
  const bar = opening.getByRole("progressbar", { name: "Opening billing…" });
  try {
    const frame = opening.locator(FRAME);
    await expect(frame).toBeAttached();
    await expect(frame.locator("..")).toHaveAttribute("aria-hidden", "true");
    await expect(bar).toBeVisible();
    await expect(bar.locator(FRAME)).toHaveCount(0);
  } finally {
    serveFrame();
  }
  await expect(bar.locator(FRAME)).toBeVisible();
  await expect(bar).not.toHaveAttribute("aria-valuenow");
  await expect(probeFill(page)).toHaveAttribute("style", "width: 100%;");

  await page.evaluate(() => window.__finishOpenProject());
  await expect(opening).toHaveCount(0);
  await expect(page.locator(FRAME)).toHaveCount(0);
  const tree = page.getByRole("tree", { name: "Project" });
  await expect(tree.getByRole("treeitem", { name: /^billing/ })).toBeVisible();
  await expect(tree.getByRole("treeitem", { name: "package.json" })).toBeVisible();
});

test("a default status-bar skin stays out of the native same-window opening bar and returns after failure", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await stubLocalOpen(page, true);
  await installProgressProbe(page);
  await page.evaluate(async () => {
    const tasksModule = "/src/workbench/tasks.ts";
    const { upsertTask } = await import(/* @vite-ignore */ tasksModule);
    upsertTask({ id: "progress-probe", title: "Indexing", message: null, fraction: 0.42, done: false });
  });

  const status = page.getByRole("button", { name: "Background tasks: Indexing" });
  await expect(status.getByRole("progressbar", { name: "Indexing" }).locator(FRAME)).toBeVisible();
  await page.getByRole("button", { name: "acme-api", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Projects" })
    .getByRole("option", { name: /^billing/ })
    .click();
  const chooser = page.getByRole("dialog", { name: "Open Project", exact: true });
  await chooser.getByRole("button", { name: "This Window" }).click();
  await expect.poll(() => ipcCalls(page, "open_project")).toEqual([{ path: BILLING }]);

  const opening = openingProgress(page);
  const bar = opening.getByRole("progressbar", { name: "Opening billing…" });
  await expect(bar).toBeVisible();
  await expect(bar).not.toHaveAttribute("aria-valuenow");
  // The opening bar has no eligible skin, and the one under the covering view is unmounted.
  await expect(page.locator(FRAME)).toHaveCount(0);

  await page.evaluate(() => window.__finishOpenProject(true));
  await expect(opening).toHaveCount(0);
  await expect(page.getByRole("treeitem", { name: /^acme-api/ })).toBeVisible();
  await expect(status.getByRole("progressbar", { name: "Indexing" }).locator(FRAME)).toBeVisible();
});

test("a new project window skins both the startup splash and the slow project open", async ({ workbench: page }) => {
  await stubDesktop(page);
  await stubLocalOpen(page, true);
  await page.evaluate(() => {
    window.__ipc.handlers.window_open_project = () => ({ kind: "opened", label: "project-1" });
  });
  await page.getByRole("button", { name: "acme-api", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Projects" })
    .getByRole("option", { name: /^billing/ })
    .click();
  await page
    .getByRole("dialog", { name: "Open Project", exact: true })
    .getByRole("button", { name: "New Window" })
    .click();
  await expect
    .poll(() => ipcCalls(page, "window_open_project"))
    .toEqual([{ path: BILLING, newWindow: true, files: [], inTab: false }]);
  expect(await ipcCalls(page, "open_project")).toEqual([]);
  await expect(page.locator("[data-project-opening]")).toHaveCount(0);

  // Native window creation is stubbed; the child boots via the real HTML/module entry point.
  const child = await page.context().newPage();
  const errors: string[] = [];
  child.on("pageerror", (error) => errors.push(error.message));
  await stubDesktopLaunch(child, "trusted");
  const workbench = await holdWorkbench(child);
  const { promise: waitForFrame, resolve: releaseFrame } = Promise.withResolvers<void>();
  await serveDesktopProbe(child, waitForFrame);
  const splash = child.locator("#splash");
  const native = splash.locator(".splash-bar");
  const frame = splash.locator(FRAME);
  const contents = frame.contentFrame();
  try {
    await child.goto("/", { waitUntil: "commit" });
    await workbench.requested;
    await expect.poll(() => ipcCalls(child, "window_has_trusted_project_launch")).toEqual([{}]);
    await expect.poll(() => ipcCalls(child, "plugin_subscribe")).toHaveLength(1);
    await expect(frame).toHaveAttribute("src", DESKTOP_PROBE_URL);
    expect(await ipcCalls(child, "plugin_list")).not.toHaveLength(0);
    expect(await ipcCalls(child, "plugin_web_page")).toEqual([{ pluginId: PROBE_ID, view: "probe" }]);
    await expect(native).toBeVisible();
    await expect(frame.locator("..")).toHaveAttribute("data-ready", "false");
    await expect(frame.locator("..")).toHaveCSS("opacity", "0");

    releaseFrame();
    await expect(contents.locator("#fill")).toHaveAttribute("style", "width: 100%;");
    await expect(splash.locator(".splash-progress")).not.toHaveAttribute("data-skin-ready", "");
    await expect(native).toBeVisible();
    expect(await ipcCalls(child, "plugin_view_event")).toEqual([]);
    await child.evaluate(() => window.dispatchEvent(new Event("test-plugin-subscribe-ack")));
    await expect(contents.locator("body")).toHaveAttribute("data-reply", "reply: progress probe loaded");
    await expect(splash.locator(".splash-progress")).toHaveAttribute("data-skin-ready", "");
    await expect(frame).toBeVisible();
    await expect(native).toBeHidden();
    expect(await ipcCalls(child, "plugin_view_event")).toEqual([
      {
        pluginId: PROBE_ID,
        view: "probe",
        event: { kind: "message", text: "progress probe loaded" },
        doc: null,
        editor: null,
      },
    ]);
    await expect(child.locator("#root")).toBeEmpty();
    expect(await ipcCalls(child, "window_take_launch")).toEqual([]);
    expect(await ipcCalls(child, "open_project")).toEqual([]);
  } finally {
    releaseFrame();
    workbench.release();
  }

  await expect.poll(() => ipcCalls(child, "open_project")).toEqual([{ path: BILLING }]);
  await expect(splash).toHaveCount(0);
  const opening = openingProgress(child);
  const bar = opening.getByRole("progressbar", { name: "Opening billing…" });
  await expect(bar.locator(FRAME)).toBeVisible();
  await expect(bar).not.toHaveAttribute("aria-valuenow");
  await expect(probeFill(child)).toHaveAttribute("style", "width: 100%;");
  expect(await ipcCalls(child, "window_complete_launch")).toEqual([]);

  await child.evaluate(() => window.__finishOpenProject());
  await expect.poll(() => ipcCalls(child, "window_complete_launch")).toHaveLength(1);
  await expect(opening).toHaveCount(0);
  await expect(child.locator(FRAME)).toHaveCount(0);
  await expect(child.getByRole("treeitem", { name: /^billing/ })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /^acme-api/ })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const launch of ["restricted", "blank", "probe unavailable", "page unavailable"] as const) {
  test(`native startup keeps its fallback when the launch is ${launch}`, async ({ page }) => {
    await stubDesktopLaunch(page, launch);
    const workbench = await holdWorkbench(page);
    await serveDesktopProbe(page);
    const splash = page.locator("#splash");
    try {
      await page.goto("/", { waitUntil: "commit" });
      await workbench.requested;
      await expect.poll(() => ipcCalls(page, "window_has_trusted_project_launch")).toEqual([{}]);
      if (launch === "page unavailable") {
        await expect.poll(() => ipcCalls(page, "plugin_web_page")).not.toHaveLength(0);
      } else {
        expect(await ipcCalls(page, "plugin_subscribe")).toEqual([]);
        expect(await ipcCalls(page, "plugin_list")).toEqual([]);
      }
      await expect(splash.getByRole("progressbar", { name: "Loading" })).toBeVisible();
      await expect(splash.locator(FRAME)).toHaveCount(0);
      await expect(page.locator("#root")).toBeEmpty();
    } finally {
      workbench.release();
    }

    if (launch === "blank") {
      await expect(page.getByRole("region", { name: "Projects" })).toBeVisible();
      await expect(splash).toHaveCount(0);
      expect(await ipcCalls(page, "open_project")).toEqual([]);
    } else {
      await expect.poll(() => ipcCalls(page, "open_project")).toEqual([{ path: BILLING }]);
      if (launch === "probe unavailable") {
        await expect(splash).toHaveCount(0);
        await expect(probeFill(page)).toHaveAttribute("style", "width: 100%;");
      } else {
        await expect(openingProgress(page).getByRole("progressbar", { name: "Opening billing…" })).toBeVisible();
        await expect(page.locator(FRAME)).toHaveCount(0);
      }
      await page.evaluate(() => window.__finishOpenProject());
      await expect.poll(() => ipcCalls(page, "window_complete_launch")).toHaveLength(1);
      await expect(page.getByRole("treeitem", { name: /^billing/ })).toBeVisible();
      await expect(splash).toHaveCount(0);
      if (launch === "restricted") {
        await expect(page.getByText("Restricted Mode: project commands and tools are disabled.")).toBeVisible();
      }
    }
    await expect(page.locator(FRAME)).toHaveCount(0);
  });
}

test("a recent remote project's progress channel updates the opening skin and Cancel removes it", async ({
  workbench: page,
}) => {
  const path = "/home/dev/billing";
  const target = { kind: "ssh", config: "devbox" } as const;
  await stubDesktop(page);
  await page.evaluate(
    ({ path, target }) => {
      localStorage.setItem(
        "openidea.remote.recent",
        JSON.stringify([{ target, path, name: "billing", host: "dev@devbox", openedAtMs: 1 }]),
      );
      const ipc = window.__ipc;
      ipc.handlers.close_project = () => null;
      ipc.handlers.recent_projects = () => [];
      ipc.handlers.window_open_remote = () => ({ kind: "current" });
      ipc.handlers.remote_connect = ({ onProgress }) =>
        new Promise((_resolve, reject) => {
          window.__sendRemoteOpenProgress = (progress) => ipc.send(onProgress, progress);
          ipc.handlers.remote_disconnect = () => {
            reject({ kind: "cancelled", message: "Remote connection cancelled" });
            return null;
          };
        });
    },
    { path, target },
  );
  await installProgressProbe(page, ["project-opening"]);
  await closeToWelcome(page);

  const recent = page.getByRole("region", { name: "Projects" }).getByRole("option", { name: /^billing/ });
  await recent.click();
  await expect
    .poll(async () => (await ipcCalls(page, "remote_connect")).map(({ path, target }) => ({ path, target })))
    .toEqual([{ path, target }]);

  const opening = openingProgress(page);
  const bar = opening.getByRole("progressbar");
  await expect(bar.locator(FRAME)).toBeVisible();
  await expect(bar).toHaveAccessibleName("Connecting to the host…");
  await expect(bar).not.toHaveAttribute("aria-valuenow");
  await expect(probeFill(page)).toHaveAttribute("style", "width: 100%;");
  await expect(opening.getByText(`SSH: dev@devbox — ${path}`, { exact: true })).toBeVisible();

  await page.evaluate(() => window.__sendRemoteOpenProgress({ stage: "uploading", fraction: 0.68 }));
  const stage = "Installing the IDE backend on the host… 68%";
  await expect(opening.getByText(stage, { exact: true })).toBeVisible();
  await expect(bar).toHaveAccessibleName(stage);
  await expect(bar).toHaveAttribute("aria-valuenow", "68");
  await expect(probeFill(page)).toHaveAttribute("style", "width: 68%;");

  await opening.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => ipcCalls(page, "remote_disconnect")).toHaveLength(1);
  await expect(opening).toHaveCount(0);
  await expect(page.locator(FRAME)).toHaveCount(0);
  await expect(recent).toBeVisible();
});
