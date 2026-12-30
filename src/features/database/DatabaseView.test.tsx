import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler } from "react";
import { DatabaseView } from "./DatabaseView";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { setLocale } from "@/platform/i18n";
import { commands } from "@/platform/ipc";
import { registerDatabaseTreeActions } from "./treeActions";
import { detailsKey, disconnect, revealInTree, schemasKey, tablesKey, useDatabase } from "./store";
import { databaseKey, schemaNodeKey, treeIdentifier } from "./model";
import { tableInput } from "./tableInput";
import { useEditorRegistry } from "@/editor/api";
import {
  provideEditorService,
  provideToolWindowService,
  useEditorNavigation,
  type EditorInput,
} from "@/workbench/contributions";
import { installTableNavigation } from "./tableNavigation";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 24,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 24, key: index })),
    scrollToIndex: () => {},
    measure: () => {},
  }),
}));

let dispose: () => void;

beforeEach(() => {
  localStorage.removeItem("openidea.database.viewOptions");
  setContext("projectOpen", true);
  dispose = registerDatabaseTreeActions();
  useDatabase.setState({
    loaded: true,
    foldersLoaded: true,
    folders: [],
    connected: new Set(),
    sources: [{ id: "pg", name: "PostgreSQL", driver: "postgres", options: { singleDatabase: true } }],
    schemas: { pg: { status: "ok", value: ["public"] } },
    tables: { [tablesKey("pg", "public")]: { status: "ok", value: [] } },
    objects: {
      [tablesKey("pg", "public")]: {
        routines: [
          { name: "calculate", kind: "function", arguments: "integer", returns: "integer" },
          { name: "calculate", kind: "function", arguments: "text", returns: "text" },
          { name: "refresh_data", kind: "procedure", arguments: "", returns: null },
        ],
        packages: [],
        sequences: [],
      },
    },
    separateProceduresAndFunctions: false,
    showTableComments: true,
    showTableSizes: false,
    tableSizes: {},
    treeExpanded: new Set(["pg", "pg/public", "pg/public/routines"]),
  });
});

describe("data source folders", () => {
  it("lists grouped sources under their folder and leaves ungrouped sources at the root", () => {
    useDatabase.setState({
      sources: [
        { id: "pg", name: "PostgreSQL", driver: "postgres" },
        { id: "lite", name: "SQLite", driver: "sqlite" },
      ],
      folders: [{ id: "prod", name: "Production", order: 0, sources: ["pg"] }],
      treeExpanded: new Set(["source-folder:prod"]),
    });
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    const folder = tree.getByText("Production").closest('[role="treeitem"]')!;
    expect(folder).toHaveAttribute("aria-expanded", "true");
    expect(tree.getByText("PostgreSQL").closest('[role="treeitem"]')).toHaveAttribute("aria-level", "2");
    expect(tree.getByText("SQLite").closest('[role="treeitem"]')).toHaveAttribute("aria-level", "1");
  });

  it("lists sources alphabetically at the root and inside folders, like IntelliJ", () => {
    useDatabase.setState({
      sources: [
        { id: "pg", name: "PostgreSQL", driver: "postgres" },
        { id: "lite", name: "SQLite", driver: "sqlite" },
        { id: "mysql", name: "MySQL", driver: "mysql" },
        { id: "prod1", name: "zeta-prod", driver: "postgres" },
        { id: "prod2", name: "alpha-prod", driver: "postgres" },
      ],
      folders: [{ id: "prod", name: "Production", order: 0, sources: ["prod1", "prod2"] }],
      treeExpanded: new Set(["source-folder:prod"]),
    });
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    const namesOf = (level: number) =>
      tree
        .getAllByRole("treeitem")
        .filter((item) => item.getAttribute("aria-level") === String(level))
        .map((item) => item.textContent?.split("\n")[0] ?? "");
    expect(namesOf(2).slice(0, 2)).toEqual(["alpha-prod", "zeta-prod"]);
    expect(namesOf(1)).toEqual(["Production2", "MySQL", "PostgreSQL", "SQLite", "Query Workspace"]);
  });
});

afterEach(async () => {
  dispose();
  await setLocale("en");
});

it("keeps Show Only Matches active when selecting a matching table", () => {
  useDatabase.setState({
    schemas: { lite: { status: "ok", value: ["main"] } },
    sources: [{ id: "lite", name: "SQLite", driver: "sqlite" }],
    tables: {
      [tablesKey("lite", "main")]: {
        status: "ok",
        value: [
          { name: "orders", kind: "table" },
          { name: "customers", kind: "table" },
        ],
      },
    },
    treeExpanded: new Set(["lite", "lite/main", "lite/main/tables"]),
  });
  render(<DatabaseView />);
  const tree = screen.getByRole("tree", { name: "Data sources" });
  expect(within(tree).getByText("customers")).toBeInTheDocument();
  for (const key of "orders") fireEvent.keyDown(tree, { key });
  fireEvent.click(screen.getByRole("button", { name: "Show Only Matches" }));
  expect(within(tree).queryByText("customers")).toBeNull();
  const orders = within(tree).getByRole("treeitem", { name: "orders" });
  fireEvent.mouseDown(orders, { button: 0 });
  fireEvent.click(orders);
  expect(useDatabase.getState().selectedNode).toMatchObject({ table: { name: "orders" } });
  expect(within(tree).queryByText("customers")).toBeNull();
  expect(screen.getByRole("button", { name: "Show Only Matches" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.keyDown(tree, { key: "Escape" });
  expect(within(tree).getByText("customers")).toBeInTheDocument();
});

it("keeps Show Only Matches when the second matching table is expanded from the keyboard", () => {
  const tableDetails = {
    columns: [{ name: "id", dataType: "integer", nullable: false, primaryKey: true, default: null }],
    indexes: [],
    foreignKeys: [],
    triggers: [],
  };
  useDatabase.setState({
    schemas: { lite: { status: "ok", value: ["main"] } },
    sources: [{ id: "lite", name: "SQLite", driver: "sqlite" }],
    tables: {
      [tablesKey("lite", "main")]: {
        status: "ok",
        value: [
          { name: "task", kind: "table" },
          { name: "task_comment", kind: "table" },
          { name: "task_file", kind: "table" },
          { name: "orders", kind: "table" },
        ],
      },
    },
    details: {
      [detailsKey("lite", "main", "task_comment")]: { status: "ok", value: tableDetails },
    },
    treeExpanded: new Set(["lite", "lite/main", "lite/main/tables"]),
  });
  render(<DatabaseView />);
  const tree = screen.getByRole("tree", { name: "Data sources" });
  for (const key of "task") fireEvent.keyDown(tree, { key });
  fireEvent.click(screen.getByRole("button", { name: "Show Only Matches" }));
  expect(within(tree).queryByText("orders")).toBeNull();
  // The first match is the lead after typing; move to the second one and expand it.
  fireEvent.keyDown(tree, { key: "ArrowDown" });
  fireEvent.keyDown(tree, { key: "ArrowRight" });
  const columns = within(tree).getByText("columns").closest('[role="treeitem"]')! as HTMLElement;
  expect(screen.getByRole("status")).toHaveTextContent("task");
  expect(within(tree).queryByText("orders")).toBeNull();
  // Opening the columns group from the keyboard reveals them and keeps the filter.
  fireEvent.mouseDown(columns, { button: 0 });
  fireEvent.keyDown(tree, { key: "ArrowRight" });
  expect(within(tree).getByText("id")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("task");
  expect(within(tree).queryByText("orders")).toBeNull();
});

describe("routine grouping", () => {
  it("keeps an existing expanded routines folder and both overloads by default", () => {
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    expect(tree.getByText("routines").closest('[role="treeitem"]')).toHaveAttribute("aria-expanded", "true");
    expect(tree.getAllByText("calculate")).toHaveLength(2);
    expect(tree.getByText("refresh_data")).toBeInTheDocument();
    expect(tree.queryByText("procedures")).toBeNull();
    expect(tree.queryByText("functions")).toBeNull();
    fireEvent.mouseDown(tree.getAllByText("calculate")[1]!, { button: 0 });
    expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/routines/calculate(text)");
  });

  it("toggles through the action, persists the option, and restores the old expansion", async () => {
    expect(useDatabase.getInitialState().separateProceduresAndFunctions).toBe(false);
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    await act(() => executeAction("db.separateProceduresAndFunctions"));
    expect(JSON.parse(localStorage.getItem("openidea.database.viewOptions")!)).toEqual({
      separateProceduresAndFunctions: true,
      showTableComments: true,
      showTableSizes: false,
    });
    expect(tree.queryByText("routines")).toBeNull();
    const procedures = tree.getByText("procedures").closest('[role="treeitem"]')!;
    const functions = tree.getByText("functions").closest('[role="treeitem"]')!;
    expect(within(procedures as HTMLElement).getByText("1")).toBeInTheDocument();
    expect(within(functions as HTMLElement).getByText("2")).toBeInTheDocument();
    fireEvent.mouseDown(functions.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(tree.getAllByText("calculate")).toHaveLength(2);
    fireEvent.mouseDown(tree.getAllByText("calculate")[1]!, { button: 0 });
    expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/functions/calculate(text)");
    await act(() => executeAction("db.separateProceduresAndFunctions"));
    expect(tree.getByText("routines").closest('[role="treeitem"]')).toHaveAttribute("aria-expanded", "true");
    expect(tree.getAllByText("calculate")).toHaveLength(2);
    expect(tree.getByText("refresh_data")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("openidea.database.viewOptions")!)).toEqual({
      separateProceduresAndFunctions: false,
      showTableComments: true,
      showTableSizes: false,
    });
  });

  it.each([false, true])("applies the object filter before grouping (separate: %s)", (separate) => {
    const source = useDatabase.getState().sources[0]!;
    useDatabase.setState({
      separateProceduresAndFunctions: separate,
      sources: [{ ...source, introspection: { objectFilter: "calculate" } }],
      treeExpanded: new Set(["pg", "pg/public", "pg/public/routines", "pg/public/functions"]),
    });
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    expect(tree.queryByText("procedures")).toBeNull();
    expect(tree.queryByText("refresh_data")).toBeNull();
    expect(tree.getAllByText("calculate")).toHaveLength(2);
    const folder = tree.getByText(separate ? "functions" : "routines").closest('[role="treeitem"]')!;
    expect(within(folder as HTMLElement).getByText("2")).toBeInTheDocument();
  });
});

describe("localized folders", () => {
  it("shows schema and table folder labels in Simplified Chinese", async () => {
    await setLocale("zh");
    useDatabase.setState({
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: [
            { name: "orders", kind: "table" },
            { name: "order_view", kind: "view" },
            { name: "order_summary", kind: "materializedView" },
          ],
        },
      },
      objects: {
        [tablesKey("pg", "public")]: {
          routines: [{ name: "refresh_data", kind: "procedure", arguments: "", returns: null }],
          packages: [],
          sequences: [{ name: "orders_seq", dataType: "bigint" }],
        },
      },
      treeExpanded: new Set(["pg", "pg/public"]),
    });
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree"));
    for (const label of ["表", "视图", "物化视图", "例程", "序列"]) {
      expect(tree.getByText(label)).toBeInTheDocument();
    }
  });
});

describe("table comments", () => {
  it("shows a table's comment after its name and hides it through the view option", async () => {
    useDatabase.setState({
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: [{ name: "orders", kind: "table", comment: "Customer orders" }],
        },
      },
      treeExpanded: new Set(["pg", "pg/public", "pg/public/tables"]),
    });
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    expect(tree.getByText("Customer orders")).toBeInTheDocument();
    expect(tree.getByText("orders").closest('[role="treeitem"]')).toHaveAttribute("title", "Customer orders");

    await act(() => executeAction("db.showTableComments"));
    expect(tree.queryByText("Customer orders")).toBeNull();
    expect(tree.getByText("orders").closest('[role="treeitem"]')).not.toHaveAttribute("title");
    expect(JSON.parse(localStorage.getItem("openidea.database.viewOptions")!)).toEqual({
      separateProceduresAndFunctions: false,
      showTableComments: false,
      showTableSizes: false,
    });
  });
});

describe("column details", () => {
  it("keeps defaults inline and shows column comments after the type only when comments are enabled", async () => {
    useDatabase.setState({
      tables: {
        [tablesKey("pg", "public")]: { status: "ok", value: [{ name: "orders", kind: "table" }] },
      },
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: {
            columns: [
              {
                name: "status",
                dataType: "varchar(16)",
                nullable: false,
                default: "'new'",
                comment: "  Status code  ",
                primaryKey: false,
              },
              { name: "note", dataType: "text", nullable: true, default: null, comment: "   ", primaryKey: false },
            ],
            indexes: [],
            foreignKeys: [],
            triggers: [],
          },
        },
      },
      treeExpanded: new Set([
        "pg",
        "pg/public",
        "pg/public/tables",
        "pg/public/tables/orders",
        "pg/public/tables/orders/columns",
      ]),
    });
    render(<DatabaseView />);
    const status = screen.getByText("status").closest('[role="treeitem"]')!;
    expect(status).toHaveTextContent("varchar(16) = 'new' · Status code");
    expect(status).toHaveAttribute("title", "varchar(16) = 'new' · Status code");
    const note = screen.getByText("note").closest('[role="treeitem"]')!;
    expect(note).toHaveTextContent("text");
    expect(note).not.toHaveTextContent("=");
    expect(note).not.toHaveAttribute("title");

    await act(() => executeAction("db.showTableComments"));
    const updated = screen.getByText("status").closest('[role="treeitem"]')!;
    expect(updated).not.toHaveAttribute("title");
    expect(updated).toHaveTextContent(/^statusvarchar\(16\) = 'new'$/);
    expect(updated).not.toHaveTextContent("Status code");
  });

  it("clips long column comments inline and puts the full text in the tooltip", () => {
    const longComment = `${"Long comment ".repeat(8)}tail`;
    useDatabase.setState({
      tables: {
        [tablesKey("pg", "public")]: { status: "ok", value: [{ name: "orders", kind: "table" }] },
      },
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: {
            columns: [
              {
                name: "note",
                dataType: "text",
                nullable: true,
                default: null,
                comment: longComment,
                primaryKey: false,
              },
            ],
            indexes: [],
            foreignKeys: [],
            triggers: [],
          },
        },
      },
      treeExpanded: new Set([
        "pg",
        "pg/public",
        "pg/public/tables",
        "pg/public/tables/orders",
        "pg/public/tables/orders/columns",
      ]),
    });
    render(<DatabaseView />);
    const note = screen.getByText("note").closest('[role="treeitem"]')!;
    expect(note).toHaveTextContent(/text · Long comment .*…$/);
    expect(note).not.toHaveTextContent("tail");
    expect(note).toHaveAttribute("title", `text · ${longComment}`);
  });
});

describe("check constraints", () => {
  it("lists a table's checks with their expressions in a folder of their own", () => {
    const orders = "pg/public/tables/orders";
    useDatabase.setState({
      tables: { [tablesKey("pg", "public")]: { status: "ok", value: [{ name: "orders", kind: "table" }] } },
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: {
            columns: [],
            indexes: [],
            foreignKeys: [],
            triggers: [],
            checks: [{ name: "orders_total_check", expression: "(total > 0)" }],
          },
        },
      },
      treeExpanded: new Set(["pg", "pg/public", "pg/public/tables", orders, `${orders}/checks`]),
    });
    render(<DatabaseView />);
    expect(screen.getByText("checks").closest('[role="treeitem"]')).toHaveTextContent("checks1");
    expect(screen.getByText("orders_total_check").closest('[role="treeitem"]')).toHaveTextContent("(total > 0)");
  });
});

describe("table sizes", () => {
  it.each([
    [null, "Data 4 KiB"],
    [0, "Data 4 KiB · Indexes 0 B"],
  ] as const)("shows the known data size for indexBytes = %s", (indexBytes, title) => {
    const key = tablesKey("ob", "public");
    useDatabase.setState({
      sources: [{ id: "ob", name: "OceanBase", driver: "mysql", options: { singleDatabase: true } }],
      connected: new Set(["ob"]),
      schemas: { ob: { status: "ok", value: ["public"] } },
      showTableSizes: true,
      tables: { [key]: { status: "ok", value: [{ name: "orders", kind: "table" }] } },
      tableSizes: {
        [key]: {
          status: "ok",
          value: new Map([["orders", { name: "orders", dataBytes: 4096, indexBytes, totalBytes: 4096 }]]),
        },
      },
      treeExpanded: new Set(["ob", "ob/public", "ob/public/tables"]),
    });
    render(<DatabaseView />);
    const row = screen.getByText("orders").closest('[role="treeitem"]');
    expect(row).toHaveTextContent("4 KiB");
    expect(row).toHaveAttribute("title", title);
  });

  it.each(["postgres", "mysql"] as const)("loads %s sizes once per expanded schema on demand", async (driver) => {
    const stats = vi.spyOn(commands, "dbTableSizes").mockResolvedValue({
      status: "ok",
      data: [{ name: "orders", dataBytes: 4096, indexBytes: 1024, totalBytes: 5120 }],
    });
    try {
      useDatabase.setState({
        sources: [{ id: "pg", name: "Fixture", driver, options: { singleDatabase: true } }],
        connected: new Set(["pg"]),
        tables: {
          [tablesKey("pg", "public")]: {
            status: "ok",
            value: [{ name: "orders", kind: "table", comment: "Customer orders" }],
          },
        },
        treeExpanded: new Set(["pg"]),
      });
      expect(useDatabase.getInitialState().showTableSizes).toBe(false);
      render(<DatabaseView />);
      await act(() => executeAction("db.showTableSizes"));
      expect(stats).not.toHaveBeenCalled();

      await act(async () => useDatabase.setState({ treeExpanded: new Set(["pg", "pg/public", "pg/public/tables"]) }));
      expect(stats).toHaveBeenCalledExactlyOnceWith("pg", "public");
      const row = screen.getByText("orders").closest('[role="treeitem"]')!;
      expect(row).toHaveTextContent("5 KiB · Customer orders");
      const dataLabel = driver === "postgres" ? "Data (including TOAST)" : "Data";
      expect(row).toHaveAttribute("title", `Customer orders\n${dataLabel} 4 KiB · Indexes 1 KiB`);
      expect(JSON.parse(localStorage.getItem("openidea.database.viewOptions")!).showTableSizes).toBe(true);

      await act(() => executeAction("db.showTableSizes"));
      expect(row).not.toHaveTextContent("5 KiB");
      await act(() => executeAction("db.showTableSizes"));
      expect(row).toHaveTextContent("5 KiB");
      expect(stats).toHaveBeenCalledTimes(1);
    } finally {
      stats.mockRestore();
    }
  });
});

describe("Select Opened File", () => {
  const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  let active: EditorInput | null = null;
  const show = vi.fn();

  beforeEach(() => {
    provideEditorService({ activeInput: () => active } as never);
    provideToolWindowService({ show } as never);
    useDatabase.setState({
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: [
            { name: "people", kind: "table" },
            { name: "adults", kind: "view" },
          ],
        },
      },
      schemas: { pg: { status: "ok", value: ["public", "audit"] } },
      treeExpanded: new Set(),
    });
  });

  afterEach(() => {
    active = null;
    useEditorRegistry.setState({ active: null });
  });

  it("selects the active table editor's view in the views folder", async () => {
    render(<DatabaseView />);
    active = tableInput("pg", "public", "adults");
    await act(() => executeAction("db.selectOpened"));
    await nextFrame();
    expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/views/adults");
    expect(show).toHaveBeenCalledWith("database");
    expect(document.activeElement).toBe(screen.getByRole("tree", { name: "Data sources" }));
  });

  it("navigates the active table or generated DDL by its database path, not the file name", async () => {
    let changed = () => {};
    provideEditorService({
      activeInput: () => active,
      onActiveInputChange: (fn: () => void) => {
        changed = fn;
      },
    } as never);
    active = tableInput("pg", "public", "adults");
    const disposeNavigation = installTableNavigation();
    const crumbs = () => useEditorNavigation.getState().trail?.segments;
    try {
      expect(crumbs()?.map((s) => s.label)).toEqual(["Database", "PostgreSQL", "public", "views", "adults"]);
      const path = "/consoles/pg/public.order_items.sql";
      active = { kind: "file", key: path, path };
      changed();
      expect(crumbs()).toBeUndefined();
      useDatabase.setState({ ddlFiles: { [path]: { id: "pg", schema: "public", table: "order items" } } });
      expect(crumbs()?.map((s) => s.label)).toEqual(["Database", "PostgreSQL", "public", "tables", "order items"]);
      useDatabase.setState({ folders: [{ id: "prod", name: "Production", order: 0, sources: ["pg"] }] });
      render(<DatabaseView />);
      await act(() => crumbs()![2]!.run());
      await nextFrame();
      expect(useDatabase.getState().selectedNode?.key).toBe("pg/public");
      active = tableInput("pg", "public", "adults");
      changed();
      await act(() => crumbs()!.at(-1)!.run());
      await nextFrame();
      expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/views/adults");
    } finally {
      disposeNavigation();
      useDatabase.setState({ ddlFiles: {} });
    }
  });

  it("keeps PostgreSQL view/DDL kinds and database name after disconnect and selects only visible ancestors", async () => {
    const queryNames = [
      "dbConnect",
      "dbDatabases",
      "dbSchemas",
      "dbTables",
      "dbTableDetails",
      "dbDatabaseCatalog",
      "dbExecute",
      "dbCompletion",
    ] as const;
    const querySpies = queryNames.map((name) =>
      vi.spyOn(commands, name).mockResolvedValue({ status: "ok", data: null } as never),
    );
    const disconnectSpy = vi.spyOn(commands, "dbDisconnect").mockResolvedValue({ status: "ok", data: null } as never);
    let changed = () => {};
    provideEditorService({
      activeInput: () => active,
      onActiveInputChange: (fn: () => void) => {
        changed = fn;
      },
    } as never);
    useDatabase.setState({
      sources: [{ id: "pg", name: "PostgreSQL", driver: "postgres" }],
      folders: [],
      connected: new Set(["pg"]),
      databases: { pg: { status: "ok", value: { current: "app", names: ["app", "other"] } } },
      schemas: { [schemasKey("pg")]: { status: "ok", value: ["public"] } },
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: [
            { name: "adults", kind: "view" },
            { name: "summary", kind: "materializedView" },
          ],
        },
      },
      treeExpanded: new Set(["pg"]),
    });
    const view = tableInput("pg", "public", "adults");
    active = view;
    const disposeNavigation = installTableNavigation();
    const crumbs = () => useEditorNavigation.getState().trail?.segments;
    try {
      expect(crumbs()?.map((s) => s.label)).toEqual(["Database", "PostgreSQL", "app", "public", "views", "adults"]);
      expect(crumbs()?.at(-1)?.icon).toBe("db-view");
      const path = "/consoles/pg/public.summary.sql";
      active = { kind: "file", key: path, path };
      changed();
      useDatabase.setState({ ddlFiles: { [path]: { id: "pg", schema: "public", table: "summary" } } });
      expect(crumbs()?.map((s) => s.label)).toEqual([
        "Database",
        "PostgreSQL",
        "app",
        "public",
        "materialized views",
        "summary",
      ]);
      expect(crumbs()?.at(-1)?.icon).toBe("db-matview");

      render(<DatabaseView />);
      await act(async () => {
        await disconnect("pg");
      });
      expect(useDatabase.getState().databases.pg).toBeUndefined();
      expect(useDatabase.getState().tables[tablesKey("pg", "public")]).toBeUndefined();
      expect(crumbs()?.map((s) => s.label)).toEqual([
        "Database",
        "PostgreSQL",
        "app",
        "public",
        "materialized views",
        "summary",
      ]);
      expect(crumbs()?.at(-1)?.icon).toBe("db-matview");

      querySpies.forEach((spy) => spy.mockClear());
      show.mockClear();
      for (const index of [1, 2, 3, 4, 5]) {
        useDatabase.setState({ selectedNode: null, selectedNodes: [] });
        // oxlint-disable-next-line no-await-in-loop -- each crumb click waits for the tree reveal frame
        await act(() => crumbs()![index]!.run());
        // oxlint-disable-next-line no-await-in-loop -- each crumb click waits for the tree reveal frame
        await nextFrame();
        expect(useDatabase.getState().selectedNode?.key).toBe("pg");
        expect(show).toHaveBeenCalledWith("database");
      }

      active = view;
      changed();
      expect(crumbs()?.map((s) => s.label)).toEqual(["Database", "PostgreSQL", "app", "public", "views", "adults"]);
      expect(crumbs()?.at(-1)?.icon).toBe("db-view");
      await act(() => crumbs()!.at(-1)!.run());
      await nextFrame();
      expect(useDatabase.getState().selectedNode?.key).toBe("pg");
      querySpies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
    } finally {
      disposeNavigation();
      disconnectSpy.mockRestore();
      querySpies.forEach((spy) => spy.mockRestore());
      useDatabase.setState({ ddlFiles: {} });
    }
  });

  it("selects the nearest shown ancestor of a dropped table, and a console's schema", async () => {
    render(<DatabaseView />);
    active = tableInput("pg", "public", "dropped");
    await act(() => executeAction("db.selectOpened"));
    await nextFrame();
    expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/tables");

    const path = "/project/audit.sql";
    useDatabase.setState({ consoles: { [path]: "pg" }, consoleSchemas: { [path]: "audit" } });
    active = { kind: "file", key: path, path };
    useEditorRegistry.setState({ active: { ctx: { path, language: "sql" } } as never });
    await act(() => executeAction("db.selectOpened"));
    await nextFrame();
    expect(useDatabase.getState().selectedNode?.key).toBe("pg/audit");
  });
});

it("opens and reveals distinct DuckDB tables when the catalog is their only difference", async () => {
  const id = "duck";
  const schema = "main";
  const table = 'items/"quoted';
  const catalogs = ["memory", "other.db:archive/one"];
  const schemas = Object.fromEntries(
    catalogs.map((catalog) => [schemasKey(id, catalog), { status: "ok" as const, value: [schema] }]),
  );
  const tables = Object.fromEntries(
    catalogs.map((catalog) => [
      tablesKey(id, schema, catalog),
      { status: "ok" as const, value: [{ name: table, kind: "table" as const }] },
    ]),
  );
  const openInput = vi.fn();
  let active: EditorInput | null = null;
  provideEditorService({ openInput, activeInput: () => active } as never);
  provideToolWindowService({ show: vi.fn() } as never);
  useDatabase.setState({
    sources: [{ id, name: "DuckDB", driver: "jdbc", vendor: "duckdb" }],
    databases: { duck: { status: "ok", value: { current: "memory", names: catalogs } } },
    schemas,
    tables,
    details: {},
    objects: {},
    treeExpanded: new Set([
      id,
      ...catalogs.flatMap((catalog) => {
        const key = schemaNodeKey(id, schema, catalog);
        return [databaseKey(id, catalog, true), key, `${key}/tables`];
      }),
    ]),
  });
  render(<DatabaseView />);
  const tree = within(screen.getByRole("tree", { name: "Data sources" }));
  const entries = tree.getAllByText(table);
  expect(entries).toHaveLength(2);
  const first = tableInput(id, schema, table, catalogs[0]);
  active = tableInput(id, schema, table, catalogs[1]);
  fireEvent.doubleClick(entries[0]!);
  expect(openInput).toHaveBeenNthCalledWith(1, first, { focus: true });
  fireEvent.mouseDown(entries[1]!, { button: 0 });
  await act(() => executeAction("db.editData"));
  expect(openInput).toHaveBeenNthCalledWith(2, active, { focus: true });
  expect(first.key).not.toBe(active.key);
  await act(() => executeAction("db.selectOpened"));
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(useDatabase.getState().selectedNode?.key).toBe(
    `${schemaNodeKey(id, schema, catalogs[1])}/tables/${treeIdentifier(table, catalogs[1])}`,
  );
  const disposeNavigation = installTableNavigation();
  try {
    const segments = useEditorNavigation.getState().trail!.segments;
    expect(segments.map((s) => s.label)).toEqual(["Database", "DuckDB", catalogs[1], schema, "tables", table]);
    await act(() => segments[2]!.run());
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(useDatabase.getState().selectedNode?.key).toBe(databaseKey(id, catalogs[1]!, true));

    // With the catalog metadata forgotten, the path still names its catalog and falls back to the source.
    useDatabase.setState({ databases: {}, schemas: {}, tables: {} });
    const afterDisconnect = useEditorNavigation.getState().trail!.segments;
    expect(afterDisconnect.map((s) => s.label)).toEqual(["Database", "DuckDB", catalogs[1], schema, "tables", table]);
    await act(() => afterDisconnect[2]!.run());
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(useDatabase.getState().selectedNode?.key).toBe(id);
  } finally {
    disposeNavigation();
  }
});

describe("Expand All", () => {
  it("opens every loaded node and leaves unloaded ones closed", async () => {
    useDatabase.setState({
      sources: [
        { id: "pg", name: "PostgreSQL", driver: "postgres", options: { singleDatabase: true } },
        { id: "lite", name: "SQLite", driver: "sqlite" },
      ],
      tables: { [tablesKey("pg", "public")]: { status: "ok", value: [{ name: "users", kind: "table" }] } },
      treeExpanded: new Set(),
    });
    render(<DatabaseView />);
    await act(() => executeAction("db.expandAll"));
    expect([...useDatabase.getState().treeExpanded].sort()).toEqual([
      "pg",
      "pg/public",
      "pg/public/routines",
      "pg/public/tables",
    ]);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    expect(tree.getByText("refresh_data")).toBeInTheDocument();
    // Its columns aren't loaded, and neither is the SQLite source: Expand All loads nothing.
    expect(tree.getByText("users").closest('[role="treeitem"]')).toHaveAttribute("aria-expanded", "false");
    expect(tree.getByText("SQLite").closest('[role="treeitem"]')).toHaveAttribute("aria-expanded", "false");
  });
});

describe("data source colour", () => {
  it("tints the whole tree row of the source and of every node under it", () => {
    useDatabase.setState({
      sources: [
        { id: "pg", name: "PostgreSQL", driver: "postgres", color: "red", options: { singleDatabase: true } },
        { id: "lite", name: "SQLite", driver: "sqlite" },
      ],
    });
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    const tint = (name: string) =>
      tree.getByText(name).closest<HTMLElement>('[role="treeitem"]')!.style.getPropertyValue("--row-tint");
    for (const name of ["PostgreSQL", "public", "routines", "refresh_data"])
      expect(tint(name)).toBe("var(--db-color-red)");
    expect(tint("SQLite")).toBe("");
  });
});

describe("multi-selection", () => {
  it("keeps every selected node in tree order, not only the lead, for Show Diagram", () => {
    useDatabase.setState({
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: ["users", "orders", "audit"].map((name) => ({ name, kind: "table" as const })),
        },
      },
      treeExpanded: new Set(["pg", "pg/public", "pg/public/tables"]),
    });
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    const keys = () => useDatabase.getState().selectedNodes.map((n) => n.key);
    const click = (name: string, init: MouseEventInit = {}) =>
      fireEvent.mouseDown(tree.getByText(name), { button: 0, ...init });
    click("audit");
    click("users", { metaKey: true });
    expect(keys()).toEqual(["pg/public/tables/users", "pg/public/tables/audit"]);
    // ⌘-click on a selected row deselects it, yet it becomes the lead.
    click("users", { metaKey: true });
    expect(keys()).toEqual(["pg/public/tables/audit"]);
    expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/tables/users");
    click("audit", { shiftKey: true });
    expect(keys()).toEqual(["pg/public/tables/users", "pg/public/tables/orders", "pg/public/tables/audit"]);
    click("public");
    expect(keys()).toEqual(["pg/public"]);
  });
});

describe("foreign tables", () => {
  it("are listed in their own folder after the tables, and a foreign partition only under its table", async () => {
    useDatabase.setState({
      connected: new Set(["pg"]),
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: [
            { name: "customers", kind: "foreignTable" },
            { name: "order_summary", kind: "view" },
            { name: "orders", kind: "table" },
            { name: "orders_2024", kind: "foreignTable", parent: "public.orders" },
          ],
        },
      },
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: { columns: [], indexes: [], foreignKeys: [], triggers: [] },
        },
      },
      treeExpanded: new Set([
        "pg",
        "pg/public",
        "pg/public/tables",
        "pg/public/tables/orders",
        "pg/public/tables/orders/partitions",
        "pg/public/foreignTables",
      ]),
    });
    render(<DatabaseView />);
    const rows = screen.getAllByRole("treeitem").map((row) => `${row.getAttribute("aria-level")} ${row.textContent}`);
    expect(rows.slice(rows.indexOf("2 public"), rows.indexOf("3 views1"))).toEqual([
      "2 public",
      "3 tables1",
      "4 orders",
      "5 columns0",
      "5 partitions1",
      "6 orders_2024",
      "3 foreign tables1",
      "4 customers",
    ]);

    const selected = () => useDatabase.getState().selectedNode?.key;
    await act(() => revealInTree("pg", "public", "orders_2024", "foreignTable"));
    await waitFor(() => expect(selected()).toBe("pg/public/tables/orders/partitions/orders_2024"));
    await act(() => revealInTree("pg", "public", "customers", "foreignTable"));
    await waitFor(() => expect(selected()).toBe("pg/public/foreignTables/customers"));
  });
});

describe("grouped partition navigation", () => {
  const emptyDetails = {
    columns: [{ name: "id", dataType: "integer", nullable: false, primaryKey: true, default: null }],
    indexes: [],
    foreignKeys: [],
    triggers: [],
  };
  const partitionedTables = [
    { name: "orders", kind: "table" as const },
    { name: "orders_p0", kind: "table" as const, parent: "public.orders" },
    { name: "orders_p1", kind: "table" as const, parent: "public.orders" },
    { name: "orders_p1_a", kind: "table" as const, parent: "public.orders_p1" },
  ];
  const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

  it("loads unexpanded parent details when revealing a grouped partition", async () => {
    const detailsSpy = vi.spyOn(commands, "dbTableDetails").mockResolvedValue({ status: "ok", data: emptyDetails });
    const show = vi.fn();
    const active: EditorInput = tableInput("pg", "public", "orders_p1_a");
    provideEditorService({ activeInput: () => active } as never);
    provideToolWindowService({ show } as never);
    useDatabase.setState({
      connected: new Set(["pg"]),
      tables: { [tablesKey("pg", "public")]: { status: "ok", value: partitionedTables } },
      details: {},
      treeExpanded: new Set(["pg", "pg/public", "pg/public/tables"]),
    });
    try {
      render(<DatabaseView />);
      await act(() => executeAction("db.selectOpened"));
      await nextFrame();
      expect(detailsSpy).toHaveBeenCalledWith("pg", "public", "orders");
      expect(detailsSpy).toHaveBeenCalledWith("pg", "public", "orders_p1");
      expect(useDatabase.getState().selectedNode?.key).toBe(
        "pg/public/tables/orders/partitions/orders_p1/partitions/orders_p1_a",
      );
      expect(screen.queryByText("Loading…")).toBeNull();
    } finally {
      detailsSpy.mockRestore();
    }
  });

  it("navigates to grouped partitions from breadcrumbs and respects the object filter", async () => {
    const detailsSpy = vi.spyOn(commands, "dbTableDetails").mockResolvedValue({ status: "ok", data: emptyDetails });
    const show = vi.fn();
    const active: EditorInput = tableInput("pg", "public", "orders_p0");
    let changed = () => {};
    provideEditorService({
      activeInput: () => active,
      onActiveInputChange: (fn: () => void) => {
        changed = fn;
      },
    } as never);
    provideToolWindowService({ show } as never);
    useDatabase.setState({
      connected: new Set(["pg"]),
      tables: { [tablesKey("pg", "public")]: { status: "ok", value: partitionedTables } },
      details: {
        [detailsKey("pg", "public", "orders")]: { status: "ok", value: emptyDetails },
      },
      treeExpanded: new Set([
        "pg",
        "pg/public",
        "pg/public/tables",
        "pg/public/tables/orders",
        "pg/public/tables/orders/partitions",
      ]),
    });
    const disposeNavigation = installTableNavigation();
    const crumbs = () => useEditorNavigation.getState().trail?.segments;
    try {
      render(<DatabaseView />);
      expect(crumbs()?.map((s) => s.label)).toEqual([
        "Database",
        "PostgreSQL",
        "public",
        "tables",
        "orders",
        "orders_p0",
      ]);
      await act(() => crumbs()!.at(-1)!.run());
      await nextFrame();
      expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/tables/orders/partitions/orders_p0");
      expect(detailsSpy).not.toHaveBeenCalled();

      // Clicking the parent segment selects the parent table directly.
      await act(() => crumbs()!.at(-2)!.run());
      await nextFrame();
      expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/tables/orders");

      // When the object filter hides the parent table, the partition lives flat under tables.
      useDatabase.setState({
        sources: [
          {
            id: "pg",
            name: "PostgreSQL",
            driver: "postgres",
            options: { singleDatabase: true },
            introspection: { objectFilter: "orders_p*" },
          },
        ],
      });
      changed();
      expect(crumbs()?.map((s) => s.label)).toEqual(["Database", "PostgreSQL", "public", "tables", "orders_p0"]);
      await act(() => crumbs()!.at(-1)!.run());
      await nextFrame();
      expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/tables/orders_p0");

      useDatabase.setState({ selectedNode: null, selectedNodes: [] });
      await act(() => executeAction("db.selectOpened"));
      await nextFrame();
      expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/tables/orders_p0");
    } finally {
      disposeNavigation();
      detailsSpy.mockRestore();
    }
  });

  it("loads unexpanded parent details when clicking a partition breadcrumb while connected, and stays offline after disconnect", async () => {
    const detailsSpy = vi.spyOn(commands, "dbTableDetails").mockResolvedValue({ status: "ok", data: emptyDetails });
    const disconnectSpy = vi.spyOn(commands, "dbDisconnect").mockResolvedValue({ status: "ok", data: null });
    const connectSpy = vi.spyOn(commands, "dbConnect").mockResolvedValue({ status: "ok", data: null });
    const show = vi.fn();
    const active: EditorInput = tableInput("pg", "public", "orders_p1_a");
    provideEditorService({ activeInput: () => active } as never);
    provideToolWindowService({ show } as never);
    useDatabase.setState({
      connected: new Set(["pg"]),
      tables: { [tablesKey("pg", "public")]: { status: "ok", value: partitionedTables } },
      details: {},
      treeExpanded: new Set(["pg", "pg/public", "pg/public/tables"]),
    });
    const disposeNavigation = installTableNavigation();
    const crumbs = () => useEditorNavigation.getState().trail?.segments;
    try {
      render(<DatabaseView />);
      expect(crumbs()?.map((s) => s.label)).toEqual([
        "Database",
        "PostgreSQL",
        "public",
        "tables",
        "orders",
        "orders_p1",
        "orders_p1_a",
      ]);
      await act(async () => {
        crumbs()!.at(-1)!.run();
      });
      await nextFrame();
      expect(detailsSpy).toHaveBeenCalledWith("pg", "public", "orders");
      expect(detailsSpy).toHaveBeenCalledWith("pg", "public", "orders_p1");
      expect(useDatabase.getState().selectedNode?.key).toBe(
        "pg/public/tables/orders/partitions/orders_p1/partitions/orders_p1_a",
      );

      await act(async () => {
        await disconnect("pg");
      });
      detailsSpy.mockClear();
      connectSpy.mockClear();
      useDatabase.setState({ selectedNode: null, selectedNodes: [] });
      await act(() => crumbs()!.at(-1)!.run());
      await nextFrame();
      expect(useDatabase.getState().selectedNode?.key).toBe("pg");
      expect(detailsSpy).not.toHaveBeenCalled();
      expect(connectSpy).not.toHaveBeenCalled();
    } finally {
      disposeNavigation();
      detailsSpy.mockRestore();
      disconnectSpy.mockRestore();
      connectSpy.mockRestore();
    }
  });
});

describe("rendering", () => {
  it("doesn't re-render the tree while a query streams output and results", () => {
    let commits = 0;
    render(
      <Profiler id="database" onRender={() => commits++}>
        <DatabaseView />
      </Profiler>,
    );
    commits = 0;
    act(() => {
      for (let id = 0; id < 20; id++) {
        useDatabase.setState((s) => ({
          output: [...s.output, { id, time: id, kind: "result", text: `${id} rows` }],
          running: { "pg/console.sql": id },
        }));
      }
    });
    expect(commits).toBe(0);
  });
});

describe("double-clicking a data source whose connection failed", () => {
  const source = () => within(screen.getByRole("tree", { name: "Data sources" })).getByText("PostgreSQL");
  const spies = () => ({
    connect: vi.spyOn(commands, "dbConnect"),
    schemas: vi.spyOn(commands, "dbSchemas").mockResolvedValue({ status: "ok", data: ["public"] }),
  });
  afterEach(() => vi.restoreAllMocks());

  it("connects again, once at a time, and folds as usual when connected", async () => {
    useDatabase.setState({ schemas: { pg: { status: "error", message: "Cannot connect" } }, treeExpanded: new Set() });
    const { connect } = spies();
    let finish = () => {};
    connect.mockReturnValue(new Promise((resolve) => (finish = () => resolve({ status: "ok", data: null }))));
    render(<DatabaseView />);
    fireEvent.doubleClick(source());
    fireEvent.doubleClick(source());
    expect(connect).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await vi.waitFor(() => expect(useDatabase.getState().schemas.pg?.status).toBe("ok"));
    expect(source().closest('[role="treeitem"]')).toHaveAttribute("aria-expanded", "true");
    fireEvent.doubleClick(source());
    expect(source().closest('[role="treeitem"]')).toHaveAttribute("aria-expanded", "false");
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("can be tried again after another failure", async () => {
    useDatabase.setState({ schemas: { pg: { status: "error", message: "Cannot connect" } } });
    const { connect } = spies();
    connect.mockResolvedValue({ status: "error", error: { kind: "internal", message: "refused", data: null } });
    render(<DatabaseView />);
    fireEvent.doubleClick(source());
    await act(async () => {});
    fireEvent.doubleClick(source());
    await act(async () => {});
    expect(connect).toHaveBeenCalledTimes(2);
  });
});
