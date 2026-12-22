/** A project without a default deployment server: Settings stops using it, Remote Host waits for a choice. */
import { test, expect } from "./fixtures";

test("without a default server, Remote Host connects only after one is chosen", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const settingsModule = "/src/platform/remoteSettings.ts";
    const routeModule = "/src/platform/tauriCore.ts";
    const actionsModule = "/src/platform/actions.ts";
    const [{ useProject }, { DEFAULT_DEPLOYMENT_SERVER }, { setInvokeRoute }, { executeAction }] = await Promise.all([
      import(/* @vite-ignore */ projectModule),
      import(/* @vite-ignore */ settingsModule),
      import(/* @vite-ignore */ routeModule),
      import(/* @vite-ignore */ actionsModule),
    ]);
    const connected: string[] = [];
    (window as unknown as { connected: string[] }).connected = connected;
    setInvokeRoute((command: string, args?: Record<string, unknown>) => {
      if (command === "deploy_server_root") {
        connected.push(String(args?.server));
        return Promise.resolve({ root: "/srv/demo", mappings: [] });
      }
      if (command === "remote_list")
        return Promise.resolve([
          { path: "/srv/demo/index.html", name: "index.html", isDir: false, isSymlink: false, size: 1, mtime: null },
        ]);
      return null;
    });
    const server = (id: string, name: string) => ({
      ...DEFAULT_DEPLOYMENT_SERVER,
      id,
      name,
      kind: "local",
      rootPath: "/srv/demo",
    });
    useProject.setState({
      settings: {
        ...useProject.getState().settings,
        deployment: { servers: [server("staging", "Staging"), server("live", "Production")], defaultServer: "staging" },
      },
    });
    await executeAction("file.settings", "build.deployment");
  });
  const connected = () => page.evaluate(() => (window as unknown as { connected: string[] }).connected);

  const settings = page.getByRole("dialog", { name: "Settings" });
  const staging = settings.getByRole("option", { name: /Staging/ });
  await expect(staging).toContainText("default");
  await staging.click({ button: "right" });
  // By keyboard: Add, Duplicate, Stop Using as Default.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(settings.getByRole("option", { name: "default" })).toHaveCount(0);
  await expect(settings.getByRole("button", { name: "Use as Default" })).toBeEnabled();
  await settings.getByRole("button", { name: "OK", exact: true }).click();
  await expect(settings).toHaveCount(0);

  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("deployment.browseRemoteHost");
  });
  const selector = page.getByRole("button", { name: "Deployment server" });
  await expect(selector).toHaveText("Choose a server…");
  await expect(page.getByText("Choose a server to browse its files")).toBeVisible();
  expect(await connected()).toEqual([]);

  await selector.focus();
  await page.keyboard.press("ArrowDown");
  await page.getByRole("option", { name: "Production" }).click();
  await expect(page.getByRole("tree", { name: "Remote files" }).getByText("index.html")).toBeVisible();
  await expect(selector).toHaveText("Production");
  expect(await connected()).toEqual(["live"]);
});
