import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { commands } from "@/platform/ipc";
import { ObjectDialogs } from "./ObjectDialogs";
import { detailsKey, disconnect, openDialog, schemasKey, tablesKey, useDatabase } from "./store";

const column = (name: string, dataType: string, primaryKey = false) => ({
  name,
  dataType,
  nullable: !primaryKey,
  default: null,
  primaryKey,
});

function open() {
  useDatabase.setState({
    details: {
      [detailsKey("db", "main", "orders")]: {
        status: "ok",
        value: {
          columns: [column("id", "integer", true), column("customer_id", "integer"), column("note", "text")],
          indexes: [{ name: "orders_customer", unique: false, columns: ["customer_id"] }],
          foreignKeys: [
            {
              schema: "main",
              table: "orders",
              columns: ["customer_id"],
              refSchema: "main",
              refTable: "customers",
              refColumns: ["id"],
            },
          ],
          triggers: [],
        },
      },
    },
  } as never);
  openDialog({ kind: "modifyTable", id: "db", schema: "main", table: "orders" });
  render(<ObjectDialogs />);
}

const rows = (group: string) =>
  within(screen.getByRole("group", { name: group }))
    .queryAllByRole("option")
    .map((o) => o.textContent);

afterEach(() => {
  vi.restoreAllMocks();
  useDatabase.setState({ dialog: null, details: {}, tables: {}, schemas: {}, sources: [] } as never);
});

describe("Modify Table's list (DataGrip)", () => {
  it("can be resized from its window corner", () => {
    open();
    expect(screen.getByRole("dialog", { name: "Modify Table orders" })).toBeVisible();
    expect(screen.getByRole("separator", { name: "Resize" })).toBeVisible();
  });

  it("groups the columns, keys, foreign keys and indexes, and filters them by name or type", () => {
    open();
    expect(rows("Columns")).toEqual(["idinteger", "customer_idinteger", "notetext"]);
    expect(rows("Keys")).toEqual(["PRIMARY KEY(id)"]);
    expect(rows("Foreign Keys")).toEqual(["(customer_id)→ customers (id)"]);
    expect(rows("Indexes")).toEqual(["orders_customer(customer_id)"]);
    // No triggers: no group.
    expect(screen.queryByRole("group", { name: "Triggers" })).toBeNull();

    // A group collapses from its header.
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Indexes" })).getByText("Indexes"));
    expect(rows("Indexes")).toEqual([]);

    fireEvent.change(screen.getByRole("textbox", { name: "Filter columns" }), { target: { value: "TEXT" } });
    expect(rows("Columns")).toEqual(["notetext"]);
    expect(screen.queryByRole("group", { name: "Foreign Keys" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Filter columns" }), { target: { value: "customer" } });
    expect(rows("Columns")).toEqual(["customer_idinteger"]);
    expect(rows("Foreign Keys")).toEqual(["(customer_id)→ customers (id)"]);
  });

  it("keeps Keys on the primary key as edited in Create Table", () => {
    openDialog({ kind: "modifyTable", id: "db", schema: "main", table: null });
    render(<ObjectDialogs />);
    expect(rows("Keys")).toEqual(["PRIMARY KEY(id)"]);
    fireEvent.click(screen.getByRole("button", { name: "Add Column" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Primary key" }));
    expect(rows("Keys")).toEqual(["PRIMARY KEY(id, column_2)"]);
  });

  it("reads and edits the table's and the columns' comments where the engine keeps them", () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "pg", driver: "postgres" }],
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: {
            comment: "Customer orders",
            columns: [column("id", "integer", true), { ...column("note", "text"), comment: "Free text" }],
            indexes: [],
            foreignKeys: [],
            triggers: [],
          },
        },
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "pg", schema: "public", table: "orders", focusColumn: "note" });
    render(<ObjectDialogs />);
    expect(screen.getByLabelText("Comment:")).toHaveProperty("value", "Customer orders");
    expect(screen.getByLabelText("Column comment")).toHaveProperty("value", "Free text");
    fireEvent.change(screen.getByLabelText("Column comment"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Comment:"), { target: { value: "Orders" } });
    const preview = document.body.textContent ?? "";
    expect(preview).toContain("comment on table public.orders is 'Orders';");
    expect(preview).toContain("comment on column public.orders.note is null;");
  });

  it("shows a PostgreSQL table's properties and previews the statements changing them", () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "pg", driver: "postgres" }],
      details: {
        [detailsKey("pg", "public", "events")]: {
          status: "ok",
          value: {
            columns: [column("id", "integer")],
            indexes: [],
            foreignKeys: [],
            triggers: [],
            owner: "postgres",
            tablespace: "pg_default",
            storageOptions: [["fillfactor", "70"]],
            partitioning: "RANGE (at)",
            persistence: "unlogged",
          },
        },
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "pg", schema: "public", table: "events" });
    render(<ObjectDialogs />);
    fireEvent.click(screen.getByRole("tab", { name: "Properties" }));
    expect(screen.getByLabelText("Owner")).toHaveProperty("value", "postgres");
    expect(screen.getByLabelText("Partitioning")).toHaveProperty("value", "RANGE (at)");
    expect(screen.getByLabelText("Partitioning")).toHaveProperty("disabled", true);
    // A partitioned table has no access method of its own: no field.
    expect(screen.queryByLabelText("Access method")).toBeNull();

    fireEvent.change(screen.getByLabelText("Owner"), { target: { value: "loader" } });
    fireEvent.change(screen.getByLabelText("Tablespace"), { target: { value: "fast" } });
    fireEvent.change(screen.getByLabelText("Storage options"), { target: { value: "fillfactor=50" } });
    fireEvent.click(screen.getByRole("button", { name: "Persistence" }));
    fireEvent.click(within(screen.getByRole("listbox")).getByText("Logged"));
    expect(screen.getByLabelText("Preview SQL").textContent).toBe(
      [
        "alter table public.events set logged;",
        "alter table public.events set (fillfactor = 50);",
        "alter table public.events set tablespace fast;",
        "alter table public.events owner to loader;",
      ].join("\n"),
    );
    // The edits stay when switching tabs.
    fireEvent.click(screen.getByRole("tab", { name: "Columns" }));
    expect(screen.getByLabelText("Preview SQL").textContent).toContain("owner to loader;");
  });

  it("offers a PostgreSQL foreign table no key or index, and comments on it as one, also after a disconnect", async () => {
    const ok = { status: "ok", data: null } as const;
    vi.spyOn(commands, "dbConnect").mockResolvedValue(ok);
    vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok);
    vi.spyOn(commands, "dbTableDetails").mockResolvedValue({
      status: "ok",
      data: { foreignTable: true, columns: [column("id", "integer")], indexes: [], foreignKeys: [], triggers: [] },
    });
    useDatabase.setState({
      sources: [{ id: "pg", name: "pg", driver: "postgres" }],
      connected: new Set(["pg"]),
      tables: {
        [tablesKey("pg", "reporting")]: { status: "ok", value: [{ name: "customers", kind: "foreignTable" }] },
      },
    } as never);
    await disconnect("pg");
    expect(useDatabase.getState().tables).toEqual({});

    openDialog({ kind: "modifyTable", id: "pg", schema: "reporting", table: "customers" });
    render(<ObjectDialogs />);
    const adds = (await screen.findAllByRole("button", { name: /^Add / })).map((b) => b.getAttribute("aria-label"));
    expect(adds).toEqual(["Add Column", "Add Check"]);
    expect(screen.queryByRole("checkbox", { name: "Primary key" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Comment:"), { target: { value: "From the shop" } });
    expect(screen.getByLabelText("Preview SQL").textContent).toBe(
      "comment on foreign table reporting.customers is 'From the shop';",
    );
  });

  it("shows a MySQL table's engine and options and changes them in one statement", () => {
    useDatabase.setState({
      sources: [{ id: "my", name: "my", driver: "mysql" }],
      details: {
        [detailsKey("my", "shop", "orders")]: {
          status: "ok",
          value: {
            columns: [column("id", "int")],
            indexes: [],
            foreignKeys: [],
            triggers: [],
            accessMethod: "InnoDB",
            engines: ["Aria", "InnoDB", "MyISAM"],
            tablespace: "",
            storageOptions: [["row_format", "dynamic"]],
          },
        },
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "my", schema: "shop", table: "orders" });
    render(<ObjectDialogs />);
    fireEvent.click(screen.getByRole("tab", { name: "Properties" }));
    expect(screen.queryByLabelText("Owner")).toBeNull();
    expect(screen.queryByRole("button", { name: "Persistence" })).toBeNull();
    expect(screen.queryByLabelText("Access method")).toBeNull();
    expect(screen.getByLabelText("Tablespace")).toHaveProperty("value", "");

    const choose = (field: string, option: string) => {
      fireEvent.click(screen.getByRole("button", { name: field }));
      fireEvent.click(within(screen.getByRole("listbox")).getByText(option));
    };
    choose("Engine", "MyISAM");
    choose("Row format", "fixed");
    fireEvent.change(screen.getByLabelText("Storage options"), { target: { value: "max_rows=10" } });
    expect(screen.getByLabelText("Preview SQL").textContent).toBe(
      "alter table shop.orders engine = MyISAM, row_format = fixed, max_rows = 10;",
    );
  });

  it("shows a SQL Server table's filegroup and partition scheme read-only and changes its data compression", () => {
    const table = (properties: object) => ({
      status: "ok",
      value: { columns: [column("id", "int")], indexes: [], foreignKeys: [], triggers: [], ...properties },
    });
    useDatabase.setState({
      sources: [{ id: "ms", name: "ms", driver: "sqlServer" }],
      details: {
        [detailsKey("ms", "shop", "orders")]: table({
          tablespace: "PRIMARY",
          storageOptions: [["data_compression", "none"]],
        }),
        [detailsKey("ms", "shop", "events")]: table({
          partitioning: "by_year (created)",
          storageOptions: [["data_compression", "mixed"]],
        }),
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "ms", schema: "shop", table: "orders" });
    const view = render(<ObjectDialogs />);
    fireEvent.click(screen.getByRole("tab", { name: "Properties" }));
    expect(screen.getByLabelText("Filegroup")).toHaveProperty("value", "PRIMARY");
    expect(screen.getByLabelText("Filegroup")).toHaveProperty("disabled", true);
    for (const absent of ["Tablespace", "Storage options", "Partitioning"])
      expect(screen.queryByLabelText(absent)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Data compression" }));
    fireEvent.click(within(screen.getByRole("listbox")).getByText("page"));
    expect(screen.getByLabelText("Preview SQL").textContent).toBe(
      "alter table shop.orders rebuild with (data_compression = page);",
    );

    view.unmount();
    openDialog({ kind: "modifyTable", id: "ms", schema: "shop", table: "events" });
    render(<ObjectDialogs />);
    fireEvent.click(screen.getByRole("tab", { name: "Properties" }));
    expect(screen.queryByLabelText("Filegroup")).toBeNull();
    expect(screen.getByLabelText("Partitioning")).toHaveProperty("value", "by_year (created)");
    expect(screen.getByRole("button", { name: "Data compression" }).textContent).toContain("mixed");
  });

  it("chooses an Oracle table's tablespace and compression from lists and moves it in one statement", () => {
    useDatabase.setState({
      sources: [{ id: "ora", name: "ora", driver: "oracle" }],
      details: {
        [detailsKey("ora", "SHOP", "ORDERS")]: {
          status: "ok",
          value: {
            columns: [column("ID", "NUMBER")],
            indexes: [],
            foreignKeys: [],
            triggers: [],
            tablespace: "USERS",
            tablespaces: ["FAST", "USERS"],
            storageOptions: [
              ["pctfree", "10"],
              ["data_compression", "none"],
            ],
          },
        },
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "ora", schema: "SHOP", table: "ORDERS" });
    render(<ObjectDialogs />);
    fireEvent.click(screen.getByRole("tab", { name: "Properties" }));
    expect(screen.getByLabelText("Storage options")).toHaveProperty("value", "pctfree=10");
    const choose = (field: string, option: string) => {
      fireEvent.click(screen.getByRole("button", { name: field }));
      fireEvent.click(within(screen.getByRole("listbox")).getByText(option));
    };
    choose("Tablespace", "FAST");
    choose("Data compression", "basic");
    expect(screen.getByLabelText("Preview SQL").textContent).toBe(
      "alter table SHOP.ORDERS move tablespace FAST pctfree 10 row store compress basic update indexes;",
    );
  });

  it("has no Properties tab where the engine reports none", () => {
    open();
    expect(screen.queryByRole("tab", { name: "Properties" })).toBeNull();
    expect(screen.queryByLabelText("Owner")).toBeNull();
  });

  it("adds and drops the primary key, unique keys and indexes of an existing table, previewing each statement", () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "pg", driver: "postgres" }],
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: {
            columns: [column("id", "integer", true), column("code", "text"), column("note", "text")],
            indexes: [
              { name: "orders_pkey", unique: true, columns: ["id"], key: "primary" },
              { name: "orders_code_key", unique: true, columns: ["code"], key: "unique" },
              { name: "orders_note", unique: false, columns: ["note"] },
            ],
            foreignKeys: [],
            triggers: [],
          },
        },
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "pg", schema: "public", table: "orders", focusColumn: "code" });
    render(<ObjectDialogs />);
    const preview = () => screen.getByLabelText("Preview SQL").textContent;
    expect(rows("Keys")).toEqual(["PRIMARY KEY(id)", "orders_code_keyUNIQUE (code)"]);
    expect(rows("Indexes")).toEqual(["orders_note(note)"]);

    // The primary key moves to `code`: dropped by its name, added again.
    fireEvent.click(screen.getByRole("checkbox", { name: "Primary key" }));
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Columns" })).getByText("id"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Primary key" }));
    expect(rows("Keys")[0]).toBe("PRIMARY KEY(code)");

    // A new index on the selected column and `note`, made unique.
    fireEvent.click(screen.getByRole("button", { name: "Add Index" }));
    expect(screen.getByLabelText("Name")).toHaveProperty("value", "orders_index");
    fireEvent.click(within(screen.getByRole("group", { name: "Key columns" })).getByRole("checkbox", { name: "note" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Unique" }));

    // The existing unique key is dropped.
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Keys" })).getByText("orders_code_key"));
    fireEvent.click(screen.getByRole("button", { name: "Drop Key" }));

    expect(preview()).toBe(
      [
        "alter table public.orders drop constraint orders_pkey;",
        "alter table public.orders drop constraint orders_code_key;",
        "alter table public.orders alter column code set not null;",
        "alter table public.orders add constraint orders_pk primary key (code);",
        "create unique index orders_index on public.orders (id, note);",
      ].join("\n"),
    );
  });

  it("keeps existing keys and indexes as they are when a column is renamed, and names a new one's columns as renamed", () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "pg", driver: "postgres" }],
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: {
            columns: [column("id", "integer", true), column("code", "text")],
            indexes: [
              { name: "orders_pkey", unique: true, columns: ["id"], key: "primary" },
              { name: "orders_code", unique: false, columns: ["code"] },
            ],
            foreignKeys: [],
            triggers: [],
          },
        },
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "pg", schema: "public", table: "orders", focusColumn: "code" });
    render(<ObjectDialogs />);
    fireEvent.click(screen.getByRole("button", { name: "Add Index" }));
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Columns" })).getByText("code"));
    // Through another column's name and on: the new index keeps to its own column.
    for (const name of ["id", "sku"]) fireEvent.change(screen.getByLabelText("Name"), { target: { value: name } });
    expect(screen.getByLabelText("Preview SQL").textContent).toBe(
      [
        "alter table public.orders rename column code to sku;",
        "create index orders_index on public.orders (sku);",
      ].join("\n"),
    );
    // An existing index can be dropped, not edited.
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Indexes" })).getByText("orders_code"));
    expect(screen.getByLabelText("Name")).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Drop Index" })).toHaveProperty("disabled", false);
  });

  it("adds and drops foreign keys of an existing table, previewing each statement", () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "pg", driver: "postgres" }],
      schemas: { [schemasKey("pg")]: { status: "ok", value: ["public"] } },
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: [
            { name: "customers", kind: "table" },
            { name: "orders", kind: "table" },
            { name: "order_totals", kind: "view" },
          ],
        },
      },
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: {
            columns: [column("id", "integer", true), column("customer_id", "integer"), column("note", "text")],
            indexes: [{ name: "orders_pkey", unique: true, columns: ["id"], key: "primary" }],
            foreignKeys: [
              {
                schema: "public",
                table: "orders",
                columns: ["note"],
                refSchema: "public",
                refTable: "customers",
                refColumns: ["code"],
                name: "orders_note_fk",
                onDelete: "cascade",
                onUpdate: "noAction",
              },
            ],
            triggers: [],
          },
        },
        [detailsKey("pg", "public", "customers")]: {
          status: "ok",
          value: {
            columns: [column("id", "integer", true), column("code", "text")],
            indexes: [],
            foreignKeys: [],
            triggers: [],
          },
        },
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "pg", schema: "public", table: "orders", focusColumn: "customer_id" });
    render(<ObjectDialogs />);
    const preview = () => screen.getByLabelText("Preview SQL").textContent;
    // The open Select's list, not the dialog's own.
    const popup = () => screen.getAllByRole("listbox").find((l) => l.getAttribute("aria-label") !== "Columns")!;
    expect(rows("Foreign Keys")).toEqual(["orders_note_fk(note) → customers (code) ON DELETE CASCADE"]);

    // A new key on the selected column, named after the table it references, which it pairs with that table's primary key.
    fireEvent.click(screen.getByRole("button", { name: "Add Foreign Key" }));
    expect(screen.getByLabelText("Name")).toHaveProperty("value", "orders_fk");
    expect(preview()).toBe("-- no changes");
    expect(rows("Foreign Keys").at(-1)).toBe("orders_fk(customer_id)");
    fireEvent.click(screen.getByRole("button", { name: "Referenced table" }));
    // Tables only, not views.
    expect(within(popup()).queryByText("order_totals")).toBeNull();
    fireEvent.click(within(popup()).getByText("customers"));
    expect(screen.getByLabelText("Name")).toHaveProperty("value", "orders_customers_fk");
    expect(screen.getByRole("button", { name: "Referenced column of customer_id" }).textContent).toContain("id");
    fireEvent.click(screen.getByRole("button", { name: "On delete" }));
    fireEvent.click(within(popup()).getByText("Set null"));

    // The existing key can be dropped, not edited.
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Foreign Keys" })).getByText("orders_note_fk"));
    expect(screen.getByLabelText("Name")).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Drop Foreign Key" }));

    expect(preview()).toBe(
      [
        "alter table public.orders drop constraint orders_note_fk;",
        "alter table public.orders add constraint orders_customers_fk foreign key (customer_id) references public.customers (id) on delete set null;",
      ].join("\n"),
    );
  });

  it("references a table of another schema, by the columns of its keys", () => {
    const details = (columns: unknown[], indexes: unknown[] = []) => ({
      status: "ok",
      value: { columns, indexes, foreignKeys: [], triggers: [] },
    });
    useDatabase.setState({
      sources: [{ id: "pg", name: "pg", driver: "postgres" }],
      schemas: { [schemasKey("pg")]: { status: "ok", value: ["public", "sales"] } },
      tables: {
        [tablesKey("pg", "public")]: { status: "ok", value: [{ name: "orders", kind: "table" }] },
        [tablesKey("pg", "sales")]: {
          status: "ok",
          value: [
            { name: "customers", kind: "table" },
            { name: "log", kind: "table" },
          ],
        },
      },
      details: {
        [detailsKey("pg", "public", "orders")]: details([column("id", "integer"), column("customer_id", "integer")]),
        [detailsKey("pg", "sales", "customers")]: details(
          [column("id", "integer", true), column("code", "integer"), column("note", "text")],
          [{ name: "customers_code_key", unique: true, columns: ["code"], key: "unique" }],
        ),
        [detailsKey("pg", "sales", "log")]: details([column("line", "text")]),
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "pg", schema: "public", table: "orders", focusColumn: "customer_id" });
    render(<ObjectDialogs />);
    const popup = () => screen.getAllByRole("listbox").find((l) => l.getAttribute("aria-label") !== "Columns")!;
    const pick = (field: string, option: string) => {
      fireEvent.click(screen.getByRole("button", { name: field }));
      fireEvent.click(within(popup()).getByText(option));
    };
    const noKey = "This table has no primary or unique key to reference.";

    fireEvent.click(screen.getByRole("button", { name: "Add Foreign Key" }));
    pick("Referenced schema", "sales");
    pick("Referenced table", "log");
    expect(screen.getByText(noKey)).toBeVisible();
    pick("Referenced table", "customers");
    expect(screen.queryByText(noKey)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Referenced column of customer_id" }));
    expect(within(popup()).queryByText("note")).toBeNull();
    fireEvent.click(within(popup()).getByText("code"));
    expect(rows("Foreign Keys")).toEqual(["orders_customers_fk(customer_id) → sales.customers (code)"]);
    expect(screen.getByLabelText("Preview SQL").textContent).toBe(
      "alter table public.orders add constraint orders_customers_fk foreign key (customer_id) references sales.customers (code);",
    );

    // Another schema clears the table; this table itself offers the key it gets in the same change.
    pick("Referenced schema", "public");
    expect(screen.getByLabelText("Preview SQL").textContent).toBe("-- no changes");
    pick("Referenced table", "orders");
    expect(screen.getByText(noKey)).toBeVisible();
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Columns" })).getByText("id"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Primary key" }));
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Foreign Keys" })).getByText("orders_orders_fk"));
    expect(screen.queryByText(noKey)).toBeNull();
    expect(screen.getByLabelText("Preview SQL").textContent).toContain("references public.orders (id);");
  });

  it("adds and drops check constraints, previewing each statement", () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "pg", driver: "postgres" }],
      details: {
        [detailsKey("pg", "public", "lines")]: {
          status: "ok",
          value: {
            columns: [column("id", "integer", true), column("qty", "integer")],
            indexes: [],
            foreignKeys: [],
            triggers: [],
            checks: [{ name: "lines_check", expression: "(qty > 0)" }],
          },
        },
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "pg", schema: "public", table: "lines" });
    render(<ObjectDialogs />);
    const preview = () => screen.getByLabelText("Preview SQL").textContent;
    expect(rows("Checks")).toEqual(["lines_check(qty > 0)"]);

    // Its name keeps clear of the existing check's, and it needs an expression.
    fireEvent.click(screen.getByRole("button", { name: "Add Check" }));
    expect(screen.getByLabelText("Name")).toHaveProperty("value", "lines_check_2");
    expect(preview()).toBe("-- no changes");
    fireEvent.change(screen.getByLabelText("Expression"), { target: { value: "qty between 1 and 99" } });

    // The existing check can be dropped, not edited.
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Checks" })).getByText("lines_check"));
    expect(screen.getByLabelText("Expression")).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Drop Check" }));
    expect(preview()).toBe(
      [
        "alter table public.lines drop constraint lines_check;",
        "alter table public.lines add constraint lines_check_2 check (qty between 1 and 99);",
      ].join("\n"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Keep Check" }));

    // A new one is removed from the list instead.
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Checks" })).getByText("lines_check_2"));
    fireEvent.click(screen.getByRole("button", { name: "Drop Check" }));
    expect(rows("Checks")).toEqual(["lines_check(qty > 0)"]);
    expect(preview()).toBe("-- no changes");
  });

  it("scrolls an added key into view", () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.textContent ?? "");
    };
    try {
      open();
      fireEvent.click(screen.getByRole("button", { name: "Add Index" }));
      expect(scrolled.at(-1)).toContain("orders_index");
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("offers no foreign keys or checks on SQLite, which cannot add or drop one", () => {
    open();
    expect(screen.queryByRole("button", { name: "Add Foreign Key" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add Check" })).toBeNull();
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Foreign Keys" })).getByText("(customer_id)"));
    expect(screen.getByRole("button", { name: "Drop Foreign Key" })).toHaveProperty("disabled", true);
  });

  it("offers SQLite indexes but not keys on an existing table", () => {
    useDatabase.setState({
      details: {
        [detailsKey("db", "main", "codes")]: {
          status: "ok",
          value: {
            columns: [column("code", "text", true), column("label", "text")],
            indexes: [{ name: "sqlite_autoindex_codes_2", unique: true, columns: ["label"], key: "unique" }],
            foreignKeys: [],
            triggers: [],
          },
        },
      },
    } as never);
    openDialog({ kind: "modifyTable", id: "db", schema: "main", table: "codes" });
    render(<ObjectDialogs />);
    expect(screen.queryByRole("checkbox", { name: "Primary key" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add Unique Key" })).toBeNull();
    fireEvent.mouseDown(within(screen.getByRole("group", { name: "Keys" })).getByText("sqlite_autoindex_codes_2"));
    expect(screen.getByRole("button", { name: "Drop Key" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Add Index" }));
    expect(screen.getByLabelText("Preview SQL").textContent).toBe("-- no changes");
    fireEvent.click(
      within(screen.getByRole("group", { name: "Key columns" })).getByRole("checkbox", { name: "label" }),
    );
    expect(screen.getByLabelText("Preview SQL").textContent).toBe("create index codes_index on codes (label);");
  });

  it("has no comment fields on an engine without comments", () => {
    open();
    expect(screen.queryByLabelText("Comment:")).toBeNull();
    expect(screen.queryByLabelText("Column comment")).toBeNull();
  });
});
