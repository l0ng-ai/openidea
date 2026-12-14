import type { DataSource_Deserialize, DbJdbcDriver } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

for (const theme of ["light", "dark"]) {
  test(`previews JDBC template defaults and saves field overrides in ${theme}`, async ({ workbench: page }, info) => {
    await stubDesktop(page);
    const preset = await page.evaluate(async (theme) => {
      const template = "jdbc:example://{host::localhost}:{port::5432}/{database::app}";
      const driver = {
        id: "defaults-fixture",
        name: "JDBC defaults",
        jars: ["/mock/driver.jar"],
        className: "org.example.jdbc.Driver",
        urlTemplate: template,
      };
      let sources: Record<string, unknown>[] = [];
      Object.assign(window.__ipc.handlers, {
        db_jdbc_drivers: () => [driver],
        db_test: () => "Mock JDBC database",
        db_approve_jdbc_source: () => null,
        db_save_sources: ({ sources: value }: { sources: Record<string, unknown>[] }) => {
          sources = value;
          return null;
        },
        db_sources: () => sources,
        db_connected: () => [],
        db_set_password: () => null,
      });
      const themePath = "/src/workbench/theme.ts";
      (await import(/* @vite-ignore */ themePath)).previewTheme(theme);
      const storePath = "/src/features/database/store.ts";
      const { openSourceDialog, useDatabase } = await import(/* @vite-ignore */ storePath);
      openSourceDialog(null, { driver: "jdbc", jdbcDriver: driver.id, host: "", url: template });
      return useDatabase.getState().dialog;
    }, theme);
    const source = page.getByRole("dialog", { name: "New Data Source", exact: true });
    await expect(source.getByLabel("URL:", { exact: true })).toHaveValue("jdbc:example://localhost:5432/app");
    await expect(source.getByLabel("Host:", { exact: true })).toHaveValue("");
    await expect(source.getByLabel("Port:", { exact: true })).toHaveValue("");
    await expect(source.getByLabel("Database:", { exact: true })).toHaveValue("");
    expect(preset).toMatchObject({
      kind: "source",
      preset: { url: "jdbc:example://{host::localhost}:{port::5432}/{database::app}" },
    });
    await source.screenshot({ path: info.outputPath(`jdbc-defaults-${theme}.png`), animations: "disabled" });
    await source.getByLabel("Host:", { exact: true }).fill("db.example");
    await source.getByLabel("Port:", { exact: true }).fill("15432");
    await source.getByLabel("Database:", { exact: true }).fill("catalog");
    await source.getByRole("button", { name: "Test Connection", exact: true }).click();
    await expect(source.getByText("Succeeded: Mock JDBC database", { exact: true })).toBeVisible();
    expect(await ipcCalls(page, "db_test")).toEqual([
      expect.objectContaining({ source: expect.objectContaining({ url: "jdbc:example://db.example:15432/catalog" }) }),
    ]);
    await source.getByRole("button", { name: "OK", exact: true }).click();
    const [saved] = await ipcCalls(page, "db_save_sources");
    expect((saved!.sources as DataSource_Deserialize[])[0]).toMatchObject({
      driver: "jdbc",
      jdbcDriver: "defaults-fixture",
      url: "jdbc:example://db.example:15432/catalog",
    });
  });
}

test("uses a local JDBC profile for a named data source through mocked IPC", async ({ workbench: page }, info) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const drivers: Record<string, unknown>[] = [
      { id: "sqlite-fixture", vendor: "sqlite", name: "SQLite JDBC" },
      { id: "postgres-fixture", vendor: "postgres", name: "PostgreSQL JDBC" },
      { id: "legacy-fixture", name: "Legacy JDBC" },
      { id: "clickhouse-fixture", vendor: "clickhouse", name: "Existing ClickHouse JDBC" },
    ].map((driver) => ({
      ...driver,
      jars: [`/mock/${driver.id}.jar`],
      className: "org.example.jdbc.Driver",
      urlTemplate: "jdbc:example:local",
    }));
    let sources: Record<string, unknown>[] = [];
    Object.assign(window.__ipc.handlers, {
      db_jdbc_drivers: () => drivers,
      db_jdbc_driver_classes: () => ["org.example.jdbc.Driver"],
      db_save_jdbc_driver: ({ driver }: { driver: Record<string, unknown> }) => {
        const at = drivers.findIndex((d) => d.id === driver.id);
        if (at < 0) drivers.push(driver);
        else drivers[at] = driver;
        return null;
      },
      db_remove_jdbc_driver: ({ id }: { id: string }) => {
        drivers.splice(
          drivers.findIndex((d) => d.id === id),
          1,
        );
        return null;
      },
      file_dialog_needs_gtk: () => false,
      "plugin:dialog|open": () => ["/mock/driver.jar", "/mock/dependency.jar"],
      db_test: () => "Mock JDBC database",
      db_approve_jdbc_source: () => null,
      db_save_sources: ({ sources: value }: { sources: Record<string, unknown>[] }) => {
        sources = value;
        return null;
      },
      db_sources: () => sources,
      db_connected: () => [],
      db_set_password: () => null,
    });
    const storePath = "/src/features/database/store.ts";
    const { openSourceDialog } = await import(/* @vite-ignore */ storePath);
    openSourceDialog(null, {
      driver: "clickhouse",
      name: "Mock connection",
      host: "example.invalid",
      port: 8443,
      ssl: "verifyFull",
      sslCaFile: "/mock/ca.pem",
      sslCertFile: "/mock/client.pem",
      sslKeyFile: "/mock/client.key",
    });
  });
  const source = page.getByRole("dialog", { name: "New Data Source", exact: true });
  await source.screenshot({
    path: info.outputPath("mock-native-clickhouse-general.png"),
    animations: "disabled",
  });
  await source.getByRole("tab", { name: "SSH/SSL", exact: true }).click();
  await source.screenshot({
    path: info.outputPath("mock-native-clickhouse-before-switch.png"),
    animations: "disabled",
  });
  await source.getByRole("tab", { name: "General", exact: true }).click();
  await expect(source.getByRole("button", { name: "Connection driver", exact: true })).toHaveText("Built-in");
  await source.getByRole("button", { name: "Manage Drivers…", exact: true }).click();
  const profiles = page.getByRole("dialog", { name: "JDBC Driver Profiles", exact: true });
  const profilesPicker = profiles.getByRole("button", { name: "JDBC driver profiles", exact: true });
  await profilesPicker.click();
  const choices = page.getByRole("listbox").getByRole("option");
  await expect(choices).toHaveText(["Existing ClickHouse JDBC"]);
  await page.screenshot({ path: info.outputPath("jdbc-manage-drivers-dropdown.png"), animations: "disabled" });
  await page.getByRole("option", { name: "Existing ClickHouse JDBC", exact: true }).click();
  await profiles.getByRole("button", { name: "Add…", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Add JDBC Driver", exact: true });
  const typePicker = editor.getByRole("button", { name: "Data source type", exact: true });
  await expect(typePicker).toHaveText("ClickHouse");
  await expect(typePicker).toBeDisabled();
  await editor.getByLabel("Name:", { exact: true }).fill("Example local driver");
  await editor.getByRole("button", { name: "Add JARs…", exact: true }).click();
  await expect(editor.getByText("dependency.jar", { exact: true })).toBeVisible();
  await expect(editor.getByLabel("Driver class:", { exact: true })).toHaveValue("org.example.jdbc.Driver");
  await editor.getByLabel("URL template:", { exact: true }).fill("jdbc:example://{host}/{database}");
  await editor.screenshot({ path: info.outputPath("jdbc-profile-editor.png"), animations: "disabled" });
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  const trust = page.getByRole("dialog", { name: "Trust JDBC Driver?", exact: true });
  await expect(trust).toContainText("execute local code with your user permissions");
  expect(await ipcCalls(page, "db_save_jdbc_driver")).toHaveLength(0);
  await trust.screenshot({ path: info.outputPath("mock-jdbc-driver-trust.png"), animations: "disabled" });
  await trust.getByRole("button", { name: "Trust and Save", exact: true }).click();
  await profiles.getByRole("button", { name: "Use Driver", exact: true }).click();
  await expect(source.getByRole("button", { name: "Connection driver", exact: true })).toHaveText(
    "Example local driver",
  );
  await expect(source.getByRole("button", { name: "Data source type", exact: true })).toHaveText("ClickHouse");
  await expect(source.getByRole("tab", { name: "SSH/SSL", exact: true })).toHaveCount(0);
  await source.getByLabel("Host:", { exact: true }).fill("example.invalid");
  await source.getByLabel("Database:", { exact: true }).fill("catalog");
  await expect(source.locator("#db-url")).toHaveValue("jdbc:example://example.invalid/catalog");
  await source.screenshot({ path: info.outputPath("jdbc-template.png"), animations: "disabled" });
  const url = "jdbc:example://example.invalid/catalog?ssl=true";
  await source.locator("#db-url").fill(url);
  const test = source.getByRole("button", { name: "Test Connection", exact: true });
  await expect(test).toBeDisabled();
  await source.getByRole("checkbox", { name: "I have configured JDBC connection security.", exact: true }).check();
  await source.locator("#db-user").fill("example-user");
  await source.locator("#db-password").fill("mock secret");
  await source.screenshot({ path: info.outputPath("mock-jdbc-source-after-switch.png"), animations: "disabled" });
  await source.getByRole("tab", { name: "Options", exact: true }).click();
  await expect(source.getByRole("button", { name: "Transaction control", exact: true })).toHaveCount(0);
  await source.getByRole("checkbox", { name: "Read-only", exact: true }).check();
  await expect(
    source.getByText("For read-only access, use a database account with read-only privileges."),
  ).toBeVisible();
  await source.screenshot({ path: info.outputPath("jdbc-read-only.png"), animations: "disabled" });
  await source.getByRole("tab", { name: "Advanced", exact: true }).click();
  await source.getByRole("button", { name: "Add Property", exact: true }).click();
  await source.getByLabel("Property name", { exact: true }).fill("ssl");
  await source.getByLabel("Property value", { exact: true }).fill("true");
  await test.click();
  await expect(source.getByRole("status")).toHaveText("Succeeded: Mock JDBC database");
  const [tested] = await ipcCalls(page, "db_test");
  expect(tested).toMatchObject({
    password: "mock secret",
    source: {
      driver: "jdbc",
      vendor: "clickhouse",
      url,
      user: "example-user",
      readOnly: true,
      properties: [{ name: "ssl", value: "true" }],
    },
  });
  await source.getByRole("button", { name: "OK", exact: true }).click();
  await expect(source).not.toBeVisible();
  const [save] = await ipcCalls(page, "db_save_sources");
  const saved = (save?.sources as DataSource_Deserialize[] | undefined)?.[0];
  const [profile] = await ipcCalls(page, "db_save_jdbc_driver");
  const driver = profile?.driver as DbJdbcDriver | undefined;
  if (!saved || !driver) throw new Error("Expected the JDBC source and driver to be saved");
  expect(saved.readOnly).toBe(true);
  expect(driver.vendor).toBe("clickhouse");
  expect(saved.vendor).toBe("clickhouse");
  expect(saved.jdbcDriver).toBe(driver.id);
  for (const key of ["jars", "className", "classpath", "exec", "password"]) expect(saved).not.toHaveProperty(key);

  await page.evaluate(async () => {
    const path = "/src/features/database/store.ts";
    const { openSourceDialog, useDatabase } = await import(/* @vite-ignore */ path);
    openSourceDialog(useDatabase.getState().sources[0]);
  });
  const reopened = page.getByRole("dialog", { name: "Data Source: Mock connection", exact: true });
  await expect(reopened.getByRole("button", { name: "Data source type", exact: true })).toHaveText("ClickHouse");
  await reopened.getByRole("button", { name: "Go to Driver", exact: true }).click();
  await expect(profilesPicker).toHaveText("Example local driver");
  await expect(profiles.getByText("dependency.jar", { exact: true })).toBeVisible();
  await profilesPicker.click();
  await expect(choices).toHaveText(["Existing ClickHouse JDBC", "Example local driver"]);
  await page.screenshot({ path: info.outputPath("jdbc-go-to-driver-dropdown.png"), animations: "disabled" });
});

test("opens the named DuckDB source and keeps its connection mode after saving", async ({ workbench: page }, info) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    let sources: DataSource_Deserialize[] = [];
    Object.assign(window.__ipc.handlers, {
      db_sources: () => sources,
      db_connected: () => [],
      db_jdbc_drivers: () => [
        {
          id: "duckdb-fixture",
          vendor: "duckdb",
          name: "DuckDB JDBC",
          className: "org.duckdb.DuckDBDriver",
          jars: ["/mock/duckdb_jdbc.jar"],
          urlTemplate: "jdbc:duckdb:{file}",
        },
      ],
      db_test: () => "DuckDB (mock)",
      db_approve_jdbc_source: () => null,
      db_save_sources: ({ sources: next }: { sources: DataSource_Deserialize[] }) => {
        sources = next;
      },
    });
    const path = "/src/features/database/store.ts";
    (await import(/* @vite-ignore */ path)).openSourceDialog(null);
  });
  const dialog = page.getByRole("dialog", { name: "New Data Source", exact: true });
  await dialog.getByRole("button", { name: "Data source type", exact: true }).click();
  await page.getByRole("option", { name: "DuckDB", exact: true }).click();
  const driver = dialog.getByRole("button", { name: "Connection driver" });
  await expect(driver).toHaveText("DuckDB JDBC");
  await driver.click();
  const profile = page.getByRole("option", { name: "DuckDB JDBC", exact: true });
  await expect(profile.locator('svg[width="14"]')).toBeVisible();
  await page.screenshot({ path: info.outputPath("duckdb-driver-list.png"), animations: "disabled" });
  await profile.click();
  await dialog.getByRole("button", { name: "Go to Driver" }).click();
  const manager = page.getByRole("dialog", { name: "JDBC Driver Profiles", exact: true });
  await manager.getByRole("button", { name: "JDBC driver profiles" }).click();
  await expect(profile.locator('svg[width="14"]')).toBeVisible();
  await profile.click();
  await manager.getByRole("button", { name: "Close", exact: true }).last().click();
  await dialog.getByLabel("File:", { exact: true }).fill("/tmp/example.duckdb");
  await expect(dialog.locator("#db-url")).toHaveValue("jdbc:duckdb:/tmp/example.duckdb");
  await dialog.screenshot({ path: info.outputPath("duckdb-file.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "In memory", exact: true }).click();
  await expect(dialog.locator("#db-url")).toHaveValue("jdbc:duckdb:");
  await dialog.getByRole("button", { name: "Test Connection", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("Succeeded");
  await dialog.screenshot({ path: info.outputPath("duckdb-memory.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  const [save] = await ipcCalls(page, "db_save_sources");
  expect(save?.sources).toEqual([
    expect.objectContaining({
      driver: "jdbc",
      vendor: "duckdb",
      jdbcDriver: "duckdb-fixture",
      url: "jdbc:duckdb:",
      file: null,
    }),
  ]);
  await page.evaluate(async () => {
    const path = "/src/features/database/store.ts";
    const { openSourceDialog, useDatabase } = await import(/* @vite-ignore */ path);
    openSourceDialog(useDatabase.getState().sources[0]);
  });
  const reopened = page.getByRole("dialog", { name: "Data Source: DuckDB", exact: true });
  await expect(reopened.getByRole("button", { name: "In memory", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(reopened.getByRole("button", { name: "Connection driver" })).toHaveText("DuckDB JDBC");
});
