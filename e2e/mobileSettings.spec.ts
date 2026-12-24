import { expect, stubDesktop, test, waitForPhoneSheetLayout } from "./fixtures";

test.use({ hasTouch: true, isMobile: true, viewport: { width: 402, height: 874 } });

test("phone Settings gives the Font options and preview a usable height", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "phone");
  const settingsButton = page.getByRole("button", { name: "Settings", exact: true });
  await settingsButton.tap();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const actions = dialog.locator("[data-dialog-titlebar] button");
  await expect(actions).toHaveCount(2);
  await waitForPhoneSheetLayout(page);
  for (const button of await actions.all()) {
    const box = (await button.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
  await dialog.getByRole("treeitem", { name: "Editor", exact: true }).tap();
  const fontItem = dialog.getByRole("treeitem", { name: "Font", exact: true });
  await fontItem.tap();
  const options = dialog.getByRole("region", { name: "Font options" });
  const preview = dialog.getByRole("textbox", { name: "Font preview" });
  await expect(options).toBeVisible();
  await expect(preview).toBeVisible();
  expect((await options.boundingBox())!.height).toBeGreaterThan(140);
  expect((await preview.boundingBox())!.height).toBeGreaterThan(140);
  await expect(options.getByRole("combobox", { name: "Font", exact: true })).toBeInViewport();
  await dialog.getByRole("button", { name: "Settings", exact: true }).tap();
  await expect(fontItem).toBeVisible();
});

test("Android Back closes a settings sub-page before closing the sheet", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("treeitem", { name: "Editor", exact: true }).tap();
  await dialog.getByRole("treeitem", { name: "Font", exact: true }).tap();
  await expect(dialog.getByRole("region", { name: "Font options" })).toBeVisible();
  const back = () =>
    page.evaluate(() => window.dispatchEvent(new Event("openidea:android-back", { cancelable: true })));
  expect(await back()).toBe(false);
  await expect(dialog.getByRole("treeitem", { name: "Font", exact: true })).toBeVisible();
  expect(await back()).toBe(false);
  await expect(dialog).toHaveCount(0);
});

test("phone Coding Agents opens one agent at a time and preserves the search on Back", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("treeitem", { name: "Appearance", exact: true }).tap();
  await stubDesktop(page);
  await page.evaluate(async () => {
    const registry = "/src/features/settings/model/staging.ts";
    Object.assign(window.__ipc.handlers, {
      agent_registry_list: () => ({ agents: [], warning: null }),
      agent_providers: () =>
        ["Claude Code", "Codex"].map((name) => ({
          name,
          id: name.split(" ")[0]!.toLowerCase(),
          command: "test",
          program: "test",
          args: [],
          source: { kind: "builtin" },
          config: [
            {
              id: "model",
              category: "model",
              name: "Model",
              current: "default",
              via: "option",
              values: [
                { value: "default", name: "A long model name in a narrow settings sheet" },
                { value: "other", name: "Other" },
              ],
            },
          ],
          env: {},
          installed: true,
          canDuplicate: true,
          commandEditable: true,
          thoughtLevels: {},
          commands: [],
        })),
    });
    (await import(/* @vite-ignore */ registry)).selectPage("agents.list");
  });
  const search = dialog.getByRole("textbox", { name: "Search agents" });
  const details = dialog.getByRole("region", { name: "Claude Code" });
  const agent = dialog.getByRole("option", { name: "Claude Code" });
  await expect(agent).toBeVisible();
  await expect(details).toHaveCount(0);
  await search.fill("claude");
  await agent.tap();
  await expect(details).toBeInViewport({ ratio: 0.99 });
  await expect(search).toHaveCount(0);
  const model = details.getByRole("button", { name: "Model", exact: true });
  await expect(model).toBeInViewport();
  expect((await model.boundingBox())!.width).toBeGreaterThan(300);
  expect(await details.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.getByRole("button", { name: "Coding Agents", exact: true }).tap();
  await expect(search).toHaveValue("claude");
  await expect(dialog.getByRole("listbox", { name: "Agents" })).toBeFocused();
  await agent.tap();
  await expect(details).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("openidea:android-back", { cancelable: true })));
  await expect(search).toBeVisible();
  await dialog.getByRole("button", { name: "Settings", exact: true }).tap();
  await expect(dialog.getByRole("tree", { name: "Settings pages" })).toBeVisible();
});

test("narrow phone settings pages fit without panning the form sideways", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("treeitem", { name: "Appearance", exact: true }).tap();
  for (const [id, selector] of [
    ["languages.servers", '[aria-label="Languages"]'],
    ["build.deployment", '[aria-label="Deployment servers actions"]'],
    ["build.toolchains", '[aria-label="Toolchain actions"]'],
    ["editor.vim", "table"],
    ["keymap", '[aria-label="Actions"] [role="treeitem"]'],
  ] as const) {
    await page.evaluate(async (id) => {
      const path = "/src/features/settings/model/staging.ts";
      (await import(/* @vite-ignore */ path)).selectPage(id);
    }, id);
    const content = dialog.locator(selector).first();
    await expect(content).toBeVisible();
    const overflow = await content.evaluate((el) => {
      let overflow = 0;
      for (let node = el.parentElement; node && !node.hasAttribute("data-phone-detail"); node = node.parentElement) {
        if (getComputedStyle(node).overflowX === "auto")
          overflow = Math.max(overflow, node.scrollWidth - node.clientWidth);
      }
      return overflow;
    });
    expect.soft(overflow, id).toBeLessThanOrEqual(1);
  }
});

test("Language Servers uses the full phone width for the list and the selected language", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  const search = dialog.getByRole("textbox", { name: "Search settings" });
  await search.fill("lsp");
  await dialog.getByRole("treeitem", { name: "Language Servers", exact: true }).tap();
  const filter = dialog.getByRole("textbox", { name: "Filter languages" });
  await filter.fill("gopls");
  const go = dialog.getByRole("button", { name: /^Go\b/ });
  await expect(go).toBeInViewport();
  expect((await go.boundingBox())!.width).toBeGreaterThan(270);
  await go.tap();
  const tools = dialog.getByLabel("Go tools");
  await expect(tools).toBeInViewport({ ratio: 0.95 });
  expect((await tools.boundingBox())!.width).toBeGreaterThan(270);
  expect(await tools.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.getByRole("button", { name: "Language Servers", exact: true }).tap();
  await expect(filter).toHaveValue("gopls");
  await dialog.getByRole("button", { name: "Settings", exact: true }).tap();
  await expect(search).toHaveValue("lsp");
});

test("a phone theme preview follows the settings draft until cancel", async ({ page }) => {
  await page.goto("/");
  const root = page.locator("html");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  const appearance = dialog.getByRole("treeitem", {
    name: "Appearance",
    exact: true,
  });
  await appearance.tap();
  await dialog.getByRole("button", { name: "Theme", exact: true }).tap();
  await page.getByRole("option", { name: "Islands Dark", exact: true }).tap();
  await expect(root).toHaveAttribute("data-theme", "dark");
  await dialog.getByRole("button", { name: "Settings", exact: true }).tap();
  await expect(appearance).toBeVisible();
  await appearance.tap();
  await expect(dialog.getByRole("button", { name: "Theme", exact: true })).toContainText("Islands Dark");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await dialog.getByRole("button", { name: "Settings", exact: true }).tap();
  await dialog.locator("[data-dialog-titlebar] button").first().tap();
  await expect(dialog).toHaveCount(0);
  await expect(root).toHaveAttribute("data-theme", "light");
});

test.describe("Android mobile zoom", () => {
  test.use({
    screen: { width: 402, height: 874 },
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
  });

  test("mobile Zoom previews live, keeps viewport and Android safe area intact, and saves only on this device", async ({
    page,
  }) => {
    await page.goto("/");
    const settingsButton = page.getByRole("button", { name: "Settings", exact: true });
    await expect(settingsButton).toBeVisible();
    await stubDesktop(page);
    await page.evaluate(async () => {
      const choosePath = "/src/platform/choosePath.ts";
      const viewport = "/src/phone/viewport.ts";
      (await import(/* @vite-ignore */ choosePath)).setCommandsRunElsewhere(true);
      (await import(/* @vite-ignore */ viewport)).installPhoneViewport();
      document.documentElement.style.setProperty("--android-safe-top", "28px");
    });

    const root = page.locator("html");
    await settingsButton.tap();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("treeitem", { name: "Appearance", exact: true }).tap();
    await expect(dialog.getByText("Applies to this device only.")).toBeVisible();

    await dialog.getByRole("button", { name: "Zoom", exact: true }).tap();
    await page.getByRole("option", { name: "125%", exact: true }).tap();

    // Live preview applies CSS zoom without overflowing the 874px viewport height or inflating safe-area-top.
    const zoomed = await root.evaluate((el) => {
      const probe = document.createElement("div");
      probe.style.paddingTop = "var(--safe-area-top)";
      document.body.append(probe);
      const visualSafeTop = Math.round(probe.getBoundingClientRect().height);
      probe.remove();
      return {
        zoom: el.style.zoom,
        height: el.style.height,
        rectHeight: Math.round(el.getBoundingClientRect().height),
        visualSafeTop,
      };
    });
    expect(zoomed).toEqual({ zoom: "1.25", height: "100%", rectHeight: 874, visualSafeTop: 28 });

    // Confirming saves locally without calling desktop settings_set.
    await dialog.getByRole("button", { name: "Settings", exact: true }).tap();
    await dialog.locator("[data-dialog-titlebar] button").nth(1).tap();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("openidea.phone.zoom.v1"))).toBe("125");
    expect(await page.evaluate(() => window.__ipc.calls.filter((c) => c.cmd === "settings_set"))).toEqual([]);
  });
});
