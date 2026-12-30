import type { CocosProcess } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, testWindows as test } from "./fixtures";

test("Creator shows its asset roots and opens the native preview picker without plugins", async ({
  workbench: page,
}, testInfo) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const cocosModule = "/src/test/cocos.ts";
    const { cocos } = await import(/* @vite-ignore */ cocosModule);
    const projectModule = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const { project } = useProject.getState();
    const { root } = project;
    const tree = "/src/features/project-tree/store.ts";
    const { useProjectTree } = await import(/* @vite-ignore */ tree);
    const dirs = ["extensions", "library", "assets", "temp"].map((name) => ({
      path: `${root}/${name}`,
      name,
      kind: "dir",
      size: 0,
      mtimeMs: null,
      ignored: false,
      excluded: false,
      hidden: false,
    }));
    window.__ipc.handlers.fs_read_dir = ({ path }) => (path === root ? dirs : []);
    useProjectTree.setState({ listings: new Map([[root, dirs]]) });
    useProject.setState({ project: { ...project, trusted: true, cocos } });
    window.__ipc.handlers.debug_cocos_processes = ({ previewPort }) => {
      if (!previewPort) return [];
      const url = `http://127.0.0.1:${previewPort}/`;
      const target: CocosProcess = {
        pid: 0,
        name: `Cocos Creator Preview (browser) (${project.name})`,
        commandLine: url,
        kind: "cocos",
        adapter: "js-debug",
        host: null,
        port: null,
        cocos: {
          type: "pwa-chrome",
          url,
          urlFilter: url,
          webRoot: root,
          sourceMaps: true,
          skipFiles: [],
          timeout: 20000,
          webSocketDebuggerUrl: null,
        },
      };
      return [target];
    };
    window.__ipc.handlers.run_configs = () => [];
    window.__ipc.handlers.run_templates = () => [];
    const store = "/src/features/run/store.ts";
    await (await import(/* @vite-ignore */ store)).loadConfigs();

    const editorPath = "D:/Creator/3.8.8/CocosCreator.exe";
    const url =
      "packages://scene/static/template/3d-webview.html?url=" +
      encodeURIComponent("D:/Creator/resources/app.asar/builtin/scene/dist/script/3d/preload/web/preview.js");
    const target: CocosProcess = {
      pid: 317,
      name: "Cocos Creator Game View",
      commandLine: root,
      kind: "cocos",
      adapter: "js-debug",
      host: "127.0.0.1",
      port: 9345,
      cocos: {
        type: "pwa-node",
        url,
        urlFilter: url,
        webRoot: root,
        sourceMaps: true,
        skipFiles: [],
        timeout: 20000,
        webSocketDebuggerUrl: "ws://127.0.0.1:9345/devtools/page/71A34F",
      },
    };
    let state = "needsRestart";
    window.__ipc.handlers.debug_cocos_game_view = () => {
      const current = state;
      if (current === "needsRestart") state = "notRunning";
      return {
        state: current,
        editorPath: current === "notRunning" ? null : editorPath,
        target: current === "ready" ? target : null,
      };
    };
    window.__ipc.handlers.debug_start_cocos_game_view = () => {
      state = "ready";
      return { state: "waiting", editorPath, target: null };
    };
  });

  const tree = page.getByRole("tree", { name: "Project" });
  const roots = tree.getByRole("treeitem", { level: 1 });
  await expect(roots).toHaveCount(2);
  await expect(roots.nth(0)).toContainText("assets");
  await expect(roots.nth(1)).toContainText("extensions");
  await expect(page.getByRole("group", { name: "Cocos Creator", exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("creator-tree.png"), animations: "disabled" });

  const chooser = page.locator("[data-run-chooser]");
  const browser = "Cocos Creator Browser Preview";
  const game = "Cocos Creator Game View";
  await expect(chooser).toContainText(browser);
  await chooser.click();
  const option = page.getByRole("option", { name: game });
  await expect(option).toBeVisible();
  await expect(page.getByRole("option", { name: browser })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("creator-modes.png"), animations: "disabled" });
  await option.click();
  await expect(chooser).toContainText(game);
  await page.getByRole("button", { name: `Debug '${game}'`, exact: true }).click();
  const view = page.getByRole("dialog", { name: "Attach to Cocos Creator Game View" });
  await expect(view.getByRole("status")).toContainText("Save your work");
  await expect(view.getByLabel("Local preview port (HTTP)")).toHaveCount(0);
  const refresh = view.getByRole("button", { name: "Refresh" });
  const attach = view.getByRole("button", { name: "Attach" });
  await expect(attach).toBeDisabled();
  expect(await ipcCalls(page, "debug_start_cocos_game_view")).toEqual([]);
  await refresh.click();
  const start = view.getByRole("button", { name: "Start Creator in Debug Mode…" });
  await expect(start).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("creator-start.png"), animations: "disabled" });
  await start.click();
  await expect(view.getByRole("status")).toContainText("start the in-editor preview");
  await expect(attach).toBeEnabled();
  await expect(view.getByRole("status")).toContainText("leaves the preview running");
  await expect(view).toContainText("317");
  expect(await ipcCalls(page, "debug_start_cocos_game_view")).toEqual([
    { executable: "D:/Creator/3.8.8/CocosCreator.exe" },
  ]);
  await page.setViewportSize({ width: 480, height: 460 });
  for (const item of [refresh, attach, view.getByRole("status")]) {
    await expect(item).toBeInViewport({ ratio: 1 });
  }
  await page.screenshot({ path: testInfo.outputPath("creator-ready.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();
  await page.setViewportSize({ width: 1400, height: 900 });
  await chooser.click();
  await page.getByRole("option", { name: browser }).click();
  await page.getByRole("button", { name: `Debug '${browser}'`, exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Attach to Cocos Creator Process" });
  const port = picker.getByLabel("Local preview port (HTTP)");
  await expect(picker.getByRole("button", { name: "Attach" })).toBeDisabled();
  await port.fill("65536");
  await expect(picker.getByRole("button", { name: "Refresh" })).toBeDisabled();
  await port.fill("7456");
  await port.press("Enter");
  await expect(picker.getByText("http://127.0.0.1:7456/", { exact: true })).toBeVisible();
  const launch = picker.getByRole("button", { name: "Launch" });
  await expect(launch).toBeEnabled();
  expect(await ipcCalls(page, "debug_cocos_processes")).toEqual([{ previewPort: null }, { previewPort: 7456 }]);

  for (const theme of ["light", "dark"]) {
    await page.evaluate(async (theme) => {
      const themeModule = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themeModule)).setTheme(theme);
    }, theme);
    await page.setViewportSize(theme === "light" ? { width: 1100, height: 720 } : { width: 480, height: 460 });
    for (const item of [port, picker.getByRole("button", { name: "Refresh" }), launch]) {
      await expect(item).toBeInViewport({ ratio: 1 });
    }
    await page.screenshot({ path: testInfo.outputPath(`creator-${theme}.png`), animations: "disabled" });
  }
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await page.evaluate(async () => {
    const i18n = "/src/platform/i18n.ts";
    await (await import(/* @vite-ignore */ i18n)).setLocale("zh");
    const actions = "/src/platform/actions.ts";
    await (await import(/* @vite-ignore */ actions)).executeAction("debug.attachCocosGameView");
  });
  await expect(chooser).toContainText(/[\u3400-\u9fff]/);
  await expect(chooser).not.toContainText("Game View");
  const localized = page.getByRole("dialog");
  await expect(localized).toContainText("317");
  await expect(localized.getByRole("status")).toHaveText(/[\u3400-\u9fff]/);
  for (const button of await localized.getByRole("button").all()) {
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  await page.screenshot({ path: testInfo.outputPath("creator-ready-zh.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(localized).toBeHidden();
});
