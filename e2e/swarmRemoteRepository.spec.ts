import { expect, stubDesktop, test } from "./fixtures";

test("a swarm member can browse its SSH machine or enter its repository path", async ({ workbench: page }, info) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    window.__ipc.handlers.agent_swarm_machines = () => [
      { id: "local", label: "This Computer", handle: "this-computer", working: 0, parallel: 4, enabled: true },
      { id: "build-box", label: "Build Box", handle: "build-box", working: 0, parallel: 4, enabled: false },
    ];
    window.__ipc.handlers.agent_providers = () => [
      { id: "codex", name: "Codex", installed: true, config: [] },
      { id: "claude", name: "Claude Code", installed: true, config: [] },
    ];
    window.__ipc.handlers.remote_list = ({ connection, path }) => {
      if ((connection as { ssh: string }).ssh !== "build-box") throw new Error("Unexpected SSH configuration");
      return path === "/srv" ? [{ name: "project", path: "/srv/project", isDir: true }] : [];
    };
    const module = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ module);
    await executeAction("file.settings", "agents.swarm");
  });
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("checkbox", { name: /Build Box/ }).check();
  await settings.screenshot({ path: info.outputPath("01-settings.png"), animations: "disabled" });
  const path = settings.getByLabel("Remote repository path");
  const browse = settings.getByRole("button", { name: "Browse…" });
  await path.fill("/srv");
  await browse.click();
  const picker = page.getByRole("dialog", { name: "Choose Remote Folder" });
  await picker.getByRole("option", { name: "project" }).click();
  await picker.screenshot({ path: info.outputPath("02-picker.png"), animations: "disabled" });
  await picker.getByRole("button", { name: "OK", exact: true }).click();
  await expect(path).toHaveValue("/srv/project");
  await expect(browse).toBeFocused();
  await settings.screenshot({ path: info.outputPath("03-selected.png"), animations: "disabled" });
  await page.setViewportSize({ width: 650, height: 780 });
  await expect(browse).toBeInViewport();
  const field = await path.boundingBox();
  const button = await browse.boundingBox();
  expect(field!.x + field!.width).toBeLessThanOrEqual(button!.x);
  await page.evaluate(async () => {
    const module = "/src/workbench/theme.ts";
    const { setTheme } = await import(/* @vite-ignore */ module);
    await setTheme("dark");
  });
  await settings.screenshot({ path: info.outputPath("04-narrow-dark.png"), animations: "disabled" });
  await browse.click();
  await picker.getByRole("button", { name: "Cancel" }).click();
  await expect(path).toHaveValue("/srv/project");
  await path.fill("");
  await expect(path).toHaveValue("");
});
