import { expect, test } from "./fixtures";

test("Renewing a project executable keeps the global approval separate", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const path = "/src/features/plugins/backend.ts";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ path);
    const { plugins } = await createMemoryPluginsBackend().list();
    const capabilities = [{ id: "process:git", description: "Run Git", risk: "high", optional: true, granted: true }];
    let renewed = false;
    setPluginsBackend({
      ...createMemoryPluginsBackend([{ ...plugins[0], capabilities }]),
      program: async (_id: string, _program: string, scope: string) => {
        const path = scope === "project" ? "/work/tools/git" : "/opt/bin/git";
        return scope === "project" && renewed
          ? { kind: "ready", path }
          : { kind: "changed", path, revision: scope + "-2" };
      },
      reapproveProgram: async (_id: string, program: string, scope: string, revision: string) => {
        renewed = program === "git" && scope === "project" && revision === "project-2";
      },
    });
  });
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("treeitem", { name: "Plugins", exact: true }).click();
  await settings.getByRole("tab", { name: "Installed", exact: true }).click();
  const row = settings.getByRole("list", { name: "Permissions" });
  const scope = row.getByLabel("Executable scope");
  const approve = row.getByRole("button", { name: "Approve new file" });
  await expect(row.getByRole("alert")).toContainText("/opt/bin/git changed");
  await scope.click();
  await page.getByRole("option", { name: "Project", exact: true }).click();
  await expect(row.getByRole("alert")).toContainText("/work/tools/git changed");
  await approve.click();
  await expect(page.getByText(/Allow Hello to run .*work\/tools\/git\?/)).toBeVisible();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(row.getByText("/work/tools/git", { exact: true })).toBeVisible();
  await expect(approve).toHaveCount(0);
  await scope.click();
  await page.getByRole("option", { name: "Global", exact: true }).click();
  await expect(row.getByRole("alert")).toContainText("/opt/bin/git changed");
});
