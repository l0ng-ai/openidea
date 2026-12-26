import { expect, test } from "./fixtures";

for (const theme of ["light", "dark"] as const)
  test(`configures a MongoDB source from an SRV URL (${theme})`, async ({ workbench: page }, info) => {
    await page.evaluate(async (theme) => {
      const storePath = "/src/features/database/store.ts";
      const bindingsPath = "/src/bindings.ts";
      const themePath = "/src/workbench/theme.ts";
      await (await import(themePath)).setTheme(theme);
      const { useDatabase } = await import(storePath);
      const { commands } = await import(bindingsPath);
      commands.dbJdbcDrivers = async () => ({ status: "ok", data: [] });
      commands.dbTest = async (source: unknown, password: unknown) => {
        document.documentElement.dataset.tested = JSON.stringify([source, password]);
        return { status: "ok", data: "MongoDB 8.3.18" };
      };
      useDatabase.setState({ dialog: { kind: "source", source: null } });
    }, theme);
    const dialog = page.getByRole("dialog", { name: "New Data Source", exact: true });
    await dialog.getByRole("button", { name: "Data source type", exact: true }).click();
    await page.keyboard.type("mongodb");
    await page.keyboard.press("Enter");

    await expect(dialog.locator("#db-port")).toHaveValue("27017");
    await expect(dialog.locator("#db-url")).toHaveValue("mongodb://localhost:27017");
    await dialog.screenshot({ path: info.outputPath("mongodb-general.png"), animations: "disabled" });

    await dialog.getByRole("tab", { name: "SSH/SSL", exact: true }).click();
    await dialog.getByRole("button", { name: "SSL mode", exact: true }).click();
    await expect(page.getByRole("option")).toHaveText(["Disable", "Require", "Verify Full"]);
    await page.keyboard.press("Escape");
    await expect(dialog.locator("#db-ssl-key")).toHaveCount(0);
    await dialog.screenshot({ path: info.outputPath("mongodb-ssl.png"), animations: "disabled" });

    await dialog.getByRole("tab", { name: "General", exact: true }).click();
    await dialog.locator("#db-url").fill("mongodb+srv://ann:s3cret@cluster0.example.net/shop");
    await expect(dialog.getByRole("button", { name: "URL only", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(dialog.locator("#db-url")).toHaveValue("mongodb+srv://ann@cluster0.example.net/shop");
    await expect(dialog.locator("#db-password")).toHaveValue("s3cret");
    await dialog.screenshot({ path: info.outputPath("mongodb-srv.png"), animations: "disabled" });

    await dialog.getByRole("button", { name: "Test Connection", exact: true }).click();
    await expect(dialog.getByRole("status")).toHaveText("Succeeded: MongoDB 8.3.18");
    const [source, password] = await page.evaluate(() => JSON.parse(document.documentElement.dataset.tested!));
    expect(source).toMatchObject({
      driver: "mongodb",
      urlOnly: true,
      url: "mongodb+srv://ann@cluster0.example.net/shop",
      ssl: "verifyFull",
    });
    expect(password).toBe("s3cret");
  });
