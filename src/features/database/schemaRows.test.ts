import { describe, expect, it } from "vitest";
import type { DbTableElements, DbTableInfo } from "@/platform/ipc";
import type { DbNode } from "./nodes";
import { elementRows, namePrefix, schemaRows, type SchemaRowOptions } from "./schemaRows";

const AT = { id: "pg", schema: "public" };
const DEFAULTS: SchemaRowOptions = {
  objectFilter: null,
  naturalOrder: true,
  separateRoutines: false,
  byPrefix: false,
  generated: true,
};

const table = (name: string, more: Partial<DbTableInfo> = {}): DbTableInfo => ({ name, kind: "table", ...more });

const text = (n: DbNode): unknown => {
  if (n.kind === "table") return n.table.name;
  if (n.kind === "routine") return n.routine.name;
  if (n.kind === "prefixGroup") return [n.prefix, ...n.members.map(text)];
  return n.kind;
};

/** The names in each folder; a group is a list that starts with its prefix. */
const listed = (tables: DbTableInfo[], options: Partial<SchemaRowOptions> = {}, routines: string[] = []) => {
  const objects = {
    routines: routines.map((name) => ({ name, kind: "function" as const, arguments: "", returns: null })),
    packages: [],
    sequences: [],
  };
  const { folders } = schemaRows(AT, tables, objects, { ...DEFAULTS, ...options });
  return Object.fromEntries([...folders].map(([folder, { rows }]) => [folder, rows.map(text)]));
};

describe("namePrefix", () => {
  it.each([
    ["account_users", "account_"],
    ["account_users_old", "account_"],
    ["order-items", "order-"],
    ["sys$jobs", "sys$"],
    ["customers", null],
    ["account_", null],
    ["_internal", "_"],
  ])("of %s is %s", (name, prefix) => {
    expect(namePrefix(name)).toBe(prefix);
  });
});

describe("schemaRows", () => {
  it("groups two or more names with the same prefix, sorted among the other names", () => {
    const tables = ["products", "order_items", "account_users", "customers", "account_roles", "account_", "orders"];
    expect(
      listed(
        tables.map((name) => table(name)),
        { byPrefix: true },
      ),
    ).toEqual({
      tables: [
        "account_",
        ["account_", "account_roles", "account_users"],
        "customers",
        "order_items",
        "orders",
        "products",
      ],
    });
  });

  it("puts a group where its first name is when the database's order is kept", () => {
    const tables = ["products", "order_refunds", "customers", "order_items"].map((name) => table(name));
    expect(listed(tables, { byPrefix: true, naturalOrder: false })).toEqual({
      tables: ["products", ["order_", "order_refunds", "order_items"], "customers"],
    });
  });

  it("groups per folder, and keeps a partition under its table", () => {
    const tables = [
      table("order_items"),
      table("order_events"),
      table("order_events_1", { parent: "public.order_events" }),
      table("order_summary", { kind: "view" }),
    ];
    expect(listed(tables, { byPrefix: true }, ["order_total"])).toEqual({
      tables: [["order_", "order_events", "order_items"]],
      views: ["order_summary"],
      routines: ["order_total"],
    });
  });

  it("counts and lists what the object filter leaves", () => {
    const tables = [table("order_items"), table("order_refunds"), table("customers")];
    const rows = schemaRows(AT, tables, undefined, { ...DEFAULTS, objectFilter: "order_*", byPrefix: true });
    expect(rows.folders.get("tables")?.size).toBe(2);
    expect(rows.tables.map(({ name }) => name)).toEqual(["order_items", "order_refunds"]);
  });

  it("leaves out the tables that Oracle made itself on request", () => {
    const tables = [table("CUSTOMERS"), table("MLOG$_CUSTOMERS", { generated: true })];
    expect(listed(tables)).toEqual({ tables: ["CUSTOMERS", "MLOG$_CUSTOMERS"] });
    expect(listed(tables, { generated: false })).toEqual({ tables: ["CUSTOMERS"] });
  });

  it("builds the rows again only when something they depend on changed", () => {
    const tables = [table("order_items")];
    const rows = schemaRows(AT, tables, undefined, DEFAULTS);
    expect(schemaRows({ ...AT }, tables, undefined, { ...DEFAULTS })).toBe(rows);
    expect(schemaRows(AT, tables, undefined, { ...DEFAULTS, byPrefix: true })).not.toBe(rows);
  });
});

describe("elementRows", () => {
  const index = (name: string) => ({ name, unique: false, columns: ["id"] });
  const of = (name: string, more: Partial<DbTableElements>): DbTableElements => ({
    table: name,
    primaryKey: [],
    indexes: [],
    foreignKeys: [],
    triggers: [],
    checks: [],
    ...more,
  });
  const elements = [
    of("orders_10", { primaryKey: ["id"], indexes: [index("idx_10"), index("PRIMARY")] }),
    of("orders_2", { primaryKey: ["id"], indexes: [index("idx_2"), index("PRIMARY")] }),
    of("hidden", { primaryKey: ["id"], indexes: [index("idx_1")] }),
  ];
  const tables = [table("orders_10"), table("orders_2")];
  const keys = (naturalOrder: boolean) =>
    Object.fromEntries(
      [...elementRows(AT, elements, tables, [], naturalOrder)].map(([k, rows]) => [k, rows.map((n) => n.key)]),
    );

  it("leaves out the elements of the kinds of tables that Filter hides", () => {
    const all = [...tables, { ...table("hidden"), kind: "materializedView" as const }];
    const rows = elementRows(AT, elements, all, ["tables"], true);
    expect(rows.get("indexes")!.map((n) => n.key)).toEqual(["pg/public/:indexes/hidden/idx_1"]);
  });

  it("sorts the elements of the listed tables by name, and keys by table", () => {
    expect(keys(true)).toEqual({
      keys: ["pg/public/:keys/orders_2/pk", "pg/public/:keys/orders_10/pk"],
      foreignKeys: [],
      indexes: [
        "pg/public/:indexes/orders_2/idx_2",
        "pg/public/:indexes/orders_10/idx_10",
        "pg/public/:indexes/orders_10/PRIMARY",
        "pg/public/:indexes/orders_2/PRIMARY",
      ],
      checks: [],
      triggers: [],
    });
  });

  it("keeps the database's order without natural order", () => {
    expect(keys(false).indexes).toEqual([
      "pg/public/:indexes/orders_10/idx_10",
      "pg/public/:indexes/orders_10/PRIMARY",
      "pg/public/:indexes/orders_2/idx_2",
      "pg/public/:indexes/orders_2/PRIMARY",
    ]);
  });
});
