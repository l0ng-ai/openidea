import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

async function openLines(page: Page, general: Record<string, unknown>) {
  await page.evaluate(async (general) => {
    const path = "/dev/acme-api/src/Lines.txt";
    const project = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ project);
    const settings = useProject.getState().settings;
    useProject.setState({ settings: { ...settings, editor: { ...settings?.editor, softWrap: false, general } } });
    const backend = "/src/editor/core/backend.ts";
    const text = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
  }, general);
  const content = page.locator(".cm-content").first();
  await expect(content).toContainText("line 1");
  await content.focus();
}

/** Whole lines between the caret's line and the edges of the view, once scrolling is done. */
const linesAround = (page: Page) =>
  page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
    const scroller = document.querySelector<HTMLElement>(".cm-scroller")!;
    const { top } = scroller.getBoundingClientRect();
    const active = scroller.querySelector(".cm-activeLine")!.getBoundingClientRect();
    const lines = (px: number) => Math.floor((px + 1) / active.height);
    return { above: lines(active.top - top), below: lines(top + scroller.clientHeight - active.bottom) };
  });

async function press(page: Page, key: string, times: number) {
  for (let i = 0; i < times; i++) await page.keyboard.press(key);
}

test("the vertical scroll offset keeps lines in view around the caret", async ({ workbench: page }) => {
  await openLines(page, { verticalScrollOffset: 5 });
  await press(page, "ArrowDown", 80);
  expect((await linesAround(page)).below).toBe(5);
  await press(page, "Shift+ArrowUp", 60);
  expect((await linesAround(page)).above).toBe(5);
  // Nothing is left to scroll at the ends of the file.
  await press(page, "ArrowUp", 30);
  expect((await linesAround(page)).above).toBe(0);
});

test("without an offset the caret goes to the edge of the view", async ({ workbench: page }) => {
  await openLines(page, { verticalScrollOffset: 0 });
  await press(page, "ArrowDown", 80);
  expect((await linesAround(page)).below).toBe(0);
});

test("an offset larger than the editor keeps the caret line in the middle", async ({ workbench: page }) => {
  await openLines(page, { verticalScrollOffset: 100 });
  await press(page, "ArrowDown", 80);
  const down = await linesAround(page);
  expect(Math.abs(down.above - down.below)).toBeLessThanOrEqual(1);
  await press(page, "ArrowUp", 10);
  expect(await linesAround(page)).toEqual(down);
});

test("a scroll to a chosen place keeps its own margin", async ({ workbench: page }) => {
  await openLines(page, { verticalScrollOffset: 5 });
  await press(page, "ArrowDown", 80);
  const { below, above } = await linesAround(page);
  await page.evaluate((lines) => {
    const scroller = document.querySelector<HTMLElement>(".cm-scroller")!;
    scroller.scrollTop += lines * scroller.querySelector(".cm-activeLine")!.getBoundingClientRect().height;
  }, above - 2);
  expect((await linesAround(page)).above).toBe(2);
  await page.evaluate(() => {
    const content = document.querySelector(".cm-content") as HTMLElement & { cmTile: { view: never } };
    const view = content.cmTile.view as {
      constructor: { scrollIntoView(pos: number, options: { y: string }): unknown };
      state: { selection: { main: { head: number } } };
      dispatch(spec: { effects: unknown }): void;
    };
    const head = view.state.selection.main.head;
    view.dispatch({ effects: view.constructor.scrollIntoView(head, { y: "nearest" }) });
  });
  expect((await linesAround(page)).above).toBe(2);
  await page.keyboard.press("ArrowRight");
  expect((await linesAround(page)).above).toBe(below);
});

test.describe("in Vim mode", () => {
  test.beforeEach(({ page }) =>
    page.addInitScript(() => localStorage.setItem("openidea.vim.v1", JSON.stringify({ enabled: true, handlers: {} }))),
  );

  test("Ctrl-E and H don't scroll the view back", async ({ workbench: page }) => {
    await openLines(page, { verticalScrollOffset: 5 });
    await expect(page.locator(".cm-vimMode").first()).toBeVisible();
    const scrollTop = () => page.evaluate(() => document.querySelector(".cm-scroller")!.scrollTop);
    await press(page, "Control+e", 30);
    await linesAround(page);
    const scrolled = await scrollTop();
    expect(scrolled).toBeGreaterThan(500);
    await page.keyboard.press("Shift+H");
    await linesAround(page);
    expect(Math.abs((await scrollTop()) - scrolled)).toBeLessThanOrEqual(6);
  });
});

test("Editor › General sets the vertical scroll offset", async ({ workbench: page }) => {
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("textbox", { name: "Search settings" }).fill("Vertical scroll offset");
  await settings.getByRole("treeitem", { name: "General", exact: true }).click();
  const scrolling = settings.getByRole("region", { name: "Scrolling", exact: true });
  const field = scrolling.getByLabel("Vertical scroll offset");
  await expect(field).toHaveValue("0");
  await field.fill("4");
  await field.press("Tab");
  await settings.getByRole("button", { name: "Apply", exact: true }).click();
  const saved = () =>
    page.evaluate(async () => {
      const path = "/src/platform/editorSettings.ts";
      return (await import(/* @vite-ignore */ path)).editorPrefs().general.verticalScrollOffset;
    });
  await expect.poll(saved).toBe(4);
});

test("reopening a file repeatedly keeps the viewport from drifting up", async ({ workbench: page }) => {
  await openLines(page, {});
  await press(page, "ArrowDown", 80);
  const top = () =>
    page
      .locator(".cm-scroller")
      .first()
      .evaluate((el) => el.scrollTop);
  const reopen = async () => {
    await page.keyboard.press("Meta+w");
    await expect(page.locator(".cm-editor")).toHaveCount(0);
    await page.evaluate(async () => {
      const actions = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actions)).executeAction("editor.reopenClosedTab");
    });
    const content = page.locator(".cm-content").first();
    await expect(content).toContainText("line 81");
    await content.focus();
    await expect.poll(top).toBeGreaterThan(0);
    return top();
  };
  // A saved line need not reproduce the original sub-line offset, but a second restore must be stable.
  const restored = await reopen();
  expect(await reopen()).toBe(restored);
});
