import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

const FILE = "/dev/acme-api/splits.ts";

async function runEx(page: Page, command: string) {
  await page.keyboard.press(":");
  await expect(page.locator(".cm-vim-panel input")).toBeVisible();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

function activePaneId(page: Page) {
  return page.evaluate(async () => {
    const controllerPath = "/src/editor/core/controller.ts";
    const { useTabs } = await import(controllerPath);
    return useTabs.getState().activePane;
  });
}

function paneOrder(page: Page) {
  return page.evaluate(async () => {
    const controllerPath = "/src/editor/core/controller.ts";
    const tabsPath = "/src/editor/core/model/tabs.ts";
    const { useTabs } = await import(controllerPath);
    const { paneIds } = await import(tabsPath);
    return paneIds(useTabs.getState());
  });
}

test.beforeEach(async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() =>
    localStorage.setItem("openidea.vim.v1", JSON.stringify({ enabled: true, handlers: {} })),
  );
  await page.goto("/");
  await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
  await stubDesktop(page);
  await page.evaluate(async (path) => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    docBackend().files.set(path, "alpha beta gamma\n");
    await editorService().openFile(path);
  }, FILE);
  const editor = page.locator(".cm-editor").first();
  await expect(editor).toHaveAttribute("data-openidea-vim", "true");
  await editor.locator(".cm-content").click();
});

test(":vsp, :sp, <C-w> directional navigation, <C-w>p, <C-w>H, and :only manage editor splits", async ({ page }) => {
  const first = await activePaneId(page);

  await runEx(page, "vsp");
  await expect.poll(() => paneOrder(page)).toHaveLength(2);
  const second = await activePaneId(page);
  expect(second).not.toBe(first);

  await runEx(page, "sp");
  await expect.poll(() => paneOrder(page)).toHaveLength(3);
  const third = await activePaneId(page);
  expect(third).not.toBe(second);

  // Move up from bottom-right to top-right, then left to left pane, then back with <C-w>p.
  await page.keyboard.press("Control+w");
  await page.keyboard.press("k");
  await expect.poll(() => activePaneId(page)).toBe(second);

  await page.keyboard.press("Control+w");
  await page.keyboard.press("h");
  await expect.poll(() => activePaneId(page)).toBe(first);

  await page.keyboard.press("Control+w");
  await page.keyboard.press("p");
  await expect.poll(() => activePaneId(page)).toBe(second);

  // Move active split to the far left with <C-w>H, then keep only it with :only.
  await page.keyboard.press("Control+w");
  await page.keyboard.press("H");
  await expect.poll(async () => (await paneOrder(page))[0]).toBe(second);
  // The moved pane is mounted again and takes the focus a frame later.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  await runEx(page, "only");
  await expect.poll(() => paneOrder(page)).toEqual([second]);
});

test("<C-w> in Insert mode still deletes the previous word", async ({ page }) => {
  await page.keyboard.press("$");
  await page.keyboard.press("a");
  await page.keyboard.press("Control+w");
  await page.keyboard.press("Escape");

  await expect(page.locator(".cm-editor .cm-content").first()).toHaveText("alpha beta ");
  expect(await paneOrder(page)).toHaveLength(1);
});
