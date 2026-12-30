import { afterEach, describe, expect, it } from "vitest";
import type { DbCompletion, DbCompletionTable, DbForeignKey } from "@/platform/ipc";
import { analyze } from "./sql/analyze";
import { sqlCandidates } from "./sql/complete";
import { useDatabase } from "./store";
import { declaredKeys, relationModel, virtualKeysOf, withVirtualKeys } from "./virtualKeys";

const fk = (table: string, columns: string[], refTable: string, refColumns = ["id"]): DbForeignKey => ({
  schema: "public",
  table,
  columns,
  refSchema: "public",
  refTable,
  refColumns,
});
const table = (name: string, ...columns: string[]) =>
  ({
    schema: "public",
    name,
    kind: "table",
    columns: columns.map((c) => ({ name: c, dataType: "integer", nullable: true, primaryKey: false })),
  }) as unknown as DbCompletionTable;
const real = fk("orders", ["customer"], "customers");
const model: DbCompletion = {
  defaultSchema: "public",
  tables: [table("customers", "id", "region"), table("orders", "id", "customer", "region"), table("audit", "actor")],
  foreignKeys: [real],
};
const actor = fk("audit", ["actor"], "customers");

afterEach(() => useDatabase.setState({ completion: {}, databases: {}, sources: [] }));

describe("virtual foreign keys", () => {
  it("join the real keys of the schema model, which itself stays as the database has it", () => {
    expect(withVirtualKeys(model, [actor]).foreignKeys).toEqual([real, actor]);
    expect(model.foreignKeys).toEqual([real]);
    expect(withVirtualKeys(model)).toBe(model);
  });

  it("are left out when a real or another virtual key says the same, whatever the column order", () => {
    const pair = fk("orders", ["customer", "region"], "customers", ["id", "region"]);
    const swapped = fk("orders", ["region", "customer"], "customers", ["region", "id"]);
    expect(withVirtualKeys(model, [{ ...real }, pair, swapped]).foreignKeys).toEqual([real, pair]);
  });

  it("are left out when a table or column is gone or the columns don't pair up", () => {
    const stale = [
      fk("audit", ["dropped"], "customers"),
      fk("audit", ["actor"], "customers", ["dropped"]),
      fk("audit", ["actor"], "dropped"),
      fk("audit", ["actor"], "customers", ["id", "region"]),
      fk("audit", [], "customers", []),
    ];
    expect(withVirtualKeys(model, stale)).toBe(model);
  });

  it("of one table are those its details don't have already", () => {
    const column = { name: "customer", dataType: "integer", nullable: true, primaryKey: false, default: null };
    const details = { columns: [column], foreignKeys: [real] };
    const other = fk("orders", ["customer"], "accounts");
    const keys = [{ ...real }, other, actor, fk("orders", ["dropped"], "accounts")];
    expect(virtualKeysOf("public", "orders", details, keys)).toEqual([other]);
  });

  it("are offered as a JOIN, for their own connection target only", () => {
    useDatabase.setState({
      completion: { pg: model, "pg:other": model },
      sources: [{ id: "pg", virtualForeignKeys: [actor] }],
    });
    const sql = "select * from audit a join ";
    const joins = (id: string) =>
      sqlCandidates({ model: relationModel(id), analysis: analyze(sql, sql.length, "postgres"), driver: "postgres" })
        .filter((c) => c.kind === "join")
        .map((c) => c.label.toLowerCase());
    expect(joins("pg")).toEqual(["customers c on a.actor = c.id"]);
    expect(joins("pg:other")).toEqual([]);
    expect(relationModel("unloaded")).toBeNull();
  });

  it("belong to the connected database unless they name another one", () => {
    const archive = { ...actor, database: "archive" };
    const app = { ...actor, database: "app" };
    useDatabase.setState({
      sources: [{ id: "pg", virtualForeignKeys: [actor, archive, app] }],
      databases: { pg: { status: "ok", value: { current: "app", names: ["app", "archive"] } } },
    });
    expect(declaredKeys("pg")).toEqual([actor, app]);
    expect(declaredKeys("pg:archive")).toEqual([archive]);
    expect(declaredKeys("other")).toEqual([]);
  });
});
