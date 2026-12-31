import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginInfo } from "@/bindings";
import { registerAction } from "@/platform/actions";
import { DatabaseView } from "@/features/database/DatabaseView";
import { nodeMenu } from "@/features/database/treeMenu";
import { useDatabase } from "@/features/database/store";
import type { DbNode } from "@/features/database/nodes";
import { defineBuiltinUiPoints } from "../points";
import { clearUiContributions, syncUiContributions } from "../projection";
import type { DatabaseTableContext } from "@/workbench/contributions";
import { pluginDatabaseTableMenuItems } from "../uiPoints";

const initialDatabase = useDatabase.getState();
let stop: () => void;
let offs: (() => void)[];
beforeEach(() => {
  stop = defineBuiltinUiPoints();
  offs = [];
});
afterEach(() => {
  useDatabase.setState(initialDatabase, true);
  clearUiContributions();
  stop();
  offs.forEach((off) => off());
});
const plugin = { id: "mapper", name: "Mapper generator", enabled: true, status: "active", icon: null } as PluginInfo;
const table: DatabaseTableContext = {
  sourceId: "pg:inventory",
  catalog: null,
  schema: "public",
  table: "users",
  kind: "table",
  driver: "postgres",
};
function contribute(when?: string) {
  offs.push(registerAction({ id: "plugin.mapper.generate", title: "Generate mapper", run: () => {} }));
  syncUiContributions(
    [
      {
        pluginId: "mapper",
        point: "menus",
        key: "database.table.context/generate",
        decl: {
          menu: "database.table.context",
          command: "generate",
          submenu: "Generate",
          when,
        },
      },
    ],
    [plugin],
  );
}
describe("database table plugin menu", () => {
  it("passes only non-secret table identities and checks when for every selected table", () => {
    contribute("databaseDriver == postgres && databaseObjectKind == table && databaseSelectionCount == 1");
    const [entry] = pluginDatabaseTableMenuItems([table]);
    expect(entry).toEqual({
      kind: "action",
      action: "plugin.mapper.generate",
      arg: JSON.stringify({ tables: [table] }),
    });
    expect(pluginDatabaseTableMenuItems([])).toEqual([]);
    expect(pluginDatabaseTableMenuItems([table, { ...table, table: "orders" }])).toEqual([]);
    expect(pluginDatabaseTableMenuItems([{ ...table, kind: "view" }])).toEqual([]);
    expect(pluginDatabaseTableMenuItems([{ ...table, driver: "mysql" }])).toEqual([]);
  });
  it("strips extra fields instead of serializing connection settings", () => {
    contribute();
    const injected = { ...table, password: "do-not-send", host: "private-host", url: "private-url" };
    const [entry] = pluginDatabaseTableMenuItems([injected]);
    expect(entry).toMatchObject({ arg: JSON.stringify({ tables: [table] }) });
  });
  it("appends commands to built-in table menus and retains a multi-catalog selection", () => {
    contribute();
    useDatabase.setState({ sources: [{ id: "duck", name: "Local", driver: "jdbc", vendor: "duckdb" }] });
    const a: DbNode = {
      kind: "table",
      key: "duck/a/main/users",
      id: "duck",
      catalog: "a",
      schema: "main",
      table: { name: "users", kind: "table" },
    };
    const b: DbNode = { ...a, key: "duck/b/main/users", catalog: "b" };
    const items = nodeMenu(a, [a, b]);
    expect(items.length).toBeGreaterThan(1);
    const entry = items.at(-1)!;
    expect(entry).toMatchObject({ action: "plugin.mapper.generate" });
    if (entry.kind !== "action") throw new Error("expected command");
    expect(JSON.parse(entry.arg as string).tables).toEqual([
      { sourceId: "duck", catalog: "a", schema: "main", table: "users", kind: "table", driver: "jdbc" },
      { sourceId: "duck", catalog: "b", schema: "main", table: "users", kind: "table", driver: "jdbc" },
    ]);
    expect(
      nodeMenu(a, [{ kind: "schema", key: "duck/main", id: "duck", schema: "main" }, a]).some(
        (item) => item.kind === "action" && item.action === "plugin.mapper.generate",
      ),
    ).toBe(false);
  });

  it("supports database.source.context, database.schema.context, and database.column.context without mixing kinds", () => {
    offs.push(registerAction({ id: "plugin.mapper.srcCmd", title: "Source Cmd", run: () => {} }));
    offs.push(registerAction({ id: "plugin.mapper.schemaCmd", title: "Schema Cmd", run: () => {} }));
    offs.push(registerAction({ id: "plugin.mapper.colCmd", title: "Column Cmd", run: () => {} }));
    syncUiContributions(
      [
        {
          pluginId: "mapper",
          point: "menus",
          key: "database.source.context/srcCmd",
          decl: {
            menu: "database.source.context",
            command: "srcCmd",
            when: "databaseDriver == postgres && !databaseReadOnly",
          },
        },
        {
          pluginId: "mapper",
          point: "menus",
          key: "database.schema.context/schemaCmd",
          decl: {
            menu: "database.schema.context",
            command: "schemaCmd",
            when: "databaseSchema == public",
          },
        },
        {
          pluginId: "mapper",
          point: "menus",
          key: "database.column.context/colCmd",
          decl: {
            menu: "database.column.context",
            command: "colCmd",
            when: "databaseTable == users && databaseColumn == id",
          },
        },
      ],
      [plugin],
    );
    useDatabase.setState({
      sources: [{ id: "pg", name: "Primary", driver: "postgres", readOnly: false }],
    });

    const srcNode: DbNode = {
      kind: "source",
      key: "pg",
      source: { id: "pg", name: "Primary", driver: "postgres", readOnly: false },
    };
    const schemaNode: DbNode = { kind: "schema", key: "pg/public", id: "pg", schema: "public" };
    const colNode: DbNode = {
      kind: "column",
      key: "pg/public/users/id",
      id: "pg",
      schema: "public",
      table: "users",
      column: { name: "id", dataType: "bigint", nullable: false, default: null, primaryKey: true },
      foreignKey: false,
    };

    expect(nodeMenu(srcNode, [srcNode]).at(-1)).toMatchObject({
      kind: "action",
      action: "plugin.mapper.srcCmd",
      arg: JSON.stringify({ sources: [{ sourceId: "pg", name: "Primary", driver: "postgres", readOnly: false }] }),
    });
    expect(nodeMenu(schemaNode, [schemaNode]).at(-1)).toMatchObject({
      kind: "action",
      action: "plugin.mapper.schemaCmd",
      arg: JSON.stringify({
        schemas: [{ sourceId: "pg", catalog: null, schema: "public", kind: "schema", driver: "postgres" }],
      }),
    });
    expect(nodeMenu(colNode, [colNode]).at(-1)).toMatchObject({
      kind: "action",
      action: "plugin.mapper.colCmd",
      arg: JSON.stringify({
        columns: [
          {
            sourceId: "pg",
            catalog: null,
            schema: "public",
            table: "users",
            column: "id",
            typeName: "bigint",
            nullable: false,
            primaryKey: true,
            foreignKey: false,
            driver: "postgres",
          },
        ],
      }),
    });
    // Mixed selection should suppress all plugin items.
    expect(
      nodeMenu(colNode, [colNode, schemaNode]).some((i) => i.kind === "action" && i.action.startsWith("plugin.")),
    ).toBe(false);
  });

  describe("database.toolbar", () => {
    const pg = { id: "pg", name: "Primary", driver: "postgres", readOnly: false } as const;
    const source: DbNode = { kind: "source", key: "pg", source: pg };
    const orders: DbNode = {
      kind: "table",
      key: "pg/public/orders",
      id: "pg",
      schema: "public",
      table: { name: "orders", kind: "table" },
    };
    const folder: DbNode = { kind: "prefixGroup", key: "pg/public/group" } as DbNode;
    const sourceArg = { sourceId: "pg", name: "Primary", driver: "postgres", readOnly: false };
    const tableArg = {
      sourceId: "pg",
      catalog: null,
      schema: "public",
      table: "orders",
      kind: "table",
      driver: "postgres",
    };
    const nothing = { sources: [], schemas: [], tables: [], columns: [] };
    let args: unknown[];

    const show = (when?: string) => {
      args = [];
      // The test setup gives every element the toolbar's width; a button takes 22px.
      const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(22);
      offs.push(() => width.mockRestore());
      offs.push(registerAction({ id: "plugin.mapper.migrate", title: "Migrate", run: (c) => void args.push(c.arg) }));
      useDatabase.setState({ loaded: true, sources: [pg] });
      act(() =>
        syncUiContributions(
          [
            {
              pluginId: "mapper",
              point: "menus",
              key: "database.toolbar/migrate",
              decl: { menu: "database.toolbar", command: "migrate", when },
            },
          ],
          [plugin],
        ),
      );
      render(<DatabaseView />);
    };
    const pick = (...selectedNodes: DbNode[]) =>
      act(() => useDatabase.setState({ selectedNodes, selectedNode: selectedNodes.at(-1) ?? null }));
    const press = () => {
      fireEvent.click(screen.getByRole("button", { name: "Migrate" }));
      return JSON.parse(args.at(-1) as string) as unknown;
    };

    it("passes the selected nodes by kind, and empty lists without one it knows", () => {
      show();
      expect(press()).toEqual(nothing);
      pick(source);
      expect(press()).toEqual({ ...nothing, sources: [sourceArg] });
      pick(source, orders);
      expect(press()).toEqual({ ...nothing, sources: [sourceArg], tables: [tableArg] });
      pick(orders, folder);
      expect(press()).toEqual(nothing);
    });

    it("shows the button while its when holds for every selected node", () => {
      show("databaseObjectKind == source || databaseSelectionCount == 0");
      const shown = () => screen.queryAllByRole("button", { name: "Migrate" }).length;
      expect(shown()).toBe(1);
      pick(source);
      expect(shown()).toBe(1);
      pick(source, orders);
      expect(shown()).toBe(0);
    });

    it("follows a selected data source that is edited or removed", () => {
      show("!databaseReadOnly");
      pick(source);
      act(() => useDatabase.setState({ sources: [{ ...pg, name: "Renamed" }] }));
      expect(press()).toEqual({ ...nothing, sources: [{ ...sourceArg, name: "Renamed" }] });
      act(() => useDatabase.setState({ sources: [{ ...pg, readOnly: true }] }));
      expect(screen.queryAllByRole("button", { name: "Migrate" })).toHaveLength(0);
      act(() => useDatabase.setState({ sources: [] }));
      expect(press()).toEqual(nothing);
    });
  });
});
