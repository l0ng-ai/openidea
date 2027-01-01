import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAction } from "@/platform/actions";
import { commands, type DataSource, type DbColumnInfo, type DbForeignKey, type DbTableDetails } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { confirm } from "@/workbench/messages";
import { DatabaseView } from "./DatabaseView";
import type { DbNode } from "./nodes";
import { ObjectDialogs } from "./ObjectDialogs";
import { detailsKey, schemasKey, tablesKey, useDatabase } from "./store";
import { registerDatabaseTreeActions } from "./treeActions";
import { nodeMenu } from "./treeMenu";

vi.mock("@/workbench/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/messages")>()),
  confirm: vi.fn(async () => true),
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 24,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 24, key: index })),
    scrollToIndex: () => {},
    measure: () => {},
  }),
}));

const col = (name: string, primaryKey = false): DbColumnInfo => ({
  name,
  dataType: "integer",
  nullable: false,
  default: null,
  primaryKey,
});
const key = (column: string, refTable: string, refColumn = "id") => ({
  schema: "public",
  table: "orders",
  columns: [column],
  refSchema: "public",
  refTable,
  refColumns: [refColumn],
});
const details = (columns: DbColumnInfo[], foreignKeys: DbForeignKey[] = []) => ({
  status: "ok" as const,
  value: { columns, foreignKeys, indexes: [], triggers: [] } satisfies DbTableDetails,
});
const orders: DbNode = {
  kind: "table",
  key: "pg/public/tables/orders",
  id: "pg",
  schema: "public",
  table: { name: "orders", kind: "table" },
};

let saved: DataSource[];
let dispose: () => void;
beforeEach(() => {
  saved = [{ id: "pg", name: "Shop", driver: "postgres", readOnly: true, options: { singleDatabase: true } }];
  useProject.setState({ project: { name: "p", root: "/p", trusted: true } as never });
  vi.spyOn(commands, "dbConnected").mockResolvedValue({ status: "ok", data: ["pg"] });
  vi.spyOn(commands, "dbSources").mockImplementation(async () => ({ status: "ok", data: saved as never }));
  vi.spyOn(commands, "dbSaveSources").mockImplementation(async (next) => {
    saved = next;
    return { status: "ok", data: null };
  });
  dispose = registerDatabaseTreeActions();
  const table = (name: string) => ({ name, kind: "table" as const });
  useDatabase.setState({
    loaded: true,
    foldersLoaded: true,
    folders: [],
    sources: saved,
    connected: new Set(["pg"]),
    completion: {},
    databases: {},
    schemas: { [schemasKey("pg")]: { status: "ok", value: ["public"] } },
    tables: {
      [tablesKey("pg", "public")]: { status: "ok", value: ["orders", "customers", "regions"].map(table) },
    },
    details: {
      [detailsKey("pg", "public", "orders")]: details(
        [col("id", true), col("customer_id"), col("region")],
        [key("region", "regions")],
      ),
      [detailsKey("pg", "public", "customers")]: details([col("id", true), col("code")]),
      [detailsKey("pg", "public", "regions")]: details([col("id", true)]),
    },
    dialog: null,
    selectedNode: null,
    selectedNodes: [],
    treeExpanded: new Set(),
  });
});
afterEach(() => {
  dispose();
  vi.restoreAllMocks();
  useDatabase.setState({ dialog: null, sources: [] });
});

const pick = (label: string, option: string, at = 0) => {
  fireEvent.click(screen.getAllByRole("button", { name: label })[at]!);
  fireEvent.click(within(screen.getByRole("listbox")).getByText(option, { exact: true }));
};
const open = (column?: string) => {
  render(<ObjectDialogs />);
  act(() =>
    useDatabase.setState({ dialog: { kind: "virtualKey", id: "pg", schema: "public", table: "orders", column } }),
  );
};
const ok = () => screen.getByRole("button", { name: "OK" });

describe("Add Virtual Foreign Key", () => {
  it("starts with the column it was opened on and the referenced table's primary key, and saves both", async () => {
    open("customer_id");
    expect(ok()).toBeDisabled();
    pick("Referenced table", "customers");
    expect(ok()).toBeEnabled();
    fireEvent.click(ok());
    await waitFor(() => expect(useDatabase.getState().dialog).toBeNull());
    expect(saved[0]!.virtualForeignKeys).toEqual([key("customer_id", "customers")]);
    expect(useDatabase.getState().connected.has("pg")).toBe(true);
  });

  it("names the database when the table is not in the connected one", async () => {
    render(<ObjectDialogs />);
    const { schemas, tables, details: all } = useDatabase.getState();
    const other = <T,>(m: Record<string, T>) =>
      Object.fromEntries(Object.entries(m).map(([k, v]) => [k.replace(/^pg/, "pg:archive"), v]));
    act(() =>
      useDatabase.setState({
        schemas: { ...schemas, ...other(schemas) },
        tables: { ...tables, ...other(tables) },
        details: { ...all, ...other(all) },
        dialog: { kind: "virtualKey", id: "pg:archive", schema: "public", table: "orders", column: "customer_id" },
      }),
    );
    pick("Referenced table", "customers");
    fireEvent.click(ok());
    await waitFor(() => expect(useDatabase.getState().dialog).toBeNull());
    expect(saved[0]!.virtualForeignKeys).toEqual([{ database: "archive", ...key("customer_id", "customers") }]);
  });

  it("refuses a key the table already has and a column used twice", () => {
    open("region");
    pick("Referenced table", "regions");
    expect(screen.getByRole("alert")).toHaveTextContent("already has a foreign key");
    expect(ok()).toBeDisabled();
    pick("Referenced table", "customers");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add Column" }));
    expect(ok()).toBeDisabled();
    pick("Column", "region", 1);
    pick("Referenced column", "code", 1);
    expect(screen.getByRole("alert")).toHaveTextContent("only once");
    pick("Column", "customer_id", 1);
    expect(ok()).toBeEnabled();
  });

  it("stays open with the reason when the data source cannot be saved", async () => {
    vi.spyOn(commands, "dbSaveSources").mockRejectedValue(new Error("disk full"));
    open("customer_id");
    pick("Referenced table", "customers");
    fireEvent.click(ok());
    expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
    expect(useDatabase.getState().dialog).not.toBeNull();
  });

  it("reports a remote server that drops the setting", async () => {
    vi.spyOn(commands, "dbSaveSources").mockResolvedValue({ status: "ok", data: null });
    open("customer_id");
    pick("Referenced table", "customers");
    fireEvent.click(ok());
    expect(await screen.findByRole("alert")).toHaveTextContent("was not saved");
  });
});

describe("virtual foreign keys in the Database tree", () => {
  const group = "pg/public/tables/orders/virtualForeignKeys";
  const show = (virtualForeignKeys: DataSource["virtualForeignKeys"]) => {
    saved = [{ ...saved[0]!, virtualForeignKeys }];
    useDatabase.setState({
      sources: saved,
      treeExpanded: new Set(["pg", "pg/public", "pg/public/tables", "pg/public/tables/orders", group]),
    });
    render(<DatabaseView />);
  };

  it("are listed with the ones nothing follows struck through", () => {
    show([key("customer_id", "customers"), key("dropped", "customers")]);
    expect(screen.getByText("foreign-key #1").className).not.toContain("unusedKey");
    expect(screen.getByText("foreign-key #2").className).toContain("unusedKey");
    expect(screen.getByText("(customer_id) → customers (id)")).toBeInTheDocument();
  });

  it("say in their tooltip what they link and why nothing follows them", () => {
    const column = (name: string) => ({ name, dataType: "integer", nullable: false, primaryKey: false });
    const table = (name: string, ...columns: string[]) =>
      ({ schema: "public", name, kind: "table", columns: columns.map(column) }) as never;
    const tables = [table("orders", "id", "customer_id", "region"), table("customers", "id")];
    useDatabase.setState({ completion: { pg: { defaultSchema: "public", tables, foreignKeys: [] } } });
    const used = key("customer_id", "customers");
    show([used, key("gone", "customers"), key("id", "coupons"), key("id", "customers", "gone"), { ...used }]);
    const tip = (n: number) => screen.getByText(`foreign-key #${n}`).closest("[title]")!.getAttribute("title");
    expect(tip(1)).toMatch(/^\(customer_id\) → customers \(id\)\nVirtual foreign key:/);
    expect(tip(2)).toContain("\nNot in use: column orders.gone was not found.");
    expect(tip(3)).toBe("(id) → coupons (id)\nNot in use: table coupons was not found.");
    expect(tip(4)).toContain("column customers.gone was not found");
    expect(tip(5)).toContain("already has a foreign key with these columns");
  });

  it("are removed with Drop after a confirmation, also when unused", async () => {
    show([key("customer_id", "customers"), key("dropped", "customers")]);
    fireEvent.mouseDown(screen.getByText("foreign-key #2"));
    fireEvent.click(screen.getByText("foreign-key #2"));
    await act(async () => void getAction("db.drop")!.run({} as never));
    expect(confirm).toHaveBeenCalledOnce();
    expect(saved[0]!.virtualForeignKeys).toEqual([key("customer_id", "customers")]);
    expect(screen.queryByText("foreign-key #2")).toBeNull();
  });

  it("can be added on tables, views and columns, not in a DuckDB attachment", () => {
    const offers = (n: DbNode) => JSON.stringify(nodeMenu(n)).includes("db.newVirtualForeignKey");
    const at = { id: "pg", schema: "public", table: "orders" };
    expect(offers(orders)).toBe(true);
    expect(offers({ ...orders, table: { name: "recent", kind: "view" } } as DbNode)).toBe(true);
    expect(offers({ kind: "column", key: "c", column: col("region"), foreignKey: false, ...at })).toBe(true);
    expect(offers({ ...orders, catalog: "attached" } as DbNode)).toBe(false);
  });
});
