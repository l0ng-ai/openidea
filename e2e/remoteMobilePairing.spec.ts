import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

for (const kind of ["ssh", "iroh"] as const) {
  test(`pairs and revokes phones on the ${kind} host without changing desktop pairing`, async ({ workbench: page }) => {
    await stubDesktop(page);
    await page.evaluate(async (kind) => {
      const remote = "/src/platform/remote.ts";
      const { enableRemote } = await import(/* @vite-ignore */ remote);
      const pairing = { ticket: "example", qrSvg: "<svg/>", expiresInSecs: 60 };
      let revoked = false;
      window.__ipc.handlers.iroh_hosts = () => [];
      window.__ipc.handlers.iroh_link_status = () => null;
      window.__ipc.handlers.mobile_pair = () => ({ ...pairing, desktop: "Laptop" });
      window.__ipc.handlers.mobile_devices = () => [];
      window.__ipc.handlers.remote_invoke = ({ cmd, args }) => {
        if (cmd === "pair_mobile_start") return JSON.stringify({ ...pairing, desktop: "box", requestId: 42 });
        if (cmd === "phone_revoke") revoked = JSON.parse(String(args)).device === "phone";
        if (cmd === "pair_devices") {
          const peers = [{ id: "desktop", name: "Laptop", role: "desktop", pairedAt: 1, online: true }];
          if (!revoked) peers.push({ id: "phone", name: "Pixel", role: "mobile", pairedAt: 1, online: false });
          return JSON.stringify(peers);
        }
        return JSON.stringify(null);
      };
      enableRemote({
        target: kind === "ssh" ? { kind, config: "box" } : { kind, host: "box" },
        root: "/demo",
        host: "box",
        os: "linux",
        commands: [],
        takenOver: false,
      });
    }, kind);
    const status = page.getByRole("button", { name: /^(SSH|P2P): box$/ });
    await status.press("Enter");
    await page.getByText("Pair Mobile Device with box…", { exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Pair Mobile Device with box" });
    await expect(dialog.getByText("Copy Pairing Code")).toBeVisible();
    await expect(dialog.getByText("Pixel")).toBeVisible();
    await expect(dialog.getByText("Laptop")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Revoke Access" }).click();
    await expect(dialog.getByText("No paired devices")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(await ipcCalls(page, "mobile_pair")).toHaveLength(0);
    expect(await ipcCalls(page, "remote_invoke")).toContainEqual(
      expect.objectContaining({ cmd: "pair_mobile_cancel", args: JSON.stringify({ requestId: 42 }) }),
    );

    await page.evaluate(async () => {
      const actions = "/src/platform/actions.ts";
      const { executeAction } = await import(/* @vite-ignore */ actions);
      await executeAction("mobile.pair");
    });
    await expect(page.getByRole("dialog", { name: "Pair Mobile Device with This Computer" })).toBeVisible();
    await expect(page.getByText("Copy Pairing Code")).toBeVisible();
    expect(await ipcCalls(page, "mobile_pair")).toHaveLength(1);
  });
}
