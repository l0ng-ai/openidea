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
