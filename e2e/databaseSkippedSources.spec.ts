import { expect, stubDesktop, test } from "./fixtures";

test("a data source of a newer version is named and the others are listed", async ({ workbench: page }, info) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { loadSources } = await import(storePath);
    const { toolWindowService } = await import(contributionsPath);
    Object.assign(window.__ipc.handlers, {
      db_sources: () => [{ id: "pg", name: "Orders", driver: "postgres", host: "localhost" }],
      db_source_folders: () => [],
      db_connected: () => [],
      db_skipped_sources: () => [{ id: "n", name: "Events", driver: "futuredb" }],
    });
    toolWindowService().show("database");
    await loadSources();
  });
  await expect(page.getByText("Orders", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Some data sources were skipped").first()).toBeVisible();
  await expect(page.getByText(/no driver for Events \(futuredb\)/).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("skipped-sources-light.png"), animations: "disabled" });
  await page.evaluate(async () => {
    const themePath = "/src/workbench/theme.ts";
    await (await import(themePath)).setTheme("dark");
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({ path: info.outputPath("skipped-sources-dark.png"), animations: "disabled" });
});
