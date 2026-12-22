import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAction } from "@/platform/actions";
import type { DataSource } from "@/platform/ipc";
import type { DbNode } from "./nodes";

const backend = vi.hoisted(() => ({ execute: vi.fn(), notify: vi.fn() }));
vi.mock("@/workbench/contributions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/workbench/contributions")>();
  return { ...actual, notifications: () => ({ notify: backend.notify }) };
});
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...actual, commands: { ...actual.commands, dbExecute: backend.execute } };
});
import { ObjectDialogs } from "./ObjectDialogs";
import { useDatabase } from "./store";
import { registerDatabaseTreeActions } from "./treeActions";
import { nodeMenu } from "./treeMenu";

const table = (name: string, over: Record<string, unknown> = {}, kind: "table" | "view" = "table"): DbNode =>
  ({
    kind: "table",
    id: "pg",
    key: `pg/${over.schema ?? "public"}/${name}`,
    schema: "public",
    table: { name, kind },
    ...over,
  }) as DbNode;
const orders = table("orders");
const users = table("users");
const stats = table("stats", {}, "view");
const weird = table('Order "Items"');
const pg: DataSource = { id: "pg", driver: "postgres" };
const drop = (arg?: unknown) => getAction("db.drop")!.run({ arg } as never);
const menuDrop = (node: DbNode, selection: DbNode[]) =>
  nodeMenu(node, selection).find((item) => "action" in item && item.action === "db.drop") as
    | { disabled?: boolean; arg: unknown; label?: string }
    | undefined;
const ok = (text: string) => ({ statement: { text }, error: null });
let dispose: () => void;

beforeEach(() => {
  dispose = registerDatabaseTreeActions();
  backend.execute.mockReset();
  backend.notify.mockReset();
  backend.execute.mockImplementation(async (_r, _id, statements) => ({
    status: "ok",
    data: statements.map((s: { text: string }) => ok(s.text)),
  }));
  useDatabase.setState({ sources: [pg], selectedNode: orders, selectedNodes: [orders], dialog: null });
});
afterEach(() => dispose());

describe("Drop several tables", () => {
  it("one table keeps the single-object dialog", async () => {
    await drop(orders);
    expect(useDatabase.getState().dialog).toMatchObject({ kind: "drop", object: { name: "orders" } });
  });

  it("several tables: menu shows the count and opens one dialog for all", async () => {
    const sel = [orders, users];
    useDatabase.setState({ selectedNodes: sel });
    const item = menuDrop(orders, sel)!;
    expect(item.label).toBe("Drop 2 Tables…");
    expect(item.disabled).toBe(false);
    await drop(item.arg);
    expect(useDatabase.getState().dialog).toMatchObject({
      kind: "dropObjects",
      id: "pg",
      objects: [{ name: "orders" }, { name: "users" }],
    });
  });

  it("views only and tables with views are one schema's droppable set", async () => {
    expect(menuDrop(stats, [stats, table("v2", {}, "view")])!.label).toBe("Drop 2 Views…");
    const mixed = menuDrop(orders, [orders, stats])!;
    expect(mixed.label).toBe("Drop 2 Objects…");
    expect(mixed.disabled).toBe(false);
  });

  it("orders views before the tables they may read, otherwise as selected", async () => {
    await drop([orders, stats, users]);
    expect(useDatabase.getState().dialog).toMatchObject({
      objects: [{ name: "stats" }, { name: "orders" }, { name: "users" }],
    });
  });

  it("Delete key uses the selection and equals the menu", async () => {
    const sel = [orders, users];
    useDatabase.setState({ selectedNodes: sel });
    await drop();
    const viaKey = useDatabase.getState().dialog;
    useDatabase.setState({ dialog: null });
    await drop(menuDrop(orders, sel)!.arg);
    expect(useDatabase.getState().dialog).toEqual(viaKey);
    expect(viaKey).toMatchObject({ kind: "dropObjects" });
  });

  it("right-click outside the selection drops only that table", async () => {
    useDatabase.setState({ selectedNodes: [orders, users] });
    expect(menuDrop(stats, [orders, users])?.label).toBeUndefined();
    await drop(stats);
    expect(useDatabase.getState().dialog).toMatchObject({ kind: "drop", object: { name: "stats" } });
  });

  const disabledCases: [string, DbNode[], Partial<DataSource>?][] = [
    ["two schemas", [orders, table("t", { schema: "other" })]],
    ["two sources", [orders, table("t", { id: "other" })]],
    [
      "a column among the tables",
      [
        orders,
        {
          kind: "column",
          id: "pg",
          key: "c",
          schema: "public",
          table: "orders",
          column: { name: "id" },
        } as unknown as DbNode,
      ],
    ],
    ["a schema among the tables", [orders, { kind: "schema", id: "pg", key: "s", schema: "public" } as DbNode]],
    ["a read-only source", [orders, users], { readOnly: true }],
  ];
  it.each(disabledCases)("%s: disabled, nothing opens", async (_name, nodes, over) => {
    useDatabase.setState({
      sources: [
        { ...pg, ...over },
        { id: "other", driver: "postgres" },
      ],
      selectedNodes: nodes,
    });
    for (const node of nodes) expect(menuDrop(node, nodes)?.disabled ?? true).toBe(true);
    await drop(nodes);
    await drop();
    expect(useDatabase.getState().dialog).toBeNull();
  });
});

describe("Drop several tables dialog", () => {
  const open = (objects: unknown[], sources: DataSource[] = [pg]) => {
    useDatabase.setState({ sources, dialog: { kind: "dropObjects", id: "pg", objects } as never });
    render(<ObjectDialogs />);
  };
  const objects = [orders, stats, weird].map((n) => ({
    kind: (n as { table: { kind: string } }).table.kind,
    schema: "public",
    name: (n as { table: { name: string } }).table.name,
  }));

  it("lists every object, previews quoted DDL, and cancel runs nothing", () => {
    open(objects);
    expect(screen.getByText(/Drop 3 objects/)).toBeTruthy();
    expect(document.body.textContent).toContain('drop table public."Order ""Items""";');
    expect(document.body.textContent).toContain("drop view");
    fireEvent.click(screen.getByText("Cancel"));
    expect(backend.execute).not.toHaveBeenCalled();
    expect(useDatabase.getState().dialog).toBeNull();
  });

  it("OK runs one statement per object, then closes", async () => {
    open(objects);
    fireEvent.click(screen.getByText("OK"));
    await waitFor(() => expect(useDatabase.getState().dialog).toBeNull());
    expect(backend.execute).toHaveBeenCalledTimes(3);
  });

  it("does not send the remaining drops to an edited data source", async () => {
    backend.execute.mockImplementation(async (_r, _id, statements) => {
      useDatabase.setState({ sources: [{ ...pg, host: "elsewhere" }] });
      return { status: "ok", data: statements.map((s: { text: string }) => ok(s.text)) };
    });
    open(objects);
    fireEvent.click(screen.getByText("OK"));
    await waitFor(() => expect(screen.getByText(/Drop 2 objects/)).toBeTruthy());
    expect(backend.execute).toHaveBeenCalledTimes(1);
  });

  it("stops at the first failure, keeps the rest in the dialog and reports what was dropped", async () => {
    let n = 0;
    backend.execute.mockImplementation(async (_r, _id, statements) => ({
      status: "ok",
      data: statements.map((s: { text: string }) => ({
        statement: { text: s.text },
        error: ++n === 2 ? "permission denied" : null,
      })),
    }));
    open(objects);
    fireEvent.click(screen.getByText("OK"));
    await waitFor(() => expect(backend.execute).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(useDatabase.getState().dialog).toMatchObject({ kind: "dropObjects" });
    const errors = backend.notify.mock.calls.map(([item]) => item).filter((item) => item.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ title: "Cannot drop stats" });
    expect(errors[0]!.body).toContain("permission denied");
    expect(errors[0]!.body).toContain("orders");
    // Only the failed and untouched objects remain.
    expect(screen.getByText(/Drop 2 objects/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("drop table public.orders;");
  });
});
