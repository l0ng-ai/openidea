import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test("Plugin management keeps the selected details reachable when Settings narrows", async ({ workbench: page }) => {
  const name = "ReconciliationTimelineInspectorEnterprise";
  const notes = "SettlementTimeline".repeat(18);
  await page.evaluate(
    async ({ name, notes }) => {
      const path = "/src/features/plugins/backend.ts";
      const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ path);
      const { plugins } = await createMemoryPluginsBackend().list();
      const longPlugin = { ...plugins[0], id: "settlement-inspector", name, changeNotes: notes };
      setPluginsBackend(createMemoryPluginsBackend([longPlugin, ...plugins.slice(1)]));
    },
    { name, notes },
  );

  await page.setViewportSize({ width: 1080, height: 760 });
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("treeitem", { name: "Plugins", exact: true }).click();
  await settings.getByRole("tab", { name: "Installed", exact: true }).click();

  const filter = settings.getByRole("textbox", { name: "Filter plugins" });
  const list = settings.getByRole("list", { name: "Installed plugins" });
  const details = settings.getByLabel(`${name} details`);
  const heading = details.getByRole("heading", { name, exact: true });
  await expect(heading).toBeVisible();

  const filterBox = (await filter.boundingBox())!;
  const headingBox = (await heading.boundingBox())!;
  expect(headingBox.x).toBeGreaterThan(filterBox.x + filterBox.width);

  await page.setViewportSize({ width: 520, height: 760 });
  const body = settings.locator("[class*='pageBody']");
  await expect.poll(() => body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const divider = settings.getByRole("separator", { name: "Resize plugin panes" });
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  const sources = settings.getByRole("tablist", { name: "Plugin sources" });
  await expect(sources.getByRole("tab", { name: "Marketplace" })).toBeVisible();
  await expect(sources.getByRole("tab", { name: "Installed" })).toBeVisible();
  expect(await sources.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

  const before = (await divider.boundingBox())!.y;
  await divider.focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await divider.boundingBox())!.y).toBeGreaterThan(before);
  await expect(details.getByRole("button", { name: "Disable", exact: true })).toBeVisible();

  await details.getByRole("tab", { name: "What's New" }).click();
  await expect(details.getByText(notes, { exact: true })).toBeVisible();
  expect(await details.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

  await filter.click();
  await expect(filter).toBeFocused();
  await filter.pressSequentially("Harbor");
  await list.getByRole("button", { name: /Harbor Night Theme/ }).click();
  await expect(settings.getByRole("heading", { name: "Harbor Night Theme", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1080, height: 760 });
  await expect(divider).toHaveAttribute("aria-orientation", "vertical");
  await expect(filter).toHaveValue("Harbor");
  await expect(settings.getByRole("heading", { name: "Harbor Night Theme", exact: true })).toBeVisible();
});

async function openPluginSecrets(page: Page, saveError?: string) {
  const label = "Personal access token for merge requests";
  await page.evaluate(
    async ({ label, saveError }) => {
      const path = "/src/features/plugins/backend.ts";
      const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ path);
      const backend = createMemoryPluginsBackend();
      const { plugins } = await backend.list();
      const pluginId = "review";
      const plugin = { ...plugins[0], id: pluginId, name: "Review", contributions: [{ point: "secrets", label }] };
      const ui = [{ pluginId, point: "secrets", key: "token", decl: { name: "token", label } }];
      if (saveError) {
        backend.setSecret = async () => {
          throw new Error(saveError);
        };
      }
      setPluginsBackend({ ...backend, list: async () => ({ plugins: [plugin], activeTheme: null, ui }) });
    },
    { label, saveError },
  );
  await page.setViewportSize({ width: 960, height: 760 });
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("treeitem", { name: "Plugins", exact: true }).click();
  await settings.getByRole("tab", { name: "Installed", exact: true }).click();
  const secrets = settings.getByRole("list", { name: "Secrets" });
  const input = secrets.getByLabel(`Value of ${label}`);
  return { secrets, input, label };
}

test("plugin secrets keep their labels, status and actions visible in narrow details", async ({ workbench: page }) => {
  const { secrets, input, label } = await openPluginSecrets(page);
  await input.fill("fixture");
  await input.press("Enter");
  await expect(secrets.getByText("Stored")).toBeVisible();
  const save = secrets.getByRole("button", { name: "Save" });
  const remove = secrets.getByRole("button", { name: `Remove ${label}` });
  await expect(save).toBeVisible();
  await expect(remove).toBeVisible();
  await expect(input).toHaveValue("");
  const fields = [secrets, secrets.getByText(label, { exact: true }), secrets.getByText("Stored")];
  await Promise.all(
    fields.map(async (item) => {
      await expect(item).toBeVisible();
      expect(await item.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(
        true,
      );
    }),
  );

  // At minimum window width the stored state needs space for both actions and a replacement value.
  await page.setViewportSize({ width: 400, height: 760 });
  await expect.poll(async () => (await secrets.boundingBox())!.width).toBeLessThan(210);
  await input.fill("replacement");
  const field = (await input.boundingBox())!;
  const saveBox = (await save.boundingBox())!;
  const removeBox = (await remove.boundingBox())!;
  expect(saveBox.y).toBeGreaterThanOrEqual(field.y + field.height);
  expect(removeBox.y).toBeCloseTo(saveBox.y, 0);
  expect(await secrets.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await remove.click();
  await expect(secrets.getByText("Not set")).toBeVisible();
  await expect(input).toHaveValue("");
});

test("a long secret save error wraps below the controls without clipping", async ({ workbench: page }) => {
  const message = "Could not save the secret because the system keychain is locked. Unlock it and try again.";
  const { secrets, input } = await openPluginSecrets(page, message);
  const save = secrets.getByRole("button", { name: "Save" });
  await input.fill("fixture");
  await save.click();

  const error = secrets.getByRole("alert");
  await expect(error).toHaveText(message);
  await expect(input).toHaveValue("fixture");
  await expect(save).toBeEnabled();
  const field = (await input.boundingBox())!;
  const button = (await save.boundingBox())!;
  const box = (await error.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(Math.max(field.y + field.height, button.y + button.height));
  expect(box.x).toBeCloseTo(field.x, 0);
  expect(box.x + box.width).toBeCloseTo(button.x + button.width, 0);

  const layout = await error.evaluate((el) => {
    const text = document.createRange();
    text.selectNodeContents(el);
    return {
      lines: text.getClientRects().length,
      clipped: el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight,
    };
  });
  expect(layout.lines).toBeGreaterThan(1);
  expect(layout.clipped).toBe(false);
});

test("Marketplace sorts the visible plugins without losing the selected details", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const path = "/src/features/plugins/backend.ts";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ path);
    const entry = (name: string, downloads: number, updatedAt?: number) => ({
      id: "sample." + name.toLowerCase(),
      name,
      downloads,
      updatedAt,
      version: "1.0.0",
      description: "",
      authors: [],
      publisher: "sample",
      download: "example.oiplugin",
      digest: "x",
      capabilities: [],
      engine: "^1.0",
      categories: [name === "Charlie" ? "tools" : "themes"],
      icon: null,
      installed: null,
      compatible: true,
      publisherName: null,
    });
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      marketUrl: async () => "https://example.test/index.json",
      market: async () => [
        { ...entry("Alpha", 20, 100), rating: { average: 4.8, count: 6 } },
        entry("Bravo", 10, 200),
        { ...entry("Charlie", 30), rating: { average: 4.2, count: 12 } },
      ],
    });
  });
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("treeitem", { name: "Plugins", exact: true }).click();
  const rows = settings.getByRole("listitem").getByRole("button", { name: /^(Alpha|Bravo|Charlie)/ });
  await expect(rows.first()).toContainText("Charlie");
  await rows.filter({ hasText: "Alpha" }).click();
  const sort = settings.getByRole("button", { name: "Sort By" });
  await sort.focus();
  await page.keyboard.press("Enter");
  const updated = page.getByRole("menuitemcheckbox", { name: "Updated", exact: true });
  await expect(updated).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(updated).toHaveCount(0);
  await settings.getByRole("button", { name: /All Plugins/ }).click();
  await expect(rows).toHaveCount(0);
  await sort.click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Newly Published" })).toBeDisabled();
  await updated.click();
  await expect(rows).toHaveText([/Bravo/, /Alpha/, /Charlie/]);
  await expect(settings.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 520, height: 760 });
  await sort.click();
  await expect(updated).toHaveAttribute("aria-checked", "true");
  const body = settings.locator("[class*='pageBody']");
  expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const rating = page.getByRole("menuitemcheckbox", { name: "Rating", exact: true });
  await rating.click();
  await expect(rows).toHaveText([/Alpha/, /Charlie/, /Bravo/]);
  await expect(settings.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await sort.click();
  await expect(rating).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemcheckbox", { name: "Name", exact: true }).click();
  await expect(rows).toHaveText([/Alpha/, /Bravo/, /Charlie/]);
  const filter = settings.getByRole("textbox", { name: "Filter plugins" });
  await filter.fill("ha");
  await expect(rows).toHaveText([/Alpha/, /Charlie/]);
  await filter.clear();
  await settings.getByRole("button", { name: "Category" }).click();
  await page.getByRole("option", { name: /Themes/ }).click();
  await expect(rows).toHaveText([/Alpha/, /Bravo/]);
  await sort.click();
  await updated.click();
  await expect(rows).toHaveText([/Bravo/, /Alpha/]);
  await sort.click();
  await page.getByRole("menuitemcheckbox", { name: "Relevance" }).click();
  await expect(rows).toHaveText([/Alpha/, /Bravo/]);
  await settings.getByRole("tab", { name: "Installed", exact: true }).click();
  await expect(sort).toHaveCount(0);
});
