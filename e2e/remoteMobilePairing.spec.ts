import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

for (const theme of ["light", "dark"] as const) {
  test(`distinguishes same-named phones and removes only the selected pairing (${theme})`, async ({
    workbench: page,
  }, info) => {
    await stubDesktop(page);
    await page.evaluate(async (theme) => {
      const themePath = "/src/workbench/theme.ts";
      const actions = "/src/platform/actions.ts";
      await (await import(themePath)).setTheme(theme);
      const phones = [
        { id: "12345678aaa", name: "iPhone", online: false },
        { id: "87654321bbb", name: "iPhone", online: true },
        { id: "abcd1234ccc", name: "Studio iPad", online: false },
      ];
      window.__ipc.handlers.mobile_pair = () => ({ ticket: "example", qrSvg: "<svg/>", expiresInSecs: 300 });
      window.__ipc.handlers.mobile_devices = () => phones.map((d) => ({ ...d, pairedAtMs: 1700000000000 }));
      window.__ipc.handlers.mobile_device_remove = ({ id }) => {
        const index = phones.findIndex((d) => d.id === id);
        if (index >= 0) phones.splice(index, 1);
      };
      await (await import(actions)).executeAction("mobile.pair");
    }, theme);
    const dialog = page.getByRole("dialog", { name: "Pair Mobile Device with This Computer" });
    await expect(dialog.getByText("Studio iPad", { exact: true })).toBeVisible();
    await dialog.getByRole("list").screenshot({ path: info.outputPath(`paired-${theme}.png`), animations: "disabled" });
    await expect(dialog.getByText("iPhone · 12345678", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Remove paired device iPhone · 87654321" }).press("Enter");
    await expect(dialog.getByText("iPhone", { exact: true })).toBeVisible();
    expect(await ipcCalls(page, "mobile_device_remove")).toEqual([{ id: "87654321bbb" }]);
  });
}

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
    const desktop = page.getByRole("dialog", { name: "Pair Mobile Device with This Computer" });
    await expect(desktop).toBeVisible();
    await expect(desktop.getByText("Copy Pairing Code")).toBeVisible();
    expect(await ipcCalls(page, "mobile_pair")).toHaveLength(1);
  });
}
