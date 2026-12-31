import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAction } from "@/platform/actions";
import { commands, type DataSource, type DbQueryResult, type DbTableKind } from "@/platform/ipc";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import type { DbNode } from "./nodes";
import { ObjectDialogs } from "./ObjectDialogs";
import { dropObjects, tablesKey, useDatabase } from "./store";
import { registerDatabaseTreeActions } from "./treeActions";
import { nodeMenu } from "./treeMenu";

const tableNode = (
  name: string,
  opts: { id?: string; schema?: string; kind?: DbTableKind; catalog?: string; parent?: string } = {},
): Extract<DbNode, { kind: "table" }> => {
  const id = opts.id ?? "shop";
  const schema = opts.schema ?? "app";
  const kind = opts.kind ?? "table";
  return {
    kind: "table",
    id,
    schema,
    ...(opts.catalog !== undefined ? { catalog: opts.catalog } : {}),
    key: `${id}/${schema}/${kind}/${name}`,
    table: { name, kind, ...(opts.parent !== undefined ? { parent: opts.parent } : {}) },
  };
};

const t1 = tableNode("orders");
const t2 = tableNode("customers");
const t3 = tableNode("invoices");
const v1 = tableNode("active_orders", { kind: "view" });
const v2 = tableNode("open_invoices", { kind: "view" });
const mv1 = tableNode("daily_sales", { kind: "materializedView", id: "pg:main", schema: "public" });
const mv2 = tableNode("monthly_sales", { kind: "materializedView", id: "pg:main", schema: "public" });
const columnNode: DbNode = {
  kind: "column",
  id: "shop",
  schema: "app",
  table: "orders",
  key: "shop/app/orders/id",
  column: { name: "id", dataType: "int", nullable: false, default: null, primaryKey: true },
  foreignKey: false,
};
const schemaNode: DbNode = { kind: "schema", id: "shop", schema: "app", key: "shop/app" };
const folderNode: DbNode = { kind: "folder", id: "shop", schema: "app", folder: "tables", key: "shop/app/tables" };
const sourceNode: DbNode = { kind: "source", key: "shop", source: { id: "shop", name: "Shop", driver: "mysql" } };
const dbNode: DbNode = { kind: "database", id: "pg:other", key: "pg/@other", name: "other", current: false };

const drop = (arg?: unknown) => getAction("db.drop")!.run({ arg } as never);
const menuDrop = (node: DbNode, selection: DbNode[]) =>
  nodeMenu(node, selection).find((item) => "action" in item && item.action === "db.drop") as
    | { label?: string; disabled?: boolean; arg: unknown }
    | undefined;

let dispose: () => void;
let notify: ReturnType<typeof vi.fn<NotificationService["notify"]>>;

const okResult = (statement: string): DbQueryResult => ({
  statement,
  columns: [],
  rows: [],
  affected: 0,
  hasMore: false,
  elapsedMs: 1,
  executionMs: 1,
  truncated: [],
});

beforeEach(() => {
  dispose = registerDatabaseTreeActions();
  notify = vi.fn<NotificationService["notify"]>();
  provideNotificationService({ notify });
  useDatabase.setState({
    sources: [
      { id: "shop", name: "Shop MySQL", driver: "mysql", database: "app" },
      { id: "other", name: "Other MySQL", driver: "mysql", database: "app" },
      { id: "pg", name: "PG Server", driver: "postgres", introspection: { allDatabases: true } },
    ],
    connected: new Set(["shop", "pg:main"]),
    selectedNode: t1,
    selectedNodes: [t1],
    dialog: null,
  });
});

afterEach(() => {
  dispose();
  vi.restoreAllMocks();
});

describe("Drop table/view multi-selection", () => {
  it("shows batch count label in the context menu and snapshots the visible selection for tables, views, and materialized views", async () => {
    const tablesItem = menuDrop(t1, [t1, t2, t3])!;
    expect(tablesItem.disabled).toBe(false);
    expect(tablesItem.label).toBe("Drop 3 Tables…");
    // Even if tree selection changes before dispatch, the menu snapshot wins.
    useDatabase.setState({ selectedNode: t3, selectedNodes: [t3] });
    await drop(tablesItem.arg);
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "shop",
      objects: [
        { kind: "table", schema: "app", name: "orders" },
        { kind: "table", schema: "app", name: "customers" },
        { kind: "table", schema: "app", name: "invoices" },
      ],
    });

    useDatabase.setState({ dialog: null });
    const viewsItem = menuDrop(v1, [v1, v2])!;
    expect(viewsItem.disabled).toBe(false);
    expect(viewsItem.label).toBe("Drop 2 Views…");
    await drop(viewsItem.arg);
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "shop",
      objects: [
        { kind: "view", schema: "app", name: "active_orders" },
        { kind: "view", schema: "app", name: "open_invoices" },
      ],
    });

    useDatabase.setState({ dialog: null });
    const mvItem = menuDrop(mv1, [mv1, mv2])!;
    expect(mvItem.disabled).toBe(false);
    expect(mvItem.label).toBe("Drop 2 Materialized Views…");
    await drop(mvItem.arg);
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "pg:main",
      objects: [
        { kind: "materializedView", schema: "public", name: "daily_sales" },
        { kind: "materializedView", schema: "public", name: "monthly_sales" },
      ],
    });
  });

  it("names foreign tables in the batch label, and drops them together with tables", () => {
    const remote = ["sales_targets", "monthly_totals"].map((name) => tableNode(name, { kind: "foreignTable" }));
    expect(menuDrop(remote[0]!, remote)?.label).toBe("Drop 2 Foreign Tables…");
    const mixed = menuDrop(t1, [t1, remote[0]!])!;
    expect(mixed.disabled).toBe(false);
    expect(mixed.label).toBe("Drop 2 Objects…");
  });

  it("drops tables and views together, views first", async () => {
    const item = menuDrop(t1, [t1, v1, t2])!;
    expect(item.disabled).toBe(false);
    expect(item.label).toBe("Drop 3 Objects…");
    await drop(item.arg);
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "shop",
      objects: [
        { kind: "view", schema: "app", name: "active_orders" },
        { kind: "table", schema: "app", name: "orders" },
        { kind: "table", schema: "app", name: "customers" },
      ],
    });
  });

  it("keeps single table menu label unchanged and targets only the right-clicked table when outside the selection", async () => {
    const item = menuDrop(t3, [t1, t2])!;
    expect(item.disabled).toBe(false);
    expect(item.label).toBeUndefined();
    await drop(item.arg);
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "shop",
      objects: [{ kind: "table", schema: "app", name: "invoices" }],
    });
  });

  it("keyboard Drop uses the tree selection and ignores a deselected lead row", async () => {
    useDatabase.setState({ selectedNode: t3, selectedNodes: [t1, t2] });
    await drop();
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "shop",
      objects: [
        { kind: "table", schema: "app", name: "orders" },
        { kind: "table", schema: "app", name: "customers" },
      ],
    });

    useDatabase.setState({ dialog: null, selectedNode: t1, selectedNodes: [] });
    await drop();
    expect(useDatabase.getState().dialog).toBeNull();
  });

  it.each<[string, DbNode]>([
    ["mixed table and materialized view", tableNode("totals", { kind: "materializedView" })],
    ["different schema", tableNode("customers", { schema: "other_schema" })],
    ["different data source", tableNode("customers", { id: "other" })],
    ["different database on same server", tableNode("customers", { id: "pg:other", schema: "app" })],
    ["attached catalog table", tableNode("customers", { catalog: "ext" })],
    ["table and column", columnNode],
    ["table and schema", schemaNode],
    ["table and folder", folderNode],
    ["table and data source", sourceNode],
    ["table and database", dbNode],
  ])("disables Drop and refuses partial drop for %s from either row or keyboard", async (_label, other) => {
    const selectedNodes = [t1, other];
    useDatabase.setState({ selectedNode: t1, selectedNodes });
    for (const node of selectedNodes) expect(menuDrop(node, selectedNodes)?.disabled ?? true).toBe(true);
    await drop();
    expect(useDatabase.getState().dialog).toBeNull();
    await drop(t1);
    expect(useDatabase.getState().dialog).toBeNull();
    await drop(other);
    expect(useDatabase.getState().dialog).toBeNull();
  });

  it.each<Partial<DataSource>>([{ readOnly: true }, { driver: "jdbc" }])(
    "disables Drop on ineligible data source %j for single and multiple tables",
    async (overrides) => {
      useDatabase.setState({
        sources: [{ id: "shop", name: "Shop", driver: "mysql", database: "app", ...overrides }],
        selectedNode: t1,
        selectedNodes: [t1, t2],
      });
      expect(menuDrop(t1, [t1])?.disabled ?? true).toBe(true);
      expect(menuDrop(t1, [t1, t2])?.disabled ?? true).toBe(true);
      await drop();
      expect(useDatabase.getState().dialog).toBeNull();
      useDatabase.setState({ selectedNodes: [t1] });
      await drop();
      expect(useDatabase.getState().dialog).toBeNull();
    },
  );
});

describe("DropDialog for one object", () => {
  const column = { kind: "column", schema: "app", name: "orders", column: "state" } as const;

  it("shows a failed drop in the dialog without a notification, and clears it on the next try", async () => {
    let fail = true;
    vi.spyOn(commands, "dbExecute").mockImplementation(async (_req, _id, statements) => ({
      status: "ok",
      data: statements.map((statement) =>
        fail
          ? { statement, result: null, error: "a check constraint uses state" }
          : { statement, result: okResult(statement.text), error: null },
      ),
    }));
    vi.spyOn(commands, "dbSchemas").mockResolvedValue({ status: "ok", data: ["app"] });
    vi.spyOn(commands, "dbTables").mockResolvedValue({ status: "ok", data: [] });
    useDatabase.setState({ dialog: { kind: "drop", id: "shop", objects: [column] } });
    render(<ObjectDialogs />);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("alter table app.orders drop column state");
    expect(alert).toHaveTextContent("a check constraint uses state");
    expect(notify).not.toHaveBeenCalled();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(useDatabase.getState().dialog).toBeNull());
    expect(notify).not.toHaveBeenCalled();
  });

  it("notifies when the dialog closed while the statement ran", async () => {
    let finish = () => {};
    vi.spyOn(commands, "dbExecute").mockImplementation(async (_req, _id, statements) => {
      await new Promise<void>((resolve) => (finish = resolve));
      return { status: "ok", data: [{ statement: statements[0]!, result: null, error: "in use" }] };
    });
    useDatabase.setState({ dialog: { kind: "drop", id: "shop", objects: [column] } });
    render(<ObjectDialogs />);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(commands.dbExecute).toHaveBeenCalled());
    useDatabase.setState({ dialog: null });
    finish();
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "in use" })),
    );
  });
});

describe("dropObjects and DropDialog batch execution", () => {
  it("stops on the first failure, reports which objects were dropped and which failed, and retries only the rest", async () => {
    let callCount = 0;
    const executed: string[][] = [];
    vi.spyOn(commands, "dbExecute").mockImplementation(async (_req, _id, statements) => {
      callCount++;
      executed.push(statements.map((s) => s.text));
      if (callCount === 1) {
        return {
          status: "ok",
          data: [
            { statement: statements[0]!, result: okResult(statements[0]!.text), error: null },
            {
              statement: statements[1]!,
              result: null,
              error: "Cannot drop table customers: referenced by foreign key",
            },
          ],
        };
      }
      return {
        status: "ok",
        data: statements.map((statement) => ({
          statement,
          result: okResult(statement.text),
          error: null,
        })),
      };
    });
    vi.spyOn(commands, "dbSchemas").mockResolvedValue({ status: "ok", data: ["app"] });
    vi.spyOn(commands, "dbTables").mockResolvedValue({ status: "ok", data: [] });

    useDatabase.setState({
      dialog: {
        kind: "drop",
        id: "shop",
        objects: [
          { kind: "table", schema: "app", name: "orders" },
          { kind: "table", schema: "app", name: "customers" },
          { kind: "table", schema: "app", name: "invoices" },
        ],
      },
    });
    render(<ObjectDialogs />);

    expect(screen.getByText("orders, customers, invoices")).toBeInTheDocument();
    expect(screen.getByLabelText("Preview SQL")).toHaveTextContent(
      "drop table app.orders; drop table app.customers; drop table app.invoices;",
    );

    fireEvent.click(screen.getByRole("button", { name: "OK" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Dropped: orders"));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Failed on customers: Cannot drop table customers: referenced by foreign key",
    );
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        title: "Dropped 1 of 3; failed on customers",
        body: "Dropped: orders\nCannot drop table customers: referenced by foreign key",
      }),
    );
    // Remaining objects stay in the dialog and Preview SQL only shows the unexecuted remainder.
    expect(screen.getByText("customers, invoices")).toBeInTheDocument();
    expect(screen.getByLabelText("Preview SQL")).toHaveTextContent(
      "drop table app.customers; drop table app.invoices;",
    );

    // Retrying executes only the remaining 2 statements and closes the dialog.
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(useDatabase.getState().dialog).toBeNull());
    expect(executed).toEqual([
      ["drop table app.orders", "drop table app.customers", "drop table app.invoices"],
      ["drop table app.customers", "drop table app.invoices"],
    ]);
  });

  it("reports failure clearly when the very first table in a batch fails (0 dropped)", async () => {
    vi.spyOn(commands, "dbExecute").mockImplementation(async (_req, _id, statements) => ({
      status: "ok",
      data: [{ statement: statements[0]!, result: null, error: "permission denied" }],
    }));

    const result = await dropObjects("shop", [
      { name: "orders", sql: "drop table app.orders;" },
      { name: "customers", sql: "drop table app.customers;" },
    ]);
    expect(result).toEqual({ dropped: [], failed: { name: "orders", error: "permission denied" } });
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        title: "Failed to drop orders",
        body: "permission denied",
      }),
    );
  });

  it("prunes dropped tables from selectedNodes and selectedNode so subsequent Delete matches visible rows", async () => {
    vi.spyOn(commands, "dbExecute").mockImplementation(async (_req, _id, statements) => ({
      status: "ok",
      data: [
        { statement: statements[0]!, result: okResult(statements[0]!.text), error: null },
        { statement: statements[1]!, result: null, error: "locked" },
      ],
    }));
    vi.spyOn(commands, "dbSchemas").mockResolvedValue({ status: "ok", data: ["app"] });
    vi.spyOn(commands, "dbTables").mockResolvedValue({
      status: "ok",
      data: [
        { name: "customers", kind: "table" },
        { name: "invoices", kind: "table" },
      ],
    });

    useDatabase.setState({ selectedNode: t1, selectedNodes: [t1, t2, t3] });
    await dropObjects("shop", [
      { name: "orders", sql: "drop table app.orders;", object: { kind: "table", schema: "app", name: "orders" } },
      {
        name: "customers",
        sql: "drop table app.customers;",
        object: { kind: "table", schema: "app", name: "customers" },
      },
      { name: "invoices", sql: "drop table app.invoices;", object: { kind: "table", schema: "app", name: "invoices" } },
    ]);
    expect(useDatabase.getState().selectedNodes.map((n) => n.key)).toEqual([t2.key, t3.key]);
    expect(useDatabase.getState().selectedNode?.key).toBe(t2.key);

    // Pressing Delete now targets only the remaining 2 tables.
    await drop();
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "shop",
      objects: [
        { kind: "table", schema: "app", name: "customers" },
        { kind: "table", schema: "app", name: "invoices" },
      ],
    });

    // Dropping the remaining 2 tables clears selection completely so Delete becomes a no-op.
    vi.spyOn(commands, "dbExecute").mockImplementation(async (_req, _id, statements) => ({
      status: "ok",
      data: statements.map((statement) => ({ statement, result: okResult(statement.text), error: null })),
    }));
    useDatabase.setState({ dialog: null });
    await dropObjects("shop", [
      {
        name: "customers",
        sql: "drop table app.customers;",
        object: { kind: "table", schema: "app", name: "customers" },
      },
      { name: "invoices", sql: "drop table app.invoices;", object: { kind: "table", schema: "app", name: "invoices" } },
    ]);
    expect(useDatabase.getState().selectedNodes).toEqual([]);
    expect(useDatabase.getState().selectedNode).toBeNull();
    await drop();
    expect(useDatabase.getState().dialog).toBeNull();
  });

  it("does not report dropped tables or poison retries on PostgreSQL manual-commit failure", async () => {
    const rollback = vi.spyOn(commands, "dbFinishTransaction").mockResolvedValue({ status: "ok", data: "rolledBack" });
    vi.spyOn(commands, "dbExecute").mockImplementation(async (_req, _id, statements) => ({
      status: "ok",
      data: [
        { statement: statements[0]!, result: okResult(statements[0]!.text), error: null },
        { statement: statements[1]!, result: null, error: "dependent objects still exist" },
      ],
    }));

    const pgT1 = tableNode("orders", { id: "pg:main", schema: "public" });
    const pgT2 = tableNode("customers", { id: "pg:main", schema: "public" });
    useDatabase.setState({
      manualCommit: new Set(["pg:main"]),
      pendingTx: new Set(),
      selectedNode: pgT1,
      selectedNodes: [pgT1, pgT2],
    });
    const result = await dropObjects("pg:main", [
      {
        name: "orders",
        sql: "drop table public.orders;",
        object: { kind: "table", schema: "public", name: "orders" },
      },
      {
        name: "customers",
        sql: "drop table public.customers;",
        object: { kind: "table", schema: "public", name: "customers" },
      },
    ]);
    expect(result).toEqual({ dropped: [], failed: { name: "customers", error: "dependent objects still exist" } });
    expect(rollback).toHaveBeenCalledWith("pg:main", false);
    // Selection is untouched because the transaction rolled back.
    expect(useDatabase.getState().selectedNodes.map((n) => n.key)).toEqual([pgT1.key, pgT2.key]);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        title: "Failed to drop customers",
        body: "dependent objects still exist",
      }),
    );

    // If the user already had uncommitted work in the target session, do not roll it back automatically.
    rollback.mockClear();
    useDatabase.setState({ pendingTx: new Set(["pg:main"]) });
    const resultWithPending = await dropObjects("pg:main", [
      { name: "orders", sql: "drop table public.orders;", object: { kind: "table", schema: "public", name: "orders" } },
      {
        name: "customers",
        sql: "drop table public.customers;",
        object: { kind: "table", schema: "public", name: "customers" },
      },
    ]);
    expect(resultWithPending).toEqual({
      dropped: [],
      failed: { name: "customers", error: "dependent objects still exist" },
    });
    expect(rollback).not.toHaveBeenCalled();
  });
});

describe("Drop order for partitioned tables", () => {
  const part = (name: string, parent?: string, kind: DbTableKind = "table") =>
    tableNode(name, { id: "pg", schema: "public", kind, ...(parent ? { parent } : {}) });
  const orders = part("orders");
  const p0 = part("orders_p0", "public.orders");
  const p1 = part("orders_p1", "public.orders");
  const p1a = part("orders_p1_a", "public.orders_p1");
  const p1b = part("orders_p1_b", "public.orders_p1");
  const payments = part("payments");
  const names = () => {
    const dialog = useDatabase.getState().dialog;
    return dialog?.kind === "drop" ? dialog.objects.map((o) => o.name) : null;
  };
  const dropSelection = async (selection: DbNode[]) => {
    const item = menuDrop(selection[0]!, selection)!;
    await drop(item.arg);
    return names();
  };
  const listSchema = (...nodes: Extract<DbNode, { kind: "table" }>[]) =>
    useDatabase.setState({
      tables: { [tablesKey("pg", "public")]: { status: "ok", value: nodes.map((n) => n.table) } },
    });

  it("drops partitions before their table and keeps unrelated tables in place", async () => {
    listSchema(orders, p0, p1, p1a, p1b, payments);
    expect(await dropSelection([orders, p0, p1, payments])).toEqual(["orders_p0", "orders_p1", "orders", "payments"]);
  });

  it("drops nested partitions before their parent partition and the table", async () => {
    listSchema(orders, p0, p1, p1a, p1b, payments);
    expect(await dropSelection([orders, p1, p1a, p1b])).toEqual(["orders_p1_a", "orders_p1_b", "orders_p1", "orders"]);
  });

  it("drops a second-level partition before the table when the middle partition is not selected", async () => {
    listSchema(orders, p0, p1, p1a, p1b, payments);
    expect(await dropSelection([orders, p1a])).toEqual(["orders_p1_a", "orders"]);
  });

  it("keeps views first", async () => {
    const view = part("active_orders", undefined, "view");
    listSchema(orders, p0, view);
    expect(await dropSelection([orders, p0, view])).toEqual(["active_orders", "orders_p0", "orders"]);
  });

  it("does not loop on a parent cycle", async () => {
    const a = part("a", "public.b");
    const b = part("b", "public.a");
    listSchema(a, b);
    expect((await dropSelection([a, b]))?.sort()).toEqual(["a", "b"]);
  });
});
