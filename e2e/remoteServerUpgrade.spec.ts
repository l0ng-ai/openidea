import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("updates openidea-server from the P2P status menu and reconnects over P2P", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const remote = "/src/platform/remote.ts";
    const context = "/src/platform/context.ts";
    const projectMod = "/src/platform/project.ts";
    const { enableRemote } = await import(/* @vite-ignore */ remote);
    const { setContext } = await import(/* @vite-ignore */ context);
    const { useProject } = await import(/* @vite-ignore */ projectMod);
    const current = useProject.getState().project!;
    window.__ipc.handlers.iroh_hosts = () => [{ id: "host-1", name: "build-box", pairedAt: 1, sshConfig: null }];
    window.__ipc.handlers.iroh_link_status = () => ({
      hostId: "host-1",
      direct: true,
      rttMs: 9,
      customRelay: false,
    });
    window.__ipc.handlers.remote_upgrade_server = () => ({
      version: "0.1.60",
      build: "abcd1234ef567890",
      method: "upload",
    });
    window.__ipc.handlers.remote_connect = () => ({
      target: { kind: "iroh", host: "host-1" },
      root: "/home/dev/app",
      host: "build-box",
      serverVersion: "0.1.60",
      os: "linux",
      idlePolicy: null,
      commands: [],
      project: { ...current, root: "/home/dev/app" },
    });
    window.__ipc.handlers.project_trust_status = () => ({ root: "/home/dev/app", trusted: true, decided: true });
    window.__ipc.handlers.remote_trust_status = () => ({ root: "/home/dev/app", trusted: true, decided: true });
    window.__ipc.handlers.project_current = () => ({ ...current, root: "/home/dev/app" });
    window.__ipc.handlers.settings_get_global = () => current.settings;

    enableRemote({
      target: { kind: "iroh", host: "host-1" },
      root: "/home/dev/app",
      host: "build-box",
      os: "linux",
      commands: [],
      takenOver: false,
    });
    setContext("projectRemote", true);
  });

  // A server that already matches this build offers no update in the status menu.
  const status = page.getByRole("button", { name: "P2P: build-box" });
  await status.press("Enter");
  await expect(page.getByText("Disconnect from Remote Host", { exact: true })).toBeVisible();
  await expect(page.getByText("Update Remote Server…", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.evaluate(async () => {
    const remote = "/src/platform/remote.ts";
    const { enableRemote, useRemote } = await import(/* @vite-ignore */ remote);
    enableRemote({
      ...useRemote.getState().session!,
      serverMismatch: { serverVersion: "0.1.59", appVersion: "0.1.60" },
    });
  });
  await status.press("Enter");
  const item = page.getByText("Update Remote Server…", { exact: true });
  await expect(item).toBeVisible();
  await item.click();

  const dialog = page.getByRole("dialog", { name: "Update Remote Server" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Update openidea-server on build-box to match this OpenIDEA build?");
  await dialog.getByRole("button", { name: "Update and Restart" }).click();

  await expect.poll(() => ipcCalls(page, "remote_upgrade_server")).toHaveLength(1);
  await expect.poll(() => ipcCalls(page, "remote_connect")).toHaveLength(1);
  expect(await ipcCalls(page, "remote_connect")).toContainEqual(
    expect.objectContaining({
      target: { kind: "iroh", host: "host-1" },
      path: "/home/dev/app",
    }),
  );
});
