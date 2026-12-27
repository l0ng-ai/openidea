import type { Page } from "@playwright/test";
import { doubleShift, expect, test, waitForPhoneSheetLayout } from "./fixtures";

async function setToolchainPlugin(page: Page, enabled: boolean) {
  await page.evaluate(async (enabled) => {
    const path = "/src/features/plugins/projection.ts";
    const { syncUiContributions } = await import(path);
    const pluginId = "fixture.kotlin";
    const decl = { id: "toolchain", title: "Kotlin Toolchain" };
    const category = { pluginId, point: "searchCategories", key: decl.id, decl };
    syncUiContributions(enabled ? [category] : [], enabled ? [{ id: pluginId }] : []);
  }, enabled);
}

test("plugin category fits on first open with All selected", async ({ workbench: page }) => {
  await setToolchainPlugin(page, true);
  await doubleShift(page);
  const dialog = page.getByRole("dialog", { name: "Search Everywhere" });
  await expect(dialog).toHaveCSS("width", "700px");
  await expect(dialog).toHaveCSS("transform", "none");
  await page.evaluate(() => document.fonts.ready);
  await expect(dialog.getByRole("tab", { name: "All", exact: true })).toHaveAttribute("aria-selected", "true");
  const plugin = dialog.getByRole("tab", { name: "Kotlin Toolchain" });
  // A click scrolls the tab into view, and even a clipped tab counts as visible.
  const bounds = await plugin.evaluate((el) => {
    const strip = el.parentElement!;
    const { left, right, width } = el.getBoundingClientRect();
    const list = strip.getBoundingClientRect();
    return { left, right, width, stripLeft: list.left, stripRight: list.right, scrollLeft: strip.scrollLeft };
  });
  expect(bounds.scrollLeft).toBe(0);
  expect(bounds.width).toBeGreaterThan(0);
  expect(bounds.left).toBeGreaterThanOrEqual(bounds.stripLeft);
  expect(bounds.right).toBeLessThanOrEqual(bounds.stripRight);
});

test("plugin category stays in view across keyboard selection, resize and withdrawal", async ({ workbench: page }) => {
  await doubleShift(page);
  const dialog = page.getByRole("dialog", { name: "Search Everywhere" });
  const query = dialog.getByRole("combobox");
  const strip = dialog.getByRole("tablist");
  const plugin = strip.getByRole("tab", { name: "Kotlin Toolchain" });
  const all = strip.getByRole("tab", { name: "All", exact: true });
  const preview = dialog.getByRole("button", { name: "Preview", exact: true });
  const wrapped = () =>
    strip.evaluate((el) => el.nextElementSibling!.getBoundingClientRect().top >= el.getBoundingClientRect().bottom);
  await query.fill("kotlin");
  expect(await wrapped()).toBe(false);
  await setToolchainPlugin(page, true);
  await expect(plugin).toBeInViewport({ ratio: 0.99 });
  expect(await wrapped()).toBe(true);
  await page.keyboard.press("Shift+Tab");
  await expect(plugin).toHaveAttribute("aria-selected", "true");
  expect(await wrapped()).toBe(false);
  await page.setViewportSize({ width: 520, height: 720 });
  await expect(plugin).toBeInViewport({ ratio: 0.99 });
  await page.evaluate(() => document.documentElement.style.setProperty("zoom", "1.25"));
  await expect(plugin).toBeInViewport({ ratio: 0.99 });
  expect(await strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await page.keyboard.press("Tab");
  await expect(all).toHaveAttribute("aria-selected", "true");
  await expect(all).toBeInViewport({ ratio: 1 });
  await expect(preview).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Shift+Tab");
  await expect(plugin).toBeInViewport({ ratio: 0.99 });
  await setToolchainPlugin(page, false);
  await expect(plugin).toHaveCount(0);
  await expect(all).toHaveAttribute("aria-selected", "true");
  await expect(all).toBeInViewport({ ratio: 1 });
  await expect(query).toHaveValue("kotlin");
  await expect(query).toBeFocused();
});

test("plugin category and translated toolbar fit across the narrow layout breakpoint", async ({ workbench: page }) => {
  await setToolchainPlugin(page, true);
  await doubleShift(page);
  await page.evaluate(async () => {
    const path = "/src/platform/i18n.ts";
    await (await import(path)).setLocale("es");
  });
  const dialog = page.locator('[role="dialog"]:has(#se-query)');
  await expect(dialog.getByText("Incluir elementos fuera del proyecto")).toBeVisible();
  const strip = dialog.getByRole("tablist");
  const plugin = strip.getByRole("tab", { name: "Kotlin Toolchain" });
  // Account for the backdrop padding and dialog borders on both sides of 680px.
  for (const width of [731, 730, 729, 360, 1024]) {
    await page.setViewportSize({ width, height: 720 });
    if (width > 360) await expect(plugin).toBeInViewport({ ratio: 1 });
    const frames = await strip.evaluate(async (el) => {
      const header = el.parentElement!;
      const tools = el.nextElementSibling!;
      const heights = [];
      for (let i = 0; i < 4; i++) {
        await new Promise(requestAnimationFrame);
        heights.push(header.offsetHeight);
      }
      return {
        heights: [...new Set(heights)],
        fits: header.scrollWidth <= header.clientWidth && tools.scrollWidth <= tools.clientWidth,
      };
    });
    expect(frames.heights).toHaveLength(1);
    expect(frames.fits).toBe(true);
  }
});

test.describe("phone search tabs", () => {
  const portrait = { width: 390, height: 844 };
  test.use({ hasTouch: true, isMobile: true, viewport: portrait });

  test("keep room for the strip and reveal the selected category after rotation", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-form-factor", "phone");
    await page.getByRole("button", { name: "Search Everywhere", exact: true }).tap();
    const dialog = page.getByRole("dialog", { name: "Search Everywhere" });
    const strip = dialog.getByRole("tablist");
    await waitForPhoneSheetLayout(page);
    const all = strip.getByRole("tab", { name: "All", exact: true });
    await expect(all).toBeInViewport({ ratio: 1 });
    await setToolchainPlugin(page, true);
    const plugin = strip.getByRole("tab", { name: "Kotlin Toolchain" });
    await expect(plugin).toBeAttached();
    await expect(all).toBeInViewport({ ratio: 1 });
    const files = strip.getByRole("tab", { name: "Files", exact: true });
    await files.tap();
    await expect(dialog.getByRole("button", { name: "Filter" })).toBeInViewport({ ratio: 1 });
    await expect(files).toBeInViewport({ ratio: 1 });
    await all.tap();
    await page.keyboard.press("Shift+Tab");
    await expect(plugin).toHaveAttribute("aria-selected", "true");
    await expect(plugin).toBeInViewport({ ratio: 0.99 });
    await page.setViewportSize({ width: 844, height: 390 });
    await expect.poll(() => strip.evaluate((el) => el.scrollLeft)).toBe(0);
    await page.setViewportSize(portrait);
    await expect(plugin).toBeInViewport({ ratio: 0.99 });
    expect(await strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  });
});

test("custom search tabs preserve raw queries, activate commands and sources, and withdraw cleanly", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const c = "/src/workbench/contributions.ts";
    const b = "/src/editor/core/backend.ts";
    const { registerSearchCategory } = await import(c);
    (await import(b)).docBackend().files.set("/dev/acme-api/routes.txt", "Users route declaration\n");
    const state = window as unknown as { removeCategory: () => void; searchArgs: unknown[]; selectedArg: unknown };
    state.searchArgs = [];
    state.removeCategory = registerSearchCategory({
      id: "plugin:fixture:requests",
      title: "Requests",
      command: () => ({
        id: "fixture.open",
        title: "Open request",
        run: ({ arg }: { arg?: unknown }) => {
          state.selectedArg = arg;
        },
      }),
      search: async (_request: number, query: string, limit: number) => {
        state.searchArgs.push({ query, limit });
        return {
          hasMore: false,
          items: [
            {
              id: "request",
              title: "GET /users/{id}",
              description: "Open saved request",
              target: { kind: "command", value: { id: "open", arg: query } },
            },
            {
              id: "source",
              title: "Users route",
              description: "UsersController#show",
              target: {
                kind: "location",
                value: {
                  path: "/dev/acme-api/routes.txt",
                  range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
                  uri: null,
                },
              },
            },
          ],
        };
      },
    });
  });
  await doubleShift(page);
  const search = page.getByRole("dialog", { name: "Search Everywhere" });
  const requests = search.getByRole("tab", { name: "Requests", exact: true });
  await requests.click();
  if (process.env.OPENIDEA_SEARCH_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.OPENIDEA_SEARCH_SCREENSHOTS}/after-0.png`, animations: "disabled" });
  await search.getByRole("combobox").fill("/files /users:42");
  await expect(search.getByRole("option", { name: /GET \/users/ })).toBeVisible();
  await expect(requests).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { searchArgs: unknown[] }).searchArgs.at(-1)))
    .toEqual({ query: "/files /users:42", limit: 50 });
  if (process.env.OPENIDEA_SEARCH_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.OPENIDEA_SEARCH_SCREENSHOTS}/after-1.png`, animations: "disabled" });
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { selectedArg: unknown }).selectedArg))
    .toBe("/files /users:42");
  await page.getByRole("button", { name: "Search Everywhere", exact: true }).first().click();
  await search.getByRole("tab", { name: "Requests", exact: true }).click();
  await expect(search.getByRole("option", { name: /Users route/ })).toBeVisible();
  await search.getByRole("combobox").press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(page.locator(".cm-content").filter({ hasText: "Users route declaration" })).toBeVisible();
  if (process.env.OPENIDEA_SEARCH_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.OPENIDEA_SEARCH_SCREENSHOTS}/after-2.png`, animations: "disabled" });
  await page.getByRole("button", { name: "Search Everywhere", exact: true }).first().click();
  await search.getByRole("tab", { name: "Requests", exact: true }).click();
  await page.evaluate(() => (window as unknown as { removeCategory: () => void }).removeCategory());
  await expect(requests).toBeHidden();
  await expect(search.getByRole("tab", { name: "All", exact: true })).toHaveAttribute("aria-selected", "true");
  if (process.env.OPENIDEA_SEARCH_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.OPENIDEA_SEARCH_SCREENSHOTS}/after-3.png`, animations: "disabled" });
});
