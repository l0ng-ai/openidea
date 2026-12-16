import { describe, expect, it } from "vitest";
import type { DbForeignKey } from "@/platform/ipc";
import { relatedRows } from "./relatedRows";

// #9089: DataGrip's Go to Related Rows from a row of a table.
const fk = (table: string, columns: string[], refTable: string, refColumns: string[]): DbForeignKey => ({
  schema: "public",
  table,
  columns,
  refSchema: "public",
  refTable,
  refColumns,
});
const keys = [
  fk("orders", ["customer_id"], "customers", ["id"]),
  fk("orders", ["region", "code"], "shops", ["region", "code"]),
  fk("invoices", ["order_id"], "orders", ["id"]),
  fk("payments", ["customer_id"], "customers", ["id"]),
];
const types: Record<string, string> = { id: "integer", customer_id: "integer", region: "text", code: "varchar" };
const type = (c: string) => types[c] ?? "text";

describe("related rows of a row", () => {
  it("filters the referenced and the referencing tables on the row's key values", () => {
    const row: Record<string, string | null> = { id: "7", customer_id: "42", region: "eu", code: "O'Neil" };
    expect(relatedRows("public", "orders", keys, (c) => row[c], type, "postgres")).toEqual([
      { schema: "public", table: "customers", columns: ["id"], direction: "referenced", where: "id = 42" },
      {
        schema: "public",
        table: "shops",
        columns: ["region", "code"],
        direction: "referenced",
        where: "region = 'eu' AND code = 'O''Neil'",
      },
      { schema: "public", table: "invoices", columns: ["order_id"], direction: "referencing", where: "order_id = 7" },
    ]);
  });

  it("offers nothing to match for a NULL key and skips keys whose columns the grid doesn't show", () => {
    const row: Record<string, string | null> = { id: "7", customer_id: null };
    expect(relatedRows("public", "orders", keys, (c) => row[c], type, "postgres")).toEqual([
      { schema: "public", table: "customers", columns: ["id"], direction: "referenced", where: null },
      { schema: "public", table: "invoices", columns: ["order_id"], direction: "referencing", where: "order_id = 7" },
    ]);
  });

  it("quotes names the dialect needs quoted", () => {
    const k = [fk("Orders", ["CustomerId"], "Customers", ["Id"])];
    const row: Record<string, string> = { CustomerId: "5" };
    expect(
      relatedRows(
        "public",
        "Orders",
        k,
        (c) => row[c],
        () => "int",
        "postgres",
      )[0]!.where,
    ).toBe('"Id" = 5');
  });
});
