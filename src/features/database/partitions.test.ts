import { describe, expect, it } from "vitest";
import type { DbTableInfo } from "@/platform/ipc";
import { partitionAncestors, partitionsOf, topLevelTables } from "./partitions";

const table = (name: string, parent?: string): DbTableInfo =>
  parent ? { name, kind: "table", parent } : { name, kind: "table" };

describe("database tree › PostgreSQL partitions", () => {
  const schema = [
    table("customers"),
    table("orders"),
    table("orders_2024", "public.orders"),
    table("orders_2025", "public.orders"),
    table("orders_2024_eu", "public.orders_2024"), // a partition of a partition
    table("inherited"), // a plain INHERITS child: the backend sends no parent
    table("foreign", "legacy.measures"), // parent in another schema
  ];

  it("groups partitions under a shown parent", () => {
    expect(topLevelTables("public", schema).map((t) => t.name)).toEqual([
      "customers",
      "orders",
      "inherited",
      "foreign",
    ]);
  });

  it("keeps a partition in the flat list when its parent is not shown", () => {
    const hidden = [...schema.slice(0, 2), table("orphan", "public.orders")].filter((t) => t.name !== "orders");
    expect(topLevelTables("public", hidden).map((t) => t.name)).toEqual(["customers", "orphan"]);
  });

  it("counts a table's shown partitions and nests their own partitions", () => {
    expect(partitionsOf("public.orders", schema).map((t) => t.name)).toEqual(["orders_2024", "orders_2025"]);
    expect(partitionsOf("public.orders_2024", schema).map((t) => t.name)).toEqual(["orders_2024_eu"]);
    expect(partitionsOf("public.customers", schema)).toEqual([]);
  });

  it("never groups a partition under a same-named table of another schema", () => {
    expect(partitionsOf("legacy.orders", schema)).toEqual([]);
  });

  it("returns the shown ancestor chain and stops at a hidden or cross-schema parent", () => {
    expect(partitionAncestors("public", "orders_2024_eu", schema)).toEqual(["orders", "orders_2024"]);
    expect(partitionAncestors("public", "orders_2024", schema)).toEqual(["orders"]);
    expect(partitionAncestors("public", "customers", schema)).toEqual([]);
    expect(partitionAncestors("public", "foreign", schema)).toEqual([]);
    const hiddenRoot = schema.filter((entry) => entry.name !== "orders");
    expect(partitionAncestors("public", "orders_2024", hiddenRoot)).toEqual([]);
    expect(partitionAncestors("public", "orders_2024_eu", hiddenRoot)).toEqual(["orders_2024"]);
    const cyclic = [table("a", "public.b"), table("b", "public.a")];
    expect(partitionAncestors("public", "a", cyclic)).toEqual(["b"]);
  });
});
