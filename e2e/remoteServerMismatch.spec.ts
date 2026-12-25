import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("warns when a P2P server is outdated and reconnects over linked SSH without requiring same daemon", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const remote = "/src/platform/remote.ts";
    const context = "/src/platform/context.ts";
    const { enableRemote } = await import(/* @vite-ignore */ remote);
    const { setContext } = await import(/* @vite-ignore */ context);
    window.__ipc.handlers.iroh_hosts = () => [{ id: "host-1", name: "build-box", pairedAt: 1, sshConfig: "ssh-build" }];
    window.__ipc.handlers.iroh_link_status = () => ({
      hostId: "host-1",
      direct: true,
      rttMs: 12,
      customRelay: false,
    });
    window.__ipc.handlers.settings_get_global = () => ({
      ssh: { configs: [{ id: "ssh-build", name: "dell", host: "build-box", user: "dev", port: 22 }] },
    });
    window.__ipc.handlers.remote_connect = () => {
      throw { kind: "cancelled", message: "Remote connection cancelled", data: null };
    };
    enableRemote({
      target: { kind: "iroh", host: "host-1" },
      root: "/home/dev/app",
      host: "build-box",
      os: "linux",
      commands: [],
      takenOver: false,
      serverMismatch: {
        serverVersion: "0.1.60",
        appVersion: "0.1.60",
        serverBuild: "1111aaaa2222bbbb",
        expectedBuild: "3333cccc4444dddd",
      },
    });
    setContext("projectRemote", true);
  });

  const banner = page.locator("[data-remote-server-mismatch]");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(
    "openidea-server on build-box is a different build than this OpenIDEA app. Some features may not work until the server is updated.",
  );
  await expect(banner.getByRole("button", { name: "Reconnect via SSH" })).toBeVisible();

  const status = page.getByRole("button", { name: "P2P: build-box" });
  await status.press("Enter");
  await expect(page.getByText("Reconnect via SSH to Update Server (dell)", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await banner.getByRole("button", { name: "Reconnect via SSH" }).click();
  await expect.poll(() => ipcCalls(page, "remote_connect")).toHaveLength(1);
  expect(await ipcCalls(page, "remote_connect")).toContainEqual(
    expect.objectContaining({
      target: { kind: "ssh", config: "ssh-build" },
      path: "/home/dev/app",
      switching: false,
    }),
  );

  await banner.getByRole("button", { name: "Dismiss" }).click();
  await expect(banner).toHaveCount(0);
});
