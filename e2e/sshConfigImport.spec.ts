import { expect, stubDesktop, test } from "./fixtures";

test("hosts of ~/.ssh/config are imported by their alias from the keyboard", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  await page.evaluate(async () => {
    const config = [
      "Host bastion",
      "  HostName bastion.staging.example.com",
      "  User deploy",
      "Host build-server",
      "  HostName 10.20.30.40",
      "  User ci",
      "  Port 2222",
      "  IdentityFile ~/.ssh/id_ed25519_build",
      "  ProxyJump bastion",
      "Host *",
      "  ServerAliveInterval 30",
    ].join("\n");
    window.__ipc.handlers["plugin:path|resolve_directory"] = () => "/Users/dev";
    window.__ipc.handlers.fs_read_text = () => config;
    const path = "/src/features/settings/model/staging.ts";
    const { selectPage } = await import(/* @vite-ignore */ path);
    selectPage("tools.sshConfigurations");
  });
  const open = settings.getByRole("button", { name: "Import from ~/.ssh/config" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Import SSH Hosts" });
  await expect(dialog.getByRole("checkbox")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(settings).toBeVisible();
  await expect(open).toBeFocused();

  await page.keyboard.press("Enter");
  await dialog.getByRole("checkbox", { name: "bastion" }).uncheck();
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  await expect(settings.getByRole("option")).toHaveCount(1);
  await expect(settings.getByRole("option")).toContainText("build-server");
  await expect(settings.getByRole("textbox", { name: "Host:", exact: true })).toHaveValue("build-server");
});
