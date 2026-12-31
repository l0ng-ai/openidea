import { expect, stubDesktop, test } from "./fixtures";

test("table menu contributions preserve selected table identities", async ({ workbench: page }, info) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase } = await import(storePath);
    const { toolWindowService } = await import(contributionsPath);
    useDatabase.setState({
      sources: [{ id: "local", name: "Inventory", driver: "sqlite", file: "inventory.sqlite" }],
      loaded: true,
      connected: new Set(["local"]),
      schemas: { local: { status: "ok", value: ["main"] } },
      foldersLoaded: true,
      tables: {
        ["local\u0000main"]: {
          status: "ok",
          value: [
            { name: "users", kind: "table" },
            { name: "orders", kind: "table" },
          ],
        },
      },
    });
    toolWindowService().show("database", true);
  });
  const panel = page.locator('section[aria-label="Database"]');
  const source = panel.getByRole("treeitem").filter({ hasText: "Inventory" });
  await source.locator("[data-tree-toggle]").click();
  const schema = panel.getByRole("treeitem").filter({ hasText: /^main/ });
  if (await schema.count()) await schema.locator("[data-tree-toggle]").click();
  await panel
    .getByRole("treeitem")
    .filter({ hasText: /^tables/ })
    .locator("[data-tree-toggle]")
    .click();
  const users = panel.getByRole("treeitem").filter({ hasText: /^users/ });
  await expect(users).toBeVisible();
  await users.click({ button: "right" });
  await expect(page.getByRole("menu").last()).toBeVisible();
  await page.screenshot({ path: info.outputPath("before.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const projectionPath = "/src/features/plugins/projection.ts";
    const { registerAction } = await import(actionsPath);
    const { syncUiContributions } = await import(projectionPath);
    registerAction({
      id: "plugin.mapper.generate",
      title: "Generate MyBatis mapper",
      run: ({ arg }: { arg?: unknown }) => {
        Object.assign(window, { __tableSelection: arg });
      },
    });
    syncUiContributions(
      [
        {
          pluginId: "mapper",
          point: "menus",
          key: "database.table.context/generate",
          decl: { menu: "database.table.context", command: "generate", when: "databaseObjectKind == table" },
        },
      ],
      [{ id: "mapper", name: "Mapper generator", enabled: true, status: "active", icon: null }],
    );
  });
  await users.click({ button: "right" });
  const generate = page.getByRole("menuitem", { name: "Generate MyBatis mapper" });
  await expect(generate).toBeVisible();
  await page.screenshot({ path: info.outputPath("after.png"), animations: "disabled" });
  await generate.click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __tableSelection?: string }).__tableSelection))
    .toBeTruthy();
  const selection = await page.evaluate(() => (window as unknown as { __tableSelection: string }).__tableSelection);
  expect(JSON.parse(selection)).toEqual({
    tables: [{ sourceId: "local", catalog: null, schema: "main", table: "users", kind: "table", driver: "sqlite" }],
  });
});

test("plugin buttons of a narrow Database toolbar make room for the built-in ones", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const actionsPath = "/src/platform/actions.ts";
    const projectionPath = "/src/features/plugins/projection.ts";
    const { useDatabase } = await import(storePath);
    const { toolWindowService } = await import(contributionsPath);
    const { registerAction } = await import(actionsPath);
    const { syncUiContributions } = await import(projectionPath);
    useDatabase.setState({
      sources: [{ id: "local", name: "Inventory", driver: "sqlite", file: "inventory.sqlite" }],
      loaded: true,
      foldersLoaded: true,
    });
    toolWindowService().show("database", true);
    const commands = ["Migrate", "Validate", "Repair"];
    for (const title of commands)
      registerAction({
        id: `plugin.migrations.${title}`,
        title,
        run: ({ arg }: { arg?: unknown }) => Object.assign(window, { __migration: [title, arg] }),
      });
    syncUiContributions(
      commands.map((command) => ({
        pluginId: "migrations",
        point: "menus",
        key: `database.toolbar/${command}`,
        decl: { menu: "database.toolbar", command },
      })),
      [{ id: "migrations", name: "Migrations", enabled: true, status: "active", icon: null }],
    );
  });
  const bar = page.getByRole("toolbar", { name: "Database actions" });
  const names = () => bar.getByRole("button").evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")));
  const builtin = [
    "New",
    "Data Source Properties…",
    "Refresh",
    "Deactivate",
    "Jump to Query Console…",
    "Edit Data",
    "Go to DDL",
    "Compare Structure…",
  ];
  const resize = (width: number) => bar.evaluate((el, w) => void (el.style.width = `${w}px`), width);

  await resize(360);
  await expect.poll(names).toEqual([...builtin, "Migrate", "Validate", "Repair", "View Options"]);
  await resize(300);
  await expect.poll(names).toEqual([...builtin, "More Actions", "View Options"]);
  await resize(262);
  await expect.poll(names).toEqual([...builtin, "View Options", "More Actions"]);
  const top = async (name: string) => (await bar.getByRole("button", { name, exact: true }).boundingBox())!.y;
  expect(await top("More Actions")).toBeGreaterThan(await top("View Options"));
  expect(await top("View Options")).toBe(await top("New"));

  await bar.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("menuitem", { name: "Validate" }).click();
  expect(await page.evaluate(() => (window as unknown as { __migration: unknown }).__migration)).toEqual([
    "Validate",
    '{"sources":[],"schemas":[],"tables":[],"columns":[]}',
  ]);
});
