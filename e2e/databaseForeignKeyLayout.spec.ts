import { expect, test } from "./fixtures";

test("a new foreign key is in view and its column list keeps clear of the other fields", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const path = "/src/features/database/store.ts";
    const { detailsKey, openDialog, schemasKey, tablesKey, useDatabase } = await import(/* @vite-ignore */ path);
    const column = (name: string) => ({ name, dataType: "integer", nullable: true, default: null, primaryKey: false });
    const value = { columns: ["id", "customer_id", "product_id", "note"].map(column), triggers: [] };
    const foreignKey = {
      schema: "public",
      table: "orders",
      columns: ["customer_id"],
      refSchema: "public",
      refTable: "customers",
      refColumns: ["id"],
      name: "orders_customer_fk",
      onDelete: "cascade",
      onUpdate: "noAction",
    };
    useDatabase.setState({
      sources: [{ id: "pg", name: "Shop", driver: "postgres" }],
      schemas: { [schemasKey("pg")]: { status: "ok", value: ["public"] } },
      tables: { [tablesKey("pg", "public")]: { status: "ok", value: [{ name: "customers", kind: "table" }] } },
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: { ...value, indexes: [], foreignKeys: [foreignKey] },
        },
      },
    });
    openDialog({ kind: "modifyTable", id: "pg", schema: "public", table: "orders", focusColumn: "product_id" });
  });
  const dialog = page.getByRole("dialog", { name: "Modify Table orders" });

  // The name stays readable beside its long detail.
  const name = dialog.getByText("orders_customer_fk", { exact: true });
  expect(await name.evaluate((e) => e.scrollWidth <= e.clientWidth && e.clientWidth > 0)).toBe(true);

  await dialog.getByRole("button", { name: "Add Foreign Key" }).click();
  await expect(dialog.getByRole("option", { name: /^orders_fk/ })).toBeInViewport();
  const box = async (label: string) => (await dialog.getByLabel(label, { exact: true }).boundingBox())!;
  const [field, list, schema] = [await box("Name"), await box("Foreign key columns"), await box("Referenced schema")];
  expect(field.y + field.height).toBeLessThanOrEqual(list.y);
  expect(list.y + list.height).toBeLessThanOrEqual(schema.y);
});
