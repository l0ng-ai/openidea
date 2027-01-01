import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("an external pom change syncs in the background even if Maven reports errors", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const maven = { syncedAt: 1, stale: true, syncError: null, projects: [], profiles: [] };
    const h = window.__ipc.handlers;
    h.run_configs = () => [];
    h.build_model = () => ({ maven, gradle: [] });
    h.build_sync = () => ({
      maven: { ...maven, stale: false, syncError: "Cannot resolve dependency" },
      gradle: [],
    });
    const ipc = "/src/platform/ipc.ts";
    const { emitLocalIdeEvent } = await import(/* @vite-ignore */ ipc);
    // A checkout or cherry-pick rewrites the file outside the editor.
    emitLocalIdeEvent({ type: "fsChanged", modified: ["/dev/acme-api/pom.xml"], created: [], removed: [] });
  });
  await expect(page.getByText("Maven sync finished with errors").first()).toBeVisible();
  expect(await ipcCalls(page, "build_sync")).toHaveLength(1);
  expect(await ipcCalls(page, "build_run")).toHaveLength(0);
  await expect(page.getByRole("region", { name: "Build", exact: true })).toBeHidden();
});
