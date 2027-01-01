/**
 * Run icons in a Visual Basic project's `My Project/launchSettings.json`, where `dotnet run` reads
 * its profiles. The host is stubbed at the IPC layer; `crates/ide-run/tests/dotnet_cli.rs` runs the
 * real CLI.
 */
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const SHOTS = process.env.E2E_SHOTS;
const content = JSON.stringify(
  { profiles: { web: { commandName: "Project" }, host: { commandName: "Executable", executablePath: "./Host.exe" } } },
  null,
  2,
);

test("a profile in My Project runs the Visual Basic project's configuration", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async (text) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicePath);
    const path = "/dev/acme-api/Vb App/My Project/launchSettings.json";
    docBackend().files.set(path, text);
    const project = "Vb App/Vb App.vbproj";
    const handlers = window.__ipc.handlers;
    handlers.fs_probe = () => ({ size: text.length, binary: false, tooLarge: false });
    handlers.fs_read_text = ({ path }) => docBackend().files.get(String(path)) ?? "";
    handlers.fs_read_dir = () => [];
    handlers.run_configs = () =>
      ["web", "host"].map((launchProfile) => ({
        id: `dotnet:${project}:run:${launchProfile}`,
        name: `Vb App: ${launchProfile}`,
        kind: "dotnet",
        command: "dotnet",
        args: ["run", "--project", project, "--launch-profile", launchProfile],
        cwd: null,
        env: {},
        detected: true,
        isTest: false,
        debugAdapter: "netcoredbg",
        params: { project, launchProfile },
      }));
    handlers.run_apply_settings = (args) => args.configs;
    await editorService().openFile(path);
  }, content);
  await page.locator(".cm-editor").getByTitle("Run 'web'", { exact: true }).click();
  const run = page.getByRole("menuitem", { name: /Run 'Vb App: web'/ });
  await expect(run).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/vb-launch-settings-gutter.png`, animations: "disabled" });
  await expect(page.getByRole("menuitem", { name: /Debug 'Vb App: web'/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator(".cm-editor").getByTitle("Run 'host'", { exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /Run 'Vb App: host'/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Debug 'Vb App: host'/ })).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/executable-launch-settings-gutter.png`, animations: "disabled" });
  expect(await ipcCalls(page, "run_configs")).not.toHaveLength(0);
});
