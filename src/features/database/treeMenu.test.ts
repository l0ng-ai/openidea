import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAction } from "@/platform/actions";
import type { MenuItem } from "@/ui";
import type { DbNode } from "./nodes";
import { useDatabase } from "./store";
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

describe("the menu of a prefix group", () => {
  const group: DbNode = {
    kind: "prefixGroup",
    key: "pg/public/tables/:order_",
    id: "pg",
    schema: "public",
    prefix: "order_",
    members: [
      {
        kind: "table",
        key: "pg/public/tables/order_items",
        id: "pg",
        schema: "public",
        table: { name: "order_items", kind: "table" },
      },
    ],
  };

  it("only refreshes, and Drop from the keyboard does nothing", () => {
    expect(nodeMenu(group)).toEqual([{ kind: "action", action: "db.refresh", arg: group }]);
    useDatabase.setState({ selectedNode: group, selectedNodes: [group] });
    void getAction("db.drop")!.run({} as never);
    expect(useDatabase.getState().dialog).toBeNull();
    useDatabase.setState({ selectedNode: null, selectedNodes: [] });
  });
});
