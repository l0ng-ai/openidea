import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAction } from "@/platform/actions";
import type { MenuItem } from "@/ui";
import type { DbNode } from "./nodes";
import { tablesKey, useDatabase } from "./store";
import { registerDatabaseTreeActions } from "./treeActions";
import { nodeMenu } from "./treeMenu";

const flat = (items: readonly MenuItem[]): MenuItem[] =>
  items.flatMap((item) => ("submenu" in item && Array.isArray(item.submenu) ? flat(item.submenu) : [item]));

let dispose: () => void;
beforeEach(() => {
  dispose = registerDatabaseTreeActions();
  useDatabase.setState({ sources: [{ id: "pg", name: "Shop", driver: "postgres" }], dialog: null });
});
afterEach(() => {
  dispose();
  useDatabase.setState({ sources: [], dialog: null });
});

describe("a foreign table's menu", () => {
  it("offers and runs what a table's does", () => {
    const node: DbNode = {
      kind: "table",
      id: "pg",
      schema: "reporting",
      key: "pg/reporting/foreignTables/orders",
      table: { name: "orders", kind: "foreignTable" },
    };
    const opened: Record<string, string | undefined> = {};
    for (const item of flat(nodeMenu(node))) {
      if (!("action" in item) || item.disabled) continue;
      if (!["db.newColumn", "db.modifyTable", "db.rename", "db.importData", "db.truncate"].includes(item.action))
        continue;
      useDatabase.setState({ dialog: null });
      void getAction(item.action)!.run({ arg: item.arg } as never);
      opened[item.action] = useDatabase.getState().dialog?.kind;
    }
    expect(opened).toEqual({
      "db.newColumn": "modifyTable",
      "db.modifyTable": "modifyTable",
      "db.rename": "rename",
      "db.importData": "import",
      "db.truncate": "truncate",
    });
  });
});

describe("the menu of a table that Oracle made itself", () => {
  const at = { id: "ora", schema: "SHOP" };
  const log = { name: "MLOG$_CUSTOMERS", kind: "table" as const, generated: true };
  const column = { name: "ID", dataType: "NUMBER", nullable: false, default: null, primaryKey: false };
  const nodes: DbNode[] = [
    { kind: "table", key: "ora/SHOP/tables/MLOG$_CUSTOMERS", table: log, ...at },
    {
      kind: "column",
      key: "ora/SHOP/tables/MLOG$_CUSTOMERS/columns/ID",
      column,
      foreignKey: false,
      table: log.name,
      ...at,
    },
  ];
  const changes = ["db.newColumn", "db.modifyTable", "db.rename", "db.drop"];

  it.each(nodes)("offers no change to its $kind, from the menu or the keyboard", (node) => {
    useDatabase.setState({
      sources: [{ id: "ora", name: "Shop", driver: "oracle" }],
      tables: { [tablesKey("ora", "SHOP")]: { status: "ok", value: [log] } },
      selectedNode: node,
      selectedNodes: [node],
    });
    const enabled = flat(nodeMenu(node)).flatMap((item) => ("action" in item && !item.disabled ? [item.action] : []));
    expect(enabled.filter((action) => changes.includes(action))).toEqual([]);
    expect(enabled).toContain("db.editData");
    for (const action of changes) void getAction(action)!.run({} as never);
    expect(useDatabase.getState().dialog).toBeNull();
    useDatabase.setState({ tables: {}, selectedNode: null, selectedNodes: [] });
  });

  it("drops an index added to it, but does not modify the table from there", () => {
    const index: DbNode = {
      kind: "index",
      key: "ora/SHOP/tables/MLOG$_CUSTOMERS/indexes/LOG_IX",
      index: { name: "LOG_IX", columns: ["ID"], unique: false },
      table: log.name,
      ...at,
    };
    useDatabase.setState({
      sources: [{ id: "ora", name: "Shop", driver: "oracle" }],
      tables: { [tablesKey("ora", "SHOP")]: { status: "ok", value: [log] } },
      selectedNode: index,
      selectedNodes: [index],
    });
    const opened = ["db.newColumn", "db.modifyTable", "db.drop"].map((action) => {
      void getAction(action)!.run({} as never);
      return useDatabase.getState().dialog?.kind;
    });
    expect(opened).toEqual([undefined, undefined, "drop"]);
    useDatabase.setState({ tables: {}, selectedNode: null, selectedNodes: [] });
  });
});

describe("the menu of a row with nothing in the database behind it", () => {
  const inSchema = { id: "pg", schema: "public" };
  const schema = { kind: "schema" as const, key: "pg/public", ...inSchema };
  const table = {
    kind: "table" as const,
    key: "pg/public/tables/order_items",
    id: "pg",
    schema: "public",
    table: { name: "order_items", kind: "table" as const },
  };
  const groups: [string, DbNode][] = [
    ["query files", { kind: "queryFiles", key: "pg/:files", id: "pg", files: ["/work/a.sql"] }],
    [
      "databases and schemas",
      { kind: "namespaces", key: "pg/:schemas", id: "pg", label: "schemas", members: [schema] },
    ],
    [
      "a prefix",
      {
        kind: "prefixGroup",
        key: "pg/public/tables/:order_",
        id: "pg",
        schema: "public",
        prefix: "order_",
        members: [table],
      },
    ],
    ["server objects", { kind: "serverObjects", key: "pg/:server", id: "pg", scope: "server" }],
    [
      "one kind of server objects",
      { kind: "serverFolder", key: "pg/:server/role", id: "pg", objectKind: "role", objects: [], empty: true },
    ],
    [
      "one kind of table elements",
      { kind: "elementFolder", key: "pg/public/:keys", group: "keys", members: [], empty: true, ...inSchema },
    ],
  ];

  it("copies the name of a server object, and has nothing that writes SQL for it", () => {
    const role: DbNode = {
      kind: "serverObject",
      key: "pg/:server/role/Report Reader",
      id: "pg",
      objectKind: "role",
      object: { name: "Report Reader" },
    };
    expect(nodeMenu(role)).toEqual([
      { kind: "action", action: "db.copyReference", label: "Copy Name", arg: role },
      { kind: "action", action: "db.refresh", arg: role },
    ]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    void getAction("db.copyReference")!.run({ arg: role } as never);
    vi.unstubAllGlobals();
    expect(writeText).toHaveBeenCalledWith("Report Reader");
  });

  it("copies the paths of the selected query files", () => {
    const file = (path: string): DbNode => ({ kind: "queryFile", key: `pg/:files/${path}`, id: "pg", path });
    const [first, second] = [file("/work/a.sql"), file("/work/b.sql")];
    expect(nodeMenu(first!, [first!, second!])).toEqual([
      {
        kind: "action",
        action: "project.copyPath",
        label: "Copy Path",
        arg: { kind: "absolute", paths: ["/work/a.sql", "/work/b.sql"] },
      },
      { kind: "action", action: "db.refresh", arg: first },
    ]);
  });

  it.each(groups)("only refreshes %s", (_name, node) => {
    expect(nodeMenu(node)).toEqual([{ kind: "action", action: "db.refresh", arg: node }]);
  });

  it.each(groups)("keeps Drop from the keyboard away from %s", (_name, node) => {
    useDatabase.setState({ selectedNode: node, selectedNodes: [node] });
    void getAction("db.drop")!.run({} as never);
    expect(useDatabase.getState().dialog).toBeNull();
    useDatabase.setState({ selectedNode: null, selectedNodes: [] });
  });
});
