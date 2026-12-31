import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler } from "react";
import { DatabaseView } from "./DatabaseView";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { setLocale } from "@/platform/i18n";
import { commands } from "@/platform/ipc";
import { registerDatabaseTreeActions } from "./treeActions";
import { useProject } from "@/platform/project";
import { useQueryFiles } from "./queryFiles";
import { nodeMenu } from "./treeMenu";
import {
  detailsKey,
  disconnect,
  loadTables,
  refresh,
  revealInTree,
  schemasKey,
  selectInTree,
  setViewOptions,
  tablesKey,
  useDatabase,
} from "./store";
import { databaseKey, schemaNodeKey, treeIdentifier } from "./model";
import type { DbNode } from "./nodes";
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

const VIEW_OPTIONS_KEY = "openidea.database.viewOptions";
const DEFAULT_VIEW_OPTIONS = {
  hiddenKinds: [],
  groupNamespaces: false,
  groupServerObjects: true,
  groupSchemaObjects: true,
  groupObjectElements: true,
  groupByPrefix: false,
  separateProceduresAndFunctions: false,
  elementsUnderSchema: false,
  naturalOrder: true,
  sortSources: true,
  showAllNamespaces: false,
  showEmptyGroups: false,
  showSingleLevels: true,
  showGenerated: true,
  showVirtualObjects: true,
  showQueryFiles: true,
  showTableComments: true,
  showTableSizes: false,
  commentsInsteadOfDetails: false,
  showRefreshTime: false,
  boldSources: false,
};

beforeEach(() => {
  localStorage.removeItem(VIEW_OPTIONS_KEY);
  setContext("projectOpen", true);
  dispose = registerDatabaseTreeActions();
  useDatabase.setState({
    loaded: true,
    foldersLoaded: true,
    folders: [],
    connected: new Set(),
    unencrypted: new Set(),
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
    ...DEFAULT_VIEW_OPTIONS,
    selectedNode: null,
    selectedNodes: [],
    treeReveal: null,
    tableSizes: {},
    elements: {},
    serverObjects: {},
    treeExpanded: new Set(["pg", "pg/public", "pg/public/routines"]),
  });
});

it("marks a connected source whose connection lost TLS", () => {
  useDatabase.setState({ connected: new Set(["pg"]), unencrypted: new Set(["pg"]) });
  render(<DatabaseView />);
  const mark = screen.getByRole("img", { name: "Not encrypted" });
  expect(mark).toHaveAttribute("title", "The TLS handshake failed, so this connection is not encrypted.");
  act(() => useDatabase.setState({ connected: new Set() }));
  expect(screen.queryByRole("img", { name: "Not encrypted" })).toBeNull();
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
    expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/routines/calculate(text) function");
  });

  it("toggles through the action, persists the option, and restores the old expansion", async () => {
    expect(useDatabase.getInitialState().separateProceduresAndFunctions).toBe(false);
    render(<DatabaseView />);
    const tree = within(screen.getByRole("tree", { name: "Data sources" }));
    await act(() => executeAction("db.separateProceduresAndFunctions"));
    expect(JSON.parse(localStorage.getItem(VIEW_OPTIONS_KEY)!)).toEqual({
      ...DEFAULT_VIEW_OPTIONS,
      separateProceduresAndFunctions: true,
    });
    expect(tree.queryByText("routines")).toBeNull();
    const procedures = tree.getByText("procedures").closest('[role="treeitem"]')!;
    const functions = tree.getByText("functions").closest('[role="treeitem"]')!;
    expect(within(procedures as HTMLElement).getByText("1")).toBeInTheDocument();
    expect(within(functions as HTMLElement).getByText("2")).toBeInTheDocument();
    fireEvent.mouseDown(functions.querySelector("[data-tree-toggle]")!, { button: 0 });
    expect(tree.getAllByText("calculate")).toHaveLength(2);
    fireEvent.mouseDown(tree.getAllByText("calculate")[1]!, { button: 0 });
    expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/functions/calculate(text) function");
    await act(() => executeAction("db.separateProceduresAndFunctions"));
    expect(tree.getByText("routines").closest('[role="treeitem"]')).toHaveAttribute("aria-expanded", "true");
    expect(tree.getAllByText("calculate")).toHaveLength(2);
    expect(tree.getByText("refresh_data")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(VIEW_OPTIONS_KEY)!)).toEqual(DEFAULT_VIEW_OPTIONS);
  });

  it("drops the function, not the procedure of the same name", async () => {
    const routine = { name: "refresh", arguments: "", returns: null };
    useDatabase.setState({
      dialog: null,
      sources: [{ id: "pg", name: "Shop", driver: "mysql" }],
      objects: {
        [tablesKey("pg", "public")]: {
          routines: [
            { ...routine, kind: "function" },
            { ...routine, kind: "procedure" },
          ],
          packages: [],
          sequences: [],
        },
      },
    });
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getAllByText("refresh")[0]!, { button: 0 });
    await act(() => executeAction("db.drop"));
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "pg",
      objects: [{ kind: "function", schema: "public", name: "refresh", arguments: "" }],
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
    expect(JSON.parse(localStorage.getItem(VIEW_OPTIONS_KEY)!)).toEqual({
      ...DEFAULT_VIEW_OPTIONS,
      showTableComments: false,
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
      expect(JSON.parse(localStorage.getItem(VIEW_OPTIONS_KEY)!).showTableSizes).toBe(true);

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
      naturalOrder: false,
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

describe("view options", () => {
  /** The rows of a data source after those of its schemas. */
  const OBJECT_NODES = ["Database Objects", "Server Objects"];
  /** The rows under the data source, indented by level: the label with its count or detail. */
  const rows = () =>
    within(screen.getByRole("tree", { name: "Data sources" }))
      .getAllByRole("treeitem")
      .flatMap((row) => {
        const level = Number(row.getAttribute("aria-level"));
        return level > 1 ? [`${"  ".repeat(level - 2)}${row.textContent}`] : [];
      });
  const table = (name: string) => ({ name, kind: "table" as const });
  const tables = (...names: string[]) => ({
    [tablesKey("pg", "public")]: { status: "ok" as const, value: names.map(table) },
  });
  const row = (text: string) => screen.getByText(text).closest('[role="treeitem"]')!;
  const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

  beforeEach(() => {
    provideToolWindowService({ show: vi.fn() } as never);
    useDatabase.setState({
      dialog: null,
      viewMenuOpen: false,
      connected: new Set(["pg"]),
      tables: tables("account_roles", "account_users", "customers"),
      treeExpanded: new Set(["pg", "pg/public", "pg/public/tables"]),
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("sorts the objects of a schema by name and keeps the database's order without natural order", async () => {
    const orders = "pg/public/tables/orders";
    const column = { name: "total", dataType: "int8", nullable: false, default: null, primaryKey: false };
    useDatabase.setState({
      // In the order PostgreSQL returns them: upper case first, `orders_10` before `orders_2`.
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: [
            ...["Returns", "customers", "orders"].map(table),
            ...["orders_10", "orders_2"].map((name) => ({ ...table(name), parent: "public.orders" })),
          ],
        },
      },
      objects: {
        [tablesKey("pg", "public")]: {
          routines: [
            { name: "order_total", kind: "function", arguments: "", returns: null },
            { name: "close_order", kind: "procedure", arguments: "", returns: null },
          ],
          packages: [],
          sequences: [],
        },
      },
      details: {
        [detailsKey("pg", "public", "orders")]: {
          status: "ok",
          value: { columns: [column, { ...column, name: "id" }], indexes: [], foreignKeys: [], triggers: [] },
        },
      },
      treeExpanded: new Set([
        ...useDatabase.getState().treeExpanded,
        "pg/public/routines",
        orders,
        `${orders}/columns`,
        `${orders}/partitions`,
      ]),
    });
    render(<DatabaseView />);
    const columns = ["      columns2", "        totalint8", "        idint8", "      partitions2"];
    expect(rows()).toEqual([
      "public",
      "  tables3",
      "    customers",
      "    orders",
      ...columns,
      "        orders_2",
      "        orders_10",
      "    Returns",
      "  routines2",
      "    close_order()",
      "    order_total()",
      ...OBJECT_NODES,
    ]);
    await act(() => executeAction("db.naturalOrder"));
    expect(rows()).toEqual([
      "public",
      "  tables3",
      "    Returns",
      "    customers",
      "    orders",
      ...columns,
      "        orders_10",
      "        orders_2",
      "  routines2",
      "    order_total()",
      "    close_order()",
      ...OBJECT_NODES,
    ]);
  });

  it("loads a value stored before the newer options with their defaults", async () => {
    localStorage.setItem(
      VIEW_OPTIONS_KEY,
      '{"separateProceduresAndFunctions":true,"showTableComments":false,"showTableSizes":true}',
    );
    vi.resetModules();
    const { useDatabase: restarted } = await import("./store");
    expect(restarted.getState()).toMatchObject({
      ...DEFAULT_VIEW_OPTIONS,
      separateProceduresAndFunctions: true,
      showTableComments: false,
      showTableSizes: true,
    });
  });

  it("enables the toolbar's DDL button for each row Go to DDL can open", () => {
    const table = { id: "pg", schema: "public", table: "orders" };
    const rows: DbNode[] = [
      { kind: "source", key: "pg", source: { id: "pg", name: "PostgreSQL", driver: "postgres" } },
      { kind: "schema", key: "pg/public", id: "pg", schema: "public" },
      {
        kind: "routine",
        key: "pg/public/routines/calculate",
        id: "pg",
        schema: "public",
        routine: { name: "calculate", kind: "function", arguments: "", returns: "integer" },
      },
      {
        kind: "index",
        key: "pg/public/tables/orders/indexes/orders_pkey",
        ...table,
        index: { name: "orders_pkey", unique: true, columns: ["id"] },
      } as DbNode,
      {
        kind: "table",
        key: "pg/archive/public/tables/orders",
        id: "pg",
        catalog: "archive",
        schema: "public",
        table: { name: "orders", kind: "table" },
      },
    ];
    render(<DatabaseView />);
    const button = screen.getByRole("button", { name: "Go to DDL" });
    const enabled = rows.map((node) => {
      act(() => useDatabase.setState({ selectedNode: node, selectedNodes: [node] }));
      return [node.kind, !button.hasAttribute("disabled")];
    });
    expect(enabled).toEqual([
      ["source", false],
      ["schema", false],
      ["routine", true],
      ["index", true],
      ["table", false],
    ]);
  });

  it("opens the options from the toolbar and toggles the picked one", async () => {
    render(<DatabaseView />);
    fireEvent.click(screen.getByRole("button", { name: "View Options" }));
    const items = within(screen.getByRole("menu", { name: "View Options" })).getAllByRole("menuitemcheckbox");
    expect(items.map((item) => [item.textContent, item.getAttribute("aria-checked")])).toEqual([
      ["Databases and Schemas", "false"],
      ["Server and Database Objects", "true"],
      ["Schema Objects", "true"],
      ["Object Elements", "true"],
      ["Schema Objects by Prefix", "false"],
      ["Separate Procedures and Functions", "false"],
      ["Place Table Elements Under Schema", "false"],
      ["Use Natural Order When Sorting", "true"],
      ["Sort Folders and Data Sources", "true"],
      ["All Namespaces", "false"],
      ["Empty Groups", "false"],
      ["Single-Object Levels", "true"],
      ["Virtual Objects", "true"],
      ["Query Files", "true"],
      ["Table Comments", "true"],
      ["Table Sizes", "false"],
      ["Comments Instead of Details", "false"],
      ["Schema Refresh Time", "false"],
      ["Bold Folders and Data Sources", "false"],
    ]);
    await act(async () => fireEvent.click(items[4]!));
    expect(JSON.parse(localStorage.getItem(VIEW_OPTIONS_KEY)!)).toEqual({
      ...DEFAULT_VIEW_OPTIONS,
      groupByPrefix: true,
    });
  });

  it("keeps the selected procedure as the drop target when an option moves it to another folder", async () => {
    useDatabase.setState({ treeExpanded: new Set(["pg", "pg/public", "pg/public/routines"]) });
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getByText("refresh_data"), { button: 0 });
    await act(() => executeAction("db.separateProceduresAndFunctions"));
    expect(rows()).toContain("  procedures1");
    await act(() => executeAction("db.drop"));
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "pg",
      objects: [{ kind: "procedure", schema: "public", name: "refresh_data", arguments: "" }],
    });
  });

  it("shows the rest of a name in its prefix group, and uses the full one everywhere else", async () => {
    render(<DatabaseView />);
    await act(() => executeAction("db.groupByPrefix"));
    expect(rows().slice(1, 4)).toEqual(["  tables3", "    account_2", "    customers"]);
    fireEvent.doubleClick(screen.getByText("account_"));
    expect(rows().slice(2, 6)).toEqual(["    account_2", "      roles", "      users", "    customers"]);
    expect(row("users")).toHaveAccessibleDescription("account_users");
    fireEvent.mouseDown(screen.getByText("users"), { button: 0 });
    await act(() => executeAction("db.drop"));
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "pg",
      objects: [{ kind: "table", schema: "public", name: "account_users" }],
    });
  });

  it("reads the tables again on Refresh of a prefix group", async () => {
    vi.spyOn(commands, "dbConnect").mockResolvedValue({ status: "ok", data: null });
    const read = vi.spyOn(commands, "dbTables").mockResolvedValue({
      status: "ok",
      data: ["account_logins", "account_roles", "account_users"].map(table),
    });
    useDatabase.setState({ groupByPrefix: true });
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getByText("account_"), { button: 0 });
    await act(() => executeAction("db.refresh"));
    expect(read).toHaveBeenCalledWith("pg", "public");
    expect(rows()[2]).toBe("    account_3");
  });

  it("does not drop a selected table that a new table put in a closed group", async () => {
    useDatabase.setState({ groupByPrefix: true, tables: tables("account_users", "customers") });
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getByText("account_users"), { button: 0 });
    act(() => useDatabase.setState({ tables: tables("account_roles", "account_users") }));
    expect(rows()[2]).toBe("    account_2");
    await act(() => executeAction("db.drop"));
    expect(useDatabase.getState().dialog).toBeNull();
    fireEvent.doubleClick(screen.getByText("account_"));
    fireEvent.mouseDown(screen.getByText("users"), { button: 0 });
    await act(() => executeAction("db.drop"));
    expect(useDatabase.getState().dialog).toMatchObject({ kind: "drop", objects: [{ name: "account_users" }] });
  });

  it("offers to drop the clicked table when another selected one is gone", async () => {
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getByText("customers"), { button: 0 });
    fireEvent.mouseDown(screen.getByText("account_users"), { button: 0, metaKey: true });
    const customers = useDatabase.getState().selectedNodes.find((n) => n.key.endsWith("/customers"))!;
    act(() => useDatabase.setState({ tables: tables("customers") }));
    await act(() => executeAction("db.drop", [customers]));
    expect(useDatabase.getState().dialog).toMatchObject({ kind: "drop", objects: [{ name: "customers" }] });
  });

  it("keeps the selected table when an option is switched while the tables are read", async () => {
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getByText("account_users"), { button: 0 });
    const loaded = useDatabase.getState().tables;
    const loading = Object.fromEntries(Object.keys(loaded).map((key) => [key, { status: "loading" as const }]));
    act(() => useDatabase.setState({ tables: loading }));
    await act(() => executeAction("db.groupByPrefix"));
    await act(async () => useDatabase.setState({ tables: loaded }));
    expect(useDatabase.getState().selectedNode?.key).toBe("pg/public/tables/account_users");
    expect(row("users")).toHaveAttribute("aria-selected", "true");
  });

  it("opens the group of a table that is revealed", async () => {
    useDatabase.setState({ groupByPrefix: true });
    render(<DatabaseView />);
    act(() => selectInTree(["pg", "pg/public", "pg/public/tables"], "pg/public/tables/account_users"));
    await nextFrame();
    expect(row("users")).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the selected tables, and selects the folder of a group that is gone, when an option is switched", async () => {
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getByText("account_users"), { button: 0 });
    fireEvent.mouseDown(screen.getByText("customers"), { button: 0, metaKey: true });
    const selected = () => useDatabase.getState().selectedNodes.map((node) => node.key);
    await act(() => executeAction("db.groupByPrefix"));
    expect(rows().slice(2, 6)).toEqual(["    account_2", "      roles", "      users", "    customers"]);
    expect(selected()).toEqual(["pg/public/tables/account_users", "pg/public/tables/customers"]);

    fireEvent.mouseDown(screen.getByText("account_"), { button: 0 });
    await act(() => executeAction("db.groupByPrefix"));
    expect(selected()).toEqual(["pg/public/tables"]);
  });

  it("hides the kinds unchecked in the menu, which stays open, and never drops a hidden table", async () => {
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getByText("customers"), { button: 0 });
    const eye = screen.getByRole("button", { name: "View Options" });
    fireEvent.click(eye);
    fireEvent.click(screen.getByText("Filter"));
    await act(async () => fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Tables" })));
    expect(screen.getByRole("menuitemcheckbox", { name: "Tables" })).toHaveAttribute("aria-checked", "false");
    expect(rows()).toEqual(["public", "  routines3", ...OBJECT_NODES]);
    expect(eye).toHaveAttribute("aria-pressed", "true");
    expect(JSON.parse(localStorage.getItem(VIEW_OPTIONS_KEY)!)).toMatchObject({ hiddenKinds: ["tables"] });
    expect(useDatabase.getState().selectedNodes).toMatchObject([{ kind: "schema", schema: "public" }]);

    await act(async () => fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Routines" })));
    expect(rows()).toEqual(["public", "  Hidden by the filter", ...OBJECT_NODES]);
    await act(async () => fireEvent.click(screen.getByText("Show All")));
    expect(rows()).toContain("    customers");
    expect(eye).toHaveAttribute("aria-pressed", "false");
  });

  it("lists the kinds the data sources can have, and the hidden ones", () => {
    useDatabase.setState({
      sources: [
        { id: "pg", name: "PostgreSQL", driver: "postgres" },
        { id: "lite", name: "SQLite", driver: "sqlite" },
      ],
      hiddenKinds: ["packages"],
    });
    render(<DatabaseView />);
    fireEvent.click(screen.getByRole("button", { name: "View Options" }));
    const options = screen.getAllByRole("menuitemcheckbox").length;
    fireEvent.click(screen.getByText("Filter"));
    const kinds = screen.getAllByRole("menuitemcheckbox").slice(options);
    expect(kinds.map((item) => item.textContent)).toEqual([
      "Tables",
      "Foreign Tables",
      "Views",
      "Materialized Views",
      "Routines",
      "Packages",
      "Sequences",
      "Server Objects",
      "Database Objects",
    ]);
  });

  it("ignores stored kinds it does not know", async () => {
    localStorage.setItem(VIEW_OPTIONS_KEY, '{"hiddenKinds":["views","triggers",1]}');
    vi.resetModules();
    const { useDatabase: restarted } = await import("./store");
    expect(restarted.getState().hiddenKinds).toEqual(["views"]);
  });

  it("lists sources in their stored order when they are not sorted", async () => {
    useDatabase.setState({
      sources: ["Shop", "Archive"].map((name) => ({ id: name, name, driver: "sqlite" as const })),
      folders: [
        { id: "b", name: "Beta", order: 1, sources: [] },
        { id: "a", name: "Alpha", order: 0, sources: [] },
      ],
    });
    render(<DatabaseView />);
    const names = () => screen.getAllByRole("treeitem").map((item) => item.textContent);
    expect(names()).toEqual(["Alpha0", "Beta0", "Archive", "Shop", "Query Workspace"]);
    await act(() => executeAction("db.sortSources"));
    expect(names()).toEqual(["Beta0", "Alpha0", "Shop", "Archive", "Query Workspace"]);
  });

  it("lists the schemas that the selection leaves out with All Namespaces, and loads one like any other", async () => {
    useDatabase.setState({
      sources: [
        {
          id: "pg",
          name: "PostgreSQL",
          driver: "postgres",
          options: { singleDatabase: true },
          introspection: { allSchemas: false, schemas: ["public"] },
        },
      ],
      schemas: { pg: { status: "ok", value: ["audit", "public"] } },
      groupNamespaces: true,
      treeExpanded: new Set(["pg", "pg/:schemas"]),
    });
    vi.spyOn(commands, "dbConnect").mockResolvedValue({ status: "ok", data: null });
    vi.spyOn(commands, "dbTables").mockResolvedValue({ status: "ok", data: [table("changes")] });
    render(<DatabaseView />);
    expect(rows()).toEqual(["schemas1", "  public", ...OBJECT_NODES]);
    await act(() => executeAction("db.showAllNamespaces"));
    expect(rows()).toEqual(["schemas2", "  audit", "  public", ...OBJECT_NODES]);
    fireEvent.doubleClick(screen.getByText("audit"));
    await waitFor(() => expect(rows()).toEqual(["schemas2", "  audit", "    tables1", "  public", ...OBJECT_NODES]));
  });

  it("selects the source, not a database, when the selected databases folder is gone", async () => {
    useDatabase.setState({
      sources: [{ id: "pg", name: "Shop", driver: "postgres" }],
      databases: { pg: { status: "ok", value: { names: ["reporting", "shop"], current: "shop" } } },
      groupNamespaces: true,
    });
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getByText("databases"), { button: 0 });
    await act(() => executeAction("db.groupNamespaces"));
    expect(rows()).toEqual(["reporting", "shop1 of 1", "Server Objects"]);
    expect(useDatabase.getState().selectedNodes).toMatchObject([{ kind: "source", key: "pg" }]);
  });

  it("selects the source, not the current database, when a selected DuckDB database is left out again", async () => {
    useDatabase.setState({
      sources: [
        {
          id: "duck",
          name: "DuckDB",
          driver: "jdbc",
          vendor: "duckdb",
          introspection: { allDatabases: false, databases: ["memory"] },
        },
      ],
      databases: { duck: { status: "ok", value: { names: ["analytics", "memory"], current: "memory" } } },
      showAllNamespaces: true,
      treeExpanded: new Set(["duck"]),
    });
    render(<DatabaseView />);
    fireEvent.mouseDown(screen.getByText("analytics"), { button: 0 });
    await act(() => executeAction("db.showAllNamespaces"));
    expect(useDatabase.getState().selectedNodes).toMatchObject([{ kind: "source", key: "duck" }]);
  });

  describe("the folders and groups of a schema", () => {
    const orders = "pg/public/tables/orders";
    const column = (name: string, primaryKey = false) => ({
      name,
      dataType: "int8",
      nullable: false,
      default: null,
      primaryKey,
    });

    beforeEach(() => {
      useDatabase.setState({
        // In the order PostgreSQL returns them: upper case first, `orders_10` before `orders_2`.
        tables: {
          [tablesKey("pg", "public")]: {
            status: "ok",
            value: [
              { name: "Returns", kind: "table" },
              { name: "customers", kind: "table" },
              { name: "open_orders", kind: "view" },
              { name: "orders", kind: "table" },
              { name: "orders_10", kind: "table", parent: "public.orders" },
              { name: "orders_2", kind: "table", parent: "public.orders" },
            ],
          },
        },
        objects: {
          [tablesKey("pg", "public")]: {
            routines: [
              { name: "order_total", kind: "function", arguments: "", returns: null },
              { name: "close_order", kind: "procedure", arguments: "", returns: null },
            ],
            packages: [],
            sequences: [{ name: "orders_id_seq", dataType: "bigint" }],
          },
        },
        details: {
          [detailsKey("pg", "public", "orders")]: {
            status: "ok",
            value: {
              columns: [column("id", true), column("customer_id")],
              indexes: [{ name: "orders_pkey", unique: true, columns: ["id"] }],
              foreignKeys: [],
              triggers: [],
            },
          },
        },
        treeExpanded: new Set([
          "pg",
          "pg/public",
          "pg/public/tables",
          "pg/public/routines",
          orders,
          `${orders}/columns`,
          `${orders}/partitions`,
        ]),
      });
    });

    const grouped = [
      "    orders",
      "      columns2",
      "        idint8",
      "        customer_idint8",
      "      partitions2",
      "        orders_2",
      "        orders_10",
      "      keys1",
      "      indexes1",
    ];
    const others = ["  views1", "  routines2", "    close_order()", "    order_total()", "  sequences1"];

    it.each([
      ["the defaults", [], ["public", "  tables3", "    customers", ...grouped, "    Returns", ...others]],
      [
        "Schema Objects off",
        ["db.groupSchemaObjects"],
        [
          "public",
          "  customers",
          ...grouped.map((row) => row.slice(2)),
          "  Returns",
          "  open_orders",
          "  close_order()",
          "  order_total()",
          "  orders_id_seqbigint",
        ],
      ],
      [
        "Object Elements off",
        ["db.groupObjectElements"],
        [
          "public",
          "  tables3",
          "    customers",
          "    orders",
          "      idint8",
          "      customer_idint8",
          "      orders_2",
          "      orders_10",
          "    Returns",
          ...others,
        ],
      ],
      [
        "Empty Groups on",
        ["db.showEmptyGroups"],
        [
          "public",
          "  tables3",
          "    customers",
          ...grouped.slice(0, -1),
          "      foreign keys",
          "      indexes1",
          "      checks",
          "      triggers",
          "    Returns",
          "  foreign tables",
          "  views1",
          "  materialized views",
          ...others.slice(1),
        ],
      ],
      [
        "Empty Groups on with both groupings off",
        ["db.showEmptyGroups", "db.groupSchemaObjects", "db.groupObjectElements"],
        [
          "public",
          "  customers",
          "  orders",
          "    idint8",
          "    customer_idint8",
          "    orders_2",
          "    orders_10",
          "  Returns",
          "  open_orders",
          "  close_order()",
          "  order_total()",
          "  orders_id_seqbigint",
        ],
      ],
      [
        "Databases and Schemas on",
        ["db.groupNamespaces"],
        [
          "schemas1",
          "  public",
          ...["  tables3", "    customers", ...grouped, "    Returns", ...others].map((row) => `  ${row}`),
        ],
      ],
      [
        "Single-Object Levels off, which leaves a folder with one schema out too",
        ["db.showSingleLevels", "db.groupNamespaces"],
        ["  tables3", "    customers", ...grouped, "    Returns", ...others].map((row) => row.slice(2)),
      ],
    ] as [string, string[], string[]][])("lists the rows for %s", async (_name, actions, expected) => {
      render(<DatabaseView />);
      await act(async () => {
        for (const action of actions) void executeAction(action);
      });
      expect(rows()).toEqual([...expected, ...OBJECT_NODES]);
    });

    it("shows only the empty folders and groups the driver can have", () => {
      useDatabase.setState({
        showEmptyGroups: true,
        sources: [{ id: "lite", name: "SQLite", driver: "sqlite" }],
        schemas: { lite: { status: "ok", value: ["main"] } },
        tables: { [tablesKey("lite", "main")]: { status: "ok", value: [{ name: "open_orders", kind: "view" }] } },
        details: {
          [detailsKey("lite", "main", "open_orders")]: {
            status: "ok",
            value: { columns: [column("id")], indexes: [], foreignKeys: [], triggers: [] },
          },
        },
        treeExpanded: new Set(["lite", "lite/main", "lite/main/views", "lite/main/views/open_orders"]),
      });
      render(<DatabaseView />);
      expect(rows()).toEqual(["main", "  tables", "  views1", "    open_orders", "      columns1", "      triggers"]);
      expect(screen.getByText("tables").closest('[role="treeitem"]')).not.toHaveAttribute("aria-expanded");
    });

    it("shows an empty partitions group on a partitioned table only", () => {
      const details = { columns: [column("id")], indexes: [], foreignKeys: [], triggers: [] };
      useDatabase.setState({
        showEmptyGroups: true,
        tables: {
          [tablesKey("pg", "public")]: {
            status: "ok",
            value: [
              { name: "customers", kind: "table" },
              { name: "orders", kind: "table" },
            ],
          },
        },
        details: {
          [detailsKey("pg", "public", "customers")]: { status: "ok", value: details },
          [detailsKey("pg", "public", "orders")]: {
            status: "ok",
            value: { ...details, partitioning: "RANGE (created_at)" },
          },
        },
        treeExpanded: new Set(["pg", "pg/public", "pg/public/tables", "pg/public/tables/customers", orders]),
      });
      render(<DatabaseView />);
      const empty = ["      keys", "      foreign keys", "      indexes", "      checks", "      triggers"];
      expect(rows().slice(0, 16)).toEqual([
        "public",
        "  tables2",
        "    customers",
        "      columns1",
        ...empty,
        "    orders",
        "      columns1",
        "      partitions",
        ...empty.slice(0, 4),
      ]);
    });

    it("shows no empty materialized views folder for DuckDB, which has none", () => {
      const database = databaseKey("duck", "shop", true);
      const schema = schemaNodeKey("duck", "main", "shop");
      useDatabase.setState({
        showEmptyGroups: true,
        sources: [{ id: "duck", name: "DuckDB", driver: "jdbc", vendor: "duckdb" }],
        databases: { duck: { status: "ok", value: { names: ["shop"], current: "shop" } } },
        schemas: { [schemasKey("duck", "shop")]: { status: "ok", value: ["main"] } },
        tables: { [tablesKey("duck", "main", "shop")]: { status: "ok", value: [{ name: "orders", kind: "table" }] } },
        treeExpanded: new Set(["duck", database, schema]),
      });
      render(<DatabaseView />);
      expect(rows()).toEqual(["shop1 of 1", "  main", "    tables1", "    views"]);
    });

    it("reveals a column with both groupings off, and the table of an element that is not listed", async () => {
      useDatabase.setState({ groupSchemaObjects: false, groupObjectElements: false, treeExpanded: new Set() });
      const active = tableInput("pg", "public", "orders");
      provideEditorService({ activeInput: () => active } as never);
      const disposeNavigation = installTableNavigation();
      try {
        render(<DatabaseView />);
        await act(() => revealInTree("pg", "public", "orders", "table", "customer_id"));
        await nextFrame();
        expect(useDatabase.getState().selectedNode).toMatchObject({ kind: "column", column: { name: "customer_id" } });

        act(() => selectInTree(["pg", "pg/public", "pg/public/tables", orders], `${orders}/indexes/orders_pkey`));
        await nextFrame();
        expect(useDatabase.getState().selectedNode).toMatchObject({ kind: "table", table: { name: "orders" } });

        // The path above the editor has no folder either.
        const labels = () => useEditorNavigation.getState().trail?.segments.map((segment) => segment.label);
        expect(labels()).toEqual(["Database", "PostgreSQL", "public", "orders"]);
        act(() => useDatabase.setState({ groupSchemaObjects: true }));
        expect(labels()).toEqual(["Database", "PostgreSQL", "public", "tables", "orders"]);
      } finally {
        disposeNavigation();
      }
    });

    it("keeps the selected tables when an option leaves them shown", async () => {
      render(<DatabaseView />);
      fireEvent.mouseDown(screen.getByText("customers"), { button: 0 });
      fireEvent.mouseDown(screen.getByText("Returns"), { button: 0, metaKey: true });
      await act(() => executeAction("db.groupSchemaObjects"));
      const { selectedNode, selectedNodes } = useDatabase.getState();
      expect(selectedNode?.key).toBe("pg/public/tables/Returns");
      expect(selectedNodes.map((node) => node.key)).toEqual(["pg/public/tables/customers", "pg/public/tables/Returns"]);
    });

    it("selects the table when an option hides the selected index", async () => {
      useDatabase.setState({ treeExpanded: new Set([...useDatabase.getState().treeExpanded, `${orders}/indexes`]) });
      render(<DatabaseView />);
      fireEvent.mouseDown(screen.getByText("orders_pkey"), { button: 0 });
      expect(useDatabase.getState().selectedNode).toMatchObject({ kind: "index", index: { name: "orders_pkey" } });
      await act(() => executeAction("db.groupObjectElements"));
      expect(useDatabase.getState().selectedNodes).toMatchObject([{ kind: "table", table: { name: "orders" } }]);
    });

    it("keeps the selected column shown when the folders and groups are switched on", async () => {
      useDatabase.setState({
        groupSchemaObjects: false,
        groupObjectElements: false,
        treeExpanded: new Set(["pg", "pg/public", orders]),
      });
      render(<DatabaseView />);
      fireEvent.mouseDown(screen.getByText("customer_id"), { button: 0 });
      await act(() => executeAction("db.groupSchemaObjects"));
      await act(() => executeAction("db.groupObjectElements"));
      expect(rows().slice(0, 7)).toEqual([
        "public",
        "  tables3",
        "    customers",
        "    orders",
        "      columns2",
        "        idint8",
        "        customer_idint8",
      ]);
      expect(useDatabase.getState().selectedNodes).toMatchObject([{ kind: "column", column: { name: "customer_id" } }]);
    });
  });

  describe("with Single-Object Levels off", () => {
    // The connection starts in a database that is not listed, so the only one has a connection of its own.
    const databases = { ms: { status: "ok" as const, value: { names: ["shop"], current: "master" } } };
    beforeEach(() => {
      useDatabase.setState({
        sources: [{ id: "ms", name: "SQL Server", driver: "sqlServer" }],
        connected: new Set(["ms"]),
        databases,
        schemas: {},
        tables: {},
        objects: {},
        showSingleLevels: false,
        treeExpanded: new Set(["ms"]),
      });
      vi.spyOn(commands, "dbConnect").mockResolvedValue({ status: "ok", data: null });
      vi.spyOn(commands, "dbDisconnect").mockResolvedValue({ status: "ok", data: null });
      vi.spyOn(commands, "dbSchemas").mockResolvedValue({ status: "ok", data: ["dbo"] });
      vi.spyOn(commands, "dbTables").mockResolvedValue({ status: "ok", data: [table("orders")] });
    });

    it("loads and lists the rows of the only database and schema under the source", async () => {
      render(<DatabaseView />, { reactStrictMode: true });
      await waitFor(() => expect(rows()).toEqual(["tables1", ...OBJECT_NODES]));
      expect(commands.dbSchemas).toHaveBeenCalledTimes(1);
      expect(commands.dbTables).toHaveBeenCalledTimes(1);
      expect(commands.dbTables).toHaveBeenCalledWith("ms:shop", "dbo");

      await act(() => executeAction("db.showSingleLevels"));
      expect(rows()).toEqual(["shop1 of 1", "  dbo", "    tables1", "  Database Objects", "Server Objects"]);
    });

    it("selects the source when the selected schema loses its row", async () => {
      useDatabase.setState({
        showSingleLevels: true,
        schemas: { "ms:shop": { status: "ok", value: ["dbo"] } },
        treeExpanded: new Set(["ms", databaseKey("ms", "shop")]),
      });
      render(<DatabaseView />);
      fireEvent.mouseDown(screen.getByText("dbo"), { button: 0 });
      await act(() => executeAction("db.showSingleLevels"));
      expect(useDatabase.getState().selectedNode).toMatchObject({ kind: "source", key: "ms" });
    });

    it("leaves the folder around several schemas out too", () => {
      useDatabase.setState({
        sources: [{ id: "lite", name: "Archive", driver: "sqlite" }],
        schemas: { lite: { status: "ok", value: ["main", "old"] } },
        groupNamespaces: true,
        treeExpanded: new Set(["lite"]),
      });
      render(<DatabaseView />);
      expect(rows()).toEqual(["main", "old"]);
    });

    it("closes the source, and does not connect again, when its only database is disconnected", async () => {
      render(<DatabaseView />);
      await waitFor(() => expect(rows()).toEqual(["tables1", ...OBJECT_NODES]));
      const connects = vi.mocked(commands.dbConnect).mock.calls.length;
      await act(() => disconnect("ms:shop"));
      await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
      expect(rows()).toEqual([]);
      expect(commands.dbConnect).toHaveBeenCalledTimes(connects);
    });

    it("lists the rows again when the source is opened after Collapse All", async () => {
      render(<DatabaseView />);
      await waitFor(() => expect(rows()).toEqual(["tables1", ...OBJECT_NODES]));
      await act(() => executeAction("db.collapseAll"));
      expect(rows()).toEqual([]);
      await act(async () => fireEvent.doubleClick(screen.getByText("SQL Server")));
      expect(rows()).toEqual(["tables1", ...OBJECT_NODES]);
    });

    it("keeps the source open when its only database was closed while it had a row", async () => {
      render(<DatabaseView />);
      await waitFor(() => expect(rows()).toEqual(["tables1", ...OBJECT_NODES]));
      await act(() => executeAction("db.showSingleLevels"));
      fireEvent.doubleClick(screen.getByText("shop"));
      expect(rows()).toEqual(["shop1 of 1", "Server Objects"]);
      await act(() => executeAction("db.showSingleLevels"));
      expect(rows()).toEqual(["tables1", ...OBJECT_NODES]);
    });

    it("reads the tables of each schema once on Refresh when one database is slower", async () => {
      useDatabase.setState({
        databases: { ms: { status: "ok", value: { names: ["reporting", "shop"], current: "master" } } },
        schemas: { "ms:shop": { status: "ok", value: ["dbo"] }, "ms:reporting": { status: "ok", value: ["dbo"] } },
        tables: Object.fromEntries(
          ["ms:shop", "ms:reporting"].map((id) => [
            tablesKey(id, "dbo"),
            { status: "ok" as const, value: [table("orders")] },
          ]),
        ),
        treeExpanded: new Set(["ms", ...["shop", "reporting"].map((name) => databaseKey("ms", name))]),
      });
      vi.spyOn(commands, "dbDatabases").mockResolvedValue({
        status: "ok",
        data: { names: ["reporting", "shop"], current: "master" },
      });
      vi.mocked(commands.dbSchemas).mockImplementation(async (id) => {
        if (id === "ms:reporting") await new Promise((resolve) => setTimeout(resolve, 20));
        return { status: "ok", data: ["dbo"] };
      });
      render(<DatabaseView />);
      await act(() => refresh("ms"));
      expect(vi.mocked(commands.dbTables).mock.calls).toEqual([
        ["ms:shop", "dbo"],
        ["ms:reporting", "dbo"],
      ]);
    });

    it("opens a closed source with the double-click that tries its only database again", async () => {
      useDatabase.setState({
        schemas: { "ms:shop": { status: "error", message: "connection lost" } },
        treeExpanded: new Set(),
      });
      render(<DatabaseView />);
      await act(async () => fireEvent.doubleClick(screen.getByText("SQL Server")));
      await waitFor(() => expect(rows()).toEqual(["tables1", ...OBJECT_NODES]));
    });

    it("tries the only database again when its connection failed", async () => {
      vi.mocked(commands.dbConnect).mockResolvedValue({
        status: "error",
        error: { kind: "internal", message: "refused", data: null },
      });
      render(<DatabaseView />);
      await waitFor(() => expect(rows()).toEqual(["Cannot connect", "Server Objects"]));
      expect(commands.dbConnect).toHaveBeenCalledTimes(1);
      fireEvent.doubleClick(screen.getByText("SQL Server"));
      await act(async () => {});
      expect(commands.dbConnect).toHaveBeenCalledTimes(2);
    });
  });
});

describe("details, query files and virtual objects", () => {
  const items = "pg/public/tables/order_items";
  const tree = () => within(screen.getByRole("tree", { name: "Data sources" }));
  const row = (text: string) => tree().getByText(text).closest('[role="treeitem"]')!;
  const texts = () =>
    tree()
      .getAllByRole("treeitem")
      .map((item) => item.textContent?.replace(/\d+ of \d+/, ""));

  beforeEach(() => {
    provideToolWindowService({ show: vi.fn() } as never);
    useDatabase.setState({
      dialog: null,
      connected: new Set(["pg"]),
      sources: [
        {
          id: "pg",
          name: "PostgreSQL",
          driver: "postgres",
          options: { singleDatabase: true },
          virtualForeignKeys: [
            {
              schema: "public",
              table: "order_items",
              columns: ["product_id"],
              refSchema: "public",
              refTable: "products",
              refColumns: ["id"],
            },
          ],
        },
      ],
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: [{ name: "order_items", kind: "table", comment: "What was bought" }],
        },
      },
      details: {
        [detailsKey("pg", "public", "order_items")]: {
          status: "ok",
          value: {
            columns: [
              { name: "id", dataType: "int8", nullable: false, default: null, primaryKey: true },
              {
                name: "product_id",
                dataType: "int8",
                nullable: false,
                default: null,
                primaryKey: false,
                comment: "The product",
              },
            ],
            indexes: [],
            foreignKeys: [],
            triggers: [],
          },
        },
      },
      treeExpanded: new Set(["pg", "pg/public", "pg/public/tables", items]),
    });
    useQueryFiles.setState({ files: { pg: [] } });
  });
  afterEach(() => {
    useQueryFiles.setState({ files: {} });
    vi.restoreAllMocks();
  });

  it("lists virtual foreign keys after the keys, and can go to their table but not drop them", async () => {
    useDatabase.setState({
      treeExpanded: new Set([...useDatabase.getState().treeExpanded, `${items}/virtualForeignKeys`]),
    });
    render(<DatabaseView />);
    expect(texts().slice(4, 9)).toEqual([
      "columns2",
      "keys1",
      "virtual foreign keys1",
      "foreign-key #1(product_id) → products (id)",
      "routines3",
    ]);
    fireEvent.mouseDown(tree().getByText("foreign-key #1"), { button: 0 });
    await act(() => executeAction("db.drop"));
    expect(useDatabase.getState().dialog).toBeNull();
    const menu = nodeMenu(useDatabase.getState().selectedNode);
    expect(menu.flatMap((item) => ("submenu" in item ? item.submenu! : [item]))).toMatchObject([
      { action: "db.refresh" },
      { kind: "separator" },
      { action: "db.goToReferencedTable" },
    ]);

    await act(() => executeAction("db.showVirtualObjects"));
    expect(texts()).not.toContain("virtual foreign keys1");
    expect(useDatabase.getState().selectedNode).toMatchObject({ kind: "table", key: items });
  });

  it("lists the query files last under their source and opens one on a double-click", async () => {
    const openFile = vi.fn();
    provideEditorService({ openFile } as never);
    useQueryFiles.setState({ files: { pg: ["/data/consoles/db/pg.sales/console.sql", "/work/shop/monthly.sql"] } });
    useDatabase.setState({
      consoles: {},
      treeExpanded: new Set(["pg", "pg/:files"]),
    });
    render(<DatabaseView />);
    expect(texts()).toEqual([
      "PostgreSQL",
      "public",
      "Database Objects",
      "Server Objects",
      "query files2",
      "console.sqlsales",
      "monthly.sql",
      "Query Workspace",
    ]);
    await act(async () => fireEvent.doubleClick(tree().getByText("console.sql")));
    expect(openFile).toHaveBeenCalledWith("/data/consoles/db/pg.sales/console.sql", { focus: true });
    expect(useDatabase.getState().consoles).toEqual({ "/data/consoles/db/pg.sales/console.sql": "pg:sales" });

    await act(() => executeAction("db.showQueryFiles"));
    expect(texts()).toEqual(["PostgreSQL", "public", "Database Objects", "Server Objects", "Query Workspace"]);
  });

  it("selects the source, not a database, when the selected query file is hidden", async () => {
    useQueryFiles.setState({ files: { pg: ["/data/consoles/db/pg.reporting/console.sql"] } });
    useDatabase.setState({
      sources: [{ id: "pg", name: "Shop", driver: "postgres" }],
      databases: { pg: { status: "ok", value: { names: ["reporting", "shop"], current: "shop" } } },
      consoles: {},
      treeExpanded: new Set(["pg", "pg/:files"]),
    });
    render(<DatabaseView />);
    fireEvent.mouseDown(tree().getByText("console.sql"), { button: 0 });
    await act(() => executeAction("db.showQueryFiles"));
    expect(useDatabase.getState().selectedNodes).toMatchObject([{ kind: "source", key: "pg" }]);
  });

  it("reads the query files again on Refresh", async () => {
    const folder = "/data/consoles/db";
    const entry = (path: string, kind: "file" | "dir") => ({ name: path.split("/").pop(), path, kind }) as never;
    vi.spyOn(commands, "dbConsolesDir").mockResolvedValue({ status: "ok", data: folder });
    vi.spyOn(commands, "fsReadDir").mockImplementation(async (path) => ({
      status: "ok",
      data: [path === folder ? entry(`${path}/pg`, "dir") : entry(`${path}/console.sql`, "file")],
    }));
    useDatabase.setState({ consoles: {} });
    render(<DatabaseView />);
    await act(async () => useQueryFiles.setState({ files: { pg: ["/work/shop/monthly.sql"] } }));
    fireEvent.mouseDown(tree().getByText("query files"), { button: 0 });
    await act(() => executeAction("db.refresh"));
    await waitFor(() => expect(useQueryFiles.getState().files).toEqual({ pg: [`${folder}/pg/console.sql`] }));
  });

  it("keeps the schemas folder beside the query files without single-object levels", () => {
    useQueryFiles.setState({ files: { pg: ["/work/shop/monthly.sql"] } });
    useDatabase.setState({
      sources: [{ id: "pg", name: "Archive", driver: "sqlite" }],
      schemas: { pg: { status: "ok", value: ["main", "old"] } },
      groupNamespaces: true,
      showSingleLevels: false,
      treeExpanded: new Set(["pg"]),
    });
    render(<DatabaseView />);
    expect(texts()).toEqual(["Archive2", "schemas2", "query files1", "Query Workspace"]);
    act(() => useQueryFiles.setState({ files: { pg: [] } }));
    expect(texts()).toEqual(["Archive2", "main", "old", "Query Workspace"]);
  });

  it("reads the query files of a source only once it is expanded", async () => {
    const read = vi.spyOn(commands, "dbConsolesDir").mockResolvedValue({ status: "ok", data: "/data/consoles/db" });
    vi.spyOn(commands, "fsReadDir").mockResolvedValue({ status: "ok", data: [] });
    useDatabase.setState({
      sources: [{ id: "unread", name: "Archive", driver: "sqlite" }],
      schemas: { unread: { status: "ok", value: ["main"] } },
      treeExpanded: new Set(),
    });
    render(<DatabaseView />);
    expect(read).not.toHaveBeenCalled();
    await act(async () => fireEvent.doubleClick(tree().getByText("Archive")));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("shows comments instead of details, which the tooltip still has", async () => {
    useDatabase.setState({
      showTableComments: false,
      treeExpanded: new Set([...useDatabase.getState().treeExpanded, `${items}/columns`, "pg/public/routines"]),
    });
    render(<DatabaseView />);
    expect(texts()).toContain("product_idint8");
    await act(() => executeAction("db.commentsInsteadOfDetails"));
    expect(texts().slice(3)).toEqual([
      "order_itemsWhat was bought",
      "columns2",
      "id",
      "product_idThe product",
      "keys1",
      "virtual foreign keys1",
      "routines3",
      "calculate",
      "calculate",
      "refresh_data",
      "Database Objects",
      "Server Objects",
      "Query Workspace",
    ]);
    expect(row("product_id")).toHaveAccessibleDescription("int8 · The product");
    expect(row("refresh_data")).toHaveAccessibleDescription("()");
  });

  it("shows when a schema was last read, with the date once that is another day", async () => {
    vi.spyOn(commands, "dbConnect").mockResolvedValue({ status: "ok", data: null });
    vi.spyOn(commands, "dbTables").mockResolvedValue({ status: "ok", data: [] });
    vi.useFakeTimers({ now: new Date(2026, 10, 11, 9, 5), toFake: ["Date"] });
    try {
      useProject.setState({
        settings: {
          general: { dateFormat: { overrideSystem: true, pattern: "dd.MM.yyyy", use24Hour: true } },
        } as never,
      });
      useDatabase.setState({ treeExpanded: new Set(["pg"]) });
      render(<DatabaseView />);
      await act(() => executeAction("db.showRefreshTime"));
      expect(texts()[1]).toBe("public");
      await act(() => loadTables("pg", "public"));
      expect(texts()[1]).toBe("public09:05");
      vi.setSystemTime(new Date(2026, 10, 12, 8, 0));
      await act(async () => useDatabase.setState({ treeExpanded: new Set(["pg"]) }));
      expect(texts()[1]).toBe("public11.11.2026 09:05");
    } finally {
      vi.useRealTimers();
      useProject.setState({ settings: null });
    }
  });
});

describe("server objects, table elements and generated tables", () => {
  const tree = () => within(screen.getByRole("tree", { name: "Data sources" }));
  /** The rows without the source and the Query Workspace, indented by level. */
  const rows = () =>
    [...screen.getByRole("tree", { name: "Data sources" }).querySelectorAll<HTMLElement>('[role="treeitem"]')]
      .slice(1, -1)
      .map((row) => {
        const text = row.textContent?.replace(/\d+ of \d+/, "");
        return `${"  ".repeat(Number(row.getAttribute("aria-level")) - 2)}${text}`;
      });
  const open = (text: string) => act(async () => fireEvent.doubleClick(tree().getByText(text)));
  const select = (text: string, ctrlKey = false) =>
    fireEvent.mouseDown(tree().getByText(text), { button: 0, ctrlKey, metaKey: ctrlKey });
  const names = (...list: string[]) => list.map((name) => ({ name, detail: null }));

  const objects = {
    server: [
      { kind: "role" as const, objects: names("reader", "app_10", "app_2") },
      { kind: "tablespace" as const, objects: [] },
    ],
    database: [{ kind: "extension" as const, objects: [{ name: "pgcrypto", detail: "1.3" }] }],
  };
  const elements = [
    {
      table: "customers",
      primaryKey: ["id"],
      indexes: [{ name: "customers_email", unique: true, columns: ["email"] }],
      foreignKeys: [],
      triggers: [],
      checks: [],
    },
    {
      table: "order_items",
      primaryKey: [],
      indexes: [{ name: "by_line", unique: false, columns: ["line"] }],
      foreignKeys: [
        { name: "of", columns: ["customer"], refSchema: "public", refTable: "customers", refColumns: ["id"] },
      ],
      triggers: [{ name: "touch", timing: "BEFORE", events: "INSERT" }],
      checks: [],
    },
  ];

  beforeEach(() => {
    provideToolWindowService({ show: vi.fn() } as never);
    vi.spyOn(commands, "dbConnect").mockResolvedValue({ status: "ok", data: null });
    vi.spyOn(commands, "dbDisconnect").mockResolvedValue({ status: "ok", data: null });
    vi.spyOn(commands, "dbDatabases").mockResolvedValue({
      status: "ok",
      data: { names: ["shop", "reporting"], current: "shop" },
    });
    vi.spyOn(commands, "dbSchemas").mockResolvedValue({ status: "ok", data: ["public"] });
    vi.spyOn(commands, "dbTables").mockResolvedValue({ status: "ok", data: [] });
    vi.spyOn(commands, "dbSchemaObjects").mockResolvedValue({
      status: "ok",
      data: { routines: [], packages: [], sequences: [] },
    });
    vi.spyOn(commands, "dbServerObjects").mockResolvedValue({ status: "ok", data: objects });
    vi.spyOn(commands, "dbTableElements").mockResolvedValue({ status: "ok", data: elements as never });
    useDatabase.setState({
      dialog: null,
      connected: new Set(["pg", "pg:reporting"]),
      sources: [{ id: "pg", name: "Shop", driver: "postgres" }],
      databases: { pg: { status: "ok", value: { names: ["shop", "reporting"], current: "shop" } } },
      schemas: {
        pg: { status: "ok", value: ["public"] },
        "pg:reporting": { status: "ok", value: ["public"] },
      },
      tables: {
        [tablesKey("pg", "public")]: {
          status: "ok",
          value: [
            { name: "customers", kind: "table" },
            { name: "order_items", kind: "table" },
          ],
        },
      },
      objects: {},
      details: {},
      treeExpanded: new Set(["pg", databaseKey("pg", "shop")]),
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("reads the objects of a server and of its databases when their node is opened, and again on Refresh", async () => {
    render(<DatabaseView />);
    expect(rows()).toEqual(["shop", "  public", "  Database Objects", "reporting", "Server Objects"]);
    expect(commands.dbServerObjects).not.toHaveBeenCalled();

    await open("Server Objects");
    await open("roles");
    await open("Database Objects");
    await open("extensions");
    const all = [
      "shop",
      "  public",
      "  Database Objects",
      "    extensions1",
      "      pgcrypto1.3",
      "reporting",
      "Server Objects",
      "  roles3",
      "    app_2",
      "    app_10",
      "    reader",
    ];
    expect(rows()).toEqual(all);
    expect(vi.mocked(commands.dbServerObjects).mock.calls).toEqual([["pg"]]);

    select("reader");
    vi.mocked(commands.dbServerObjects).mockResolvedValue({
      status: "ok",
      data: { ...objects, server: [{ kind: "role", objects: names("reader") }] },
    });
    await act(() => executeAction("db.refresh"));
    expect(rows().slice(6)).toEqual(["Server Objects", "  roles1", "    reader"]);
    expect(commands.dbServerObjects).toHaveBeenCalledTimes(2);

    // Refreshing the data source forgets everything under it.
    select("Shop");
    await act(() => executeAction("db.refresh"));
    await waitFor(() => expect(rows().slice(-3)).toEqual(["Server Objects", "  roles1", "    reader"]));
    expect(commands.dbServerObjects).toHaveBeenCalledTimes(3);

    await act(() => disconnect("pg"));
    expect(useDatabase.getState().serverObjects).toEqual({});
  });

  it("lists every possible folder when the nodes are switched off, and reads the objects when one is opened", async () => {
    let answer!: () => void;
    vi.mocked(commands.dbServerObjects).mockImplementation(
      () => new Promise((resolve) => (answer = () => resolve({ status: "ok", data: objects }))),
    );
    useDatabase.setState({ groupServerObjects: false, treeExpanded: new Set() });
    render(<DatabaseView />, { reactStrictMode: true });
    await open("Shop");
    expect(rows()).toEqual(["shop", "reporting", "roles", "tablespaces"]);
    await open("shop");
    expect(rows().slice(0, 10)).toEqual([
      "shop",
      "  public",
      "  access methods",
      "  casts",
      "  extensions",
      "  foreign data wrappers",
      "  foreign servers",
      "  languages",
      "  event triggers",
      "  publications",
    ]);
    expect(commands.dbServerObjects).not.toHaveBeenCalled();

    await open("roles");
    select("tablespaces");
    await open("tablespaces");
    expect(tree().getAllByText("Loading…")).toHaveLength(2);
    await act(async () => answer());
    expect(useDatabase.getState().selectedNodes).toMatchObject([{ kind: "source", key: "pg" }]);
    const read = ["shop", "  public", "  extensions1", "reporting", "roles3", "  app_2", "  app_10", "  reader"];
    expect(rows()).toEqual(read);
    expect(vi.mocked(commands.dbServerObjects).mock.calls).toEqual([["pg"]]);
    await act(() => executeAction("db.showEmptyGroups"));
    expect(rows()).toEqual([...read, "tablespaces"]);

    select("reader");
    await act(() => executeAction("db.refresh"));
    expect(commands.dbServerObjects).toHaveBeenCalledTimes(2);
    await act(async () => answer());
    await act(() => executeAction("db.groupServerObjects"));
    expect(rows().slice(-6)).toEqual([
      "Server Objects",
      "  roles3",
      "    app_2",
      "    app_10",
      "    reader",
      "  tablespaces",
    ]);
    expect(useDatabase.getState().selectedNode).toMatchObject({ kind: "serverObject", object: { name: "reader" } });
  });

  it("neither lists nor reads the objects that Filter leaves out", async () => {
    render(<DatabaseView />);
    select("Server Objects");
    act(() => setViewOptions({ hiddenKinds: ["server"] }));
    expect(rows()).toEqual(["shop", "  public", "  Database Objects", "reporting"]);
    expect(useDatabase.getState().selectedNodes).toMatchObject([{ kind: "source", key: "pg" }]);

    act(() => setViewOptions({ hiddenKinds: ["server", "database"] }));
    expect(rows()).toEqual(["shop", "  public", "reporting"]);
    await act(() => executeAction("db.groupServerObjects"));
    expect(rows()).toEqual(["shop", "  public", "reporting"]);
    expect(commands.dbServerObjects).not.toHaveBeenCalled();
    act(() => setViewOptions({ hiddenKinds: ["database"] }));
    expect(rows()).toEqual(["shop", "  public", "reporting", "roles", "tablespaces"]);
  });

  it("says why the objects cannot be read, and lists none for a driver that has none", async () => {
    vi.mocked(commands.dbServerObjects).mockResolvedValue({
      status: "error",
      error: { kind: "internal", message: "connection lost", data: null },
    });
    render(<DatabaseView />);
    await open("Server Objects");
    expect(rows().slice(-2)).toEqual(["Server Objects", "  connection lost"]);
    await act(() => executeAction("db.groupServerObjects"));
    await open("roles");
    expect(rows().slice(-3)).toEqual(["roles", "  connection lost", "tablespaces"]);
    expect(commands.dbServerObjects).toHaveBeenCalledTimes(1);
    act(() =>
      useDatabase.setState({
        sources: [{ id: "pg", name: "Events", driver: "clickhouse" }],
        groupServerObjects: true,
      }),
    );
    expect(rows()).toEqual(["public"]);
  });

  it("lists the elements of all tables of an open schema, and drops an index as under its table", async () => {
    const schema = schemaNodeKey("pg", "public");
    useDatabase.setState({ treeExpanded: new Set([...useDatabase.getState().treeExpanded, schema]) });
    render(<DatabaseView />);
    expect(commands.dbTableElements).not.toHaveBeenCalled();
    await act(() => executeAction("db.elementsUnderSchema"));
    expect(vi.mocked(commands.dbTableElements).mock.calls).toEqual([["pg", "public"]]);
    const folders = ["keys", "foreignKeys", "indexes", "triggers"].map((group) => `${schema}/:${group}`);
    act(() => useDatabase.setState((s) => ({ treeExpanded: new Set([...s.treeExpanded, ...folders]) })));
    expect(rows().slice(1, -3)).toEqual([
      "  public",
      "    tables2",
      "    keys1",
      "      key #1customers · (id)",
      "    foreign keys1",
      "      foreign-key #1order_items · (customer) → customers (id)",
      "    indexes2",
      "      by_lineorder_items · (line)",
      "      customers_emailcustomers · unique (email)",
      "    triggers1",
      "      touchorder_items · BEFORE INSERT",
    ]);

    select("customers_email");
    await act(() => executeAction("db.drop"));
    expect(useDatabase.getState().dialog).toEqual({
      kind: "drop",
      id: "pg",
      objects: [{ kind: "index", schema: "public", name: "customers_email", table: "customers" }],
    });

    await act(() => executeAction("db.refresh"));
    expect(commands.dbTableElements).toHaveBeenCalledTimes(2);
    // Reading the tables again, as after a change to them, reads their elements again too.
    vi.mocked(commands.dbTables).mockResolvedValue({ status: "ok", data: [{ name: "customers", kind: "table" }] });
    await act(() => loadTables("pg", "public"));
    expect(commands.dbTableElements).toHaveBeenCalledTimes(3);
    expect(rows().slice(3, -3)).toEqual([
      "    keys1",
      "      key #1customers · (id)",
      "    indexes1",
      "      customers_emailcustomers · unique (email)",
    ]);
  });

  it("hides the tables that Oracle made itself, and offers that only with an Oracle data source", async () => {
    render(<DatabaseView />);
    const offered = () => {
      fireEvent.click(screen.getByRole("button", { name: "View Options" }));
      const items = within(screen.getByRole("menu", { name: "View Options" })).queryAllByText("Generated Objects");
      act(() => useDatabase.setState({ viewMenuOpen: false }));
      return items.length;
    };
    expect(offered()).toBe(0);
    const schema = schemaNodeKey("ora", "SHOP");
    act(() =>
      useDatabase.setState({
        sources: [{ id: "ora", name: "Shop", driver: "oracle" }],
        connected: new Set(["ora"]),
        schemas: { ora: { status: "ok", value: ["SHOP"] } },
        tables: {
          [tablesKey("ora", "SHOP")]: {
            status: "ok",
            value: [
              { name: "CUSTOMERS", kind: "table" },
              { name: "MLOG$_CUSTOMERS", kind: "table", generated: true },
            ],
          },
        },
        treeExpanded: new Set(["ora", schema, `${schema}/tables`]),
      }),
    );
    expect(offered()).toBe(1);
    expect(rows()).toEqual(["SHOP", "  tables2", "    CUSTOMERS", "    MLOG$_CUSTOMERS", "Server Objects"]);
    select("CUSTOMERS");
    select("MLOG$_CUSTOMERS", true);
    await act(() => executeAction("db.drop"));
    expect(useDatabase.getState().dialog).toBeNull();
    await act(() => executeAction("db.showGenerated"));
    expect(rows()).toEqual(["SHOP", "  tables1", "    CUSTOMERS", "Server Objects"]);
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
